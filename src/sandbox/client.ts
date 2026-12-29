import { randomUUID } from "node:crypto";
import { CONFIG } from "../config";
import logger from "../utils/logger";
import type {
	SandboxExecuteRequest,
	SandboxExecuteResponse,
	SandboxStreamEvent,
} from "./contracts";
import { readSseStream } from "./sse";

const log = logger.child("SandboxClient");

class SandboxClientError extends Error {
	readonly status?: number;

	constructor(message: string, status?: number) {
		super(message);
		this.name = "SandboxClientError";
		this.status = status;
	}
}

class SandboxTimeoutError extends Error {
	readonly budgetMs: number;

	constructor(budgetMs: number) {
		super(`Sandbox request exceeded the ${budgetMs}ms client timeout.`);
		this.name = "SandboxTimeoutError";
		this.budgetMs = budgetMs;
	}
}

// A sandbox request can spend time installing packages before it even starts
// executing, and streaming runs keep the connection open for the whole job.
// Budget the client-side abort for the *total* request, not just execution.
const CLIENT_TIMEOUT_SLACK_MS = 5000;
const PACKAGE_INSTALL_BUDGET_MS = 60_000;
const MAX_CLIENT_TIMEOUT_MS = 10 * 60_000;

function resolveClientTimeoutMs(body: unknown): number {
	const record = (body && typeof body === "object" ? body : {}) as {
		timeoutMs?: unknown;
		packages?: unknown;
	};
	const requested =
		typeof record.timeoutMs === "number" && record.timeoutMs > 0
			? record.timeoutMs
			: CONFIG.SANDBOX_TIMEOUT_MS || 45_000;
	const hasPackages =
		Array.isArray(record.packages) && record.packages.length > 0;
	const installBudget = hasPackages ? PACKAGE_INSTALL_BUDGET_MS : 0;
	return Math.min(
		requested + installBudget + CLIENT_TIMEOUT_SLACK_MS,
		MAX_CLIENT_TIMEOUT_MS,
	);
}

function getUrl(endpoint: string): string {
	return `${CONFIG.SANDBOX_URL.replace(/\/+$/, "")}${endpoint}`;
}

function buildAuthHeaders(accept?: string): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	if (accept) headers.Accept = accept;
	const token = (
		process.env.SANDBOX_AUTH_TOKEN ||
		CONFIG.SANDBOX_AUTH_TOKEN ||
		""
	).trim();
	if (token) {
		headers["X-Sandbox-Token"] = token;
	}
	return headers;
}

function cancelRemoteExecution(executionId: string, reason: string): void {
	log.warn(`Cancelling remote sandbox execution '${executionId}' (${reason}).`);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 3_000);
	fetch(getUrl("/execute/cancel"), {
		method: "POST",
		headers: buildAuthHeaders(),
		body: JSON.stringify({ executionId }),
		signal: controller.signal,
	})
		.catch((err) => {
			log.debug(
				`Remote cancel request failed for '${executionId}':`,
				err instanceof Error ? err.message : String(err),
			);
		})
		.finally(() => clearTimeout(timer));
}

async function resetRemoteKernel(sessionId: string): Promise<void> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 3_000);
	try {
		await fetch(getUrl("/kernel/reset"), {
			method: "POST",
			headers: buildAuthHeaders(),
			body: JSON.stringify({ sessionId }),
			signal: controller.signal,
		});
	} catch (err) {
		log.debug(
			`Remote kernel reset failed for session '${sessionId}':`,
			err instanceof Error ? err.message : String(err),
		);
	} finally {
		clearTimeout(timer);
	}
}

async function fetchSandbox(
	endpoint: string,
	body: unknown,
	accept?: string,
	externalSignal?: AbortSignal,
	executionId?: string,
): Promise<{ response: Response; cleanup: () => void }> {
	const controller = new AbortController();
	const budgetMs = resolveClientTimeoutMs(body);
	let timedOut = false;
	let cancelSent = false;

	const triggerCancel = (reason: string) => {
		if (executionId && !cancelSent) {
			cancelSent = true;
			cancelRemoteExecution(executionId, reason);
		}
	};

	const onExternalAbort = () => {
		triggerCancel("aborted");
	};

	if (externalSignal) {
		if (externalSignal.aborted) {
			triggerCancel("already aborted");
		} else {
			externalSignal.addEventListener("abort", onExternalAbort, { once: true });
		}
	}

	const timeoutId = setTimeout(() => {
		timedOut = true;
		triggerCancel(`client timeout ${budgetMs}ms`);
		controller.abort();
	}, budgetMs);

	const cleanup = () => {
		clearTimeout(timeoutId);
		externalSignal?.removeEventListener("abort", onExternalAbort);
	};

	const headers = buildAuthHeaders(accept);

	const signal = externalSignal
		? AbortSignal.any([controller.signal, externalSignal])
		: controller.signal;

	try {
		const response = await fetch(getUrl(endpoint), {
			method: "POST",
			headers,
			body: JSON.stringify(body),
			signal,
		});
		if (!response.ok) {
			const text = await response.text().catch(() => "");
			log.warn(
				`Sandbox ${endpoint} returned HTTP ${response.status} (executionId=${executionId || "none"}).`,
			);
			throw new SandboxClientError(
				`Sandbox returned HTTP ${response.status}: ${text}`,
				response.status,
			);
		}
		return { response, cleanup };
	} catch (err) {
		cleanup();
		if (timedOut) throw new SandboxTimeoutError(budgetMs);
		throw err;
	}
}

interface SandboxExecuteCallbacks {
	onEvent?: (event: SandboxStreamEvent) => void;
}

async function executeCode(
	request: SandboxExecuteRequest,
	signal?: AbortSignal,
): Promise<SandboxExecuteResponse> {
	const executionId = request.executionId || `exec_${randomUUID()}`;
	const { response, cleanup } = await fetchSandbox(
		"/execute",
		{
			...request,
			executionId,
			stream: false,
		},
		undefined,
		signal,
		executionId,
	);
	try {
		return (await response.json()) as SandboxExecuteResponse;
	} finally {
		cleanup();
	}
}

async function executeStream(
	request: SandboxExecuteRequest,
	callbacks: SandboxExecuteCallbacks = {},
	signal?: AbortSignal,
): Promise<SandboxExecuteResponse> {
	const executionId = request.executionId || `exec_${randomUUID()}`;
	const { response, cleanup } = await fetchSandbox(
		"/execute",
		{ ...request, executionId, stream: true },
		"text/event-stream",
		signal,
		executionId,
	);

	try {
		if (!response.body) {
			throw new SandboxClientError("Sandbox response body is empty");
		}

		const result = await readSseStream(
			response.body,
			callbacks.onEvent || (() => {}),
		);
		if (!result) {
			throw new SandboxClientError(
				"Sandbox stream ended without a result event",
			);
		}
		return result;
	} finally {
		cleanup();
	}
}

export const sandboxClient = {
	execute: (request: SandboxExecuteRequest, signal?: AbortSignal) =>
		executeCode(request, signal),
	executeStream: (
		request: SandboxExecuteRequest,
		callbacks: SandboxExecuteCallbacks = {},
		signal?: AbortSignal,
	) => executeStream(request, callbacks, signal),
	resetKernel: (sessionId: string) => resetRemoteKernel(sessionId),
};

export function isSandboxConnectionError(error: unknown): boolean {
	if (isSandboxTimeoutError(error)) return false;
	const message = error instanceof Error ? error.message : String(error);
	const lower = message.toLowerCase();
	return (
		lower.includes("econnrefused") ||
		lower.includes("fetch failed") ||
		lower.includes("unable to connect") ||
		lower.includes("connection refused") ||
		lower.includes("failed to connect")
	);
}

export function isSandboxTimeoutError(error: unknown): boolean {
	return (
		error instanceof SandboxTimeoutError ||
		(error instanceof Error && error.name === "SandboxTimeoutError")
	);
}

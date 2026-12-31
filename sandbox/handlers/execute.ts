import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { detectGeneratedArtifacts } from "../lib/artifacts";
import {
	resolvePythonInstallCommand,
	resolveScriptCommand,
	sanitizePackages,
} from "../lib/commands";
import {
	DEFAULT_TIMEOUT_MS,
	MAX_SESSION_DIR_BYTES,
	MAX_TIMEOUT_MS,
} from "../lib/config";
import { generateErrorHint } from "../lib/errorHints";
import {
	acquireSessionLock,
	createExecution,
	executions,
	type ExecutionRecord,
} from "../lib/execution";
import { runCommand } from "../lib/process";
import { executeInPythonKernel } from "../lib/pythonKernel";
import type { ExecuteRequest, ExecuteResponse } from "../lib/types";
import {
	getDirectorySizeBytes,
	resolveSafePath,
	resolveWorkspace,
	truncateOutput,
} from "../lib/workspace";

const SUPPORTED_LANGUAGES = new Set([
	"python",
	"javascript",
	"typescript",
	"bash",
	"sh",
]);

function resolvePackageInstallCommand(
	normalizedLang: string,
	packages: string[],
): string[] {
	if (normalizedLang === "python") {
		return resolvePythonInstallCommand(packages);
	}
	if (normalizedLang === "javascript" || normalizedLang === "typescript") {
		return ["bun", "add", ...packages];
	}
	return [];
}

interface PipelineHooks {
	onStatus?: (stage: string, message: string, extra?: Record<string, unknown>) => void;
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
}

interface PipelineParams {
	execution: ExecutionRecord;
	workspaceDir: string;
	isPersistent: boolean;
	sessionId?: string;
	normalizedLang: string;
	code: string;
	filename?: string;
	targetFiles?: string[];
	packages: string[];
	timeout: number;
	startTime: number;
}

function writeSessionMeta(
	workspaceDir: string,
	meta: Record<string, unknown>,
): void {
	try {
		writeFileSync(
			join(workspaceDir, ".session_meta.json"),
			JSON.stringify(meta, null, 2),
			"utf-8",
		);
	} catch {}
}

async function installRequestedPackages(
	params: PipelineParams,
	hooks: PipelineHooks,
): Promise<{ installedPackages: string[]; installStderr: string }> {
	const installedPackages: string[] = [];
	let installStderr = "";
	if (params.packages.length === 0) {
		return { installedPackages, installStderr };
	}

	const installCmd = resolvePackageInstallCommand(
		params.normalizedLang,
		params.packages,
	);
	if (installCmd.length === 0) {
		return { installedPackages, installStderr };
	}

	params.execution.status = "installing";
	hooks.onStatus?.(
		"installing",
		`Installing packages: ${params.packages.join(", ")}...`,
	);
	console.log(
		`[Sandbox:${params.workspaceDir}] Installing packages: ${params.packages.join(", ")}`,
	);

	const pkgResult = await runCommand(
		installCmd,
		params.workspaceDir,
		60_000,
		hooks.onStdout,
		hooks.onStderr,
		(cancel) => {
			params.execution.cancel = cancel;
		},
	);

	if (pkgResult.exitCode !== 0) {
		console.warn(
			`[Sandbox:${params.workspaceDir}] Package install warning / error:`,
			pkgResult.stderr,
		);
		installStderr = `Package installation warning:\n${pkgResult.stderr}\n`;
		hooks.onStatus?.(
			"install_warning",
			`Package install warning: ${pkgResult.stderr.slice(0, 200)}`,
		);
	} else {
		installedPackages.push(...params.packages);
		hooks.onStatus?.(
			"install_success",
			`Packages installed successfully: ${params.packages.join(", ")}`,
		);
	}

	return { installedPackages, installStderr };
}

async function runExecutionPipeline(
	params: PipelineParams,
	hooks: PipelineHooks,
): Promise<ExecuteResponse> {
	const { execution, workspaceDir, normalizedLang, isPersistent } = params;
	hooks.onStatus?.("queued", "Execution queued.", {
		executionId: execution.executionId,
	});

	if (execution.cancelRequested) {
		execution.status = "cancelled";
		return {
			executionId: execution.executionId,
			status: "cancelled",
			success: false,
			stdout: "",
			stderr: "Execution cancelled before it started.",
			exitCode: 130,
			executionTimeMs: 0,
		};
	}

	execution.status = "running";
	const { installedPackages, installStderr } = await installRequestedPackages(
		params,
		hooks,
	);

	if (execution.cancelRequested) {
		execution.status = "cancelled";
		return {
			executionId: execution.executionId,
			status: "cancelled",
			success: false,
			stdout: "",
			stderr: "Execution cancelled.",
			exitCode: 130,
			executionTimeMs: Date.now() - params.startTime,
		};
	}

	const execStartTime = Date.now();
	const usePersistentKernel =
		normalizedLang === "python" &&
		isPersistent &&
		Boolean(params.sessionId) &&
		!params.filename;

	let scriptFileName = "<kernel>";
	let capturedCharts: string[] = [];
	let result: {
		exitCode: number;
		stdout: string;
		stderr: string;
		truncated: boolean;
	};

	if (usePersistentKernel && params.sessionId) {
		hooks.onStatus?.(
			"executing",
			"Executing python code in persistent kernel...",
		);
		console.log(
			`[Sandbox:${workspaceDir}] Executing python code in persistent kernel (timeout: ${params.timeout}ms)...`,
		);
		const kernelRes = await executeInPythonKernel(
			params.sessionId,
			workspaceDir,
			params.code,
			params.timeout,
			{
				onStdout: hooks.onStdout,
				onStderr: hooks.onStderr,
				onCancel: (cancel) => {
					execution.cancel = cancel;
				},
			},
		);
		capturedCharts = kernelRes.capturedCharts;
		result = kernelRes;
	} else {
		const resolved = resolveScriptCommand(normalizedLang, params.filename);
		scriptFileName = resolved.scriptFileName;
		const scriptPath = resolveSafePath(workspaceDir, scriptFileName);
		writeFileSync(scriptPath, params.code, "utf-8");

		hooks.onStatus?.(
			"executing",
			`Executing ${normalizedLang} script (${scriptFileName})...`,
		);
		console.log(
			`[Sandbox:${workspaceDir}] Executing ${normalizedLang} script (${scriptFileName}, timeout: ${params.timeout}ms)...`,
		);
		result = await runCommand(
			resolved.execCommand,
			workspaceDir,
			params.timeout,
			hooks.onStdout,
			hooks.onStderr,
			(cancel) => {
				execution.cancel = cancel;
			},
		);
	}

	hooks.onStatus?.(
		"detecting_artifacts",
		"Scanning workspace for generated files, charts, and media...",
	);

	const durationMs = Date.now() - params.startTime;
	const status: ExecuteResponse["status"] =
		result.exitCode === 130
			? "cancelled"
			: result.exitCode === 0
				? "completed"
				: "failed";

	const totalStderr = installStderr
		? `${installStderr}\n${result.stderr}`
		: result.stderr;

	const notes: string[] = [];
	const ignoredFiles = ["package.json", "bun.lock", ".session_meta.json"];
	if (!usePersistentKernel) ignoredFiles.push(scriptFileName);

	const generatedArtifacts = detectGeneratedArtifacts(
		workspaceDir,
		ignoredFiles,
		execStartTime,
		params.targetFiles,
		notes,
		capturedCharts,
	);

	const stdoutOut = result.truncated
		? { text: result.stdout, truncated: true }
		: truncateOutput(result.stdout);
	const stderrOut = result.truncated
		? { text: totalStderr, truncated: true }
		: truncateOutput(totalStderr);
	const errorHint = generateErrorHint(totalStderr, result.exitCode);

	if (isPersistent) {
		writeSessionMeta(workspaceDir, {
			lastLanguage: normalizedLang,
			lastScriptFile: scriptFileName,
			lastExitCode: result.exitCode,
			lastExecutionTimeMs: durationMs,
			lastStderrSnippet: totalStderr.slice(0, 500),
			lastStdoutSnippet: result.stdout.slice(0, 500),
			lastExecutedAt: new Date().toISOString(),
			errorHint,
		});
	}

	execution.status = status;
	return {
		executionId: execution.executionId,
		status,
		success: result.exitCode === 0,
		stdout: stdoutOut.text,
		stderr: stderrOut.text,
		exitCode: result.exitCode,
		executionTimeMs: durationMs,
		installedPackages,
		artifacts: generatedArtifacts.length > 0 ? generatedArtifacts : undefined,
		errorHint,
		truncated: stdoutOut.truncated || stderrOut.truncated,
		notes: notes.length > 0 ? notes : undefined,
	};
}

function cleanupEphemeralWorkspace(
	workspaceDir: string,
	isPersistent: boolean,
): void {
	if (isPersistent) return;
	try {
		rmSync(workspaceDir, { recursive: true, force: true });
	} catch (cleanupErr) {
		console.warn(
			`[Sandbox:${workspaceDir}] Failed to clean up workspace:`,
			cleanupErr,
		);
	}
}

export async function handleExecute(req: Request): Promise<Response> {
	let body: ExecuteRequest;
	try {
		body = (await req.json()) as ExecuteRequest;
	} catch {
		return Response.json(
			{ success: false, error: "Invalid JSON request body" },
			{ status: 400 },
		);
	}

	const { language, code, sessionId, filename, targetFiles } = body;
	if (!code || typeof code !== "string") {
		return Response.json(
			{ success: false, error: "Missing or invalid 'code' string parameter" },
			{ status: 400 },
		);
	}

	const normalizedLang = (language || "python").toLowerCase();
	if (!SUPPORTED_LANGUAGES.has(normalizedLang)) {
		return Response.json(
			{
				success: false,
				error: `Unsupported language '${language}'. Supported: python, javascript, typescript, bash`,
			},
			{ status: 400 },
		);
	}

	const timeout = Math.min(
		Math.max(Number(body.timeoutMs) || DEFAULT_TIMEOUT_MS, 1000),
		MAX_TIMEOUT_MS,
	);
	const packages = sanitizePackages(body.packages);
	const { workspaceDir, isPersistent } = resolveWorkspace(sessionId);
	const execution = createExecution(sessionId, body.executionId);
	const releaseSession = await acquireSessionLock(sessionId);

	if (getDirectorySizeBytes(workspaceDir) > MAX_SESSION_DIR_BYTES) {
		releaseSession();
		executions.delete(execution.executionId);
		const quotaMb = Math.round(MAX_SESSION_DIR_BYTES / (1024 * 1024));
		return Response.json(
			{
				success: false,
				error: `Session workspace disk quota exceeded (${quotaMb}MB). Please call reset_workspace.`,
			},
			{ status: 413 },
		);
	}

	const startTime = Date.now();
	const pipelineParams: PipelineParams = {
		execution,
		workspaceDir,
		isPersistent,
		sessionId,
		normalizedLang,
		code,
		filename,
		targetFiles,
		packages,
		timeout,
		startTime,
	};

	const isStreaming =
		Boolean(body.stream) ||
		req.headers.get("accept")?.includes("text/event-stream") === true;

	if (isStreaming) {
		const stream = new ReadableStream({
			async start(controller) {
				const encoder = new TextEncoder();
				const sendEvent = (event: string, data: unknown) => {
					try {
						const payload = JSON.stringify(data);
						controller.enqueue(
							encoder.encode(`event: ${event}\ndata: ${payload}\n\n`),
						);
					} catch {}
				};

				try {
					const responsePayload = await runExecutionPipeline(pipelineParams, {
						onStatus: (stage, message, extra) =>
							sendEvent("status", { stage, message, ...extra }),
						onStdout: (chunk) => sendEvent("stdout", chunk),
						onStderr: (chunk) => sendEvent("stderr", chunk),
					});
					sendEvent("result", responsePayload);
				} catch (error) {
					const errMessage =
						error instanceof Error ? error.message : String(error);
					console.error(
						`[Sandbox:${workspaceDir}] Streaming execution exception:`,
						error,
					);
					const wasCancelled = execution.cancelRequested;
					execution.status = wasCancelled ? "cancelled" : "failed";
					sendEvent("result", {
						executionId: execution.executionId,
						status: execution.status,
						success: false,
						stdout: "",
						stderr: errMessage,
						exitCode: wasCancelled ? 130 : 1,
						executionTimeMs: Date.now() - startTime,
						error: errMessage,
					});
				} finally {
					cleanupEphemeralWorkspace(workspaceDir, isPersistent);
					releaseSession();
					executions.delete(execution.executionId);
					controller.close();
				}
			},
		});

		return new Response(stream, {
			headers: {
				"Content-Type": "text/event-stream; charset=utf-8",
				"Cache-Control": "no-cache, no-transform",
				Connection: "keep-alive",
			},
		});
	}

	try {
		const responsePayload = await runExecutionPipeline(pipelineParams, {});
		return Response.json(responsePayload);
	} catch (error) {
		const errMessage = error instanceof Error ? error.message : String(error);
		console.error(`[Sandbox:${workspaceDir}] Execution exception:`, error);
		return Response.json(
			{
				success: false,
				stdout: "",
				stderr: errMessage,
				exitCode: 1,
				executionTimeMs: Date.now() - startTime,
				error: errMessage,
			},
			{ status: 500 },
		);
	} finally {
		releaseSession();
		executions.delete(execution.executionId);
		cleanupEphemeralWorkspace(workspaceDir, isPersistent);
	}
}

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	KERNEL_IDLE_TTL_MS,
	KERNEL_MAX_CONCURRENT,
	MAX_OUTPUT_BYTES,
} from "./config";
import { getSafeEnv } from "./workspace";

const WORKER_SCRIPT = join(import.meta.dir, "kernel_worker.py");
const TRUNCATED_SUFFIX = "\n\n[... output truncated due to 256KB limit ...]";
const MAX_PROTOCOL_LINE_CHARS = 1024 * 1024; // 1 MB safety cap

export interface KernelExecutionResult {
	stdout: string;
	stderr: string;
	exitCode: number;
	truncated: boolean;
	capturedCharts: string[];
}

interface PendingRequest {
	id: string;
	stdout: string;
	stderr: string;
	stdoutBytes: number;
	stderrBytes: number;
	truncated: boolean;
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
	resolve: (result: KernelExecutionResult) => void;
}

class PythonKernelInstance {
	private proc: ReturnType<typeof Bun.spawn> | null = null;
	private readonly canUseSetsid: boolean;
	private pending: PendingRequest | null = null;
	private readyResolve: (() => void) | null = null;
	private readyPromise: Promise<void>;
	private closed = false;
	public lastUsedAt = Date.now();
	public busy = false;

	constructor(
		public readonly sessionId: string,
		public readonly workspaceDir: string,
	) {
		this.canUseSetsid =
			existsSync("/usr/bin/setsid") || existsSync("/bin/setsid");
		this.readyPromise = new Promise<void>((resolve) => {
			this.readyResolve = resolve;
		});
		this.spawn();
	}

	private spawn(): void {
		const cmd = this.canUseSetsid
			? ["setsid", "python3", "-u", WORKER_SCRIPT]
			: ["python3", "-u", WORKER_SCRIPT];

		this.proc = Bun.spawn(cmd, {
			cwd: this.workspaceDir,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			env: getSafeEnv(),
		});

		void this.readProtocolLoop();
		void this.readRawStderrLoop();
		void this.proc.exited.then((code) => {
			this.closed = true;
			this.readyResolve?.();
			if (this.pending) {
				const req = this.pending;
				this.pending = null;
				req.resolve({
					stdout: req.stdout,
					stderr: req.stderr
						? `${req.stderr}\nPython kernel exited unexpectedly (code ${code}).`
						: `Python kernel exited unexpectedly (code ${code}).`,
					exitCode: code || 1,
					truncated: req.truncated,
					capturedCharts: [],
				});
			}
		});
	}

	private appendStream(
		req: PendingRequest,
		channel: "stdout" | "stderr",
		chunk: string,
	): void {
		const isStdout = channel === "stdout";
		const currentBytes = isStdout ? req.stdoutBytes : req.stderrBytes;
		if (currentBytes >= MAX_OUTPUT_BYTES) return;

		const chunkBytes = Buffer.byteLength(chunk, "utf-8");
		const cb = isStdout ? req.onStdout : req.onStderr;
		if (currentBytes + chunkBytes > MAX_OUTPUT_BYTES) {
			const remaining = Math.max(0, MAX_OUTPUT_BYTES - currentBytes);
			const slice = remaining > 0 ? chunk.slice(0, remaining) : "";
			if (isStdout) {
				req.stdout += slice + TRUNCATED_SUFFIX;
				req.stdoutBytes = MAX_OUTPUT_BYTES;
			} else {
				req.stderr += slice + TRUNCATED_SUFFIX;
				req.stderrBytes = MAX_OUTPUT_BYTES;
			}
			req.truncated = true;
			try {
				if (slice) cb?.(slice);
				cb?.(TRUNCATED_SUFFIX);
			} catch {}
			return;
		}

		if (isStdout) {
			req.stdout += chunk;
			req.stdoutBytes += chunkBytes;
		} else {
			req.stderr += chunk;
			req.stderrBytes += chunkBytes;
		}
		try {
			cb?.(chunk);
		} catch {}
	}

	private handleProtocolMessage(line: string): void {
		let msg: {
			type?: string;
			id?: string;
			data?: string;
			exitCode?: number;
			capturedCharts?: string[];
		};
		try {
			msg = JSON.parse(line);
		} catch {
			return;
		}

		if (msg.type === "ready") {
			this.readyResolve?.();
			return;
		}

		const req = this.pending;
		if (!req || msg.id !== req.id) return;

		if (msg.type === "stdout" && typeof msg.data === "string") {
			this.appendStream(req, "stdout", msg.data);
		} else if (msg.type === "stderr" && typeof msg.data === "string") {
			this.appendStream(req, "stderr", msg.data);
		} else if (msg.type === "done") {
			this.pending = null;
			req.resolve({
				stdout: req.stdout,
				stderr: req.stderr,
				exitCode: typeof msg.exitCode === "number" ? msg.exitCode : 0,
				truncated: req.truncated,
				capturedCharts: Array.isArray(msg.capturedCharts)
					? msg.capturedCharts
					: [],
			});
		}
	}

	private async readProtocolLoop(): Promise<void> {
		const stdout = this.proc?.stdout;
		if (!stdout || typeof stdout === "number") return;
		const reader = stdout.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				buffer += decoder.decode(value, { stream: true });
				if (buffer.length > MAX_PROTOCOL_LINE_CHARS) {
					console.warn(
						`[Ket Sandbox] Python kernel '${this.sessionId}' exceeded protocol line cap; terminating.`,
					);
					this.kill();
					break;
				}
				let nlIdx = buffer.indexOf("\n");
				while (nlIdx !== -1) {
					const line = buffer.slice(0, nlIdx).trim();
					buffer = buffer.slice(nlIdx + 1);
					if (line) this.handleProtocolMessage(line);
					nlIdx = buffer.indexOf("\n");
				}
			}
		} catch {
		} finally {
			reader.releaseLock();
		}
	}

	private async readRawStderrLoop(): Promise<void> {
		const stderr = this.proc?.stderr;
		if (!stderr || typeof stderr === "number") return;
		const reader = stderr.getReader();
		const decoder = new TextDecoder();
		try {
			while (true) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value || !this.pending) continue;
				const text = decoder.decode(value, { stream: true });
				this.appendStream(this.pending, "stderr", text);
			}
		} catch {
		} finally {
			reader.releaseLock();
		}
	}

	public isAlive(): boolean {
		return !this.closed && this.proc !== null;
	}

	public kill(): void {
		this.closed = true;
		const proc = this.proc;
		this.proc = null;
		if (!proc) return;
		if (this.canUseSetsid) {
			try {
				process.kill(-proc.pid, 9);
			} catch {}
		}
		try {
			proc.kill(9);
		} catch {}
	}

	public async execute(
		code: string,
		timeoutMs: number,
		onStdout?: (chunk: string) => void,
		onStderr?: (chunk: string) => void,
		onCancel?: (cancel: () => void) => void,
	): Promise<KernelExecutionResult> {
		this.busy = true;
		this.lastUsedAt = Date.now();
		try {
			let startupTimer: Timer | undefined;
			try {
				await Promise.race([
					this.readyPromise,
					new Promise<void>((_, reject) => {
						startupTimer = setTimeout(() => {
							this.kill();
							reject(new Error("Python kernel startup timeout"));
						}, 10_000);
					}),
				]);
			} finally {
				if (startupTimer) clearTimeout(startupTimer);
			}
			if (!this.isAlive() || !this.proc?.stdin || typeof this.proc.stdin === "number") {
				throw new Error("Python kernel is not running.");
			}

			const reqId = randomUUID();
			let settled = false;
			let timer: Timer | undefined;

			return await new Promise<KernelExecutionResult>((resolve) => {
				const finish = (res: KernelExecutionResult) => {
					if (settled) return;
					settled = true;
					if (timer) clearTimeout(timer);
					this.pending = null;
					resolve(res);
				};

				const req: PendingRequest = {
					id: reqId,
					stdout: "",
					stderr: "",
					stdoutBytes: 0,
					stderrBytes: 0,
					truncated: false,
					onStdout,
					onStderr,
					resolve: finish,
				};
				this.pending = req;

				onCancel?.(() => {
					if (settled) return;
					this.kill();
					finish({
						stdout: req.stdout,
						stderr: req.stderr
							? `${req.stderr}\nExecution cancelled.`
							: "Execution cancelled.",
						exitCode: 130,
						truncated: req.truncated,
						capturedCharts: [],
					});
				});

				timer = setTimeout(() => {
					if (settled) return;
					this.kill();
					const note = `Execution timed out after ${timeoutMs}ms.`;
					finish({
						stdout: req.stdout,
						stderr: req.stderr ? `${req.stderr}\n${note}` : note,
						exitCode: 124,
						truncated: req.truncated,
						capturedCharts: [],
					});
				}, timeoutMs);

				const payload = `${JSON.stringify({ id: reqId, code, cwd: this.workspaceDir })}\n`;
				const stdin = this.proc?.stdin;
				if (stdin && typeof stdin !== "number") {
					stdin.write(payload);
					void stdin.flush();
				}
			});
		} finally {
			this.busy = false;
			this.lastUsedAt = Date.now();
		}
	}
}

const kernels = new Map<string, PythonKernelInstance>();

function evictLruKernelIfNeeded(): void {
	if (kernels.size < KERNEL_MAX_CONCURRENT) return;
	let oldestKey: string | null = null;
	let oldestTime = Number.POSITIVE_INFINITY;
	for (const [key, kernel] of kernels.entries()) {
		if (!kernel.busy && kernel.lastUsedAt < oldestTime) {
			oldestTime = kernel.lastUsedAt;
			oldestKey = key;
		}
	}
	if (oldestKey) {
		console.log(
			`[Ket Sandbox] Evicting LRU Python kernel for session '${oldestKey}' (max=${KERNEL_MAX_CONCURRENT}).`,
		);
		kernels.get(oldestKey)?.kill();
		kernels.delete(oldestKey);
	}
}

interface KernelExecuteCallbacks {
	onStdout?: (chunk: string) => void;
	onStderr?: (chunk: string) => void;
	onCancel?: (cancel: () => void) => void;
}

export async function executeInPythonKernel(
	sessionId: string,
	workspaceDir: string,
	code: string,
	timeoutMs: number,
	callbacks?: KernelExecuteCallbacks,
): Promise<KernelExecutionResult> {
	let kernel = kernels.get(sessionId);
	if (kernel && !kernel.isAlive()) {
		kernels.delete(sessionId);
		kernel = undefined;
	}
	if (!kernel) {
		evictLruKernelIfNeeded();
		kernel = new PythonKernelInstance(sessionId, workspaceDir);
		kernels.set(sessionId, kernel);
		console.log(
			`[Ket Sandbox] Spawned persistent Python kernel for session '${sessionId}' (warm=${kernels.size}).`,
		);
	}

	const result = await kernel.execute(
		code,
		timeoutMs,
		callbacks?.onStdout,
		callbacks?.onStderr,
		callbacks?.onCancel,
	);
	if (!kernel.isAlive()) {
		kernels.delete(sessionId);
	}
	return result;
}

export function resetPythonKernel(sessionId: string): boolean {
	const kernel = kernels.get(sessionId);
	if (!kernel) return false;
	kernel.kill();
	kernels.delete(sessionId);
	console.log(
		`[Ket Sandbox] Reset persistent Python kernel for session '${sessionId}'.`,
	);
	return true;
}

export function pruneIdleKernels(idleTtlMs = KERNEL_IDLE_TTL_MS): number {
	const now = Date.now();
	let evicted = 0;
	for (const [key, kernel] of kernels.entries()) {
		if (!kernel.isAlive() || (!kernel.busy && now - kernel.lastUsedAt > idleTtlMs)) {
			kernel.kill();
			kernels.delete(key);
			evicted++;
		}
	}
	if (evicted > 0) {
		console.log(`[Ket Sandbox] Evicted ${evicted} idle Python kernel(s).`);
	}
	return evicted;
}

export function shutdownAllKernels(): number {
	const count = kernels.size;
	for (const kernel of kernels.values()) {
		kernel.kill();
	}
	kernels.clear();
	return count;
}

export function getWarmKernelCount(): number {
	return kernels.size;
}

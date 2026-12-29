import { existsSync } from "node:fs";
import { MAX_OUTPUT_BYTES } from "./config";
import { getSafeEnv } from "./workspace";

const TRUNCATED_SUFFIX = "\n\n[... output truncated due to 256KB limit ...]";

interface CappedStreamBuffer {
	text: string;
	bytes: number;
	truncated: boolean;
}

function appendCapped(
	buf: CappedStreamBuffer,
	chunk: string,
	onChunk?: (chunk: string) => void,
): void {
	if (buf.truncated) return;
	const chunkBytes = Buffer.byteLength(chunk, "utf-8");
	if (buf.bytes + chunkBytes > MAX_OUTPUT_BYTES) {
		const remaining = Math.max(0, MAX_OUTPUT_BYTES - buf.bytes);
		const slice = remaining > 0 ? chunk.slice(0, remaining) : "";
		if (slice) {
			buf.text += slice;
			try {
				onChunk?.(slice);
			} catch {}
		}
		buf.text += TRUNCATED_SUFFIX;
		buf.bytes = MAX_OUTPUT_BYTES;
		buf.truncated = true;
		try {
			onChunk?.(TRUNCATED_SUFFIX);
		} catch {}
		return;
	}
	buf.text += chunk;
	buf.bytes += chunkBytes;
	try {
		onChunk?.(chunk);
	} catch {}
}

/**
 * Drains a ReadableStream completely so the child process never blocks on a
 * full pipe, while capping RAM retention at `MAX_OUTPUT_BYTES`.
 */
async function drainCappedStream(
	stream: ReadableStream<Uint8Array>,
	buf: CappedStreamBuffer,
	onChunk?: (chunk: string) => void,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			if (!buf.truncated) {
				const text = decoder.decode(value, { stream: true });
				appendCapped(buf, text, onChunk);
			}
		}
	} finally {
		reader.releaseLock();
	}
}

export async function runCommand(
	cmd: string[],
	cwd: string,
	timeoutMs: number,
	onStdoutChunk?: (chunk: string) => void,
	onStderrChunk?: (chunk: string) => void,
	onProcess?: (cancel: () => void) => void,
): Promise<{
	stdout: string;
	stderr: string;
	exitCode: number;
	truncated: boolean;
}> {
	// Start a new process group where `setsid` is available so cancellation
	// also terminates descendants such as shell pipelines and browser processes.
	const canCreateProcessGroup =
		existsSync("/usr/bin/setsid") || existsSync("/bin/setsid");
	const proc = Bun.spawn(canCreateProcessGroup ? ["setsid", ...cmd] : cmd, {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
		env: getSafeEnv(),
	});
	let settled = false;
	let cancelled = false;
	const stdoutBuf: CappedStreamBuffer = { text: "", bytes: 0, truncated: false };
	const stderrBuf: CappedStreamBuffer = { text: "", bytes: 0, truncated: false };

	const cancel = () => {
		if (settled) return;
		cancelled = true;
		if (canCreateProcessGroup) {
			try {
				process.kill(-proc.pid, 9);
			} catch {}
		}
		try {
			proc.kill(9);
		} catch {}
	};
	onProcess?.(cancel);

	let timer: Timer | undefined;

	const timeoutPromise = new Promise<{
		stdout: string;
		stderr: string;
		exitCode: number;
		truncated: boolean;
	}>((resolve) => {
		timer = setTimeout(() => {
			cancel();
			settled = true;
			const note = `Execution timed out after ${timeoutMs}ms.`;
			resolve({
				stdout: stdoutBuf.text,
				stderr: stderrBuf.text ? `${stderrBuf.text}\n${note}` : note,
				exitCode: 124,
				truncated: stdoutBuf.truncated || stderrBuf.truncated,
			});
		}, timeoutMs);
	});

	const executionPromise = (async () => {
		try {
			await Promise.all([
				drainCappedStream(proc.stdout, stdoutBuf, onStdoutChunk),
				drainCappedStream(proc.stderr, stderrBuf, onStderrChunk),
			]);
			const exitCode = await proc.exited;
			settled = true;
			if (timer) clearTimeout(timer);

			return {
				stdout: stdoutBuf.text,
				stderr: stderrBuf.text,
				exitCode: cancelled ? 130 : exitCode,
				truncated: stdoutBuf.truncated || stderrBuf.truncated,
			};
		} catch (err) {
			if (timer) clearTimeout(timer);
			const message = `Process error: ${err instanceof Error ? err.message : String(err)}`;
			return {
				stdout: stdoutBuf.text,
				stderr: stderrBuf.text ? `${stderrBuf.text}\n${message}` : message,
				exitCode: 1,
				truncated: stdoutBuf.truncated || stderrBuf.truncated,
			};
		}
	})();

	return Promise.race([executionPromise, timeoutPromise]);
}

import {
	existsSync,
	mkdirSync,
	readdirSync,
	rmSync,
	statSync,
} from "node:fs";
import { join } from "node:path";
import {
	MAX_OUTPUT_BYTES,
	SAFE_SESSION_ID_REGEX,
	SANDBOX_BASE_DIR,
	SESSION_IDLE_TTL_MS,
} from "./config";
import {
	getDirectorySizeBytes as computeDirectorySizeBytes,
	resolveSafePath,
} from "./safePath";

export { resolveSafePath };

const SKIPPED_QUOTA_DIRS = new Set([
	"node_modules",
	".git",
	".venv",
	"__pycache__",
]);

// Ensure base sandbox directory exists
if (!existsSync(SANDBOX_BASE_DIR)) {
	try {
		mkdirSync(SANDBOX_BASE_DIR, { recursive: true });
	} catch (e) {
		console.error("Failed to create base sandbox directory:", e);
	}
}

export function resolveWorkspace(sessionId?: string): {
	workspaceDir: string;
	isPersistent: boolean;
} {
	if (sessionId && SAFE_SESSION_ID_REGEX.test(sessionId)) {
		const dir = join(SANDBOX_BASE_DIR, `session_${sessionId}`);
		if (!existsSync(dir)) {
			mkdirSync(dir, { recursive: true });
		}
		return { workspaceDir: dir, isPersistent: true };
	}
	const execId = `exec_${Date.now()}_${Math.random().toString(36).substring(2, 8)}`;
	const dir = join(SANDBOX_BASE_DIR, execId);
	mkdirSync(dir, { recursive: true });
	return { workspaceDir: dir, isPersistent: false };
}

export function getDirectorySizeBytes(dirPath: string): number {
	return computeDirectorySizeBytes(dirPath, SKIPPED_QUOTA_DIRS);
}

function getSessionLastActivityMs(sessionPath: string): number {
	let latest = 0;
	try {
		latest = statSync(sessionPath).mtimeMs;
	} catch {}
	const metaPath = join(sessionPath, ".session_meta.json");
	try {
		if (existsSync(metaPath)) {
			const metaMtime = statSync(metaPath).mtimeMs;
			if (metaMtime > latest) latest = metaMtime;
		}
	} catch {}
	return latest;
}

/**
 * Removes persistent `session_*` workspaces that have been idle longer than
 * `idleTtlMs` (default 7 days), as well as any orphaned `exec_*` temp dirs.
 */
export function pruneIdleSessions(idleTtlMs = SESSION_IDLE_TTL_MS): number {
	if (!existsSync(SANDBOX_BASE_DIR)) return 0;
	const now = Date.now();
	const orphanExecTtlMs = 60 * 60 * 1000; // 1 hour
	let removed = 0;

	try {
		const entries = readdirSync(SANDBOX_BASE_DIR);
		for (const name of entries) {
			if (!name.startsWith("session_") && !name.startsWith("exec_")) continue;
			const fullPath = join(SANDBOX_BASE_DIR, name);
			try {
				const stats = lstatSync(fullPath);
				if (!stats.isDirectory() || stats.isSymbolicLink()) continue;
				const lastActivity = getSessionLastActivityMs(fullPath);
				const ttl = name.startsWith("session_") ? idleTtlMs : orphanExecTtlMs;
				if (lastActivity > 0 && now - lastActivity > ttl) {
					rmSync(fullPath, { recursive: true, force: true });
					removed++;
				}
			} catch {}
		}
	} catch (err) {
		console.warn("[Ket Sandbox] Error pruning idle sessions:", err);
	}

	if (removed > 0) {
		console.log(
			`[Ket Sandbox] Pruned ${removed} idle workspace director(ies).`,
		);
	}
	return removed;
}

export function countActiveSessions(): number {
	if (!existsSync(SANDBOX_BASE_DIR)) return 0;
	try {
		return readdirSync(SANDBOX_BASE_DIR).filter((name) =>
			name.startsWith("session_"),
		).length;
	} catch {
		return 0;
	}
}

export function truncateOutput(output: string): {
	text: string;
	truncated: boolean;
} {
	if (Buffer.byteLength(output, "utf-8") > MAX_OUTPUT_BYTES) {
		const truncated = output.slice(0, MAX_OUTPUT_BYTES);
		return {
			text: `${truncated}\n\n[... output truncated due to 256KB limit ...]`,
			truncated: true,
		};
	}
	return { text: output, truncated: false };
}

/**
 * Returns a sanitized, minimal environment to isolate untrusted scripts
 * and prevent leaking host secrets (API keys, bot tokens, DB configs).
 */
export function getSafeEnv(): Record<string, string> {
	const env: Record<string, string> = {
		PATH: `${process.env.HOME ? `${process.env.HOME}/.bun/bin:` : ""}/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
		LANG: process.env.LANG || "C.UTF-8",
		LC_ALL: process.env.LC_ALL || "C.UTF-8",
		TZ: process.env.TZ || "Europe/Istanbul",
		HOME: process.env.HOME || "/home/sandboxuser",
		USER: process.env.USER || "sandboxuser",
		TMPDIR: "/tmp",
		PYTHONUNBUFFERED: "1",
		MPLBACKEND: "Agg",
		QT_QPA_PLATFORM: "offscreen",
		PLAYWRIGHT_BROWSERS_PATH:
			process.env.PLAYWRIGHT_BROWSERS_PATH || "/ms-playwright",
	};
	if (process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH) {
		env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH =
			process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	}
	if (process.env.CHROME_BIN) {
		env.CHROME_BIN = process.env.CHROME_BIN;
	}
	return env;
}

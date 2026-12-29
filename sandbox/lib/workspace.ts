import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	MAX_OUTPUT_BYTES,
	SAFE_SESSION_ID_REGEX,
	SANDBOX_BASE_DIR,
	SESSION_IDLE_TTL_MS,
} from "./config";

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

export function resolveSafePath(
	workspaceDir: string,
	relativePath: string,
): string {
	const clean = relativePath.trim();
	if (
		!clean ||
		clean.includes("\0") ||
		isAbsolute(clean) ||
		clean.split(/[\\/]/).some((segment) => segment === "..")
	) {
		throw new Error(
			"Access denied: Absolute paths and path traversal are forbidden.",
		);
	}
	const normalizedWorkspace = resolve(workspaceDir);
	const targetPath = resolve(normalizedWorkspace, clean);
	const rel = relative(normalizedWorkspace, targetPath);

	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(
			"Access denied: Path traversal outside workspace is forbidden.",
		);
	}
	// Existing symlinks must resolve inside the workspace. For new files,
	// validate the nearest existing parent instead.
	let existingPath = existsSync(targetPath) ? targetPath : dirname(targetPath);
	while (!existsSync(existingPath) && existingPath !== normalizedWorkspace) {
		existingPath = dirname(existingPath);
	}
	const realWorkspace = realpathSync(normalizedWorkspace);
	const realExistingPath = realpathSync(existingPath);
	const realRelative = relative(realWorkspace, realExistingPath);
	if (realRelative.startsWith("..") || isAbsolute(realRelative)) {
		throw new Error("Access denied: Symlink escapes workspace.");
	}

	if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
		throw new Error("Access denied: Symbolic links are not writable.");
	}

	return targetPath;
}

/**
 * Symlink-safe recursive directory size calculation (uses `lstatSync` so
 * symlink loops can never hang or inflate quota).
 */
export function getDirectorySizeBytes(dirPath: string): number {
	let total = 0;
	try {
		const entries = readdirSync(dirPath);
		for (const entry of entries) {
			const fullPath = join(dirPath, entry);
			try {
				const stats = lstatSync(fullPath);
				if (stats.isSymbolicLink()) continue;
				if (stats.isFile()) {
					total += stats.size;
				} else if (stats.isDirectory() && !SKIPPED_QUOTA_DIRS.has(entry)) {
					total += getDirectorySizeBytes(fullPath);
				}
			} catch {}
		}
	} catch {}
	return total;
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

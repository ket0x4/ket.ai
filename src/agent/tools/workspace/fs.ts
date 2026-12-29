import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	realpathSync,
	renameSync,
	type Stats,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import {
	dirname,
	extname,
	isAbsolute,
	join,
	relative,
	resolve,
} from "node:path";
import { CONFIG } from "../../../config";
import logger from "../../../utils/logger";
import { inferArtifactType } from "../../sanitizer";
import type { ArtifactMediaType } from "../../types";

const SAFE_SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SESSION_DIR_BYTES = 50 * 1024 * 1024; // 50 MB
export const MAX_TEXT_READ_BYTES = 512 * 1024; // 512 KB
export const MAX_ARTIFACT_SEND_BYTES = 10 * 1024 * 1024; // 10 MB
export const MAX_SEARCH_FILE_BYTES = 1 * 1024 * 1024; // 1 MB

export const IMAGE_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".webp",
	".svg",
	".gif",
]);

export interface WriteWorkspaceFileResult {
	success: boolean;
	filename: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

export function validateFilename(filename?: string): string | null {
	const trimmed = filename?.trim();
	return trimmed || null;
}

export function resolveSessionWorkspaceDir(
	sessionId: string,
	createIfMissing: boolean,
): string {
	if (!SAFE_SESSION_ID_REGEX.test(sessionId)) {
		throw new Error(`Invalid sessionId: '${sessionId}'`);
	}
	const baseDir = CONFIG.SANDBOX_WORKSPACE_DIR || "/tmp/sandboxes";
	const dir = join(baseDir, `session_${sessionId}`);
	if (createIfMissing && !existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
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
		throw new Error("Access denied: Symbolic links are not accessible.");
	}

	return targetPath;
}

function getDirectorySizeBytes(dirPath: string): number {
	let total = 0;
	try {
		if (!existsSync(dirPath)) return 0;
		for (const entry of readdirSync(dirPath)) {
			const fullPath = join(dirPath, entry);
			try {
				const stats = lstatSync(fullPath);
				if (stats.isSymbolicLink()) continue;
				if (stats.isFile()) {
					total += stats.size;
				} else if (stats.isDirectory() && entry !== "node_modules") {
					total += getDirectorySizeBytes(fullPath);
				}
			} catch {}
		}
	} catch {}
	return total;
}

function writeFileAtomically(targetPath: string, data: Buffer | string): void {
	const parent = dirname(targetPath);
	if (!existsSync(parent)) {
		mkdirSync(parent, { recursive: true });
	}
	const tempPath = `${targetPath}.tmp_${process.pid}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
	try {
		writeFileSync(tempPath, data);
		renameSync(tempPath, targetPath);
	} catch (err) {
		try {
			if (existsSync(tempPath)) unlinkSync(tempPath);
		} catch {}
		throw err;
	}
}

export function getWorkspaceFileMime(filename: string): {
	mimeType: string;
	type: ArtifactMediaType;
} {
	const ext = extname(filename).toLowerCase();
	const mimeType = Bun.file(`file${ext}`).type || "application/octet-stream";
	return { mimeType, type: inferArtifactType(mimeType) };
}

export function globToRegex(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i");
}

export function collectWorkspaceFiles(
	workspaceDir: string,
	prefix = "",
): Array<{ relPath: string; fullPath: string; stats: Stats }> {
	const results: Array<{
		relPath: string;
		fullPath: string;
		stats: Stats;
	}> = [];
	if (!existsSync(workspaceDir)) return results;

	for (const entry of readdirSync(workspaceDir)) {
		if (entry.startsWith(".") || entry === "node_modules") continue;
		const fullPath = join(workspaceDir, entry);
		const relPath = prefix ? `${prefix}/${entry}` : entry;
		try {
			const lstats = lstatSync(fullPath);
			if (lstats.isSymbolicLink()) continue;
			if (lstats.isFile()) {
				results.push({ relPath, fullPath, stats: lstats });
			} else if (lstats.isDirectory()) {
				results.push(...collectWorkspaceFiles(fullPath, relPath));
			}
		} catch {}
	}
	return results;
}

/**
 * Writes a raw Buffer directly into a session workspace on the shared volume
 * (no HTTP or base64 overhead). Enforces the 50 MB session quota.
 */
export function writeWorkspaceBuffer(
	sessionId: string,
	filename: string,
	buffer: Buffer,
): WriteWorkspaceFileResult {
	const cleanName = validateFilename(filename);
	if (!cleanName) {
		return {
			success: false,
			filename: "",
			error: "Filename parameter is required.",
		};
	}

	try {
		const workspaceDir = resolveSessionWorkspaceDir(sessionId, true);
		const targetPath = resolveSafePath(workspaceDir, cleanName);

		const existingSize = existsSync(targetPath) ? statSync(targetPath).size : 0;
		const currentDirSize = getDirectorySizeBytes(workspaceDir);
		const projectedSize = currentDirSize - existingSize + buffer.length;
		if (projectedSize > MAX_SESSION_DIR_BYTES) {
			return {
				success: false,
				filename: cleanName,
				error:
					"Session workspace disk quota exceeded (50MB). Reset workspace or delete unused files.",
			};
		}

		writeFileAtomically(targetPath, buffer);
		return {
			success: true,
			filename: cleanName,
			sizeBytes: buffer.length,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error(`[WorkspaceTools] Error writing buffer ${cleanName}:`, err);
		return {
			success: false,
			filename: cleanName,
			error: msg,
		};
	}
}

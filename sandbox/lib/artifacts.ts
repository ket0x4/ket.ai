import { lstatSync, readdirSync, type Stats } from "node:fs";
import { basename, extname, join, posix } from "node:path";
import {
	MAX_ARTIFACT_SCAN_DEPTH,
	MAX_ARTIFACT_SIZE_BYTES,
	MAX_ARTIFACTS_COUNT,
} from "./config";
import type { ArtifactType, GeneratedArtifact } from "./types";

const ARTIFACT_MIME_MAP: Record<
	string,
	{ mimeType: string; type: ArtifactType }
> = {
	// Images
	".png": { mimeType: "image/png", type: "image" },
	".jpg": { mimeType: "image/jpeg", type: "image" },
	".jpeg": { mimeType: "image/jpeg", type: "image" },
	".webp": { mimeType: "image/webp", type: "image" },
	".svg": { mimeType: "image/svg+xml", type: "image" },
	".gif": { mimeType: "image/gif", type: "image" },

	// Documents, Code, Archives & Mobile Packages
	".xlsx": {
		mimeType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		type: "document",
	},
	".xls": { mimeType: "application/vnd.ms-excel", type: "document" },
	".csv": { mimeType: "text/csv", type: "document" },
	".tsv": { mimeType: "text/tab-separated-values", type: "document" },
	".pdf": { mimeType: "application/pdf", type: "document" },
	".docx": {
		mimeType:
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		type: "document",
	},
	".pptx": {
		mimeType:
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		type: "document",
	},
	".zip": { mimeType: "application/zip", type: "document" },
	".tar": { mimeType: "application/x-tar", type: "document" },
	".gz": { mimeType: "application/gzip", type: "document" },
	".apk": {
		mimeType: "application/vnd.android.package-archive",
		type: "document",
	},
	".aab": { mimeType: "application/octet-stream", type: "document" },
	".json": { mimeType: "application/json", type: "document" },
	".parquet": { mimeType: "application/octet-stream", type: "document" },
	".sqlite": { mimeType: "application/vnd.sqlite3", type: "document" },
	".db": { mimeType: "application/vnd.sqlite3", type: "document" },
	".txt": { mimeType: "text/plain", type: "document" },
	".py": { mimeType: "text/x-python", type: "document" },
	".js": { mimeType: "application/javascript", type: "document" },
	".ts": { mimeType: "application/typescript", type: "document" },
	".sh": { mimeType: "text/x-shellscript", type: "document" },
	".bash": { mimeType: "text/x-shellscript", type: "document" },
	".html": { mimeType: "text/html", type: "document" },
	".css": { mimeType: "text/css", type: "document" },
	".md": { mimeType: "text/markdown", type: "document" },
	".sql": { mimeType: "application/sql", type: "document" },
	".yaml": { mimeType: "text/yaml", type: "document" },
	".yml": { mimeType: "text/yaml", type: "document" },
	".xml": { mimeType: "application/xml", type: "document" },
	".log": { mimeType: "text/plain", type: "document" },

	// Video & Animations
	".mp4": { mimeType: "video/mp4", type: "video" },
	".webm": { mimeType: "video/webm", type: "video" },
	".mkv": { mimeType: "video/x-matroska", type: "video" },
	".avi": { mimeType: "video/x-msvideo", type: "video" },

	// Audio
	".mp3": { mimeType: "audio/mpeg", type: "audio" },
	".wav": { mimeType: "audio/wav", type: "audio" },
	".ogg": { mimeType: "audio/ogg", type: "audio" },
	".m4a": { mimeType: "audio/mp4", type: "audio" },
	".aac": { mimeType: "audio/aac", type: "audio" },
};

const IGNORED_DIRS = new Set([
	"node_modules",
	".git",
	".venv",
	"__pycache__",
	".pytest_cache",
	".mypy_cache",
	".ruff_cache",
]);

function isIntermediateArtifact(relPath: string): boolean {
	const lower = basename(relPath).toLowerCase();
	if (
		lower.startsWith("temp_") ||
		lower.startsWith("tmp_") ||
		lower.endsWith(".tmp") ||
		lower.endsWith(".bak") ||
		lower.endsWith(".pyc") ||
		lower.endsWith(".pyo")
	) {
		return true;
	}
	if (
		lower.startsWith("frame_") &&
		(lower.endsWith(".png") ||
			lower.endsWith(".jpg") ||
			lower.endsWith(".jpeg") ||
			lower.endsWith(".webp"))
	) {
		return true;
	}
	return false;
}

function resolveArtifactMeta(relPath: string): {
	mimeType: string;
	type: ArtifactType;
} {
	const ext = extname(relPath).toLowerCase();
	return (
		ARTIFACT_MIME_MAP[ext] ?? {
			mimeType: "application/octet-stream",
			type: "document",
		}
	);
}

interface CandidateArtifact {
	relPath: string;
	stats: Stats;
	meta: { mimeType: string; type: ArtifactType };
	isExplicit: boolean;
	isPriority: boolean;
}

function scanDirectoryRecursive(
	rootDir: string,
	currentRel: string,
	depth: number,
	sinceMs: number,
	ignoredRootFiles: Set<string>,
	targetSet: Set<string> | null,
	prioritySet: Set<string>,
	out: CandidateArtifact[],
	notesOut?: string[],
): void {
	if (depth > MAX_ARTIFACT_SCAN_DEPTH) return;
	const fullDir = currentRel ? join(rootDir, currentRel) : rootDir;
	let entries: string[];
	try {
		entries = readdirSync(fullDir);
	} catch {
		return;
	}

	for (const name of entries) {
		if (name.startsWith(".")) continue;
		const relPath = currentRel ? posix.join(currentRel, name) : name;
		if (depth === 0 && ignoredRootFiles.has(name)) continue;

		const fullPath = join(fullDir, name);
		let stats: Stats;
		try {
			stats = lstatSync(fullPath);
		} catch {
			continue;
		}
		if (stats.isSymbolicLink()) continue;

		if (stats.isDirectory()) {
			if (!IGNORED_DIRS.has(name)) {
				scanDirectoryRecursive(
					rootDir,
					relPath,
					depth + 1,
					sinceMs,
					ignoredRootFiles,
					targetSet,
					prioritySet,
					out,
					notesOut,
				);
			}
			continue;
		}

		if (!stats.isFile() || stats.size <= 0) continue;

		const lowerRel = relPath.toLowerCase();
		const lowerBase = name.toLowerCase();
		const isPriority = prioritySet.has(lowerRel);
		const isExplicit = Boolean(
			targetSet && (targetSet.has(lowerRel) || targetSet.has(lowerBase)),
		);

		if (!isPriority && !isExplicit && stats.mtimeMs < sinceMs) {
			continue;
		}
		if (!isPriority && !isExplicit && isIntermediateArtifact(relPath)) {
			continue;
		}

		if (stats.size > MAX_ARTIFACT_SIZE_BYTES) {
			notesOut?.push(
				`Skipped '${relPath}' (${(stats.size / (1024 * 1024)).toFixed(1)}MB): exceeds the ${MAX_ARTIFACT_SIZE_BYTES / (1024 * 1024)}MB artifact limit. Compress or split it before sending with send_workspace_file.`,
			);
			continue;
		}

		out.push({
			relPath,
			stats,
			meta: resolveArtifactMeta(relPath),
			isExplicit,
			isPriority,
		});
	}
}

/**
 * Single-pass mtime-based artifact detector (depth <= 3, universal MIME
 * fallback, priority support for kernel-captured charts).
 */
export function detectGeneratedArtifacts(
	workspaceDir: string,
	ignoredFileNames: string[] = [],
	sinceMs = 0,
	targetFiles?: string[],
	notesOut?: string[],
	priorityFiles: string[] = [],
): GeneratedArtifact[] {
	const targetSet =
		Array.isArray(targetFiles) && targetFiles.length > 0
			? new Set(
					targetFiles
						.map((f) => (typeof f === "string" ? f.trim().toLowerCase() : ""))
						.filter(Boolean),
				)
			: null;
	const prioritySet = new Set(
		priorityFiles.map((f) => f.trim().toLowerCase()).filter(Boolean),
	);
	const ignoredRootFiles = new Set(ignoredFileNames);

	const candidates: CandidateArtifact[] = [];
	// 1-second skew buffer accounts for coarse filesystem mtime granularity.
	const effectiveSinceMs = sinceMs > 0 ? sinceMs - 1000 : 0;

	scanDirectoryRecursive(
		workspaceDir,
		"",
		0,
		effectiveSinceMs,
		ignoredRootFiles,
		targetSet,
		prioritySet,
		candidates,
		notesOut,
	);

	// Prioritize explicit/kernel-captured files, then newest mtime first.
	candidates.sort((a, b) => {
		if (a.isPriority !== b.isPriority) return a.isPriority ? -1 : 1;
		if (a.isExplicit !== b.isExplicit) return a.isExplicit ? -1 : 1;
		return b.stats.mtimeMs - a.stats.mtimeMs;
	});

	const hasVideo = candidates.some((c) => c.meta.type === "video");
	const artifacts: GeneratedArtifact[] = [];

	for (const item of candidates) {
		if (targetSet && !item.isExplicit && !item.isPriority) continue;
		if (hasVideo && !item.isExplicit && !item.isPriority && item.meta.type === "image") {
			continue;
		}
		artifacts.push({
			filename: item.relPath,
			mimeType: item.meta.mimeType,
			type: item.meta.type,
			sizeBytes: item.stats.size,
		});
		if (artifacts.length >= MAX_ARTIFACTS_COUNT) break;
	}

	return artifacts;
}

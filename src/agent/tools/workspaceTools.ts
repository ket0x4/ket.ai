import {
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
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
import { CONFIG } from "../../config";
import { isBinaryBuffer } from "../../services/perception/documentPerception";
import logger from "../../utils/logger";
import { inferArtifactType } from "../sanitizer";
import type {
	AgentTool,
	ArtifactMediaType,
	GeneratedMediaArtifact,
	ToolExecutionContext,
} from "../types";

const SAFE_SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const MAX_SESSION_DIR_BYTES = 50 * 1024 * 1024; // 50 MB
const MAX_TEXT_READ_BYTES = 512 * 1024; // 512 KB
const MAX_ARTIFACT_SEND_BYTES = 10 * 1024 * 1024; // 10 MB
const MAX_SEARCH_FILE_BYTES = 1 * 1024 * 1024; // 1 MB
const DEFAULT_SEARCH_MAX_RESULTS = 50;
const MAX_SEARCH_RESULTS = 200;

const IMAGE_EXTENSIONS = new Set([
	".png",
	".jpg",
	".jpeg",
	".webp",
	".svg",
	".gif",
]);

interface SendWorkspaceFileArgs {
	filename: string;
	caption?: string;
	sessionId?: string;
}

interface SendWorkspaceFileResult {
	success: boolean;
	filename: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

interface ListWorkspaceFilesArgs {
	sessionId?: string;
}

interface WorkspaceFileInfo {
	filename: string;
	sizeBytes: number;
	modifiedAt: string;
	isImage: boolean;
}

interface ListWorkspaceFilesResult {
	success: boolean;
	files: WorkspaceFileInfo[];
	totalFiles: number;
	error?: string;
	system_note?: string;
}

interface SearchWorkspaceArgs {
	query: string;
	filePattern?: string;
	maxResults?: number;
	caseSensitive?: boolean;
	sessionId?: string;
}

interface WorkspaceSearchMatch {
	filename: string;
	line: number;
	text: string;
}

interface SearchWorkspaceResult {
	success: boolean;
	query: string;
	matches: WorkspaceSearchMatch[];
	totalMatches: number;
	filesSearched: number;
	truncated?: boolean;
	error?: string;
	system_note?: string;
}

interface ReadWorkspaceFileArgs {
	filename: string;
	sessionId?: string;
}

interface ReadWorkspaceFileResult {
	success: boolean;
	filename: string;
	content?: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

interface WriteWorkspaceFileArgs {
	filename: string;
	content: string;
	sessionId?: string;
}

export interface WriteWorkspaceFileResult {
	success: boolean;
	filename: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

interface EditWorkspaceFileArgs {
	filename: string;
	old_string: string;
	new_string: string;
	replace_all?: boolean;
	sessionId?: string;
}

interface EditWorkspaceFileResult {
	success: boolean;
	filename: string;
	replacements?: number;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

interface ResetWorkspaceArgs {
	sessionId?: string;
}

interface ResetWorkspaceResult {
	success: boolean;
	message?: string;
	error?: string;
	system_note?: string;
}

function resolveSessionId(
	context?: ToolExecutionContext,
	argsSessionId?: string,
): string {
	return context?.sessionId || argsSessionId || "default";
}

function validateFilename(filename?: string): string | null {
	const trimmed = filename?.trim();
	return trimmed || null;
}

function checkAborted(signal?: AbortSignal): string | null {
	if (signal?.aborted) {
		return "Operation cancelled.";
	}
	return null;
}

function getWorkspaceBaseDir(): string {
	return CONFIG.SANDBOX_WORKSPACE_DIR || "/tmp/sandboxes";
}

function resolveSessionWorkspaceDir(
	sessionId: string,
	createIfMissing: boolean,
): string {
	if (!SAFE_SESSION_ID_REGEX.test(sessionId)) {
		throw new Error(`Invalid sessionId: '${sessionId}'`);
	}
	const baseDir = getWorkspaceBaseDir();
	const dir = join(baseDir, `session_${sessionId}`);
	if (createIfMissing && !existsSync(dir)) {
		mkdirSync(dir, { recursive: true });
	}
	return dir;
}

function resolveSafePath(workspaceDir: string, relativePath: string): string {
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
		const entries = readdirSync(dirPath);
		for (const entry of entries) {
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

function getWorkspaceFileMime(filename: string): {
	mimeType: string;
	type: ArtifactMediaType;
} {
	const ext = extname(filename).toLowerCase();
	const mimeType = Bun.file(`file${ext}`).type || "application/octet-stream";
	return { mimeType, type: inferArtifactType(mimeType) };
}

function globToRegex(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*")
		.replace(/\?/g, ".");
	return new RegExp(`^${escaped}$`, "i");
}

function collectWorkspaceFiles(
	workspaceDir: string,
	prefix = "",
): Array<{ relPath: string; fullPath: string; stats: Stats }> {
	const results: Array<{
		relPath: string;
		fullPath: string;
		stats: Stats;
	}> = [];
	if (!existsSync(workspaceDir)) return results;

	const entries = readdirSync(workspaceDir);
	for (const entry of entries) {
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
 * Checks whether a chat session currently has any non-hidden files in its workspace.
 * Used for session-sticky workspace tool gating.
 */
export function hasWorkspaceFiles(sessionId: string): boolean {
	try {
		if (!SAFE_SESSION_ID_REGEX.test(sessionId)) return false;
		const dir = resolveSessionWorkspaceDir(sessionId, false);
		if (!existsSync(dir)) return false;
		const entries = readdirSync(dir);
		for (const entry of entries) {
			if (entry.startsWith(".") || entry === "node_modules") continue;
			return true;
		}
		return false;
	} catch {
		return false;
	}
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
				error: `Session workspace disk quota exceeded (50MB). Reset workspace or delete unused files.`,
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

async function readWorkspaceFile(
	args: ReadWorkspaceFileArgs,
	context?: ToolExecutionContext,
): Promise<ReadWorkspaceFileResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) return { success: false, filename: "", error: aborted };

	const filename = validateFilename(args.filename);
	if (!filename) {
		return {
			success: false,
			filename: "",
			error: "Filename parameter is required.",
		};
	}

	const resolvedSessionId = resolveSessionId(context, args.sessionId);

	try {
		const workspaceDir = resolveSessionWorkspaceDir(resolvedSessionId, false);
		if (!existsSync(workspaceDir)) {
			return {
				success: false,
				filename,
				error: `File '${filename}' not found in workspace.`,
				system_note: `Could not read '${filename}': File not found.`,
			};
		}
		const targetPath = resolveSafePath(workspaceDir, filename);

		if (!existsSync(targetPath)) {
			return {
				success: false,
				filename,
				error: `File '${filename}' not found in workspace.`,
				system_note: `Could not read '${filename}': File not found.`,
			};
		}

		const stats = statSync(targetPath);
		if (!stats.isFile()) {
			return {
				success: false,
				filename,
				error: `'${filename}' is not a regular file.`,
			};
		}

		if (stats.size > MAX_TEXT_READ_BYTES) {
			return {
				success: false,
				filename,
				sizeBytes: stats.size,
				error: `File '${filename}' is ${(stats.size / 1024).toFixed(1)}KB, exceeding the ${MAX_TEXT_READ_BYTES / 1024}KB read limit. Inspect it via execute_code or search_workspace instead.`,
			};
		}

		const content = readFileSync(targetPath, "utf-8");
		return {
			success: true,
			filename,
			content,
			sizeBytes: stats.size,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error(`[WorkspaceTools] Error reading file ${filename}:`, err);
		return {
			success: false,
			filename,
			error: msg,
		};
	}
}

async function writeWorkspaceFile(
	args: WriteWorkspaceFileArgs,
	context?: ToolExecutionContext,
): Promise<WriteWorkspaceFileResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) return { success: false, filename: "", error: aborted };

	const filename = validateFilename(args.filename);
	if (!filename) {
		return {
			success: false,
			filename: "",
			error: "Filename parameter is required.",
		};
	}

	const content = args.content ?? "";
	const resolvedSessionId = resolveSessionId(context, args.sessionId);
	return writeWorkspaceBuffer(
		resolvedSessionId,
		filename,
		Buffer.from(content, "utf-8"),
	);
}

function countOccurrences(haystack: string, needle: string): number {
	if (!needle) return 0;
	let count = 0;
	let index = haystack.indexOf(needle);
	while (index !== -1) {
		count++;
		index = haystack.indexOf(needle, index + needle.length);
	}
	return count;
}

/**
 * Applies an atomic targeted string replacement inside a workspace file.
 */
async function editWorkspaceFile(
	args: EditWorkspaceFileArgs,
	context?: ToolExecutionContext,
): Promise<EditWorkspaceFileResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) return { success: false, filename: "", error: aborted };

	const filename = validateFilename(args.filename);
	if (!filename) {
		return {
			success: false,
			filename: "",
			error: "Filename parameter is required.",
		};
	}
	if (!args.old_string) {
		return {
			success: false,
			filename,
			error: "old_string must be a non-empty exact snippet to replace.",
		};
	}

	const readRes = await readWorkspaceFile(
		{ filename, sessionId: args.sessionId },
		context,
	);
	if (!readRes.success || typeof readRes.content !== "string") {
		return {
			success: false,
			filename,
			error: readRes.error || "Could not read the file.",
		};
	}

	const occurrences = countOccurrences(readRes.content, args.old_string);
	if (occurrences === 0) {
		return {
			success: false,
			filename,
			error:
				"old_string not found in file. Read the file to confirm exact text.",
		};
	}
	if (occurrences > 1 && !args.replace_all) {
		return {
			success: false,
			filename,
			error: `old_string appears ${occurrences} times. Add surrounding context or set replace_all: true.`,
		};
	}

	const updated = args.replace_all
		? readRes.content.split(args.old_string).join(args.new_string ?? "")
		: readRes.content.replace(args.old_string, args.new_string ?? "");

	const writeRes = await writeWorkspaceFile(
		{
			filename,
			content: updated,
			sessionId: args.sessionId,
		},
		context,
	);

	if (!writeRes.success) {
		return {
			success: false,
			filename,
			error: writeRes.error || "Failed to write edited file.",
			system_note: writeRes.system_note,
		};
	}

	return {
		success: true,
		filename,
		replacements: args.replace_all ? occurrences : 1,
		sizeBytes: writeRes.sizeBytes,
	};
}

export async function resetWorkspace(
	args: ResetWorkspaceArgs = {},
	context?: ToolExecutionContext,
): Promise<ResetWorkspaceResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) return { success: false, error: aborted };

	const resolvedSessionId = resolveSessionId(context, args.sessionId);

	try {
		const workspaceDir = resolveSessionWorkspaceDir(resolvedSessionId, false);
		if (existsSync(workspaceDir)) {
			rmSync(workspaceDir, { recursive: true, force: true });
		}
		return {
			success: true,
			message: "Workspace reset successfully.",
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("[WorkspaceTools] Error resetting workspace:", err);
		return {
			success: false,
			error: msg,
		};
	}
}

async function listWorkspaceFiles(
	args: ListWorkspaceFilesArgs = {},
	context?: ToolExecutionContext,
): Promise<ListWorkspaceFilesResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) {
		return { success: false, files: [], totalFiles: 0, error: aborted };
	}

	const resolvedSessionId = resolveSessionId(context, args.sessionId);

	try {
		const workspaceDir = resolveSessionWorkspaceDir(resolvedSessionId, false);
		const collected = collectWorkspaceFiles(workspaceDir);
		const files: WorkspaceFileInfo[] = collected
			.map(({ relPath, stats }) => ({
				filename: relPath,
				sizeBytes: stats.size,
				modifiedAt: stats.mtime.toISOString(),
				isImage: IMAGE_EXTENSIONS.has(extname(relPath).toLowerCase()),
			}))
			.sort((a, b) => a.filename.localeCompare(b.filename));

		return {
			success: true,
			files,
			totalFiles: files.length,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("[WorkspaceTools] Error listing workspace files:", err);
		return {
			success: false,
			files: [],
			totalFiles: 0,
			error: msg,
		};
	}
}

function searchFileLines(
	relPath: string,
	content: string,
	needle: string,
	caseSensitive: boolean,
	matches: WorkspaceSearchMatch[],
	maxResults: number,
): boolean {
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const lineText = lines[i] ?? "";
		const haystack = caseSensitive ? lineText : lineText.toLowerCase();
		if (haystack.includes(needle)) {
			matches.push({
				filename: relPath,
				line: i + 1,
				text: lineText.slice(0, 300),
			});
			if (matches.length >= maxResults) {
				return true;
			}
		}
	}
	return false;
}

function readSearchableText(fullPath: string): string | null {
	try {
		const buf = readFileSync(fullPath);
		if (isBinaryBuffer(buf, 512)) return null;
		return buf.toString("utf-8");
	} catch {
		return null;
	}
}

function scanCollectedFiles(
	collected: Array<{ relPath: string; fullPath: string; stats: Stats }>,
	needle: string,
	caseSensitive: boolean,
	maxResults: number,
	patternRegex: RegExp | null,
	signal?: AbortSignal,
): {
	matches: WorkspaceSearchMatch[];
	filesSearched: number;
	truncated: boolean;
} {
	const matches: WorkspaceSearchMatch[] = [];
	let filesSearched = 0;
	let truncated = false;

	for (const item of collected) {
		if (signal?.aborted) break;
		if (patternRegex && !patternRegex.test(item.relPath)) continue;
		if (item.stats.size > MAX_SEARCH_FILE_BYTES) continue;

		const content = readSearchableText(item.fullPath);
		if (content === null) continue;

		filesSearched++;
		if (
			searchFileLines(
				item.relPath,
				content,
				needle,
				caseSensitive,
				matches,
				maxResults,
			)
		) {
			truncated = true;
			break;
		}
	}

	return { matches, filesSearched, truncated };
}

async function searchWorkspace(
	args: SearchWorkspaceArgs,
	context?: ToolExecutionContext,
): Promise<SearchWorkspaceResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) {
		return {
			success: false,
			query: args.query || "",
			matches: [],
			totalMatches: 0,
			filesSearched: 0,
			error: aborted,
		};
	}

	const query = args.query?.trim();
	if (!query) {
		return {
			success: false,
			query: "",
			matches: [],
			totalMatches: 0,
			filesSearched: 0,
			error: "A non-empty query is required.",
		};
	}

	const resolvedSessionId = resolveSessionId(context, args.sessionId);
	const maxResults = Math.min(
		Math.max(Number(args.maxResults) || DEFAULT_SEARCH_MAX_RESULTS, 1),
		MAX_SEARCH_RESULTS,
	);
	const caseSensitive = Boolean(args.caseSensitive);
	const needle = caseSensitive ? query : query.toLowerCase();
	const patternRegex = args.filePattern?.trim()
		? globToRegex(args.filePattern.trim())
		: null;

	try {
		const workspaceDir = resolveSessionWorkspaceDir(resolvedSessionId, false);
		const collected = collectWorkspaceFiles(workspaceDir);
		const { matches, filesSearched, truncated } = scanCollectedFiles(
			collected,
			needle,
			caseSensitive,
			maxResults,
			patternRegex,
			context?.signal,
		);

		return {
			success: true,
			query,
			matches,
			totalMatches: matches.length,
			filesSearched,
			truncated: truncated || undefined,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("[WorkspaceTools] Error searching workspace:", err);
		return {
			success: false,
			query,
			matches: [],
			totalMatches: 0,
			filesSearched: 0,
			error: msg,
		};
	}
}

async function sendWorkspaceFile(
	args: SendWorkspaceFileArgs,
	context?: ToolExecutionContext,
): Promise<SendWorkspaceFileResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) return { success: false, filename: "", error: aborted };

	const filename = validateFilename(args.filename);
	if (!filename) {
		return {
			success: false,
			filename: "",
			error: "Filename parameter is required.",
		};
	}

	const lowerFilename = filename.toLowerCase();
	if (context?.sentFiles?.has(lowerFilename)) {
		return {
			success: true,
			filename,
			system_note: `File '${filename}' was already queued for delivery in this turn.`,
		};
	}

	const resolvedSessionId = resolveSessionId(context, args.sessionId);

	try {
		const workspaceDir = resolveSessionWorkspaceDir(resolvedSessionId, false);
		if (!existsSync(workspaceDir)) {
			return {
				success: false,
				filename,
				error: `File '${filename}' not found in workspace.`,
			};
		}
		const targetPath = resolveSafePath(workspaceDir, filename);

		if (!existsSync(targetPath)) {
			return {
				success: false,
				filename,
				error: `File '${filename}' not found in workspace.`,
			};
		}

		const stats = statSync(targetPath);
		if (!stats.isFile()) {
			return {
				success: false,
				filename,
				error: `'${filename}' is not a regular file.`,
			};
		}

		if (stats.size > MAX_ARTIFACT_SEND_BYTES) {
			return {
				success: false,
				filename,
				sizeBytes: stats.size,
				error: `File '${filename}' is ${(stats.size / (1024 * 1024)).toFixed(1)}MB, exceeding the ${MAX_ARTIFACT_SEND_BYTES / (1024 * 1024)}MB delivery limit. Compress or split it first.`,
			};
		}

		const buffer = readFileSync(targetPath);
		const { mimeType, type: artType } = getWorkspaceFileMime(filename);

		const artifact: GeneratedMediaArtifact = {
			filename,
			mimeType,
			buffer,
			type: artType,
			sizeBytes: buffer.length,
			caption: args.caption?.trim() || undefined,
		};

		if (context?.emitArtifact) {
			context.emitArtifact(artifact);
		}
		context?.sentFiles?.add(lowerFilename);

		return {
			success: true,
			filename,
			sizeBytes: buffer.length,
			system_note: `Queued '${filename}' for Telegram delivery.`,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error(`[WorkspaceTools] Error sending file ${filename}:`, err);
		return {
			success: false,
			filename,
			error: msg,
		};
	}
}

export const listWorkspaceFilesTool: AgentTool<
	ListWorkspaceFilesArgs,
	ListWorkspaceFilesResult
> = {
	name: "list_workspace_files",
	description: "List files in workspace.",
	category: "workspace",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {},
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: ListWorkspaceFilesArgs,
		context?: ToolExecutionContext,
	) => {
		return listWorkspaceFiles(args, context);
	},
};

export const searchWorkspaceTool: AgentTool<
	SearchWorkspaceArgs,
	SearchWorkspaceResult
> = {
	name: "search_workspace",
	description: "Search workspace files for text.",
	category: "workspace",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			query: {
				type: "STRING",
				description: "Search text.",
			},
			filePattern: {
				type: "STRING",
				description: "Optional glob (e.g. '*.py').",
			},
		},
		required: ["query"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: SearchWorkspaceArgs,
		context?: ToolExecutionContext,
	) => {
		return searchWorkspace(args, context);
	},
};

export const readWorkspaceFileTool: AgentTool<
	ReadWorkspaceFileArgs,
	ReadWorkspaceFileResult
> = {
	name: "read_workspace_file",
	description: "Read a workspace text file.",
	category: "workspace",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: {
				type: "STRING",
				description: "Filename.",
			},
		},
		required: ["filename"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: ReadWorkspaceFileArgs,
		context?: ToolExecutionContext,
	) => {
		return readWorkspaceFile(args, context);
	},
};

export const writeWorkspaceFileTool: AgentTool<
	WriteWorkspaceFileArgs,
	WriteWorkspaceFileResult
> = {
	name: "write_workspace_file",
	description: "Write a workspace text file.",
	category: "workspace",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: {
				type: "STRING",
				description: "Filename.",
			},
			content: {
				type: "STRING",
				description: "File content.",
			},
		},
		required: ["filename", "content"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: WriteWorkspaceFileArgs,
		context?: ToolExecutionContext,
	) => {
		return writeWorkspaceFile(args, context);
	},
};

export const editWorkspaceFileTool: AgentTool<
	EditWorkspaceFileArgs,
	EditWorkspaceFileResult
> = {
	name: "edit_workspace_file",
	description: "Replace text in a workspace file.",
	category: "workspace",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: {
				type: "STRING",
				description: "Filename.",
			},
			old_string: {
				type: "STRING",
				description: "Exact text to replace.",
			},
			new_string: {
				type: "STRING",
				description: "New text.",
			},
			replace_all: {
				type: "BOOLEAN",
				description: "Replace all matches.",
			},
		},
		required: ["filename", "old_string", "new_string"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: EditWorkspaceFileArgs,
		context?: ToolExecutionContext,
	) => {
		return editWorkspaceFile(args, context);
	},
};

export const sendWorkspaceFileTool: AgentTool<
	SendWorkspaceFileArgs,
	SendWorkspaceFileResult
> = {
	name: "send_workspace_file",
	description: "Send a workspace file to the Telegram chat.",
	category: "workspace",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			filename: {
				type: "STRING",
				description: "Filename to send.",
			},
			caption: {
				type: "STRING",
				description: "Optional caption.",
			},
		},
		required: ["filename"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (
		args: SendWorkspaceFileArgs,
		context?: ToolExecutionContext,
	) => {
		return sendWorkspaceFile(args, context);
	},
};

export const resetWorkspaceTool: AgentTool<
	ResetWorkspaceArgs,
	ResetWorkspaceResult
> = {
	name: "reset_workspace",
	description: "Delete all files in workspace.",
	category: "workspace",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {},
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_CODE_EXECUTION),
	execute: async (args: ResetWorkspaceArgs, context?: ToolExecutionContext) => {
		return resetWorkspace(args, context);
	},
};

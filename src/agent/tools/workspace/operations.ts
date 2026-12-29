import {
	existsSync,
	readFileSync,
	rmSync,
	type Stats,
	statSync,
} from "node:fs";
import { extname } from "node:path";
import { sandboxClient } from "../../../sandbox/client";
import { isBinaryBuffer } from "../../../services/perception/documentPerception";
import logger from "../../../utils/logger";
import type { GeneratedMediaArtifact, ToolExecutionContext } from "../../types";
import {
	collectWorkspaceFiles,
	getWorkspaceFileMime,
	globToRegex,
	IMAGE_EXTENSIONS,
	MAX_ARTIFACT_SEND_BYTES,
	MAX_SEARCH_FILE_BYTES,
	MAX_TEXT_READ_BYTES,
	resolveSafePath,
	resolveSessionWorkspaceDir,
	validateFilename,
	type WriteWorkspaceFileResult,
	writeWorkspaceBuffer,
} from "./fs";

const DEFAULT_SEARCH_MAX_RESULTS = 50;
const MAX_SEARCH_RESULTS = 200;

export interface SendWorkspaceFileArgs {
	filename: string;
	caption?: string;
	sessionId?: string;
}

export interface SendWorkspaceFileResult {
	success: boolean;
	filename: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

export interface ListWorkspaceFilesArgs {
	sessionId?: string;
}

interface WorkspaceFileInfo {
	filename: string;
	sizeBytes: number;
	modifiedAt: string;
	isImage: boolean;
}

export interface ListWorkspaceFilesResult {
	success: boolean;
	files: WorkspaceFileInfo[];
	totalFiles: number;
	error?: string;
	system_note?: string;
}

export interface SearchWorkspaceArgs {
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

export interface SearchWorkspaceResult {
	success: boolean;
	query: string;
	matches: WorkspaceSearchMatch[];
	totalMatches: number;
	filesSearched: number;
	truncated?: boolean;
	error?: string;
	system_note?: string;
}

export interface ReadWorkspaceFileArgs {
	filename: string;
	sessionId?: string;
}

export interface ReadWorkspaceFileResult {
	success: boolean;
	filename: string;
	content?: string;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

export interface WriteWorkspaceFileArgs {
	filename: string;
	content: string;
	sessionId?: string;
}

export interface EditWorkspaceFileArgs {
	filename: string;
	old_string: string;
	new_string: string;
	replace_all?: boolean;
	sessionId?: string;
}

export interface EditWorkspaceFileResult {
	success: boolean;
	filename: string;
	replacements?: number;
	sizeBytes?: number;
	error?: string;
	system_note?: string;
}

export interface ResetWorkspaceArgs {
	sessionId?: string;
}

export interface ResetWorkspaceResult {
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

function checkAborted(signal?: AbortSignal): string | null {
	return signal?.aborted ? "Operation cancelled." : null;
}

export async function readWorkspaceFile(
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

		return {
			success: true,
			filename,
			content: readFileSync(targetPath, "utf-8"),
			sizeBytes: stats.size,
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error(`[WorkspaceTools] Error reading file ${filename}:`, err);
		return { success: false, filename, error: msg };
	}
}

export async function writeWorkspaceFile(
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

	return writeWorkspaceBuffer(
		resolveSessionId(context, args.sessionId),
		filename,
		Buffer.from(args.content ?? "", "utf-8"),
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

export async function editWorkspaceFile(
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
		{ filename, content: updated, sessionId: args.sessionId },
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

	try {
		const sessionId = resolveSessionId(context, args.sessionId);
		const workspaceDir = resolveSessionWorkspaceDir(sessionId, false);
		await sandboxClient.resetKernel(sessionId);
		if (existsSync(workspaceDir)) {
			rmSync(workspaceDir, { recursive: true, force: true });
		}
		return {
			success: true,
			message: "Workspace and Python kernel reset successfully.",
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("[WorkspaceTools] Error resetting workspace:", err);
		return { success: false, error: msg };
	}
}

export async function listWorkspaceFiles(
	args: ListWorkspaceFilesArgs = {},
	context?: ToolExecutionContext,
): Promise<ListWorkspaceFilesResult> {
	const aborted = checkAborted(context?.signal);
	if (aborted) {
		return { success: false, files: [], totalFiles: 0, error: aborted };
	}

	try {
		const workspaceDir = resolveSessionWorkspaceDir(
			resolveSessionId(context, args.sessionId),
			false,
		);
		const files: WorkspaceFileInfo[] = collectWorkspaceFiles(workspaceDir)
			.map(({ relPath, stats }) => ({
				filename: relPath,
				sizeBytes: stats.size,
				modifiedAt: stats.mtime.toISOString(),
				isImage: IMAGE_EXTENSIONS.has(extname(relPath).toLowerCase()),
			}))
			.sort((a, b) => a.filename.localeCompare(b.filename));

		return { success: true, files, totalFiles: files.length };
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		logger.error("[WorkspaceTools] Error listing workspace files:", err);
		return { success: false, files: [], totalFiles: 0, error: msg };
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
			if (matches.length >= maxResults) return true;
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

export async function searchWorkspace(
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
		const workspaceDir = resolveSessionWorkspaceDir(
			resolveSessionId(context, args.sessionId),
			false,
		);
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

export async function sendWorkspaceFile(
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

	try {
		const workspaceDir = resolveSessionWorkspaceDir(
			resolveSessionId(context, args.sessionId),
			false,
		);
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

		context?.emitArtifact?.(artifact);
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
		return { success: false, filename, error: msg };
	}
}

import type { Context } from "grammy";
import type { ParseMode } from "grammy/types";
import logger from "./logger";

const TELEGRAM_MAX_LENGTH = 4096;

export function findSplitPoint(
	text: string,
	limit: number,
	options: { minRatio?: number; preferSentence?: boolean } = {},
): number {
	const minThreshold = limit * (options.minRatio ?? 0.5);

	// Prefer splitting at a paragraph break
	const paraBreak = text.lastIndexOf("\n\n", limit);
	if (paraBreak > minThreshold) {
		return paraBreak + 2;
	}

	// Fall back to a newline
	const lineBreak = text.lastIndexOf("\n", limit);
	if (lineBreak > minThreshold) {
		return lineBreak + 1;
	}

	if (options.preferSentence) {
		const sentenceBreak = text.lastIndexOf(". ", limit);
		if (sentenceBreak > minThreshold) {
			return sentenceBreak + 1;
		}
	}

	// Last resort: split at a space
	const spaceBreak = text.lastIndexOf(" ", limit);
	if (spaceBreak > minThreshold) {
		return spaceBreak + 1;
	}

	return limit;
}

/**
 * Escapes special HTML characters (&, <, >) for safe Telegram HTML parsing.
 */
export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

function splitTableRow(line: string): string[] {
	const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
	return trimmed.split("|").map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes("|") || !trimmed.includes("-")) return false;
	const cells = splitTableRow(trimmed);
	return (
		cells.length >= 2 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()))
	);
}

function stripInlineMarkdownForTable(cell: string): string {
	return cell
		.replace(/\*\*(.*?)\*\*/g, "$1")
		.replace(/__(.*?)__/g, "$1")
		.replace(/`([^`]+)`/g, "$1")
		.replace(/~~(.*?)~~/g, "$1")
		.trim();
}

function formatAlignedAsciiTable(rawLines: string[]): string {
	const rows = rawLines
		.filter((_, idx) => idx !== 1) // skip separator row
		.map((line) => splitTableRow(line).map(stripInlineMarkdownForTable));

	const colCount = Math.max(...rows.map((r) => r.length));
	const widths = new Array<number>(colCount).fill(0);
	for (const row of rows) {
		for (let c = 0; c < colCount; c++) {
			const val = row[c] ?? "";
			if (val.length > widths[c]) widths[c] = val.length;
		}
	}

	const formatRow = (row: string[]) =>
		widths
			.map((w, c) => (row[c] ?? "").padEnd(w, " "))
			.join(" | ")
			.trimEnd();

	const header = formatRow(rows[0] ?? []);
	const divider = widths.map((w) => "─".repeat(Math.max(2, w))).join("─┼─");
	const body = rows.slice(1).map(formatRow);

	return [header, divider, ...body].join("\n");
}

function extractMarkdownTables(text: string, blocksOut: string[]): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let i = 0;

	while (i < lines.length) {
		const curr = lines[i] ?? "";
		const next = lines[i + 1] ?? "";
		if (
			curr.includes("|") &&
			i + 1 < lines.length &&
			isTableSeparatorLine(next)
		) {
			const tableLines = [curr, next];
			let j = i + 2;
			while (j < lines.length) {
				const candidate = lines[j] ?? "";
				if (!candidate.trim() || !candidate.includes("|")) break;
				tableLines.push(candidate);
				j++;
			}
			const rendered = escapeHtml(formatAlignedAsciiTable(tableLines));
			const placeholder = `@@@TABLEBLOCK${blocksOut.length}@@@`;
			blocksOut.push(`<pre>${rendered}</pre>`);
			out.push(placeholder);
			i = j;
			continue;
		}
		out.push(curr);
		i++;
	}

	return out.join("\n");
}

function convertBlockquotes(text: string): string {
	const lines = text.split("\n");
	const out: string[] = [];
	let quoteBuffer: string[] = [];
	let expandable = false;

	const flushQuote = () => {
		if (quoteBuffer.length === 0) return;
		const tag = expandable ? "<blockquote expandable>" : "<blockquote>";
		out.push(`${tag}${quoteBuffer.join("\n")}</blockquote>`);
		quoteBuffer = [];
		expandable = false;
	};

	for (const line of lines) {
		// ">! text" starts an expandable (collapsed) quote.
		const match = line.match(/^&gt;(!)?\s?(.*)$/);
		if (match) {
			if (match[1] && quoteBuffer.length === 0) expandable = true;
			quoteBuffer.push(match[2] ?? "");
		} else {
			flushQuote();
			out.push(line);
		}
	}
	flushQuote();
	return out.join("\n");
}

/**
 * Converts standard Markdown (code blocks, tables, headers, blockquotes,
 * horizontal rules, lists, inline code, bold, italic, strikethrough, links)
 * to Telegram-compatible HTML entities.
 */
export function markdownToTelegramHtml(markdown: string): string {
	if (!markdown?.trim()) return "";

	// Step 1: Extract fenced code blocks into placeholders
	const codeBlocks: string[] = [];
	let text = markdown.replace(
		/```([a-zA-Z0-9_#+-]*)\n?([\s\S]*?)```/g,
		(_match, lang, code) => {
			const escapedCode = escapeHtml(code.replace(/^\n+|\n+$/g, ""));
			const language = lang?.trim()?.toLowerCase();
			const placeholder = `@@@CODEBLOCK${codeBlocks.length}@@@`;
			if (language) {
				codeBlocks.push(
					`<pre><code class="language-${language}">${escapedCode}</code></pre>`,
				);
			} else {
				codeBlocks.push(`<pre>${escapedCode}</pre>`);
			}
			return placeholder;
		},
	);

	// Step 2: Extract Markdown tables into aligned monospace <pre> blocks
	const tableBlocks: string[] = [];
	text = extractMarkdownTables(text, tableBlocks);

	// Step 3: Extract inline code into placeholders
	const inlineCodes: string[] = [];
	text = text.replace(/`([^`\n]+)`/g, (_match, code) => {
		const escapedCode = escapeHtml(code);
		const placeholder = `@@@INLINECODE${inlineCodes.length}@@@`;
		inlineCodes.push(`<code>${escapedCode}</code>`);
		return placeholder;
	});

	// Step 4: Escape HTML entities in remaining normal text
	text = escapeHtml(text);

	// Step 5: Block-level conversions (horizontal rules, headers, lists, blockquotes)
	text = text.replace(/^[ \t]*(?:-{3,}|\*{3,}|_{3,})[ \t]*$/gm, "────────────");
	text = text.replace(/^#{1,6}[ \t]+(.+?)[ \t]*#*$/gm, "<b>$1</b>");
	text = text.replace(/^([ \t]*)[-*][ \t]+/gm, "$1• ");
	text = convertBlockquotes(text);

	// Step 6: Inline Markdown formatting
	text = text.replace(/\*\*(.*?)\*\*/g, "<b>$1</b>");
	text = text.replace(/__(.*?)__/g, "<b>$1</b>");
	text = text.replace(/(^|[\s(])\*([^*\n]+)\*([\s).,!?:]|$)/g, "$1<b>$2</b>$3");
	text = text.replace(/(^|[\s(])_([^_\n]+)_([\s).,!?:]|$)/g, "$1<i>$2</i>$3");
	text = text.replace(/~~(.*?)~~/g, "<s>$1</s>");
	text = text.replace(
		/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g,
		'<a href="$2">$1</a>',
	);

	// Step 7: Restore placeholders
	for (let i = 0; i < inlineCodes.length; i++) {
		text = text.replace(`@@@INLINECODE${i}@@@`, inlineCodes[i] ?? "");
	}
	for (let i = 0; i < tableBlocks.length; i++) {
		text = text.replace(`@@@TABLEBLOCK${i}@@@`, tableBlocks[i] ?? "");
	}
	for (let i = 0; i < codeBlocks.length; i++) {
		text = text.replace(`@@@CODEBLOCK${i}@@@`, codeBlocks[i] ?? "");
	}

	return text;
}

/**
 * Ensures code fences (```) spanning across split message chunks are properly closed
 * at chunk ends and reopened at the start of subsequent chunks for valid Telegram Markdown.
 */
function balanceCodeFences(chunks: string[]): string[] {
	const result: string[] = [];
	let openCodeLanguage: string | null = null;

	for (let i = 0; i < chunks.length; i++) {
		let chunk = chunks[i];

		// If previous chunk left an open code fence, prepend opening fence
		if (openCodeLanguage !== null) {
			chunk = `\`\`\`${openCodeLanguage}\n${chunk}`;
		}

		// Count code fences in current chunk to see if it leaves an open fence
		const fenceMatches = Array.from(chunk.matchAll(/```([a-zA-Z0-9_-]*)/g));
		const isOdd = fenceMatches.length % 2 !== 0;

		if (isOdd) {
			// Find language of the last opening fence
			const lastFence = fenceMatches[fenceMatches.length - 1];
			openCodeLanguage = lastFence ? lastFence[1] || "" : "";
			// Append closing fence to current chunk
			chunk = `${chunk}\n\`\`\``;
		} else {
			openCodeLanguage = null;
		}

		result.push(chunk);
	}

	return result;
}

/**
 * Ensures <pre> tags spanning across split message chunks are properly closed and reopened.
 */
function balanceHtmlTags(chunks: string[]): string[] {
	const result: string[] = [];
	let openPreTag: string | null = null;

	for (let i = 0; i < chunks.length; i++) {
		let chunk = chunks[i];

		if (openPreTag !== null) {
			chunk = `${openPreTag}${chunk}`;
		}

		const preOpenMatches = Array.from(
			chunk.matchAll(/<pre(?:><code(?:\s+class="([^"]*)")?>)?/g),
		);
		const preCloseCount = (chunk.match(/<\/pre>/g) || []).length;

		if (preOpenMatches.length > preCloseCount) {
			const lastMatch = preOpenMatches[preOpenMatches.length - 1];
			const fullTag = lastMatch[0];
			openPreTag = fullTag;
			const isCodeNested = fullTag.includes("<code");
			chunk = isCodeNested ? `${chunk}</code></pre>` : `${chunk}</pre>`;
		} else {
			openPreTag = null;
		}

		result.push(chunk);
	}

	return result;
}

/**
 * Splits text into chunks that respect Telegram's 4096-character message limit.
 * Tries to split on paragraph or sentence boundaries to avoid cutting mid-sentence.
 */
function splitMessage(text: string): string[] {
	if (!text?.trim()) return [];
	if (text.length <= TELEGRAM_MAX_LENGTH) return [text];

	const chunks: string[] = [];
	let remaining = text;

	while (remaining.length > TELEGRAM_MAX_LENGTH) {
		const splitAt = findSplitPoint(remaining, TELEGRAM_MAX_LENGTH);
		chunks.push(remaining.slice(0, splitAt).trimEnd());
		remaining = remaining.slice(splitAt).trimStart();
	}

	if (remaining.length > 0) {
		chunks.push(remaining);
	}

	return chunks;
}

interface SendOptions {
	reply_to_message_id?: number;
	edit_message_id?: number;
	parse_mode?: ParseMode;
}

export interface SendResult {
	/** True when `edit_message_id` was successfully edited with the first chunk. */
	edited: boolean;
}

/**
 * Turns a Telegram HTML chunk back into readable plain text, used when
 * Telegram rejects the HTML so users never see raw tags.
 */
function htmlToPlain(html: string): string {
	return html
		.replace(/<a href="([^"]*)">([\s\S]*?)<\/a>/g, "$2 ($1)")
		.replace(/<[^>]+>/g, "")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&amp;/g, "&");
}

export function getTelegramRetryAfterMs(
	err: unknown,
	defaultSec = 5,
): number | null {
	const rec = err as {
		error_code?: number;
		parameters?: { retry_after?: number };
	};
	if (rec?.error_code === 429) {
		const sec = rec.parameters?.retry_after;
		const clampedSec = Math.min(
			typeof sec === "number" && sec > 0 ? sec + 1 : defaultSec,
			30,
		);
		return clampedSec * 1000;
	}
	return null;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryEditStatusMessage(
	ctx: Context,
	chatId: number,
	messageId: number,
	chunk: string,
	parseMode?: ParseMode,
): Promise<boolean> {
	try {
		await ctx.api.editMessageText(chatId, messageId, chunk, {
			parse_mode: parseMode,
		});
		return true;
	} catch (e) {
		const retryMs = getTelegramRetryAfterMs(e);
		if (retryMs !== null) {
			logger.warn(
				`[Message] Telegram 429 on editMessageText; waiting ${Math.round(retryMs / 1000)}s before retrying...`,
			);
			await sleep(retryMs);
			try {
				await ctx.api.editMessageText(chatId, messageId, chunk, {
					parse_mode: parseMode,
				});
				return true;
			} catch (retryErr) {
				logger.warn(
					"[Message] Retry editMessageText failed after 429:",
					retryErr,
				);
				return false;
			}
		}

		logger.warn(
			"[Message] Failed to edit status message with parse_mode, trying plain text fallback:",
			e,
		);
		if (parseMode) {
			try {
				const plain = parseMode === "HTML" ? htmlToPlain(chunk) : chunk;
				await ctx.api.editMessageText(chatId, messageId, plain);
				return true;
			} catch (fallbackEditErr) {
				logger.warn(
					"[Message] Plain text edit also failed, falling back to reply:",
					fallbackEditErr,
				);
			}
		}
	}
	return false;
}

async function sendChunkWithFallback(
	ctx: Context,
	chunk: string,
	options: SendOptions,
	parseMode?: ParseMode,
	isFirst = false,
): Promise<void> {
	const replyTo = isFirst ? options.reply_to_message_id : undefined;
	try {
		await ctx.reply(chunk, {
			...options,
			parse_mode: parseMode,
			reply_to_message_id: replyTo,
		});
	} catch (e) {
		const retryMs = getTelegramRetryAfterMs(e);
		if (retryMs !== null) {
			logger.warn(
				`[Message] Telegram 429 on sendMessage; waiting ${Math.round(retryMs / 1000)}s before retrying...`,
			);
			await sleep(retryMs);
			await ctx.reply(chunk, {
				...options,
				parse_mode: parseMode,
				reply_to_message_id: replyTo,
			});
			return;
		}

		if (parseMode) {
			logger.warn(
				`[Message] Failed to send message with parse_mode '${parseMode}'. Falling back to plain text reply:`,
				e,
			);
			await ctx.reply(parseMode === "HTML" ? htmlToPlain(chunk) : chunk, {
				...options,
				parse_mode: undefined,
				reply_to_message_id: replyTo,
			});
		} else {
			throw e;
		}
	}
}

function prepareMessageChunks(
	text: string,
	isHtmlMode: boolean,
	parseMode?: ParseMode,
): string[] {
	if (!text?.trim()) return [];

	if (isHtmlMode) {
		return balanceHtmlTags(splitMessage(markdownToTelegramHtml(text)));
	}

	const rawChunks = splitMessage(text);
	if (parseMode === "Markdown" || parseMode === "MarkdownV2") {
		return balanceCodeFences(rawChunks);
	}
	return rawChunks;
}

/**
 * Sends a (potentially long) message to Telegram with full Markdown and code formatting support.
 * Converts standard Markdown to robust Telegram HTML by default (with code block syntax highlighting).
 * If Telegram fails to parse formatting entities, automatically falls back to plain text delivery.
 * If edit_message_id is provided, edits that message with the first chunk.
 * Subsequent chunks (if any) are sent as new messages.
 */
export async function sendLongMessage(
	ctx: Context,
	text: string,
	options: SendOptions = {},
): Promise<SendResult> {
	const result: SendResult = { edited: false };
	if (!text?.trim()) return result;

	const isHtmlMode =
		options.parse_mode === "HTML" || options.parse_mode === undefined;
	const parseMode: ParseMode | undefined = isHtmlMode
		? "HTML"
		: options.parse_mode;

	const chunks = prepareMessageChunks(text, isHtmlMode, parseMode);
	if (chunks.length === 0) return result;

	for (let i = 0; i < chunks.length; i++) {
		const isFirst = i === 0;
		const chunk = chunks[i];

		if (isFirst && options.edit_message_id && ctx.chat) {
			const edited = await tryEditStatusMessage(
				ctx,
				ctx.chat.id,
				options.edit_message_id,
				chunk,
				parseMode,
			);
			if (edited) {
				result.edited = true;
				continue;
			}
		}

		await sendChunkWithFallback(ctx, chunk, options, parseMode, isFirst);
	}
	return result;
}

/**
 * Extracts a friendly title or user full name from a Telegram getChat response.
 */
export function extractTelegramChatTitle(tgChat: {
	title?: string;
	first_name?: string;
	last_name?: string;
	username?: string;
}): string {
	if (tgChat.title) return tgChat.title;
	if (tgChat.first_name) {
		const fullName = tgChat.last_name
			? `${tgChat.first_name} ${tgChat.last_name}`
			: tgChat.first_name;
		return tgChat.username ? `${fullName} (@${tgChat.username})` : fullName;
	}
	return "";
}

/**
 * Fetches a Telegram chat's friendly title via `api.getChat`, returning `""` on failure.
 */
export async function fetchTelegramChatTitle(
	api: Context["api"],
	chatId: string,
	logContext?: string,
): Promise<string> {
	try {
		const tgChat = await api.getChat(chatId);
		return extractTelegramChatTitle(tgChat);
	} catch (e) {
		if (logContext) {
			logger.debug(
				`${logContext} Could not fetch Telegram chat title for ${chatId}:`,
				e,
			);
		}
	}
	return "";
}

import type { FunctionDeclaration } from "../../agent/types";
import logger from "../../utils/logger";
import type { ChatMessage } from "./types";

const log = logger.child("TokenBudget");

const COMPACT_TEXT_LIMIT = 1500;
const COMPACT_TOOL_RESULT_LIMIT = 800;
const COMPACT_TOOL_FIELD_LIMIT = 400;
const AGGRESSIVE_TOOL_FIELD_LIMIT = 200;
const COMPACT_KEEP_RECENT_TURNS = 4;
const COMPACTED_MARKER = "[...compacted...]";
export const DEFAULT_CHARS_PER_TOKEN = 3.6;
const IMAGE_TOKEN_ESTIMATE = 1024;
const SAFETY_MARGIN_TOKENS = 256;
const COMPACT_HIGH_WATER_RATIO = 0.75;
const COMPACT_LOW_WATER_RATIO = 0.65;
export const CONVERSATION_SUMMARY_OPEN_TAG = "<conversation_summary>";
export const CONVERSATION_SUMMARY_CLOSE_TAG = "</conversation_summary>";

const TRUNCATED_RESULT_FIELDS = [
	"stdout",
	"stderr",
	"content",
	"text",
	"summary",
] as const;

export interface ContextBudgetOptions {
	systemInstruction?: string;
	tools?: FunctionDeclaration[];
	maxContextTokens: number;
	maxOutputTokens: number;
	maxCharsFallback: number;
	/** Calibration ratio (chars per token) derived from prior real completion.usage. */
	charsPerToken?: number;
}

function compactTextValue(text: string): string {
	if (text.length <= COMPACT_TEXT_LIMIT || text.endsWith(COMPACTED_MARKER)) {
		return text;
	}
	return `${text.slice(0, COMPACT_TEXT_LIMIT)}\n${COMPACTED_MARKER}`;
}

function shrinkToolResultObject(
	result: Record<string, unknown>,
	fieldLimit: number,
): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(result)) {
		if (k === "system_note" || k === "results" || k === "matches") continue;
		if (
			typeof v === "string" &&
			(TRUNCATED_RESULT_FIELDS as readonly string[]).includes(k) &&
			v.length > fieldLimit
		) {
			out[k] = `${v.slice(0, fieldLimit)}...${COMPACTED_MARKER}`;
		} else {
			out[k] = v;
		}
	}
	return out;
}

function compactToolMessage(
	msg: ChatMessage,
	maxLength = COMPACT_TOOL_RESULT_LIMIT,
	fieldLimit = COMPACT_TOOL_FIELD_LIMIT,
): ChatMessage {
	const serialized = msg.content ?? "";
	if (serialized.length <= maxLength || serialized.includes(COMPACTED_MARKER)) {
		return msg;
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(serialized);
	} catch {
		return {
			...msg,
			content: `${serialized.slice(0, fieldLimit)}...${COMPACTED_MARKER}`,
		};
	}

	const compactedResult =
		parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? shrinkToolResultObject(parsed as Record<string, unknown>, fieldLimit)
			: `${serialized.slice(0, fieldLimit)}...${COMPACTED_MARKER}`;

	return { ...msg, content: JSON.stringify(compactedResult) };
}

function compactMessage(msg: ChatMessage, shrinkText: boolean): ChatMessage {
	if (msg.role === "tool") return compactToolMessage(msg);

	if (shrinkText && typeof msg.content === "string") {
		if (msg.content.trim().startsWith(CONVERSATION_SUMMARY_OPEN_TAG)) {
			return msg;
		}
		const nextContent = compactTextValue(msg.content);
		return nextContent === msg.content ? msg : { ...msg, content: nextContent };
	}
	return msg;
}

function estimateMessageChars(msg: ChatMessage): number {
	let total = 16; // per-message role/framing overhead
	if (typeof msg.content === "string") {
		total += msg.content.length;
	}
	if (Array.isArray(msg.toolCalls)) {
		for (const fc of msg.toolCalls) {
			total += (fc.name?.length ?? 0) + 16;
			try {
				total += JSON.stringify(fc.args ?? {}).length;
			} catch {}
		}
	}
	return total;
}

function estimateStaticChars(
	systemInstruction?: string,
	tools?: FunctionDeclaration[],
): number {
	let total = systemInstruction ? systemInstruction.length + 16 : 0;
	if (tools && tools.length > 0) {
		try {
			total += JSON.stringify(tools).length;
		} catch {}
	}
	return total;
}

function estimatePayloadSize(
	messages: ChatMessage[],
	staticChars: number,
): { totalChars: number; mediaCount: number } {
	let totalChars = staticChars;
	let mediaCount = 0;

	for (const msg of messages) {
		totalChars += estimateMessageChars(msg);
		if (msg.media) {
			mediaCount += Array.isArray(msg.media) ? msg.media.length : 1;
		}
	}

	return { totalChars, mediaCount };
}

function estimateTokens(
	totalChars: number,
	mediaCount: number,
	charsPerToken = DEFAULT_CHARS_PER_TOKEN,
): number {
	const safeRatio = Math.max(1.5, Math.min(8, charsPerToken));
	return Math.ceil(totalChars / safeRatio) + mediaCount * IMAGE_TOKEN_ESTIMATE;
}

/**
 * Calibrates the chars-per-token ratio from an actual API usage response.
 */
export function calibrateCharsPerToken(
	prevChars: number,
	prevMediaCount: number,
	actualPromptTokens: number,
): number | undefined {
	const textTokens = actualPromptTokens - prevMediaCount * IMAGE_TOKEN_ESTIMATE;
	if (textTokens <= 100 || prevChars <= 0) return undefined;
	const ratio = prevChars / textTokens;
	return Math.max(1.5, Math.min(8, ratio));
}

function findActiveTurnIndex(list: ChatMessage[]): number {
	for (let i = list.length - 1; i >= 0; i--) {
		const m = list[i];
		const isNotice =
			typeof m?.content === "string" && m.content.startsWith("[Agent Notice]");
		if (m?.role === "user" && !isNotice) {
			if (i > 0 && list[i - 1]?.role === "tool") continue;
			return i;
		}
	}
	return Math.max(0, list.length - 1);
}

function computeDropCount(working: ChatMessage[], activeIdx: number): number {
	let count = 1;
	// Drop user + following assistant pair together when before activeIdx
	if (
		working[0]?.role === "user" &&
		working[1]?.role === "assistant" &&
		activeIdx >= 2
	) {
		count = 2;
	}
	// Never leave orphaned `tool` messages after dropping their preceding assistant(toolCalls)
	while (count < activeIdx && working[count]?.role === "tool") {
		count++;
	}
	return count;
}

function dropOldestHistoryTurns(
	working: ChatMessage[],
	staticChars: number,
	targetTokenBudget: number,
	ratio: number,
): {
	droppedTurns: number;
	droppedMessages: ChatMessage[];
	totalChars: number;
	mediaCount: number;
	tokens: number;
} {
	let droppedTurns = 0;
	const droppedMessages: ChatMessage[] = [];
	let size = estimatePayloadSize(working, staticChars);
	let tokens = estimateTokens(size.totalChars, size.mediaCount, ratio);

	while (tokens > targetTokenBudget) {
		const activeIdx = findActiveTurnIndex(working);
		if (activeIdx <= 0) break;

		const count = computeDropCount(working, activeIdx);
		const removed = working.splice(0, count);
		droppedMessages.push(...removed);
		droppedTurns += count;

		size = estimatePayloadSize(working, staticChars);
		tokens = estimateTokens(size.totalChars, size.mediaCount, ratio);
	}

	return {
		droppedTurns,
		droppedMessages,
		totalChars: size.totalChars,
		mediaCount: size.mediaCount,
		tokens,
	};
}

export interface ContextBudgetResult {
	messages: ChatMessage[];
	estimatedTokens: number;
	totalChars: number;
	mediaCount: number;
	droppedTurns: number;
	droppedMessages: ChatMessage[];
}

/**
 * Fits messages into the configured model context window using progressive
 * compaction:
 * 1. Always compact tool results older than the most recent 4 messages.
 * 2. If over char or token budget, compact older non-tool text messages.
 * 3. If still over token budget, drop oldest historical user/assistant turns
 *    while preserving the active user turn and active tool-call chain.
 * 4. As a last resort, aggressively trim oversized tool payloads.
 */
export function fitMessagesToContextWindow(
	messages: ChatMessage[],
	options: ContextBudgetOptions,
): ContextBudgetResult {
	const ratio = options.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
	const inputTokenBudget = Math.max(
		1024,
		options.maxContextTokens - options.maxOutputTokens - SAFETY_MARGIN_TOKENS,
	);
	const staticChars = estimateStaticChars(
		options.systemInstruction,
		options.tools,
	);

	// Preserve 100% append-only prefix for KV caching while comfortably below
	// the high-water mark (75% of input token budget and char fallback).
	const initialSize = estimatePayloadSize(messages, staticChars);
	const initialTokens = estimateTokens(
		initialSize.totalChars,
		initialSize.mediaCount,
		ratio,
	);
	const highWaterTokens = Math.floor(
		inputTokenBudget * COMPACT_HIGH_WATER_RATIO,
	);
	if (
		initialTokens <= highWaterTokens &&
		initialSize.totalChars <= options.maxCharsFallback
	) {
		return {
			messages,
			estimatedTokens: initialTokens,
			totalChars: initialSize.totalChars,
			mediaCount: initialSize.mediaCount,
			droppedTurns: 0,
			droppedMessages: [],
		};
	}

	let working = [...messages];

	// Stage 1: Compact older tool results (and older text if over budget)
	if (working.length > COMPACT_KEEP_RECENT_TURNS + 1) {
		const cutoff = Math.max(1, working.length - COMPACT_KEEP_RECENT_TURNS);
		const shrinkText =
			initialSize.totalChars > options.maxCharsFallback ||
			initialTokens > inputTokenBudget;
		for (let i = 0; i < cutoff; i++) {
			const msg = working[i];
			if (msg) working[i] = compactMessage(msg, shrinkText);
		}
	}

	// Stage 2: Progressively drop oldest history turns down to the 65% low-water
	// target (hysteresis) so prepending a rolling summary stays safely under
	// budget and subsequent turns preserve KV prefix cache.
	const lowWaterTarget = Math.max(
		1024,
		Math.floor(inputTokenBudget * COMPACT_LOW_WATER_RATIO),
	);
	let { droppedTurns, droppedMessages, totalChars, mediaCount, tokens } =
		dropOldestHistoryTurns(working, staticChars, lowWaterTarget, ratio);

	// Stage 3: Last resort — aggressively trim any remaining oversized tool results
	let aggressiveTrim = false;
	if (tokens > inputTokenBudget) {
		aggressiveTrim = true;
		working = working.map((msg) =>
			msg.role === "tool"
				? compactToolMessage(msg, 400, AGGRESSIVE_TOOL_FIELD_LIMIT)
				: msg,
		);
		const finalSize = estimatePayloadSize(working, staticChars);
		totalChars = finalSize.totalChars;
		mediaCount = finalSize.mediaCount;
		tokens = estimateTokens(totalChars, mediaCount, ratio);
	}

	log.info(
		`Compacted context: ~${initialTokens} -> ~${tokens} tokens (budget=${inputTokenBudget}, droppedTurns=${droppedTurns}${aggressiveTrim ? ", aggressiveToolTrim=true" : ""}).`,
	);

	return {
		messages: working,
		estimatedTokens: tokens,
		totalChars,
		mediaCount,
		droppedTurns,
		droppedMessages,
	};
}

import logger from "../../utils/logger";
import { openAiProvider } from "./openAiProvider";
import {
	CONVERSATION_SUMMARY_CLOSE_TAG,
	CONVERSATION_SUMMARY_OPEN_TAG,
	type ContextBudgetOptions,
	type ContextBudgetResult,
	fitMessagesToContextWindow,
} from "./tokenBudget";
import type { ChatMessage } from "./types";

const MAX_LINE_CHARS = 400;
const MAX_INPUT_CHARS = 8_000;
const MAX_SUMMARY_CHARS = 1_200;
const SUMMARY_FRAMING_CHARS = 16;
const DEFAULT_CHARS_PER_TOKEN = 3.6;

const log = logger.child("RollingSummary");

const ROLLING_SUMMARY_SCHEMA: Record<string, unknown> = {
	type: "OBJECT",
	properties: {
		summary: {
			type: "STRING",
			description:
				"Concise bullet summary (max 150 words) preserving user goals, key decisions, file paths, tool findings, and open items.",
		},
	},
	required: ["summary"],
};

function extractSummaryBody(msg: ChatMessage): string | null {
	if (msg.role !== "user" || typeof msg.content !== "string") return null;
	const trimmed = msg.content.trim();
	if (
		!trimmed.startsWith(CONVERSATION_SUMMARY_OPEN_TAG) ||
		!trimmed.endsWith(CONVERSATION_SUMMARY_CLOSE_TAG)
	) {
		return null;
	}
	return trimmed
		.slice(
			CONVERSATION_SUMMARY_OPEN_TAG.length,
			trimmed.length - CONVERSATION_SUMMARY_CLOSE_TAG.length,
		)
		.trim();
}

function formatDroppedMessages(messages: ChatMessage[]): string {
	const lines: string[] = [];
	let totalChars = 0;

	for (const msg of messages) {
		const raw = typeof msg.content === "string" ? msg.content.trim() : "";
		if (!raw && (!msg.toolCalls || msg.toolCalls.length === 0)) continue;

		const roleLabel =
			msg.role === "tool" ? `tool(${msg.toolName || "unknown"})` : msg.role;
		const callNote =
			msg.toolCalls && msg.toolCalls.length > 0
				? ` [called: ${msg.toolCalls.map((c) => c.name).join(", ")}]`
				: "";
		const snippet = raw.replace(/\s+/g, " ").slice(0, MAX_LINE_CHARS);
		const line = `- ${roleLabel}${callNote}: ${snippet}`;

		if (totalChars + line.length > MAX_INPUT_CHARS) break;
		lines.push(line);
		totalChars += line.length;
	}

	return lines.join("\n");
}

async function summarizeDroppedTurns(
	dropped: ChatMessage[],
	priorSummary: string | null,
	options: { chatId?: string; userId?: number; signal?: AbortSignal },
): Promise<string | null> {
	if (options.signal?.aborted) return null;
	const transcript = formatDroppedMessages(dropped);
	if (!transcript) return priorSummary;

	const prompt = [
		priorSummary ? `Existing summary:\n${priorSummary}\n` : "",
		`Earlier conversation turns being compacted:\n${transcript}\n`,
		"Produce one updated, concise bullet summary (max 150 words) capturing user goals, key decisions, concrete facts/paths/IDs, tool outcomes, and unresolved items. Preserve the language of the conversation.",
	]
		.filter(Boolean)
		.join("\n");

	try {
		const res = await openAiProvider.generateStructured<{
			summary?: string | null;
		}>(
			prompt,
			ROLLING_SUMMARY_SCHEMA,
			"Compress earlier conversation turns into a concise factual rolling summary.",
			options.signal,
			{
				chatId: options.chatId,
				userId: options.userId,
				callType: "summary",
			},
			"fast",
		);
		const text =
			typeof res?.summary === "string"
				? res.summary.trim().slice(0, MAX_SUMMARY_CHARS)
				: "";
		return text || priorSummary;
	} catch (err) {
		if (options.signal?.aborted) return null;
		log.warn("Failed to generate rolling summary; keeping prior summary:", err);
		return priorSummary;
	}
}

export interface RollingCompactionResult extends ContextBudgetResult {
	summarized: boolean;
}

/**
 * Fits messages into the context window; if older turns had to be dropped,
 * compresses them via the fast-tier LLM into a single leading
 * `<conversation_summary>` block instead of discarding their context.
 * Zero extra LLM calls when below the 75% high-water compaction mark.
 */
export async function fitWithRollingSummary(
	messages: ChatMessage[],
	budgetOptions: ContextBudgetOptions,
	summaryOptions: { chatId?: string; userId?: number; signal?: AbortSignal },
): Promise<RollingCompactionResult> {
	const fitted = fitMessagesToContextWindow(messages, budgetOptions);
	if (fitted.droppedMessages.length === 0) {
		return { ...fitted, summarized: false };
	}

	let priorSummary: string | null = null;
	const newlyDropped: ChatMessage[] = [];

	for (const msg of fitted.droppedMessages) {
		const existing = extractSummaryBody(msg);
		if (existing !== null) {
			priorSummary = existing;
		} else {
			newlyDropped.push(msg);
		}
	}

	// If only a prior summary was dropped to reclaim budget, do not re-prepend it.
	if (newlyDropped.length === 0) {
		return { ...fitted, summarized: false };
	}

	const summary = await summarizeDroppedTurns(
		newlyDropped,
		priorSummary,
		summaryOptions,
	);
	if (!summary || summaryOptions.signal?.aborted) {
		return { ...fitted, summarized: false };
	}

	const summaryMsg: ChatMessage = {
		role: "user",
		content: `${CONVERSATION_SUMMARY_OPEN_TAG}\n${summary}\n${CONVERSATION_SUMMARY_CLOSE_TAG}`,
	};
	const summaryChars =
		(summaryMsg.content?.length ?? 0) + SUMMARY_FRAMING_CHARS;
	const ratio = budgetOptions.charsPerToken ?? DEFAULT_CHARS_PER_TOKEN;
	const summaryTokens = Math.ceil(summaryChars / ratio);

	log.info(
		`Rolled ${newlyDropped.length} dropped message(s) into <conversation_summary> (${summaryChars} chars, ~${summaryTokens} tokens, mergedPrior=${Boolean(priorSummary)}).`,
	);

	return {
		...fitted,
		messages: [summaryMsg, ...fitted.messages],
		totalChars: fitted.totalChars + summaryChars,
		estimatedTokens: fitted.estimatedTokens + summaryTokens,
		summarized: true,
	};
}

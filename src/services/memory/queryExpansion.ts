import { CONFIG } from "../../config";
import type { MessageRow } from "../../db/repository";
import logger from "../../utils/logger";
import { cleanUserText, foldTurkishText } from "../../utils/text";
import { openAiProvider } from "../llm/openAiProvider";
import { QUERY_REWRITE_TIMEOUT_MS } from "./constants";

// Matched against Turkish-folded ASCII text so word boundaries (`\b`) work
// reliably for words like "şu", "şunu", "orası", "burası", "bahsettiği", "dediği".
const ANAPHORIC_TRIGGERS =
	/\b(?:o|onun|ona|onlar|orasi|oraya|oradan|orada|burasi|buraya|neredeydi|nerede|kim|kimdi|kimin|ne|neydi|nedir|ne zaman|hangisi|bu|bunu|bunun|buna|su|sunu|bahsettigin|bahsettigi|dedigin|dedigi|bahsettigimiz|what|where|who|when|which|it|that|there|they|him|her)\b/i;

export interface ResolvedRetrievalQueries {
	semanticQuery: string;
	ftsQuery: string;
	usedLlmRewrite: boolean;
	rewriteLatencyMs: number;
}

interface QueryRewritePayload {
	semantic_query?: string | null;
	fts_keywords?: string[] | null;
}

const QUERY_REWRITE_SCHEMA: Record<string, unknown> = {
	type: "OBJECT",
	properties: {
		semantic_query: {
			type: "STRING",
			description:
				"Standalone, self-contained search query resolving pronouns/references using recent chat context, in the same language as the user.",
		},
		fts_keywords: {
			type: "ARRAY",
			items: { type: "STRING" },
			description:
				"3 to 6 crisp keywords or entity/person names for full-text lookup.",
		},
	},
	required: ["semantic_query", "fts_keywords"],
};

export function isAnaphoricQuery(query: string): boolean {
	const folded = foldTurkishText(query.trim());
	if (!folded) return false;
	return ANAPHORIC_TRIGGERS.test(folded);
}

function shouldRewriteQuery(
	cleanQuery: string,
	history: MessageRow[],
	replyToText?: string,
): boolean {
	if (replyToText?.trim()) return true;
	if (isAnaphoricQuery(cleanQuery)) return true;
	// Short follow-up questions in an active conversation often omit the subject.
	if (
		cleanQuery.length < 28 &&
		history.length > 0 &&
		cleanQuery.includes("?")
	) {
		return true;
	}
	return false;
}

function extractRecentContextLines(
	cleanQuery: string,
	history: MessageRow[],
	replyToText?: string,
): string[] {
	const lines: string[] = [];
	if (replyToText?.trim()) {
		lines.push(`Replied-to message: ${cleanUserText(replyToText)}`);
	}
	if (history.length > 0) {
		const recent = history
			.slice(-4)
			.filter((m) => m.text?.trim())
			.map((m) => {
				const speaker = m.is_bot_reply ? "Assistant" : m.first_name || "User";
				return `${speaker}: ${cleanUserText(m.text)}`;
			})
			.filter((line) => !line.endsWith(`: ${cleanQuery}`));
		lines.push(...recent.slice(-3));
	}
	return lines;
}

function buildHeuristicQueries(
	cleanQuery: string,
	history: MessageRow[],
	activeTopic?: string,
	replyToText?: string,
): { semanticQuery: string; ftsQuery: string } {
	const replyClean = replyToText ? cleanUserText(replyToText) : "";
	if (!shouldRewriteQuery(cleanQuery, history, replyClean)) {
		return { semanticQuery: cleanQuery, ftsQuery: cleanQuery };
	}

	const semanticParts: string[] = [];
	if (replyClean) {
		semanticParts.push(replyClean);
	} else if (history.length > 0) {
		const recentUserMsgs = history
			.slice(-4)
			.filter((m) => !m.is_bot_reply && m.text?.trim())
			.map((m) => cleanUserText(m.text))
			.filter((t) => t && t !== cleanQuery);
		if (recentUserMsgs.length > 0) {
			semanticParts.push(recentUserMsgs.slice(-1)[0]);
		}
	}

	semanticParts.push(cleanQuery);

	if (
		semanticParts.length === 1 &&
		activeTopic &&
		activeTopic !== "General chat is going on, no specific topic."
	) {
		semanticParts.unshift(activeTopic);
	}

	const semanticQuery = semanticParts.join(" ").trim() || cleanQuery;
	// Keep FTS clean: only combine query + direct replied-to text (avoid noisy chat history).
	const ftsQuery = replyClean ? `${cleanQuery} ${replyClean}` : cleanQuery;
	return { semanticQuery, ftsQuery };
}

/**
 * Decouples dense semantic query from FTS5 keyword query. Uses a fast mini-LLM
 * rewrite ONLY on anaphoric, reply-to, or short ambiguous turns (guarded by a
 * strict timeout and heuristic fallback).
 */
export async function resolveRetrievalQueries(
	query: string,
	options: {
		chatId?: string;
		history?: MessageRow[];
		activeTopic?: string;
		replyToText?: string;
		allowLlmRewrite?: boolean;
	} = {},
): Promise<ResolvedRetrievalQueries> {
	const cleanQuery = query.trim();
	const history = options.history ?? [];
	const heuristic = buildHeuristicQueries(
		cleanQuery,
		history,
		options.activeTopic,
		options.replyToText,
	);

	const wantsLlm =
		(options.allowLlmRewrite ?? CONFIG.ENABLE_QUERY_REWRITE) &&
		shouldRewriteQuery(cleanQuery, history, options.replyToText);

	if (!wantsLlm) {
		return {
			...heuristic,
			usedLlmRewrite: false,
			rewriteLatencyMs: 0,
		};
	}

	const contextLines = extractRecentContextLines(
		cleanQuery,
		history,
		options.replyToText,
	);
	if (contextLines.length === 0) {
		return {
			...heuristic,
			usedLlmRewrite: false,
			rewriteLatencyMs: 0,
		};
	}

	const started = performance.now();
	const prompt = `Rewrite the user's message into a standalone memory search query and concise FTS keywords using the recent chat context. Keep names/entities intact and preserve the original language (Turkish or English).

Recent context:
${contextLines.join("\n")}

User message:
${cleanQuery}`;

	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), QUERY_REWRITE_TIMEOUT_MS);
	try {
		const result = await openAiProvider.generateStructured<QueryRewritePayload>(
			prompt,
			QUERY_REWRITE_SCHEMA,
			"Resolve pronouns and conversational references into a standalone memory search query and FTS keywords.",
			controller.signal,
			{ chatId: options.chatId, callType: "memory" },
		);
		const elapsed = Math.round(performance.now() - started);

		if (result?.semantic_query?.trim()) {
			const ftsKeywords = Array.isArray(result.fts_keywords)
				? result.fts_keywords
						.filter(
							(k): k is string => typeof k === "string" && k.trim().length > 0,
						)
						.join(" ")
				: "";
			return {
				semanticQuery: result.semantic_query.trim(),
				ftsQuery: ftsKeywords || result.semantic_query.trim(),
				usedLlmRewrite: true,
				rewriteLatencyMs: elapsed,
			};
		}
	} catch (error) {
		logger.debug(
			"[Memory RAG] Conditional query rewrite failed or timed out; using heuristic:",
			error,
		);
	} finally {
		clearTimeout(timer);
	}

	return {
		...heuristic,
		usedLlmRewrite: false,
		rewriteLatencyMs: Math.round(performance.now() - started),
	};
}

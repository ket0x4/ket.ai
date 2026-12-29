import type { MessageRow } from "../../db/repository";
import { cleanUserText, foldTurkishText } from "../../utils/text";

// Matched against Turkish-folded ASCII text so word boundaries (`\b`) work
// reliably for words like "şu", "şunu", "orası", "burası", "bahsettiği", "dediği".
const ANAPHORIC_TRIGGERS =
	/\b(?:o|onun|ona|onlar|orasi|oraya|oradan|orada|burasi|buraya|neredeydi|nerede|kim|kimdi|kimin|ne|neydi|nedir|ne zaman|hangisi|bu|bunu|bunun|buna|su|sunu|bahsettigin|bahsettigi|dedigin|dedigi|bahsettigimiz|what|where|who|when|which|it|that|there|they|him|her)\b/i;

export function isAnaphoricQuery(query: string): boolean {
	const folded = foldTurkishText(query.trim());
	if (!folded) return false;
	return ANAPHORIC_TRIGGERS.test(folded);
}

/**
 * Enriches a RAG retrieval query with recent conversational context if
 * anaphora/pronouns or short contextual questions are detected.
 */
export function expandContextualQuery(
	query: string,
	history: MessageRow[] = [],
	activeTopic?: string,
): string {
	const cleanQuery = query.trim();
	if (!isAnaphoricQuery(cleanQuery)) {
		return cleanQuery;
	}

	let contextSnippet = "";
	if (history.length > 0) {
		const recentUserMsgs = history
			.slice(-4)
			.filter((m) => !m.is_bot_reply && m.text?.trim())
			.map((m) => cleanUserText(m.text))
			.filter((t) => t && t !== cleanQuery);

		if (recentUserMsgs.length > 0) {
			contextSnippet = recentUserMsgs.slice(-2).join(" ");
		}
	}

	const parts: string[] = [];
	if (contextSnippet) {
		parts.push(contextSnippet);
	}
	if (cleanQuery) {
		parts.push(cleanQuery);
	}
	if (
		!contextSnippet &&
		activeTopic &&
		activeTopic !== "General chat is going on, no specific topic."
	) {
		parts.push(`Topic: ${activeTopic}`);
	}

	return parts.join(" | ") || cleanQuery;
}

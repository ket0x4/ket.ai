import logger from "../../utils/logger";
import { stripEmoji } from "../../utils/text";

const THINK_BLOCK_REGEX = /<think>[\s\S]*?<\/think>/gi;

/**
 * Post-processes model replies: strips `<think>` blocks, suppresses stray
 * empty bracket payloads, and enforces the global no-emoji rule without
 * mangling legitimate JSON answers.
 */
export function parseAndProcessReply(
	responseText: string,
	traceId: string,
): string {
	const cleaned = (responseText || "").replace(THINK_BLOCK_REGEX, "").trim();
	if (!cleaned) {
		return "";
	}

	if (
		cleaned === "}" ||
		cleaned === "{" ||
		cleaned === "[]" ||
		cleaned === "{}"
	) {
		logger.warn(
			`[LLM:${traceId}] Model returned stray bracket/empty payload: "${cleaned}". Suppressing reply.`,
		);
		return "";
	}

	return stripEmoji(cleaned).trim();
}

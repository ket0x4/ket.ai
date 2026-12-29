import { CONFIG } from "../../config";
import type { MessageRow } from "../../db/repository";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { jobManager } from "../jobs";
import { openAiProvider } from "./openAiProvider";

const TOPIC_SUMMARY_SCHEMA: Record<string, unknown> = {
	type: "OBJECT",
	properties: {
		summary: {
			type: "STRING",
			description: "1-2 sentence summary of the current chat topic.",
		},
	},
	required: ["summary"],
};

export async function summarizeTopic(
	history: MessageRow[],
	chatId?: string,
): Promise<string> {
	try {
		if (history.length === 0) return "";

		const lines = history
			.slice(-20)
			.map((msg) => {
				const sender = msg.is_bot_reply ? "ket.ai" : msg.first_name || "User";
				const text = (msg.text || "[Media]").slice(0, 150);
				return `${sender}: ${text}`;
			})
			.join("\n");

		const parsed = await openAiProvider.generateStructured<{
			summary?: string;
		}>(
			`Summarize the main topic of this chat in 1-2 short sentences:\n\n${lines}`,
			TOPIC_SUMMARY_SCHEMA,
			"Summarize group chat topics concisely.",
			undefined,
			{ chatId, callType: "summary" },
		);

		return typeof parsed?.summary === "string" ? parsed.summary.trim() : "";
	} catch (error) {
		logger.error("Error in summarizeTopic:", error);
		return "";
	}
}

/**
 * Keeps the per-chat topic summary fresh using persistent `chat_job_state`
 * cursors and single-flight locking via `jobManager`.
 */
export async function ensureTopicSummary(
	chatIdStr: string,
	currentTopic: string | null,
): Promise<string> {
	if (!CONFIG.ENABLE_SPONTANEOUS_REPLIES) {
		return currentTopic || "";
	}
	const chat = Repository.getChat(chatIdStr);
	if (chat && chat.spontaneous_enabled === 0) {
		return currentTopic || "";
	}

	const jobState = Repository.getChatJobState(chatIdStr);
	const newMessages = Repository.countMessagesAfterId(
		chatIdStr,
		jobState.last_topic_msg_id,
	);
	const shouldSummarize =
		(!currentTopic && newMessages >= 6) || newMessages >= 10;

	if (shouldSummarize) {
		jobManager.enqueue(`topic:${chatIdStr}`, async () => {
			const latestRowId = Repository.getLatestMessageRowId(chatIdStr);
			const history = Repository.getRecentMessages(chatIdStr, 20);
			const summary = await summarizeTopic(history, chatIdStr);
			if (summary) {
				Repository.updateChatSettings(chatIdStr, {
					current_topic: summary,
				});
				Repository.updateChatJobState(chatIdStr, {
					last_topic_msg_id: latestRowId,
				});
				logger.info(
					`[Summarizer] Updated topic summary for ${chatIdStr}: "${summary}"`,
				);
			}
		});
	}

	return currentTopic || "";
}

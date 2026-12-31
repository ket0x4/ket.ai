import type { Bot, Context } from "grammy";
import { CONFIG } from "../config";
import { Repository } from "../db/repository/index";
import { LlmService } from "../services/llm/index";
import {
	downloadMediaOrReply,
	isDirectMediaInteraction,
	runMediaTurn,
} from "../services/mediaHelper";
import {
	prepareDocumentContext,
	stageDocumentInWorkspace,
} from "../services/perception/documentPerception";
import logger from "../utils/logger";

async function processDocumentMessage(ctx: Context): Promise<void> {
	const msg = ctx.message;
	const doc = msg?.document;
	if (!msg || !doc) return;

	const logPrefix = "[Document]";
	await runMediaTurn(ctx, {
		logPrefix,
		fallbackErrorMessage: CONFIG.MESSAGES.document_processing_failed,
		run: async ({ chatIdStr, currentTopic, notifier, signal, onEvent }) => {
			logger.info(
				`${logPrefix} Downloading document '${doc.file_name || "file"}' (${doc.file_size || 0} bytes) in chat ${chatIdStr}...`,
			);

			const downloadResult = await downloadMediaOrReply(
				ctx,
				"document",
				msg.message_id,
				notifier,
			);
			if (!downloadResult) return null;

			const docContext = prepareDocumentContext(
				downloadResult.buffer,
				doc.file_name || "document.bin",
				doc.mime_type,
			);

			await stageDocumentInWorkspace(
				chatIdStr,
				docContext.fileName,
				downloadResult.buffer,
			).catch((stageErr) => {
				logger.warn(
					`${logPrefix} Error staging '${docContext.fileName}' in workspace:`,
					stageErr,
				);
			});

			const history = Repository.getRecentMessages(
				chatIdStr,
				CONFIG.CHAT_HISTORY_LIMIT,
			);

			const targetMessage = {
				messageId: msg.message_id,
				userId: ctx.from?.id || 0,
				userName: ctx.from?.first_name || "User",
				userUsername: ctx.from?.username || undefined,
				text: msg.caption || `[Document: ${doc.file_name || "file"}]`,
				sentAt: msg.date,
			};

			return LlmService.generateReply({
				history,
				topicSummary: currentTopic || "",
				chatId: chatIdStr,
				media: docContext.mediaPayload,
				document: docContext,
				targetMessage,
				signal,
				onEvent,
			});
		},
	});
}

export function registerDocumentHandlers(bot: Bot) {
	bot.on("message:document", async (ctx) => {
		if (!ctx.message.document) return;
		if (!isDirectMediaInteraction(ctx, "Document")) return;
		await processDocumentMessage(ctx);
	});
}

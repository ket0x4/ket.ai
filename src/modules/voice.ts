import type { Bot } from "grammy";
import { CONFIG } from "../config/index";
import { Repository } from "../db/repository";
import { LlmService } from "../services/llm/index";
import {
	isDirectMediaInteraction,
	processMediaInteraction,
} from "../services/mediaHelper";
import { transcribeAudio } from "../services/perception/mediaPerception";
import logger from "../utils/logger";
import { getAudioMimeType } from "../utils/mediaDownloader";

function formatHeardQuote(transcript: string): string {
	return transcript
		.trim()
		.split("\n")
		.map((line, i) => (i === 0 ? `>! heard: ${line}` : `> ${line}`))
		.join("\n");
}

export function registerVoiceHandlers(bot: Bot) {
	bot.on("message:voice", async (ctx) => {
		if (!isDirectMediaInteraction(ctx, "Voice")) {
			return;
		}

		await processMediaInteraction(ctx, {
			mediaType: "voice",
			resolveMimeType: (downloadResult) =>
				getAudioMimeType(downloadResult.filePath),
			generateReply: async ({
				buffer,
				mimeType,
				history,
				activeTopic,
				targetMessage,
				signal,
				onEvent,
				notifier,
			}) => {
				await notifier.setPhase(CONFIG.MESSAGES.voice_transcribing);
				logger.info(
					"[Voice] Transcribing voice message using the audio transcription model...",
				);
				const transcription = await transcribeAudio(buffer, mimeType);
				if (signal.aborted) return "";

				const cleanTranscription = transcription.trim();
				if (!cleanTranscription) {
					return CONFIG.MESSAGES.voice_empty_transcript;
				}

				const formattedText = `[Voice Message]: ${cleanTranscription}`;
				const chatIdStr = ctx.chat?.id.toString();
				const msgId = ctx.message?.message_id;

				if (chatIdStr && msgId) {
					Repository.updateMessageText(chatIdStr, msgId, formattedText);
				}

				const reply = await LlmService.generateReply({
					history,
					topicSummary: activeTopic,
					chatId: chatIdStr,
					targetMessage: { ...targetMessage, text: formattedText },
					signal,
					onEvent,
				});

				if (!reply.trim()) return "";
				return `${formatHeardQuote(cleanTranscription)}\n\n${reply}`;
			},
			fallbackErrorMessage: CONFIG.MESSAGES.voice_processing_failed,
		});
	});
}

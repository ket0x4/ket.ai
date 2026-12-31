import type { Bot, Context } from "grammy";
import { mergeAgentEventHandlers } from "../agent/index";
import { createToolNotifier, finishGeneration } from "../bot/ui/index";
import { CONFIG } from "../config";
import { Repository } from "../db/repository/index";
import { startGeneration } from "../services/bot/generation";
import {
	botUsername,
	type QueuedNote,
	runChatTurn,
	withChatLock,
	withTyping,
} from "../services/bot/index";
import { checkRateLimit, shouldNotifyOnce } from "../services/bot/rateLimit";
import {
	type GeneratedMediaArtifact,
	LlmService,
	type ReplyContextInfo,
	type TargetMessageInfo,
} from "../services/llm/index";
import { checkAndRunBackgroundMemoryExtraction } from "../services/memory/memoryWorker";
import logger from "../utils/logger";
import {
	resolveRepliedDocument,
	resolveRepliedMedia,
} from "./chat/repliedMedia";

const COOLDOWN_SECONDS = 300; // 5 minutes cooldown between random replies

function extractReplyMessageText(
	replyToMsg: NonNullable<NonNullable<Context["message"]>["reply_to_message"]>,
	chatIdStr: string,
): string {
	if (replyToMsg.text) return replyToMsg.text;
	if (replyToMsg.caption) return replyToMsg.caption;

	const dbMsg = Repository.getMessageWithUser(chatIdStr, replyToMsg.message_id);
	if (
		dbMsg?.text &&
		!dbMsg.text.startsWith("[Photo]") &&
		!dbMsg.text.startsWith("[Document]")
	) {
		return dbMsg.text;
	}

	if (replyToMsg.photo) return "[Photo]";
	if (replyToMsg.document) {
		return `[Document: ${replyToMsg.document.file_name || "file"}]`;
	}
	if (replyToMsg.voice || replyToMsg.audio) {
		return dbMsg?.text || "[Voice Message]";
	}

	if (dbMsg?.text) return dbMsg.text;

	return "[Media]";
}

function resolveReplyContext(
	ctx: Context,
	chatIdStr: string,
): ReplyContextInfo | undefined {
	const replyToMsg = ctx.message?.reply_to_message;
	if (!replyToMsg) return undefined;

	const replyMsgId = replyToMsg.message_id;
	const from = replyToMsg.from;
	const isBot = Boolean(
		from?.is_bot || (from?.username && from.username === botUsername),
	);
	const senderName = isBot ? "ket.ai (assistant)" : from?.first_name || "User";
	const senderUsername = from?.username || undefined;
	const text = extractReplyMessageText(replyToMsg, chatIdStr);

	return {
		messageId: replyMsgId,
		senderId: from?.id,
		senderName,
		senderUsername,
		isBot,
		text,
	};
}

/**
 * Checks whether a group message has more than a single word so the bot
 * skips one-word messages ("ok", "lol", "tamam", single URLs, etc.).
 */
function isMessageWorthyOfSpontaneous(text: string): boolean {
	const cleaned = text
		.replace(/https?:\/\/\S+/gi, "")
		.replace(/@\w+/g, "")
		.trim();

	return cleaned.split(/\s+/).filter(Boolean).length > 1;
}

async function generateAndSendReply(
	ctx: Context,
	chatIdStr: string,
	isSpontaneous: boolean,
	replyToMessageId?: number,
	targetMessage?: TargetMessageInfo,
	queued?: QueuedNote,
): Promise<void> {
	const chatSettings = Repository.getChat(chatIdStr);
	if (!chatSettings) {
		if (queued && ctx.chat) {
			await ctx.api
				.deleteMessage(ctx.chat.id, queued.messageId)
				.catch(() => {});
		}
		return;
	}

	const logPrefix = isSpontaneous ? "[Spontaneous]" : "[Chat]";
	const notifier = createToolNotifier(ctx, replyToMessageId, logPrefix, queued);

	const genLimit = CONFIG.RATE_LIMIT_GENERATIONS_PER_MINUTE;
	if (!checkRateLimit(`gen:${chatIdStr}`, genLimit)) {
		logger.warn(
			`[RateLimit] Skipping generation for chat ${chatIdStr}: exceeded ${genLimit} generations/min`,
		);
		await notifier.cleanup();
		if (!isSpontaneous && shouldNotifyOnce(`gen-notice:${chatIdStr}`)) {
			await ctx
				.reply(CONFIG.MESSAGES.chat_rate_limited, {
					...(replyToMessageId
						? {
								reply_parameters: {
									message_id: replyToMessageId,
									allow_sending_without_reply: true,
								},
							}
						: {}),
				})
				.catch(() => {});
		}
		return;
	}

	// Concurrency: fetch history, replied photo, and replied document in parallel.
	// Topic summary refreshes in the background after the reply so it never adds latency.
	const activeTopic = chatSettings.current_topic || "";
	const [history, mediaPayload, documentPayload] = await Promise.all([
		Promise.resolve(
			Repository.getRecentMessages(chatIdStr, CONFIG.CHAT_HISTORY_LIMIT),
		),
		resolveRepliedMedia(ctx, chatIdStr),
		resolveRepliedDocument(ctx, chatIdStr),
	]);

	const generatedArtifacts: GeneratedMediaArtifact[] = [];
	const generation = startGeneration(chatIdStr);
	let reply = "";
	try {
		reply = await LlmService.generateReply({
			history,
			topicSummary: activeTopic,
			isSpontaneous,
			chatId: chatIdStr,
			media: mediaPayload,
			document: documentPayload,
			targetMessage,
			signal: generation.signal,
			onEvent: mergeAgentEventHandlers(notifier.onEvent, (event) => {
				if (event.type === "media-generated") {
					generatedArtifacts.push(...event.media);
				}
			}),
		});
	} finally {
		generation.finish();
	}

	await finishGeneration(ctx, notifier, {
		reply,
		artifacts: generatedArtifacts,
		replyToMessageId,
		signal: generation.signal,
		logPrefix,
	});

	void LlmService.ensureTopicSummary(
		chatIdStr,
		chatSettings.current_topic,
	).catch(() => {});
}

function checkDirectInteraction(
	text: string,
	msg: NonNullable<Context["message"]>,
	chat: NonNullable<Context["chat"]>,
): boolean {
	const botName = botUsername || "ket";
	const nicknameRegex = new RegExp(
		`\\b${botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
		"i",
	);
	const containsNickname = nicknameRegex.test(text) || /\bket\b/i.test(text);
	const isMentioned = Boolean(botUsername && text.includes(`@${botUsername}`));
	const isReplyToBot = Boolean(
		botUsername && msg.reply_to_message?.from?.username === botUsername,
	);
	const isPrivateChat = chat.type === "private";

	return isMentioned || isReplyToBot || isPrivateChat || containsNickname;
}

async function trySpontaneousReply(
	ctx: Context,
	chatIdStr: string,
	chatSettings: NonNullable<ReturnType<typeof Repository.getChat>>,
	messageText: string,
): Promise<void> {
	if (!CONFIG.ENABLE_SPONTANEOUS_REPLIES) return;
	if ((chatSettings.spontaneous_enabled ?? 1) === 0) return;
	if (chatSettings.reply_probability <= 0) return;

	const now = Math.floor(Date.now() / 1000);
	const lastRandomReply = chatSettings.last_random_reply_at || 0;
	if (now - lastRandomReply < COOLDOWN_SECONDS) return;

	if (!isMessageWorthyOfSpontaneous(messageText)) return;

	const roll = Math.random();
	if (roll >= chatSettings.reply_probability) return;

	logger.info(
		`[Spontaneous] Rolling SUCCESS for chat ${chatIdStr} (Roll: ${roll.toFixed(4)} < ${chatSettings.reply_probability})`,
	);

	Repository.updateChatSettings(chatIdStr, {
		last_random_reply_at: now,
	});

	await withChatLock(chatIdStr, () =>
		withTyping(ctx, () => generateAndSendReply(ctx, chatIdStr, true)),
	);
}

export function registerChatHandlers(bot: Bot) {
	bot.on("message:text", async (ctx) => {
		const text = ctx.message.text;

		if (text.startsWith("/")) return;

		const chat = ctx.chat;
		const msg = ctx.message;
		const from = ctx.from;
		if (!chat || !msg || !from) return;

		const chatIdStr = chat.id.toString();

		checkAndRunBackgroundMemoryExtraction(chatIdStr).catch(() => {});

		const isDirectInteraction = checkDirectInteraction(text, msg, chat);

		const chatSettings = Repository.getChat(chatIdStr);
		if (!chatSettings) return;

		if (isDirectInteraction) {
			const targetMessage: TargetMessageInfo = {
				messageId: msg.message_id,
				userId: from.id,
				userName: from.first_name || "User",
				userUsername: from.username || undefined,
				text: msg.text || "",
				sentAt: msg.date,
				replyTo: resolveReplyContext(ctx, chatIdStr),
			};

			// Direct interaction: reply immediately, serialized per chat
			await runChatTurn(ctx, chatIdStr, msg.message_id, (queued) =>
				generateAndSendReply(
					ctx,
					chatIdStr,
					false,
					msg.message_id,
					targetMessage,
					queued,
				),
			);
			return;
		}

		// Check if we should trigger spontaneous participation (real users only)
		if (!from.is_bot) {
			await trySpontaneousReply(ctx, chatIdStr, chatSettings, text);
		}
	});
}

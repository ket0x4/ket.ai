import { type RunnerHandle, run } from "@grammyjs/runner";
import { CONFIG } from "../../config/index";
import { Repository } from "../../db/repository";
import { registerChatHandlers } from "../../modules/chat";
import { registerCommandHandlers } from "../../modules/commands";
import { registerDocumentHandlers } from "../../modules/document";
import { registerImageHandlers } from "../../modules/image";
import { registerVoiceHandlers } from "../../modules/voice";
import logger from "../../utils/logger";
import {
	checkBotWritePermission,
	formatChatFriendlyTitle,
	handleGroupAuth,
	handlePrivateChatAuth,
	syncChatTitles,
} from "./auth";
import { bot, botUsername, setBotUsername } from "./instance";
import {
	extractMessageMediaInfo,
	triggerBackgroundMediaPerception,
} from "./mediaPerception";
import { installOutgoingArchiveInterceptor } from "./outgoingArchive";
import { checkRateLimit, shouldNotifyOnce } from "./rateLimit";

export { withChatLock } from "./concurrency";
export { type QueuedNote, runChatTurn } from "./turn";
export { withTyping } from "./typing";
// Public API re-exports (preserves the original `services/bot` surface).
export { bot, botUsername };

// Sync outgoing Telegram API calls into SQLite as soon as the bot module loads.
installOutgoingArchiveInterceptor(bot);

// Handle to the concurrent long-polling runner, retained for graceful shutdown.
let runner: RunnerHandle | null = null;

// Opt-in/opt-out commands are the only interactions still processed for opted-out users.
const OPT_COMMAND_REGEX =
	/^\/(?:optin|opt_in|optout|opt_out)(?:@\w+)?(?:\s|$)/i;

function isOptCommandText(text: string): boolean {
	return OPT_COMMAND_REGEX.test(text.trim());
}

function isDirectedMessage(
	chatType: string | undefined,
	msg: {
		text?: string;
		caption?: string;
		reply_to_message?: { from?: { username?: string } };
	} | null,
): boolean {
	if (chatType === "private") return true;
	if (!msg) return false;
	const text = msg.text || msg.caption || "";
	if (text.startsWith("/")) return true;
	if (!botUsername) return false;
	return (
		text.includes(`@${botUsername}`) ||
		msg.reply_to_message?.from?.username === botUsername
	);
}

const BOT_COMMANDS = [
	{ command: "help", description: "Show available commands and capabilities" },
	{ command: "stop", description: "Cancel the current response" },
	{ command: "remember", description: "Save a fact to memory" },
	{ command: "app", description: "Open the admin and memory dashboard" },
	{
		command: "spontaneous",
		description: "Toggle spontaneous replies (Admin)",
	},
	{ command: "prob", description: "Set spontaneous reply probability (Admin)" },
	{
		command: "reset_sandbox",
		description: "Clear sandbox workspace files (Admin)",
	},
	{
		command: "reset",
		description: "Clear chat history, memories, and workspace (Admin)",
	},
	{ command: "optout", description: "Opt out of bot processing and memories" },
	{ command: "optin", description: "Opt back in to bot interactions" },
];

/**
 * Initializes and configures the bot.
 */
async function initBot() {
	logger.info("[Bot] Fetching bot metadata...");
	const me = await bot.api.getMe();
	setBotUsername(me.username);
	logger.info(`[Bot] Initialized as @${botUsername}`);

	void bot.api.setMyCommands(BOT_COMMANDS).catch((err) => {
		logger.warn("[Bot] Failed to register bot commands:", err);
	});

	// Global error handler so a single failing update never crashes the process.
	bot.catch((err) => {
		logger.error(
			`[Bot] Unhandled error while processing update ${err.ctx?.update.update_id}:`,
			err.error,
		);
	});

	Repository.initSeedAllowedChats(CONFIG.ALLOWED_CHAT_IDS);
	void syncChatTitles();

	bot.use(async (ctx, next) => {
		const chat = ctx.chat;
		if (!chat) return await next();

		const chatIdStr = chat.id.toString();
		const friendlyTitle = formatChatFriendlyTitle(chat, ctx.from);

		if (chat.type === "private") {
			const allowed = await handlePrivateChatAuth(ctx, chatIdStr);
			if (allowed) {
				Repository.upsertChat(chatIdStr, friendlyTitle, true);
				return await next();
			}
			return;
		}

		const isGroupAllowed = await handleGroupAuth(ctx, chatIdStr, chat.title);
		if (isGroupAllowed) {
			await next();
		}
	});

	// ponytail: Intercept at top-level middleware so opted-out users skip all message archiving,
	// media perception, and LLM handlers with zero DB overhead.
	bot.use(async (ctx, next) => {
		const from = ctx.from;
		if (!from || !Repository.isUserOptedOut(from.id)) {
			return await next();
		}

		if (isOptCommandText(ctx.message?.text || ctx.message?.caption || "")) {
			return await next();
		}

		// Completely ignore all other messages, photos, voice notes, and interactions
		logger.debug(
			`[OptOut] Ignored interaction from opted-out user ${from.id} (${from.first_name}) in chat ${ctx.chat?.id}`,
		);
	});

	bot.use(async (ctx, next) => {
		const from = ctx.from;
		if (!from) return await next();

		const limit = CONFIG.RATE_LIMIT_MESSAGES_PER_MINUTE;
		if (!checkRateLimit(`msg:${from.id}`, limit)) {
			logger.debug(
				`[RateLimit] Dropped message from user ${from.id} (${from.first_name}) in chat ${ctx.chat?.id}: exceeded ${limit}/min`,
			);
			const msg = ctx.message;
			if (
				isDirectedMessage(ctx.chat?.type, msg ?? null) &&
				shouldNotifyOnce(`msg-notice:${from.id}`)
			) {
				await ctx
					.reply(CONFIG.MESSAGES.user_rate_limited, {
						...(msg?.message_id
							? {
									reply_parameters: {
										message_id: msg.message_id,
										allow_sending_without_reply: true,
									},
								}
							: {}),
					})
					.catch(() => {});
			}
			return;
		}
		return await next();
	});

	bot.on("message:migrate_to_chat_id", async (ctx) => {
		const oldChatId = ctx.chat.id.toString();
		const newChatId = ctx.message.migrate_to_chat_id.toString();

		logger.info(
			`[Migration] Group upgraded to supergroup. Migrating ${oldChatId} -> ${newChatId}`,
		);
		Repository.migrateChat(oldChatId, newChatId);
	});

	bot.on(
		[
			"message:text",
			"message:photo",
			"message:voice",
			"message:audio",
			"message:document",
		],
		async (ctx, next) => {
			const chat = ctx.chat;
			const msg = ctx.message;
			const from = ctx.from;

			if (!chat || !msg || !from) return await next();

			if (
				isOptCommandText(msg.text || msg.caption || "") ||
				Repository.isUserOptedOut(from.id)
			) {
				return await next();
			}

			const chatIdStr = chat.id.toString();
			const mediaInfo = extractMessageMediaInfo(msg);
			const isSelf = from.is_bot && from.username === botUsername;

			Repository.saveMessage({
				chatId: chatIdStr,
				messageId: msg.message_id,
				userId: from.id,
				username: from.username || undefined,
				firstName: from.first_name,
				replyToMessageId: msg.reply_to_message?.message_id || undefined,
				text: mediaInfo.initialText,
				photoFileId: mediaInfo.photoFileId,
				documentFileId: mediaInfo.documentFileId,
				documentFileName: mediaInfo.documentFileName,
				documentMimeType: mediaInfo.documentMimeType,
				isBotReply: isSelf,
				sentAt: msg.date,
			});

			triggerBackgroundMediaPerception(
				ctx,
				chatIdStr,
				msg.message_id,
				mediaInfo,
			);

			await next();
		},
	);

	bot.on("my_chat_member", async (ctx) => {
		const chat = ctx.chat;
		if (!chat || chat.type === "private") return;

		try {
			const fullChat = await ctx.getChat();
			const botMember = await ctx.getChatMember(ctx.me.id);

			if (botMember.status === "left" || botMember.status === "kicked") {
				return;
			}

			const canWrite = checkBotWritePermission(botMember, fullChat.permissions);

			if (!canWrite) {
				logger.warn(
					`[Security] Bot lacks write permissions in ${chat.title || "Group"} (${chat.id}). Leaving...`,
				);
				await ctx.leaveChat().catch(() => {});
			}
		} catch (e) {
			logger.error(
				"[Security] Error checking permissions on my_chat_member:",
				e,
			);
		}
	});

	registerCommandHandlers(bot);
	registerChatHandlers(bot);
	registerImageHandlers(bot);
	registerVoiceHandlers(bot);
	registerDocumentHandlers(bot);

	logger.info("[Bot] All bot modules successfully registered.");
}

/**
 * Starts the bot in concurrent long-polling mode.
 *
 * Uses the official grammY runner so updates are processed concurrently instead
 * of one-at-a-time. This prevents a single slow generation from blocking every
 * other chat, makes `/stop` able to interrupt an in-flight reply, and gives the
 * per-chat lock (`withChatLock`) real work to do.
 */
export async function startBot() {
	await initBot();
	try {
		await bot.api.deleteWebhook({ drop_pending_updates: true });
		logger.info("[Bot] Dropped pending updates accumulated while offline.");
	} catch (error) {
		logger.warn("[Bot] Failed to drop pending updates on startup:", error);
	}
	logger.info("[Bot] Long polling starting...");

	runner = run(bot);

	logger.info(
		`[Bot] Started successfully as @${botUsername} (ready to receive updates).`,
	);
}

/**
 * Stops the concurrent runner and waits for in-flight updates to drain.
 */
export async function stopBot(): Promise<void> {
	if (!runner) {
		bot.stop();
		return;
	}
	try {
		await runner.stop();
		logger.info("[Bot] Runner stopped.");
	} catch (error) {
		logger.error("[Bot] Error stopping runner:", error);
	} finally {
		runner = null;
	}
}

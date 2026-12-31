import type { Context } from "grammy";
import type { AgentEventHandler } from "../agent/events";
import { mergeAgentEventHandlers } from "../agent/index";
import { createToolNotifier, finishGeneration } from "../bot/ui/index";
import type { ToolNotifier } from "../bot/ui/toolNotifier";
import { CONFIG } from "../config/index";
import { type MessageRow, Repository } from "../db/repository/index";
import logger from "../utils/logger";
import {
	downloadTelegramFile,
	isDownloadError,
} from "../utils/mediaDownloader";
import { startGeneration } from "./bot/generation";
import { botUsername, type QueuedNote, runChatTurn } from "./bot/index";
import { checkRateLimit, shouldNotifyOnce } from "./bot/rateLimit";
import {
	type GeneratedMediaArtifact,
	LlmService,
	type TargetMessageInfo,
} from "./llm/index";
import type { MediaPayload } from "./llm/types";
import { checkAndRunBackgroundMemoryExtraction } from "./memory/memoryWorker";

interface MediaGenerateContext {
	buffer: Buffer;
	mimeType: string;
	history: MessageRow[];
	activeTopic: string;
	targetMessage: TargetMessageInfo;
	signal: AbortSignal;
	onEvent: AgentEventHandler;
	notifier: ToolNotifier;
}

interface MediaProcessorOptions {
	mediaType: "photo" | "voice";
	resolveMimeType: (downloaded: { filePath: string; buffer: Buffer }) => string;
	generateReply?: (params: MediaGenerateContext) => Promise<string>;
	fallbackErrorMessage: string;
}

export interface MediaTurnContext {
	chatIdStr: string;
	currentTopic: string | null;
	notifier: ToolNotifier;
	signal: AbortSignal;
	onEvent: AgentEventHandler;
}

export function isDirectMediaInteraction(
	ctx: Context,
	_mediaTypeTag: string,
	extraCondition?: boolean,
): boolean {
	const msg = ctx.message;
	const chat = ctx.chat;
	if (!msg || !chat) return false;

	const isReplyToBot = Boolean(
		botUsername && msg.reply_to_message?.from?.username === botUsername,
	);
	const isPrivateChat = chat.type === "private";

	if (isReplyToBot || isPrivateChat || extraCondition) {
		return true;
	}

	const caption = msg.caption || "";
	if (caption) {
		const botName = botUsername || "ket";
		const nicknameRegex = new RegExp(
			`\\b${botName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`,
			"i",
		);
		const containsNickname =
			nicknameRegex.test(caption) || /\bket\b/i.test(caption);
		const isMentioned = Boolean(
			botUsername && caption.includes(`@${botUsername}`),
		);
		return containsNickname || isMentioned;
	}

	return false;
}

async function checkGenerationLimit(
	ctx: Context,
	chatIdStr: string,
	replyToMessageId: number,
	notifier: ToolNotifier,
): Promise<boolean> {
	const genLimit = CONFIG.RATE_LIMIT_GENERATIONS_PER_MINUTE;
	if (checkRateLimit(`gen:${chatIdStr}`, genLimit)) {
		return true;
	}
	logger.warn(
		`[RateLimit] Skipping generation for chat ${chatIdStr}: exceeded ${genLimit} generations/min`,
	);
	await notifier.cleanup();
	if (shouldNotifyOnce(`gen-notice:${chatIdStr}`)) {
		await ctx
			.reply(CONFIG.MESSAGES.chat_rate_limited, {
				reply_parameters: {
					message_id: replyToMessageId,
					allow_sending_without_reply: true,
				},
			})
			.catch(() => {});
	}
	return false;
}

/**
 * Shared turn runner for photo, album, voice, and document interactions:
 * queues if busy, checks chat generation rate limit, wires status/abort/artifacts,
 * delivers the reply (or clean error), and runs background topic/memory updates.
 * Return `null` from `run` when the callback already handled its own reply (e.g. download error).
 */
export async function runMediaTurn(
	ctx: Context,
	options: {
		logPrefix: string;
		fallbackErrorMessage: string;
		run: (turn: MediaTurnContext) => Promise<string | null>;
	},
): Promise<void> {
	const msg = ctx.message;
	const chat = ctx.chat;
	if (!msg || !chat) return;

	const chatIdStr = chat.id.toString();
	const chatSettings = Repository.getChat(chatIdStr);
	if (!chatSettings) return;

	await runChatTurn(
		ctx,
		chatIdStr,
		msg.message_id,
		async (queued?: QueuedNote) => {
			const notifier = createToolNotifier(
				ctx,
				msg.message_id,
				options.logPrefix,
				queued,
			);
			if (
				!(await checkGenerationLimit(ctx, chatIdStr, msg.message_id, notifier))
			) {
				return;
			}

			const generation = startGeneration(chatIdStr);
			const generatedArtifacts: GeneratedMediaArtifact[] = [];
			const onEvent = mergeAgentEventHandlers(notifier.onEvent, (event) => {
				if (event.type === "media-generated") {
					generatedArtifacts.push(...event.media);
				}
			});

			try {
				const reply = await options.run({
					chatIdStr,
					currentTopic: chatSettings.current_topic,
					notifier,
					signal: generation.signal,
					onEvent,
				});
				if (reply === null) {
					await notifier.cleanup();
					return;
				}

				await finishGeneration(ctx, notifier, {
					reply,
					artifacts: generatedArtifacts,
					replyToMessageId: msg.message_id,
					signal: generation.signal,
					logPrefix: options.logPrefix,
				});

				void LlmService.ensureTopicSummary(
					chatIdStr,
					chatSettings.current_topic,
				).catch(() => {});
				checkAndRunBackgroundMemoryExtraction(chatIdStr).catch(() => {});
			} catch (error) {
				logger.error(`${options.logPrefix} Error processing media:`, error);
				await notifier.cleanup();
				await ctx
					.reply(options.fallbackErrorMessage, {
						reply_parameters: {
							message_id: msg.message_id,
							allow_sending_without_reply: true,
						},
					})
					.catch(() => {});
			} finally {
				generation.finish();
			}
		},
	);
}

export async function downloadMediaOrReply(
	ctx: Context,
	mediaType: "photo" | "voice" | "document",
	replyToMessageId: number,
	notifier: ToolNotifier,
): Promise<{ filePath: string; buffer: Buffer } | null> {
	const downloadResult = await downloadTelegramFile(ctx, mediaType);
	if (isDownloadError(downloadResult)) {
		await notifier.cleanup();
		await ctx.reply(downloadResult.error, {
			reply_parameters: {
				message_id: replyToMessageId,
				allow_sending_without_reply: true,
			},
		});
		return null;
	}
	return downloadResult;
}

export async function processMediaInteraction(
	ctx: Context,
	options: MediaProcessorOptions,
): Promise<void> {
	const msg = ctx.message;
	if (!msg) return;

	const logPrefix = `[${options.mediaType}]`;
	await runMediaTurn(ctx, {
		logPrefix,
		fallbackErrorMessage: options.fallbackErrorMessage,
		run: async ({ chatIdStr, currentTopic, notifier, signal, onEvent }) => {
			logger.info(
				`${logPrefix} Downloading ${options.mediaType} from Telegram...`,
			);
			const downloadResult = await downloadMediaOrReply(
				ctx,
				options.mediaType,
				msg.message_id,
				notifier,
			);
			if (!downloadResult) return null;

			const mimeType = options.resolveMimeType(downloadResult);
			const activeTopic = currentTopic || "";
			const history = Repository.getRecentMessages(
				chatIdStr,
				CONFIG.IMAGE_HISTORY_LIMIT,
			);

			const targetMessage: TargetMessageInfo = {
				messageId: msg.message_id,
				userId: ctx.from?.id || 0,
				userName: ctx.from?.first_name || "User",
				userUsername: ctx.from?.username || undefined,
				text: msg.caption || `[${options.mediaType}]`,
				sentAt: msg.date,
			};

			logger.info(
				`${logPrefix} Sending ${options.mediaType} to the model for analysis...`,
			);

			return options.generateReply
				? options.generateReply({
						buffer: downloadResult.buffer,
						mimeType,
						history,
						activeTopic,
						targetMessage,
						signal,
						onEvent,
						notifier,
					})
				: LlmService.generateReply({
						history,
						topicSummary: activeTopic,
						chatId: chatIdStr,
						media: { buffer: downloadResult.buffer, mimeType },
						targetMessage,
						signal,
						onEvent,
					});
		},
	});
}

async function downloadAlbumPhotos(
	contexts: Context[],
): Promise<{ mediaList: MediaPayload[]; firstError?: string }> {
	const results = await Promise.all(
		contexts.slice(0, 10).map((c) => downloadTelegramFile(c, "photo")),
	);
	const mediaList: MediaPayload[] = [];
	let firstError: string | undefined;
	for (const res of results) {
		if (isDownloadError(res)) {
			firstError ??= res.error;
		} else {
			mediaList.push({ buffer: res.buffer, mimeType: "image/jpeg" });
		}
	}
	return { mediaList, firstError };
}

export async function processPhotoAlbumInteraction(
	contexts: Context[],
	fallbackErrorMessage: string,
): Promise<void> {
	if (contexts.length === 0) return;

	// Prefer the item that carries the album caption, otherwise the first photo.
	const primaryCtx =
		contexts.find((c) => Boolean(c.message?.caption?.trim())) ?? contexts[0];
	const msg = primaryCtx.message;
	if (!msg) return;

	const logPrefix = "[photo-album]";
	await runMediaTurn(primaryCtx, {
		logPrefix,
		fallbackErrorMessage,
		run: async ({ chatIdStr, currentTopic, notifier, signal, onEvent }) => {
			logger.info(
				`${logPrefix} Downloading ${contexts.length} photos from Telegram...`,
			);
			const { mediaList, firstError } = await downloadAlbumPhotos(contexts);

			if (mediaList.length === 0) {
				await notifier.cleanup();
				await primaryCtx.reply(firstError || fallbackErrorMessage, {
					reply_parameters: {
						message_id: msg.message_id,
						allow_sending_without_reply: true,
					},
				});
				return null;
			}

			const history = Repository.getRecentMessages(
				chatIdStr,
				CONFIG.IMAGE_HISTORY_LIMIT,
			);
			const caption = contexts
				.map((c) => c.message?.caption?.trim())
				.filter(Boolean)
				.join("\n");

			const targetMessage: TargetMessageInfo = {
				messageId: msg.message_id,
				userId: primaryCtx.from?.id || 0,
				userName: primaryCtx.from?.first_name || "User",
				userUsername: primaryCtx.from?.username || undefined,
				text: caption || `[${mediaList.length} photos]`,
				sentAt: msg.date,
			};

			return LlmService.generateReply({
				history,
				topicSummary: currentTopic || "",
				chatId: chatIdStr,
				media: mediaList,
				targetMessage,
				signal,
				onEvent,
			});
		},
	});
}

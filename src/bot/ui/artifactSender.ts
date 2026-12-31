import { createHash } from "node:crypto";
import { type Context, InputFile, InputMediaBuilder } from "grammy";
import type { GeneratedMediaArtifact } from "../../agent/types";
import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import {
	findSplitPoint,
	markdownToTelegramHtml,
	sendLongMessage,
} from "../../utils/message";
import type { ToolNotifier } from "./toolNotifier";

function formatFileSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function computeBufferHash(buf: Buffer): string {
	return createHash("sha256").update(buf).digest("hex");
}

/**
 * Deduplicates artifacts by filename and content hash, preserving
 * the latest version and any explicitly provided caption.
 */
function deduplicateArtifacts(
	artifacts: GeneratedMediaArtifact[],
): GeneratedMediaArtifact[] {
	const seen = new Map<string, GeneratedMediaArtifact>();
	const seenHashes = new Set<string>();

	for (const art of artifacts) {
		const key = art.filename.toLowerCase();
		const hash = computeBufferHash(art.buffer);

		const existing = seen.get(key);
		if (existing) {
			seen.set(key, {
				...art,
				caption: art.caption || existing.caption,
			});
		} else if (!seenHashes.has(hash)) {
			seen.set(key, { ...art, caption: art.caption || undefined });
			seenHashes.add(hash);
		}
	}
	return Array.from(seen.values());
}

interface CaptionSplitResult {
	captionHtml?: string;
	captionPlain: string;
	overflowMarkdown?: string;
}

function tryConvertHtmlUnderLimit(
	text: string,
	limit = 1024,
): string | undefined {
	try {
		const converted = markdownToTelegramHtml(text);
		if (converted.length <= limit) return converted;
	} catch {}
	return undefined;
}

/**
 * Splits reply text so it fits within Telegram's strict 1024-character
 * media caption limit, converting to Telegram HTML entities.
 */
function splitCaptionAndOverflow(
	markdown: string,
	maxChars = 900,
): CaptionSplitResult {
	const trimmed = markdown.trim();
	if (!trimmed) {
		return { captionPlain: "" };
	}

	const wholeHtml = tryConvertHtmlUnderLimit(trimmed, 1024);
	if (wholeHtml) {
		return { captionHtml: wholeHtml, captionPlain: trimmed };
	}

	const splitIdx = findSplitPoint(trimmed, maxChars, {
		minRatio: 0.4,
		preferSentence: true,
	});
	let head = trimmed.slice(0, splitIdx).trim();
	const overflow = trimmed.slice(splitIdx).trim();

	let html = tryConvertHtmlUnderLimit(head, 1024);
	if (!html) {
		head = head.slice(0, 750);
		html = tryConvertHtmlUnderLimit(head, 1024);
	}

	return {
		captionHtml: html,
		captionPlain: head,
		overflowMarkdown: overflow || undefined,
	};
}

async function sendSingleArtifact(
	ctx: Context,
	art: GeneratedMediaArtifact,
	captionInfo?: { html?: string; plain: string },
	replyToMessageId?: number,
): Promise<void> {
	const sizeText = formatFileSize(art.sizeBytes || art.buffer.length);
	const fallbackCaption = `${art.filename} (${sizeText})`;

	const caption =
		captionInfo?.html || captionInfo?.plain || art.caption || fallbackCaption;
	const parseMode = captionInfo?.html ? ("HTML" as const) : undefined;
	const inputFile = new InputFile(art.buffer, art.filename);
	const replyParams = replyToMessageId
		? { reply_to_message_id: replyToMessageId }
		: undefined;

	const sendWith = async (mode?: "HTML") => {
		const textToSend =
			mode === "HTML" && captionInfo?.html
				? captionInfo.html
				: captionInfo?.plain || caption;
		const opts = {
			caption: textToSend,
			parse_mode: mode,
			...replyParams,
		};
		if (art.type === "image") {
			await ctx.replyWithPhoto(inputFile, opts);
		} else if (art.type === "video") {
			await ctx.replyWithVideo(inputFile, opts);
		} else if (art.type === "audio") {
			await ctx.replyWithAudio(inputFile, opts);
		} else {
			await ctx.replyWithDocument(inputFile, opts);
		}
	};

	try {
		await sendWith(parseMode);
	} catch (err) {
		logger.warn(
			`[ArtifactSender] Failed to send artifact (${art.filename}) with parse_mode ${parseMode}:`,
			err,
		);
		try {
			await sendWith(undefined);
		} catch (plainErr) {
			logger.warn(
				`[ArtifactSender] Failed to send artifact (${art.filename}) as ${art.type}, trying document fallback:`,
				plainErr,
			);
			try {
				await ctx.replyWithDocument(inputFile, {
					caption: fallbackCaption,
					...replyParams,
				});
			} catch (fallbackErr) {
				logger.error(
					`[ArtifactSender] Fallback document delivery failed for ${art.filename}:`,
					fallbackErr,
				);
			}
		}
	}
}

async function deliverSingleArtifactWithReply(
	ctx: Context,
	art: GeneratedMediaArtifact,
	replyText: string,
	replyToMessageId?: number,
): Promise<void> {
	const primaryText = art.caption
		? replyText.trim()
			? replyText.includes(art.caption)
				? replyText
				: `${art.caption}\n\n${replyText}`
			: art.caption
		: replyText;

	const split = splitCaptionAndOverflow(primaryText);
	await sendSingleArtifact(
		ctx,
		art,
		split.captionPlain
			? { html: split.captionHtml, plain: split.captionPlain }
			: undefined,
		replyToMessageId,
	);

	if (split.overflowMarkdown) {
		const replyParams = replyToMessageId
			? { reply_to_message_id: replyToMessageId }
			: undefined;
		await sendLongMessage(ctx, split.overflowMarkdown, replyParams);
	}
}

async function tryDeliverVisualMediaGroup(
	ctx: Context,
	artifacts: GeneratedMediaArtifact[],
	split: CaptionSplitResult,
	replyToMessageId?: number,
): Promise<boolean> {
	const allVisual =
		artifacts.every((a) => a.type === "image" || a.type === "video") &&
		artifacts.length <= 10;
	if (!allVisual) return false;

	const replyParams = replyToMessageId
		? { reply_to_message_id: replyToMessageId }
		: undefined;

	try {
		const group = artifacts.map((art, idx) => {
			const file = new InputFile(art.buffer, art.filename);
			const caption =
				idx === 0
					? split.captionHtml || split.captionPlain || undefined
					: art.caption || undefined;
			const parse_mode =
				idx === 0 && split.captionHtml ? ("HTML" as const) : undefined;
			const opts = caption ? { caption, parse_mode } : undefined;
			if (art.type === "video") {
				return InputMediaBuilder.video(file, opts);
			}
			return InputMediaBuilder.photo(file, opts);
		});

		await ctx.replyWithMediaGroup(group, replyParams);

		if (split.overflowMarkdown) {
			await sendLongMessage(ctx, split.overflowMarkdown, replyParams);
		}
		return true;
	} catch (err) {
		logger.warn(
			"[ArtifactSender] Failed to send media group album, falling back to sequential delivery:",
			err,
		);
		return false;
	}
}

async function deliverSequentialArtifacts(
	ctx: Context,
	artifacts: GeneratedMediaArtifact[],
	split: CaptionSplitResult,
	replyToMessageId?: number,
): Promise<void> {
	for (let i = 0; i < artifacts.length; i++) {
		const art = artifacts[i];
		const isFirst = i === 0;
		const captionInfo =
			isFirst && split.captionPlain
				? { html: split.captionHtml, plain: split.captionPlain }
				: art.caption
					? { plain: art.caption }
					: undefined;

		await sendSingleArtifact(ctx, art, captionInfo, replyToMessageId);
	}

	if (split.overflowMarkdown) {
		const replyParams = replyToMessageId
			? { reply_to_message_id: replyToMessageId }
			: undefined;
		await sendLongMessage(ctx, split.overflowMarkdown, replyParams);
	}
}

/**
 * Delivers generated artifacts combined with the conversational reply text.
 */
async function deliverArtifactsWithReply(
	ctx: Context,
	rawArtifacts: GeneratedMediaArtifact[],
	replyText: string,
	replyToMessageId?: number,
): Promise<void> {
	const artifacts = deduplicateArtifacts(rawArtifacts);
	if (artifacts.length === 0) return;

	if (artifacts.length === 1) {
		await deliverSingleArtifactWithReply(
			ctx,
			artifacts[0],
			replyText,
			replyToMessageId,
		);
		return;
	}

	const split = splitCaptionAndOverflow(replyText);
	const grouped = await tryDeliverVisualMediaGroup(
		ctx,
		artifacts,
		split,
		replyToMessageId,
	);
	if (!grouped) {
		await deliverSequentialArtifacts(ctx, artifacts, split, replyToMessageId);
	}
}

/** After this long, the answer is sent as a new message (which pings) instead of an edit (which doesn't). */
const EDIT_IN_PLACE_MAX_AGE_MS = 10_000;

/**
 * High-level response delivery orchestrator:
 * - If artifacts exist: deletes status message and delivers media with reply as caption.
 * - If the status message is fresh: edits it in place with the reply.
 * - If the status message is old (long tool run or long queue wait): deletes it and
 *   sends the reply as a new message so the user gets a notification.
 */
async function deliverResponseWithArtifacts(
	ctx: Context,
	reply: string,
	artifacts: GeneratedMediaArtifact[],
	notifier: ToolNotifier,
	replyToMessageId?: number,
): Promise<void> {
	if (artifacts.length > 0) {
		await notifier.cleanup();
		await deliverArtifactsWithReply(ctx, artifacts, reply, replyToMessageId);
		return;
	}

	const editInPlace =
		notifier.getStatusMessageId() !== undefined &&
		notifier.getStatusAgeMs() < EDIT_IN_PLACE_MAX_AGE_MS;
	if (!editInPlace || !reply.trim()) {
		await notifier.cleanup();
		await sendLongMessage(ctx, reply, {
			reply_to_message_id: replyToMessageId,
		});
		return;
	}

	const statusMsgId = await notifier.release();
	const result = await sendLongMessage(ctx, reply, {
		reply_to_message_id: replyToMessageId,
		edit_message_id: statusMsgId,
	});
	if (statusMsgId && !result.edited && ctx.chat) {
		// The edit failed and the reply went out as a new message; drop the stale status.
		await ctx.api.deleteMessage(ctx.chat.id, statusMsgId).catch(() => {});
	}
}

function isTimeoutAbort(signal: AbortSignal): boolean {
	const reason = signal.reason as { name?: string } | undefined;
	return reason?.name === "TimeoutError";
}

function formatDuration(ms: number): string {
	const minutes = Math.round(ms / 60_000);
	return minutes >= 1 ? `${minutes}m` : `${Math.round(ms / 1000)}s`;
}

/**
 * Final step of every generation: delivers the reply, or tells the user in one
 * short line why there isn't one. Never leaves a status message behind.
 */
export async function finishGeneration(
	ctx: Context,
	notifier: ToolNotifier,
	options: {
		reply: string;
		artifacts: GeneratedMediaArtifact[];
		replyToMessageId?: number;
		signal?: AbortSignal;
		logPrefix?: string;
	},
): Promise<void> {
	const { reply, artifacts, replyToMessageId, signal } = options;
	const logPrefix = options.logPrefix ?? "[Chat]";
	const replyParams = replyToMessageId
		? {
				reply_parameters: {
					message_id: replyToMessageId,
					allow_sending_without_reply: true,
				},
			}
		: undefined;

	try {
		if (!reply.trim() && artifacts.length === 0) {
			await notifier.cleanup();
			// A manual /stop already answers with its own confirmation.
			if (signal?.aborted && isTimeoutAbort(signal)) {
				await ctx.reply(
					CONFIG.MESSAGES.generation_timed_out.replace(
						"{duration}",
						formatDuration(CONFIG.AGENT_TIMEOUT_MS),
					),
					replyParams,
				);
			}
			return;
		}

		await deliverResponseWithArtifacts(
			ctx,
			reply,
			artifacts,
			notifier,
			replyToMessageId,
		);
	} catch (err) {
		logger.error(`${logPrefix} Failed to deliver reply:`, err);
		await notifier.cleanup();
		await ctx
			.reply(CONFIG.MESSAGES.delivery_failed, replyParams)
			.catch(() => {});
	}
}

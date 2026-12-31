import type { Bot, Context } from "grammy";
import { CONFIG } from "../config/index";
import {
	isDirectMediaInteraction,
	processMediaInteraction,
	processPhotoAlbumInteraction,
} from "../services/mediaHelper";

const ALBUM_DEBOUNCE_MS = 1000;

interface PendingAlbum {
	contexts: Context[];
	timer: ReturnType<typeof setTimeout>;
}

const pendingAlbums = new Map<string, PendingAlbum>();

function flushAlbum(albumKey: string): void {
	const entry = pendingAlbums.get(albumKey);
	if (!entry) return;
	pendingAlbums.delete(albumKey);

	const { contexts } = entry;
	if (!contexts.some((c) => isDirectMediaInteraction(c, "Image"))) {
		return;
	}

	if (contexts.length === 1) {
		void processMediaInteraction(contexts[0], {
			mediaType: "photo",
			resolveMimeType: () => "image/jpeg",
			fallbackErrorMessage: CONFIG.MESSAGES.image_processing_failed,
		});
		return;
	}

	void processPhotoAlbumInteraction(
		contexts,
		CONFIG.MESSAGES.image_processing_failed,
	);
}

export function registerImageHandlers(bot: Bot) {
	bot.on("message:photo", async (ctx) => {
		const mediaGroupId = ctx.message.media_group_id;
		if (mediaGroupId && ctx.chat) {
			const albumKey = `${ctx.chat.id}:${mediaGroupId}`;
			const existing = pendingAlbums.get(albumKey);
			if (existing) {
				existing.contexts.push(ctx);
				clearTimeout(existing.timer);
				existing.timer = setTimeout(
					() => flushAlbum(albumKey),
					ALBUM_DEBOUNCE_MS,
				);
			} else {
				const timer = setTimeout(() => flushAlbum(albumKey), ALBUM_DEBOUNCE_MS);
				pendingAlbums.set(albumKey, { contexts: [ctx], timer });
			}
			return;
		}

		if (!isDirectMediaInteraction(ctx, "Image")) {
			return;
		}

		await processMediaInteraction(ctx, {
			mediaType: "photo",
			resolveMimeType: () => "image/jpeg",
			fallbackErrorMessage: CONFIG.MESSAGES.image_processing_failed,
		});
	});
}

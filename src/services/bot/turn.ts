import type { Context } from "grammy";
import { CONFIG } from "../../config";
import { isChatBusy, withChatLock } from "./concurrency";
import { withTyping } from "./typing";

export interface QueuedNote {
	messageId: number;
	createdAt: number;
}

/**
 * Runs one reply turn for a chat: serialized per chat, with a typing indicator.
 * If another reply is already in progress, first posts a short "queued" note
 * (replying to `replyToMessageId`) that the turn can adopt as its status message.
 */
export async function runChatTurn(
	ctx: Context,
	chatId: string,
	replyToMessageId: number | undefined,
	fn: (queued?: QueuedNote) => Promise<void>,
): Promise<void> {
	let queued: QueuedNote | undefined;
	if (replyToMessageId && isChatBusy(chatId)) {
		const sent = await ctx
			.reply(CONFIG.MESSAGES.queued_note, {
				reply_parameters: {
					message_id: replyToMessageId,
					allow_sending_without_reply: true,
				},
			})
			.catch(() => null);
		if (sent) queued = { messageId: sent.message_id, createdAt: Date.now() };
	}

	try {
		await withChatLock(chatId, () => withTyping(ctx, () => fn(queued)));
	} catch (err) {
		if (queued && ctx.chat) {
			await ctx.api
				.deleteMessage(ctx.chat.id, queued.messageId)
				.catch(() => {});
		}
		throw err;
	}
}

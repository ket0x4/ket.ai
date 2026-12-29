import logger from "../../utils/logger";
import { foldTurkishText } from "../../utils/text";
import { db } from "../index";
import { deleteVecRowsForChat } from "../vec";
import { stmts } from "./statements";
import type { MessageRow, RepositorySelf } from "./types";

export const messageMethods = {
	/**
	 * Saves a message to the group chat history.
	 */
	saveMessage(params: {
		chatId: string;
		messageId: number;
		userId: number;
		username?: string;
		firstName?: string;
		replyToMessageId?: number;
		text?: string;
		photoFileId?: string;
		documentFileId?: string;
		documentFileName?: string;
		documentMimeType?: string;
		isBotReply?: boolean;
		sentAt: number;
	}): void {
		const transaction = db.transaction(() => {
			stmts.insertUser.run(
				params.userId,
				params.username || null,
				params.firstName || null,
				params.sentAt,
			);

			stmts.insertMessage.run(
				params.chatId,
				params.messageId,
				params.userId,
				params.replyToMessageId || null,
				params.text || null,
				foldTurkishText(params.text || ""),
				params.photoFileId || null,
				params.documentFileId || null,
				params.documentFileName || null,
				params.documentMimeType || null,
				params.isBotReply ? 1 : 0,
				params.sentAt,
			);
		});

		transaction();
	},

	/**
	 * Updates text of an existing message in SQLite history.
	 * Returns true if a record was updated.
	 */
	updateMessageText(chatId: string, messageId: number, text: string): boolean {
		const result = stmts.updateMessageText.run(
			text,
			foldTurkishText(text),
			chatId,
			messageId,
		);
		return result.changes > 0;
	},

	/**
	 * Searches recent messages in a chat via Turkish-folded FTS5, optionally
	 * filtered by speaker `userId` and time window (`sinceUnix`).
	 */
	searchMessagesFTS(
		this: RepositorySelf,
		chatId: string,
		query: string,
		options?: { userId?: number; sinceUnix?: number; limit?: number },
	): MessageRow[] {
		const sanitized = this.sanitizeFtsQuery(query);
		if (!sanitized) return [];

		const limit = Math.min(30, Math.max(1, options?.limit ?? 10));
		const conditions = [
			"messages_fts MATCH ?",
			"m.chat_id = ?",
			"(m.user_id = 0 OR m.user_id NOT IN (SELECT user_id FROM users WHERE is_opted_out = 1))",
		];
		const params: Array<string | number> = [sanitized, chatId];

		if (typeof options?.userId === "number" && options.userId > 0) {
			conditions.push("m.user_id = ?");
			params.push(options.userId);
		}
		if (typeof options?.sinceUnix === "number" && options.sinceUnix > 0) {
			conditions.push("m.sent_at >= ?");
			params.push(options.sinceUnix);
		}
		params.push(limit);

		try {
			const rows = db
				.prepare(
					`SELECT m.*, u.username, u.first_name
					 FROM messages_fts fts
					 JOIN messages m ON m.id = fts.rowid
					 LEFT JOIN users u ON m.user_id = u.user_id
					 WHERE ${conditions.join(" AND ")}
					 ORDER BY bm25(messages_fts) ASC, m.sent_at DESC
					 LIMIT ?`,
				)
				.all(...params) as MessageRow[];
			return rows.sort((a, b) => a.sent_at - b.sent_at);
		} catch (error) {
			logger.warn(
				`[Repository] Message FTS search failed for query "${query}":`,
				error,
			);
			return [];
		}
	},

	/**
	 * Fetches recent messages sent by a specific user in a chat (chronological).
	 */
	getRecentMessagesByUser(
		this: RepositorySelf,
		chatId: string,
		userId: number,
		options?: { sinceUnix?: number; limit?: number },
	): MessageRow[] {
		if (userId <= 0 || this.isUserOptedOut(userId)) return [];
		const limit = Math.min(30, Math.max(1, options?.limit ?? 10));
		const since = options?.sinceUnix ?? 0;

		const rows = db
			.prepare(
				`SELECT m.*, u.username, u.first_name
				 FROM messages m
				 LEFT JOIN users u ON m.user_id = u.user_id
				 WHERE m.chat_id = ? AND m.user_id = ? AND m.is_bot_reply = 0 AND m.sent_at >= ?
				 ORDER BY m.sent_at DESC, m.id DESC
				 LIMIT ?`,
			)
			.all(chatId, userId, since, limit) as MessageRow[];
		return rows.reverse();
	},

	/**
	 * Gets recent messages for sliding window context (ordered chronologically).
	 */
	getRecentMessages(
		this: RepositorySelf,
		chatId: string,
		limit: number = 15,
	): MessageRow[] {
		const rows = stmts.getRecentMessages.all(chatId, limit) as MessageRow[];
		return rows.filter((r) => !r.user_id || !this.isUserOptedOut(r.user_id));
	},

	/**
	 * Retrieves a single message by chatId and messageId.
	 */
	getMessage(chatId: string, messageId: number): MessageRow | null {
		return (stmts.getMessage.get(chatId, messageId) as MessageRow) || null;
	},

	/**
	 * Retrieves a single message with joined user details (username, first_name).
	 */
	getMessageWithUser(chatId: string, messageId: number): MessageRow | null {
		return (
			(stmts.getMessageWithUser.get(chatId, messageId) as MessageRow) || null
		);
	},

	/**
	 * Counts total messages in a chat (used to decide when to run summarization).
	 */
	getMessageCount(chatId: string): number {
		const result = stmts.getMessageCount.get(chatId) as {
			count: number;
		} | null;
		return result ? result.count : 0;
	},

	/**
	 * Deletes a single message from chat history by chat_id and message_id.
	 */
	deleteMessage(chatId: string, messageId: number): boolean {
		try {
			const info = stmts.deleteMessage.run(chatId, messageId);
			return info.changes > 0;
		} catch (e) {
			logger.error(
				`[DB] Error deleting message ${messageId} in chat ${chatId}:`,
				e,
			);
			return false;
		}
	},

	/**
	 * Clears chat history and long-term memories for a group (e.g. on reset).
	 */
	clearChatHistory(chatId: string): void {
		const transaction = db.transaction(() => {
			stmts.deleteMessages.run(chatId);
			stmts.deleteMemories.run(chatId);
			stmts.resetTopic.run(chatId);
		});
		transaction();
		deleteVecRowsForChat(db, chatId);
	},

	/**
	 * Prunes messages older than maxAgeDays for a specific chat.
	 * Returns the number of deleted messages.
	 */
	pruneOldMessages(chatId: string, maxAgeDays: number = 7): number {
		const cutoff = Math.floor(Date.now() / 1000) - maxAgeDays * 86400;
		const result = stmts.pruneOldMessages.run(chatId, cutoff);
		return result.changes;
	},
};

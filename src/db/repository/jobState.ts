import { db } from "../index";
import type { MessageRow } from "./types";

export interface ChatJobStateRow {
	chat_id: string;
	last_extracted_msg_id: number;
	memories_since_consolidation: number;
	last_topic_msg_id: number;
	updated_at: number;
}

export const jobStateMethods = {
	getChatJobState(chatId: string): ChatJobStateRow {
		const row = db
			.prepare(
				`SELECT chat_id, last_extracted_msg_id, memories_since_consolidation, last_topic_msg_id, updated_at
				 FROM chat_job_state WHERE chat_id = ?`,
			)
			.get(chatId) as ChatJobStateRow | null;
		if (row) return row;
		return {
			chat_id: chatId,
			last_extracted_msg_id: 0,
			memories_since_consolidation: 0,
			last_topic_msg_id: 0,
			updated_at: 0,
		};
	},

	updateChatJobState(
		chatId: string,
		patch: Partial<
			Pick<
				ChatJobStateRow,
				| "last_extracted_msg_id"
				| "memories_since_consolidation"
				| "last_topic_msg_id"
			>
		>,
	): void {
		const current = jobStateMethods.getChatJobState(chatId);
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`INSERT INTO chat_job_state (
				chat_id, last_extracted_msg_id, memories_since_consolidation, last_topic_msg_id, updated_at
			) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(chat_id) DO UPDATE SET
				last_extracted_msg_id = excluded.last_extracted_msg_id,
				memories_since_consolidation = excluded.memories_since_consolidation,
				last_topic_msg_id = excluded.last_topic_msg_id,
				updated_at = excluded.updated_at`,
		).run(
			chatId,
			patch.last_extracted_msg_id ?? current.last_extracted_msg_id,
			patch.memories_since_consolidation ??
				current.memories_since_consolidation,
			patch.last_topic_msg_id ?? current.last_topic_msg_id,
			now,
		);
	},

	incrementConsolidationCounter(chatId: string): number {
		const current = jobStateMethods.getChatJobState(chatId);
		const next = current.memories_since_consolidation + 1;
		jobStateMethods.updateChatJobState(chatId, {
			memories_since_consolidation: next,
		});
		return next;
	},

	countHumanMessagesAfterId(chatId: string, afterRowId: number): number {
		const row = db
			.prepare(
				`SELECT COUNT(*) as count FROM messages
				 WHERE chat_id = ? AND id > ? AND is_bot_reply = 0 AND user_id > 0
				   AND user_id NOT IN (SELECT user_id FROM users WHERE is_opted_out = 1)`,
			)
			.get(chatId, afterRowId) as { count: number } | null;
		return row?.count ?? 0;
	},

	getHumanMessagesAfterId(
		chatId: string,
		afterRowId: number,
		limit = 30,
	): MessageRow[] {
		return db
			.prepare(
				`SELECT m.*, u.username, u.first_name
				 FROM messages m
				 LEFT JOIN users u ON m.user_id = u.user_id
				 WHERE m.chat_id = ? AND m.id > ? AND m.is_bot_reply = 0 AND m.user_id > 0
				   AND m.user_id NOT IN (SELECT user_id FROM users WHERE is_opted_out = 1)
				 ORDER BY m.id ASC
				 LIMIT ?`,
			)
			.all(chatId, afterRowId, limit) as MessageRow[];
	},

	countMessagesAfterId(chatId: string, afterRowId: number): number {
		const row = db
			.prepare(
				`SELECT COUNT(*) as count FROM messages WHERE chat_id = ? AND id > ?`,
			)
			.get(chatId, afterRowId) as { count: number } | null;
		return row?.count ?? 0;
	},

	getLatestMessageRowId(chatId: string): number {
		const row = db
			.prepare(
				"SELECT COALESCE(MAX(id), 0) as max_id FROM messages WHERE chat_id = ?",
			)
			.get(chatId) as { max_id: number } | null;
		return row?.max_id ?? 0;
	},

	pruneAllOldMessages(olderThanUnix: number): number {
		const result = db
			.prepare("DELETE FROM messages WHERE sent_at < ?")
			.run(olderThanUnix);
		return result.changes;
	},
};

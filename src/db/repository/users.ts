import logger from "../../utils/logger";
import { foldTurkishText } from "../../utils/text";
import { db } from "../index";
import { stmts } from "./statements";
import type { ChatParticipantRow, RepositorySelf } from "./types";

// ponytail: In-memory Sets for instant O(1) opt-out check on every message.
// Ceiling: multi-instance scaling; upgrade path: Redis Set or PubSub if scaled horizontally.
export const optedOutUserIds = new Set<number>();
const optedOutUsernames = new Set<string>();

function initOptedOutCache() {
	try {
		const rows = stmts.getOptedOutUsers.all() as Array<{
			user_id: number;
			username?: string | null;
		}>;
		for (const r of rows) {
			optedOutUserIds.add(r.user_id);
			if (r.username) {
				optedOutUsernames.add(r.username.toLowerCase());
			}
		}
	} catch (e) {
		logger.warn("[Repository] Failed to initialize opted-out users cache:", e);
	}
}
initOptedOutCache();

export const userMethods = {
	/**
	 * Checks if a user has opted out of bot interactions and memory by ID.
	 */
	isUserOptedOut(userId?: number | null): boolean {
		if (!userId || userId <= 0) return false;
		return optedOutUserIds.has(userId);
	},

	/**
	 * Checks if a user has opted out of bot interactions and memory by username.
	 */
	isUsernameOptedOut(username?: string | null): boolean {
		if (!username) return false;
		const clean = username.replace(/^@/, "").trim().toLowerCase();
		return optedOutUsernames.has(clean);
	},

	/**
	 * Sets the opt-out status for a specific user.
	 */
	setUserOptOut(
		userId: number,
		isOptedOut: boolean,
		details?: { username?: string; firstName?: string },
	): void {
		if (!userId || userId <= 0) return;
		const now = Math.floor(Date.now() / 1000);
		const optValue = isOptedOut ? 1 : 0;

		stmts.insertUserWithOptOut.run(
			userId,
			details?.username || null,
			details?.firstName || null,
			optValue,
			now,
		);

		if (isOptedOut) {
			optedOutUserIds.add(userId);
			if (details?.username) {
				optedOutUsernames.add(details.username.toLowerCase());
			}
		} else {
			optedOutUserIds.delete(userId);
			if (details?.username) {
				optedOutUsernames.delete(details.username.toLowerCase());
			}
		}
	},

	/**
	 * Retrieves all chat IDs where a specific user has interacted.
	 */
	getUserMemberChatIds(userId: number): string[] {
		const rows = stmts.getUserMemberChatIds.all(userId) as {
			chat_id: string;
		}[];
		const set = new Set(rows.map((r) => r.chat_id));
		set.add(userId.toString());
		return Array.from(set);
	},

	/**
	 * Retrieves summary statistics for a regular user.
	 */
	getUserStats(userId: number): {
		totalMessages: number;
		totalMemories: number;
		totalGroups: number;
	} {
		const res = stmts.getUserStats.get(userId, userId, userId) as {
			total_messages: number;
			total_memories: number;
			total_groups: number;
		} | null;

		return {
			totalMessages: res?.total_messages || 0,
			totalMemories: res?.total_memories || 0,
			totalGroups: res?.total_groups || 0,
		};
	},

	/**
	 * Lists active non-opted-out human participants of a chat ordered by recent
	 * activity (used for environment awareness and person resolution).
	 */
	getChatParticipants(
		this: RepositorySelf,
		chatId: string,
		limit = 20,
	): ChatParticipantRow[] {
		const rows = db
			.prepare(
				`SELECT u.user_id, u.first_name, u.username,
				        COUNT(m.id) as message_count,
				        MAX(m.sent_at) as last_seen_at
				 FROM messages m
				 JOIN users u ON m.user_id = u.user_id
				 WHERE m.chat_id = ? AND m.is_bot_reply = 0 AND m.user_id > 0 AND u.is_opted_out = 0
				 GROUP BY u.user_id
				 ORDER BY last_seen_at DESC, message_count DESC
				 LIMIT ?`,
			)
			.all(chatId, limit) as ChatParticipantRow[];
		return rows.filter((r) => !this.isUserOptedOut(r.user_id));
	},

	/**
	 * Resolves a person reference (numeric user_id, @username, or first name)
	 * against the chat's known participants using Turkish-folded matching.
	 */
	findChatParticipant(
		this: RepositorySelf,
		chatId: string,
		personQuery: string,
	): ChatParticipantRow | null {
		const raw = personQuery.trim();
		if (!raw) return null;

		const participants = this.getChatParticipants(chatId, 100);
		const numericId = Number.parseInt(raw.replace(/^#/, ""), 10);
		if (
			Number.isFinite(numericId) &&
			String(numericId) === raw.replace(/^#/, "")
		) {
			return participants.find((p) => p.user_id === numericId) ?? null;
		}

		const cleanHandle = raw.replace(/^@/, "").toLowerCase();
		const exactUsername = participants.find(
			(p) => p.username?.toLowerCase() === cleanHandle,
		);
		if (exactUsername) return exactUsername;

		const foldedQuery = foldTurkishText(raw);
		const exactName = participants.find(
			(p) => p.first_name && foldTurkishText(p.first_name) === foldedQuery,
		);
		if (exactName) return exactName;

		return (
			participants.find(
				(p) =>
					(p.first_name &&
						foldTurkishText(p.first_name).includes(foldedQuery)) ||
					p.username?.toLowerCase().includes(cleanHandle),
			) ?? null
		);
	},
};

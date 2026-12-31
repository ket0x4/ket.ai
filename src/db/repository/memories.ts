import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { foldTurkishText, stripTurkishSuffix } from "../../utils/text";
import { db } from "../index";
import {
	deleteVecRows,
	knnSearchChat,
	knnSearchUserProfiles,
	upsertVecRow,
	type VecKnnHit,
} from "../vec";
import { stmts } from "./statements";
import type {
	MemoryCategory,
	MemoryItem,
	MemoryRow,
	RepositorySelf,
} from "./types";
import { optedOutUserIds } from "./users";

const MAX_MEMORIES_PER_CHAT = 10_000;

const FTS_STOPWORDS = new Set([
	// Turkish common stopwords / particles
	"ve",
	"veya",
	"ile",
	"da",
	"de",
	"ki",
	"mi",
	"mu",
	"bu",
	"su",
	"bir",
	"ne",
	"ya",
	"ama",
	"fakat",
	"icin",
	"gibi",
	"daha",
	"cok",
	"en",
	"her",
	"ben",
	"sen",
	"biz",
	"siz",
	"var",
	"yok",
	"degil",
	"olan",
	"olarak",
	// English common stopwords
	"the",
	"and",
	"for",
	"that",
	"this",
	"with",
	"from",
	"are",
	"was",
	"were",
	"have",
	"has",
	"had",
	"not",
	"but",
	"you",
	"your",
	"what",
	"how",
	"who",
	"why",
]);

function decodeEmbedding(bytes: Uint8Array): Float32Array {
	if (bytes.byteLength === 0) return new Float32Array(0);
	if (bytes.byteOffset % 4 === 0) {
		return new Float32Array(
			bytes.buffer,
			bytes.byteOffset,
			bytes.byteLength / 4,
		).slice();
	}
	return new Float32Array(
		bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
	);
}

function toFloat32Array(embedding: number[] | Float32Array): Float32Array {
	return embedding instanceof Float32Array
		? new Float32Array(embedding)
		: new Float32Array(embedding);
}

function encodeEmbedding(floats: Float32Array): Buffer {
	return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

function rowToMemoryItem(row: MemoryRow): MemoryItem {
	return {
		id: row.id,
		chatId: row.chat_id,
		text: row.content,
		embedding: row.embedding
			? decodeEmbedding(row.embedding)
			: new Float32Array(0),
		embeddingModel: row.embedding_model ?? null,
		embeddingDim: row.embedding_dim ?? null,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		userId: row.user_id,
		category: row.category,
		expiresAt: row.expires_at,
		accessCount: row.access_count ?? 0,
		lastAccessedAt: row.last_accessed_at ?? null,
	};
}

export const memoryMethods = {
	/**
	 * Adds a memory fact and syncs its vector into `memories_vec`.
	 */
	addMemory(
		this: RepositorySelf,
		chatId: string,
		content: string,
		embedding: number[] | Float32Array,
		options?: {
			userId?: number | null;
			category?: MemoryCategory;
			ttlDays?: number | null;
			embeddingModel?: string;
		},
	): number {
		this.createChat(chatId, "");

		const countResult = stmts.getMemoryCount.get(chatId) as {
			count: number;
		} | null;
		if ((countResult?.count || 0) >= MAX_MEMORIES_PER_CHAT) {
			const deleted = stmts.deleteOldestMemory.get(chatId) as {
				id: number;
			} | null;
			if (deleted?.id) {
				deleteVecRows(db, [deleted.id]);
			}
			logger.info(
				`[Memory] Limit ${MAX_MEMORIES_PER_CHAT} reached for chat ${chatId}; oldest memory removed.`,
			);
		}

		const now = Math.floor(Date.now() / 1000);
		const userId = options?.userId ?? null;
		const category = options?.category ?? "PROFILE";
		const expiresAt =
			typeof options?.ttlDays === "number" && options.ttlDays !== 0
				? now + options.ttlDays * 86400
				: null;
		const floats = toFloat32Array(embedding);
		const embeddingModel =
			options?.embeddingModel || CONFIG.OPENAI_EMBEDDING_MODEL;
		const embeddingDim = floats.length > 0 ? floats.length : null;
		const searchContent = foldTurkishText(content);

		const inserted = stmts.insertMemory.get(
			chatId,
			content,
			searchContent,
			encodeEmbedding(floats),
			embeddingModel,
			embeddingDim,
			now,
			now,
			userId,
			category,
			expiresAt,
		) as { id: number };

		if (floats.length > 0) {
			upsertVecRow(
				db,
				inserted.id,
				chatId,
				userId,
				category,
				floats,
				embeddingModel,
			);
		}
		return inserted.id;
	},

	/**
	 * Checks for an exact case-insensitive duplicate in a chat without loading
	 * any embeddings into RAM.
	 */
	hasExactMemory(chatId: string, content: string): boolean {
		const normalized = content.trim().toLowerCase();
		if (!normalized) return false;
		const row = db
			.prepare(
				"SELECT 1 as ok FROM memories WHERE chat_id = ? AND lower(trim(content)) = ? LIMIT 1",
			)
			.get(chatId, normalized) as { ok: number } | null;
		return Boolean(row?.ok);
	},

	/**
	 * Retrieves all memory facts for a chat, excluding opted-out users.
	 */
	getMemories(this: RepositorySelf, chatId: string): MemoryItem[] {
		const rows = stmts.getMemories.all(chatId) as MemoryRow[];
		const parsed = rows.map(rowToMemoryItem);
		if (optedOutUserIds.size === 0) return parsed;
		return parsed.filter(
			(memory) => !memory.userId || !this.isUserOptedOut(memory.userId),
		);
	},

	getMemoriesByIds(ids: number[]): MemoryItem[] {
		if (ids.length === 0) return [];
		const placeholders = ids.map(() => "?").join(",");
		const rows = db
			.prepare(
				`SELECT id, chat_id, content, embedding, embedding_model, embedding_dim, created_at, updated_at, user_id, category, expires_at, access_count, last_accessed_at
				 FROM memories WHERE id IN (${placeholders})`,
			)
			.all(...ids) as MemoryRow[];
		return rows.map(rowToMemoryItem);
	},

	/**
	 * Deletes expired memories for one chat, or for every chat when omitted.
	 */
	pruneExpiredMemories(chatId?: string): number {
		const now = Math.floor(Date.now() / 1000);
		const rows = (
			chatId
				? stmts.pruneExpiredMemories.all(chatId, now)
				: stmts.pruneAllExpiredMemories.all(now)
		) as Array<{ id: number }>;

		if (rows.length > 0) {
			deleteVecRows(
				db,
				rows.map((r) => r.id),
			);
			logger.info(
				`[Memory] Pruned ${rows.length} expired memories${chatId ? ` for chat ${chatId}` : ""}.`,
			);
		}
		return rows.length;
	},

	/**
	 * Deletes unused DYNAMIC and TEMPORARY memories that have not been accessed
	 * since `staleBeforeTimestamp`. PROFILE memories are never auto-pruned.
	 */
	pruneUnusedMemories(staleBeforeTimestamp: number, chatId?: string): number {
		const rows = (
			chatId
				? stmts.pruneUnusedMemories.all(chatId, staleBeforeTimestamp)
				: stmts.pruneAllUnusedMemories.all(staleBeforeTimestamp)
		) as Array<{ id: number }>;

		if (rows.length > 0) {
			deleteVecRows(
				db,
				rows.map((r) => r.id),
			);
			logger.info(
				`[Memory] Pruned ${rows.length} unused DYNAMIC/TEMPORARY memories${chatId ? ` for chat ${chatId}` : ""}.`,
			);
		}
		return rows.length;
	},

	/**
	 * Increments `access_count` and sets `last_accessed_at` for retrieved memories.
	 */
	recordMemoryAccess(ids: number[]): void {
		if (ids.length === 0) return;
		const now = Math.floor(Date.now() / 1000);
		const touchMany = db.transaction((memoryIds: number[]) => {
			for (const id of memoryIds) {
				stmts.touchMemoryAccess.run(now, id);
			}
		});
		touchMany(ids);
	},

	/**
	 * Fetches recent non-expired memories in `chatId` for a set of active
	 * participant `userIds`, used as state context for Mem0-style state-diff
	 * extraction.
	 */
	getExistingMemoriesForParticipants(
		this: RepositorySelf,
		chatId: string,
		userIds: number[],
		limit = 40,
	): MemoryItem[] {
		const eligible = userIds.filter((id) => id > 0 && !this.isUserOptedOut(id));
		if (eligible.length === 0) return [];

		const now = Math.floor(Date.now() / 1000);
		const placeholders = eligible.map(() => "?").join(",");
		const rows = db
			.prepare(
				`SELECT id, chat_id, content, NULL as embedding, embedding_model, embedding_dim, created_at, updated_at, user_id, category, expires_at, access_count, last_accessed_at
				 FROM memories
				 WHERE chat_id = ?
				   AND user_id IN (${placeholders})
				   AND (expires_at IS NULL OR expires_at > ?)
				 ORDER BY updated_at DESC
				 LIMIT ?`,
			)
			.all(chatId, ...eligible, now, limit) as MemoryRow[];
		return rows.map(rowToMemoryItem);
	},

	getMemoryChatIds(): string[] {
		const rows = stmts.getMemoryChatIds.all() as Array<{ chat_id: string }>;
		return rows.map((r) => r.chat_id);
	},

	/**
	 * Sanitizes a search query into Turkish-folded FTS5 MATCH format, filtering
	 * stopwords and 1-char noise tokens, and adding Turkish agglutinative stem
	 * prefixes (e.g. "projesinde" -> "proje*") so inflected forms still recall.
	 */
	sanitizeFtsQuery(query: string): string {
		if (!query) return "";
		const folded = foldTurkishText(query);
		const rawTokens = folded
			.replace(/[^a-z0-9\s_]/g, " ")
			.trim()
			.split(/\s+/)
			.filter((token) => token.length >= 2 && !FTS_STOPWORDS.has(token));

		const expanded: string[] = [];
		const seen = new Set<string>();
		for (const token of rawTokens) {
			if (!seen.has(token)) {
				seen.add(token);
				expanded.push(token);
			}
			const stem = stripTurkishSuffix(token);
			if (
				stem &&
				stem !== token &&
				stem.length >= 4 &&
				!FTS_STOPWORDS.has(stem) &&
				!seen.has(stem)
			) {
				seen.add(stem);
				expanded.push(stem);
			}
			if (expanded.length >= 16) break;
		}

		if (expanded.length === 0) return "";
		return expanded.map((token) => `"${token}"*`).join(" OR ");
	},

	/**
	 * Performs full-text search on a single chat using FTS5 BM25 ranking.
	 */
	searchMemoriesFTS(
		this: RepositorySelf,
		chatId: string,
		query: string,
		limit = 20,
	): Array<{ id: number; text: string; rank: number }> {
		const sanitized = this.sanitizeFtsQuery(query);
		if (!sanitized) return [];

		try {
			return stmts.searchMemoriesFTS.all(sanitized, chatId, limit) as Array<{
				id: number;
				text: string;
				rank: number;
			}>;
		} catch (error) {
			logger.warn(
				`[Repository] FTS search failed for query "${query}":`,
				error,
			);
			return [];
		}
	},

	/**
	 * Performs cross-chat FTS5 search restricted to a user's non-expired PROFILE memories.
	 */
	searchUserProfileMemoriesFTS(
		this: RepositorySelf,
		userId: number,
		query: string,
		limit = 10,
	): Array<{ id: number; text: string; rank: number }> {
		if (userId <= 0 || this.isUserOptedOut(userId)) return [];
		const sanitized = this.sanitizeFtsQuery(query);
		if (!sanitized) return [];

		try {
			const now = Math.floor(Date.now() / 1000);
			return stmts.searchUserProfileMemoriesFTS.all(
				sanitized,
				userId,
				now,
				limit,
			) as Array<{ id: number; text: string; rank: number }>;
		} catch (error) {
			logger.warn(
				`[Repository] User profile FTS search failed for query "${query}":`,
				error,
			);
			return [];
		}
	},

	searchChatMemoriesVec(
		chatId: string,
		query: Float32Array,
		k = 25,
	): VecKnnHit[] {
		return knnSearchChat(db, chatId, query, k);
	},

	searchUserProfileMemoriesVec(
		userId: number,
		query: Float32Array,
		k = 10,
	): VecKnnHit[] {
		return knnSearchUserProfiles(db, userId, query, k);
	},

	/**
	 * Deletes specific memories by their IDs (unscoped, for admin/API).
	 */
	deleteMemoriesByIds(ids: number[]): void {
		if (ids.length === 0) return;
		const deleteMany = db.transaction((memoryIds: number[]) => {
			for (const id of memoryIds) {
				stmts.deleteMemoryById.run(id);
			}
		});
		deleteMany(ids);
		deleteVecRows(db, ids);
	},

	/**
	 * Deletes specific memories ONLY if they belong to `chatId` (prevents
	 * cross-chat deletion from hallucinated LLM IDs).
	 */
	deleteMemoriesByIdsForChat(chatId: string, ids: number[]): number {
		if (ids.length === 0) return 0;
		let deletedCount = 0;
		const actuallyDeleted: number[] = [];
		const deleteMany = db.transaction((memoryIds: number[]) => {
			for (const id of memoryIds) {
				const res = stmts.deleteMemoryByIdForChat.run(id, chatId);
				if (res.changes > 0) {
					deletedCount += res.changes;
					actuallyDeleted.push(id);
				}
			}
		});
		deleteMany(ids);
		if (actuallyDeleted.length > 0) {
			deleteVecRows(db, actuallyDeleted);
		}
		return deletedCount;
	},

	/**
	 * Updates a memory in place and keeps `search_content` & `memories_vec` synced.
	 */
	updateMemory(
		id: number,
		updates: {
			content?: string;
			category?: MemoryCategory;
			embedding?: number[] | Float32Array;
			embeddingModel?: string;
		},
	): MemoryRow | null {
		const existing = stmts.getMemoryById.get(id) as MemoryRow | null;
		if (!existing) return null;

		const content = updates.content ?? existing.content;
		const category = updates.category ?? existing.category;
		const searchContent = foldTurkishText(content);
		const now = Math.floor(Date.now() / 1000);

		if (updates.embedding && updates.embedding.length > 0) {
			const floats = toFloat32Array(updates.embedding);
			const model = updates.embeddingModel || CONFIG.OPENAI_EMBEDDING_MODEL;
			stmts.updateMemoryWithEmbedding.run(
				content,
				searchContent,
				category,
				encodeEmbedding(floats),
				model,
				floats.length,
				now,
				id,
			);
			upsertVecRow(
				db,
				id,
				existing.chat_id,
				existing.user_id,
				category,
				floats,
				model,
			);
		} else {
			stmts.updateMemoryWithoutEmbedding.run(
				content,
				searchContent,
				category,
				now,
				id,
			);
			if (existing.embedding && existing.embedding.byteLength > 0) {
				const existingFloats = decodeEmbedding(existing.embedding);
				upsertVecRow(
					db,
					id,
					existing.chat_id,
					existing.user_id,
					category,
					existingFloats,
					existing.embedding_model ?? undefined,
				);
			}
		}

		return { ...existing, content, category, updated_at: now };
	},

	getStaleEmbeddingMemories(
		currentModel: string,
		expectedDim: number | null,
		limit = 32,
	): MemoryRow[] {
		if (expectedDim && expectedDim > 0) {
			return db
				.prepare(
					`SELECT id, chat_id, content, embedding, embedding_model, embedding_dim, created_at, updated_at, user_id, category, expires_at
					 FROM memories
					 WHERE embedding IS NULL
					    OR embedding_model IS NULL
					    OR embedding_model != ?
					    OR embedding_dim IS NULL
					    OR embedding_dim != ?
					 ORDER BY updated_at DESC
					 LIMIT ?`,
				)
				.all(currentModel, expectedDim, limit) as MemoryRow[];
		}
		return db
			.prepare(
				`SELECT id, chat_id, content, embedding, embedding_model, embedding_dim, created_at, updated_at, user_id, category, expires_at
				 FROM memories
				 WHERE embedding IS NULL
				    OR embedding_model IS NULL
				    OR embedding_model != ?
				 ORDER BY updated_at DESC
				 LIMIT ?`,
			)
			.all(currentModel, limit) as MemoryRow[];
	},

	getMemoryCount(chatId: string): number {
		const result = stmts.getMemoryCount.get(chatId) as { count: number } | null;
		return result?.count || 0;
	},

	getMemoryById(id: number): MemoryRow | null {
		return (stmts.getMemoryById.get(id) as MemoryRow | null) || null;
	},

	/**
	 * Retrieves all non-expired memories for a specific person relevant to
	 * `chatId`: all their memories in `chatId` PLUS their cross-chat `PROFILE`
	 * memories (respecting opt-out & cross-chat isolation).
	 */
	getPersonMemoriesForChat(
		this: RepositorySelf,
		chatId: string,
		userId: number,
		limit = 25,
	): MemoryItem[] {
		if (userId <= 0 || this.isUserOptedOut(userId)) return [];
		const now = Math.floor(Date.now() / 1000);
		const rows = db
			.prepare(
				`SELECT id, chat_id, content, NULL as embedding, embedding_model, embedding_dim, created_at, updated_at, user_id, category, expires_at, access_count, last_accessed_at
				 FROM memories
				 WHERE user_id = ?
				   AND (chat_id = ? OR category = 'PROFILE')
				   AND (expires_at IS NULL OR expires_at > ?)
				 ORDER BY CASE category WHEN 'PROFILE' THEN 1 WHEN 'DYNAMIC' THEN 2 ELSE 3 END ASC, updated_at DESC
				 LIMIT ?`,
			)
			.all(userId, chatId, now, limit) as MemoryRow[];
		return rows.map(rowToMemoryItem);
	},
};

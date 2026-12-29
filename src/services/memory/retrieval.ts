import {
	type MemoryCategory,
	type MemoryItem,
	type MessageRow,
	Repository,
} from "../../db/repository";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import {
	DEFAULT_SIMILARITY_THRESHOLD,
	DEFAULT_TOP_K,
	PERSONAL_MEMORY_LIMIT,
	PERSONAL_MEMORY_MIN_SIMILARITY,
	RRF_K,
} from "./constants";
import { generateEmbedding } from "./embedding";
import { expandContextualQuery, isAnaphoricQuery } from "./queryExpansion";

export interface RetrievedMemory {
	text: string;
	userId?: number | null;
}

export interface AgenticMemoryHit {
	id: number;
	text: string;
	category: MemoryCategory;
	userId: number | null;
	createdAt: number;
}

interface QueryMemoriesOptions {
	activeTopic?: string;
	history?: MessageRow[];
	senderUserId?: number;
	mentionedUserIds?: number[];
	topK?: number;
	threshold?: number;
}

interface ScoredCandidate {
	memory: MemoryItem;
	cosSim: number;
	rrfScore: number;
	hasDense: boolean;
	hasFts: boolean;
	passedThreshold: boolean;
}

const TRIVIAL_QUERY_REGEX =
	/^(?:ok|okay|k|kk|tamam|tmm|evet|hayir|hayır|yok|var|olur|peki|aynen|haha+|hehe+|sjsj+|lol|lmao|xd+|selam|slm|merhaba|mrb|sa|as|hey|hi|yo|eyw|eyvallah|tesekkurler|teşekkürler|sagol|sağol|thanks|thx|ty|np|gg|wp|nice|cool|bruh|oha|lan|valla|harbi)[\s!?.]*$/i;

function isTrivialQuery(query: string): boolean {
	if (isAnaphoricQuery(query)) return false;
	if (query.length < 4) return true;
	return TRIVIAL_QUERY_REGEX.test(query);
}

function recencyBonus(
	createdAt: number,
	category: MemoryCategory,
	now: number,
): number {
	const ageDays = Math.max(0, (now - createdAt) / 86400);
	if (category === "TEMPORARY") return 0.004 * Math.exp(-0.25 * ageDays);
	if (category === "DYNAMIC") return 0.002 * Math.exp(-0.05 * ageDays);
	return 0.0005 * Math.exp(-0.01 * ageDays);
}

function collectDenseRanks(
	chatId: string,
	senderUserId: number | undefined,
	normQuery: Float32Array | null,
): Map<number, { rank: number; cosSim: number }> {
	const map = new Map<number, { rank: number; cosSim: number }>();
	if (!normQuery) return map;

	const chatHits = Repository.searchChatMemoriesVec(chatId, normQuery, 25);
	const profileHits =
		typeof senderUserId === "number" && senderUserId > 0
			? Repository.searchUserProfileMemoriesVec(senderUserId, normQuery, 10)
			: [];

	// Merge hits by best (lowest) cosine distance
	const bestDistance = new Map<number, number>();
	for (const hit of [...chatHits, ...profileHits]) {
		const prev = bestDistance.get(hit.memoryId);
		if (prev === undefined || hit.distance < prev) {
			bestDistance.set(hit.memoryId, hit.distance);
		}
	}

	const sorted = [...bestDistance.entries()].sort((a, b) => a[1] - b[1]);
	sorted.forEach(([id, distance], index) => {
		const cosSim = Math.max(-1, Math.min(1, 1 - distance));
		map.set(id, { rank: index + 1, cosSim });
	});
	return map;
}

function collectFtsRanks(
	chatId: string,
	senderUserId: number | undefined,
	enrichedQuery: string,
): Map<number, number> {
	const map = new Map<number, number>();
	const chatHits = Repository.searchMemoriesFTS(chatId, enrichedQuery, 20);
	const profileHits =
		typeof senderUserId === "number" && senderUserId > 0
			? Repository.searchUserProfileMemoriesFTS(senderUserId, enrichedQuery, 10)
			: [];

	let rank = 1;
	for (const hit of [...chatHits, ...profileHits]) {
		if (!map.has(hit.id)) {
			map.set(hit.id, rank++);
		}
	}
	return map;
}

function isCandidateAllowed(
	memory: MemoryItem,
	chatId: string,
	now: number,
): boolean {
	if (memory.expiresAt !== null && memory.expiresAt <= now) return false;
	if (memory.userId && Repository.isUserOptedOut(memory.userId)) return false;
	// Cross-chat isolation: only PROFILE memories may cross chat boundaries.
	if (
		memory.chatId &&
		memory.chatId !== chatId &&
		memory.category !== "PROFILE"
	) {
		return false;
	}
	return true;
}

function scoreCandidates(
	candidates: MemoryItem[],
	chatId: string,
	denseRanks: Map<number, { rank: number; cosSim: number }>,
	ftsRanks: Map<number, number>,
	hasDenseQuery: boolean,
	threshold: number,
	now: number,
): ScoredCandidate[] {
	const scored: ScoredCandidate[] = [];

	for (const memory of candidates) {
		if (!isCandidateAllowed(memory, chatId, now)) continue;

		const dense = denseRanks.get(memory.id);
		const ftsRank = ftsRanks.get(memory.id);
		const cosSim = dense?.cosSim ?? 0;

		const denseRrf = dense ? 1 / (RRF_K + dense.rank) : 0;
		const ftsRrf = ftsRank ? 1 / (RRF_K + ftsRank) : 0;
		const rrfScore =
			denseRrf + ftsRrf + recencyBonus(memory.createdAt, memory.category, now);

		// When dense search is unavailable (embedding failure or model reindex),
		// allow FTS hits to pass through cleanly.
		const passedThreshold = !hasDenseQuery
			? ftsRank !== undefined
			: (dense !== undefined && cosSim >= threshold) ||
				(ftsRank !== undefined &&
					(dense === undefined || cosSim >= Math.max(0.35, threshold - 0.18)));

		scored.push({
			memory,
			cosSim,
			rrfScore,
			hasDense: dense !== undefined,
			hasFts: ftsRank !== undefined,
			passedThreshold,
		});
	}

	return scored.sort((a, b) => b.rrfScore - a.rrfScore);
}

function selectCandidates(
	scored: ScoredCandidate[],
	senderUserId: number | undefined,
	mentionedUserIds: number[] | undefined,
	topK: number,
): { retrieved: RetrievedMemory[]; selectedIds: number[] } {
	const selectedIds = new Set<number>();
	const retrieved: RetrievedMemory[] = [];

	const add = (item: ScoredCandidate) => {
		if (retrieved.length >= topK || selectedIds.has(item.memory.id)) return;
		selectedIds.add(item.memory.id);
		retrieved.push({ text: item.memory.text, userId: item.memory.userId });
	};

	const priorityUsers = new Set<number>();
	if (typeof senderUserId === "number" && senderUserId > 0) {
		priorityUsers.add(senderUserId);
	}
	for (const uid of mentionedUserIds ?? []) {
		if (uid > 0) priorityUsers.add(uid);
	}

	if (priorityUsers.size > 0) {
		const personal = scored.filter(
			(item) =>
				typeof item.memory.userId === "number" &&
				priorityUsers.has(item.memory.userId) &&
				((item.memory.category === "PROFILE" &&
					(item.passedThreshold ||
						item.cosSim >= PERSONAL_MEMORY_MIN_SIMILARITY)) ||
					(item.memory.category === "DYNAMIC" && item.passedThreshold)),
		);
		for (const item of personal.slice(0, PERSONAL_MEMORY_LIMIT + 1)) {
			add(item);
		}
	}

	for (const item of scored) {
		if (retrieved.length >= topK) break;
		if (item.passedThreshold) add(item);
	}

	return { retrieved, selectedIds: [...selectedIds] };
}

async function queryMemories(
	chatId: string,
	query: string,
	options: QueryMemoriesOptions,
): Promise<RetrievedMemory[]> {
	const cleanQuery = query.trim();
	if (!cleanQuery || isTrivialQuery(cleanQuery)) return [];

	const enrichedQuery = expandContextualQuery(
		cleanQuery,
		options.history,
		options.activeTopic,
	);
	if (!enrichedQuery) return [];

	const queryEmbedding = await generateEmbedding(enrichedQuery);
	if (queryEmbedding.length === 0) {
		logger.warn(
			`[Memory RAG] Query embedding failed for chat ${chatId}. Falling back to FTS retrieval.`,
		);
	}

	const normQuery =
		queryEmbedding.length > 0 ? normalizeVector(queryEmbedding) : null;
	const denseRanks = collectDenseRanks(chatId, options.senderUserId, normQuery);
	const ftsRanks = collectFtsRanks(chatId, options.senderUserId, enrichedQuery);

	const candidateIds = new Set<number>([
		...denseRanks.keys(),
		...ftsRanks.keys(),
	]);
	if (candidateIds.size === 0) return [];

	const candidates = Repository.getMemoriesByIds([...candidateIds]);
	const threshold = options.threshold ?? DEFAULT_SIMILARITY_THRESHOLD;
	const topK = options.topK ?? DEFAULT_TOP_K;
	const now = Math.floor(Date.now() / 1000);

	const scored = scoreCandidates(
		candidates,
		chatId,
		denseRanks,
		ftsRanks,
		normQuery !== null && denseRanks.size > 0,
		threshold,
		now,
	);

	const { retrieved, selectedIds } = selectCandidates(
		scored,
		options.senderUserId,
		options.mentionedUserIds,
		topK,
	);
	if (selectedIds.length > 0) {
		Repository.recordMemoryAccess(selectedIds);
		logger.debug(
			`[Memory RAG] Selected ${selectedIds.length} memory(ies) (dense=${denseRanks.size}, fts=${ftsRanks.size}, ids=[${selectedIds.join(",")}]).`,
		);
	}
	return retrieved;
}

/**
 * Active agentic memory search (invoked by `search_memory` tool): bypasses
 * trivial-query filtering, uses a slightly broader recall threshold, and
 * supports optional person & category filters.
 */
export async function searchMemoriesAgentic(
	chatId: string,
	query: string,
	options?: {
		filterUserId?: number;
		filterCategory?: MemoryCategory;
		topK?: number;
	},
): Promise<AgenticMemoryHit[]> {
	const cleanQuery = query.trim();
	if (!cleanQuery) return [];

	const queryEmbedding = await generateEmbedding(cleanQuery);
	const normQuery =
		queryEmbedding.length > 0 ? normalizeVector(queryEmbedding) : null;
	const denseRanks = collectDenseRanks(
		chatId,
		options?.filterUserId,
		normQuery,
	);
	const ftsRanks = collectFtsRanks(chatId, options?.filterUserId, cleanQuery);

	const candidateIds = new Set<number>([
		...denseRanks.keys(),
		...ftsRanks.keys(),
	]);
	if (candidateIds.size === 0) return [];

	const candidates = Repository.getMemoriesByIds([...candidateIds]);
	const now = Math.floor(Date.now() / 1000);
	const scored = scoreCandidates(
		candidates,
		chatId,
		denseRanks,
		ftsRanks,
		normQuery !== null && denseRanks.size > 0,
		0.42,
		now,
	);

	const limit = Math.min(15, Math.max(1, options?.topK ?? 8));
	const filtered = scored.filter((item) => {
		if (!item.passedThreshold) return false;
		if (
			typeof options?.filterUserId === "number" &&
			item.memory.userId !== options.filterUserId
		) {
			return false;
		}
		if (
			options?.filterCategory &&
			item.memory.category !== options.filterCategory
		) {
			return false;
		}
		return true;
	});

	const selected = filtered.slice(0, limit).map((item) => item.memory);
	if (selected.length > 0) {
		Repository.recordMemoryAccess(selected.map((m) => m.id));
	}

	return selected.map((m) => ({
		id: m.id,
		text: m.text,
		category: m.category,
		userId: m.userId,
		createdAt: m.createdAt,
	}));
}

export async function getRelevantMemories(
	chatId: string,
	query: string,
	options: QueryMemoriesOptions = {},
): Promise<RetrievedMemory[]> {
	const cleanQuery = query.trim();
	if (!cleanQuery) return [];

	const memories = await queryMemories(chatId, cleanQuery, options);
	if (memories.length > 0) {
		logger.debug(
			`[Memory RAG] Retrieved ${memories.length} memories for query: "${cleanQuery}"`,
		);
	}
	return memories;
}

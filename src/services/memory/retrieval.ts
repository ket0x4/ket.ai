import { CONFIG } from "../../config";
import {
	type MemoryCategory,
	type MemoryItem,
	type MessageRow,
	type NewRetrievalTrace,
	Repository,
	type RetrievalTraceCandidate,
	type RetrievalTraceSource,
} from "../../db/repository";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import {
	DEFAULT_SIMILARITY_THRESHOLD,
	DEFAULT_TOP_K,
	RERANK_CANDIDATE_LIMIT,
	RERANK_DROP_OFF_RATIO,
	RRF_K,
} from "./constants";
import { generateEmbedding } from "./embedding";
import { isAnaphoricQuery, resolveRetrievalQueries } from "./queryExpansion";
import { rerankDocuments } from "./reranker";

export interface RetrievedMemory {
	id: number;
	text: string;
	category: MemoryCategory;
	userId?: number | null;
	score: number;
}

export interface AgenticMemoryHit {
	id: number;
	text: string;
	category: MemoryCategory;
	userId: number | null;
	createdAt: number;
}

export interface QueryMemoriesOptions {
	activeTopic?: string;
	history?: MessageRow[];
	replyToText?: string;
	senderUserId?: number;
	mentionedUserIds?: number[];
	filterUserId?: number;
	filterCategory?: MemoryCategory;
	topK?: number;
	threshold?: number;
	minRerankScore?: number;
	allowLlmRewrite?: boolean;
	useDense?: boolean;
	useReranker?: boolean;
	skipTrivialFilter?: boolean;
	source?: RetrievalTraceSource;
	recordTrace?: boolean;
	dryRun?: boolean;
}

export interface MemoryRetrievalInspection {
	retrieved: RetrievedMemory[];
	trace: NewRetrievalTrace;
}

interface ScoredCandidate {
	memory: MemoryItem;
	cosSim: number;
	ftsRank: number | null;
	rrfScore: number;
	rerankScore: number | null;
	actrBonus: number;
	finalScore: number;
	passedRrfThreshold: boolean;
}

const TRIVIAL_QUERY_REGEX =
	/^(?:ok|okay|k|kk|tamam|tmm|evet|hayir|hayır|yok|var|olur|peki|aynen|haha+|hehe+|sjsj+|lol|lmao|xd+|selam|slm|merhaba|mrb|sa|as|hey|hi|yo|eyw|eyvallah|tesekkurler|teşekkürler|sagol|sağol|thanks|thx|ty|np|gg|wp|nice|cool|bruh|oha|lan|valla|harbi)[\s!?.]*$/i;

function isTrivialQuery(query: string): boolean {
	if (isAnaphoricQuery(query)) return false;
	if (query.length < 4) return true;
	return TRIVIAL_QUERY_REGEX.test(query);
}

/**
 * Gentle ACT-R inspired activation tie-breaker in [0, 0.035]:
 * combines frequency (log access count) and recency (last accessed or created),
 * scaled small enough that semantic/rerank relevance always dominates.
 */
function actrActivationBonus(memory: MemoryItem, now: number): number {
	const refTs = Math.max(memory.createdAt, memory.lastAccessedAt ?? 0);
	const ageDays = Math.max(0, (now - refTs) / 86400);
	const decayRate =
		memory.category === "TEMPORARY"
			? 0.25
			: memory.category === "DYNAMIC"
				? 0.05
				: 0.008;
	const recency = Math.exp(-decayRate * ageDays);
	const freq = Math.min(
		1,
		Math.log1p(memory.accessCount ?? 0) / Math.log1p(20),
	);
	return Number((0.02 * recency + 0.015 * freq).toFixed(5));
}

function buildPriorityUserIds(
	senderUserId?: number,
	mentionedUserIds?: number[],
): number[] {
	const ids = new Set<number>();
	if (typeof senderUserId === "number" && senderUserId > 0) {
		ids.add(senderUserId);
	}
	for (const uid of mentionedUserIds ?? []) {
		if (typeof uid === "number" && uid > 0) {
			ids.add(uid);
		}
	}
	return [...ids];
}

function collectDenseRanks(
	chatId: string,
	priorityUserIds: number[],
	normQuery: Float32Array | null,
): Map<number, { rank: number; cosSim: number }> {
	const map = new Map<number, { rank: number; cosSim: number }>();
	if (!normQuery) return map;

	const bestDistance = new Map<number, number>();
	const chatHits = Repository.searchChatMemoriesVec(chatId, normQuery, 25);
	for (const hit of chatHits) {
		const prev = bestDistance.get(hit.memoryId);
		if (prev === undefined || hit.distance < prev) {
			bestDistance.set(hit.memoryId, hit.distance);
		}
	}

	for (const uid of priorityUserIds) {
		const profileHits = Repository.searchUserProfileMemoriesVec(
			uid,
			normQuery,
			10,
		);
		for (const hit of profileHits) {
			const prev = bestDistance.get(hit.memoryId);
			if (prev === undefined || hit.distance < prev) {
				bestDistance.set(hit.memoryId, hit.distance);
			}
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
	priorityUserIds: number[],
	ftsQuery: string,
): Map<number, number> {
	const map = new Map<number, number>();
	if (!ftsQuery.trim()) return map;

	let rank = 1;
	const chatHits = Repository.searchMemoriesFTS(chatId, ftsQuery, 20);
	for (const hit of chatHits) {
		if (!map.has(hit.id)) {
			map.set(hit.id, rank++);
		}
	}

	for (const uid of priorityUserIds) {
		const profileHits = Repository.searchUserProfileMemoriesFTS(
			uid,
			ftsQuery,
			10,
		);
		for (const hit of profileHits) {
			if (!map.has(hit.id)) {
				map.set(hit.id, rank++);
			}
		}
	}
	return map;
}

function isCandidateAllowed(
	memory: MemoryItem,
	chatId: string,
	now: number,
	filterUserId?: number,
	filterCategory?: MemoryCategory,
): boolean {
	if (memory.expiresAt !== null && memory.expiresAt <= now) return false;
	if (memory.userId && Repository.isUserOptedOut(memory.userId)) return false;
	if (typeof filterUserId === "number" && memory.userId !== filterUserId) {
		return false;
	}
	if (filterCategory && memory.category !== filterCategory) {
		return false;
	}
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

function scoreFirstStage(
	candidates: MemoryItem[],
	chatId: string,
	denseRanks: Map<number, { rank: number; cosSim: number }>,
	ftsRanks: Map<number, number>,
	hasDenseQuery: boolean,
	threshold: number,
	now: number,
	filterUserId?: number,
	filterCategory?: MemoryCategory,
): ScoredCandidate[] {
	const scored: ScoredCandidate[] = [];

	for (const memory of candidates) {
		if (
			!isCandidateAllowed(memory, chatId, now, filterUserId, filterCategory)
		) {
			continue;
		}

		const dense = denseRanks.get(memory.id);
		const ftsRank = ftsRanks.get(memory.id) ?? null;
		const cosSim = dense?.cosSim ?? 0;

		const denseRrf = dense ? 1 / (RRF_K + dense.rank) : 0;
		const ftsRrf = ftsRank !== null ? 1 / (RRF_K + ftsRank) : 0;
		const actrBonus = actrActivationBonus(memory, now);
		const rrfScore = denseRrf + ftsRrf;

		const passedRrfThreshold = !hasDenseQuery
			? ftsRank !== null
			: (dense !== undefined && cosSim >= threshold) ||
				(ftsRank !== null &&
					(dense === undefined || cosSim >= Math.max(0.35, threshold - 0.18)));

		scored.push({
			memory,
			cosSim,
			ftsRank,
			rrfScore,
			rerankScore: null,
			actrBonus,
			finalScore: rrfScore + actrBonus * 0.15,
			passedRrfThreshold,
		});
	}

	return scored.sort((a, b) => b.finalScore - a.finalScore);
}

function evaluateDropReason(
	item: ScoredCandidate,
	selectedCount: number,
	topK: number,
	usedReranker: boolean,
	minRerankScore: number,
	dropOffFloor: number,
): string | undefined {
	if (selectedCount >= topK) return "top_k_limit";
	if (!usedReranker) {
		return item.passedRrfThreshold
			? undefined
			: `below_similarity_threshold(${item.cosSim.toFixed(3)})`;
	}
	const score = item.rerankScore ?? 0;
	if (score < minRerankScore) {
		return `rerank_below_min(${score.toFixed(3)}<${minRerankScore})`;
	}
	if (selectedCount > 0 && score < dropOffFloor) {
		return `rerank_dropoff(${score.toFixed(3)}<${dropOffFloor.toFixed(3)})`;
	}
	return undefined;
}

function toTraceCandidate(
	item: ScoredCandidate,
	selected: boolean,
	dropReason?: string,
): RetrievalTraceCandidate {
	return {
		id: item.memory.id,
		text: item.memory.text,
		category: item.memory.category,
		userId: item.memory.userId,
		cosSim: Number(item.cosSim.toFixed(4)),
		ftsRank: item.ftsRank,
		rrfScore: Number(item.rrfScore.toFixed(5)),
		rerankScore:
			item.rerankScore !== null ? Number(item.rerankScore.toFixed(4)) : null,
		actrBonus: item.actrBonus,
		finalScore: Number(item.finalScore.toFixed(4)),
		selected,
		...(dropReason ? { dropReason } : {}),
	};
}

function selectAdaptiveCandidates(
	candidates: ScoredCandidate[],
	usedReranker: boolean,
	topK: number,
	minRerankScore: number,
): {
	retrieved: RetrievedMemory[];
	selectedIds: number[];
	traceCandidates: RetrievalTraceCandidate[];
} {
	const selectedIds = new Set<number>();
	const retrieved: RetrievedMemory[] = [];
	const traceCandidates: RetrievalTraceCandidate[] = [];

	const bestRerank =
		usedReranker && candidates.length > 0
			? Math.max(...candidates.map((c) => c.rerankScore ?? 0))
			: 0;
	const dropOffFloor = bestRerank * RERANK_DROP_OFF_RATIO;

	for (const item of candidates) {
		const dropReason = evaluateDropReason(
			item,
			retrieved.length,
			topK,
			usedReranker,
			minRerankScore,
			dropOffFloor,
		);
		const selected = dropReason === undefined;
		if (selected) {
			selectedIds.add(item.memory.id);
			retrieved.push({
				id: item.memory.id,
				text: item.memory.text,
				category: item.memory.category,
				userId: item.memory.userId,
				score: Number(item.finalScore.toFixed(4)),
			});
		}
		traceCandidates.push(toTraceCandidate(item, selected, dropReason));
	}

	return {
		retrieved,
		selectedIds: [...selectedIds],
		traceCandidates,
	};
}

async function applySecondStageRerank(
	semanticQuery: string,
	pool: ScoredCandidate[],
	enabled: boolean,
): Promise<{
	usedReranker: boolean;
	rerankerModel: string | null;
	rerankMs: number;
}> {
	if (!enabled || pool.length === 0) {
		return { usedReranker: false, rerankerModel: null, rerankMs: 0 };
	}

	const reranked = await rerankDocuments(
		semanticQuery,
		pool.map((c) => c.memory.text),
	);
	if (!reranked) {
		return { usedReranker: false, rerankerModel: null, rerankMs: 0 };
	}

	for (let i = 0; i < pool.length; i++) {
		const item = pool[i];
		if (!item) continue;
		const rScore = reranked.scores[i] ?? 0;
		item.rerankScore = rScore;
		item.finalScore = rScore + item.actrBonus;
	}
	pool.sort((a, b) => b.finalScore - a.finalScore);

	return {
		usedReranker: true,
		rerankerModel: reranked.model,
		rerankMs: reranked.latencyMs,
	};
}

function persistTraceSafely(
	trace: NewRetrievalTrace,
	shouldRecord: boolean,
): void {
	if (!shouldRecord) return;
	try {
		Repository.recordRetrievalTrace(trace);
	} catch (err) {
		logger.debug("[Memory RAG] Failed to record retrieval trace:", err);
	}
}

function makeEmptyTrace(
	chatId: string,
	rawQuery: string,
	source: RetrievalTraceSource,
	totalMs: number,
): NewRetrievalTrace {
	return {
		chatId,
		source,
		rawQuery,
		semanticQuery: rawQuery,
		ftsQuery: rawQuery,
		usedLlmRewrite: false,
		usedReranker: false,
		rerankerModel: null,
		denseCount: 0,
		ftsCount: 0,
		selectedCount: 0,
		latency: {
			rewriteMs: 0,
			embedMs: 0,
			denseMs: 0,
			ftsMs: 0,
			rerankMs: 0,
			totalMs,
		},
		candidates: [],
	};
}

async function computeQueryEmbedding(
	chatId: string,
	semanticQuery: string,
	useDense: boolean,
): Promise<{ normQuery: Float32Array | null; embedMs: number }> {
	if (!useDense) {
		return { normQuery: null, embedMs: 0 };
	}
	const embedStart = performance.now();
	const queryEmbedding = await generateEmbedding(semanticQuery);
	const embedMs = Math.round(performance.now() - embedStart);
	if (queryEmbedding.length === 0) {
		logger.warn(
			`[Memory RAG] Query embedding failed for chat ${chatId}. Falling back to FTS retrieval.`,
		);
		return { normQuery: null, embedMs };
	}
	return { normQuery: normalizeVector(queryEmbedding), embedMs };
}

/**
 * Full retrieval pipeline with per-stage timing and candidate score tracing.
 * Used by turn injection, the Web UI Playground, and the offline eval harness.
 */
export async function inspectMemoryRetrieval(
	chatId: string,
	query: string,
	options: QueryMemoriesOptions = {},
): Promise<MemoryRetrievalInspection> {
	const totalStart = performance.now();
	const source: RetrievalTraceSource = options.source ?? "turn";
	const cleanQuery = query.trim();

	if (
		!cleanQuery ||
		(!options.skipTrivialFilter && isTrivialQuery(cleanQuery))
	) {
		return {
			retrieved: [],
			trace: makeEmptyTrace(
				chatId,
				cleanQuery,
				source,
				Math.round(performance.now() - totalStart),
			),
		};
	}

	const resolved = await resolveRetrievalQueries(cleanQuery, {
		chatId,
		history: options.history,
		activeTopic: options.activeTopic,
		replyToText: options.replyToText,
		allowLlmRewrite: options.allowLlmRewrite,
	});

	const { normQuery, embedMs } = await computeQueryEmbedding(
		chatId,
		resolved.semanticQuery,
		options.useDense !== false,
	);

	const priorityUserIds = buildPriorityUserIds(
		options.senderUserId,
		options.mentionedUserIds,
	);

	const denseStart = performance.now();
	const denseRanks = collectDenseRanks(chatId, priorityUserIds, normQuery);
	const denseMs = Math.round(performance.now() - denseStart);

	const ftsStart = performance.now();
	const ftsRanks = collectFtsRanks(chatId, priorityUserIds, resolved.ftsQuery);
	const ftsMs = Math.round(performance.now() - ftsStart);

	const candidateIds = new Set<number>([
		...denseRanks.keys(),
		...ftsRanks.keys(),
	]);

	const threshold = options.threshold ?? DEFAULT_SIMILARITY_THRESHOLD;
	const topK = options.topK ?? DEFAULT_TOP_K;
	const minRerankScore = options.minRerankScore ?? CONFIG.RERANKER_MIN_SCORE;

	let pool: ScoredCandidate[] = [];
	if (candidateIds.size > 0) {
		const candidates = Repository.getMemoriesByIds([...candidateIds]);
		const now = Math.floor(Date.now() / 1000);
		pool = scoreFirstStage(
			candidates,
			chatId,
			denseRanks,
			ftsRanks,
			normQuery !== null && denseRanks.size > 0,
			threshold,
			now,
			options.filterUserId,
			options.filterCategory,
		).slice(0, RERANK_CANDIDATE_LIMIT);
	}

	const { usedReranker, rerankerModel, rerankMs } =
		await applySecondStageRerank(
			resolved.semanticQuery,
			pool,
			options.useReranker !== false,
		);

	const { retrieved, selectedIds, traceCandidates } = selectAdaptiveCandidates(
		pool,
		usedReranker,
		topK,
		minRerankScore,
	);

	if (!options.dryRun && selectedIds.length > 0) {
		Repository.recordMemoryAccess(selectedIds);
	}

	const trace: NewRetrievalTrace = {
		chatId,
		source,
		rawQuery: cleanQuery,
		semanticQuery: resolved.semanticQuery,
		ftsQuery: resolved.ftsQuery,
		usedLlmRewrite: resolved.usedLlmRewrite,
		usedReranker,
		rerankerModel,
		denseCount: denseRanks.size,
		ftsCount: ftsRanks.size,
		selectedCount: retrieved.length,
		latency: {
			rewriteMs: resolved.rewriteLatencyMs,
			embedMs,
			denseMs,
			ftsMs,
			rerankMs,
			totalMs: Math.round(performance.now() - totalStart),
		},
		candidates: traceCandidates,
	};

	persistTraceSafely(trace, options.recordTrace !== false);

	if (selectedIds.length > 0) {
		logger.debug(
			`[Memory RAG] Selected ${selectedIds.length} memory(ies) (dense=${denseRanks.size}, fts=${ftsRanks.size}, rerank=${usedReranker}, total=${trace.latency.totalMs}ms, ids=[${selectedIds.join(",")}]).`,
		);
	}

	return { retrieved, trace };
}

/**
 * Active agentic memory search (invoked by `search_memory` tool): bypasses
 * trivial-query filtering, uses a broader recall threshold, and supports
 * optional person & category filters.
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
	const limit = Math.min(15, Math.max(1, options?.topK ?? 8));
	const { retrieved } = await inspectMemoryRetrieval(chatId, query, {
		senderUserId: options?.filterUserId,
		filterUserId: options?.filterUserId,
		filterCategory: options?.filterCategory,
		topK: limit,
		threshold: 0.42,
		minRerankScore: Math.min(0.25, CONFIG.RERANKER_MIN_SCORE),
		allowLlmRewrite: false,
		skipTrivialFilter: true,
		source: "agentic",
		dryRun: true,
	});

	const matchingIds = retrieved.map((r) => r.id);
	if (matchingIds.length === 0) return [];

	const byId = new Map(
		Repository.getMemoriesByIds(matchingIds).map((m) => [m.id, m]),
	);
	const ordered = matchingIds
		.map((id) => byId.get(id))
		.filter((m): m is MemoryItem => Boolean(m));

	if (ordered.length > 0) {
		Repository.recordMemoryAccess(ordered.map((m) => m.id));
	}

	return ordered.map((m) => ({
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

	const { retrieved } = await inspectMemoryRetrieval(chatId, cleanQuery, {
		...options,
		source: "turn",
	});
	if (retrieved.length > 0) {
		logger.debug(
			`[Memory RAG] Retrieved ${retrieved.length} memories for query: "${cleanQuery}"`,
		);
	}
	return retrieved;
}

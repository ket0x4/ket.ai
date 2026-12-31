import { RETRIEVAL_TRACE_MAX_ROWS } from "../../services/memory/constants";
import { db } from "../index";
import type { MemoryCategory } from "./types";

export type RetrievalTraceSource = "turn" | "agentic" | "playground";

interface RetrievalTraceLatency {
	rewriteMs: number;
	embedMs: number;
	denseMs: number;
	ftsMs: number;
	rerankMs: number;
	totalMs: number;
}

export interface RetrievalTraceCandidate {
	id: number;
	text: string;
	category: MemoryCategory;
	userId: number | null;
	cosSim: number;
	ftsRank: number | null;
	rrfScore: number;
	rerankScore: number | null;
	actrBonus: number;
	finalScore: number;
	selected: boolean;
	dropReason?: string;
}

export interface NewRetrievalTrace {
	chatId: string;
	source: RetrievalTraceSource;
	rawQuery: string;
	semanticQuery: string;
	ftsQuery: string;
	usedLlmRewrite: boolean;
	usedReranker: boolean;
	rerankerModel?: string | null;
	denseCount: number;
	ftsCount: number;
	selectedCount: number;
	latency: RetrievalTraceLatency;
	candidates: RetrievalTraceCandidate[];
}

export interface RetrievalTraceEntry extends NewRetrievalTrace {
	id: number;
	createdAt: number;
}

interface RawTraceRow {
	id: number;
	chat_id: string;
	source: string;
	raw_query: string;
	semantic_query: string;
	fts_query: string;
	used_llm_rewrite: number;
	used_reranker: number;
	reranker_model: string | null;
	dense_count: number;
	fts_count: number;
	selected_count: number;
	latency_json: string;
	candidates_json: string;
	created_at: number;
}

function mapTraceRow(row: RawTraceRow): RetrievalTraceEntry {
	let latency: RetrievalTraceLatency = {
		rewriteMs: 0,
		embedMs: 0,
		denseMs: 0,
		ftsMs: 0,
		rerankMs: 0,
		totalMs: 0,
	};
	let candidates: RetrievalTraceCandidate[] = [];
	try {
		latency = JSON.parse(row.latency_json) as RetrievalTraceLatency;
	} catch {}
	try {
		candidates = JSON.parse(row.candidates_json) as RetrievalTraceCandidate[];
	} catch {}

	return {
		id: row.id,
		chatId: row.chat_id,
		source: row.source as RetrievalTraceSource,
		rawQuery: row.raw_query,
		semanticQuery: row.semantic_query,
		ftsQuery: row.fts_query,
		usedLlmRewrite: row.used_llm_rewrite === 1,
		usedReranker: row.used_reranker === 1,
		rerankerModel: row.reranker_model,
		denseCount: row.dense_count,
		ftsCount: row.fts_count,
		selectedCount: row.selected_count,
		latency,
		candidates,
		createdAt: row.created_at,
	};
}

export const retrievalTraceMethods = {
	recordRetrievalTrace(trace: NewRetrievalTrace): number {
		const now = Math.floor(Date.now() / 1000);
		const inserted = db
			.prepare(
				`INSERT INTO memory_retrieval_traces (
					chat_id, source, raw_query, semantic_query, fts_query,
					used_llm_rewrite, used_reranker, reranker_model,
					dense_count, fts_count, selected_count,
					latency_json, candidates_json, created_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				RETURNING id`,
			)
			.get(
				trace.chatId,
				trace.source,
				trace.rawQuery,
				trace.semanticQuery,
				trace.ftsQuery,
				trace.usedLlmRewrite ? 1 : 0,
				trace.usedReranker ? 1 : 0,
				trace.rerankerModel ?? null,
				trace.denseCount,
				trace.ftsCount,
				trace.selectedCount,
				JSON.stringify(trace.latency),
				JSON.stringify(trace.candidates.slice(0, 20)),
				now,
			) as { id: number };

		// Keep a rolling window of the most recent RETRIEVAL_TRACE_MAX_ROWS rows
		// using the primary key index instead of an unindexed NOT IN anti-join.
		db.prepare(
			`DELETE FROM memory_retrieval_traces
			 WHERE id <= (
				SELECT id FROM memory_retrieval_traces
				ORDER BY id DESC
				LIMIT 1 OFFSET ?
			 )`,
		).run(RETRIEVAL_TRACE_MAX_ROWS);

		return inserted.id;
	},

	getRetrievalTraces(options?: {
		chatId?: string;
		limit?: number;
	}): RetrievalTraceEntry[] {
		const limit = Math.min(200, Math.max(1, options?.limit ?? 50));
		const rows = options?.chatId
			? (db
					.prepare(
						`SELECT * FROM memory_retrieval_traces
						 WHERE chat_id = ?
						 ORDER BY id DESC
						 LIMIT ?`,
					)
					.all(options.chatId, limit) as RawTraceRow[])
			: (db
					.prepare(
						`SELECT * FROM memory_retrieval_traces
						 ORDER BY id DESC
						 LIMIT ?`,
					)
					.all(limit) as RawTraceRow[]);
		return rows.map(mapTraceRow);
	},

	pruneRetrievalTraces(beforeUnixSec: number): number {
		const res = db
			.prepare("DELETE FROM memory_retrieval_traces WHERE created_at < ?")
			.run(beforeUnixSec);
		return res.changes;
	},
};

import { CONFIG } from "../../config";
import { db } from "../../db";
import { Repository } from "../../db/repository";
import { ensureVecIndex, getActiveVecDim } from "../../db/vec";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import { jobManager } from "../jobs";
import { REINDEX_BATCH_SIZE } from "./constants";
import { generateEmbeddingsBatch } from "./embedding";

export interface ReindexBatchResult {
	reindexed: number;
	remaining: number;
}

/**
 * Re-embeds a batch of memories whose stored `embedding_model` or `embedding_dim`
 * no longer matches the active `CONFIG.OPENAI_EMBEDDING_MODEL`.
 * Keeps `memories_vec` updated incrementally without blocking chat turns.
 */
export async function reindexStaleMemoriesBatch(
	limit = REINDEX_BATCH_SIZE,
): Promise<ReindexBatchResult> {
	const model = CONFIG.OPENAI_EMBEDDING_MODEL;
	const activeDim = getActiveVecDim(db);
	const staleRows = Repository.getStaleEmbeddingMemories(
		model,
		activeDim,
		limit,
	);

	if (staleRows.length === 0) {
		return { reindexed: 0, remaining: 0 };
	}

	const embeddings = await generateEmbeddingsBatch(
		staleRows.map((row) => row.content),
	);

	let reindexed = 0;
	let newDim: number | null = activeDim;

	for (let i = 0; i < staleRows.length; i++) {
		const row = staleRows[i];
		const raw = embeddings[i];
		if (!row || !raw || raw.length === 0) continue;

		const norm = normalizeVector(raw);
		if (newDim !== norm.length) {
			ensureVecIndex(db, norm.length, model);
			newDim = norm.length;
		}
		Repository.updateMemory(row.id, {
			embedding: norm,
			embeddingModel: model,
		});
		reindexed++;
	}

	const remainingRows = Repository.getStaleEmbeddingMemories(model, newDim, 1);
	const remaining = remainingRows.length;

	if (reindexed > 0) {
		logger.info(
			`[Memory Reindex] Re-embedded ${reindexed} stale memory(ies) with model '${model}'${remaining > 0 ? " (more remaining)" : ""}.`,
		);
	}

	// If more stale rows remain, schedule the next batch cleanly via jobManager
	if (reindexed > 0 && remaining > 0) {
		jobManager.enqueue("reindex:memories", async () => {
			await reindexStaleMemoriesBatch(limit);
		});
	}

	return { reindexed, remaining };
}

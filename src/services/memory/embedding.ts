import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { getOpenAiEmbeddingClient } from "../llm/client";
import { rateLimiters, runApiCall } from "../llm/middleware";
import { EMBEDDING_CACHE_SIZE } from "./constants";

const queryEmbeddingCache = new Map<string, number[]>();

function makeEmbeddingCacheKey(trimmedText: string): string {
	return `${CONFIG.OPENAI_EMBEDDING_MODEL}::${trimmedText.toLowerCase()}`;
}

function cacheEmbedding(cacheKey: string, values: number[]): void {
	if (values.length === 0) return;
	if (queryEmbeddingCache.size >= EMBEDDING_CACHE_SIZE) {
		const oldest = queryEmbeddingCache.keys().next().value;
		if (oldest) queryEmbeddingCache.delete(oldest);
	}
	queryEmbeddingCache.set(cacheKey, values);
}

export async function generateEmbedding(text: string): Promise<number[]> {
	try {
		const trimmed = text.trim();
		if (!trimmed) return [];
		const cacheKey = makeEmbeddingCacheKey(trimmed);
		const cached = queryEmbeddingCache.get(cacheKey);
		if (cached) return cached;

		const response = await runApiCall(
			() =>
				getOpenAiEmbeddingClient().embeddings.create({
					model: CONFIG.OPENAI_EMBEDDING_MODEL,
					input: trimmed,
				}),
			{
				limiter: rateLimiters.embedding,
				baseDelayMs: 1000,
				logLabel: "OpenAI:embedding",
			},
		);

		const values = response.data?.[0]?.embedding || [];
		cacheEmbedding(cacheKey, values);
		return values;
	} catch (error) {
		logger.error("Error generating embedding:", error);
		return [];
	}
}

/**
 * Generates embeddings for multiple texts in a single batched API call,
 * serving any already-cached texts for the active embedding model without
 * hitting the API.
 */
export async function generateEmbeddingsBatch(
	texts: string[],
): Promise<number[][]> {
	if (texts.length === 0) return [];
	const results: number[][] = new Array(texts.length).fill([]);
	const missingIndices: number[] = [];
	const missingInputs: string[] = [];

	for (let i = 0; i < texts.length; i++) {
		const trimmed = (texts[i] || "").trim();
		if (!trimmed) continue;
		const cached = queryEmbeddingCache.get(makeEmbeddingCacheKey(trimmed));
		if (cached) {
			results[i] = cached;
		} else {
			missingIndices.push(i);
			missingInputs.push(trimmed);
		}
	}

	if (missingInputs.length === 0) return results;

	try {
		const response = await runApiCall(
			() =>
				getOpenAiEmbeddingClient().embeddings.create({
					model: CONFIG.OPENAI_EMBEDDING_MODEL,
					input: missingInputs,
				}),
			{
				limiter: rateLimiters.embedding,
				baseDelayMs: 1000,
				logLabel: "OpenAI:embedding-batch",
			},
		);

		for (const item of response.data || []) {
			const idx = missingIndices[item.index];
			const input = missingInputs[item.index];
			if (idx !== undefined && input && item.embedding?.length) {
				results[idx] = item.embedding;
				cacheEmbedding(makeEmbeddingCacheKey(input), item.embedding);
			}
		}
	} catch (error) {
		logger.error("Error generating batch embeddings:", error);
	}

	return results;
}

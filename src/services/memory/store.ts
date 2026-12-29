import { CONFIG } from "../../config";
import { type MemoryCategory, Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import { jobManager } from "../jobs";
import { consolidateMemories } from "./consolidation";
import { CONSOLIDATION_INTERVAL, DUPLICATE_SIMILARITY } from "./constants";
import { generateEmbedding } from "./embedding";

export interface ProcessMemoryResult {
	status: "saved" | "duplicate" | "opted_out" | "invalid" | "error";
	memoryId?: number;
	reason?: string;
}

// Per-chat write serialization queue to prevent concurrent check-then-insert
// races from bypassing exact or semantic deduplication.
const chatWriteQueues = new Map<string, Promise<unknown>>();

function withChatMemoryWriteLock<T>(
	chatId: string,
	fn: () => Promise<T>,
): Promise<T> {
	const prev = chatWriteQueues.get(chatId) ?? Promise.resolve();
	const next = prev.then(fn, fn);
	const tracked = next.finally(() => {
		if (chatWriteQueues.get(chatId) === tracked) {
			chatWriteQueues.delete(chatId);
		}
	});
	chatWriteQueues.set(chatId, tracked);
	return next;
}

function isSemanticDuplicate(
	chatId: string,
	embedding: Float32Array,
	newUserId?: number | null,
): boolean {
	const hits = Repository.searchChatMemoriesVec(chatId, embedding, 5);
	const candidateIds = hits
		.filter((h) => 1 - h.distance > DUPLICATE_SIMILARITY)
		.map((h) => h.memoryId);

	if (candidateIds.length === 0) return false;

	const candidates = Repository.getMemoriesByIds(candidateIds);
	for (const memory of candidates) {
		if (
			typeof newUserId === "number" &&
			typeof memory.userId === "number" &&
			newUserId !== memory.userId
		) {
			continue;
		}
		return true;
	}
	return false;
}

function scheduleConsolidationIfNeeded(chatId: string): void {
	const count = Repository.incrementConsolidationCounter(chatId);
	if (count >= CONSOLIDATION_INTERVAL) {
		jobManager.enqueue(`consolidate:${chatId}`, async () => {
			await consolidateMemories(chatId);
		});
	}
}

function checkOptOut(
	chatId: string,
	text: string,
	options?: { userId?: number | null; username?: string | null },
): boolean {
	if (options?.userId && Repository.isUserOptedOut(options.userId)) {
		logger.debug(
			`[Memory Store] Skipped memory for opted-out user ${options.userId} in chat ${chatId}:`,
			text,
		);
		return true;
	}
	if (options?.username && Repository.isUsernameOptedOut(options.username)) {
		logger.debug(
			`[Memory Store] Skipped memory for opted-out username "${options.username}" in chat ${chatId}:`,
			text,
		);
		return true;
	}
	const colonIndex = text.indexOf(":");
	if (colonIndex > 0) {
		const prefix = text.slice(0, colonIndex).trim();
		if (Repository.isUsernameOptedOut(prefix)) {
			logger.debug(
				`[Memory Store] Skipped memory for opted-out username "${prefix}" in chat ${chatId}:`,
				text,
			);
			return true;
		}
	}
	return false;
}

export async function processNewMemory(
	chatId: string,
	content: string,
	options?: {
		userId?: number | null;
		username?: string | null;
		category?: MemoryCategory;
		ttlDays?: number | null;
		embedding?: number[];
	},
): Promise<ProcessMemoryResult> {
	const text = content?.trim();
	if (!text || !chatId || options?.userId === 0) {
		return { status: "invalid", reason: "Empty memory or invalid chat/user." };
	}

	if (checkOptOut(chatId, text, options)) {
		return { status: "opted_out", reason: "User has opted out of memory." };
	}

	return withChatMemoryWriteLock(chatId, async () => {
		if (Repository.hasExactMemory(chatId, text)) {
			logger.debug(
				`[Memory Store] Skipped exact duplicate memory for chat ${chatId}:`,
				text,
			);
			return { status: "duplicate", reason: "Exact duplicate memory exists." };
		}

		const rawEmbedding =
			options?.embedding && options.embedding.length > 0
				? options.embedding
				: await generateEmbedding(text);
		if (rawEmbedding.length === 0) {
			logger.warn(
				`[Memory Store] Skipped memory for chat ${chatId} due to embedding failure:`,
				text,
			);
			return { status: "error", reason: "Embedding service unavailable." };
		}

		const embedding = normalizeVector(rawEmbedding);
		if (isSemanticDuplicate(chatId, embedding, options?.userId)) {
			logger.debug(
				`[Memory Store] Skipped semantically duplicate memory for chat ${chatId}:`,
				text,
			);
			return {
				status: "duplicate",
				reason: "Semantically similar memory already exists.",
			};
		}

		logger.info(`[Memory Store] Adding memory to chat ${chatId}:`, text);
		const memoryId = Repository.addMemory(chatId, text, embedding, {
			userId: options?.userId,
			category: options?.category,
			ttlDays: options?.ttlDays,
			embeddingModel: CONFIG.OPENAI_EMBEDDING_MODEL,
		});
		scheduleConsolidationIfNeeded(chatId);
		return { status: "saved", memoryId };
	});
}

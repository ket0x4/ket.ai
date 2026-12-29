import { type MemoryItem, Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { openAiProvider } from "../llm/openAiProvider";

const CLEANUP_BATCH_SIZE = 40;

export interface MemoryCleanupResult {
	evaluated: number;
	deleted: number;
	chatsProcessed: number;
}

interface CleanupDecision {
	deleteIds?: number[];
}

const CLEANUP_SCHEMA: Record<string, unknown> = {
	type: "OBJECT",
	properties: {
		deleteIds: {
			type: "ARRAY",
			items: { type: "INTEGER" },
			description:
				"Exact numeric IDs of memories to delete because they lack durable future utility or are redundant/superseded.",
		},
	},
	required: ["deleteIds"],
};

let cleanupInProgress = false;

export function isMemoryCleanupRunning(): boolean {
	return cleanupInProgress;
}

function buildCleanupPrompt(batch: MemoryItem[]): string {
	const lines = batch
		.map((m) => {
			const date = new Date(m.createdAt * 1000).toISOString().slice(0, 10);
			const hits = m.accessCount ?? 0;
			return `ID:${m.id} (${date}, ${m.category}, accessed:${hits}x): ${m.text}`;
		})
		.join("\n");

	return `Audit the following stored memories for long-term usefulness.
Select IDs to DELETE if a memory:
- has no durable future utility (momentary/ephemeral chatter, trivial one-off remarks, or unactionable noise that would not meaningfully improve future conversations), OR
- is redundant with, duplicated by, or superseded by another memory in this list.

KEEP memories that capture genuine lasting personal facts, preferences, relationships, recurring context, or ongoing medium-term projects/status.
If all memories are worth keeping, return {"deleteIds":[]}.

Memories:
${lines}`;
}

async function auditBatch(
	chatId: string,
	batch: MemoryItem[],
): Promise<number> {
	const allowedIds = new Set(batch.map((m) => m.id));
	const decision = await openAiProvider.generateStructured<CleanupDecision>(
		buildCleanupPrompt(batch),
		CLEANUP_SCHEMA,
		"Audit stored memories and return IDs that lack durable future utility or are redundant.",
		undefined,
		{ chatId, callType: "memory" },
	);

	const rawDeleteIds = Array.isArray(decision?.deleteIds)
		? decision.deleteIds
		: [];
	const validDeleteIds = rawDeleteIds.filter(
		(id): id is number => typeof id === "number" && allowedIds.has(id),
	);
	if (validDeleteIds.length === 0) return 0;

	return Repository.deleteMemoriesByIdsForChat(chatId, [
		...new Set(validDeleteIds),
	]);
}

/**
 * Evaluates existing memories in batches using the durable-utility principle
 * (no hardcoded ban lists) and removes low-value/redundant entries.
 */
export async function cleanupNoisyMemories(
	chatId?: string,
): Promise<MemoryCleanupResult> {
	if (cleanupInProgress) {
		throw new Error("Memory cleanup is already running.");
	}
	cleanupInProgress = true;

	let evaluated = 0;
	let deleted = 0;
	let chatsProcessed = 0;

	try {
		const targetChatIds = chatId ? [chatId] : Repository.getMemoryChatIds();
		logger.info(
			`[Memory Cleanup] Starting audit across ${targetChatIds.length} chat(s)${chatId ? ` (chat=${chatId})` : ""}...`,
		);

		for (const currentChatId of targetChatIds) {
			const memories = Repository.getMemories(currentChatId);
			if (memories.length === 0) continue;

			chatsProcessed++;
			let chatDeleted = 0;
			for (let i = 0; i < memories.length; i += CLEANUP_BATCH_SIZE) {
				const batch = memories.slice(i, i + CLEANUP_BATCH_SIZE);
				evaluated += batch.length;
				try {
					chatDeleted += await auditBatch(currentChatId, batch);
				} catch (error) {
					logger.error(
						`[Memory Cleanup] Batch audit failed for chat ${currentChatId}:`,
						error,
					);
				}
			}
			deleted += chatDeleted;
			if (chatDeleted > 0) {
				logger.info(
					`[Memory Cleanup] Chat ${currentChatId}: removed ${chatDeleted}/${memories.length} memories.`,
				);
			}
		}

		logger.info(
			`[Memory Cleanup] Completed: evaluated=${evaluated}, deleted=${deleted}, chats=${chatsProcessed}.`,
		);
		return { evaluated, deleted, chatsProcessed };
	} finally {
		cleanupInProgress = false;
	}
}

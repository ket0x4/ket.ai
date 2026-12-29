import { CONFIG } from "../../config";
import { type MemoryItem, Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import { openAiProvider } from "../llm/openAiProvider";
import { CONSOLIDATION_CLUSTER_THRESHOLD } from "./constants";
import { generateEmbeddingsBatch } from "./embedding";

const MAX_CLUSTER_SIZE = 10;
const MAX_CLUSTERS_PER_RUN = 8;

interface ConsolidationDecision {
	deleteIds?: number[] | null;
	updates?: Array<{
		keepId?: number | null;
		content?: string | null;
		mergeIds?: number[] | null;
	}> | null;
}

const CONSOLIDATION_SCHEMA: Record<string, unknown> = {
	type: "OBJECT",
	properties: {
		deleteIds: {
			type: "ARRAY",
			items: { type: "INTEGER" },
			description: "Memory IDs to delete (exact duplicates, spam, obsolete).",
		},
		updates: {
			type: "ARRAY",
			items: {
				type: "OBJECT",
				properties: {
					keepId: { type: "INTEGER", description: "ID to update and keep." },
					content: {
						type: "STRING",
						description: "Merged/updated concise fact text.",
					},
					mergeIds: {
						type: "ARRAY",
						items: { type: "INTEGER" },
						description: "Redundant IDs absorbed into keepId and deleted.",
					},
				},
				required: ["keepId", "content"],
			},
		},
	},
};

function collectClusterMembers(
	chatId: string,
	seed: MemoryItem,
	byId: Map<number, MemoryItem>,
	visited: Set<number>,
): MemoryItem[] {
	const hits = Repository.searchChatMemoriesVec(
		chatId,
		seed.embedding,
		MAX_CLUSTER_SIZE,
	);
	const members: MemoryItem[] = [];
	const seedUser = seed.userId ?? 0;

	for (const hit of hits) {
		if (1 - hit.distance < CONSOLIDATION_CLUSTER_THRESHOLD) continue;
		const member = byId.get(hit.memoryId);
		if (!member || visited.has(member.id)) continue;
		if ((member.userId ?? 0) !== seedUser) continue;
		members.push(member);
	}
	return members;
}

/**
 * Groups memories in a chat into similarity clusters (`>= 0.70`) using
 * `sqlite-vec` KNN queries so consolidation compares related/conflicting facts
 * regardless of when they were created, while skipping unrelated memories.
 */
function buildSimilarityClusters(
	chatId: string,
	memories: MemoryItem[],
): MemoryItem[][] {
	const byId = new Map<number, MemoryItem>(memories.map((m) => [m.id, m]));
	const visited = new Set<number>();
	const clusters: MemoryItem[][] = [];

	for (const seed of memories) {
		if (visited.has(seed.id) || seed.embedding.length === 0) continue;

		const members = collectClusterMembers(chatId, seed, byId, visited);
		if (members.length < 2) continue;

		for (const m of members) visited.add(m.id);
		clusters.push(members.slice(0, MAX_CLUSTER_SIZE));
		if (clusters.length >= MAX_CLUSTERS_PER_RUN) break;
	}

	return clusters;
}

function collectMergeIds(
	mergeIds: unknown,
	allowedIds: Set<number>,
	keepId: number,
	toDelete: Set<number>,
): void {
	if (!Array.isArray(mergeIds)) return;
	for (const mid of mergeIds) {
		if (typeof mid === "number" && allowedIds.has(mid) && mid !== keepId) {
			toDelete.add(mid);
		}
	}
}

function collectAllowedDecisionOps(
	allowedIds: Set<number>,
	decision: ConsolidationDecision,
): {
	validUpdates: Array<{ keepId: number; content: string }>;
	deleteIds: number[];
} {
	const rawDeleteIds = Array.isArray(decision.deleteIds)
		? decision.deleteIds
		: [];
	const toDelete = new Set<number>(
		rawDeleteIds.filter(
			(id): id is number => typeof id === "number" && allowedIds.has(id),
		),
	);
	const validUpdates: Array<{ keepId: number; content: string }> = [];

	const rawUpdates = Array.isArray(decision.updates) ? decision.updates : [];
	for (const u of rawUpdates) {
		if (!u || typeof u !== "object") continue;
		const content = u.content?.trim();
		if (typeof u.keepId !== "number" || !allowedIds.has(u.keepId) || !content) {
			continue;
		}
		validUpdates.push({ keepId: u.keepId, content });
		collectMergeIds(u.mergeIds, allowedIds, u.keepId, toDelete);
	}

	for (const u of validUpdates) toDelete.delete(u.keepId);
	return { validUpdates, deleteIds: [...toDelete] };
}

async function applyClusterDecision(
	chatId: string,
	cluster: MemoryItem[],
	decision: ConsolidationDecision,
): Promise<{ updated: number; deleted: number }> {
	const allowedIds = new Set(cluster.map((m) => m.id));
	const { validUpdates, deleteIds } = collectAllowedDecisionOps(
		allowedIds,
		decision,
	);

	let updated = 0;
	if (validUpdates.length > 0) {
		const embeddings = await generateEmbeddingsBatch(
			validUpdates.map((u) => u.content),
		);
		for (let i = 0; i < validUpdates.length; i++) {
			const u = validUpdates[i];
			const rawEmb = embeddings[i];
			if (!u || !rawEmb || rawEmb.length === 0) continue;
			Repository.updateMemory(u.keepId, {
				content: u.content,
				embedding: normalizeVector(rawEmb),
				embeddingModel: CONFIG.OPENAI_EMBEDDING_MODEL,
			});
			updated++;
		}
	}

	const deleted = Repository.deleteMemoriesByIdsForChat(chatId, deleteIds);
	return { updated, deleted };
}

/**
 * Runs clustered consolidation on a chat's memories: finds high-similarity
 * clusters via `sqlite-vec` and asks the LLM to merge contradictions/updates
 * and delete redundant or obsolete facts, strictly constrained to `chatId`.
 */
export async function consolidateMemories(chatId: string): Promise<void> {
	const memories = Repository.getMemories(chatId);
	if (memories.length < 2) {
		Repository.updateChatJobState(chatId, { memories_since_consolidation: 0 });
		return;
	}

	const clusters = buildSimilarityClusters(chatId, memories);
	if (clusters.length === 0) {
		Repository.updateChatJobState(chatId, { memories_since_consolidation: 0 });
		return;
	}

	let totalUpdated = 0;
	let totalDeleted = 0;

	for (const cluster of clusters) {
		const listText = cluster
			.sort((a, b) => a.createdAt - b.createdAt)
			.map(
				(m) =>
					`ID:${m.id} (${new Date(m.createdAt * 1000).toISOString().slice(0, 10)}, ${m.category}): ${m.text}`,
			)
			.join("\n");

		const prompt = `These memories in the same chat are semantically similar (ordered oldest to newest).
- Delete exact duplicates, spam, or superseded facts (put in deleteIds).
- If two or more facts describe the same topic with an update/contradiction, keep the newest ID in updates (with merged concise content) and list the absorbed IDs in mergeIds.
- If all are distinct and useful, return {"deleteIds":[],"updates":[]}.

Memories:
${listText}`;

		try {
			const decision =
				await openAiProvider.generateStructured<ConsolidationDecision>(
					prompt,
					CONSOLIDATION_SCHEMA,
					"Consolidate similar memories by deleting duplicates and merging updates.",
					undefined,
					{ chatId, callType: "memory" },
				);

			if (decision && typeof decision === "object") {
				const { updated, deleted } = await applyClusterDecision(
					chatId,
					cluster,
					decision,
				);
				totalUpdated += updated;
				totalDeleted += deleted;
			}
		} catch (error) {
			logger.error(`[Memory Consolidation] Error for chat ${chatId}:`, error);
		}
	}

	Repository.updateChatJobState(chatId, { memories_since_consolidation: 0 });

	if (totalUpdated > 0 || totalDeleted > 0) {
		logger.info(
			`[Memory Consolidation] Chat ${chatId}: updated ${totalUpdated}, deleted ${totalDeleted} across ${clusters.length} cluster(s).`,
		);
	}
}

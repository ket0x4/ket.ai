import { CONFIG } from "../../config";
import type {
	MemoryCategory,
	MemoryItem,
	MessageRow,
} from "../../db/repository";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { normalizeVector } from "../../utils/vector";
import { jobManager } from "../jobs";
import { openAiProvider } from "../llm/openAiProvider";
import { BACKGROUND_EXTRACTION_INTERVAL } from "./constants";
import { generateEmbeddingsBatch } from "./embedding";
import { processNewMemory } from "./store";

type DurableCategory = "PROFILE" | "DYNAMIC";
type DiffAction = "ADD" | "UPDATE" | "DELETE";

interface RawStateDiffOp {
	action?: string | null;
	target_id?: number | null;
	user_id?: number | null;
	fact?: string | null;
	category?: string | null;
}

const MEMORY_DIFF_OP_SCHEMA = {
	type: "OBJECT",
	properties: {
		action: {
			type: "STRING",
			enum: ["ADD", "UPDATE", "DELETE"],
			description:
				"ADD a genuinely new durable fact, UPDATE an existing memory ID with refined/newer state, or DELETE an existing memory ID that is no longer true.",
		},
		target_id: {
			type: "INTEGER",
			description:
				"Required for UPDATE and DELETE. Must be an exact numeric ID from the Existing Memories list.",
		},
		user_id: {
			type: "INTEGER",
			description:
				"Required for ADD. The exact integer user_id from the [User #<id> | ...] tag of the speaker.",
		},
		fact: {
			type: "STRING",
			description:
				"Required for ADD and UPDATE. Concise, standalone factual statement without the word 'User'.",
		},
		category: {
			type: "STRING",
			enum: ["PROFILE", "DYNAMIC"],
			description:
				"PROFILE for lasting personal facts/preferences; DYNAMIC for medium-term ongoing status or projects.",
		},
	},
	required: ["action"],
};

/**
 * Checks the persistent `chat_job_state` cursor for a chat and schedules
 * background memory extraction via `jobManager` once enough new human messages
 * have arrived (survives restarts and prevents overlapping runs).
 */
export async function checkAndRunBackgroundMemoryExtraction(
	chatIdStr: string,
): Promise<void> {
	const jobState = Repository.getChatJobState(chatIdStr);
	// First time seeing this chat in chat_job_state: anchor cursor to the latest
	// message instead of replaying old pre-existing history.
	if (jobState.updated_at === 0) {
		const latestId = Repository.getLatestMessageRowId(chatIdStr);
		Repository.updateChatJobState(chatIdStr, {
			last_extracted_msg_id: latestId,
		});
		logger.info(
			`[MemoryWorker] Initialized extraction cursor for chat ${chatIdStr} at msg row #${latestId}.`,
		);
		return;
	}

	const pendingCount = Repository.countHumanMessagesAfterId(
		chatIdStr,
		jobState.last_extracted_msg_id,
	);
	if (pendingCount < BACKGROUND_EXTRACTION_INTERVAL) {
		return;
	}

	jobManager.enqueue(`extract:${chatIdStr}`, async () => {
		await runBackgroundMemoryExtraction(chatIdStr);
	});
}

function buildStateDiffPrompt(
	humanMessages: MessageRow[],
	existingMemories: MemoryItem[],
): string {
	const existingBlock =
		existingMemories.length > 0
			? existingMemories
					.map((m) => {
						const userTag = m.userId ? `User #${m.userId}` : "Chat";
						return `[#${m.id} | ${userTag} | ${m.category}]: ${m.text}`;
					})
					.join("\n")
			: "(none)";

	const formattedHistory = humanMessages
		.map((msg) => {
			const handle = msg.username ? ` (@${msg.username})` : "";
			return `[User #${msg.user_id} | ${msg.first_name || "Unnamed"}${handle}]: ${msg.text || "[Media]"}`;
		})
		.join("\n");

	return `You are a memory state-diff gate. Compare the Recent Chat Log against Existing Memories and decide whether any participant's durable state has genuinely changed.

Decision principles:
- Default is NO-OP: if nothing meaningfully changes what we should know about a person weeks from now, return an empty array [].
- Emit ADD only for genuinely new lasting facts (PROFILE) or medium-term ongoing state (DYNAMIC) that are not already covered by Existing Memories and have clear future utility.
- Emit UPDATE (with exact target_id) when new information refines, corrects, or supersedes an existing memory instead of creating a duplicate.
- Emit DELETE (with exact target_id) when an existing memory is explicitly contradicted or no longer true.
- Never store ephemeral/momentary chatter, jokes/sarcasm, or facts that are not directly stated.

Existing Memories:
${existingBlock}

Recent Chat Log:
${formattedHistory}`;
}

const STATE_DIFF_SCHEMA: Record<string, unknown> = {
	type: "ARRAY",
	items: MEMORY_DIFF_OP_SCHEMA,
};

function normalizeDurableCategory(category?: string | null): DurableCategory {
	return category === "DYNAMIC" ? "DYNAMIC" : "PROFILE";
}

function formatSpeakerFact(firstName: string, fact: string): string {
	const trimmed = fact.trim();
	const prefix = `${firstName}:`;
	if (trimmed.toLowerCase().startsWith(prefix.toLowerCase())) {
		return trimmed;
	}
	return `${firstName}: ${trimmed}`;
}

interface ParsedOps {
	adds: Array<{
		userId: number;
		username?: string | null;
		text: string;
		category: DurableCategory;
	}>;
	updates: Array<{
		targetId: number;
		text: string;
		category: DurableCategory;
	}>;
	deleteIds: number[];
}

type ParticipantInfo = { firstName: string; username?: string | null };

function collectParticipants(
	humanMessages: MessageRow[],
): Map<number, ParticipantInfo> {
	const participants = new Map<number, ParticipantInfo>();
	for (const msg of humanMessages) {
		if (msg.user_id > 0) {
			participants.set(msg.user_id, {
				firstName: msg.first_name || "User",
				username: msg.username,
			});
		}
	}
	return participants;
}

function parseUpdateOp(
	item: RawStateDiffOp,
	existingById: Map<number, MemoryItem>,
	participants: Map<number, ParticipantInfo>,
): ParsedOps["updates"][number] | null {
	const fact = item.fact?.trim();
	const target =
		typeof item.target_id === "number"
			? existingById.get(item.target_id)
			: undefined;
	if (!target || !fact) return null;
	if (target.userId && Repository.isUserOptedOut(target.userId)) return null;

	const participant = target.userId
		? participants.get(target.userId)
		: undefined;
	return {
		targetId: target.id,
		text: participant ? formatSpeakerFact(participant.firstName, fact) : fact,
		category: normalizeDurableCategory(item.category ?? target.category),
	};
}

function parseAddOp(
	item: RawStateDiffOp,
	participants: Map<number, ParticipantInfo>,
): ParsedOps["adds"][number] | null {
	const fact = item.fact?.trim();
	const participant =
		typeof item.user_id === "number"
			? participants.get(item.user_id)
			: undefined;
	if (typeof item.user_id !== "number" || !participant || !fact) return null;
	if (Repository.isUserOptedOut(item.user_id)) return null;

	return {
		userId: item.user_id,
		username: participant.username,
		text: formatSpeakerFact(participant.firstName, fact),
		category: normalizeDurableCategory(item.category),
	};
}

function parseDeleteOp(
	item: RawStateDiffOp,
	existingById: Map<number, MemoryItem>,
): number | null {
	return typeof item.target_id === "number" && existingById.has(item.target_id)
		? item.target_id
		: null;
}

function routeSingleStateDiffOp(
	item: unknown,
	existingById: Map<number, MemoryItem>,
	participants: Map<number, ParticipantInfo>,
	adds: ParsedOps["adds"],
	updates: ParsedOps["updates"],
	deleteSet: Set<number>,
): void {
	if (!item || typeof item !== "object") return;
	const op = item as RawStateDiffOp;
	const action = op.action as DiffAction | undefined;
	if (action === "DELETE") {
		const id = parseDeleteOp(op, existingById);
		if (id !== null) deleteSet.add(id);
	} else if (action === "UPDATE") {
		const parsed = parseUpdateOp(op, existingById, participants);
		if (parsed) updates.push(parsed);
	} else if (action === "ADD") {
		const parsed = parseAddOp(op, participants);
		if (parsed) adds.push(parsed);
	}
}

function parseStateDiffOps(
	rawOps: unknown[],
	humanMessages: MessageRow[],
	existingMemories: MemoryItem[],
): ParsedOps {
	const participants = collectParticipants(humanMessages);
	const existingById = new Map<number, MemoryItem>(
		existingMemories.map((m) => [m.id, m]),
	);

	const adds: ParsedOps["adds"] = [];
	const updates: ParsedOps["updates"] = [];
	const deleteSet = new Set<number>();

	for (const item of rawOps) {
		routeSingleStateDiffOp(
			item,
			existingById,
			participants,
			adds,
			updates,
			deleteSet,
		);
	}

	for (const u of updates) deleteSet.delete(u.targetId);
	return { adds, updates, deleteIds: [...deleteSet] };
}

async function applyStateDiffOps(
	chatIdStr: string,
	rawOps: unknown[],
	humanMessages: MessageRow[],
	existingMemories: MemoryItem[],
): Promise<{ added: number; updated: number; deleted: number }> {
	if (!Array.isArray(rawOps) || rawOps.length === 0) {
		return { added: 0, updated: 0, deleted: 0 };
	}

	const { adds, updates, deleteIds } = parseStateDiffOps(
		rawOps,
		humanMessages,
		existingMemories,
	);

	const textsToEmbed = [
		...updates.map((u) => u.text),
		...adds.map((a) => a.text),
	];
	const embeddings =
		textsToEmbed.length > 0 ? await generateEmbeddingsBatch(textsToEmbed) : [];

	let updated = 0;
	for (let i = 0; i < updates.length; i++) {
		const op = updates[i];
		const rawEmb = embeddings[i];
		if (!op || !rawEmb || rawEmb.length === 0) continue;
		Repository.updateMemory(op.targetId, {
			content: op.text,
			category: op.category as MemoryCategory,
			embedding: normalizeVector(rawEmb),
			embeddingModel: CONFIG.OPENAI_EMBEDDING_MODEL,
		});
		updated++;
	}

	let added = 0;
	const addOffset = updates.length;
	for (let i = 0; i < adds.length; i++) {
		const op = adds[i];
		if (!op) continue;
		const res = await processNewMemory(chatIdStr, op.text, {
			userId: op.userId,
			username: op.username,
			category: op.category,
			ttlDays: null,
			embedding: embeddings[addOffset + i],
		});
		if (res.status === "saved") added++;
	}

	const deleted = Repository.deleteMemoriesByIdsForChat(chatIdStr, deleteIds);
	return { added, updated, deleted };
}

/**
 * Analyzes new human messages since `last_extracted_msg_id` using a Mem0-style
 * state-diff gate against each participant's existing memories, then advances
 * the persistent cursor.
 */
async function runBackgroundMemoryExtraction(chatIdStr: string): Promise<void> {
	const jobState = Repository.getChatJobState(chatIdStr);
	const humanMessages = Repository.getHumanMessagesAfterId(
		chatIdStr,
		jobState.last_extracted_msg_id,
		40,
	);
	if (humanMessages.length < 3) return;

	const maxRowId = humanMessages[humanMessages.length - 1]?.id ?? 0;
	const participantIds = [
		...new Set(humanMessages.map((m) => m.user_id).filter((id) => id > 0)),
	];
	const existingMemories = Repository.getExistingMemoriesForParticipants(
		chatIdStr,
		participantIds,
		40,
	);

	const prompt = buildStateDiffPrompt(humanMessages, existingMemories);
	logger.info(
		`[MemoryWorker] Running state-diff memory gate for chat ${chatIdStr} (${humanMessages.length} new msgs, ${existingMemories.length} existing memories)...`,
	);

	try {
		const diffOps = await openAiProvider.generateStructured<unknown[]>(
			prompt,
			STATE_DIFF_SCHEMA,
			"Evaluate whether recent chat messages change participants' durable memory state. Return ADD/UPDATE/DELETE operations, or an empty list for NO-OP.",
			undefined,
			{ chatId: chatIdStr, callType: "memory" },
		);

		const { added, updated, deleted } = await applyStateDiffOps(
			chatIdStr,
			diffOps,
			humanMessages,
			existingMemories,
		);

		if (maxRowId > jobState.last_extracted_msg_id) {
			Repository.updateChatJobState(chatIdStr, {
				last_extracted_msg_id: maxRowId,
			});
		}

		if (added > 0 || updated > 0 || deleted > 0) {
			logger.info(
				`[MemoryWorker] State-diff for chat ${chatIdStr}: added=${added}, updated=${updated}, deleted=${deleted}.`,
			);
		} else {
			logger.info(
				`[MemoryWorker] State-diff for chat ${chatIdStr}: NO-OP (0 durable changes).`,
			);
		}
	} catch (error) {
		logger.error(
			`[MemoryWorker] Failed state-diff extraction for chat ${chatIdStr}:`,
			error,
		);
	}
}

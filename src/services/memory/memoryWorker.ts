import type { MemoryCategory, MessageRow } from "../../db/repository";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
import { jobManager } from "../jobs";
import { openAiProvider } from "../llm/openAiProvider";
import {
	BACKGROUND_EXTRACTION_INTERVAL,
	TEMPORARY_MEMORY_TTL_DAYS,
} from "./constants";
import { generateEmbeddingsBatch } from "./embedding";
import { processNewMemory } from "./store";

const MEMORY_UPDATE_ITEM_SCHEMA = {
	type: "OBJECT",
	properties: {
		user_id: {
			type: "INTEGER",
			description:
				"The exact integer user_id from the [User #<id> | ...] tag of the speaker.",
		},
		fact: {
			type: "STRING",
			description:
				"The factual detail stated by the user. Do not use the word 'User'.",
		},
		category: {
			type: "STRING",
			description:
				"Category of fact: 'PROFILE' for permanent facts, 'DYNAMIC' for medium-term status, 'TEMPORARY' for short-lived events.",
		},
		ttl_days: {
			type: "INTEGER",
			description:
				"Days after which temporary memory expires. Leave null or 0 for permanent facts.",
		},
	},
	required: ["user_id", "fact"],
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

function buildExtractionPrompt(humanMessages: MessageRow[]): string {
	const formattedHistory = humanMessages
		.map((msg) => {
			const handle = msg.username ? ` (@${msg.username})` : "";
			return `[User #${msg.user_id} | ${msg.first_name || "Unnamed"}${handle}]: ${msg.text || "[Media]"}`;
		})
		.join("\n");

	return `Extract stated personal facts, preferences, locations, plans, life updates, purchases, or events from the chat log below (including [Ses Kaydı] and [Image] entries).
Do NOT invent facts or save jokes/sarcasm. Link each fact to the speaker's exact integer user_id.

Chat Log:
${formattedHistory}`;
}

function getExtractionSchema(): Record<string, unknown> {
	return {
		type: "ARRAY",
		items: MEMORY_UPDATE_ITEM_SCHEMA,
	};
}

function resolveTtl(category: string, ttlDays?: number): number | null {
	if (typeof ttlDays === "number" && ttlDays > 0) return ttlDays;
	return category === "TEMPORARY" ? TEMPORARY_MEMORY_TTL_DAYS : null;
}

interface ValidExtractedMemory {
	userId: number;
	username?: string | null;
	text: string;
	category: MemoryCategory;
	ttlDays: number | null;
}

function collectValidExtractedMemories(
	extractedList: unknown[],
	humanMessages: MessageRow[],
): ValidExtractedMemory[] {
	const participants = new Map<
		number,
		{ firstName: string; username?: string | null }
	>();
	for (const msg of humanMessages) {
		if (msg.user_id > 0) {
			participants.set(msg.user_id, {
				firstName: msg.first_name || "User",
				username: msg.username,
			});
		}
	}

	const validEntries: ValidExtractedMemory[] = [];
	for (const item of extractedList as Array<{
		user_id?: number;
		fact?: string;
		category?: string;
		ttl_days?: number;
	}>) {
		const userId = item.user_id;
		const fact = item.fact?.trim();
		const participant =
			typeof userId === "number" ? participants.get(userId) : undefined;
		if (typeof userId !== "number" || !participant || !fact) continue;
		if (Repository.isUserOptedOut(userId)) continue;

		const category: MemoryCategory =
			(item.category as MemoryCategory) || "PROFILE";
		validEntries.push({
			userId,
			username: participant.username,
			text: `${participant.firstName}: ${fact}`,
			category,
			ttlDays: resolveTtl(category, item.ttl_days),
		});
	}
	return validEntries;
}

async function saveExtractedMemories(
	chatIdStr: string,
	extractedList: unknown[],
	humanMessages: MessageRow[],
): Promise<number> {
	if (!Array.isArray(extractedList) || extractedList.length === 0) return 0;

	const validEntries = collectValidExtractedMemories(
		extractedList,
		humanMessages,
	);
	if (validEntries.length === 0) return 0;

	const embeddings = await generateEmbeddingsBatch(
		validEntries.map((entry) => entry.text),
	);

	let savedCount = 0;
	for (let i = 0; i < validEntries.length; i++) {
		const entry = validEntries[i];
		if (!entry) continue;
		const res = await processNewMemory(chatIdStr, entry.text, {
			userId: entry.userId,
			username: entry.username,
			category: entry.category,
			ttlDays: entry.ttlDays,
			embedding: embeddings[i],
		});
		if (res.status === "saved") savedCount++;
	}
	return savedCount;
}

/**
 * Analyzes new human messages since `last_extracted_msg_id` to extract user
 * facts, then advances the persistent cursor.
 */
async function runBackgroundMemoryExtraction(chatIdStr: string): Promise<void> {
	const jobState = Repository.getChatJobState(chatIdStr);
	const humanMessages = Repository.getHumanMessagesAfterId(
		chatIdStr,
		jobState.last_extracted_msg_id,
		30,
	);
	if (humanMessages.length < 3) return;

	const maxRowId = humanMessages[humanMessages.length - 1]?.id ?? 0;
	const prompt = buildExtractionPrompt(humanMessages);
	logger.info(
		`[MemoryWorker] Running background memory extraction for chat ${chatIdStr} (${humanMessages.length} new msgs)...`,
	);

	try {
		const extractedList = await openAiProvider.generateStructured<unknown[]>(
			prompt,
			getExtractionSchema(),
			"Extract factual user details from chat logs as JSON.",
			undefined,
			{ chatId: chatIdStr, callType: "memory" },
		);

		const savedCount = await saveExtractedMemories(
			chatIdStr,
			extractedList,
			humanMessages,
		);

		if (maxRowId > jobState.last_extracted_msg_id) {
			Repository.updateChatJobState(chatIdStr, {
				last_extracted_msg_id: maxRowId,
			});
		}

		if (savedCount > 0) {
			logger.info(
				`[MemoryWorker] Background extraction saved ${savedCount} memories for chat ${chatIdStr}.`,
			);
		}
	} catch (error) {
		logger.error(
			`[MemoryWorker] Failed background extraction for chat ${chatIdStr}:`,
			error,
		);
	}
}

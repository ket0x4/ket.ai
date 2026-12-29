import type { MemoryCategory } from "../../db/repository";
import { TEMPORARY_MEMORY_TTL_DAYS } from "../../services/memory/constants";
import { processNewMemory } from "../../services/memory/store";
import logger from "../../utils/logger";
import type { AgentTool, ToolExecutionContext } from "../types";

const log = logger.child("SaveMemoryTool");

interface SaveMemoryArgs {
	fact: string;
	category?: MemoryCategory;
	ttl_days?: number;
}

interface SaveMemoryResult {
	success: boolean;
	status: string;
	message: string;
}

export const saveMemoryTool: AgentTool<SaveMemoryArgs, SaveMemoryResult> = {
	name: "save_memory",
	description:
		"Save a concise fact to long-term memory when the user asks you to remember something.",
	mutatesState: true,
	parameters: {
		type: "OBJECT",
		properties: {
			fact: {
				type: "STRING",
				description: "Concise factual statement to remember.",
			},
			category: {
				type: "STRING",
				enum: ["PROFILE", "DYNAMIC", "TEMPORARY"],
				description:
					"PROFILE (permanent), DYNAMIC (medium-term), or TEMPORARY (short-lived).",
			},
			ttl_days: {
				type: "INTEGER",
				description: "Optional expiry in days for TEMPORARY facts.",
			},
		},
		required: ["fact"],
	},
	execute: async (args: SaveMemoryArgs, context?: ToolExecutionContext) => {
		const chatId = context?.chatId;
		if (!chatId) {
			return {
				success: false,
				status: "error",
				message: "Chat context is missing.",
			};
		}

		const fact = args.fact?.trim();
		if (!fact) {
			return {
				success: false,
				status: "invalid",
				message: "Fact cannot be empty.",
			};
		}

		const speakerPrefix = context?.userName?.trim();
		const formatted =
			speakerPrefix && !fact.includes(":") ? `${speakerPrefix}: ${fact}` : fact;

		const category: MemoryCategory = args.category || "PROFILE";
		const ttlDays =
			typeof args.ttl_days === "number" && args.ttl_days > 0
				? args.ttl_days
				: category === "TEMPORARY"
					? TEMPORARY_MEMORY_TTL_DAYS
					: null;

		const res = await processNewMemory(chatId, formatted, {
			userId: context?.userId ?? null,
			category,
			ttlDays,
		});

		if (res.status === "saved") {
			log.info(
				`Saved memory #${res.memoryId} in chat ${chatId} (${category}): "${formatted}"`,
			);
			return {
				success: true,
				status: "saved",
				message: `Saved memory: "${formatted}"`,
			};
		}
		if (res.status === "duplicate") {
			log.debug(`Skipped duplicate memory in chat ${chatId}: "${formatted}"`);
			return {
				success: true,
				status: "duplicate",
				message: "That fact is already in memory.",
			};
		}
		log.warn(
			`Failed to save memory in chat ${chatId} (${res.status}): ${res.reason || "unknown"}`,
		);
		return {
			success: false,
			status: res.status,
			message: res.reason || "Could not save memory.",
		};
	},
};

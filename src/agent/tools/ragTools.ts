import {
	type MemoryCategory,
	type MessageRow,
	Repository,
} from "../../db/repository";
import { searchMemoriesAgentic } from "../../services/memory/retrieval";
import logger from "../../utils/logger";
import type { AgentTool, ToolExecutionContext } from "../types";

const log = logger.child("AgenticRAG");

function formatTimestampShort(unixSec: number): string {
	return new Date(unixSec * 1000).toISOString().slice(0, 16).replace("T", " ");
}

function formatMessageEntry(msg: MessageRow): {
	time: string;
	speaker: string;
	text: string;
} {
	const speaker = msg.is_bot_reply
		? "ket.ai"
		: `${msg.first_name || "Unnamed"}${msg.username ? ` (@${msg.username})` : ""}`;
	return {
		time: formatTimestampShort(msg.sent_at),
		speaker,
		text: (msg.text || "[Media]").slice(0, 320),
	};
}

function resolvePersonUserId(
	chatId: string,
	person?: string,
): { userId?: number; displayName?: string; error?: string } {
	const raw = person?.trim();
	if (!raw) return {};

	const match = Repository.findChatParticipant(chatId, raw);
	if (match) {
		const handle = match.username ? ` (@${match.username})` : "";
		return {
			userId: match.user_id,
			displayName: `${match.first_name || "Unnamed"}${handle}`,
		};
	}

	return {
		error: `Could not find a participant matching '${raw}' in this chat.`,
	};
}

// --- Tool 1: search_memory --------------------------------------------------

interface SearchMemoryArgs {
	query: string;
	person?: string;
	category?: MemoryCategory;
	limit?: number;
}

function resolveSearchContext(
	context: ToolExecutionContext | undefined,
	rawQuery: string | undefined,
	person: string | undefined,
	require: "query" | "queryOrPerson",
):
	| {
			ok: true;
			chatId: string;
			query: string;
			userId?: number;
			displayName?: string;
	  }
	| { ok: false; error: string } {
	const chatId = context?.chatId;
	if (!chatId) return { ok: false, error: "Chat context is missing." };

	const query = (rawQuery || "").trim();
	if (require === "query" && !query) {
		return { ok: false, error: "Query cannot be empty." };
	}

	const resolved = resolvePersonUserId(chatId, person);
	if (resolved.error) return { ok: false, error: resolved.error };

	if (require === "queryOrPerson" && !query && !resolved.userId) {
		return {
			ok: false,
			error: "Provide at least a 'query' or a 'person' to search history.",
		};
	}

	return {
		ok: true,
		chatId,
		query,
		userId: resolved.userId,
		displayName: resolved.displayName,
	};
}

export const searchMemoryTool: AgentTool<SearchMemoryArgs, unknown> = {
	name: "search_memory",
	description:
		"Actively search long-term memories (facts, preferences, projects, relationships) for this chat or a specific person using hybrid semantic + keyword search.",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			query: {
				type: "STRING",
				description: "Topic, keyword, or question to search in memory.",
			},
			person: {
				type: "STRING",
				description:
					"Optional person filter (first name, @username, or user_id).",
			},
			category: {
				type: "STRING",
				enum: ["PROFILE", "DYNAMIC", "TEMPORARY"],
				description: "Optional memory category filter.",
			},
			limit: {
				type: "INTEGER",
				description: "Max memories to return (1-15, default 8).",
			},
		},
		required: ["query"],
	},
	execute: async (args, context?: ToolExecutionContext) => {
		const ctx = resolveSearchContext(context, args.query, args.person, "query");
		if (!ctx.ok) return { success: false, error: ctx.error };
		const { chatId, query } = ctx;
		const resolved = { userId: ctx.userId, displayName: ctx.displayName };

		const hits = await searchMemoriesAgentic(chatId, query, {
			filterUserId: resolved.userId,
			filterCategory: args.category,
			topK: args.limit ?? 8,
		});

		log.info(
			`search_memory chat=${chatId} query="${query}"${resolved.userId ? ` user=${resolved.userId}` : ""} hits=${hits.length}`,
		);

		return {
			success: true,
			query,
			...(resolved.displayName && { person: resolved.displayName }),
			count: hits.length,
			memories: hits.map((h) => ({
				id: h.id,
				category: h.category,
				date: new Date(h.createdAt * 1000).toISOString().slice(0, 10),
				fact: h.text,
			})),
		};
	},
};

// --- Tool 2: get_person_profile ---------------------------------------------

interface GetPersonProfileArgs {
	person: string;
}

export const getPersonProfileTool: AgentTool<GetPersonProfileArgs, unknown> = {
	name: "get_person_profile",
	description:
		"Get a full profile of a person in this chat: all stored PROFILE/DYNAMIC memories about them plus their most recent messages in this chat.",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			person: {
				type: "STRING",
				description: "Person's first name, @username, or numeric user_id.",
			},
		},
		required: ["person"],
	},
	execute: async (args, context?: ToolExecutionContext) => {
		const chatId = context?.chatId;
		if (!chatId) return { success: false, error: "Chat context is missing." };

		const resolved = resolvePersonUserId(chatId, args.person);
		if (resolved.error || !resolved.userId) {
			return {
				success: false,
				error: resolved.error || "Could not identify person.",
			};
		}

		const memories = Repository.getPersonMemoriesForChat(
			chatId,
			resolved.userId,
			25,
		);
		if (memories.length > 0) {
			Repository.recordMemoryAccess(memories.map((m) => m.id));
		}

		const recentMsgs = Repository.getRecentMessagesByUser(
			chatId,
			resolved.userId,
			{ limit: 5 },
		);

		log.info(
			`get_person_profile chat=${chatId} user=${resolved.userId} memories=${memories.length} recentMsgs=${recentMsgs.length}`,
		);

		return {
			success: true,
			person: {
				user_id: resolved.userId,
				name: resolved.displayName,
			},
			memories: memories.map((m) => ({
				category: m.category,
				date: new Date(m.createdAt * 1000).toISOString().slice(0, 10),
				fact: m.text,
			})),
			recent_messages: recentMsgs.map(formatMessageEntry),
		};
	},
};

// --- Tool 3: search_chat_history --------------------------------------------

interface SearchChatHistoryArgs {
	query?: string;
	person?: string;
	days?: number;
	limit?: number;
}

export const searchChatHistoryTool: AgentTool<SearchChatHistoryArgs, unknown> =
	{
		name: "search_chat_history",
		description:
			"Search the last 7 days of messages in this chat by keywords and/or speaker to recall recent discussions, links, or decisions.",
		mutatesState: false,
		parameters: {
			type: "OBJECT",
			properties: {
				query: {
					type: "STRING",
					description:
						"Optional keywords or topic to search in recent messages.",
				},
				person: {
					type: "STRING",
					description:
						"Optional speaker filter (first name, @username, or user_id).",
				},
				days: {
					type: "INTEGER",
					description: "How many days back to search (1-7, default 7).",
				},
				limit: {
					type: "INTEGER",
					description: "Max messages to return (1-20, default 10).",
				},
			},
		},
		execute: async (args, context?: ToolExecutionContext) => {
			const ctx = resolveSearchContext(
				context,
				args.query,
				args.person,
				"queryOrPerson",
			);
			if (!ctx.ok) return { success: false, error: ctx.error };
			const { chatId, query } = ctx;
			const resolved = { userId: ctx.userId };

			const days =
				typeof args.days === "number" && Number.isFinite(args.days)
					? Math.min(7, Math.max(1, Math.floor(args.days)))
					: 7;
			const limit =
				typeof args.limit === "number" && Number.isFinite(args.limit)
					? Math.min(20, Math.max(1, Math.floor(args.limit)))
					: 10;
			const sinceUnix = Math.floor(Date.now() / 1000) - days * 86_400;

			const rows = query
				? Repository.searchMessagesFTS(chatId, query, {
						userId: resolved.userId,
						sinceUnix,
						limit,
					})
				: resolved.userId
					? Repository.getRecentMessagesByUser(chatId, resolved.userId, {
							sinceUnix,
							limit,
						})
					: [];

			log.info(
				`search_chat_history chat=${chatId} query="${query}"${resolved.userId ? ` user=${resolved.userId}` : ""} days=${days} hits=${rows.length}`,
			);

			return {
				success: true,
				count: rows.length,
				messages: rows.map(formatMessageEntry),
			};
		},
	};

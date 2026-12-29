import fs from "node:fs";
import type { AuthContext } from "../../../web/src/types";
import {
	type BotSettingsUpdate,
	CONFIG,
	getBotSettingsSnapshot,
	updateBotSettings,
} from "../../config/index";
import { db } from "../../db/index";
import { Repository } from "../../db/repository";
import { logModelRoutingSummary } from "../../services/llm/modelRouter";
import { formatChatTitle } from "../../utils/chatTitle";
import logger from "../../utils/logger";
import { errorResponse, jsonResponse } from "../http";

function buildCategoryStats(
	catRows: { category: string; count: number }[],
): Record<string, number> {
	const categoryStats: Record<string, number> = {
		PROFILE: 0,
		DYNAMIC: 0,
		TEMPORARY: 0,
	};
	for (const r of catRows) {
		const k = r.category || "PROFILE";
		categoryStats[k] = (categoryStats[k] || 0) + r.count;
	}
	return categoryStats;
}

function formatTopChats(
	chats: Array<{
		chat_id: string;
		title: string | null;
		is_allowed: number;
		message_count: number;
	}>,
) {
	return chats.map((c) => ({
		...c,
		title: formatChatTitle(c.chat_id, c.title),
	}));
}

function getOwnerStats(): Response {
	const chatsRow = db.prepare("SELECT COUNT(*) as count FROM chats").get() as {
		count: number;
	};
	const allowedRow = db
		.prepare("SELECT COUNT(*) as count FROM chats WHERE is_allowed = 1")
		.get() as { count: number };
	const messagesRow = db
		.prepare("SELECT COUNT(*) as count FROM messages")
		.get() as { count: number };
	const memoriesRow = db
		.prepare("SELECT COUNT(*) as count FROM memories")
		.get() as { count: number };

	const catRows = db
		.prepare(
			"SELECT category, COUNT(*) as count FROM memories GROUP BY category",
		)
		.all() as { category: string; count: number }[];
	const categoryStats = buildCategoryStats(catRows);

	let dbSizeBytes = 0;
	try {
		if (fs.existsSync(CONFIG.DB_PATH)) {
			dbSizeBytes = fs.statSync(CONFIG.DB_PATH).size;
		}
	} catch {}

	const rawTopChats = db
		.prepare(`
			SELECT c.chat_id, c.title, c.is_allowed, COUNT(m.id) as message_count
			FROM chats c
			LEFT JOIN messages m ON c.chat_id = m.chat_id
			GROUP BY c.chat_id
			ORDER BY message_count DESC LIMIT 3
		`)
		.all() as Array<{
		chat_id: string;
		title: string | null;
		is_allowed: number;
		message_count: number;
	}>;
	const topChats = formatTopChats(rawTopChats);

	const memUsage = process.memoryUsage();
	const since24h = Math.floor(Date.now() / 1000) - 86_400;
	const tokenUsage = Repository.getTokenUsageSummary();
	const tokenUsage24h = Repository.getTokenUsageSummary({
		sinceUnix: since24h,
	});

	return jsonResponse({
		role: "owner",
		totalChats: chatsRow?.count || 0,
		allowedChats: allowedRow?.count || 0,
		totalMessages: messagesRow?.count || 0,
		totalMemories: memoriesRow?.count || 0,
		categoryStats,
		dbSizeBytes,
		topChats,
		uptimeSeconds: Math.floor(process.uptime()),
		memoryUsageMb: Math.round((memUsage.heapUsed / 1024 / 1024) * 100) / 100,
		model: CONFIG.OPENAI_MODEL,
		tokenUsage,
		tokenUsage24h,
	});
}

function getAdminStats(adminChatIds: string[]): Response {
	if (adminChatIds.length === 0) {
		return jsonResponse({
			role: "admin",
			managedGroupsCount: 0,
			totalMessages: 0,
			totalMemories: 0,
			categoryStats: { PROFILE: 0, DYNAMIC: 0, TEMPORARY: 0 },
			topChats: [],
		});
	}

	const chatPlaceholders = adminChatIds.map(() => "?").join(",");
	const messagesRow = db
		.prepare(
			`SELECT COUNT(*) as count FROM messages WHERE chat_id IN (${chatPlaceholders})`,
		)
		.get(...adminChatIds) as { count: number };
	const memoriesRow = db
		.prepare(
			`SELECT COUNT(*) as count FROM memories WHERE chat_id IN (${chatPlaceholders})`,
		)
		.get(...adminChatIds) as { count: number };

	const catRows = db
		.prepare(
			`SELECT category, COUNT(*) as count FROM memories WHERE chat_id IN (${chatPlaceholders}) GROUP BY category`,
		)
		.all(...adminChatIds) as { category: string; count: number }[];
	const categoryStats = buildCategoryStats(catRows);

	const rawTopChats = db
		.prepare(`
			SELECT c.chat_id, c.title, c.is_allowed, COUNT(m.id) as message_count
			FROM chats c
			LEFT JOIN messages m ON c.chat_id = m.chat_id
			WHERE c.chat_id IN (${chatPlaceholders})
			GROUP BY c.chat_id
			ORDER BY message_count DESC LIMIT 3
		`)
		.all(...adminChatIds) as Array<{
		chat_id: string;
		title: string | null;
		is_allowed: number;
		message_count: number;
	}>;
	const topChats = formatTopChats(rawTopChats);

	const since24h = Math.floor(Date.now() / 1000) - 86_400;
	const tokenUsage = Repository.getTokenUsageSummary({
		chatIds: adminChatIds,
	});
	const tokenUsage24h = Repository.getTokenUsageSummary({
		chatIds: adminChatIds,
		sinceUnix: since24h,
	});

	return jsonResponse({
		role: "admin",
		managedGroupsCount: adminChatIds.length,
		totalMessages: messagesRow?.count || 0,
		totalMemories: memoriesRow?.count || 0,
		categoryStats,
		topChats,
		tokenUsage,
		tokenUsage24h,
	});
}

export function handleStats(auth: AuthContext): Response {
	try {
		if (auth.role === "owner") {
			return getOwnerStats();
		}
		if (auth.role === "admin") {
			return getAdminStats(auth.adminChatIds);
		}
		if (auth.user) {
			const userStats = Repository.getUserStats(auth.user.id);
			return jsonResponse({
				role: "user",
				totalMessages: userStats.totalMessages,
				totalMemories: userStats.totalMemories,
				totalGroups: userStats.totalGroups,
			});
		}
		return errorResponse("User context missing", 400);
	} catch (e) {
		logger.error("[Server] Error fetching stats:", e);
		return errorResponse("Failed to fetch stats", 500);
	}
}

export async function handleSettings(
	req: Request,
	auth: AuthContext,
): Promise<Response> {
	if (!auth.isOwner) {
		return errorResponse(
			"Forbidden: Only bot owner can view or edit global settings",
			403,
		);
	}

	if (req.method === "GET") {
		return jsonResponse(getBotSettingsSnapshot());
	}

	if (req.method === "PATCH") {
		try {
			const body = (await req.json()) as BotSettingsUpdate;
			const errors = updateBotSettings(body);
			if (errors.length > 0) {
				logger.warn(
					`[API] Rejected settings update from owner (${auth.user?.id ?? "unknown"}): ${errors.join("; ")}`,
				);
				return errorResponse(`Invalid settings: ${errors.join("; ")}`, 400);
			}
			const updatedKeys = Object.keys(body).filter(
				(k) => (body as Record<string, unknown>)[k] !== undefined,
			);
			logger.info(
				`[API] Settings updated by owner (${auth.user?.id ?? "unknown"}): [${updatedKeys.join(", ")}]`,
			);
			if (
				updatedKeys.some(
					(k) =>
						k === "openai_model" ||
						k === "openai_fast_model" ||
						k === "openai_vision_model",
				)
			) {
				logModelRoutingSummary();
			}
			return jsonResponse({
				success: true,
				message: "Settings updated successfully",
				settings: getBotSettingsSnapshot(),
			});
		} catch (e) {
			logger.error("[Server] Error updating settings:", e);
			return errorResponse("Failed to update settings", 500);
		}
	}
	return errorResponse("Method not allowed", 405);
}

import type { AuthContext } from "../../../../web/src/types";
import { db } from "../../../db/index";
import { Repository } from "../../../db/repository";
import { processNewMemory } from "../../../services/memory";
import {
	cleanupNoisyMemories,
	isMemoryCleanupRunning,
} from "../../../services/memory/cleanup";
import { reindexStaleMemoriesBatch } from "../../../services/memory/reindex";
import logger from "../../../utils/logger";
import { errorResponse, jsonResponse } from "../../http";

async function handleMemoriesPrune(
	req: Request,
	auth: AuthContext,
): Promise<Response> {
	try {
		const body = (await req.json().catch(() => ({}))) as { chatId?: string };

		if (auth.role === "user") {
			return errorResponse(
				"Forbidden: Regular users cannot prune group memories",
				403,
			);
		}
		if (
			auth.role === "admin" &&
			(!body.chatId || !auth.adminChatIds.includes(body.chatId))
		) {
			return errorResponse(
				"Forbidden: You can only prune memories for your managed groups",
				403,
			);
		}

		const changes = Repository.pruneExpiredMemories(body.chatId);
		logger.info(
			`[API] Memories pruned by ${auth.role} (${auth.user?.id ?? "unknown"}): pruned=${changes}${body.chatId ? ` chat=${body.chatId}` : ""}.`,
		);
		return jsonResponse({ success: true, prunedCount: changes });
	} catch (e) {
		logger.error("[Server] Error pruning expired memories:", e);
		return errorResponse("Failed to prune memories", 500);
	}
}

function handleMemoriesExport(auth: AuthContext): Response {
	if (auth.role === "user") {
		return errorResponse(
			"Forbidden: Export is restricted to group admins and bot owner",
			403,
		);
	}
	try {
		let query =
			"SELECT chat_id, content AS memory_text, created_at, updated_at, user_id, category, expires_at FROM memories";
		const params: string[] = [];
		if (auth.role === "admin") {
			const placeholders = auth.adminChatIds.map(() => "?").join(",") || "''";
			query += ` WHERE chat_id IN (${placeholders})`;
			params.push(...auth.adminChatIds);
		}
		query += " ORDER BY created_at DESC";
		const rows = db.prepare(query).all(...params);
		return jsonResponse({
			exportedAt: new Date().toISOString(),
			total: rows.length,
			memories: rows,
		});
	} catch (e) {
		logger.error("[Server] Error exporting memories:", e);
		return errorResponse("Failed to export memories", 500);
	}
}

async function handleMemoriesImport(
	req: Request,
	auth: AuthContext,
): Promise<Response> {
	if (auth.role === "user" || !auth.user) {
		return errorResponse(
			"Forbidden: Import is restricted to group admins and bot owner",
			403,
		);
	}
	try {
		const body = (await req.json()) as {
			memories: Array<{
				chatId?: string;
				chat_id?: string;
				memoryText?: string;
				memory_text?: string;
				category?: "PROFILE" | "DYNAMIC" | "TEMPORARY";
			}>;
		};

		if (!Array.isArray(body.memories)) {
			return errorResponse("Invalid format: memories array expected");
		}

		let count = 0;
		for (const mem of body.memories) {
			const chatId = mem.chatId || mem.chat_id;
			const text = mem.memoryText || mem.memory_text;
			if (!chatId || !text) continue;
			if (auth.role === "admin" && !auth.adminChatIds.includes(chatId)) {
				continue;
			}
			await processNewMemory(chatId, text, {
				category: mem.category || "PROFILE",
				userId: auth.user.id,
			});
			count++;
		}

		logger.info(
			`[API] Memories imported by ${auth.role} (${auth.user.id}): imported=${count}/${body.memories.length}.`,
		);
		return jsonResponse({ success: true, importedCount: count });
	} catch (e) {
		logger.error("[Server] Error importing memories:", e);
		return errorResponse("Failed to import memories", 500);
	}
}

async function handleMemoriesReindex(auth: AuthContext): Promise<Response> {
	if (!auth.isOwner) {
		return errorResponse(
			"Forbidden: Only bot owner can trigger memory reindexing",
			403,
		);
	}
	try {
		const result = await reindexStaleMemoriesBatch();
		logger.info(
			`[API] Memory reindex triggered by owner (${auth.user?.id ?? "unknown"}): reindexed=${result.reindexed}, remaining=${result.remaining}.`,
		);
		return jsonResponse({ success: true, ...result });
	} catch (e) {
		logger.error("[Server] Error reindexing memories:", e);
		return errorResponse("Failed to reindex memories", 500);
	}
}

async function handleMemoriesCleanup(
	req: Request,
	auth: AuthContext,
): Promise<Response> {
	if (!auth.isOwner) {
		return errorResponse(
			"Forbidden: Only bot owner can run AI memory cleanup",
			403,
		);
	}
	if (isMemoryCleanupRunning()) {
		return errorResponse("Memory cleanup is already running", 409);
	}
	try {
		const body = (await req.json().catch(() => ({}))) as { chatId?: string };
		logger.info(
			`[API] AI memory cleanup triggered by owner (${auth.user?.id ?? "unknown"})${body.chatId ? ` for chat ${body.chatId}` : ""}.`,
		);
		const result = await cleanupNoisyMemories(body.chatId);
		return jsonResponse({ success: true, ...result });
	} catch (e) {
		logger.error("[Server] Error cleaning up memories:", e);
		return errorResponse("Failed to clean up memories", 500);
	}
}

export function handleBatchMemoryRoutes(
	pathname: string,
	req: Request,
	auth: AuthContext,
): Promise<Response> | Response | null {
	if (pathname === "/api/memories/prune" && req.method === "POST") {
		return handleMemoriesPrune(req, auth);
	}
	if (pathname === "/api/memories/reindex" && req.method === "POST") {
		return handleMemoriesReindex(auth);
	}
	if (pathname === "/api/memories/cleanup" && req.method === "POST") {
		return handleMemoriesCleanup(req, auth);
	}
	if (pathname === "/api/memories/export" && req.method === "GET") {
		return handleMemoriesExport(auth);
	}
	if (pathname === "/api/memories/import" && req.method === "POST") {
		return handleMemoriesImport(req, auth);
	}
	return null;
}

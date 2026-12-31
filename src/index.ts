import { closeMcpClients, initMcpClients } from "./agent/mcp";
import { db } from "./db/index";
import { Repository } from "./db/repository";
import { startServer, stopServer } from "./server/index";
import { startBot, stopBot } from "./services/bot/index";
import { jobManager } from "./services/jobs";
import { logModelRoutingSummary } from "./services/llm/modelRouter";
import {
	RETRIEVAL_TRACE_TTL_DAYS,
	UNUSED_MEMORY_DECAY_DAYS,
} from "./services/memory/constants";
import { reindexStaleMemoriesBatch } from "./services/memory/reindex";
import logger from "./utils/logger";

const MESSAGE_RETENTION_DAYS = 7;

function registerMaintenanceJobs(): void {
	jobManager.registerMaintenanceTask("prune-expired-memories", () => {
		Repository.pruneExpiredMemories();
	});
	jobManager.registerMaintenanceTask("prune-unused-memories", () => {
		const staleBefore =
			Math.floor(Date.now() / 1000) - UNUSED_MEMORY_DECAY_DAYS * 86400;
		Repository.pruneUnusedMemories(staleBefore);
	});
	jobManager.registerMaintenanceTask("prune-old-messages", () => {
		const cutoff =
			Math.floor(Date.now() / 1000) - MESSAGE_RETENTION_DAYS * 86400;
		const deleted = Repository.pruneAllOldMessages(cutoff);
		if (deleted > 0) {
			logger.info(
				`[Maintenance] Pruned ${deleted} message(s) older than ${MESSAGE_RETENTION_DAYS} days.`,
			);
		}
	});
	jobManager.registerMaintenanceTask("reindex-stale-embeddings", async () => {
		await reindexStaleMemoriesBatch();
	});
	jobManager.registerMaintenanceTask("prune-retrieval-traces", () => {
		const cutoff =
			Math.floor(Date.now() / 1000) - RETRIEVAL_TRACE_TTL_DAYS * 86400;
		Repository.pruneRetrievalTraces(cutoff);
	});
}

async function main() {
	logger.info("[Main] Starting ket.ai...");
	logModelRoutingSummary();
	registerMaintenanceJobs();
	jobManager.startMaintenanceLoop();
	startServer();
	await initMcpClients();
	await startBot();
}

let isShuttingDown = false;

const shutdown = async () => {
	if (isShuttingDown) return;
	isShuttingDown = true;

	logger.info(
		"[Main] Received shutdown signal. Stopping bot, draining background jobs, and closing database...",
	);
	try {
		stopServer();
	} catch (error) {
		logger.error("[Main] Error stopping web server:", error);
	}
	try {
		await stopBot();
		logger.info("[Main] Bot polling stopped.");
	} catch (error) {
		logger.error("[Main] Error stopping bot:", error);
	}
	try {
		await jobManager.shutdown(10_000);
	} catch (error) {
		logger.error("[Main] Error draining background jobs:", error);
	}
	try {
		await closeMcpClients();
	} catch (error) {
		logger.error("[Main] Error closing MCP clients:", error);
	}
	try {
		db.close();
		logger.info("[Main] Database closed successfully. Exiting.");
	} catch (error) {
		logger.error("[Main] Error closing database:", error);
	}
	logger.flushSync();
	process.exit(0);
};

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

main().catch((err) => {
	logger.error("[Main] Fatal error during bot initialization:", err);
	logger.flushSync();
	process.exit(1);
});

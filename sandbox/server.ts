import { handleCancel } from "./handlers/cancel";
import { handleExecute } from "./handlers/execute";
import { PORT } from "./lib/config";
import { executions } from "./lib/execution";

export type { ArtifactType, GeneratedArtifact } from "./lib/types";

console.log(`[Ket Sandbox] Starting code execution daemon on port ${PORT}...`);

const server = Bun.serve({
	port: PORT,
	async fetch(req) {
		const url = new URL(req.url);

		if (req.method === "GET" && url.pathname === "/health") {
			return Response.json({
				status: "ok",
				uptime: process.uptime(),
				runtime: "bun",
				timestamp: new Date().toISOString(),
			});
		}

		if (req.method === "POST" && url.pathname === "/execute") {
			return handleExecute(req);
		}

		if (req.method === "POST" && url.pathname === "/execute/cancel") {
			return handleCancel(req);
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},
});

console.log(`[Ket Sandbox] Daemon listening on http://0.0.0.0:${PORT}`);

let isShuttingDown = false;

const shutdown = (signal: string) => {
	if (isShuttingDown) return;
	isShuttingDown = true;

	let cancelled = 0;
	for (const execution of executions.values()) {
		if (execution.status === "completed" || execution.status === "failed") {
			continue;
		}
		execution.status = "cancelled";
		execution.cancelRequested = true;
		execution.cancel?.();
		cancelled++;
	}

	console.log(
		`[Ket Sandbox] Received ${signal}. Stopping server (cancelled ${cancelled} active execution(s))...`,
	);
	try {
		server.stop();
	} catch (err) {
		console.error("[Ket Sandbox] Error stopping HTTP server:", err);
	}
	process.exit(0);
};

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

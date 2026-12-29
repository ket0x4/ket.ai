import { timingSafeEqual } from "node:crypto";
import { handleCancel } from "./handlers/cancel";
import { handleExecute } from "./handlers/execute";
import { handleKernelReset } from "./handlers/kernel";
import { PORT, SANDBOX_AUTH_TOKEN } from "./lib/config";
import { executions } from "./lib/execution";
import {
	getWarmKernelCount,
	pruneIdleKernels,
	shutdownAllKernels,
} from "./lib/pythonKernel";
import { countActiveSessions, pruneIdleSessions } from "./lib/workspace";

export type { ArtifactType, GeneratedArtifact } from "./lib/types";

function isAuthorized(req: Request): boolean {
	if (!SANDBOX_AUTH_TOKEN) return true;
	const provided = (req.headers.get("x-sandbox-token") || "").trim();
	if (!provided) return false;
	const a = Buffer.from(provided, "utf-8");
	const b = Buffer.from(SANDBOX_AUTH_TOKEN, "utf-8");
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

console.log(
	`[Ket Sandbox] Starting code execution daemon on port ${PORT} (auth=${SANDBOX_AUTH_TOKEN ? "enabled" : "open"})...`,
);

const server = Bun.serve({
	port: PORT,
	async fetch(req) {
		const url = new URL(req.url);

		if (req.method === "GET" && url.pathname === "/health") {
			const memMb =
				Math.round((process.memoryUsage().rss / 1024 / 1024) * 10) / 10;
			return Response.json({
				status: "ok",
				uptime: Math.floor(process.uptime()),
				runtime: "bun",
				activeExecutions: executions.size,
				warmKernels: getWarmKernelCount(),
				sessionsCount: countActiveSessions(),
				memoryMb: memMb,
				timestamp: new Date().toISOString(),
			});
		}

		if (!isAuthorized(req)) {
			return Response.json({ error: "Unauthorized" }, { status: 401 });
		}

		if (req.method === "POST" && url.pathname === "/execute") {
			return handleExecute(req);
		}

		if (req.method === "POST" && url.pathname === "/execute/cancel") {
			return handleCancel(req);
		}

		if (req.method === "POST" && url.pathname === "/kernel/reset") {
			return handleKernelReset(req);
		}

		return Response.json({ error: "Not found" }, { status: 404 });
	},
});

console.log(`[Ket Sandbox] Daemon listening on http://0.0.0.0:${PORT}`);

// Background maintenance: reap idle Python kernels every minute & idle sessions hourly.
const kernelReaper = setInterval(() => {
	pruneIdleKernels();
}, 60_000);
kernelReaper.unref?.();

const sessionReaper = setInterval(() => {
	pruneIdleSessions();
}, 60 * 60 * 1000);
sessionReaper.unref?.();

const bootSessionPrune = setTimeout(() => {
	pruneIdleSessions();
}, 10_000);
bootSessionPrune.unref?.();

let isShuttingDown = false;

const shutdown = (signal: string) => {
	if (isShuttingDown) return;
	isShuttingDown = true;

	clearInterval(kernelReaper);
	clearInterval(sessionReaper);
	clearTimeout(bootSessionPrune);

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
	const killedKernels = shutdownAllKernels();

	console.log(
		`[Ket Sandbox] Received ${signal}. Stopping server (cancelled ${cancelled} execution(s), stopped ${killedKernels} kernel(s))...`,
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

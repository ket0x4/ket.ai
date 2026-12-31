import type { AuthContext } from "../../../../web/src/types";
import { Repository } from "../../../db/repository";
import { checkRerankerHealth } from "../../../services/memory/reranker";
import { inspectMemoryRetrieval } from "../../../services/memory/retrieval";
import { errorResponse, jsonResponse } from "../../http";

interface PlaygroundPayload {
	chatId?: string;
	query?: string;
	topK?: number;
	useReranker?: boolean;
	allowLlmRewrite?: boolean;
	minRerankScore?: number;
}

async function handleGetRetrievalTraces(
	url: URL,
	auth: AuthContext,
): Promise<Response> {
	if (auth.role !== "owner") {
		return errorResponse(
			"Forbidden: Only owner can inspect retrieval traces",
			403,
		);
	}

	const chatId = url.searchParams.get("chat_id")?.trim() || undefined;
	const rawLimit = Number(url.searchParams.get("limit") || "30");
	const limit = Number.isFinite(rawLimit)
		? Math.min(100, Math.max(1, Math.floor(rawLimit)))
		: 30;

	const [traces, reranker] = await Promise.all([
		Promise.resolve(Repository.getRetrievalTraces({ chatId, limit })),
		checkRerankerHealth(),
	]);

	return jsonResponse({ traces, reranker });
}

async function handleRetrievalPlayground(
	req: Request,
	auth: AuthContext,
): Promise<Response> {
	if (auth.role !== "owner") {
		return errorResponse(
			"Forbidden: Only owner can run retrieval playground",
			403,
		);
	}

	let body: PlaygroundPayload | null = null;
	try {
		body = (await req.json()) as PlaygroundPayload;
	} catch {
		return errorResponse("Invalid JSON body", 400);
	}
	const chatId = body?.chatId?.trim();
	const query = body?.query?.trim();
	if (!chatId || !query) {
		return errorResponse("Missing required fields: chatId and query", 400);
	}

	const topK =
		typeof body?.topK === "number" && Number.isFinite(body.topK)
			? Math.min(15, Math.max(1, Math.floor(body.topK)))
			: 5;

	const minRerankScore =
		typeof body?.minRerankScore === "number" &&
		Number.isFinite(body.minRerankScore)
			? Math.min(1, Math.max(0, body.minRerankScore))
			: undefined;

	const inspection = await inspectMemoryRetrieval(chatId, query, {
		topK,
		useReranker: body?.useReranker,
		allowLlmRewrite: body?.allowLlmRewrite,
		minRerankScore,
		skipTrivialFilter: true,
		source: "playground",
		dryRun: true,
		recordTrace: true,
	});

	return jsonResponse(inspection);
}

export function handleRetrievalMemoryRoutes(
	pathname: string,
	req: Request,
	url: URL,
	auth: AuthContext,
): Promise<Response> | null {
	if (pathname === "/api/memories/retrieval/traces" && req.method === "GET") {
		return handleGetRetrievalTraces(url, auth);
	}
	if (
		pathname === "/api/memories/retrieval/playground" &&
		req.method === "POST"
	) {
		return handleRetrievalPlayground(req, auth);
	}
	return null;
}

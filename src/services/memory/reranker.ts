import { CONFIG } from "../../config";
import logger from "../../utils/logger";

export interface RerankResponse {
	scores: number[];
	latencyMs: number;
	model: string;
}

export interface RerankerHealth {
	configured: boolean;
	healthy: boolean;
	url: string;
	model?: string;
	embeddingsEnabled?: boolean;
	error?: string;
}

let lastFailureWarnAt = 0;
const FAILURE_WARN_COOLDOWN_MS = 60_000;

function resolveBaseUrl(): string {
	return (CONFIG.RERANKER_URL || "").trim().replace(/\/+$/, "");
}

function logThrottledWarn(message: string, err?: unknown): void {
	const now = Date.now();
	if (now - lastFailureWarnAt < FAILURE_WARN_COOLDOWN_MS) return;
	lastFailureWarnAt = now;
	logger.warn(message, err ?? "");
}

function buildHeaders(): Record<string, string> {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
	};
	const token = (CONFIG.RERANKER_AUTH_TOKEN || "").trim();
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	return headers;
}

/**
 * Scores candidate memory documents against a query using the self-hosted
 * ONNX reranker sidecar (or any `/rerank`-compatible endpoint).
 * Fails open: returns `null` when unconfigured, timed out, or unreachable so
 * retrieval falls back smoothly to RRF.
 */
export async function rerankDocuments(
	query: string,
	documents: string[],
	options?: { timeoutMs?: number },
): Promise<RerankResponse | null> {
	const baseUrl = resolveBaseUrl();
	if (!baseUrl || !query.trim() || documents.length === 0) {
		return null;
	}

	const timeoutMs = options?.timeoutMs ?? CONFIG.RERANKER_TIMEOUT_MS;
	const started = performance.now();

	try {
		const res = await fetch(`${baseUrl}/rerank`, {
			method: "POST",
			headers: buildHeaders(),
			body: JSON.stringify({ query, documents }),
			signal: AbortSignal.timeout(timeoutMs),
		});

		if (!res.ok) {
			logThrottledWarn(
				`[Reranker] Sidecar returned HTTP ${res.status}; falling back to RRF.`,
			);
			return null;
		}

		const data = (await res.json()) as {
			model?: string;
			results?: Array<{ index: number; relevance_score: number }>;
		};

		if (!Array.isArray(data.results)) {
			logThrottledWarn(
				"[Reranker] Invalid response payload; falling back to RRF.",
			);
			return null;
		}

		const scores = new Array<number>(documents.length).fill(0);
		for (const item of data.results) {
			if (
				typeof item.index === "number" &&
				item.index >= 0 &&
				item.index < documents.length &&
				typeof item.relevance_score === "number"
			) {
				scores[item.index] = item.relevance_score;
			}
		}

		return {
			scores,
			latencyMs: Math.round(performance.now() - started),
			model: data.model || "bge-reranker-v2-m3",
		};
	} catch (err) {
		logThrottledWarn(
			`[Reranker] Request to ${baseUrl}/rerank failed or timed out (${timeoutMs}ms); falling back to RRF.`,
			err,
		);
		return null;
	}
}

export async function checkRerankerHealth(): Promise<RerankerHealth> {
	const baseUrl = resolveBaseUrl();
	if (!baseUrl) {
		return { configured: false, healthy: false, url: "" };
	}

	try {
		const res = await fetch(`${baseUrl}/health`, {
			signal: AbortSignal.timeout(1500),
		});
		if (!res.ok) {
			return {
				configured: true,
				healthy: false,
				url: baseUrl,
				error: `HTTP ${res.status}`,
			};
		}
		const body = (await res.json()) as {
			status?: string;
			reranker_model?: string;
			embeddings_enabled?: boolean;
		};
		return {
			configured: true,
			healthy: body.status === "ok",
			url: baseUrl,
			model: body.reranker_model,
			embeddingsEnabled: Boolean(body.embeddings_enabled),
		};
	} catch (err) {
		return {
			configured: true,
			healthy: false,
			url: baseUrl,
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

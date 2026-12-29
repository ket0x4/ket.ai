import { db } from "../index";

export type TokenCallType =
	| "chat"
	| "agent"
	| "summary"
	| "memory"
	| "structured";

export interface TokenUsageRecord {
	chatId?: string | null;
	userId?: number | null;
	model: string;
	callType: TokenCallType;
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
}

export interface TokenUsageSummary {
	totalCalls: number;
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	cacheHitRate: number;
	byCallType: Record<
		string,
		{
			calls: number;
			promptTokens: number;
			completionTokens: number;
			cachedTokens: number;
		}
	>;
}

function buildSummary(
	rows: Array<{
		call_type: string;
		calls: number;
		prompt_tokens: number;
		completion_tokens: number;
		cached_tokens: number;
	}>,
): TokenUsageSummary {
	let totalCalls = 0;
	let promptTokens = 0;
	let completionTokens = 0;
	let cachedTokens = 0;
	const byCallType: TokenUsageSummary["byCallType"] = {};

	for (const r of rows) {
		const calls = r.calls || 0;
		const p = r.prompt_tokens || 0;
		const c = r.completion_tokens || 0;
		const cached = r.cached_tokens || 0;
		totalCalls += calls;
		promptTokens += p;
		completionTokens += c;
		cachedTokens += cached;
		byCallType[r.call_type] = {
			calls,
			promptTokens: p,
			completionTokens: c,
			cachedTokens: cached,
		};
	}

	const cacheHitRate =
		promptTokens > 0
			? Math.round((cachedTokens / promptTokens) * 1000) / 1000
			: 0;

	return {
		totalCalls,
		promptTokens,
		completionTokens,
		cachedTokens,
		cacheHitRate,
		byCallType,
	};
}

export const tokenUsageMethods = {
	recordTokenUsage(record: TokenUsageRecord): void {
		const now = Math.floor(Date.now() / 1000);
		db.prepare(
			`INSERT INTO token_usage (
				chat_id, user_id, model, call_type,
				prompt_tokens, completion_tokens, cached_tokens, created_at
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).run(
			record.chatId ?? null,
			record.userId ?? null,
			record.model,
			record.callType,
			Math.max(0, Math.floor(record.promptTokens)),
			Math.max(0, Math.floor(record.completionTokens)),
			Math.max(0, Math.floor(record.cachedTokens)),
			now,
		);
	},

	getTokenUsageSummary(options?: {
		chatIds?: string[];
		sinceUnix?: number;
	}): TokenUsageSummary {
		const clauses: string[] = [];
		const params: (string | number)[] = [];

		if (options?.chatIds) {
			if (options.chatIds.length === 0) {
				return buildSummary([]);
			}
			const placeholders = options.chatIds.map(() => "?").join(",");
			clauses.push(`chat_id IN (${placeholders})`);
			params.push(...options.chatIds);
		}

		if (options?.sinceUnix !== undefined) {
			clauses.push("created_at >= ?");
			params.push(options.sinceUnix);
		}

		const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
		const rows = db
			.prepare(
				`SELECT
					call_type,
					COUNT(*) as calls,
					COALESCE(SUM(prompt_tokens), 0) as prompt_tokens,
					COALESCE(SUM(completion_tokens), 0) as completion_tokens,
					COALESCE(SUM(cached_tokens), 0) as cached_tokens
				FROM token_usage
				${where}
				GROUP BY call_type`,
			)
			.all(...params) as Array<{
			call_type: string;
			calls: number;
			prompt_tokens: number;
			completion_tokens: number;
			cached_tokens: number;
		}>;

		return buildSummary(rows);
	},

	getChatTokensUsedSince(chatId: string, sinceUnix: number): number {
		const row = db
			.prepare(
				`SELECT COALESCE(SUM(prompt_tokens + completion_tokens), 0) as total
				 FROM token_usage
				 WHERE chat_id = ? AND created_at >= ?`,
			)
			.get(chatId, sinceUnix) as { total: number } | null;
		return row?.total ?? 0;
	},
};

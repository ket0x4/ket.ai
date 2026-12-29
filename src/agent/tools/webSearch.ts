import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { fenceUntrustedContent } from "../../utils/untrustedContent";
import type { AgentTool, ToolExecutionContext } from "../types";

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_MAX_RESULTS = 5;
const MAX_RESULTS_LIMIT = 10;
const MAX_SNIPPET_CHARS = 280;

const log = logger.child("WebSearchTool");

type SearchCategory = "general" | "news" | "it" | "science";
type TimeRange = "day" | "week" | "month" | "year";

interface WebSearchArgs {
	query: string;
	categories?: SearchCategory;
	time_range?: TimeRange;
	language?: string;
	max_results?: number;
}

interface SearchResultItem {
	title: string;
	url: string;
	snippet: string;
	published_date?: string;
	engine?: string;
}

interface WebSearchResult {
	success: boolean;
	query: string;
	result_count?: number;
	content?: string;
	error?: string;
	system_note?: string;
}

interface RawSearxngResponse {
	answers?: unknown[];
	infoboxes?: Array<{
		infobox?: string;
		content?: string;
		urls?: Array<{ url?: string }>;
	}>;
	results?: Array<{
		title?: string;
		url?: string;
		content?: string;
		publishedDate?: string | null;
		engine?: string;
	}>;
}

function cleanSnippet(raw: string | undefined): string {
	if (!raw) return "";
	const normalized = raw.replace(/\s+/g, " ").trim();
	if (normalized.length <= MAX_SNIPPET_CHARS) return normalized;
	return `${normalized.slice(0, MAX_SNIPPET_CHARS - 1)}…`;
}

function buildSearchUrl(args: WebSearchArgs): string {
	const base = CONFIG.SEARXNG_URL.replace(/\/+$/, "");
	const url = new URL(`${base}/search`);
	url.searchParams.set("q", args.query.trim());
	url.searchParams.set("format", "json");
	if (args.categories) url.searchParams.set("categories", args.categories);
	if (args.time_range) url.searchParams.set("time_range", args.time_range);
	if (args.language?.trim()) {
		url.searchParams.set("language", args.language.trim());
	}
	return url.toString();
}

interface NormalizedSearchData {
	answers?: string[];
	infobox?: { title?: string; content: string; url?: string };
	results: SearchResultItem[];
}

function extractInfobox(
	raw: RawSearxngResponse,
): NormalizedSearchData["infobox"] {
	const firstBox = raw.infoboxes?.find((b) => b.content?.trim());
	if (!firstBox?.content) return undefined;
	return {
		title: firstBox.infobox?.trim() || undefined,
		content: cleanSnippet(firstBox.content),
		url: firstBox.urls?.[0]?.url?.trim() || undefined,
	};
}

function formatFencedSearchPayload(
	query: string,
	normalized: NormalizedSearchData,
): string {
	const lines: string[] = [];
	if (normalized.answers && normalized.answers.length > 0) {
		lines.push(`Answers: ${normalized.answers.join(" | ")}`);
	}
	if (normalized.infobox) {
		const title = normalized.infobox.title
			? `${normalized.infobox.title}: `
			: "";
		const url = normalized.infobox.url ? ` (${normalized.infobox.url})` : "";
		lines.push(`Infobox: ${title}${normalized.infobox.content}${url}`);
	}
	normalized.results.forEach((r, idx) => {
		const date = r.published_date ? ` [${r.published_date}]` : "";
		lines.push(
			`${idx + 1}. ${r.title}${date}\n   URL: ${r.url}\n   ${r.snippet}`,
		);
	});
	return fenceUntrustedContent(lines.join("\n"), "web_search", { query });
}

function normalizeResults(
	raw: RawSearxngResponse,
	maxResults: number,
): NormalizedSearchData {
	const seenUrls = new Set<string>();
	const results: SearchResultItem[] = [];

	for (const item of raw.results ?? []) {
		const url = item.url?.trim();
		const title = item.title?.trim();
		if (!url || !title || seenUrls.has(url)) continue;
		seenUrls.add(url);

		results.push({
			title,
			url,
			snippet: cleanSnippet(item.content),
			...(item.publishedDate && { published_date: item.publishedDate }),
			...(item.engine && { engine: item.engine }),
		});

		if (results.length >= maxResults) break;
	}

	const answers = (raw.answers ?? [])
		.map((a) => (typeof a === "string" ? a.trim() : ""))
		.filter(Boolean)
		.slice(0, 3);
	const infobox = extractInfobox(raw);

	return {
		...(answers.length > 0 && { answers }),
		...(infobox && { infobox }),
		results,
	};
}

async function runWebSearch(
	args: WebSearchArgs,
	context?: ToolExecutionContext,
): Promise<WebSearchResult> {
	const query = (args.query || "").trim();
	if (!query) {
		return {
			success: false,
			query: "",
			error: "Search query cannot be empty.",
		};
	}

	const maxResults =
		typeof args.max_results === "number" && Number.isFinite(args.max_results)
			? Math.min(MAX_RESULTS_LIMIT, Math.max(1, Math.floor(args.max_results)))
			: DEFAULT_MAX_RESULTS;

	const signals = [AbortSignal.timeout(DEFAULT_TIMEOUT_MS)];
	if (context?.signal) signals.push(context.signal);

	const startedAt = Date.now();
	const targetUrl = buildSearchUrl(args);

	try {
		const response = await fetch(targetUrl, {
			method: "GET",
			headers: {
				Accept: "application/json",
				"User-Agent": "ket.ai/1.0 (+https://t.me/)",
			},
			signal: AbortSignal.any(signals),
		});

		if (!response.ok) {
			const errBody = await response.text().catch(() => "");
			log.warn(
				`SearXNG returned HTTP ${response.status} for query "${query}": ${errBody.slice(0, 200)}`,
			);
			return {
				success: false,
				query,
				error: `SearXNG returned HTTP ${response.status}.`,
				system_note:
					response.status === 403
						? "SearXNG JSON format appears disabled in settings.yml."
						: undefined,
			};
		}

		const data = (await response.json()) as RawSearxngResponse;
		const normalized = normalizeResults(data, maxResults);
		const count = normalized.results.length;

		log.info(
			`Query "${query}" returned ${count} result(s) in ${Date.now() - startedAt}ms.`,
		);

		return {
			success: true,
			query,
			result_count: count,
			content:
				count > 0 || normalized.answers || normalized.infobox
					? formatFencedSearchPayload(query, normalized)
					: undefined,
			system_note:
				count > 0
					? "Use fetch_url on a specific result URL if you need full page details."
					: "No results found. Try rephrasing or broadening the query.",
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		log.error(`Search failed for query "${query}":`, msg);
		return {
			success: false,
			query,
			error: `Web search failed: ${msg}`,
			system_note:
				"SearXNG search service is currently unreachable or timed out.",
		};
	}
}

export const webSearchTool: AgentTool<WebSearchArgs, WebSearchResult> = {
	name: "web_search",
	description:
		"Search the web via SearXNG for up-to-date information, news, docs, or links. Use fetch_url afterwards if you need the full content of a specific result.",
	mutatesState: false,
	parameters: {
		type: "OBJECT",
		properties: {
			query: {
				type: "STRING",
				description: "Concise search query.",
			},
			categories: {
				type: "STRING",
				enum: ["general", "news", "it", "science"],
				description: "Optional search category (default 'general').",
			},
			time_range: {
				type: "STRING",
				enum: ["day", "week", "month", "year"],
				description: "Optional recency filter.",
			},
			language: {
				type: "STRING",
				description: "Optional language code (e.g. 'tr', 'en', 'all').",
			},
			max_results: {
				type: "INTEGER",
				description: "Number of results to return (1-10, default 5).",
			},
		},
		required: ["query"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_WEB_SEARCH && CONFIG.SEARXNG_URL),
	execute: runWebSearch,
};

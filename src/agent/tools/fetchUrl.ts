import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { fenceUntrustedContent } from "../../utils/untrustedContent";
import type { AgentTool, ToolExecutionContext } from "../types";

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_CHARS = 4000;
const MAX_RAW_BYTES = 3 * 1024 * 1024;
const MAX_REDIRECTS = 3;

interface FetchUrlArgs {
	url: string;
	maxChars?: number;
	timeoutMs?: number;
}

interface FetchUrlResult {
	success: boolean;
	url: string;
	final_url?: string;
	status?: number;
	content_type?: string;
	text?: string;
	truncated?: boolean;
	bytes?: number;
	error?: string;
	system_note?: string;
}

const ENTITY_MAP: Record<string, string> = {
	amp: "&",
	lt: "<",
	gt: ">",
	quot: '"',
	apos: "'",
	nbsp: " ",
	mdash: "—",
	ndash: "–",
	hellip: "…",
	rsquo: "’",
	lsquo: "‘",
	rdquo: "”",
	ldquo: "“",
};

const BLOCKED_HOSTNAMES = new Set([
	"localhost",
	"ket-sandbox",
	"ket-searxng",
	"ket-ai",
	"metadata.google.internal",
]);

function isPrivateIpv4(ip: string): boolean {
	const parts = ip.split(".").map((n) => Number.parseInt(n, 10));
	if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
	const [a, b] = parts as [number, number, number, number];
	if (a === 0 || a === 10 || a === 127) return true;
	if (a === 169 && b === 254) return true;
	if (a === 172 && b >= 16 && b <= 31) return true;
	if (a === 192 && b === 168) return true;
	if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
	return false;
}

function isPrivateIpv6(ip: string): boolean {
	const normalized = ip.toLowerCase();
	if (normalized === "::1" || normalized === "::") return true;
	if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
	if (
		normalized.startsWith("fe8") ||
		normalized.startsWith("fe9") ||
		normalized.startsWith("fea") ||
		normalized.startsWith("feb")
	) {
		return true; // link-local
	}
	if (normalized.startsWith("::ffff:")) {
		return isPrivateIpv4(normalized.slice(7));
	}
	return false;
}

function isBlockedIp(ip: string): boolean {
	const kind = isIP(ip);
	if (kind === 4) return isPrivateIpv4(ip);
	if (kind === 6) return isPrivateIpv6(ip);
	return false;
}

async function assertSafeTargetHost(url: URL): Promise<string | null> {
	const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (
		!host ||
		BLOCKED_HOSTNAMES.has(host) ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host.endsWith(".internal")
	) {
		return `Access denied: internal host '${host}' is blocked.`;
	}

	if (isIP(host)) {
		return isBlockedIp(host)
			? `Access denied: private/internal IP '${host}' is blocked.`
			: null;
	}

	try {
		const records = await lookup(host, { all: true });
		for (const rec of records) {
			if (isBlockedIp(rec.address)) {
				return `Access denied: host '${host}' resolves to private IP '${rec.address}'.`;
			}
		}
	} catch {
		return `Could not resolve host '${host}'.`;
	}
	return null;
}

function decodeEntities(text: string): string {
	return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, entity) => {
		if (entity.startsWith("#x") || entity.startsWith("#X")) {
			const code = Number.parseInt(entity.slice(2), 16);
			return Number.isNaN(code) ? match : String.fromCodePoint(code);
		}
		if (entity.startsWith("#")) {
			const code = Number.parseInt(entity.slice(1), 10);
			return Number.isNaN(code) ? match : String.fromCodePoint(code);
		}
		return ENTITY_MAP[entity.toLowerCase()] ?? match;
	});
}

function htmlToText(html: string): string {
	if (!html) return "";
	const withoutNoise = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(
			/<(script|style|noscript|svg|head|nav|header|footer|aside|form)\b[\s\S]*?<\/\1>/gi,
			" ",
		)
		.replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\s*\/?>/gi, "\n")
		.replace(/<[^>]+>/g, " ");
	const decoded = decodeEntities(withoutNoise);
	return decoded
		.replace(/[ \t\f\v\u00a0]+/g, " ")
		.replace(/\n\s*\n\s*\n+/g, "\n\n")
		.replace(/[ \t]+\n/g, "\n")
		.trim();
}

async function readFetchBody(
	response: Response,
	rawUrl: string,
	finalUrl: string,
	maxChars: number,
): Promise<FetchUrlResult> {
	const contentType = response.headers.get("content-type") || "";
	const buffer = Buffer.from(await response.arrayBuffer());
	if (buffer.byteLength > MAX_RAW_BYTES) {
		return {
			success: false,
			url: rawUrl,
			final_url: finalUrl,
			status: response.status,
			content_type: contentType,
			error: `Response too large (${buffer.byteLength} bytes).`,
			system_note:
				"The page is too large to read directly. Use execute_code with a scraping library instead.",
		};
	}

	const raw = buffer.toString("utf-8");
	const isHtml =
		contentType.includes("html") || /^\s*<(!doctype|html)/i.test(raw);
	const text = isHtml ? htmlToText(raw) : raw.trim();
	const truncated = text.length > maxChars;
	const sliced = truncated ? text.slice(0, maxChars) : text;

	return {
		success: response.ok,
		url: rawUrl,
		final_url: finalUrl !== rawUrl ? finalUrl : undefined,
		status: response.status,
		content_type: contentType || undefined,
		text: fenceUntrustedContent(sliced, "fetch_url", { url: finalUrl }),
		truncated,
		bytes: buffer.byteLength,
		system_note: response.ok
			? undefined
			: `The server returned HTTP ${response.status}. The content above may be an error page.`,
	};
}

function validateFetchUrl(rawUrl: string): {
	parsed?: URL;
	error?: FetchUrlResult;
} {
	if (!rawUrl) {
		return {
			error: {
				success: false,
				url: "",
				error: "Empty URL.",
				system_note: "Provide a valid http(s) URL.",
			},
		};
	}
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return {
			error: {
				success: false,
				url: rawUrl,
				error: "Invalid URL.",
				system_note: "The URL could not be parsed. Use a full http(s) URL.",
			},
		};
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return {
			error: {
				success: false,
				url: rawUrl,
				error: `Unsupported protocol '${parsed.protocol}'.`,
				system_note: "Only http and https URLs can be fetched.",
			},
		};
	}
	return { parsed };
}

async function fetchWithSafeRedirects(
	initialUrl: URL,
	signal: AbortSignal,
): Promise<{ response?: Response; finalUrl: string; error?: string }> {
	let current = initialUrl;
	for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
		const blockReason = await assertSafeTargetHost(current);
		if (blockReason) {
			logger.warn(
				`[FetchUrlTool] Blocked request to ${current.toString()}: ${blockReason}`,
			);
			return { finalUrl: current.toString(), error: blockReason };
		}

		const response = await fetch(current.toString(), {
			redirect: "manual",
			signal,
			headers: {
				"User-Agent":
					"Mozilla/5.0 (compatible; ket.ai/1.0; +https://t.me/) readability-fetcher",
				Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.8",
			},
		});

		const location = response.headers.get("location");
		if (
			response.status >= 300 &&
			response.status < 400 &&
			location &&
			hop < MAX_REDIRECTS
		) {
			current = new URL(location, current);
			if (current.protocol !== "http:" && current.protocol !== "https:") {
				return {
					finalUrl: current.toString(),
					error: `Blocked redirect to unsupported protocol '${current.protocol}'.`,
				};
			}
			continue;
		}

		return { response, finalUrl: current.toString() };
	}

	return {
		finalUrl: current.toString(),
		error: `Too many redirects (max ${MAX_REDIRECTS}).`,
	};
}

function resolvePositiveClamped(
	val: number | undefined,
	fallback: number,
	max: number,
): number {
	return typeof val === "number" && Number.isFinite(val) && val > 0
		? Math.min(val, max)
		: fallback;
}

async function fetchUrl(
	args: FetchUrlArgs,
	context?: ToolExecutionContext,
): Promise<FetchUrlResult> {
	const rawUrl = (args.url || "").trim();
	const { parsed, error } = validateFetchUrl(rawUrl);
	if (error || !parsed) return error as FetchUrlResult;

	const timeoutMs = resolvePositiveClamped(
		args.timeoutMs,
		DEFAULT_TIMEOUT_MS,
		60000,
	);
	const maxChars = resolvePositiveClamped(
		args.maxChars,
		DEFAULT_MAX_CHARS,
		40000,
	);

	const signals = [AbortSignal.timeout(timeoutMs)];
	if (context?.signal) signals.push(context.signal);

	try {
		logger.info(`[FetchUrlTool] Fetching ${parsed.toString()}...`);
		const result = await fetchWithSafeRedirects(
			parsed,
			AbortSignal.any(signals),
		);
		if (result.error || !result.response) {
			return {
				success: false,
				url: rawUrl,
				final_url: result.finalUrl !== rawUrl ? result.finalUrl : undefined,
				error: result.error || "Fetch failed.",
			};
		}
		return await readFetchBody(
			result.response,
			rawUrl,
			result.finalUrl,
			maxChars,
		);
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logger.warn(`[FetchUrlTool] Failed to fetch ${rawUrl}:`, message);
		const timedOut = err instanceof Error && err.name === "TimeoutError";
		return {
			success: false,
			url: rawUrl,
			error: message,
			system_note: timedOut
				? `The request timed out after ${timeoutMs}ms.`
				: "The page could not be fetched. Try a different URL or the sandbox scraper.",
		};
	}
}

export const fetchUrlTool: AgentTool<FetchUrlArgs, FetchUrlResult> = {
	name: "fetch_url",
	description: "Fetch plain text from an http(s) URL.",
	parameters: {
		type: "OBJECT",
		properties: {
			url: {
				type: "STRING",
				description: "Full http(s) URL.",
			},
		},
		required: ["url"],
	},
	isEnabled: () => Boolean(CONFIG.ENABLE_FETCH_URL),
	execute: async (args: FetchUrlArgs, context?: ToolExecutionContext) => {
		return fetchUrl(args, context);
	},
};

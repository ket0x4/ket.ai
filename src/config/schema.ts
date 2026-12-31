import type { LogLevel } from "../utils/log/types";

export type { LogLevel };

export interface McpServerConfig {
	name: string;
	enabled?: boolean;
	transport?: "stdio" | "http";
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	timeout_ms?: number;
}

export type ConfigSection =
	| "telegram"
	| "llm"
	| "chat"
	| "tools"
	| "server"
	| "logging";

export interface FieldMeta<T> {
	/** Nested `[section, key]` path in `config.json` (omitted for `.env`-only secrets). */
	path?: readonly [ConfigSection, string];
	/** Environment variable name for `.env`-only secrets (never read from `config.json`). */
	env?: string;
	/** Flat key exposed/accepted by the Mini App settings API (when `exposed` or `updatable`). */
	apiKey?: string;
	/** Reads and coerces a raw value. `undefined` means missing or invalid. */
	coerce: (raw: unknown) => T | undefined;
	/** Default value when absent. */
	default?: T;
	/** Accepted by the owner settings update API. */
	updatable?: boolean;
	/** Included in the owner settings snapshot. */
	exposed?: boolean;
	/** Startup/update validation. Return an error message to reject. */
	validate?: (value: T) => string | undefined;
}

interface StringFieldOptions {
	path?: readonly [ConfigSection, string];
	env?: string;
	apiKey?: string;
	default?: string;
	updatable?: boolean;
	exposed?: boolean;
	allowEmpty?: boolean;
}

function stringField(options: StringFieldOptions): FieldMeta<string> {
	const read = (raw: unknown): string | undefined => {
		if (typeof raw !== "string") return undefined;
		const trimmed = raw.trim();
		if (trimmed.length > 0) return trimmed;
		return options.allowEmpty ? "" : undefined;
	};

	return {
		path: options.path,
		env: options.env,
		apiKey: options.apiKey,
		default: options.default,
		updatable: options.updatable,
		exposed: options.exposed,
		coerce: read,
	};
}

function stringListField(options: {
	path: readonly [ConfigSection, string];
	default?: string[];
}): FieldMeta<string[]> {
	return {
		path: options.path,
		default: options.default,
		coerce: (raw) =>
			Array.isArray(raw)
				? raw
						.map((value) => String(value).trim())
						.filter((value) => value.length > 0)
				: undefined,
	};
}

interface NumberFieldOptions {
	path: readonly [ConfigSection, string];
	apiKey?: string;
	default?: number;
	min?: number;
	max?: number;
	integer?: boolean;
	updatable?: boolean;
	exposed?: boolean;
}

function numberField(options: NumberFieldOptions): FieldMeta<number> {
	const parse = (raw: unknown): number | undefined =>
		typeof raw === "number" && !Number.isNaN(raw) ? raw : undefined;
	const validate = (value: number): string | undefined => {
		if (options.min !== undefined && value < options.min) {
			return `must be >= ${options.min}`;
		}
		if (options.max !== undefined && value > options.max) {
			return `must be <= ${options.max}`;
		}
		if (options.integer && !Number.isInteger(value)) {
			return "must be an integer";
		}
		return undefined;
	};

	return {
		path: options.path,
		apiKey: options.apiKey,
		default: options.default,
		updatable: options.updatable,
		exposed: options.exposed,
		coerce: parse,
		validate,
	};
}

interface BooleanFieldOptions {
	path: readonly [ConfigSection, string];
	apiKey?: string;
	default?: boolean;
	updatable?: boolean;
	exposed?: boolean;
}

function toStringRecord(raw: unknown): Record<string, string> | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	return Object.fromEntries(
		Object.entries(raw as Record<string, unknown>).map(([k, v]) => [
			k,
			String(v),
		]),
	);
}

function readOptionalNonEmptyString(raw: unknown): string | undefined {
	return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function parseMcpServerEntry(entry: unknown): McpServerConfig | null {
	if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
	const rec = entry as Record<string, unknown>;
	const name = readOptionalNonEmptyString(rec.name);
	const command = readOptionalNonEmptyString(rec.command);
	const url = readOptionalNonEmptyString(rec.url);
	if (!name || (!command && !url)) return null;

	const transport =
		rec.transport === "http" || rec.transport === "stdio"
			? rec.transport
			: url && !command
				? "http"
				: "stdio";
	const timeoutMs =
		typeof rec.timeout_ms === "number" &&
		Number.isFinite(rec.timeout_ms) &&
		rec.timeout_ms > 0
			? Math.floor(rec.timeout_ms)
			: undefined;

	return {
		name,
		enabled: typeof rec.enabled === "boolean" ? rec.enabled : true,
		transport,
		command,
		args: Array.isArray(rec.args) ? rec.args.map((a) => String(a)) : undefined,
		env: toStringRecord(rec.env),
		url,
		headers: toStringRecord(rec.headers),
		timeout_ms: timeoutMs,
	};
}

function mcpServerListField(options: {
	path: readonly [ConfigSection, string];
}): FieldMeta<McpServerConfig[]> {
	return {
		path: options.path,
		default: [],
		coerce: (raw) => {
			if (!Array.isArray(raw)) return undefined;
			const out: McpServerConfig[] = [];
			for (const entry of raw) {
				const parsed = parseMcpServerEntry(entry);
				if (parsed) out.push(parsed);
			}
			return out;
		},
	};
}

function booleanField(options: BooleanFieldOptions): FieldMeta<boolean> {
	return {
		path: options.path,
		apiKey: options.apiKey,
		default: options.default,
		updatable: options.updatable,
		exposed: options.exposed,
		coerce: (raw) => (typeof raw === "boolean" ? raw : undefined),
	};
}

const LOG_LEVELS: readonly LogLevel[] = ["debug", "info", "warn", "error"];

function enumField<T extends string>(options: {
	path: readonly [ConfigSection, string];
	apiKey?: string;
	values: readonly T[];
	default?: T;
	updatable?: boolean;
	exposed?: boolean;
}): FieldMeta<T> {
	return {
		path: options.path,
		apiKey: options.apiKey,
		default: options.default,
		updatable: options.updatable,
		exposed: options.exposed,
		coerce: (raw) =>
			typeof raw === "string" && options.values.includes(raw as T)
				? (raw as T)
				: undefined,
	};
}

/**
 * Single source of truth for every config field:
 * - Secrets are loaded strictly from `.env` (`env: ...`).
 * - App settings are organized into 6 clean sections in `config.json` (`path: [section, key]`)
 *   with sensible defaults so `config.json` stays minimal and readable.
 */
export const configSchema = {
	// --- Secrets (.env only) ---
	TELEGRAM_BOT_TOKEN: stringField({ env: "TELEGRAM_BOT_TOKEN" }),
	OPENAI_API_KEY: stringField({ env: "OPENAI_API_KEY" }),
	OPENAI_EMBEDDING_API_KEY: stringField({
		env: "OPENAI_EMBEDDING_API_KEY",
		default: "",
		allowEmpty: true,
	}),
	SANDBOX_AUTH_TOKEN: stringField({
		env: "SANDBOX_AUTH_TOKEN",
		default: "",
		allowEmpty: true,
	}),
	RERANKER_AUTH_TOKEN: stringField({
		env: "RERANKER_AUTH_TOKEN",
		default: "",
		allowEmpty: true,
	}),

	// --- telegram ---
	BOT_OWNER_ID: numberField({
		path: ["telegram", "owner_id"],
		min: 1,
		integer: true,
	}),
	ALLOWED_CHAT_IDS: stringListField({
		path: ["telegram", "allowed_chat_ids"],
		default: [],
	}),

	// --- llm ---
	OPENAI_BASE_URL: stringField({
		path: ["llm", "base_url"],
		apiKey: "openai_base_url",
		updatable: true,
		exposed: true,
	}),
	OPENAI_MODEL: stringField({
		path: ["llm", "model"],
		apiKey: "openai_model",
		updatable: true,
		exposed: true,
	}),
	OPENAI_FAST_MODEL: stringField({
		path: ["llm", "fast_model"],
		apiKey: "openai_fast_model",
		default: "",
		updatable: true,
		exposed: true,
		allowEmpty: true,
	}),
	OPENAI_VISION_MODEL: stringField({
		path: ["llm", "vision_model"],
		apiKey: "openai_vision_model",
		default: "",
		updatable: true,
		exposed: true,
		allowEmpty: true,
	}),
	OPENAI_EMBEDDING_BASE_URL: stringField({
		path: ["llm", "embedding_base_url"],
		apiKey: "openai_embedding_base_url",
		default: "",
		updatable: true,
		exposed: true,
		allowEmpty: true,
	}),
	OPENAI_EMBEDDING_MODEL: stringField({
		path: ["llm", "embedding_model"],
		apiKey: "openai_embedding_model",
		default: "text-embedding-3-small",
		updatable: true,
		exposed: true,
	}),
	RERANKER_URL: stringField({
		path: ["llm", "reranker_url"],
		apiKey: "reranker_url",
		default: "",
		updatable: true,
		exposed: true,
		allowEmpty: true,
	}),
	RERANKER_TIMEOUT_MS: numberField({
		path: ["llm", "reranker_timeout_ms"],
		default: 1500,
		min: 50,
		max: 10000,
		integer: true,
	}),
	RERANKER_MIN_SCORE: numberField({
		path: ["llm", "reranker_min_score"],
		default: 0.35,
		min: 0,
		max: 1,
	}),
	ENABLE_QUERY_REWRITE: booleanField({
		path: ["llm", "enable_query_rewrite"],
		apiKey: "enable_query_rewrite",
		default: true,
		updatable: true,
		exposed: true,
	}),
	OPENAI_TRANSCRIBE_MODEL: stringField({
		path: ["llm", "transcribe_model"],
		default: "whisper-1",
	}),
	MAX_CONTEXT_TOKENS: numberField({
		path: ["llm", "max_context_tokens"],
		apiKey: "max_context_tokens",
		default: 32768,
		min: 2048,
		max: 2_000_000,
		integer: true,
		updatable: true,
		exposed: true,
	}),
	ENABLE_PROMPT_CACHE_KEY: booleanField({
		path: ["llm", "enable_prompt_cache_key"],
		apiKey: "enable_prompt_cache_key",
		default: false,
		updatable: true,
		exposed: true,
	}),
	DAILY_TOKEN_LIMIT_PER_CHAT: numberField({
		path: ["llm", "daily_token_limit_per_chat"],
		apiKey: "daily_token_limit_per_chat",
		default: 0,
		min: 0,
		integer: true,
		updatable: true,
		exposed: true,
	}),

	// --- chat ---
	CHAT_HISTORY_LIMIT: numberField({
		path: ["chat", "history_limit"],
		apiKey: "chat_history_limit",
		default: 16,
		min: 1,
		max: 100,
		integer: true,
		updatable: true,
		exposed: true,
	}),
	IMAGE_HISTORY_LIMIT: numberField({
		path: ["chat", "image_history_limit"],
		default: 3,
		min: 0,
		integer: true,
	}),
	DEFAULT_REPLY_PROBABILITY: numberField({
		path: ["chat", "default_reply_probability"],
		apiKey: "default_reply_probability",
		default: 0.05,
		min: 0,
		max: 1,
		updatable: true,
		exposed: true,
	}),
	ENABLE_SPONTANEOUS_REPLIES: booleanField({
		path: ["chat", "enable_spontaneous_replies"],
		apiKey: "enable_spontaneous_replies",
		default: true,
		updatable: true,
		exposed: true,
	}),

	// --- tools ---
	ENABLE_CODE_EXECUTION: booleanField({
		path: ["tools", "enable_code_execution"],
		apiKey: "enable_code_execution",
		default: true,
		updatable: true,
		exposed: true,
	}),
	ENABLE_FETCH_URL: booleanField({
		path: ["tools", "enable_fetch_url"],
		apiKey: "enable_fetch_url",
		default: true,
		updatable: true,
		exposed: true,
	}),
	ENABLE_WEB_SEARCH: booleanField({
		path: ["tools", "enable_web_search"],
		apiKey: "enable_web_search",
		default: true,
		updatable: true,
		exposed: true,
	}),
	SEARXNG_URL: stringField({
		path: ["tools", "searxng_url"],
		apiKey: "searxng_url",
		default: "http://ket-searxng:8080",
		updatable: true,
		exposed: true,
	}),
	SANDBOX_URL: stringField({
		path: ["tools", "sandbox_url"],
		apiKey: "sandbox_url",
		default: "http://ket-sandbox:8080",
		updatable: true,
		exposed: true,
	}),
	SANDBOX_WORKSPACE_DIR: stringField({
		path: ["tools", "sandbox_workspace_dir"],
		default: "/tmp/sandboxes",
	}),
	SANDBOX_TIMEOUT_MS: numberField({
		path: ["tools", "sandbox_timeout_ms"],
		apiKey: "sandbox_timeout_ms",
		default: 60_000,
		min: 1000,
		max: 300_000,
		integer: true,
		updatable: true,
		exposed: true,
	}),
	MAX_AGENT_STEPS: numberField({
		path: ["tools", "max_agent_steps"],
		apiKey: "max_agent_steps",
		default: 15,
		min: 1,
		max: 100,
		integer: true,
		updatable: true,
		exposed: true,
	}),
	MAX_IDENTICAL_TOOL_CALLS: numberField({
		path: ["tools", "max_identical_tool_calls"],
		default: 1,
		min: 1,
		integer: true,
	}),
	MAX_TOOL_FAILURES_PER_TOOL: numberField({
		path: ["tools", "max_tool_failures_per_tool"],
		default: 3,
		min: 1,
		integer: true,
	}),
	AGENT_CONTEXT_MAX_CHARS: numberField({
		path: ["tools", "agent_context_max_chars"],
		default: 80_000,
		min: 1000,
		integer: true,
	}),
	AGENT_TIMEOUT_MS: numberField({
		path: ["tools", "agent_timeout_ms"],
		default: 300_000,
		min: 1000,
		integer: true,
	}),
	MCP_SERVERS: mcpServerListField({
		path: ["tools", "mcp_servers"],
	}),

	// --- server ---
	WEB_PORT: numberField({
		path: ["server", "web_port"],
		default: 3003,
		min: 1,
		max: 65535,
		integer: true,
	}),
	WEB_APP_URL: stringField({
		path: ["server", "web_app_url"],
		default: "http://localhost:3003",
	}),
	DB_PATH: stringField({
		path: ["server", "db_path"],
		default: "data/bot.db",
	}),
	RATE_LIMIT_MESSAGES_PER_MINUTE: numberField({
		path: ["server", "rate_limit_messages_per_minute"],
		default: 20,
		min: 1,
		integer: true,
	}),
	RATE_LIMIT_GENERATIONS_PER_MINUTE: numberField({
		path: ["server", "rate_limit_generations_per_minute"],
		default: 6,
		min: 1,
		integer: true,
	}),
	RATE_LIMIT_API_PER_MINUTE: numberField({
		path: ["server", "rate_limit_api_per_minute"],
		default: 120,
		min: 1,
		integer: true,
	}),
	INIT_DATA_MAX_AGE_SECONDS: numberField({
		path: ["server", "init_data_max_age_seconds"],
		default: 86_400,
		min: 1,
		integer: true,
	}),

	// --- logging ---
	LOG_LEVEL: enumField({
		path: ["logging", "level"],
		apiKey: "log_level",
		values: LOG_LEVELS,
		default: "info",
		updatable: true,
		exposed: true,
	}),
	LOG_DIR: stringField({
		path: ["logging", "dir"],
		default: "logs",
	}),
	LOG_MAX_SIZE_MB: numberField({
		path: ["logging", "max_size_mb"],
		default: 50,
		min: 1,
		integer: true,
	}),
} as const;

export type Config = {
	[K in keyof typeof configSchema]: (typeof configSchema)[K] extends FieldMeta<
		infer T
	>
		? T
		: never;
};

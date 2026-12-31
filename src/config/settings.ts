import type { ConfigJson } from "./load";
import {
	type Config,
	type ConfigSection,
	configSchema,
	type FieldMeta,
	type LogLevel,
} from "./schema";

export interface BotSettingsUpdate {
	openai_model?: string;
	openai_fast_model?: string;
	openai_vision_model?: string;
	openai_base_url?: string;
	openai_embedding_model?: string;
	openai_embedding_base_url?: string;
	reranker_url?: string;
	enable_query_rewrite?: boolean;
	default_reply_probability?: number;
	enable_spontaneous_replies?: boolean;
	chat_history_limit?: number;
	enable_code_execution?: boolean;
	enable_fetch_url?: boolean;
	enable_web_search?: boolean;
	searxng_url?: string;
	sandbox_url?: string;
	sandbox_timeout_ms?: number;
	max_agent_steps?: number;
	max_context_tokens?: number;
	enable_prompt_cache_key?: boolean;
	daily_token_limit_per_chat?: number;
	log_level?: LogLevel;
}

export interface BotSettingsSnapshot {
	openai_model: string;
	openai_fast_model: string;
	openai_vision_model: string;
	openai_base_url: string;
	openai_embedding_model: string;
	openai_embedding_base_url: string;
	reranker_url: string;
	enable_query_rewrite: boolean;
	default_reply_probability: number;
	enable_spontaneous_replies: boolean;
	chat_history_limit: number;
	enable_code_execution: boolean;
	enable_fetch_url: boolean;
	enable_web_search: boolean;
	searxng_url: string;
	sandbox_url: string;
	sandbox_timeout_ms: number;
	max_agent_steps: number;
	max_context_tokens: number;
	enable_prompt_cache_key: boolean;
	daily_token_limit_per_chat: number;
	log_level: LogLevel;
}

export function snapshotSettings(config: Config): BotSettingsSnapshot {
	const snapshot: Record<string, unknown> = {};

	for (const key of Object.keys(configSchema) as Array<
		keyof typeof configSchema
	>) {
		const field = configSchema[key] as FieldMeta<unknown>;
		if (!field.exposed || !field.apiKey) continue;
		snapshot[field.apiKey] = config[key];
	}

	return snapshot as unknown as BotSettingsSnapshot;
}

interface SettingsApplyResult {
	changed: boolean;
	errors: string[];
}

function setNestedValue(
	raw: ConfigJson,
	path: readonly [ConfigSection, string],
	value: unknown,
): void {
	const [section, prop] = path;
	const existing = raw[section];
	const group =
		existing && typeof existing === "object" && !Array.isArray(existing)
			? (existing as Record<string, unknown>)
			: {};
	group[prop] = value;
	raw[section] = group;
}

/**
 * Validates a settings patch and applies it to the in-memory config and nested
 * raw config record. Invalid values abort the whole patch.
 */
export function applySettings(
	config: Config,
	raw: ConfigJson,
	update: BotSettingsUpdate,
): SettingsApplyResult {
	const pending: Array<{
		key: keyof typeof configSchema;
		path: readonly [ConfigSection, string];
		value: unknown;
	}> = [];
	const errors: string[] = [];
	const updateRecord = update as Record<string, unknown>;

	for (const key of Object.keys(configSchema) as Array<
		keyof typeof configSchema
	>) {
		const field = configSchema[key] as FieldMeta<unknown>;
		if (!field.updatable || !field.apiKey || !field.path) continue;
		if (!(field.apiKey in updateRecord)) continue;

		const value = field.coerce(updateRecord[field.apiKey]);
		if (value === undefined) {
			errors.push(`${field.apiKey}: missing or invalid`);
			continue;
		}

		const validationError = field.validate?.(value);
		if (validationError) {
			errors.push(`${field.apiKey}: ${validationError}`);
			continue;
		}

		pending.push({ key, path: field.path, value });
	}

	if (errors.length > 0) return { changed: false, errors };

	const configRecord = config as unknown as Record<string, unknown>;
	let changed = false;

	for (const item of pending) {
		if (configRecord[item.key] === item.value) continue;
		configRecord[item.key] = item.value;
		setNestedValue(raw, item.path, item.value);
		changed = true;
	}

	return { changed, errors };
}

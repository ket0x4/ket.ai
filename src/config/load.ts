import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
	type Config,
	type ConfigSection,
	configSchema,
	type FieldMeta,
} from "./schema";

const CONFIG_FILE_PATH = "config.json";

export type ConfigJson = Record<string, unknown>;

export function readConfigJson(path = CONFIG_FILE_PATH): ConfigJson {
	if (!existsSync(path)) return {};

	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8"));
		return parsed && typeof parsed === "object" && !Array.isArray(parsed)
			? (parsed as ConfigJson)
			: {};
	} catch (error) {
		console.error(`Error reading or parsing ${path}:`, error);
		return {};
	}
}

function getKnownSectionKeys(): Map<ConfigSection, Set<string>> {
	const map = new Map<ConfigSection, Set<string>>();
	for (const key of Object.keys(configSchema) as Array<
		keyof typeof configSchema
	>) {
		const field = configSchema[key] as FieldMeta<unknown>;
		if (!field.path) continue;
		const [section, prop] = field.path;
		let set = map.get(section);
		if (!set) {
			set = new Set<string>();
			map.set(section, set);
		}
		set.add(prop);
	}
	return map;
}

function findUnknownKeys(raw: ConfigJson): string[] {
	const known = getKnownSectionKeys();
	const unknown: string[] = [];

	for (const [topKey, topVal] of Object.entries(raw)) {
		const sectionKeys = known.get(topKey as ConfigSection);
		if (!sectionKeys) {
			unknown.push(topKey);
			continue;
		}
		if (!topVal || typeof topVal !== "object" || Array.isArray(topVal)) {
			unknown.push(topKey);
			continue;
		}
		for (const subKey of Object.keys(topVal as Record<string, unknown>)) {
			if (!sectionKeys.has(subKey)) {
				unknown.push(`${topKey}.${subKey}`);
			}
		}
	}

	return unknown;
}

function readNestedValue(
	raw: ConfigJson,
	path: readonly [ConfigSection, string],
): unknown {
	const [section, prop] = path;
	const group = raw[section];
	if (!group || typeof group !== "object" || Array.isArray(group)) {
		return undefined;
	}
	return (group as Record<string, unknown>)[prop];
}

function resolveFieldRawValue(
	field: FieldMeta<unknown>,
	raw: ConfigJson,
	env: NodeJS.ProcessEnv,
): { rawVal: unknown; label: string } {
	if (field.env) {
		return { rawVal: env[field.env], label: `env:${field.env}` };
	}
	if (field.path) {
		return {
			rawVal: readNestedValue(raw, field.path),
			label: `${field.path[0]}.${field.path[1]}`,
		};
	}
	return { rawVal: undefined, label: "unknown" };
}

interface LoadedConfig {
	config: Config;
	errors: string[];
	unknownKeys: string[];
}

/**
 * Resolves every config field from `.env` (for secrets) and nested `config.json`
 * sections (for app settings), collecting validation errors and unknown keys.
 */
export function loadConfig(
	raw: ConfigJson,
	env: NodeJS.ProcessEnv = process.env,
): LoadedConfig {
	const values: Record<string, unknown> = {};
	const errors: string[] = [];

	for (const key of Object.keys(configSchema) as Array<
		keyof typeof configSchema
	>) {
		const field = configSchema[key] as FieldMeta<unknown>;
		const { rawVal, label } = resolveFieldRawValue(field, raw, env);
		const value =
			(rawVal === undefined || rawVal === "") && field.default !== undefined
				? field.default
				: field.coerce(rawVal);

		if (value === undefined) {
			errors.push(`${label}: missing or invalid`);
			continue;
		}

		values[key] = value;
		const validationError = field.validate?.(value);
		if (validationError) {
			errors.push(`${label}: ${validationError}`);
		}
	}

	// Default embedding base URL & API key to the primary OpenAI endpoint when unset.
	if (!values.OPENAI_EMBEDDING_BASE_URL && values.OPENAI_BASE_URL) {
		values.OPENAI_EMBEDDING_BASE_URL = values.OPENAI_BASE_URL;
	}
	if (!values.OPENAI_EMBEDDING_API_KEY && values.OPENAI_API_KEY) {
		values.OPENAI_EMBEDDING_API_KEY = values.OPENAI_API_KEY;
	}

	return {
		config: values as Config,
		errors,
		unknownKeys: findUnknownKeys(raw),
	};
}

/**
 * Returns a sanitized nested copy of `raw` containing only schema-defined
 * sections and keys (automatically removing unknown/legacy keys on save).
 */
function stripUnknownConfigKeys(raw: ConfigJson): ConfigJson {
	const known = getKnownSectionKeys();
	const clean: ConfigJson = {};

	for (const [section, allowedKeys] of known.entries()) {
		const group = raw[section];
		if (!group || typeof group !== "object" || Array.isArray(group)) continue;
		const cleanGroup: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(group as Record<string, unknown>)) {
			if (allowedKeys.has(k)) {
				cleanGroup[k] = v;
			}
		}
		if (Object.keys(cleanGroup).length > 0) {
			clean[section] = cleanGroup;
		}
	}

	return clean;
}

export function persistConfig(raw: ConfigJson, path = CONFIG_FILE_PATH): void {
	try {
		const cleaned = stripUnknownConfigKeys(raw);
		writeFileSync(path, `${JSON.stringify(cleaned, null, 2)}\n`, "utf-8");
	} catch (error) {
		console.error(`[Config] Error writing ${path}:`, error);
	}
}

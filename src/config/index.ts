import logger from "../utils/logger";
import { loadConfig, persistConfig, readConfigJson } from "./load";
import { MESSAGES, type Messages } from "./messages";
import type { Config } from "./schema";
import {
	applySettings,
	type BotSettingsSnapshot,
	type BotSettingsUpdate,
	snapshotSettings,
} from "./settings";

const rawConfig = readConfigJson();
const { config, errors, unknownKeys } = loadConfig(rawConfig);

if (errors.length > 0) {
	console.error(
		"FATAL: Invalid configuration. Fix .env / config.json and restart:",
	);
	for (const error of errors) {
		console.error(`  - ${error}`);
	}
	console.error("See .env.example and config.example.json for valid keys.");
	process.exit(1);
}

export const CONFIG: Config & { MESSAGES: Messages } = {
	...config,
	MESSAGES,
};

logger.bindConfig(() => CONFIG);

if (unknownKeys.length > 0) {
	logger.warn(
		`[Config] Ignored ${unknownKeys.length} unknown/legacy key(s) in config.json: [${unknownKeys.join(", ")}] (will be stripped on next settings save).`,
	);
}

export type { BotSettingsUpdate };

export function getBotSettingsSnapshot(): BotSettingsSnapshot {
	return snapshotSettings(CONFIG);
}

export function updateBotSettings(settings: BotSettingsUpdate): string[] {
	const { changed, errors } = applySettings(CONFIG, rawConfig, settings);
	if (errors.length > 0) return errors;
	if (changed) persistConfig(rawConfig);
	return [];
}

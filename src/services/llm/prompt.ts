import { existsSync, readFileSync } from "node:fs";
import { IS_TEST } from "../../config/env";
import logger from "../../utils/logger";

const SYSTEM_PROMPT_FILE = "system.txt";

const TEST_SYSTEM_PROMPT = "You are ket.ai, a helpful AI assistant.";

function loadSystemPrompt(): string {
	if (!existsSync(SYSTEM_PROMPT_FILE)) {
		if (IS_TEST) {
			return TEST_SYSTEM_PROMPT;
		}
		throw new Error(
			`FATAL: ${SYSTEM_PROMPT_FILE} not found! Bot cannot function without a system prompt.`,
		);
	}
	try {
		return readFileSync(SYSTEM_PROMPT_FILE, "utf-8").trim();
	} catch (e) {
		logger.error("FATAL: Error reading system.txt:", e);
		throw new Error(`FATAL: Failed to read ${SYSTEM_PROMPT_FILE}.`, {
			cause: e,
		});
	}
}

// Loaded once at module initialization (startup fails fast if it is missing).
const systemPrompt = loadSystemPrompt();

function buildToolAvailabilityRule(enabledTools: Iterable<string>): string {
	const list = [...new Set(enabledTools)];
	const available = list.length
		? list.map((t) => `\`${t}\``).join(", ")
		: "none";
	return `\n\n### ACTIVE TOOLS (authoritative) ###\nEnabled tools: ${available}. Never claim to use a tool not in this list.`;
}

/**
 * Builds the strictly static, KV/prefix-cacheable system instruction.
 * Volatile per-turn context (date, group chat log, RAG memories, attached
 * document preview) is placed in the trailing user turn instead so provider
 * and local KV caches stay warm across turns.
 */
export function getSystemInstruction(
	personaPrompt?: string,
	enabledTools?: Iterable<string>,
): string {
	const sections = [systemPrompt];

	if (personaPrompt?.trim()) {
		sections.push(`\n\n### ACTIVE PERSONA ###\n${personaPrompt.trim()}`);
	}

	if (enabledTools) {
		sections.push(buildToolAvailabilityRule(enabledTools));
	}

	return sections.join("");
}

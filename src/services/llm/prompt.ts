import { existsSync, readFileSync } from "node:fs";
import { IS_TEST } from "../../config/env";
import { DEFAULT_PERSONA_SEED } from "../../db/personaDefaults";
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
 * Always injects `### ACTIVE PERSONA ###` (custom persona or default ket.ai
 * voice) so personas never conflict with core mechanics in `system.txt`.
 */
export function getSystemInstruction(
	personaPrompt?: string,
	enabledTools?: Iterable<string>,
): string {
	const activePersona = personaPrompt?.trim() || DEFAULT_PERSONA_SEED.prompt;
	const sections = [
		systemPrompt,
		`\n\n### ACTIVE PERSONA ###\n${activePersona}`,
	];

	if (enabledTools) {
		sections.push(buildToolAvailabilityRule(enabledTools));
	}

	return sections.join("");
}

export const DEFAULT_PERSONA_ID = "ket-default";

interface DefaultPersonaSeed {
	id: string;
	name: string;
	description: string;
	prompt: string;
}

export const DEFAULT_PERSONA_SEED: DefaultPersonaSeed = {
	id: DEFAULT_PERSONA_ID,
	name: "ket.ai Standard",
	description: "Default smart, witty, and balanced ket.ai conversation style.",
	prompt:
		"You are ket.ai: a smart, sincere AI friend in this chat with distinct opinions, humor, and perspective. Sound natural, witty, lightly casual, and conversant with internet culture — never robotic or corporate. Default to short, texting-style replies unless detail is asked for or needed.",
};

/**
 * Maps an explicitly selected default persona onto `null`, which is the stored
 * representation for "let the base system prompt handle this chat".
 */
export function normalizePersonaId(
	personaId: string | null | undefined,
): string | null {
	return personaId && personaId !== DEFAULT_PERSONA_ID ? personaId : null;
}

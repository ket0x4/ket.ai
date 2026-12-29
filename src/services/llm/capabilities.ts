import { CONFIG } from "../../config";
import logger from "../../utils/logger";

// Tracks (baseUrl::model) pairs known to reject image_url inputs.
// Automatically resets when the owner switches to a different model or endpoint.
const nonVisionModels = new Set<string>();

function currentModelKey(): string {
	return `${CONFIG.OPENAI_BASE_URL}::${CONFIG.OPENAI_MODEL}`;
}

export function currentModelSupportsVision(): boolean {
	return !nonVisionModels.has(currentModelKey());
}

export function markCurrentModelNoVision(): void {
	const key = currentModelKey();
	if (nonVisionModels.has(key)) return;
	nonVisionModels.add(key);
	logger.warn(
		`[Capabilities] Model '${CONFIG.OPENAI_MODEL}' does not support image input; disabling vision until model changes.`,
	);
}

const VISION_ERROR_PATTERNS = [
	/does not (?:accept|support) image/i,
	/image(?:_url| input|s)? (?:is |are )?(?:not supported|unsupported)/i,
	/unsupported.*image/i,
	/not a multimodal|non-multimodal|no vision|vision.*not supported/i,
	/cannot process images/i,
];

export function isVisionUnsupportedError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	if (!msg) return false;
	return VISION_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

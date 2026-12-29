import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { resolveModelForTier } from "./modelRouter";

// Tracks (baseUrl::model) pairs known to reject image_url inputs or strict
// json_schema response_format. Automatically resets when switching models.
const nonVisionModels = new Set<string>();
const nonStrictJsonSchemaModels = new Set<string>();

function makeModelKey(model: string): string {
	return `${CONFIG.OPENAI_BASE_URL}::${model}`;
}

export function modelSupportsVision(model: string): boolean {
	return !nonVisionModels.has(makeModelKey(model));
}

export function visionTierSupportsImages(): boolean {
	const { model } = resolveModelForTier("vision");
	return modelSupportsVision(model);
}

export function markModelNoVision(model: string): void {
	const key = makeModelKey(model);
	if (nonVisionModels.has(key)) return;
	nonVisionModels.add(key);
	logger.warn(
		`[Capabilities] Model '${model}' does not support image input; disabling vision for this model until changed.`,
	);
}

export function modelSupportsStrictJsonSchema(model: string): boolean {
	return !nonStrictJsonSchemaModels.has(makeModelKey(model));
}

export function markModelNoStrictJsonSchema(model: string): void {
	const key = makeModelKey(model);
	if (nonStrictJsonSchemaModels.has(key)) return;
	nonStrictJsonSchemaModels.add(key);
	logger.warn(
		`[Capabilities] Model '${model}' does not support strict json_schema; falling back to prompt-based JSON mode until model changes.`,
	);
}

const VISION_ERROR_PATTERNS = [
	/does not (?:accept|support) image/i,
	/image(?:_url| input|s)? (?:is |are )?(?:not supported|unsupported)/i,
	/unsupported.*image/i,
	/not a multimodal|non-multimodal|no vision|vision.*not supported/i,
	/cannot process images/i,
];

const STRICT_JSON_SCHEMA_ERROR_PATTERNS = [
	/json_schema/i,
	/response_format/i,
	/structured[\s_-]?output/i,
	/strict[\s_-]?mode|additionalProperties/i,
];

const RESPONSE_FORMAT_ERROR_PATTERNS = [/response_format/i, /json_object/i];

export function isVisionUnsupportedError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	if (!msg) return false;
	return VISION_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

export function isStrictJsonSchemaUnsupportedError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	if (!msg) return false;
	return STRICT_JSON_SCHEMA_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

export function isResponseFormatUnsupportedError(error: unknown): boolean {
	const msg = error instanceof Error ? error.message : String(error ?? "");
	if (!msg) return false;
	return RESPONSE_FORMAT_ERROR_PATTERNS.some((pattern) => pattern.test(msg));
}

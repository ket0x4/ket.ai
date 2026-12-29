import { CONFIG } from "../../config";
import logger from "../../utils/logger";

export type ModelTier = "primary" | "fast" | "vision";

export interface ResolvedModel {
	model: string;
	tier: ModelTier;
	fellBack: boolean;
}

const log = logger.child("ModelRouter");

// Tracks which (tier -> primaryModel) fallback warnings have already been logged
// so each unconfigured tier logs a clear WARN without flooding every request.
const warnedFallbackKey = new Map<ModelTier, string>();

const TIER_CONFIG_KEY: Record<Exclude<ModelTier, "primary">, string> = {
	fast: "openai_fast_model",
	vision: "openai_vision_model",
};

function getConfiguredTierModel(tier: Exclude<ModelTier, "primary">): string {
	const raw =
		tier === "fast" ? CONFIG.OPENAI_FAST_MODEL : CONFIG.OPENAI_VISION_MODEL;
	return raw.trim();
}

/**
 * Resolves the concrete model ID for a logical routing tier.
 * When `fast` or `vision` is unconfigured (empty), cleanly falls back to the
 * primary `OPENAI_MODEL` and emits a `WARN` log once per active config state.
 */
export function resolveModelForTier(
	tier: ModelTier = "primary",
): ResolvedModel {
	const primary = CONFIG.OPENAI_MODEL.trim() || "default";
	if (tier === "primary") {
		return { model: primary, tier: "primary", fellBack: false };
	}

	const configured = getConfiguredTierModel(tier);
	if (configured) {
		warnedFallbackKey.delete(tier);
		return { model: configured, tier, fellBack: false };
	}

	if (warnedFallbackKey.get(tier) !== primary) {
		warnedFallbackKey.set(tier, primary);
		log.warn(
			`Tier '${tier}' (${TIER_CONFIG_KEY[tier]}) is not configured; falling back to primary model '${primary}'.`,
		);
	}
	return { model: primary, tier, fellBack: true };
}

/**
 * Logs the active model routing table (and emits fallback warnings for any
 * unconfigured tiers). Call on startup and whenever runtime settings change.
 */
export function logModelRoutingSummary(): void {
	warnedFallbackKey.clear();
	const primary = resolveModelForTier("primary");
	const fast = resolveModelForTier("fast");
	const vision = resolveModelForTier("vision");
	log.info(
		`Active routing: primary='${primary.model}', fast='${fast.model}'${fast.fellBack ? " (fallback)" : ""}, vision='${vision.model}'${vision.fellBack ? " (fallback)" : ""}.`,
	);
}

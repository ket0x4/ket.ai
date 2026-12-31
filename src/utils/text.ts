import type { MessageRow } from "../db/repository";

// Matches emoji bases (\p{Extended_Pictographic}), regional-indicator flags,
// variation selectors, skin-tone modifiers, ZWJ joins, and keycap combiners.
const EMOJI_REGEX =
	/(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Variation_Selector}|\u{1F3FB}|\u{1F3FC}|\u{1F3FD}|\u{1F3FE}|\u{1F3FF}|\u{200D}|\u{20E3})/gu;

/**
 * Removes emoji and pictographic characters from a reply so the no-emoji rule
 * is enforced deterministically instead of relying on the prompt alone.
 */
export function stripEmoji(text: string): string {
	if (!text) return text;
	return text.replace(EMOJI_REGEX, "");
}

/** Normalizes whitespace and strips direct @-mentions of the bot username. */
export function cleanUserText(
	text: string | null,
	botUsernameOverride?: string,
): string {
	if (!text) return "";
	const handle = botUsernameOverride?.trim().replace(/^@/, "");
	if (!handle) {
		return text.replace(/\s+/g, " ").trim();
	}
	const escapedHandle = handle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const regex = new RegExp(`(^|\\s)@${escapedHandle}\\b`, "gi");
	return text.replace(regex, " ").replace(/\s+/g, " ").trim();
}

/** Placeholder shown in prompts for messages whose content is media only. */
export function resolveMessageFallback(msg: MessageRow): string {
	if (msg.photo_file_id) return "[Photo]";
	if (msg.document_file_id) {
		return `[Document: ${msg.document_file_name || "file"}]`;
	}
	return "[Media]";
}

const TURKISH_FOLD_MAP: Record<string, string> = {
	ı: "i",
	İ: "i",
	I: "i",
	ş: "s",
	Ş: "s",
	ğ: "g",
	Ğ: "g",
	ü: "u",
	Ü: "u",
	ö: "o",
	Ö: "o",
	ç: "c",
	Ç: "c",
};

/**
 * Folds Turkish letters and Unicode diacritics into lowercase ASCII-friendly
 * text for consistent FTS5 indexing and querying (e.g. "hatırla" <-> "hatirla").
 */
export function foldTurkishText(text: string): string {
	if (!text) return "";
	return text
		.replace(/[ıİIşŞğĞüÜöÖçÇ]/g, (ch) => TURKISH_FOLD_MAP[ch] ?? ch)
		.toLowerCase()
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "");
}

// Ordered longest-first so compound Turkish inflectional suffixes (e.g.
// "-sindan", "-lerden", "-larim") strip cleanly before shorter endings.
const TURKISH_SUFFIXES = [
	"sindan",
	"sinden",
	"larindan",
	"lerinden",
	"larimiz",
	"lerimiz",
	"lardan",
	"lerden",
	"sinda",
	"sinde",
	"larim",
	"lerim",
	"larin",
	"lerin",
	"ndan",
	"nden",
	"inda",
	"inde",
	"unda",
	"unde",
	"sini",
	"sinu",
	"lari",
	"leri",
	"dan",
	"den",
	"tan",
	"ten",
	"lar",
	"ler",
	"nda",
	"nde",
	"nin",
	"nun",
	"yla",
	"yle",
	"dir",
	"tir",
	"lik",
	"luk",
	"da",
	"de",
	"ta",
	"te",
	"ya",
	"ye",
	"in",
	"un",
	"im",
	"um",
	"si",
	"su",
	"ni",
	"nu",
	"la",
	"le",
	"di",
	"ti",
];

/**
 * Best-effort lightweight stemmer for Turkish-folded ASCII tokens, used as an
 * additive FTS5 prefix fallback (never replaces the original token).
 */
export function stripTurkishSuffix(foldedToken: string): string | null {
	if (foldedToken.length < 6) return null;
	for (const suffix of TURKISH_SUFFIXES) {
		if (
			foldedToken.endsWith(suffix) &&
			foldedToken.length - suffix.length >= 4
		) {
			return foldedToken.slice(0, foldedToken.length - suffix.length);
		}
	}
	return null;
}

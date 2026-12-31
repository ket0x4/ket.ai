export const PORT = Number(process.env.SANDBOX_PORT || 8080);
export const MAX_TIMEOUT_MS = 300_000; // 5 minutes
export const DEFAULT_TIMEOUT_MS = 45_000;
export const MAX_OUTPUT_BYTES = 256 * 1024; // 256 KB per stream
export const TRUNCATED_SUFFIX =
	"\n\n[... output truncated due to 256KB limit ...]";
export const MAX_ARTIFACT_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB (Telegram bot limit)
export const MAX_ARTIFACTS_COUNT = 5;
export const MAX_ARTIFACT_SCAN_DEPTH = 3;
export const MAX_SESSION_DIR_BYTES = 1024 * 1024 * 1024; // 1 GB
export const SESSION_IDLE_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
export const KERNEL_MAX_CONCURRENT = 4;
export const KERNEL_IDLE_TTL_MS = 15 * 60 * 1000; // 15 minutes
export const SANDBOX_BASE_DIR = process.env.SANDBOX_BASE_DIR || "/tmp/sandboxes";
export const SAFE_SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const SANDBOX_AUTH_TOKEN = (process.env.SANDBOX_AUTH_TOKEN || "").trim();

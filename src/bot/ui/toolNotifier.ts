import type { Context } from "grammy";
import type { AgentEventHandler } from "../../agent/events";
import type { ToolProgressUpdate } from "../../agent/types";
import logger from "../../utils/logger";
import { stripEmoji } from "../../utils/text";

export interface ToolNotifier {
	onEvent: AgentEventHandler;
	cleanup: () => Promise<void>;
	getStatusMessageId: () => number | undefined;
	markCleanedWithoutDeletion: () => void;
}

function normalizeLanguageName(raw?: unknown): string {
	if (typeof raw !== "string") return "script";
	const lower = raw.toLowerCase();
	if (lower === "python") return "Python";
	if (lower === "typescript") return "TypeScript";
	if (lower === "javascript") return "JavaScript";
	if (lower === "bash" || lower === "sh") return "Bash";
	return raw;
}

function resolveExecuteCodeMessage(args: Record<string, unknown>): string {
	const packages = Array.isArray(args.packages)
		? (args.packages as string[])
		: [];
	const lang = normalizeLanguageName(args.language);
	const filename =
		typeof args.filename === "string" ? ` (${args.filename})` : "";
	if (packages.length > 0) {
		const pkgList = packages.slice(0, 3).join(", ");
		const suffix = packages.length > 3 ? "..." : "";
		return `📦 Installing dependencies (${pkgList}${suffix}) & running ${lang}${filename}...`;
	}
	return `⚡ Executing ${lang} script${filename} in sandbox...`;
}

function resolveToolStatusMessage(
	toolName: string,
	args: Record<string, unknown> = {},
): string {
	if (toolName === "execute_code") {
		return resolveExecuteCodeMessage(args);
	}

	if (toolName === "execute_bash") {
		const cmd = typeof args.command === "string" ? args.command.trim() : "";
		const shortCmd = cmd.length > 35 ? `${cmd.slice(0, 32)}...` : cmd;
		return `💻 Executing Bash command (${shortCmd || "terminal"})...`;
	}

	const filename = typeof args.filename === "string" ? args.filename : "file";
	switch (toolName) {
		case "fetch_url":
			return `🌐 Fetching ${typeof args.url === "string" ? args.url.slice(0, 45) : "web page"}...`;
		case "save_memory":
			return "Saving memory...";
		case "search_workspace":
			return `🔎 Searching workspace for "${typeof args.query === "string" ? args.query.slice(0, 30) : "..."}"...`;
		case "edit_workspace_file":
			return `✏️ Editing workspace file (${filename})...`;
		case "read_workspace_file":
			return `📄 Reading workspace file (${filename})...`;
		case "write_workspace_file":
			return `✏️ Writing workspace file (${filename})...`;
		case "send_workspace_file":
			return `📤 Preparing and sending file (${filename})...`;
		case "list_workspace_files":
			return "📁 Scanning session workspace files...";
		case "reset_workspace":
			return "🧹 Cleaning and resetting session workspace...";
		default:
			return `Spawning subagent for (${toolName})...`;
	}
}

function extractRecentStdoutSnippet(fullStdout?: string, maxLines = 3): string {
	if (!fullStdout) return "";
	const lines = fullStdout
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (lines.length === 0) return "";
	const recent = lines.slice(-maxLines);
	return recent
		.map((l) => `> ${l.length > 70 ? `${l.slice(0, 67)}...` : l}`)
		.join("\n");
}

function formatStreamPreview(accumulated: string): string | null {
	const preview = stripEmoji(
		accumulated.replace(/<think>[\s\S]*?(?:<\/think>|$)/gi, ""),
	).trim();
	if (preview.length < 24) return null;
	return preview.length > 3900 ? `${preview.slice(0, 3900)}...` : preview;
}

const EDIT_THROTTLE_MS = 3500;
const MIN_STREAM_DELTA_CHARS = 80;

function extractRetryAfterMs(err: unknown): number | null {
	const rec = err as {
		error_code?: number;
		parameters?: { retry_after?: number };
	};
	if (rec?.error_code === 429) {
		const sec = rec.parameters?.retry_after;
		return (typeof sec === "number" && sec > 0 ? sec + 1 : 10) * 1000;
	}
	return null;
}

export function createToolNotifier(
	ctx: Context,
	replyToMessageId?: number,
	logPrefix: string = "[Chat]",
): ToolNotifier {
	let statusMessageId: number | undefined;
	let currentBaseStatus = "";
	let currentStdout = "";
	let lastEditTime = 0;
	let lastRenderedLength = 0;
	let rateLimitedUntil = 0;
	let throttleTimer: ReturnType<typeof setTimeout> | null = null;
	let latestRenderedText = "";
	let isCleanedUp = false;

	const flushEdit = async () => {
		if (isCleanedUp || !statusMessageId || !ctx.chat || !latestRenderedText) {
			return;
		}
		if (Date.now() < rateLimitedUntil) return;
		const textToSend = latestRenderedText;
		lastEditTime = Date.now();
		lastRenderedLength = textToSend.length;
		try {
			await ctx.api.editMessageText(ctx.chat.id, statusMessageId, textToSend);
		} catch (e) {
			const retryMs = extractRetryAfterMs(e);
			if (retryMs !== null) {
				rateLimitedUntil = Date.now() + retryMs;
				logger.warn(
					`${logPrefix} Telegram 429 on status edit; pausing edits for ${Math.round(retryMs / 1000)}s.`,
				);
			} else {
				logger.debug(`${logPrefix} Failed to edit status message:`, e);
			}
		}
	};

	const queueUpdate = (newText: string, force = false) => {
		if (isCleanedUp || Date.now() < rateLimitedUntil) return;
		if (
			!force &&
			statusMessageId &&
			Math.abs(newText.length - lastRenderedLength) < MIN_STREAM_DELTA_CHARS
		) {
			latestRenderedText = newText;
			return;
		}
		latestRenderedText = newText;
		const now = Date.now();
		const elapsed = now - lastEditTime;

		if (elapsed >= EDIT_THROTTLE_MS) {
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			void flushEdit();
		} else if (!throttleTimer) {
			throttleTimer = setTimeout(() => {
				throttleTimer = null;
				void flushEdit();
			}, EDIT_THROTTLE_MS - elapsed);
		}
	};

	const handleToolCall = async (
		toolName: string,
		args: Record<string, unknown>,
		step: number,
	): Promise<void> => {
		if (isCleanedUp) return;
		const baseMsg = resolveToolStatusMessage(toolName, args);
		const stepPrefix = step > 0 ? `[Step ${step}] ` : "";
		currentBaseStatus = `${stepPrefix}${baseMsg}`;
		currentStdout = "";

		if (statusMessageId && ctx.chat) {
			logger.info(
				`${logPrefix} Updating tool status notification: "${currentBaseStatus}"`,
			);
			queueUpdate(currentBaseStatus, true);
			return;
		}

		logger.info(
			`${logPrefix} Sending tool status notification: "${currentBaseStatus}"`,
		);

		const sentMsg = await ctx
			.reply(
				currentBaseStatus,
				replyToMessageId
					? { reply_to_message_id: replyToMessageId }
					: undefined,
			)
			.catch((e) => {
				logger.warn(`${logPrefix} Failed to send status message:`, e);
				return null;
			});

		if (sentMsg) {
			statusMessageId = sentMsg.message_id;
			lastEditTime = Date.now();
		}
	};

	const handleToolProgress = async (
		progress: ToolProgressUpdate,
	): Promise<void> => {
		if (isCleanedUp) return;
		if (progress.statusText) {
			currentBaseStatus = `⚡ ${progress.statusText}`;
		}
		if (progress.fullStdout) {
			currentStdout = progress.fullStdout;
		}

		const snippet = extractRecentStdoutSnippet(currentStdout);
		const fullMessage = snippet
			? `${currentBaseStatus}\n────────────────────────\n${snippet}`
			: currentBaseStatus;

		queueUpdate(fullMessage);
	};

	let isSendingInitialStream = false;

	const handleTextDelta = async (accumulated: string): Promise<void> => {
		if (isCleanedUp) return;
		const rendered = formatStreamPreview(accumulated);
		if (!rendered) return;

		if (statusMessageId) {
			queueUpdate(rendered);
			return;
		}
		if (isSendingInitialStream) return;
		isSendingInitialStream = true;
		try {
			const sentMsg = await ctx
				.reply(
					rendered,
					replyToMessageId
						? { reply_to_message_id: replyToMessageId }
						: undefined,
				)
				.catch(() => null);
			if (sentMsg && !isCleanedUp) {
				statusMessageId = sentMsg.message_id;
				lastEditTime = Date.now();
			}
		} finally {
			isSendingInitialStream = false;
		}
	};

	return {
		onEvent: async (event) => {
			if (event.type === "tool-call") {
				await handleToolCall(event.toolName, event.args, event.step);
			} else if (event.type === "tool-progress") {
				await handleToolProgress(event.progress);
			} else if (event.type === "text-delta") {
				await handleTextDelta(event.text);
			}
			// "media-generated" events are handled by the caller (artifact delivery).
		},
		getStatusMessageId: () => statusMessageId,
		markCleanedWithoutDeletion: () => {
			isCleanedUp = true;
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			statusMessageId = undefined;
		},
		cleanup: async () => {
			isCleanedUp = true;
			if (throttleTimer) {
				clearTimeout(throttleTimer);
				throttleTimer = null;
			}
			if (statusMessageId && ctx.chat) {
				await ctx.api.deleteMessage(ctx.chat.id, statusMessageId).catch((e) => {
					logger.warn(`${logPrefix} Failed to delete status message:`, e);
				});
				statusMessageId = undefined;
			}
		},
	};
}

import type { Context } from "grammy";
import type { AgentEventHandler } from "../../agent/events";
import type { ToolProgressUpdate } from "../../agent/types";
import { CONFIG } from "../../config";
import logger from "../../utils/logger";
import { escapeHtml, getTelegramRetryAfterMs } from "../../utils/message";

export interface ToolNotifier {
	onEvent: AgentEventHandler;
	/** Shows a plain phase line, creating the status message if needed. */
	setPhase: (text: string) => Promise<void>;
	getStatusMessageId: () => number | undefined;
	/** Milliseconds since the status message was first sent (0 if none). */
	getStatusAgeMs: () => number;
	/** Stops further edits, waits for any in-flight edit, and forgets the message without deleting it. */
	release: () => Promise<number | undefined>;
	/** Stops further edits and deletes the status message. */
	cleanup: () => Promise<void>;
}

function truncate(text: string, max: number): string {
	return text.length > max ? `${text.slice(0, max - 1)}…` : text;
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
		const suffix = packages.length > 3 ? ", …" : "";
		return `Installing ${pkgList}${suffix} and running ${lang}${filename}…`;
	}
	return `Running ${lang}${filename}…`;
}

function str(value: unknown, max: number): string {
	return typeof value === "string" && value.trim()
		? truncate(value.trim(), max)
		: "";
}

function resolveToolStatusMessage(
	toolName: string,
	args: Record<string, unknown> = {},
): string {
	const filename = str(args.filename, 40) || "file";
	switch (toolName) {
		case "execute_code":
			return resolveExecuteCodeMessage(args);
		case "execute_bash": {
			const cmd = str(args.command, 40);
			return cmd ? `Running: ${cmd}` : "Running a shell command…";
		}
		case "web_search": {
			const q = str(args.query, 40);
			return q ? `Searching the web for "${q}"…` : "Searching the web…";
		}
		case "fetch_url": {
			const url = str(args.url, 50);
			return url ? `Reading ${url}…` : "Reading a web page…";
		}
		case "save_memory":
			return "Saving a memory…";
		case "search_memory":
			return "Searching memory…";
		case "get_person_profile":
			return "Looking up a profile…";
		case "search_chat_history":
			return "Searching chat history…";
		case "update_plan":
			return "Planning…";
		case "search_workspace": {
			const q = str(args.query, 30);
			return q ? `Searching files for "${q}"…` : "Searching files…";
		}
		case "edit_workspace_file":
			return `Editing ${filename}…`;
		case "read_workspace_file":
			return `Reading ${filename}…`;
		case "write_workspace_file":
			return `Writing ${filename}…`;
		case "send_workspace_file":
			return `Sending ${filename}…`;
		case "list_workspace_files":
			return "Listing files…";
		case "reset_workspace":
			return "Resetting the workspace…";
		default:
			return `Using ${toolName}…`;
	}
}

const STDOUT_MAX_LINES = 15;
const STDOUT_MAX_CHARS = 1500;

function renderStdout(fullStdout: string): string {
	const lines = fullStdout
		.split("\n")
		.map((l) => l.trimEnd())
		.filter((l) => l.trim())
		.slice(-STDOUT_MAX_LINES)
		.map((l) => truncate(l, 120));
	let text = lines.join("\n");
	if (text.length > STDOUT_MAX_CHARS) text = text.slice(-STDOUT_MAX_CHARS);
	return text;
}

function renderStatusHtml(base: string, stdout: string): string {
	const head = escapeHtml(base);
	const out = stdout ? renderStdout(stdout) : "";
	return out
		? `${head}\n<blockquote expandable>${escapeHtml(out)}</blockquote>`
		: head;
}

const EDIT_THROTTLE_MS = 3500;

export function createToolNotifier(
	ctx: Context,
	replyToMessageId?: number,
	logPrefix: string = "[Chat]",
	queued?: { messageId: number; createdAt: number },
): ToolNotifier {
	let statusMessageId: number | undefined;
	let statusCreatedAt = 0;
	let sendingStatus: Promise<void> | null = null;
	let currentBaseStatus = "";
	let currentStdout = "";
	let lastEditTime = 0;
	let rateLimitedUntil = 0;
	let throttleTimer: ReturnType<typeof setTimeout> | null = null;
	let inFlightEdit: Promise<void> | null = null;
	let latestRenderedHtml = "";
	let lastSentHtml = "";
	let isCleanedUp = false;

	const flushEdit = async () => {
		if (isCleanedUp || !statusMessageId || !ctx.chat || !latestRenderedHtml) {
			return;
		}
		if (Date.now() < rateLimitedUntil) return;
		const htmlToSend = latestRenderedHtml;
		if (htmlToSend === lastSentHtml) return;
		lastEditTime = Date.now();
		const chatId = ctx.chat.id;
		const messageId = statusMessageId;
		const edit = (async () => {
			try {
				await ctx.api.editMessageText(chatId, messageId, htmlToSend, {
					parse_mode: "HTML",
					link_preview_options: { is_disabled: true },
				});
				lastSentHtml = htmlToSend;
			} catch (e) {
				const retryMs = getTelegramRetryAfterMs(e, 10);
				if (retryMs !== null) {
					rateLimitedUntil = Date.now() + retryMs;
					logger.warn(
						`${logPrefix} Telegram 429 on status edit; pausing edits for ${Math.round(retryMs / 1000)}s.`,
					);
				} else {
					logger.debug(`${logPrefix} Failed to edit status message:`, e);
				}
			}
		})();
		inFlightEdit = edit;
		await edit;
		if (inFlightEdit === edit) inFlightEdit = null;
	};

	const queueUpdate = (html: string) => {
		if (isCleanedUp) return;
		latestRenderedHtml = html;
		if (Date.now() < rateLimitedUntil) return;
		const elapsed = Date.now() - lastEditTime;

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

	const showStatus = async (): Promise<void> => {
		if (isCleanedUp) return;
		const html = renderStatusHtml(currentBaseStatus, currentStdout);

		if (sendingStatus) await sendingStatus;
		if (isCleanedUp) return;
		if (statusMessageId) {
			queueUpdate(html);
			return;
		}

		logger.info(`${logPrefix} Sending status message: "${currentBaseStatus}"`);
		sendingStatus = (async () => {
			const sentMsg = await ctx
				.reply(html, {
					parse_mode: "HTML",
					link_preview_options: { is_disabled: true },
					...(replyToMessageId
						? {
								reply_parameters: {
									message_id: replyToMessageId,
									allow_sending_without_reply: true,
								},
							}
						: {}),
				})
				.catch((e) => {
					logger.warn(`${logPrefix} Failed to send status message:`, e);
					return null;
				});
			if (!sentMsg) return;
			if (isCleanedUp) {
				// Cleaned up while the send was in flight: don't leave it behind.
				await ctx.api
					.deleteMessage(sentMsg.chat.id, sentMsg.message_id)
					.catch(() => {});
				return;
			}
			statusMessageId = sentMsg.message_id;
			statusCreatedAt = Date.now();
			lastEditTime = Date.now();
			lastSentHtml = html;
			latestRenderedHtml = html;
		})();
		await sendingStatus;
		sendingStatus = null;
	};

	const handleToolProgress = (progress: ToolProgressUpdate) => {
		if (isCleanedUp) return;
		if (progress.statusText) currentBaseStatus = progress.statusText;
		if (progress.fullStdout) currentStdout = progress.fullStdout;
		if (statusMessageId) {
			queueUpdate(renderStatusHtml(currentBaseStatus, currentStdout));
		}
	};

	const stopEdits = async () => {
		isCleanedUp = true;
		if (throttleTimer) {
			clearTimeout(throttleTimer);
			throttleTimer = null;
		}
		if (sendingStatus) await sendingStatus;
		if (inFlightEdit) await inFlightEdit;
	};

	const notifier: ToolNotifier = {
		onEvent: async (event) => {
			if (event.type === "tool-call") {
				currentBaseStatus = resolveToolStatusMessage(
					event.toolName,
					event.args,
				);
				currentStdout = "";
				await showStatus();
			} else if (event.type === "tool-progress") {
				handleToolProgress(event.progress);
			}
			// "media-generated" events are handled by the caller (artifact delivery).
		},
		setPhase: async (text) => {
			currentBaseStatus = text;
			currentStdout = "";
			await showStatus();
		},
		getStatusMessageId: () => statusMessageId,
		getStatusAgeMs: () =>
			statusMessageId && statusCreatedAt ? Date.now() - statusCreatedAt : 0,
		release: async () => {
			await stopEdits();
			const id = statusMessageId;
			statusMessageId = undefined;
			return id;
		},
		cleanup: async () => {
			await stopEdits();
			if (statusMessageId && ctx.chat) {
				await ctx.api.deleteMessage(ctx.chat.id, statusMessageId).catch((e) => {
					logger.warn(`${logPrefix} Failed to delete status message:`, e);
				});
			}
			statusMessageId = undefined;
		},
	};

	if (queued) {
		// Our turn has started: the "queued" note becomes the status message.
		statusMessageId = queued.messageId;
		statusCreatedAt = queued.createdAt;
		currentBaseStatus = CONFIG.MESSAGES.working_note;
		queueUpdate(renderStatusHtml(currentBaseStatus, ""));
	}
	return notifier;
}

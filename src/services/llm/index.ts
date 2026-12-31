import { runAgentLoop, toolRegistry } from "../../agent";
import { CONFIG } from "../../config";
import type { MessageRow } from "../../db/repository";
import { Repository } from "../../db/repository";
import type { ChatParticipantRow } from "../../db/repository/types";
import logger from "../../utils/logger";
import { foldTurkishText } from "../../utils/text";
import { getRelevantMemories, type RetrievedMemory } from "../memory";
import {
	buildConversationalContextSections,
	buildConversationalMessages,
	resolveLastMessageText,
	resolveMediaFallbacks,
	shouldEnableToolsForTurn,
} from "./messages";
import { getSystemInstruction } from "./prompt";
import { parseAndProcessReply } from "./replyParser";
import { ensureTopicSummary, summarizeTopic } from "./topicSummary";
import type { GenerateReplyOptions, GenerateResponseOptions } from "./types";

export type { GeneratedMediaArtifact } from "../../agent/index";
export type { ReplyContextInfo, TargetMessageInfo } from "./types";

function resolveGenerationFailure(
	error: unknown,
	traceId: string,
	signal: AbortSignal | undefined,
	fallbackError: string,
): string {
	if (signal?.aborted) {
		logger.info(
			`[LLM:${traceId}] Generation aborted (timeout or /stop); suppressing reply.`,
		);
		return "";
	}
	logger.error(`Error in LLM generateResponse [${traceId}]:`, error);
	return fallbackError;
}

function resolveMaxOutputTokens(isAgentic: boolean): number {
	return isAgentic ? 4096 : 2048;
}

function detectMentionedUserIds(
	text: string,
	participants: ChatParticipantRow[],
	senderUserId?: number,
): number[] {
	const folded = foldTurkishText(text);
	if (!folded || participants.length === 0) return [];
	const lower = text.toLowerCase();
	const matched: number[] = [];

	for (const p of participants) {
		if (p.user_id <= 0 || p.user_id === senderUserId) continue;
		const handle = p.username?.toLowerCase();
		if (handle && handle.length >= 2 && lower.includes(`@${handle}`)) {
			matched.push(p.user_id);
			continue;
		}
		const name = p.first_name ? foldTurkishText(p.first_name) : "";
		if (name.length >= 3 && folded.includes(name)) {
			matched.push(p.user_id);
		}
	}
	return matched.slice(0, 3);
}

async function loadContextMemories(
	chatIdStr: string,
	history: MessageRow[],
	topicSummary: string | null,
	options: GenerateResponseOptions,
	lastMessageText: string,
	targetUserId?: number,
	mentionedUserIds?: number[],
): Promise<RetrievedMemory[]> {
	if (!chatIdStr) return [];
	const queryForMemory = options.isSpontaneous
		? topicSummary || "General chat"
		: lastMessageText;
	return await getRelevantMemories(chatIdStr, queryForMemory, {
		activeTopic: topicSummary || undefined,
		history,
		replyToText: options.targetMessage?.replyTo?.text,
		senderUserId: targetUserId,
		mentionedUserIds,
	});
}

function resolveChatPersona(
	chatIdStr: string,
	overridePrompt?: string,
): { personaPrompt?: string; activePersonaId: string } {
	if (overridePrompt !== undefined || !chatIdStr) {
		return { personaPrompt: overridePrompt, activePersonaId: "default" };
	}
	const activePersona = Repository.getActivePersonaForChat(chatIdStr);
	return {
		personaPrompt: activePersona?.prompt,
		activePersonaId: activePersona?.id || "default",
	};
}

function resolveTargetSpeaker(
	options: GenerateResponseOptions,
	lastMsg: MessageRow | undefined,
): { targetUserId?: number; targetUserName?: string } {
	const isHumanLast = Boolean(lastMsg && !lastMsg.is_bot_reply);
	return {
		targetUserId:
			options.targetMessage?.userId ??
			(isHumanLast ? lastMsg?.user_id : undefined),
		targetUserName:
			options.targetMessage?.userName ??
			(isHumanLast ? (lastMsg?.first_name ?? undefined) : undefined),
	};
}

function checkDailyTokenBudget(
	chatIdStr: string,
	traceId: string,
	isSpontaneous?: boolean,
): string | null {
	if (!chatIdStr || CONFIG.DAILY_TOKEN_LIMIT_PER_CHAT <= 0) return null;
	const now = new Date();
	const utcMidnight = Math.floor(
		Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) / 1000,
	);
	const usedToday = Repository.getChatTokensUsedSince(chatIdStr, utcMidnight);
	if (usedToday < CONFIG.DAILY_TOKEN_LIMIT_PER_CHAT) return null;
	logger.warn(
		`[LLM:${traceId}] Chat ${chatIdStr} exceeded daily token limit (${usedToday}/${CONFIG.DAILY_TOKEN_LIMIT_PER_CHAT}).`,
	);
	return isSpontaneous
		? ""
		: "Daily token limit reached for this chat. Try again tomorrow.";
}

async function generateResponse(
	history: MessageRow[],
	topicSummary: string | null,
	options: GenerateResponseOptions,
): Promise<string> {
	const traceId =
		options.traceId ||
		`trace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
	try {
		if (history.length === 0) {
			logger.warn(
				`[LLM:${traceId}] generateResponse called with empty history. Returning fallback.`,
			);
			return options.fallbackEmpty;
		}
		const chatIdStr = options.chatId || history[0]?.chat_id?.toString() || "";
		const budgetExceededReply = checkDailyTokenBudget(
			chatIdStr,
			traceId,
			options.isSpontaneous,
		);
		if (budgetExceededReply !== null) {
			return budgetExceededReply;
		}
		const lastMsg = history[history.length - 1];
		const lastMessageText = resolveLastMessageText(
			lastMsg,
			options.mediaFallbackText,
		);

		const { personaPrompt, activePersonaId } = resolveChatPersona(
			chatIdStr,
			options.personaPrompt,
		);
		const { targetUserId, targetUserName } = resolveTargetSpeaker(
			options,
			lastMsg,
		);

		const chatMeta = chatIdStr ? Repository.getChat(chatIdStr) : null;
		const participants = chatIdStr
			? Repository.getChatParticipants(chatIdStr, 15)
			: [];
		const mentionedUserIds = detectMentionedUserIds(
			lastMessageText,
			participants,
			targetUserId,
		);

		const memories = await loadContextMemories(
			chatIdStr,
			history,
			topicSummary,
			options,
			lastMessageText,
			targetUserId,
			mentionedUserIds,
		);

		const enableTools = shouldEnableToolsForTurn(options);
		const contextSections = buildConversationalContextSections(
			history,
			topicSummary,
			options,
			memories,
			targetUserId,
			{ chatTitle: chatMeta?.title, participants },
		);
		const messages = buildConversationalMessages(
			history,
			options,
			contextSections,
		);

		const declarations = enableTools
			? toolRegistry.getFunctionDeclarations()
			: [];
		const isAgentic = declarations.length > 0;
		const agentConfig = {
			systemInstruction: getSystemInstruction(
				personaPrompt,
				isAgentic ? declarations.map((t) => t.name) : undefined,
			),
			maxOutputTokens: resolveMaxOutputTokens(isAgentic),
			tools: isAgentic ? declarations : undefined,
			promptCacheKey: chatIdStr
				? `ket:${chatIdStr}:${activePersonaId}:${isAgentic ? "tools" : "plain"}`
				: undefined,
		};

		const responseText = await runAgentLoop(messages, agentConfig, {
			chatId: chatIdStr,
			sessionId: chatIdStr,
			userId: targetUserId,
			userName: targetUserName,
			traceId,
			onEvent: options.onEvent,
			signal: options.signal,
		});

		return parseAndProcessReply(responseText, traceId);
	} catch (error) {
		return resolveGenerationFailure(
			error,
			traceId,
			options.signal,
			options.fallbackError,
		);
	}
}

export const LlmService = {
	generateReply(options: GenerateReplyOptions): Promise<string> {
		const {
			history,
			topicSummary,
			isSpontaneous = false,
			chatId,
			media,
			document,
			targetMessage,
			onEvent,
			signal,
		} = options;
		const effectiveMedia = media || document?.mediaPayload;
		const fallbacks = resolveMediaFallbacks(document, effectiveMedia);

		return generateResponse(history, topicSummary, {
			chatId,
			isSpontaneous,
			media: effectiveMedia,
			document,
			instruction: fallbacks.instruction,
			fallbackEmpty: fallbacks.fallbackEmpty,
			fallbackError: fallbacks.fallbackError,
			mediaFallbackText: fallbacks.mediaFallbackText,
			onEvent,
			signal,
			targetMessage,
		});
	},

	ensureTopicSummary,

	summarizeTopic,
};

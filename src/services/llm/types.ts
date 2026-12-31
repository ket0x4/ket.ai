import type { AgentEventHandler } from "../../agent/events";
import type { RawFunctionCall } from "../../agent/functionCalls";
import type { FunctionDeclaration } from "../../agent/types";
import type { MessageRow, TokenCallType } from "../../db/repository";
import type { PreparedDocumentContext } from "../perception/documentPerception";
import type { ModelTier } from "./modelRouter";

export interface LlmUsage {
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	totalTokens: number;
}

export interface LlmUsageContext {
	chatId?: string;
	userId?: number;
	callType?: TokenCallType;
}

export interface MediaPayload {
	buffer: Buffer;
	mimeType: string;
}

export interface ChatMessage {
	role: "system" | "user" | "assistant" | "tool";
	content?: string | null;
	toolCalls?: RawFunctionCall[];
	toolCallId?: string;
	toolName?: string;
	media?: MediaPayload | MediaPayload[];
}

export interface LlmChatOptions {
	tools?: FunctionDeclaration[];
	toolChoice?: "auto" | "none";
	maxTokens?: number;
	signal?: AbortSignal;
	responseFormat?: "text" | "json";
	jsonSchema?: Record<string, unknown>;
	systemInstruction?: string;
	promptCacheKey?: string;
	usageContext?: LlmUsageContext;
	/** Logical routing tier (defaults to "primary"). */
	tier?: ModelTier;
	/** Do not retry text-only when the model rejects image inputs (e.g. image captioning). */
	skipVisionFallback?: boolean;
}

export interface LlmChatResult {
	text: string;
	toolCalls: RawFunctionCall[];
	/** Raw provider response fragments, kept for finish-reason inspection. */
	choices?: unknown[];
	usage?: LlmUsage;
}

export interface LlmProvider {
	readonly name: "openai";
	/** Single-turn or agent-step model call with optional tool use. */
	chat(
		messages: ChatMessage[],
		options?: LlmChatOptions,
	): Promise<LlmChatResult>;
	generateStructured<T>(
		prompt: string,
		schema: Record<string, unknown>,
		systemInstruction?: string,
		signal?: AbortSignal,
		usageContext?: LlmUsageContext,
		tier?: ModelTier,
	): Promise<T>;
}

export interface ReplyContextInfo {
	messageId: number;
	senderId?: number;
	senderName: string;
	senderUsername?: string;
	isBot: boolean;
	text: string;
}

export interface TargetMessageInfo {
	messageId: number;
	userId: number;
	userName: string;
	userUsername?: string;
	text: string;
	sentAt: number;
	replyTo?: ReplyContextInfo;
}

export interface GenerateReplyOptions {
	history: MessageRow[];
	topicSummary: string | null;
	isSpontaneous?: boolean;
	chatId?: string;
	media?: MediaPayload | MediaPayload[];
	document?: PreparedDocumentContext;
	targetMessage?: TargetMessageInfo;
	onEvent?: AgentEventHandler;
	signal?: AbortSignal;
}

/**
 * Everything the generation pipeline needs to know about the current turn.
 * Built by `LlmService.generateReply` from a `GenerateReplyOptions`.
 */
export interface GenerateResponseOptions {
	chatId?: string;
	isSpontaneous?: boolean;
	instruction?: string;
	personaPrompt?: string;
	media?: MediaPayload | MediaPayload[];
	document?: PreparedDocumentContext;
	fallbackEmpty: string;
	fallbackError: string;
	mediaFallbackText: string;
	traceId?: string;
	onEvent?: AgentEventHandler;
	signal?: AbortSignal;
	targetMessage?: TargetMessageInfo;
}

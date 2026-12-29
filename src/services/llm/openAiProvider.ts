import type OpenAI from "openai";
import { extractFunctionCalls } from "../../agent/functionCalls";
import type { FunctionDeclaration } from "../../agent/types";
import { CONFIG } from "../../config";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
import {
	currentModelSupportsVision,
	isVisionUnsupportedError,
	markCurrentModelNoVision,
} from "./capabilities";
import { getOpenAiClient } from "./client";
import { runApiCall } from "./middleware";
import { normalizeSchemaSafely, parseStructuredJson } from "./structuredJson";
import type {
	ChatMessage,
	LlmChatOptions,
	LlmChatResult,
	LlmProvider,
	LlmUsage,
	LlmUsageContext,
} from "./types";

function extractUsage(
	rawUsage?: OpenAI.Completions.CompletionUsage,
): LlmUsage | undefined {
	if (!rawUsage) return undefined;
	const promptTokens = rawUsage.prompt_tokens ?? 0;
	const completionTokens = rawUsage.completion_tokens ?? 0;
	const details = rawUsage.prompt_tokens_details as
		| { cached_tokens?: number }
		| undefined;
	const extra = rawUsage as unknown as { cache_read_input_tokens?: number };
	const cachedTokens =
		details?.cached_tokens ?? extra.cache_read_input_tokens ?? 0;
	const totalTokens = rawUsage.total_tokens ?? promptTokens + completionTokens;
	return { promptTokens, completionTokens, cachedTokens, totalTokens };
}

function recordUsage(
	usage: LlmUsage | undefined,
	usageContext?: LlmUsageContext,
	defaultCallType: "chat" | "structured" = "chat",
	durationMs?: number,
): void {
	if (!usage) return;
	const callType = usageContext?.callType ?? defaultCallType;
	const hitPct =
		usage.promptTokens > 0
			? Math.round((usage.cachedTokens / usage.promptTokens) * 100)
			: 0;
	const timing =
		typeof durationMs === "number" ? ` duration=${durationMs}ms` : "";
	logger.info(
		`[LLM Usage] model=${CONFIG.OPENAI_MODEL} type=${callType} prompt=${usage.promptTokens} cached=${usage.cachedTokens} (${hitPct}%) completion=${usage.completionTokens}${timing}`,
	);
	try {
		Repository.recordTokenUsage({
			chatId: usageContext?.chatId ?? null,
			userId: usageContext?.userId ?? null,
			model: CONFIG.OPENAI_MODEL,
			callType,
			promptTokens: usage.promptTokens,
			completionTokens: usage.completionTokens,
			cachedTokens: usage.cachedTokens,
		});
	} catch (err) {
		logger.warn("[LLM Usage] Failed to persist token usage:", err);
	}
}

const convertedToolCache = new WeakMap<
	FunctionDeclaration,
	OpenAI.Chat.Completions.ChatCompletionTool
>();

function convertTools(
	tools?: FunctionDeclaration[],
): OpenAI.Chat.Completions.ChatCompletionTool[] | undefined {
	if (!tools || tools.length === 0) return undefined;
	return tools.map((t) => {
		const cached = convertedToolCache.get(t);
		if (cached) return cached;
		const converted: OpenAI.Chat.Completions.ChatCompletionTool = {
			type: "function",
			function: {
				name: t.name,
				description: t.description,
				parameters: normalizeSchemaSafely(t.parameters) as Record<
					string,
					unknown
				>,
			},
		};
		convertedToolCache.set(t, converted);
		return converted;
	});
}

function convertOpenAiUserMessage(
	msg: ChatMessage,
	allowVision: boolean,
): OpenAI.Chat.Completions.ChatCompletionUserMessageParam {
	if (msg.media) {
		const isImage = msg.media.mimeType.toLowerCase().startsWith("image/");
		if (isImage && !allowVision) {
			const baseText = msg.content || "";
			return {
				role: "user",
				content: baseText
					? `${baseText}\n[Image attached, but current model does not support vision.]`
					: "[Image attached, but current model does not support vision.]",
			};
		}
		return {
			role: "user",
			content: [
				{ type: "text", text: msg.content || "" },
				{
					type: "image_url",
					image_url: {
						url: `data:${msg.media.mimeType};base64,${msg.media.buffer.toString("base64")}`,
					},
				},
			],
		};
	}
	return { role: "user", content: msg.content || "" };
}

function convertOpenAiAssistantMessage(
	msg: ChatMessage,
	msgIndex: number,
): OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam {
	const assistantMsg: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam =
		{
			role: "assistant",
			content: msg.content ?? null,
		};
	if (msg.toolCalls && msg.toolCalls.length > 0) {
		assistantMsg.tool_calls = msg.toolCalls.map((fc, idx) => ({
			id: fc.id || `call_${msgIndex}_${idx}`,
			type: "function",
			function: {
				name: fc.name,
				arguments: JSON.stringify(fc.args || {}),
			},
		}));
	}
	return assistantMsg;
}

function convertSingleMessage(
	msg: ChatMessage,
	hasSystemInstruction: boolean,
	msgIndex: number,
	allowVision: boolean,
): OpenAI.Chat.Completions.ChatCompletionMessageParam | null {
	switch (msg.role) {
		case "system":
			return hasSystemInstruction
				? null
				: { role: "system", content: msg.content || "" };
		case "user":
			return convertOpenAiUserMessage(msg, allowVision);
		case "assistant":
			return convertOpenAiAssistantMessage(msg, msgIndex);
		case "tool":
			return {
				role: "tool",
				tool_call_id: msg.toolCallId || "call_default",
				content: msg.content || "",
			};
	}
}

function canMergePlainMessages(
	prev: OpenAI.Chat.Completions.ChatCompletionMessageParam | undefined,
	next: OpenAI.Chat.Completions.ChatCompletionMessageParam,
): boolean {
	if (!prev || prev.role !== next.role) return false;
	if (prev.role === "user" && next.role === "user") {
		return typeof prev.content === "string" && typeof next.content === "string";
	}
	if (prev.role === "assistant" && next.role === "assistant") {
		return (
			!prev.tool_calls?.length &&
			!next.tool_calls?.length &&
			typeof prev.content === "string" &&
			typeof next.content === "string"
		);
	}
	return false;
}

function appendOrMergeMessage(
	out: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
	converted: OpenAI.Chat.Completions.ChatCompletionMessageParam,
): void {
	const hasUserMessage = out.some((m) => m.role === "user");
	if (converted.role === "assistant" && !hasUserMessage) {
		return;
	}

	const prev = out[out.length - 1];
	if (prev && canMergePlainMessages(prev, converted)) {
		prev.content = `${prev.content}\n\n${converted.content}`;
		return;
	}

	out.push(converted);
}

function convertMessages(
	messages: ChatMessage[],
	systemInstruction?: string,
	allowVision = true,
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
	const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

	if (systemInstruction) {
		out.push({ role: "system", content: systemInstruction });
	}

	const hasSystem = Boolean(systemInstruction);
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;
		const converted = convertSingleMessage(msg, hasSystem, i, allowVision);
		if (converted) {
			appendOrMergeMessage(out, converted);
		}
	}

	return out;
}

function buildChatParams(
	messages: ChatMessage[],
	options?: LlmChatOptions,
	allowVision = currentModelSupportsVision(),
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & {
	prompt_cache_key?: string;
} {
	const openAiMessages = convertMessages(
		messages,
		options?.systemInstruction,
		allowVision,
	);
	const tools = convertTools(options?.tools);
	const safeMaxTokens = Math.min(
		options?.maxTokens && options.maxTokens > 0 ? options.maxTokens : 2048,
		4096,
	);

	const params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & {
		prompt_cache_key?: string;
	} = {
		model: CONFIG.OPENAI_MODEL,
		messages: openAiMessages,
		max_tokens: safeMaxTokens,
	};

	if (tools) {
		params.tools = tools;
		params.tool_choice = options?.toolChoice ?? "auto";
	}
	if (CONFIG.ENABLE_PROMPT_CACHE_KEY && options?.promptCacheKey) {
		params.prompt_cache_key = options.promptCacheKey;
	}
	if (!tools && options?.responseFormat === "json") {
		params.response_format = { type: "json_object" };
	}
	return params;
}

class OpenAiProvider implements LlmProvider {
	readonly name = "openai" as const;

	async chat(
		messages: ChatMessage[],
		options?: LlmChatOptions,
	): Promise<LlmChatResult> {
		const client = getOpenAiClient();
		const startedAt = Date.now();
		const hasImageInput = messages.some((m) =>
			m.media?.mimeType.toLowerCase().startsWith("image/"),
		);
		const initialAllowVision = currentModelSupportsVision();
		if (hasImageInput && !initialAllowVision) {
			logger.debug(
				`[OpenAI] Stripping image input proactively for non-vision model '${CONFIG.OPENAI_MODEL}'.`,
			);
		}
		const params = buildChatParams(messages, options, initialAllowVision);

		let completion: OpenAI.Chat.Completions.ChatCompletion;
		try {
			completion = await runApiCall(
				() =>
					client.chat.completions.create(params, { signal: options?.signal }),
				{
					retries: 3,
					baseDelayMs: 500,
					delayGrowth: "exponential",
					logLabel: "OpenAI",
				},
			);
		} catch (err) {
			if (
				hasImageInput &&
				initialAllowVision &&
				isVisionUnsupportedError(err)
			) {
				markCurrentModelNoVision();
				if (options?.skipVisionFallback) {
					throw err;
				}
				logger.warn(
					`[OpenAI] Retrying chat request without image input for model '${CONFIG.OPENAI_MODEL}'.`,
				);
				const textOnlyParams = buildChatParams(messages, options, false);
				completion = await runApiCall(
					() =>
						client.chat.completions.create(textOnlyParams, {
							signal: options?.signal,
						}),
					{
						retries: 3,
						baseDelayMs: 500,
						delayGrowth: "exponential",
						logLabel: "OpenAI",
					},
				);
			} else {
				throw err;
			}
		}

		const choice = completion.choices[0];
		const text = choice?.message?.content?.trim() || "";
		const toolCalls = extractFunctionCalls({ choices: completion.choices });
		const usage = extractUsage(completion.usage);
		recordUsage(usage, options?.usageContext, "chat", Date.now() - startedAt);
		return { text, toolCalls, choices: completion.choices, usage };
	}

	async generateStructured<T>(
		prompt: string,
		schema?: Record<string, unknown>,
		systemInstruction?: string,
		signal?: AbortSignal,
		usageContext?: LlmUsageContext,
	): Promise<T> {
		const client = getOpenAiClient();

		const isArraySchema =
			schema &&
			typeof schema === "object" &&
			(schema.type === "ARRAY" ||
				(schema as { type?: string }).type === "array");

		let schemaDescription = "";
		if (schema && typeof schema === "object") {
			schemaDescription = `Schema: ${JSON.stringify(normalizeSchemaSafely(schema))}`;
		}

		const systemPrompt = [
			systemInstruction || "Return strictly valid JSON.",
			isArraySchema
				? "Return ONLY a raw JSON array matching the schema (no markdown)."
				: "Return ONLY a raw JSON object matching the schema (no markdown).",
			schemaDescription,
		]
			.filter(Boolean)
			.join("\n");

		const responseFormat:
			| OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming["response_format"]
			| undefined = isArraySchema ? undefined : { type: "json_object" };

		const startedAt = Date.now();
		const completion = await runApiCall(
			() =>
				client.chat.completions.create(
					{
						model: CONFIG.OPENAI_MODEL,
						messages: [
							{ role: "system", content: systemPrompt },
							{ role: "user", content: prompt },
						],
						...(responseFormat && { response_format: responseFormat }),
						max_tokens: 2048,
					},
					{ signal },
				),
			{
				retries: 3,
				baseDelayMs: 500,
				delayGrowth: "exponential",
				logLabel: "OpenAI",
			},
		);

		const usage = extractUsage(completion.usage);
		recordUsage(usage, usageContext, "structured", Date.now() - startedAt);
		const rawText = completion.choices[0]?.message?.content?.trim() || "";
		return parseStructuredJson<T>(rawText, Boolean(isArraySchema));
	}
}

export const openAiProvider = new OpenAiProvider();

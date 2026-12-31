import type OpenAI from "openai";
import { extractFunctionCalls } from "../../agent/functionCalls";
import type { FunctionDeclaration } from "../../agent/types";
import { CONFIG } from "../../config";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
import {
	isResponseFormatUnsupportedError,
	isStrictJsonSchemaUnsupportedError,
	isVisionUnsupportedError,
	markModelNoStrictJsonSchema,
	markModelNoVision,
	modelSupportsStrictJsonSchema,
	modelSupportsVision,
} from "./capabilities";
import { getOpenAiClient } from "./client";
import { runApiCall } from "./middleware";
import { type ModelTier, resolveModelForTier } from "./modelRouter";
import {
	buildStrictJsonSchema,
	normalizeSchemaSafely,
	parseStructuredJson,
} from "./structuredJson";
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
	model: string,
	tier: ModelTier,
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
		`[LLM Usage] model=${model} tier=${tier} type=${callType} prompt=${usage.promptTokens} cached=${usage.cachedTokens} (${hitPct}%) completion=${usage.completionTokens}${timing}`,
	);
	try {
		Repository.recordTokenUsage({
			chatId: usageContext?.chatId ?? null,
			userId: usageContext?.userId ?? null,
			model,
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
		const mediaItems = Array.isArray(msg.media) ? msg.media : [msg.media];
		const hasImage = mediaItems.some((m) =>
			m.mimeType.toLowerCase().startsWith("image/"),
		);
		if (hasImage && !allowVision) {
			const baseText = msg.content || "";
			const note =
				mediaItems.length > 1
					? `[${mediaItems.length} images attached, but current model does not support vision.]`
					: "[Image attached, but current model does not support vision.]";
			return {
				role: "user",
				content: baseText ? `${baseText}\n${note}` : note,
			};
		}
		return {
			role: "user",
			content: [
				{ type: "text", text: msg.content || "" },
				...mediaItems.map((m) => ({
					type: "image_url" as const,
					image_url: {
						url: `data:${m.mimeType};base64,${m.buffer.toString("base64")}`,
					},
				})),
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
	// Merge plain leading user message (e.g. <conversation_summary>) into a
	// following multimodal user message to avoid consecutive user turns.
	if (
		prev?.role === "user" &&
		typeof prev.content === "string" &&
		converted.role === "user" &&
		Array.isArray(converted.content)
	) {
		const textPart = converted.content.find((p) => p.type === "text");
		if (textPart && textPart.type === "text") {
			textPart.text = textPart.text
				? `${prev.content}\n\n${textPart.text}`
				: prev.content;
		} else {
			converted.content.unshift({ type: "text", text: prev.content });
		}
		out[out.length - 1] = converted;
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
	model: string,
	messages: ChatMessage[],
	options?: LlmChatOptions,
	allowVision = modelSupportsVision(model),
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
		model,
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

async function callStructuredFallback(
	client: OpenAI,
	model: string,
	prompt: string,
	schema: Record<string, unknown> | undefined,
	isArraySchema: boolean,
	systemInstruction: string | undefined,
	signal: AbortSignal | undefined,
	allowJsonObjectFormat = true,
): Promise<OpenAI.Chat.Completions.ChatCompletion> {
	const schemaDescription =
		schema && typeof schema === "object"
			? `Schema: ${JSON.stringify(normalizeSchemaSafely(schema))}`
			: "";
	const fallbackSystem = [
		systemInstruction || "Return strictly valid JSON.",
		isArraySchema
			? "Return ONLY a raw JSON array matching the schema (no markdown)."
			: "Return ONLY a raw JSON object matching the schema (no markdown).",
		schemaDescription,
	]
		.filter(Boolean)
		.join("\n");
	const fallbackFormat:
		| OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming["response_format"]
		| undefined =
		!isArraySchema && allowJsonObjectFormat
			? { type: "json_object" }
			: undefined;

	try {
		return await runApiCall(
			() =>
				client.chat.completions.create(
					{
						model,
						messages: [
							{ role: "system", content: fallbackSystem },
							{ role: "user", content: prompt },
						],
						...(fallbackFormat && { response_format: fallbackFormat }),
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
	} catch (err) {
		if (fallbackFormat && isResponseFormatUnsupportedError(err)) {
			logger.warn(
				`[OpenAI] Model '${model}' rejected json_object response_format; retrying with plain JSON prompt.`,
			);
			return callStructuredFallback(
				client,
				model,
				prompt,
				schema,
				isArraySchema,
				systemInstruction,
				signal,
				false,
			);
		}
		throw err;
	}
}

class OpenAiProvider implements LlmProvider {
	readonly name = "openai" as const;

	async chat(
		messages: ChatMessage[],
		options?: LlmChatOptions,
	): Promise<LlmChatResult> {
		const client = getOpenAiClient();
		const startedAt = Date.now();
		const resolved = resolveModelForTier(options?.tier ?? "primary");
		const hasImageInput = messages.some((m) => {
			if (!m.media) return false;
			const items = Array.isArray(m.media) ? m.media : [m.media];
			return items.some((item) =>
				item.mimeType.toLowerCase().startsWith("image/"),
			);
		});
		const initialAllowVision = modelSupportsVision(resolved.model);
		if (hasImageInput && !initialAllowVision) {
			logger.debug(
				`[OpenAI] Stripping image input proactively for non-vision model '${resolved.model}'.`,
			);
		}
		const params = buildChatParams(
			resolved.model,
			messages,
			options,
			initialAllowVision,
		);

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
				markModelNoVision(resolved.model);
				if (options?.skipVisionFallback) {
					throw err;
				}
				logger.warn(
					`[OpenAI] Retrying chat request without image input for model '${resolved.model}'.`,
				);
				const textOnlyParams = buildChatParams(
					resolved.model,
					messages,
					options,
					false,
				);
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
		recordUsage(
			usage,
			resolved.model,
			resolved.tier,
			options?.usageContext,
			"chat",
			Date.now() - startedAt,
		);
		return { text, toolCalls, choices: completion.choices, usage };
	}

	async generateStructured<T>(
		prompt: string,
		schema?: Record<string, unknown>,
		systemInstruction?: string,
		signal?: AbortSignal,
		usageContext?: LlmUsageContext,
		tier: ModelTier = "fast",
	): Promise<T> {
		const client = getOpenAiClient();
		const resolved = resolveModelForTier(tier);
		const startedAt = Date.now();

		const isArraySchema = Boolean(
			schema &&
				typeof schema === "object" &&
				(schema.type === "ARRAY" ||
					(schema as { type?: string }).type === "array"),
		);

		let completion: OpenAI.Chat.Completions.ChatCompletion;
		const tryStrict = Boolean(
			schema &&
				typeof schema === "object" &&
				modelSupportsStrictJsonSchema(resolved.model),
		);

		if (tryStrict && schema) {
			const strictSpec = buildStrictJsonSchema(schema);
			const strictSystem = [
				systemInstruction || "Return strictly valid JSON matching the schema.",
				strictSpec.wrappedArray
					? 'Return the list inside the root JSON object under the "items" array key.'
					: "",
			]
				.filter(Boolean)
				.join("\n");
			try {
				completion = await runApiCall(
					() =>
						client.chat.completions.create(
							{
								model: resolved.model,
								messages: [
									{ role: "system", content: strictSystem },
									{ role: "user", content: prompt },
								],
								response_format: {
									type: "json_schema",
									json_schema: {
										name: "structured_response",
										strict: true,
										schema: strictSpec.schema,
									},
								},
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
			} catch (err) {
				if (!isStrictJsonSchemaUnsupportedError(err)) throw err;
				markModelNoStrictJsonSchema(resolved.model);
				completion = await callStructuredFallback(
					client,
					resolved.model,
					prompt,
					schema,
					isArraySchema,
					systemInstruction,
					signal,
				);
			}
		} else {
			completion = await callStructuredFallback(
				client,
				resolved.model,
				prompt,
				schema,
				isArraySchema,
				systemInstruction,
				signal,
			);
		}

		const usage = extractUsage(completion.usage);
		recordUsage(
			usage,
			resolved.model,
			resolved.tier,
			usageContext,
			"structured",
			Date.now() - startedAt,
		);
		const rawText = completion.choices[0]?.message?.content?.trim() || "";
		return parseStructuredJson<T>(rawText, isArraySchema);
	}
}

export const openAiProvider = new OpenAiProvider();

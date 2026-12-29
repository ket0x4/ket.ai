import type OpenAI from "openai";
import { extractFunctionCalls } from "../../agent/functionCalls";
import type { FunctionDeclaration } from "../../agent/types";
import { CONFIG } from "../../config";
import { Repository } from "../../db/repository";
import logger from "../../utils/logger";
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
): void {
	if (!usage) return;
	const callType = usageContext?.callType ?? defaultCallType;
	const hitPct =
		usage.promptTokens > 0
			? Math.round((usage.cachedTokens / usage.promptTokens) * 100)
			: 0;
	logger.info(
		`[LLM Usage] model=${CONFIG.OPENAI_MODEL} type=${callType} prompt=${usage.promptTokens} cached=${usage.cachedTokens} (${hitPct}%) completion=${usage.completionTokens}`,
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
): OpenAI.Chat.Completions.ChatCompletionUserMessageParam {
	if (msg.media) {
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
): OpenAI.Chat.Completions.ChatCompletionMessageParam | null {
	switch (msg.role) {
		case "system":
			return hasSystemInstruction
				? null
				: { role: "system", content: msg.content || "" };
		case "user":
			return convertOpenAiUserMessage(msg);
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
): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
	const out: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [];

	if (systemInstruction) {
		out.push({ role: "system", content: systemInstruction });
	}

	const hasSystem = Boolean(systemInstruction);
	for (let i = 0; i < messages.length; i++) {
		const msg = messages[i];
		if (!msg) continue;
		const converted = convertSingleMessage(msg, hasSystem, i);
		if (converted) {
			appendOrMergeMessage(out, converted);
		}
	}

	return out;
}

interface StreamedToolCallAcc {
	id: string;
	name: string;
	arguments: string;
}

function accumulateStreamedToolCalls(
	toolCallAcc: Map<number, StreamedToolCallAcc>,
	deltas: OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta.ToolCall[],
): void {
	for (const tc of deltas) {
		const existing = toolCallAcc.get(tc.index) ?? {
			id: "",
			name: "",
			arguments: "",
		};
		if (tc.id) existing.id = tc.id;
		if (tc.function?.name) existing.name += tc.function.name;
		if (tc.function?.arguments) existing.arguments += tc.function.arguments;
		toolCallAcc.set(tc.index, existing);
	}
}

function finalizeStreamResult(
	accumulatedText: string,
	finishReason: string | null,
	toolCallAcc: Map<number, StreamedToolCallAcc>,
	rawUsage: OpenAI.Completions.CompletionUsage | undefined,
	options: LlmChatOptions,
): LlmChatResult {
	const assembledToolCalls = [...toolCallAcc.entries()]
		.sort((a, b) => a[0] - b[0])
		.map(([, tc]) => ({
			id: tc.id || undefined,
			type: "function" as const,
			function: { name: tc.name, arguments: tc.arguments },
		}));

	const syntheticChoices = [
		{
			finish_reason: finishReason,
			message: {
				role: "assistant",
				content: accumulatedText || null,
				tool_calls:
					assembledToolCalls.length > 0 ? assembledToolCalls : undefined,
			},
		},
	];

	const toolCalls = extractFunctionCalls({ choices: syntheticChoices });
	const usage = extractUsage(rawUsage);
	recordUsage(usage, options.usageContext, "chat");
	return {
		text: accumulatedText.trim(),
		toolCalls,
		choices: syntheticChoices,
		usage,
	};
}

async function consumeChatStream(
	client: OpenAI,
	params: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & {
		prompt_cache_key?: string;
	},
	options: LlmChatOptions,
): Promise<LlmChatResult> {
	const stream = await client.chat.completions.create(
		{ ...params, stream: true, stream_options: { include_usage: true } },
		{ signal: options.signal },
	);

	let accumulatedText = "";
	let finishReason: string | null = null;
	let rawUsage: OpenAI.Completions.CompletionUsage | undefined;
	const toolCallAcc = new Map<number, StreamedToolCallAcc>();

	for await (const chunk of stream) {
		if (chunk.usage) rawUsage = chunk.usage;
		const choice = chunk.choices?.[0];
		if (!choice) continue;
		if (choice.finish_reason) finishReason = choice.finish_reason;

		const delta = choice.delta;
		if (delta?.tool_calls?.length) {
			accumulateStreamedToolCalls(toolCallAcc, delta.tool_calls);
		}
		if (delta?.content) {
			accumulatedText += delta.content;
			if (toolCallAcc.size === 0) options.onTextDelta?.(accumulatedText);
		}
	}

	return finalizeStreamResult(
		accumulatedText,
		finishReason,
		toolCallAcc,
		rawUsage,
		options,
	);
}

function buildChatParams(
	messages: ChatMessage[],
	options?: LlmChatOptions,
): OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming & {
	prompt_cache_key?: string;
} {
	const openAiMessages = convertMessages(messages, options?.systemInstruction);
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
		const params = buildChatParams(messages, options);

		// Stream only when tools are not active (or tool_choice is "none"):
		// many OpenAI-compatible proxies/models mishandle streamed tool_calls,
		// and streaming preambles before tool execution triggers Telegram 429s.
		const canStream =
			Boolean(options?.onTextDelta) &&
			(!params.tools || params.tool_choice === "none");
		if (canStream && options) {
			try {
				return await consumeChatStream(client, params, options);
			} catch (err) {
				if (options.signal?.aborted) throw err;
				logger.warn(
					"[OpenAI] Streaming failed; falling back to non-streaming:",
					err instanceof Error ? err.message : String(err),
				);
			}
		}

		const completion = await runApiCall(
			() => client.chat.completions.create(params, { signal: options?.signal }),
			{
				retries: 3,
				baseDelayMs: 500,
				delayGrowth: "exponential",
				logLabel: "OpenAI",
			},
		);

		const choice = completion.choices[0];
		const text = choice?.message?.content?.trim() || "";
		const toolCalls = extractFunctionCalls({ choices: completion.choices });
		const usage = extractUsage(completion.usage);
		recordUsage(usage, options?.usageContext, "chat");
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
		recordUsage(usage, usageContext, "structured");
		const rawText = completion.choices[0]?.message?.content?.trim() || "";
		return parseStructuredJson<T>(rawText, Boolean(isArraySchema));
	}
}

export const openAiProvider = new OpenAiProvider();

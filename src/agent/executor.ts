import logger from "../utils/logger";
import { ToolTraceLogger } from "../utils/toolTrace";
import { type AgentEventHandler, mergeAgentEventHandlers } from "./events";
import type { RawFunctionCall } from "./functionCalls";
import { toolRegistry } from "./registry";
import { sanitizeToolResultForLLM } from "./sanitizer";
import type { ToolExecutionContext } from "./types";

export interface ToolExecutionOptions {
	chatId?: string;
	sessionId?: string;
	userId?: number;
	userName?: string;
	traceId?: string;
	signal?: AbortSignal;
	onEvent?: AgentEventHandler;
	sentFiles?: Set<string>;
}

/**
 * Executes a single function call: runs the tool, logs a trace, delivers any
 * generated media artifacts, and returns the LLM-safe sanitized result.
 */
async function executeSingleToolCall(
	fc: RawFunctionCall,
	context: ToolExecutionContext,
): Promise<unknown> {
	const name = fc.name;
	const args: Record<string, unknown> = { ...(fc.args || {}) };
	const traceId = context.traceId || "default";
	const step = context.step || 1;
	const chatIdStr = context.chatId || "default";

	if (context.signal?.aborted) {
		logger.info(`[Agent:${traceId}] Tool '${name}' skipped (aborted).`);
		return { error: `Tool '${name}' was cancelled before execution.` };
	}

	const startTime = Date.now();
	const rawResult = await toolRegistry.executeTool(
		name,
		args,
		context,
		fc.parseError,
	);
	const durationMs = Date.now() - startTime;
	logger.info(
		`[Agent:${traceId}] Tool '${name}' finished in ${durationMs}ms (step ${step}).`,
	);

	const llmSafeResult = sanitizeToolResultForLLM(rawResult);
	const snippet =
		typeof llmSafeResult === "string"
			? llmSafeResult.slice(0, 300)
			: JSON.stringify(llmSafeResult ?? {}).slice(0, 300);

	ToolTraceLogger.add({
		chatId: chatIdStr,
		traceId,
		toolName: name,
		args,
		resultSnippet: snippet,
		executionTimeMs: durationMs,
		step,
	});

	return llmSafeResult;
}

function collectReadOnlyBatch(
	functionCalls: RawFunctionCall[],
	startIndex: number,
): RawFunctionCall[] {
	const batch: RawFunctionCall[] = [];
	for (let i = startIndex; i < functionCalls.length; i++) {
		const next = functionCalls[i];
		if (!next || toolRegistry.isMutatingTool(next.name)) break;
		batch.push(next);
	}
	return batch;
}

/**
 * Executes function calls while preserving exact result ordering:
 * - Contiguous read-only calls run in parallel via Promise.all.
 * - Mutating / code-execution calls run sequentially in order so same-turn
 *   batches (e.g. write_workspace_file -> execute_code -> send_workspace_file)
 *   never race each other.
 */
export async function executeFunctionCallsInParallel(
	functionCalls: RawFunctionCall[],
	options: ToolExecutionOptions,
	step: number,
): Promise<unknown[]> {
	const emit = mergeAgentEventHandlers(options.onEvent);

	for (const fc of functionCalls) {
		await emit({
			type: "tool-call",
			toolName: fc.name,
			args: fc.args || {},
			step,
		});
	}

	const baseContext: ToolExecutionContext = {
		chatId: options.chatId,
		sessionId: options.sessionId || options.chatId || "default",
		userId: options.userId,
		userName: options.userName,
		step,
		traceId: options.traceId,
		signal: options.signal,
		sentFiles: options.sentFiles,
	};

	const makeContext = (fc: RawFunctionCall): ToolExecutionContext => ({
		...baseContext,
		onProgress: (progress) => {
			void emit({ type: "tool-progress", toolName: fc.name, progress, step });
		},
		emitArtifact: (artifact) => {
			void emit({ type: "media-generated", media: [artifact] });
		},
	});

	const results: unknown[] = new Array(functionCalls.length);
	let i = 0;

	while (i < functionCalls.length) {
		const fc = functionCalls[i];
		if (!fc) break;

		if (toolRegistry.isMutatingTool(fc.name)) {
			results[i] = await executeSingleToolCall(fc, makeContext(fc));
			i++;
			continue;
		}

		const batch = collectReadOnlyBatch(functionCalls, i);
		if (batch.length > 1) {
			logger.debug(
				`[Agent:${options.traceId || "default"}] Running ${batch.length} read-only tools in parallel: ${batch.map((b) => b.name).join(", ")}`,
			);
		}
		const batchResults = await Promise.all(
			batch.map((item) => executeSingleToolCall(item, makeContext(item))),
		);
		for (let j = 0; j < batchResults.length; j++) {
			results[i + j] = batchResults[j];
		}
		i += batch.length;
	}

	return results;
}

import { CONFIG } from "../config";
import { openAiProvider } from "../services/llm/openAiProvider";
import { getSystemInstruction } from "../services/llm/prompt";
import {
	calibrateCharsPerToken,
	fitMessagesToContextWindow,
} from "../services/llm/tokenBudget";
import type { ChatMessage } from "../services/llm/types";
import logger from "../utils/logger";
import type { AgentEvent, AgentEventHandler } from "./events";
import {
	executeFunctionCallsInParallel,
	type ToolExecutionOptions,
} from "./executor";
import { extractFunctionCalls, type RawFunctionCall } from "./functionCalls";
import { toolRegistry } from "./registry";
import type { FunctionDeclaration } from "./types";

interface AgentLoopOptions extends ToolExecutionOptions {
	userId?: number;
}

/** Provider-agnostic generation config for the whole loop. */
interface AgentLoopConfig {
	systemInstruction?: string;
	personaPrompt?: string;
	maxOutputTokens?: number;
	tools?: FunctionDeclaration[];
	/** Enables session-sticky workspace tool unlocking when code runs mid-loop. */
	dynamicWorkspaceTools?: boolean;
	initialWorkspaceUnlocked?: boolean;
}

const BLOCKING_FINISH_REASONS = new Set(["content_filter"]);
const WORKSPACE_UNLOCK_TRIGGERS = new Set(["execute_code", "execute_bash"]);

function generateTraceId(): string {
	return `trace_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
}

// --- Tool-call governance ---------------------------------------------------

function sortedKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortedKeys);
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const key of Object.keys(value as Record<string, unknown>).sort()) {
			out[key] = sortedKeys((value as Record<string, unknown>)[key]);
		}
		return out;
	}
	return value;
}

function fingerprintToolCall(fc: RawFunctionCall): string {
	const args = fc.args ?? {};
	try {
		return `${fc.name}::${JSON.stringify(sortedKeys(args))}`;
	} catch {
		return `${fc.name}::${JSON.stringify(args)}`;
	}
}

function buildSuppressedToolMessage(
	fc: RawFunctionCall,
	note: string,
): ChatMessage {
	return {
		role: "tool",
		toolName: fc.name,
		toolCallId: fc.id,
		content: JSON.stringify({
			error: "duplicate_tool_call_suppressed",
			system_note: note,
		}),
	};
}

function buildToolMessage(fc: RawFunctionCall, result: unknown): ChatMessage {
	return {
		role: "tool",
		toolName: fc.name,
		toolCallId: fc.id,
		content: typeof result === "string" ? result : JSON.stringify(result ?? {}),
	};
}

interface PartitionedToolCalls {
	toRun: RawFunctionCall[];
	responses: Map<RawFunctionCall, ChatMessage>;
	suppressed: Array<{ toolName: string; reason: string }>;
}

function partitionToolCalls(
	functionCalls: RawFunctionCall[],
	callCounts: Map<string, number>,
): PartitionedToolCalls {
	const toRun: RawFunctionCall[] = [];
	const responses = new Map<RawFunctionCall, ChatMessage>();
	const suppressed: Array<{ toolName: string; reason: string }> = [];

	for (const fc of functionCalls) {
		const fingerprint = fingerprintToolCall(fc);
		const count = (callCounts.get(fingerprint) || 0) + 1;
		callCounts.set(fingerprint, count);

		if (count > CONFIG.MAX_IDENTICAL_TOOL_CALLS) {
			suppressed.push({
				toolName: fc.name,
				reason: `Identical call repeated ${count} times; suppressed.`,
			});
			responses.set(
				fc,
				buildSuppressedToolMessage(
					fc,
					"Identical tool call already executed. Use the previous result or answer now.",
				),
			);
		} else {
			toRun.push(fc);
		}
	}

	return { toRun, responses, suppressed };
}

function inspectResultFailure(result: unknown): {
	failed: boolean;
	isValidationError: boolean;
} {
	if (!result || typeof result !== "object" || Array.isArray(result)) {
		return { failed: false, isValidationError: false };
	}
	const record = result as {
		error?: unknown;
		success?: unknown;
		validation_error?: unknown;
	};
	const failed = Boolean(record.error) || record.success === false;
	return { failed, isValidationError: Boolean(record.validation_error) };
}

function trackFailures(
	ranResults: unknown[],
	toRun: RawFunctionCall[],
	failureCounts: Map<string, number>,
	validationGraceUsed: Set<string>,
): string[] {
	const notes: string[] = [];

	ranResults.forEach((result, index) => {
		const name = toRun[index]?.name || "unknown";
		const { failed, isValidationError } = inspectResultFailure(result);
		if (!failed) {
			failureCounts.set(name, 0);
			validationGraceUsed.delete(name);
			return;
		}
		// Allow 1 free self-correction retry on argument validation errors
		if (isValidationError && !validationGraceUsed.has(name)) {
			validationGraceUsed.add(name);
			return;
		}
		const failures = (failureCounts.get(name) || 0) + 1;
		failureCounts.set(name, failures);
		if (failures >= CONFIG.MAX_TOOL_FAILURES_PER_TOOL) {
			notes.push(
				`Tool '${name}' failed ${failures}x in a row. Change approach or answer with available info.`,
			);
		}
	});

	return notes;
}

// --- Model response inspection ---------------------------------------------

function inspectNoToolCallResponse(
	response: { text: string; choices?: unknown[] },
	traceId: string,
	step: number,
): { text: string; blocked: boolean } {
	const text = response.text;
	const firstChoice = response.choices?.[0] as
		| { finish_reason?: unknown }
		| undefined;
	const finishReason = String(firstChoice?.finish_reason ?? "");
	const blocked =
		BLOCKING_FINISH_REASONS.has(finishReason) ||
		finishReason === "content_filter";

	if (!text) {
		logger.warn(
			`[Agent:${traceId}] Model returned no tool calls and no text at step ${step} (finishReason=${finishReason || "unknown"}).`,
		);
	} else if (finishReason === "length") {
		logger.warn(
			`[Agent:${traceId}] Response truncated at MAX_TOKENS; using partial text.`,
		);
	} else if (blocked) {
		logger.warn(
			`[Agent:${traceId}] Response flagged by provider (finishReason=${finishReason || "unknown"}); using available text.`,
		);
	}

	return { text, blocked };
}

// --- Tool step --------------------------------------------------------------

interface ToolStepInput {
	messages: ChatMessage[];
	functionCalls: RawFunctionCall[];
	response: { text: string };
	stepOptions: AgentLoopOptions;
	step: number;
	maxSteps: number;
	traceId: string;
	callCounts: Map<string, number>;
	failureCounts: Map<string, number>;
	validationGraceUsed: Set<string>;
	dispatch: (event: AgentEvent) => Promise<void>;
}

async function processToolStep(
	input: ToolStepInput,
): Promise<{ aborted: boolean; ranAny: boolean; unlockedWorkspace: boolean }> {
	const {
		messages,
		functionCalls,
		response,
		stepOptions,
		step,
		maxSteps,
		traceId,
		callCounts,
		failureCounts,
		validationGraceUsed,
		dispatch,
	} = input;

	messages.push({
		role: "assistant",
		content: response.text || null,
		toolCalls: functionCalls,
	});

	const { toRun, responses, suppressed } = partitionToolCalls(
		functionCalls,
		callCounts,
	);
	for (const entry of suppressed) {
		logger.warn(
			`[Agent:${traceId}] Suppressed duplicate tool call '${entry.toolName}'.`,
		);
		await dispatch({
			type: "loop-detected",
			toolName: entry.toolName,
			step,
			reason: entry.reason,
		});
	}

	const ranResults =
		toRun.length > 0
			? await executeFunctionCallsInParallel(toRun, stepOptions, step)
			: [];
	toRun.forEach((fc, index) => {
		responses.set(fc, buildToolMessage(fc, ranResults[index]));
	});

	const unlockedWorkspace = toRun.some((fc) =>
		WORKSPACE_UNLOCK_TRIGGERS.has(fc.name),
	);

	const notices = trackFailures(
		ranResults,
		toRun,
		failureCounts,
		validationGraceUsed,
	);
	const remaining = maxSteps - step;
	if (remaining <= 2) {
		notices.push(
			remaining === 0
				? "Step budget reached."
				: `${remaining} step(s) left. Converge on your final answer now.`,
		);
	}

	for (const fc of functionCalls) {
		const toolMessage = responses.get(fc);
		if (toolMessage) messages.push(toolMessage);
	}
	if (notices.length > 0) {
		messages.push({
			role: "user",
			content: `[Agent Notice] ${notices.join(" ")}`,
		});
	}

	await dispatch({
		type: "step-complete",
		step,
		toolCount: toRun.length,
		suppressedCount: suppressed.length,
	});

	return {
		aborted: Boolean(stepOptions.signal?.aborted),
		ranAny: toRun.length > 0,
		unlockedWorkspace,
	};
}

function makeEventDispatcher(
	onEvent: AgentEventHandler | undefined,
	traceId: string,
): (event: AgentEvent) => Promise<void> {
	return async (event: AgentEvent) => {
		if (!onEvent) return;
		try {
			await onEvent(event);
		} catch (err) {
			logger.warn(`[Agent:${traceId}] Event handler error:`, err);
		}
	};
}

// --- Finalization -----------------------------------------------------------

async function generateFinalSummary(
	messages: ChatMessage[],
	systemInstruction: string | undefined,
	options: AgentLoopOptions,
	charsPerToken?: number,
): Promise<string> {
	const fitted = fitMessagesToContextWindow(messages, {
		systemInstruction,
		maxContextTokens: CONFIG.MAX_CONTEXT_TOKENS,
		maxOutputTokens: 1024,
		maxCharsFallback: CONFIG.AGENT_CONTEXT_MAX_CHARS,
		charsPerToken,
	});
	const result = await openAiProvider.chat(fitted.messages, {
		systemInstruction,
		maxTokens: 1024,
		signal: options.signal,
		usageContext: {
			chatId: options.chatId,
			userId: options.userId,
			callType: "summary",
		},
	});
	return result.text;
}

async function finalizeAfterToolExecution(
	messages: ChatMessage[],
	systemInstruction: string | undefined,
	responseText: string,
	executedTools: boolean,
	options: AgentLoopOptions,
	traceId: string,
	charsPerToken?: number,
): Promise<string> {
	if (responseText || !executedTools || options.signal?.aborted) {
		return responseText;
	}
	try {
		logger.info(
			`[Agent:${traceId}] Generating final summary after tool execution...`,
		);
		return await generateFinalSummary(
			messages,
			systemInstruction,
			options,
			charsPerToken,
		);
	} catch (err) {
		logger.warn(`[Agent:${traceId}] Error generating final summary:`, err);
		return responseText;
	}
}

function resolveNoToolTurn(
	response: { text: string; choices?: unknown[] },
	traceId: string,
	step: number,
	alreadyRetried: boolean,
): { retry: boolean; text: string } {
	const outcome = inspectNoToolCallResponse(response, traceId, step);
	return {
		retry: !outcome.text && outcome.blocked && !alreadyRetried,
		text: outcome.text,
	};
}

function resolveLoopOptions(options: AgentLoopOptions): {
	traceId: string;
	stepOptions: AgentLoopOptions;
} {
	const traceId = options.traceId || generateTraceId();
	const sentFiles = options.sentFiles || new Set<string>();
	return { traceId, stepOptions: { ...options, traceId, sentFiles } };
}

function resolveStepToolsAndSystem(
	config: AgentLoopConfig,
	workspaceUnlocked: boolean,
): {
	tools: FunctionDeclaration[] | undefined;
	systemInstruction: string | undefined;
} {
	if (!config.dynamicWorkspaceTools) {
		return {
			tools: config.tools,
			systemInstruction: config.systemInstruction,
		};
	}
	const declarations = toolRegistry.getFunctionDeclarations({
		includeWorkspaceTools: workspaceUnlocked,
	});
	const tools = declarations.length > 0 ? declarations : undefined;
	const systemInstruction = getSystemInstruction(
		config.personaPrompt,
		tools ? tools.map((t) => t.name) : undefined,
	);
	return { tools, systemInstruction };
}

interface LoopState {
	responseText: string;
	executedTools: boolean;
	retriedBlockedResponse: boolean;
	stallCount: number;
	workspaceUnlocked: boolean;
	charsPerToken?: number;
	activeTools?: FunctionDeclaration[];
	activeSystemInstruction?: string;
	callCounts: Map<string, number>;
	failureCounts: Map<string, number>;
	validationGraceUsed: Set<string>;
}

async function runSingleStep(
	step: number,
	maxSteps: number,
	messages: ChatMessage[],
	config: AgentLoopConfig,
	stepOptions: AgentLoopOptions,
	traceId: string,
	state: LoopState,
	dispatch: (event: AgentEvent) => Promise<void>,
): Promise<"continue" | "break" | "abort"> {
	await dispatch({ type: "step-start", step, maxSteps });

	const tools = state.activeTools;
	const systemInstruction = state.activeSystemInstruction;
	const maxOut = config.maxOutputTokens ?? 2048;

	const fitted = fitMessagesToContextWindow(messages, {
		systemInstruction,
		tools,
		maxContextTokens: CONFIG.MAX_CONTEXT_TOKENS,
		maxOutputTokens: maxOut,
		maxCharsFallback: CONFIG.AGENT_CONTEXT_MAX_CHARS,
		charsPerToken: state.charsPerToken,
	});
	if (fitted.droppedTurns > 0) {
		logger.info(
			`[Agent:${traceId}] Context guard dropped ${fitted.droppedTurns} older message(s) (est. ${fitted.estimatedTokens} tokens <= ${CONFIG.MAX_CONTEXT_TOKENS}).`,
		);
	}

	const response = await openAiProvider.chat(fitted.messages, {
		tools,
		systemInstruction,
		maxTokens: maxOut,
		signal: stepOptions.signal,
		usageContext: {
			chatId: stepOptions.chatId,
			userId: stepOptions.userId,
			callType: step > 1 || state.executedTools ? "agent" : "chat",
		},
	});

	if (response.usage?.promptTokens) {
		const calibrated = calibrateCharsPerToken(
			fitted.totalChars,
			fitted.mediaCount,
			response.usage.promptTokens,
		);
		if (calibrated) state.charsPerToken = calibrated;
	}

	const functionCalls = extractFunctionCalls(response);
	if (functionCalls.length === 0) {
		const turn = resolveNoToolTurn(
			response,
			traceId,
			step,
			state.retriedBlockedResponse,
		);
		state.responseText = turn.text;
		if (turn.retry) {
			state.retriedBlockedResponse = true;
			return "continue";
		}
		state.executedTools = false;
		return "break";
	}

	state.executedTools = true;
	logger.info(
		`[Agent:${traceId}] Model requested ${functionCalls.length} tool call(s) at step ${step}`,
	);

	const { aborted, ranAny, unlockedWorkspace } = await processToolStep({
		messages,
		functionCalls,
		response,
		stepOptions,
		step,
		maxSteps,
		traceId,
		callCounts: state.callCounts,
		failureCounts: state.failureCounts,
		validationGraceUsed: state.validationGraceUsed,
		dispatch,
	});

	if (
		unlockedWorkspace &&
		!state.workspaceUnlocked &&
		config.dynamicWorkspaceTools
	) {
		state.workspaceUnlocked = true;
		const next = resolveStepToolsAndSystem(config, true);
		state.activeTools = next.tools;
		state.activeSystemInstruction = next.systemInstruction;
		logger.info(
			`[Agent:${traceId}] Unlocked workspace tools for remaining steps in session.`,
		);
	}

	if (aborted) return "abort";

	state.stallCount = ranAny ? 0 : state.stallCount + 1;
	if (state.stallCount >= 2) {
		logger.warn(
			`[Agent:${traceId}] Stalled on duplicate tool calls; ending loop early.`,
		);
		return "break";
	}
	return "continue";
}

/**
 * Runs the multi-step agent loop: model call -> tool execution -> repeat, until
 * the model produces a final text answer or the step budget is exhausted.
 */
export async function runAgentLoop(
	messages: ChatMessage[],
	config: AgentLoopConfig,
	options: AgentLoopOptions = {},
): Promise<string> {
	const { signal } = options;
	const { traceId, stepOptions } = resolveLoopOptions(options);
	const maxSteps = CONFIG.MAX_AGENT_STEPS;
	const dispatch = makeEventDispatcher(options.onEvent, traceId);

	const initialUnlocked = Boolean(config.initialWorkspaceUnlocked);
	const initial = resolveStepToolsAndSystem(config, initialUnlocked);

	const state: LoopState = {
		responseText: "",
		executedTools: false,
		retriedBlockedResponse: false,
		stallCount: 0,
		workspaceUnlocked: initialUnlocked,
		activeTools: initial.tools,
		activeSystemInstruction: initial.systemInstruction,
		callCounts: new Map<string, number>(),
		failureCounts: new Map<string, number>(),
		validationGraceUsed: new Set<string>(),
	};

	for (let step = 1; step <= maxSteps; step++) {
		if (signal?.aborted) {
			logger.info(`[Agent:${traceId}] Aborted before step ${step}.`);
			return state.responseText;
		}
		const outcome = await runSingleStep(
			step,
			maxSteps,
			messages,
			config,
			stepOptions,
			traceId,
			state,
			dispatch,
		);
		if (outcome === "abort") return state.responseText;
		if (outcome === "break") break;
	}

	return finalizeAfterToolExecution(
		messages,
		state.activeSystemInstruction,
		state.responseText,
		state.executedTools,
		stepOptions,
		traceId,
		state.charsPerToken,
	);
}

export interface RawFunctionCall {
	id?: string;
	name: string;
	args?: Record<string, unknown>;
	parseError?: string;
}

interface ModelResponseLike {
	toolCalls?: RawFunctionCall[];
	choices?: unknown[];
}

function parseToolCallArgs(rawArgs?: string): {
	args: Record<string, unknown>;
	parseError?: string;
} {
	if (!rawArgs?.trim()) return { args: {} };
	try {
		const parsed = JSON.parse(rawArgs);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			return { args: parsed as Record<string, unknown> };
		}
		return {
			args: {},
			parseError: "Tool arguments must be a JSON object.",
		};
	} catch (err) {
		const msg = err instanceof Error ? err.message : String(err);
		return {
			args: {},
			parseError: `Malformed JSON arguments: ${msg}`,
		};
	}
}

export function extractFunctionCalls(
	response: ModelResponseLike,
): RawFunctionCall[] {
	if (Array.isArray(response.toolCalls) && response.toolCalls.length > 0) {
		return response.toolCalls.filter((fc) => Boolean(fc?.name));
	}

	const firstChoice = response.choices?.[0] as
		| {
				message?: {
					tool_calls?: Array<{
						id?: string;
						type?: string;
						function?: { name?: string; arguments?: string };
					}>;
				};
		  }
		| undefined;

	const rawToolCalls = firstChoice?.message?.tool_calls;
	if (Array.isArray(rawToolCalls) && rawToolCalls.length > 0) {
		const calls: RawFunctionCall[] = [];
		for (let i = 0; i < rawToolCalls.length; i++) {
			const tc = rawToolCalls[i];
			const name = tc?.function?.name;
			if (!name) continue;
			const parsed = parseToolCallArgs(tc.function?.arguments);
			calls.push({
				id: tc.id?.trim() || `call_${i}_${name}_${Date.now()}`,
				name,
				args: parsed.args,
				parseError: parsed.parseError,
			});
		}
		return calls;
	}

	return [];
}

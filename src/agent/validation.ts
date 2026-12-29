import type { AgentTool } from "./types";

interface ValidationSuccess {
	ok: true;
	args: Record<string, unknown>;
}

interface ValidationFailure {
	ok: false;
	result: {
		error: "invalid_arguments";
		validation_error: true;
		details: string[];
		hint: string;
	};
}

export type ToolValidationOutcome = ValidationSuccess | ValidationFailure;

type ParamSchema = AgentTool["parameters"]["properties"][string];

function coerceString(
	key: string,
	value: unknown,
	schema: ParamSchema,
	errors: string[],
): unknown {
	let str: string;
	if (typeof value === "string") {
		str = value;
	} else if (typeof value === "number" || typeof value === "boolean") {
		str = String(value);
	} else {
		errors.push(`'${key}' must be a string.`);
		return value;
	}

	if (schema.enum && schema.enum.length > 0) {
		const lower = str.trim().toLowerCase();
		const matched = schema.enum.find((e) => e.toLowerCase() === lower);
		if (!matched) {
			errors.push(
				`'${key}' must be one of [${schema.enum.join(", ")}], got '${str}'.`,
			);
			return str;
		}
		return matched;
	}
	return str;
}

function coerceBoolean(key: string, value: unknown, errors: string[]): unknown {
	if (typeof value === "boolean") return value;
	if (typeof value === "string") {
		const lower = value.trim().toLowerCase();
		if (lower === "true") return true;
		if (lower === "false") return false;
	}
	errors.push(`'${key}' must be a boolean.`);
	return value;
}

function coerceNumber(
	key: string,
	value: unknown,
	isInteger: boolean,
	errors: string[],
): unknown {
	const typeLabel = isInteger ? "integer" : "number";
	let num: number | undefined;
	if (typeof value === "number" && Number.isFinite(value)) {
		num = value;
	} else if (typeof value === "string" && value.trim() !== "") {
		const parsed = Number(value.trim());
		if (Number.isFinite(parsed)) num = parsed;
	}

	if (num === undefined) {
		errors.push(`'${key}' must be a ${typeLabel}.`);
		return value;
	}
	return isInteger && !Number.isInteger(num) ? Math.round(num) : num;
}

function parseArrayCandidate(
	key: string,
	value: unknown,
	schema: ParamSchema,
	errors: string[],
): unknown[] | null {
	if (Array.isArray(value)) return value;
	if (typeof value !== "string") {
		errors.push(`'${key}' must be an array.`);
		return null;
	}
	const trimmed = value.trim();
	if (trimmed.startsWith("[")) {
		try {
			const parsed = JSON.parse(trimmed);
			if (Array.isArray(parsed)) return parsed;
		} catch {}
		errors.push(`'${key}' must be a valid JSON array.`);
		return null;
	}
	if (trimmed && schema.items?.type === "STRING") {
		return [trimmed];
	}
	errors.push(`'${key}' must be an array.`);
	return null;
}

function coerceArray(
	key: string,
	value: unknown,
	schema: ParamSchema,
	errors: string[],
): unknown {
	const arr = parseArrayCandidate(key, value, schema, errors);
	if (!arr) return value;
	if (!schema.items) return arr;
	const itemSchema = schema.items;
	return arr.map((item, idx) =>
		coerceValue(`${key}[${idx}]`, item, itemSchema, errors),
	);
}

function coerceObject(key: string, value: unknown, errors: string[]): unknown {
	if (typeof value === "object" && !Array.isArray(value)) {
		return value;
	}
	if (typeof value === "string") {
		try {
			const parsed = JSON.parse(value);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				return parsed;
			}
		} catch {}
	}
	errors.push(`'${key}' must be an object.`);
	return value;
}

function coerceValue(
	key: string,
	value: unknown,
	schema: ParamSchema,
	errors: string[],
): unknown {
	if (value === undefined || value === null) return undefined;

	switch (schema.type) {
		case "STRING":
			return coerceString(key, value, schema, errors);
		case "BOOLEAN":
			return coerceBoolean(key, value, errors);
		case "INTEGER":
			return coerceNumber(key, value, true, errors);
		case "NUMBER":
			return coerceNumber(key, value, false, errors);
		case "ARRAY":
			return coerceArray(key, value, schema, errors);
		case "OBJECT":
			return coerceObject(key, value, errors);
		default:
			return value;
	}
}

/**
 * Validates and coerces minor local-model quirks against a tool's parameter
 * schema before execution. Returns a structured self-correcting error on real
 * mismatches so the model can fix its call on the next step.
 */
export function validateAndCoerceToolArgs(
	tool: AgentTool,
	rawArgs: Record<string, unknown>,
	parseError?: string,
): ToolValidationOutcome {
	const properties = tool.parameters.properties || {};
	const required = tool.parameters.required || [];

	const buildHint = () => {
		const fields = Object.entries(properties).map(([k, s]) => {
			const req = required.includes(k) ? " (required)" : "";
			const enumPart = s.enum ? ` [${s.enum.join("|")}]` : "";
			return `${k}: ${s.type.toLowerCase()}${enumPart}${req}`;
		});
		return `Expected arguments for '${tool.name}': { ${fields.join(", ")} }`;
	};

	if (parseError) {
		return {
			ok: false,
			result: {
				error: "invalid_arguments",
				validation_error: true,
				details: [parseError],
				hint: buildHint(),
			},
		};
	}

	const errors: string[] = [];
	const coerced: Record<string, unknown> = { ...rawArgs };

	for (const reqKey of required) {
		const val = coerced[reqKey];
		if (val === undefined || val === null) {
			errors.push(`Missing required parameter '${reqKey}'.`);
		}
	}

	for (const [key, schema] of Object.entries(properties)) {
		if (!(key in coerced) || coerced[key] === undefined) continue;
		coerced[key] = coerceValue(key, coerced[key], schema, errors);
	}

	if (errors.length > 0) {
		return {
			ok: false,
			result: {
				error: "invalid_arguments",
				validation_error: true,
				details: errors,
				hint: buildHint(),
			},
		};
	}

	return { ok: true, args: coerced };
}

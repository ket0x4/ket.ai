import logger from "../../utils/logger";

/**
 * Lenient JSON parsing and strict JSON Schema conversion for structured model
 * output: direct parse first, then fence-stripped slice extraction, then
 * trailing-comma repair.
 */

function tryExtractArraySlice(cleaned: string): unknown | null {
	const first = cleaned.indexOf("[");
	const last = cleaned.lastIndexOf("]");
	if (first !== -1 && last > first) {
		try {
			return JSON.parse(cleaned.slice(first, last + 1));
		} catch {}
	}
	return null;
}

function tryExtractObjectSlice(cleaned: string): unknown | null {
	const first = cleaned.indexOf("{");
	const last = cleaned.lastIndexOf("}");
	if (first !== -1 && last > first) {
		try {
			return JSON.parse(cleaned.slice(first, last + 1));
		} catch {}
	}
	return null;
}

function extractFirstArrayValue(obj: unknown): unknown | null {
	if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
	for (const val of Object.values(obj as Record<string, unknown>)) {
		if (Array.isArray(val)) return val;
	}
	return null;
}

function coerceParsedShape(
	parsed: unknown,
	isArrayExpected: boolean,
): unknown | null {
	if (!isArrayExpected) return parsed;
	if (Array.isArray(parsed)) return parsed;
	return extractFirstArrayValue(parsed);
}

function tryRelaxedJsonParse(
	cleaned: string,
	isArrayExpected: boolean,
): unknown | null {
	try {
		const relaxed = cleaned.replace(/,\s*([}\]])/g, "$1");
		return coerceParsedShape(JSON.parse(relaxed), isArrayExpected);
	} catch {
		return null;
	}
}

function tryExtractDirectJson(
	cleaned: string,
	isArrayExpected: boolean,
): unknown | null {
	try {
		return coerceParsedShape(JSON.parse(cleaned), isArrayExpected);
	} catch {
		return null;
	}
}

function tryExtractObjectOrArraySlice(
	cleaned: string,
	isArrayExpected: boolean,
): unknown | null {
	if (isArrayExpected) {
		const arrSlice = tryExtractArraySlice(cleaned);
		if (arrSlice) return arrSlice;
	}
	const objSlice = tryExtractObjectSlice(cleaned);
	if (objSlice) {
		return coerceParsedShape(objSlice, isArrayExpected);
	}
	return null;
}

function stripJsonFences(text: string): string {
	return text
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/\s*```$/i, "")
		.trim();
}

const normalizedSchemaCache = new WeakMap<object, unknown>();

/**
 * Lowercases JSON Schema type keywords so OpenAI-compatible endpoints accept
 * schemas authored in the uppercase convention. Results are cached.
 */
export function normalizeSchemaSafely(schema: unknown): unknown {
	if (!schema || typeof schema !== "object") return schema;
	if (Array.isArray(schema)) return schema.map(normalizeSchemaSafely);

	const cached = normalizedSchemaCache.get(schema);
	if (cached) return cached;

	const obj = { ...(schema as Record<string, unknown>) };
	if (typeof obj.type === "string") {
		obj.type = obj.type.toLowerCase();
	}
	if (obj.properties && typeof obj.properties === "object") {
		const props: Record<string, unknown> = {};
		for (const [key, val] of Object.entries(
			obj.properties as Record<string, unknown>,
		)) {
			props[key] = normalizeSchemaSafely(val);
		}
		obj.properties = props;
	}
	if (obj.items) {
		obj.items = normalizeSchemaSafely(obj.items);
	}
	normalizedSchemaCache.set(schema, obj);
	return obj;
}

export interface StrictJsonSchemaSpec {
	schema: Record<string, unknown>;
	wrappedArray: boolean;
}

const strictSchemaCache = new WeakMap<object, StrictJsonSchemaSpec>();

function makeSchemaNodeNullable(
	node: Record<string, unknown>,
): Record<string, unknown> {
	const copy: Record<string, unknown> = { ...node };
	if (typeof copy.type === "string") {
		copy.type = [copy.type, "null"];
	} else if (Array.isArray(copy.type) && !copy.type.includes("null")) {
		copy.type = [...copy.type, "null"];
	}
	if (Array.isArray(copy.enum) && !copy.enum.includes(null)) {
		copy.enum = [...copy.enum, null];
	}
	return copy;
}

function toStrictObjectProperties(
	properties: Record<string, unknown>,
	origRequired: Set<string>,
): { strictProps: Record<string, unknown>; allKeys: string[] } {
	const strictProps: Record<string, unknown> = {};
	const allKeys: string[] = [];

	for (const [key, val] of Object.entries(properties)) {
		allKeys.push(key);
		const strictChild = toStrictNode(val);
		const isOptionalObject =
			!origRequired.has(key) &&
			strictChild !== null &&
			typeof strictChild === "object" &&
			!Array.isArray(strictChild);
		strictProps[key] = isOptionalObject
			? makeSchemaNodeNullable(strictChild as Record<string, unknown>)
			: strictChild;
	}

	return { strictProps, allKeys };
}

function normalizeTypeKeyword(typeVal: unknown): unknown {
	if (typeof typeVal === "string") return typeVal.toLowerCase();
	if (Array.isArray(typeVal)) {
		return typeVal.map((t) => (typeof t === "string" ? t.toLowerCase() : t));
	}
	return typeVal;
}

function isObjectSchemaType(typeVal: unknown): boolean {
	if (typeVal === "object") return true;
	return Array.isArray(typeVal) && typeVal.includes("object");
}

function toStrictNode(node: unknown): unknown {
	if (!node || typeof node !== "object") return node;
	if (Array.isArray(node)) return node.map(toStrictNode);

	const obj: Record<string, unknown> = { ...(node as Record<string, unknown>) };
	if (obj.type !== undefined) {
		obj.type = normalizeTypeKeyword(obj.type);
	}
	if (obj.items) {
		obj.items = toStrictNode(obj.items);
	}
	if (isObjectSchemaType(obj.type)) {
		const propsObj =
			obj.properties && typeof obj.properties === "object"
				? (obj.properties as Record<string, unknown>)
				: {};
		const origRequired = new Set<string>(
			Array.isArray(obj.required)
				? obj.required.filter((k): k is string => typeof k === "string")
				: [],
		);
		const { strictProps, allKeys } = toStrictObjectProperties(
			propsObj,
			origRequired,
		);
		obj.properties = strictProps;
		obj.required = allKeys;
		obj.additionalProperties = false;
	}
	return obj;
}

/**
 * Converts a caller JSON schema into an OpenAI-strict `json_schema` object:
 * - Lowercases type keywords recursively
 * - Sets `additionalProperties: false` on every object
 * - Lists every property in `required`, making originally optional properties nullable
 * - Wraps top-level arrays in `{ items: [...] }` (strict mode requires object root)
 */
export function buildStrictJsonSchema(
	schema: Record<string, unknown>,
): StrictJsonSchemaSpec {
	const cached = strictSchemaCache.get(schema);
	if (cached) return cached;

	const strictNode = toStrictNode(schema) as Record<string, unknown>;
	const isTopLevelArray = strictNode.type === "array";

	const spec: StrictJsonSchemaSpec = isTopLevelArray
		? {
				wrappedArray: true,
				schema: {
					type: "object",
					properties: {
						items: strictNode,
					},
					required: ["items"],
					additionalProperties: false,
				},
			}
		: {
				wrappedArray: false,
				schema: strictNode,
			};

	strictSchemaCache.set(schema, spec);
	return spec;
}

export function parseStructuredJson<T>(
	rawText: string,
	isArrayExpected = false,
): T {
	if (!rawText) return (isArrayExpected ? [] : {}) as T;

	const cleaned = stripJsonFences(rawText);

	const direct = tryExtractDirectJson(cleaned, isArrayExpected);
	if (direct !== null) return direct as T;

	const sliced = tryExtractObjectOrArraySlice(cleaned, isArrayExpected);
	if (sliced !== null) return sliced as T;

	const relaxed = tryRelaxedJsonParse(cleaned, isArrayExpected);
	if (relaxed !== null) return relaxed as T;

	logger.warn(
		`[LLM] Failed to parse structured JSON from text: "${rawText.slice(0, 200)}"`,
	);
	return (isArrayExpected ? [] : {}) as T;
}

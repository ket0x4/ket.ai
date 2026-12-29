const CLOSING_TAG_REGEX = /<\/untrusted_external_data\s*>/gi;

function sanitizeAttrValue(value: string): string {
	return value
		.replace(/["\r\n<>]/g, " ")
		.trim()
		.slice(0, 200);
}

/**
 * Wraps external, untrusted content (web pages, search results, uploaded
 * documents) in explicit delimiter tags to mitigate indirect prompt injection
 * (OWASP LLM01). Neutralizes any embedded closing tag so untrusted data cannot
 * break out of the fence.
 */
export function fenceUntrustedContent(
	content: string,
	source: string,
	attrs?: Record<string, string | undefined>,
): string {
	const safeBody = content.replace(
		CLOSING_TAG_REGEX,
		"&lt;/untrusted_external_data&gt;",
	);
	const attrParts = [`source="${sanitizeAttrValue(source)}"`];
	if (attrs) {
		for (const [key, value] of Object.entries(attrs)) {
			if (!value) continue;
			attrParts.push(`${key}="${sanitizeAttrValue(value)}"`);
		}
	}
	return `<untrusted_external_data ${attrParts.join(" ")}>\n${safeBody}\n</untrusted_external_data>`;
}

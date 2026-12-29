import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CONFIG } from "../config";
import type { McpServerConfig } from "../config/schema";
import logger from "../utils/logger";
import { fenceUntrustedContent } from "../utils/untrustedContent";
import { toolRegistry } from "./registry";
import type { AgentTool, ToolExecutionContext } from "./types";

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const MAX_TOOL_OUTPUT_CHARS = 12_000;

const log = logger.child("MCP");

interface ActiveMcpConnection {
	name: string;
	client: Client;
	registeredToolNames: string[];
}

const activeConnections: ActiveMcpConnection[] = [];

function sanitizeToolSegment(raw: string): string {
	return raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "_")
		.replace(/^_+|_+$/g, "");
}

function buildNamespacedToolName(serverName: string, toolName: string): string {
	const prefix = `mcp_${sanitizeToolSegment(serverName) || "server"}_`;
	const suffix = sanitizeToolSegment(toolName) || "tool";
	return `${prefix}${suffix}`.slice(0, 64);
}

function extractBlockText(block: unknown): string | null {
	if (!block || typeof block !== "object") return null;
	const rec = block as Record<string, unknown>;
	if (rec.type === "text" && typeof rec.text === "string") return rec.text;
	if (rec.type === "image") return "[Image returned by MCP tool]";
	if (
		rec.type !== "resource" ||
		!rec.resource ||
		typeof rec.resource !== "object"
	) {
		return null;
	}
	const res = rec.resource as Record<string, unknown>;
	if (typeof res.text === "string") return res.text;
	return typeof res.uri === "string" ? `[Resource: ${res.uri}]` : null;
}

function extractMcpTextContent(content: unknown): string {
	if (!Array.isArray(content)) {
		return typeof content === "string"
			? content
			: JSON.stringify(content ?? {});
	}

	const parts: string[] = [];
	for (const block of content) {
		const text = extractBlockText(block);
		if (text) parts.push(text);
	}
	return parts.join("\n").trim();
}

function createTransport(cfg: McpServerConfig) {
	if (cfg.transport === "http" || (!cfg.command && cfg.url)) {
		if (!cfg.url) {
			throw new Error(`MCP server '${cfg.name}' is missing 'url'.`);
		}
		return new StreamableHTTPClientTransport(new URL(cfg.url), {
			requestInit: cfg.headers ? { headers: cfg.headers } : undefined,
		});
	}

	if (!cfg.command) {
		throw new Error(`MCP server '${cfg.name}' is missing 'command'.`);
	}
	const safeEnv: Record<string, string> = {};
	for (const key of ["PATH", "HOME", "TZ", "LANG", "LC_ALL"]) {
		const val = process.env[key];
		if (typeof val === "string") safeEnv[key] = val;
	}
	if (cfg.env) {
		Object.assign(safeEnv, cfg.env);
	}
	return new StdioClientTransport({
		command: cfg.command,
		args: cfg.args ?? [],
		env: safeEnv,
	});
}

function normalizeMcpParameters(
	inputSchema?: Record<string, unknown>,
): AgentTool["parameters"] {
	const rawProps =
		inputSchema?.properties &&
		typeof inputSchema.properties === "object" &&
		!Array.isArray(inputSchema.properties)
			? (inputSchema.properties as AgentTool["parameters"]["properties"])
			: {};
	const rawRequired = Array.isArray(inputSchema?.required)
		? inputSchema.required.filter((k): k is string => typeof k === "string")
		: undefined;
	return {
		type: "OBJECT",
		properties: rawProps,
		...(rawRequired && rawRequired.length > 0 && { required: rawRequired }),
	};
}

function formatMcpToolResponse(
	serverName: string,
	toolName: string,
	rawContent: unknown,
	isError: boolean,
): Record<string, unknown> {
	const rawText = extractMcpTextContent(rawContent);
	const truncated = rawText.length > MAX_TOOL_OUTPUT_CHARS;
	const clipped = truncated
		? `${rawText.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n[...truncated...]`
		: rawText;

	return {
		success: !isError,
		...(isError ? { error: clipped || "MCP tool returned an error." } : {}),
		content: clipped
			? fenceUntrustedContent(clipped, "mcp_tool", {
					server: serverName,
					tool: toolName,
				})
			: "",
		...(truncated && { truncated: true }),
	};
}

function wrapMcpTool(
	serverCfg: McpServerConfig,
	client: Client,
	mcpTool: {
		name: string;
		description?: string;
		inputSchema?: Record<string, unknown>;
		annotations?: { readOnlyHint?: boolean };
	},
): AgentTool<Record<string, unknown>, unknown> {
	const namespacedName = buildNamespacedToolName(serverCfg.name, mcpTool.name);
	const timeoutMs = serverCfg.timeout_ms ?? DEFAULT_CALL_TIMEOUT_MS;
	const schema = normalizeMcpParameters(mcpTool.inputSchema);

	return {
		name: namespacedName,
		description: `[MCP:${serverCfg.name}] ${mcpTool.description || mcpTool.name}`,
		mutatesState: mcpTool.annotations?.readOnlyHint !== true,
		parameters: schema,
		execute: async (
			args: Record<string, unknown>,
			context?: ToolExecutionContext,
		) => {
			if (context?.signal?.aborted) {
				return { success: false, error: "MCP tool call was cancelled." };
			}
			const startedAt = Date.now();
			try {
				const result = await client.callTool(
					{ name: mcpTool.name, arguments: args ?? {} },
					undefined,
					{ timeout: timeoutMs, signal: context?.signal },
				);
				const isError = Boolean(result.isError);
				const formatted = formatMcpToolResponse(
					serverCfg.name,
					mcpTool.name,
					result.content,
					isError,
				);
				log.info(
					`Tool '${namespacedName}' finished in ${Date.now() - startedAt}ms (error=${isError}).`,
				);
				return formatted;
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				log.error(`Tool '${namespacedName}' failed:`, msg);
				return {
					success: false,
					error: `MCP tool '${mcpTool.name}' on '${serverCfg.name}' failed: ${msg}`,
				};
			}
		},
	};
}

async function connectSingleServer(cfg: McpServerConfig): Promise<void> {
	const client = new Client(
		{ name: "ket.ai", version: "1.0.0" },
		{ capabilities: {} },
	);
	const transport = createTransport(cfg);

	let timeoutId: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			client.connect(transport),
			new Promise<never>((_, reject) => {
				timeoutId = setTimeout(
					() =>
						reject(
							new Error(
								`Timed out connecting to MCP server '${cfg.name}' after ${DEFAULT_CONNECT_TIMEOUT_MS}ms`,
							),
						),
					DEFAULT_CONNECT_TIMEOUT_MS,
				);
			}),
		]);
		if (timeoutId) clearTimeout(timeoutId);

		const { tools } = await client.listTools(undefined, {
			timeout: DEFAULT_CONNECT_TIMEOUT_MS,
		});
		const registeredToolNames: string[] = [];

		for (const tool of tools) {
			const wrapped = wrapMcpTool(
				cfg,
				client,
				tool as {
					name: string;
					description?: string;
					inputSchema?: Record<string, unknown>;
					annotations?: { readOnlyHint?: boolean };
				},
			);
			if (toolRegistry.hasTool(wrapped.name)) {
				log.warn(
					`Skipping MCP tool '${wrapped.name}' from '${cfg.name}': name already registered.`,
				);
				continue;
			}
			toolRegistry.register(wrapped);
			registeredToolNames.push(wrapped.name);
		}

		activeConnections.push({
			name: cfg.name,
			client,
			registeredToolNames,
		});
		log.info(
			`Connected to '${cfg.name}' (${cfg.transport || "stdio"}): registered ${registeredToolNames.length} tool(s).`,
		);
	} catch (err) {
		if (timeoutId) clearTimeout(timeoutId);
		await client.close().catch(() => {});
		log.error(
			`Failed to initialize MCP server '${cfg.name}':`,
			err instanceof Error ? err.message : String(err),
		);
	}
}

/**
 * Connects to all enabled MCP servers from `config.json` (`mcp_servers`) and
 * registers their discovered tools into `ToolRegistry`. Failure of one server
 * never blocks startup or other servers.
 */
export async function initMcpClients(): Promise<void> {
	const servers = CONFIG.MCP_SERVERS.filter((s) => s.enabled !== false);
	if (servers.length === 0) return;

	log.info(`Initializing ${servers.length} MCP server(s)...`);
	await Promise.allSettled(servers.map((cfg) => connectSingleServer(cfg)));
}

/**
 * Unregisters all MCP tools and cleanly closes all active MCP client transports.
 */
export async function closeMcpClients(): Promise<void> {
	if (activeConnections.length === 0) return;
	const toClose = activeConnections.splice(0, activeConnections.length);
	log.info(`Closing ${toClose.length} MCP client connection(s)...`);

	await Promise.allSettled(
		toClose.map(async (conn) => {
			for (const name of conn.registeredToolNames) {
				toolRegistry.unregister(name);
			}
			try {
				await conn.client.close();
			} catch (err) {
				log.warn(`Error closing MCP client '${conn.name}':`, err);
			}
		}),
	);
}

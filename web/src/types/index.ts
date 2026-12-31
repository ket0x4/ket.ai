export interface TelegramUser {
	id: number;
	first_name: string;
	last_name?: string;
	username?: string;
	language_code?: string;
	is_premium?: boolean;
	photo_url?: string;
	is_opted_out?: boolean;
}

export type UserRole = "owner" | "admin" | "user";

export interface AuthContext {
	valid: boolean;
	user?: TelegramUser;
	role: UserRole;
	isOwner: boolean;
	adminChatIds: string[];
	memberChatIds: string[];
	isOptedOut?: boolean;
}

interface CategoryStats {
	PROFILE: number;
	DYNAMIC: number;
	TEMPORARY: number;
}

interface TopChat {
	chat_id: string;
	title?: string;
	message_count: number;
}

interface TokenUsageSummary {
	totalCalls: number;
	promptTokens: number;
	completionTokens: number;
	cachedTokens: number;
	cacheHitRate: number;
	byCallType: Record<
		string,
		{
			calls: number;
			promptTokens: number;
			completionTokens: number;
			cachedTokens: number;
		}
	>;
}

export interface StatsResponse {
	role: UserRole;
	totalChats?: number;
	allowedChats?: number;
	totalMemories: number;
	totalMessages: number;
	categoryStats?: CategoryStats;
	uptimeSeconds?: number;
	memoryUsageMb?: number;
	dbSizeBytes?: number;
	model?: string;
	topChats?: TopChat[];
	managedGroupsCount?: number;
	totalGroups?: number;
	tokenUsage?: TokenUsageSummary;
	tokenUsage24h?: TokenUsageSummary;
}

export type MemoryCategory = "PROFILE" | "DYNAMIC" | "TEMPORARY";

export interface Memory {
	id: number;
	chat_id: string;
	chat_title?: string;
	user_id?: number;
	user_first_name?: string;
	user_username?: string;
	memory_text: string;
	category: MemoryCategory;
	created_at: number;
	updated_at?: number;
}

interface ChatStats {
	totalMessages: number;
	uniqueUsers: number;
}

export interface Persona {
	id: string;
	name: string;
	description?: string | null;
	prompt: string;
	is_system: number; // 0 or 1
	created_by?: number | null;
	created_at: number;
	updated_at: number;
}

export interface Chat {
	chat_id: string;
	title?: string;
	is_allowed: boolean;
	reply_probability?: number;
	spontaneous_enabled?: boolean;
	active_persona_id?: string | null;
	isAdmin?: boolean;
	memoryCount?: number;
	stats?: ChatStats;
}

export interface BotSettings {
	openai_model?: string;
	openai_fast_model?: string;
	openai_vision_model?: string;
	openai_base_url?: string;
	openai_embedding_model?: string;
	openai_embedding_base_url?: string;
	reranker_url?: string;
	enable_query_rewrite?: boolean;
	default_reply_probability?: number;
	enable_spontaneous_replies?: boolean;
	chat_history_limit?: number;
	max_agent_steps?: number;
	max_context_tokens?: number;
	enable_prompt_cache_key?: boolean;
	daily_token_limit_per_chat?: number;
	log_level?: string;
	enable_code_execution?: boolean;
	enable_fetch_url?: boolean;
	enable_web_search?: boolean;
	searxng_url?: string;
	sandbox_url?: string;
	sandbox_timeout_ms?: number;
}

export interface LogEntry {
	id?: number;
	level: "DEBUG" | "INFO" | "WARN" | "ERROR" | string;
	timestamp: string;
	message: string;
	raw?: string;
}

export interface ToolTrace {
	toolName: string;
	args: Record<string, unknown> | unknown;
	result?: Record<string, unknown> | unknown;
	timestamp: string;
}

interface RetrievalTraceLatency {
	rewriteMs: number;
	embedMs: number;
	denseMs: number;
	ftsMs: number;
	rerankMs: number;
	totalMs: number;
}

interface RetrievalTraceCandidate {
	id: number;
	text: string;
	category: MemoryCategory;
	userId: number | null;
	cosSim: number;
	ftsRank: number | null;
	rrfScore: number;
	rerankScore: number | null;
	actrBonus: number;
	finalScore: number;
	selected: boolean;
	dropReason?: string;
}

export interface RetrievalTrace {
	id?: number;
	chatId: string;
	source: "turn" | "agentic" | "playground";
	rawQuery: string;
	semanticQuery: string;
	ftsQuery: string;
	usedLlmRewrite: boolean;
	usedReranker: boolean;
	rerankerModel?: string | null;
	denseCount: number;
	ftsCount: number;
	selectedCount: number;
	latency: RetrievalTraceLatency;
	candidates: RetrievalTraceCandidate[];
	createdAt?: number;
}

export interface RerankerHealth {
	configured: boolean;
	healthy: boolean;
	url: string;
	model?: string;
	embeddingsEnabled?: boolean;
	error?: string;
}

export interface BaseTabProps<T = unknown> {
	chats: Chat[];
	currentUser: TelegramUser | null;
	role: UserRole;
	adminChatIds: string[];
	isLoading?: boolean;
	onOpenAddModal: () => void;
	onOpenEditModal: (item: T) => void;
	onRefresh: () => void | Promise<void>;
}

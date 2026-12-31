import type {
	AuthContext,
	BotSettings,
	Chat,
	LogEntry,
	Memory,
	MemoryCategory,
	Persona,
	RerankerHealth,
	RetrievalTrace,
	StatsResponse,
	TelegramUser,
	ToolTrace,
} from "@/types";

declare global {
	interface Window {
		Telegram?: {
			WebApp?: {
				initData: string;
				initDataUnsafe?: {
					user?: TelegramUser;
				};
				ready: () => void;
				expand: () => void;
				close: () => void;
				setHeaderColor?: (color: string) => void;
				setBackgroundColor?: (color: string) => void;
				enableClosingConfirmation?: () => void;
			};
		};
	}
}

export const getTelegramWebApp = () => {
	if (typeof window !== "undefined" && window.Telegram?.WebApp) {
		return window.Telegram.WebApp;
	}
	return null;
};

const getInitData = (): string => {
	const tg = getTelegramWebApp();
	if (tg?.initData) {
		return tg.initData;
	}

	if (typeof window !== "undefined") {
		// 1. Check URL search query (?initData=... or ?tgWebAppData=...)
		const searchParams = new URLSearchParams(window.location.search);
		const paramInitData =
			searchParams.get("initData") || searchParams.get("tgWebAppData");
		if (paramInitData) {
			return decodeURIComponent(paramInitData);
		}

		// 2. Check URL hash (#tgWebAppData=... which Telegram Web frequently sets)
		if (window.location.hash) {
			const hashString = window.location.hash.replace(/^#/, "");
			const hashParams = new URLSearchParams(hashString);
			const hashInitData =
				hashParams.get("tgWebAppData") || hashParams.get("initData");
			if (hashInitData) {
				return decodeURIComponent(hashInitData);
			}
		}

		// 3. Check stored developer token
		const stored = localStorage.getItem("ket_dev_init_data");
		if (stored) return stored;
	}

	return "";
};

function buildAuthHeaders(headersInit?: HeadersInit, accept?: string): Headers {
	const headers = new Headers(headersInit);
	if (!headers.has("Content-Type")) {
		headers.set("Content-Type", "application/json");
	}
	if (accept) headers.set("Accept", accept);

	const initData = getInitData();
	if (initData) headers.set("x-telegram-init-data", initData);
	return headers;
}

async function throwResponseError(res: Response): Promise<never> {
	const errorBody = (await res.json().catch(() => ({
		error: `HTTP ${res.status}: ${res.statusText}`,
	}))) as { error?: string };
	throw new Error(errorBody.error || `HTTP ${res.status}`);
}

async function apiFetch<T>(
	endpoint: string,
	options: RequestInit = {},
): Promise<T> {
	const res = await fetch(endpoint, {
		...options,
		headers: buildAuthHeaders(options.headers),
	});

	if (!res.ok) await throwResponseError(res);

	return (await res.json()) as T;
}

export const api = {
	auth: {
		me: () => apiFetch<AuthContext>("/api/me"),
	},
	user: {
		setOptOut: (optedOut: boolean) =>
			apiFetch<{ success: boolean; isOptedOut: boolean; message: string }>(
				"/api/user/opt-out",
				{
					method: "POST",
					body: JSON.stringify({ optedOut }),
				},
			),
	},
	stats: {
		get: () => apiFetch<StatsResponse>("/api/stats"),
	},
	personas: {
		list: () =>
			apiFetch<{
				personas: Persona[];
				activePersonas: Record<string, string | null>;
			}>("/api/personas"),
		create: (data: { name: string; description?: string; prompt: string }) =>
			apiFetch<{ success: boolean; persona: Persona }>("/api/personas", {
				method: "POST",
				body: JSON.stringify(data),
			}),
		update: (
			id: string,
			data: {
				name?: string;
				description?: string | null;
				prompt?: string;
			},
		) =>
			apiFetch<{ success: boolean; persona: Persona }>(`/api/personas/${id}`, {
				method: "PATCH",
				body: JSON.stringify(data),
			}),
		delete: (id: string) =>
			apiFetch<{ success: boolean; message: string }>(`/api/personas/${id}`, {
				method: "DELETE",
			}),
		select: (data: { chatId: string; personaId: string | null }) =>
			apiFetch<{
				success: boolean;
				chatId: string;
				personaId: string | null;
			}>("/api/personas/select", {
				method: "POST",
				body: JSON.stringify(data),
			}),
	},
	chats: {
		list: () => apiFetch<Chat[]>("/api/chats"),
		update: (
			chatId: string,
			data: {
				is_allowed?: boolean;
				reply_probability?: number;
				spontaneous_enabled?: boolean;
			},
		) =>
			apiFetch<{ success: boolean; chat: Chat }>(`/api/chats/${chatId}`, {
				method: "PATCH",
				body: JSON.stringify(data),
			}),
	},
	memories: {
		list: (params?: {
			chatId?: string;
			category?: string;
			search?: string;
			scope?: string;
		}) => {
			const searchParams = new URLSearchParams();
			if (params?.chatId) searchParams.append("chat_id", params.chatId);
			if (params?.category) searchParams.append("category", params.category);
			if (params?.search) searchParams.append("search", params.search);
			if (params?.scope) searchParams.append("scope", params.scope);
			const qs = searchParams.toString();
			return apiFetch<Memory[]>(`/api/memories${qs ? `?${qs}` : ""}`);
		},
		create: (data: {
			chatId: string;
			memoryText: string;
			category?: MemoryCategory;
		}) =>
			apiFetch<{ success: boolean; message?: string }>("/api/memories", {
				method: "POST",
				body: JSON.stringify(data),
			}),
		update: (
			id: number,
			data: { memoryText?: string; category?: MemoryCategory },
		) =>
			apiFetch<{ success: boolean; message?: string }>(`/api/memories/${id}`, {
				method: "PATCH",
				body: JSON.stringify(data),
			}),
		delete: (id: number) =>
			apiFetch<{ success: boolean; message?: string }>(`/api/memories/${id}`, {
				method: "DELETE",
			}),
		prune: (chatId?: string) =>
			apiFetch<{ success: boolean; prunedCount: number }>(
				"/api/memories/prune",
				{
					method: "POST",
					body: JSON.stringify(chatId ? { chatId } : {}),
				},
			),
		reindex: () =>
			apiFetch<{ success: boolean; reindexed: number; remaining: number }>(
				"/api/memories/reindex",
				{ method: "POST" },
			),
		cleanup: (chatId?: string) =>
			apiFetch<{
				success: boolean;
				evaluated: number;
				deleted: number;
				chatsProcessed: number;
			}>("/api/memories/cleanup", {
				method: "POST",
				body: JSON.stringify(chatId ? { chatId } : {}),
			}),
		export: () => apiFetch<unknown>("/api/memories/export"),
		import: (
			memories: Array<{
				chatId?: string;
				memoryText?: string;
				category?: MemoryCategory;
			}>,
		) =>
			apiFetch<{ success: boolean; importedCount: number }>(
				"/api/memories/import",
				{
					method: "POST",
					body: JSON.stringify({ memories }),
				},
			),
		retrievalTraces: (params?: { chatId?: string; limit?: number }) => {
			const searchParams = new URLSearchParams();
			if (params?.chatId) searchParams.append("chat_id", params.chatId);
			if (params?.limit) searchParams.append("limit", String(params.limit));
			const qs = searchParams.toString();
			return apiFetch<{ traces: RetrievalTrace[]; reranker: RerankerHealth }>(
				`/api/memories/retrieval/traces${qs ? `?${qs}` : ""}`,
			);
		},
		retrievalPlayground: (data: {
			chatId: string;
			query: string;
			topK?: number;
			useReranker?: boolean;
			allowLlmRewrite?: boolean;
		}) =>
			apiFetch<{
				retrieved: Array<{
					id: number;
					text: string;
					category: MemoryCategory;
					score: number;
				}>;
				trace: RetrievalTrace;
			}>("/api/memories/retrieval/playground", {
				method: "POST",
				body: JSON.stringify(data),
			}),
	},
	settings: {
		get: () => apiFetch<BotSettings>("/api/settings"),
		update: (data: Partial<BotSettings>) =>
			apiFetch<{ success: boolean; message?: string; settings?: BotSettings }>(
				"/api/settings",
				{
					method: "PATCH",
					body: JSON.stringify(data),
				},
			),
	},
	logs: {
		get: (params?: {
			type?: "app" | "error";
			level?: string;
			search?: string;
			limit?: number;
		}) => {
			const searchParams = new URLSearchParams();
			if (params?.type === "error") searchParams.append("type", "error");
			if (params?.level && params.level !== "ALL")
				searchParams.append("level", params.level);
			if (params?.search) searchParams.append("search", params.search);
			if (params?.limit) searchParams.append("limit", params.limit.toString());
			const qs = searchParams.toString();
			return apiFetch<{ logs: LogEntry[] }>(`/api/logs${qs ? `?${qs}` : ""}`);
		},
	},
	traces: {
		get: () => apiFetch<{ traces: ToolTrace[] }>("/api/tool-traces"),
	},
};

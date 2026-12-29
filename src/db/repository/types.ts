export interface ChatRow {
	chat_id: string;
	title: string | null;
	reply_probability: number;
	spontaneous_enabled: number; // 0 or 1
	last_random_reply_at: number;
	current_topic: string | null;
	is_allowed: number; // 0 or 1
	active_persona_id: string | null;
	created_at: number;
}

export interface PersonaRow {
	id: string;
	name: string;
	description: string | null;
	prompt: string;
	is_system: number; // 0 or 1
	created_by: number | null;
	created_at: number;
	updated_at: number;
}

export interface MessageRow {
	id: number;
	chat_id: string;
	message_id: number;
	user_id: number;
	username: string | null;
	first_name: string | null;
	reply_to_message_id: number | null;
	text: string | null;
	photo_file_id: string | null;
	document_file_id?: string | null;
	document_file_name?: string | null;
	document_mime_type?: string | null;
	is_bot_reply: number; // 0 or 1
	sent_at: number;
}

export type MemoryCategory = "PROFILE" | "DYNAMIC" | "TEMPORARY";

export interface MemoryItem {
	id: number;
	chatId?: string;
	text: string;
	embedding: Float32Array;
	embeddingModel?: string | null;
	embeddingDim?: number | null;
	createdAt: number;
	updatedAt: number;
	userId: number | null;
	category: MemoryCategory;
	expiresAt: number | null;
	accessCount?: number;
	lastAccessedAt?: number | null;
}

export interface ChatParticipantRow {
	user_id: number;
	first_name: string | null;
	username: string | null;
	message_count: number;
	last_seen_at: number;
}

export interface MemoryRow {
	id: number;
	chat_id: string;
	content: string;
	embedding: Uint8Array | null;
	embedding_model?: string | null;
	embedding_dim?: number | null;
	created_at: number;
	updated_at: number;
	user_id: number | null;
	category: MemoryCategory;
	expires_at: number | null;
	access_count?: number;
	last_accessed_at?: number | null;
}

/**
 * The subset of the assembled `Repository` object that domain modules call via
 * `this`. Method implementations that delegate to other domain methods annotate
 * their `this` parameter with this type so the split modules stay type-safe.
 */
export interface RepositorySelf {
	getChat(chatId: string): ChatRow | null;
	upsertChat(chatId: string, title?: string, isAllowed?: boolean): ChatRow;
	createChat(chatId: string, title?: string, isAllowed?: boolean): ChatRow;
	updateChatSettings(
		chatId: string,
		settings: {
			title?: string;
			reply_probability?: number;
			spontaneous_enabled?: boolean | number;
			last_random_reply_at?: number;
			current_topic?: string | null;
		},
	): void;
	setChatAllowed(chatId: string, allowed: boolean): void;
	isUserOptedOut(userId?: number | null): boolean;
	getMemories(chatId: string): MemoryItem[];
	sanitizeFtsQuery(query: string): string;
	getPersonaById(id: string): PersonaRow | null;
	getChatParticipants(chatId: string, limit?: number): ChatParticipantRow[];
}

import type { Database } from "bun:sqlite";
import { foldTurkishText } from "../utils/text";

/**
 * Creates the current schema. Idempotent: safe to run on every startup.
 * There is no migration history; databases from older schemas must be
 * recreated or migrated manually.
 */
export function createSchema(db: Database): void {
	db.run(`
    CREATE TABLE IF NOT EXISTS users (
      user_id INTEGER PRIMARY KEY,
      username TEXT,
      first_name TEXT,
      is_opted_out INTEGER DEFAULT 0,
      last_updated INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS chats (
      chat_id TEXT PRIMARY KEY,
      title TEXT,
      reply_probability REAL DEFAULT 0.05,
      spontaneous_enabled INTEGER DEFAULT 1,
      last_random_reply_at INTEGER DEFAULT 0,
      current_topic TEXT DEFAULT NULL,
      is_allowed INTEGER DEFAULT 0,
      active_persona_id TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS personas (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      prompt TEXT NOT NULL,
      is_system INTEGER DEFAULT 0,
      created_by INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE INDEX IF NOT EXISTS idx_personas_created_by
    ON personas(created_by);
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      message_id INTEGER NOT NULL,
      user_id INTEGER NOT NULL,
      reply_to_message_id INTEGER,
      text TEXT,
      photo_file_id TEXT,
      document_file_id TEXT,
      document_file_name TEXT,
      document_mime_type TEXT,
      search_text TEXT NOT NULL DEFAULT '',
      is_bot_reply INTEGER DEFAULT 0,
      sent_at INTEGER NOT NULL,
      FOREIGN KEY(chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE,
      FOREIGN KEY(user_id) REFERENCES users(user_id),
      UNIQUE(chat_id, message_id)
    ) STRICT;
  `);

	const msgCols = new Set(
		(
			db.prepare("PRAGMA table_info(messages)").all() as Array<{
				name: string;
			}>
		).map((c) => c.name),
	);
	if (!msgCols.has("search_text")) {
		db.run(
			"ALTER TABLE messages ADD COLUMN search_text TEXT NOT NULL DEFAULT ''",
		);
	}

	db.run(`
    CREATE INDEX IF NOT EXISTS idx_messages_chat_id_sent_at_id
    ON messages(chat_id, sent_at DESC, id DESC);
  `);

	const msgFtsExists =
		(
			db
				.prepare(
					"SELECT 1 as ok FROM sqlite_master WHERE type='table' AND name='messages_fts'",
				)
				.get() as { ok: number } | null
		)?.ok === 1;
	let needsMsgFtsRebuild = !msgFtsExists;

	db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text,
      search_text,
      content='messages',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);

	db.run("DROP TRIGGER IF EXISTS trg_messages_ai;");
	db.run("DROP TRIGGER IF EXISTS trg_messages_ad;");
	db.run("DROP TRIGGER IF EXISTS trg_messages_au;");

	// Backfill search_text BEFORE creating triggers so external-content FTS5
	// never tries to delete unindexed rows during migration.
	const unindexedMsgs = db
		.prepare(
			"SELECT id, text FROM messages WHERE search_text = '' AND text IS NOT NULL AND text != ''",
		)
		.all() as Array<{ id: number; text: string }>;
	if (unindexedMsgs.length > 0) {
		const updateMsgSearch = db.prepare(
			"UPDATE messages SET search_text = ? WHERE id = ?",
		);
		const backfillMsgsTx = db.transaction(() => {
			for (const row of unindexedMsgs) {
				updateMsgSearch.run(foldTurkishText(row.text), row.id);
			}
		});
		backfillMsgsTx();
		needsMsgFtsRebuild = true;
	}

	db.run(`
    CREATE TRIGGER trg_messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text, search_text)
      VALUES (new.id, COALESCE(new.text, ''), new.search_text);
    END;
  `);
	db.run(`
    CREATE TRIGGER trg_messages_ad AFTER DELETE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, search_text)
      VALUES('delete', old.id, COALESCE(old.text, ''), old.search_text);
    END;
  `);
	db.run(`
    CREATE TRIGGER trg_messages_au AFTER UPDATE ON messages BEGIN
      INSERT INTO messages_fts(messages_fts, rowid, text, search_text)
      VALUES('delete', old.id, COALESCE(old.text, ''), old.search_text);
      INSERT INTO messages_fts(rowid, text, search_text)
      VALUES (new.id, COALESCE(new.text, ''), new.search_text);
    END;
  `);

	if (needsMsgFtsRebuild) {
		db.run("INSERT INTO messages_fts(messages_fts) VALUES('rebuild');");
	}

	db.run(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      content TEXT NOT NULL,
      search_content TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      embedding_model TEXT,
      embedding_dim INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      user_id INTEGER,
      category TEXT NOT NULL DEFAULT 'PROFILE'
        CHECK (category IN ('PROFILE', 'DYNAMIC', 'TEMPORARY')),
      expires_at INTEGER,
      access_count INTEGER NOT NULL DEFAULT 0,
      last_accessed_at INTEGER,
      CHECK (expires_at IS NULL OR expires_at >= created_at),
      FOREIGN KEY(chat_id) REFERENCES chats(chat_id) ON DELETE CASCADE
    ) STRICT;
  `);

	// Idempotent column additions for existing databases
	const memCols = new Set(
		(
			db.prepare("PRAGMA table_info(memories)").all() as Array<{
				name: string;
			}>
		).map((c) => c.name),
	);
	if (!memCols.has("search_content")) {
		db.run(
			"ALTER TABLE memories ADD COLUMN search_content TEXT NOT NULL DEFAULT ''",
		);
	}
	if (!memCols.has("embedding_model")) {
		db.run("ALTER TABLE memories ADD COLUMN embedding_model TEXT");
	}
	if (!memCols.has("embedding_dim")) {
		db.run("ALTER TABLE memories ADD COLUMN embedding_dim INTEGER");
	}
	if (!memCols.has("access_count")) {
		db.run(
			"ALTER TABLE memories ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0",
		);
	}
	if (!memCols.has("last_accessed_at")) {
		db.run("ALTER TABLE memories ADD COLUMN last_accessed_at INTEGER");
	}

	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memories_chat_created
    ON memories(chat_id, created_at ASC);
  `);
	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memories_chat_user
    ON memories(chat_id, user_id);
  `);
	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memories_chat_expires
    ON memories(chat_id, expires_at);
  `);
	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memories_user_created
    ON memories(user_id, created_at DESC);
  `);

	// Upgrade legacy 1-column memories_fts (missing search_content) seamlessly
	const ftsCols = new Set(
		(
			db.prepare("PRAGMA table_info(memories_fts)").all() as Array<{
				name: string;
			}>
		).map((c) => c.name),
	);
	let needsFtsRebuild = false;
	if (ftsCols.size > 0 && !ftsCols.has("search_content")) {
		db.run("DROP TABLE IF EXISTS memories_fts;");
		needsFtsRebuild = true;
	}

	db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      search_content,
      content='memories',
      content_rowid='id',
      tokenize='unicode61 remove_diacritics 2'
    );
  `);

	db.run("DROP TRIGGER IF EXISTS trg_memories_ai;");
	db.run("DROP TRIGGER IF EXISTS trg_memories_ad;");
	db.run("DROP TRIGGER IF EXISTS trg_memories_au;");

	// Backfill search_content BEFORE creating triggers so external-content FTS5
	// never tries to delete unindexed rows during migration.
	const unindexedRows = db
		.prepare(
			"SELECT id, content FROM memories WHERE search_content = '' AND content != ''",
		)
		.all() as Array<{ id: number; content: string }>;
	if (unindexedRows.length > 0) {
		const updateSearch = db.prepare(
			"UPDATE memories SET search_content = ? WHERE id = ?",
		);
		const backfillTx = db.transaction(() => {
			for (const row of unindexedRows) {
				updateSearch.run(foldTurkishText(row.content), row.id);
			}
		});
		backfillTx();
		needsFtsRebuild = true;
	}

	db.run(`
    CREATE TRIGGER trg_memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content, search_content)
      VALUES (new.id, new.content, new.search_content);
    END;
  `);
	db.run(`
    CREATE TRIGGER trg_memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, search_content)
      VALUES('delete', old.id, old.content, old.search_content);
    END;
  `);
	db.run(`
    CREATE TRIGGER trg_memories_au AFTER UPDATE OF content, search_content ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content, search_content)
      VALUES('delete', old.id, old.content, old.search_content);
      INSERT INTO memories_fts(rowid, content, search_content)
      VALUES (new.id, new.content, new.search_content);
    END;
  `);

	if (needsFtsRebuild) {
		db.run("INSERT INTO memories_fts(memories_fts) VALUES('rebuild');");
	}

	db.run(`
    CREATE TABLE IF NOT EXISTS memories_vec_meta (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      model TEXT NOT NULL,
      dim INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS chat_job_state (
      chat_id TEXT PRIMARY KEY,
      last_extracted_msg_id INTEGER NOT NULL DEFAULT 0,
      memories_since_consolidation INTEGER NOT NULL DEFAULT 0,
      last_topic_msg_id INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT,
      user_id INTEGER,
      model TEXT NOT NULL,
      call_type TEXT NOT NULL,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      cached_tokens INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE INDEX IF NOT EXISTS idx_token_usage_created_at
    ON token_usage(created_at DESC);
  `);
	db.run(`
    CREATE INDEX IF NOT EXISTS idx_token_usage_chat_created
    ON token_usage(chat_id, created_at DESC);
  `);

	db.run(`
    CREATE TABLE IF NOT EXISTS memory_retrieval_traces (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      source TEXT NOT NULL,
      raw_query TEXT NOT NULL,
      semantic_query TEXT NOT NULL,
      fts_query TEXT NOT NULL,
      used_llm_rewrite INTEGER NOT NULL DEFAULT 0,
      used_reranker INTEGER NOT NULL DEFAULT 0,
      reranker_model TEXT,
      dense_count INTEGER NOT NULL DEFAULT 0,
      fts_count INTEGER NOT NULL DEFAULT 0,
      selected_count INTEGER NOT NULL DEFAULT 0,
      latency_json TEXT NOT NULL,
      candidates_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;
  `);

	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memory_retrieval_traces_created
    ON memory_retrieval_traces(created_at DESC);
  `);
	db.run(`
    CREATE INDEX IF NOT EXISTS idx_memory_retrieval_traces_chat_created
    ON memory_retrieval_traces(chat_id, created_at DESC);
  `);
}

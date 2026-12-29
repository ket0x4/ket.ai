import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import * as sqliteVec from "sqlite-vec";
import logger from "../utils/logger";

const MACOS_SQLITE_PATHS = [
	"/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib",
	"/usr/local/opt/sqlite/lib/libsqlite3.dylib",
];

let customSqliteConfigured = false;

/**
 * On macOS, Apple's built-in libsqlite3 disables loadExtension().
 * Must be called BEFORE `new Database(...)`.
 */
export function configureSqliteForExtensions(): void {
	if (customSqliteConfigured || process.platform !== "darwin") return;
	customSqliteConfigured = true;

	for (const candidate of MACOS_SQLITE_PATHS) {
		if (existsSync(candidate)) {
			Database.setCustomSQLite(candidate);
			logger.info(`[DB] Using custom SQLite library: ${candidate}`);
			return;
		}
	}
	logger.warn(
		"[DB] Homebrew SQLite dylib not found; built-in macOS SQLite may reject sqlite-vec.",
	);
}

/**
 * Loads the mandatory `sqlite-vec` native extension into the given database.
 * Supports both normal Bun runtime (`sqlite-vec` package) and compiled
 * standalone Linux binaries where `vec0.so` is bundled at `/app/vec0.so`.
 */
export function loadSqliteVec(db: Database): void {
	try {
		sqliteVec.load(db);
		const versionRow = db.prepare("SELECT vec_version() as version").get() as {
			version: string;
		} | null;
		logger.info(
			`[DB] Loaded sqlite-vec extension (${versionRow?.version ?? "unknown"}).`,
		);
		return;
	} catch (pkgErr) {
		const bundledCandidates = [
			"/app/vec0.so",
			resolve(process.cwd(), "vec0.so"),
		];
		for (const candidate of bundledCandidates) {
			if (!existsSync(candidate)) continue;
			try {
				db.loadExtension(candidate);
				const versionRow = db
					.prepare("SELECT vec_version() as version")
					.get() as { version: string } | null;
				logger.info(
					`[DB] Loaded bundled sqlite-vec from ${candidate} (${versionRow?.version ?? "unknown"}).`,
				);
				return;
			} catch (extErr) {
				logger.error(
					`[DB] Failed loading bundled sqlite-vec at ${candidate}:`,
					extErr,
				);
			}
		}
		throw new Error(
			`FATAL: sqlite-vec extension is required and could not be loaded: ${pkgErr instanceof Error ? pkgErr.message : String(pkgErr)}`,
			{ cause: pkgErr },
		);
	}
}

let activeVecDim: number | null = null;

function readStoredVecDim(db: Database): number | null {
	try {
		const row = db
			.prepare("SELECT dim FROM memories_vec_meta WHERE id = 1")
			.get() as { dim: number } | null;
		return row && row.dim > 0 ? row.dim : null;
	} catch {
		return null;
	}
}

function vecTableExists(db: Database): boolean {
	const row = db
		.prepare(
			"SELECT 1 as ok FROM sqlite_master WHERE type = 'table' AND name = 'memories_vec'",
		)
		.get() as { ok: number } | null;
	return Boolean(row?.ok);
}

function createVecTable(db: Database, dim: number): void {
	db.run(`
		CREATE VIRTUAL TABLE memories_vec USING vec0(
			memory_id INTEGER PRIMARY KEY,
			chat_id TEXT PARTITION KEY,
			user_id INTEGER,
			category TEXT,
			embedding float[${dim}] distance_metric=cosine
		);
	`);
}

function backfillVecFromMemories(db: Database, dim: number): void {
	const expectedBytes = dim * 4;
	const rows = db
		.prepare(
			`SELECT id, chat_id, user_id, category, embedding
			 FROM memories
			 WHERE embedding IS NOT NULL AND length(embedding) = ?`,
		)
		.all(expectedBytes) as Array<{
		id: number;
		chat_id: string;
		user_id: number | null;
		category: string;
		embedding: Uint8Array;
	}>;

	if (rows.length === 0) return;

	const insertStmt = db.prepare(
		`INSERT INTO memories_vec (memory_id, chat_id, user_id, category, embedding)
		 VALUES (CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, ?)`,
	);

	const runTx = db.transaction(() => {
		for (const row of rows) {
			insertStmt.run(
				row.id,
				row.chat_id,
				row.user_id ?? 0,
				row.category,
				row.embedding,
			);
		}
	});
	runTx();
	logger.info(
		`[DB] Backfilled ${rows.length} memory vector(s) into memories_vec (dim=${dim}).`,
	);
}

/**
 * Ensures `memories_vec` exists with the given vector dimension.
 * If the embedding model dimension changed, recreates `memories_vec` and
 * backfills any memories matching the new dimension.
 */
export function ensureVecIndex(
	db: Database,
	dim: number,
	model?: string,
): void {
	if (!Number.isInteger(dim) || dim <= 0) return;

	const storedDim = activeVecDim ?? readStoredVecDim(db);
	const exists = vecTableExists(db);

	if (exists && storedDim === dim) {
		activeVecDim = dim;
		return;
	}

	if (exists) {
		logger.info(
			`[DB] Recreating memories_vec for new dimension ${dim} (previous: ${storedDim ?? "unknown"}).`,
		);
		db.run("DROP TABLE IF EXISTS memories_vec");
	}

	createVecTable(db, dim);
	db.prepare(
		`INSERT INTO memories_vec_meta (id, model, dim, updated_at)
		 VALUES (1, ?, ?, ?)
		 ON CONFLICT(id) DO UPDATE SET
		   model = excluded.model,
		   dim = excluded.dim,
		   updated_at = excluded.updated_at`,
	).run(model ?? "", dim, Math.floor(Date.now() / 1000));

	activeVecDim = dim;
	backfillVecFromMemories(db, dim);
}

/**
 * Initializes `memories_vec` on startup if existing embeddings are present in
 * the `memories` table.
 */
export function bootstrapVecIndex(db: Database): void {
	const storedDim = readStoredVecDim(db);
	if (storedDim && vecTableExists(db)) {
		activeVecDim = storedDim;
		return;
	}

	const sample = db
		.prepare(
			`SELECT embedding_dim, embedding_model, length(embedding) as byte_len
			 FROM memories
			 WHERE embedding IS NOT NULL AND length(embedding) >= 16
			 ORDER BY updated_at DESC LIMIT 1`,
		)
		.get() as {
		embedding_dim: number | null;
		embedding_model: string | null;
		byte_len: number;
	} | null;

	if (!sample) return;
	const dim =
		sample.embedding_dim && sample.embedding_dim > 0
			? sample.embedding_dim
			: Math.floor(sample.byte_len / 4);
	if (dim > 0) {
		ensureVecIndex(db, dim, sample.embedding_model ?? undefined);
	}
}

export function getActiveVecDim(db: Database): number | null {
	if (activeVecDim !== null) return activeVecDim;
	if (!vecTableExists(db)) return null;
	activeVecDim = readStoredVecDim(db);
	return activeVecDim;
}

export function upsertVecRow(
	db: Database,
	memoryId: number,
	chatId: string,
	userId: number | null,
	category: string,
	embedding: Float32Array,
	model?: string,
): void {
	if (embedding.length === 0) return;
	ensureVecIndex(db, embedding.length, model);
	const bytes = Buffer.from(
		embedding.buffer,
		embedding.byteOffset,
		embedding.byteLength,
	);
	db.prepare(
		"DELETE FROM memories_vec WHERE memory_id = CAST(? AS INTEGER)",
	).run(memoryId);
	db.prepare(
		`INSERT INTO memories_vec (memory_id, chat_id, user_id, category, embedding)
		 VALUES (CAST(? AS INTEGER), ?, CAST(? AS INTEGER), ?, ?)`,
	).run(memoryId, chatId, userId ?? 0, category, bytes);
}

export function deleteVecRows(db: Database, memoryIds: number[]): void {
	if (memoryIds.length === 0 || !vecTableExists(db)) return;
	const stmt = db.prepare(
		"DELETE FROM memories_vec WHERE memory_id = CAST(? AS INTEGER)",
	);
	for (const id of memoryIds) {
		stmt.run(id);
	}
}

export function deleteVecRowsForChat(db: Database, chatId: string): void {
	if (!vecTableExists(db)) return;
	db.prepare("DELETE FROM memories_vec WHERE chat_id = ?").run(chatId);
}

export interface VecKnnHit {
	memoryId: number;
	distance: number;
}

/**
 * Runs a partitioned KNN search for a single chat in `memories_vec`.
 */
export function knnSearchChat(
	db: Database,
	chatId: string,
	query: Float32Array,
	k: number,
): VecKnnHit[] {
	const dim = getActiveVecDim(db);
	if (!dim || dim !== query.length || k <= 0) return [];
	const queryBytes = Buffer.from(
		query.buffer,
		query.byteOffset,
		query.byteLength,
	);
	const rows = db
		.prepare(
			`SELECT memory_id, distance
			 FROM memories_vec
			 WHERE embedding MATCH ?
			   AND k = ?
			   AND chat_id = ?`,
		)
		.all(queryBytes, k, chatId) as Array<{
		memory_id: number;
		distance: number;
	}>;
	return rows.map((r) => ({ memoryId: r.memory_id, distance: r.distance }));
}

/**
 * Runs a cross-chat KNN search restricted strictly to a user's `PROFILE`
 * memories (ensuring DYNAMIC/TEMPORARY memories never leak across chats).
 */
export function knnSearchUserProfiles(
	db: Database,
	userId: number,
	query: Float32Array,
	k: number,
): VecKnnHit[] {
	const dim = getActiveVecDim(db);
	if (!dim || dim !== query.length || k <= 0 || userId <= 0) return [];
	const queryBytes = Buffer.from(
		query.buffer,
		query.byteOffset,
		query.byteLength,
	);
	const rows = db
		.prepare(
			`SELECT memory_id, distance
			 FROM memories_vec
			 WHERE embedding MATCH ?
			   AND k = ?
			   AND user_id = CAST(? AS INTEGER)
			   AND category = 'PROFILE'`,
		)
		.all(queryBytes, k, userId) as Array<{
		memory_id: number;
		distance: number;
	}>;
	return rows.map((r) => ({ memoryId: r.memory_id, distance: r.distance }));
}

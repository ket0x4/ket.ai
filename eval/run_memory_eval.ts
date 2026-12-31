/**
 * Offline & live memory retrieval benchmark harness.
 *
 * Usage:
 *   bun run eval:memory              # Fast deterministic FTS+ranking eval (no API keys required)
 *   bun run eval:memory --live       # Full pipeline with configured embeddings + reranker sidecar
 *   bun run eval:memory --live --judge  # Also runs LLM-as-judge context precision scoring
 */

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

interface CorpusItem {
	key: string;
	chatId: string;
	userId: number | null;
	category: "PROFILE" | "DYNAMIC" | "TEMPORARY";
	text: string;
	daysAgo: number;
	accessCount: number;
}

interface EvalCase {
	id: string;
	tag: string;
	chatId: string;
	senderUserId?: number;
	mentionedUserIds?: number[];
	replyToText?: string;
	query: string;
	expectedMemoryKeys: string[];
}

interface CaseOutcome {
	id: string;
	tag: string;
	recallAtK: number | null;
	mrr: number | null;
	ndcgAtK: number | null;
	falsePositive: boolean | null;
	latencyMs: number;
	retrievedKeys: string[];
	expectedKeys: string[];
	judgeScore?: number;
}

function computeDcg(relevances: number[]): number {
	return relevances.reduce(
		(acc, rel, idx) => acc + (rel > 0 ? 1 / Math.log2(idx + 2) : 0),
		0,
	);
}

function percentile(values: number[], p: number): number {
	if (values.length === 0) return 0;
	const sorted = [...values].sort((a, b) => a - b);
	const idx = Math.min(
		sorted.length - 1,
		Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
	);
	return sorted[idx] ?? 0;
}

async function main() {
	const args = new Set(process.argv.slice(2));
	const liveMode = args.has("--live");
	const judgeMode = args.has("--judge");

	// Isolate eval in a temporary SQLite DB + temp config so production data/bot.db
	// is never touched and offline mode works even without .env / config.json.
	const origCwd = process.cwd();
	const tempDir = mkdtempSync(join(tmpdir(), "ket-memory-eval-"));
	const tempDbPath = join(tempDir, "eval.db");
	process.env.NODE_ENV = "test";

	if (!liveMode) {
		process.env.TELEGRAM_BOT_TOKEN ||= "eval-dummy-token";
		process.env.OPENAI_API_KEY ||= "eval-dummy-key";
		writeFileSync(
			join(tempDir, "config.json"),
			JSON.stringify({
				telegram: { owner_id: 1, allowed_chat_ids: [] },
				llm: {
					base_url: "http://127.0.0.1:1/v1",
					model: "eval-dummy",
					reranker_url: "",
					enable_query_rewrite: false,
				},
				server: { db_path: tempDbPath },
			}),
			"utf8",
		);
		process.chdir(tempDir);
	}

	try {
		const { CONFIG } = await import("../src/config");
		(CONFIG as { DB_PATH: string }).DB_PATH = tempDbPath;
		if (!liveMode) {
			process.chdir(origCwd);
		}

		const { db } = await import("../src/db");
		const { Repository } = await import("../src/db/repository");
		const { generateEmbeddingsBatch } = await import(
			"../src/services/memory/embedding"
		);
		const { inspectMemoryRetrieval } = await import(
			"../src/services/memory/retrieval"
		);
		const { normalizeVector } = await import("../src/utils/vector");

		const corpus = JSON.parse(
			readFileSync(join(import.meta.dir, "memory_corpus.json"), "utf8"),
		) as CorpusItem[];
		const cases = readFileSync(
			join(import.meta.dir, "memory_golden.jsonl"),
			"utf8",
		)
			.trim()
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as EvalCase);

		const embeddings = liveMode
			? await generateEmbeddingsBatch(corpus.map((c) => c.text))
			: corpus.map(() => [] as number[]);

		const idToKey = new Map<number, string>();
		const now = Math.floor(Date.now() / 1000);

		for (let i = 0; i < corpus.length; i++) {
			const item = corpus[i];
			if (!item) continue;
			const rawEmb = embeddings[i] ?? [];
			const emb = rawEmb.length > 0 ? normalizeVector(rawEmb) : new Float32Array(0);
			const id = Repository.addMemory(item.chatId, item.text, emb, {
				userId: item.userId,
				category: item.category,
				ttlDays: item.category === "TEMPORARY" ? 7 : null,
			});
			const createdAt = now - item.daysAgo * 86400;
			db.prepare(
				"UPDATE memories SET created_at = ?, updated_at = ?, access_count = ?, last_accessed_at = ? WHERE id = ?",
			).run(createdAt, createdAt, item.accessCount, now - 86400, id);
			idToKey.set(id, item.key);
		}

		const outcomes: CaseOutcome[] = [];
		const openAi = judgeMode
			? (await import("../src/services/llm/openAiProvider")).openAiProvider
			: null;

		for (const c of cases) {
			const { retrieved, trace } = await inspectMemoryRetrieval(
				c.chatId,
				c.query,
				{
					senderUserId: c.senderUserId,
					mentionedUserIds: c.mentionedUserIds,
					replyToText: c.replyToText,
					topK: 5,
					allowLlmRewrite: liveMode,
					useDense: liveMode,
					useReranker: liveMode,
					dryRun: true,
					recordTrace: false,
				},
			);

			const retrievedKeys = retrieved
				.map((r) => idToKey.get(r.id))
				.filter((k): k is string => Boolean(k));
			const expectedSet = new Set(c.expectedMemoryKeys);

			let recallAtK: number | null = null;
			let mrr: number | null = null;
			let ndcgAtK: number | null = null;
			let falsePositive: boolean | null = null;

			if (expectedSet.size === 0) {
				falsePositive = retrievedKeys.length > 0;
			} else {
				const hits = retrievedKeys.filter((k) => expectedSet.has(k)).length;
				recallAtK = hits / expectedSet.size;
				const firstHitIdx = retrievedKeys.findIndex((k) => expectedSet.has(k));
				mrr = firstHitIdx === -1 ? 0 : 1 / (firstHitIdx + 1);
				const rels = retrievedKeys.map((k) => (expectedSet.has(k) ? 1 : 0));
				const ideal = new Array<number>(Math.min(5, expectedSet.size)).fill(1);
				const idcg = computeDcg(ideal);
				ndcgAtK = idcg > 0 ? computeDcg(rels) / idcg : 0;
			}

			let judgeScore: number | undefined;
			if (openAi && retrieved.length > 0) {
				const judged = await openAi.generateStructured<{ score?: number }>(
					`Query: "${c.query}"\nRetrieved memories:\n${retrieved.map((r) => `- ${r.text}`).join("\n")}\nRate context precision from 0.0 (irrelevant) to 1.0 (directly answers/helps the query).`,
					{
						type: "OBJECT",
						properties: { score: { type: "NUMBER" } },
						required: ["score"],
					},
					"Return a numeric relevance precision score between 0 and 1.",
				);
				if (typeof judged?.score === "number") {
					judgeScore = Math.max(0, Math.min(1, judged.score));
				}
			}

			outcomes.push({
				id: c.id,
				tag: c.tag,
				recallAtK,
				mrr,
				ndcgAtK,
				falsePositive,
				latencyMs: trace.latency.totalMs,
				retrievedKeys,
				expectedKeys: c.expectedMemoryKeys,
				judgeScore,
			});
		}

		const pos = outcomes.filter((o) => o.recallAtK !== null);
		const neg = outcomes.filter((o) => o.falsePositive !== null);
		const avg = (nums: number[]) =>
			nums.length > 0 ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;

		const meanRecall = avg(pos.map((o) => o.recallAtK ?? 0));
		const meanMrr = avg(pos.map((o) => o.mrr ?? 0));
		const meanNdcg = avg(pos.map((o) => o.ndcgAtK ?? 0));
		const fpRate = avg(neg.map((o) => (o.falsePositive ? 1 : 0)));
		const latencies = outcomes.map((o) => o.latencyMs);

		console.log(
			`\n=== Memory Retrieval Eval (${liveMode ? "LIVE" : "OFFLINE-FTS"} | ${cases.length} cases) ===`,
		);
		console.log(`Recall@5:              ${(meanRecall * 100).toFixed(1)}%`);
		console.log(`MRR:                   ${meanMrr.toFixed(3)}`);
		console.log(`NDCG@5:                ${meanNdcg.toFixed(3)}`);
		console.log(
			`False-Positive Rate:   ${(fpRate * 100).toFixed(1)}% (${neg.filter((n) => n.falsePositive).length}/${neg.length})`,
		);
		console.log(
			`Latency:               p50=${percentile(latencies, 50)}ms  p95=${percentile(latencies, 95)}ms`,
		);

		const judgeScores = outcomes
			.map((o) => o.judgeScore)
			.filter((s): s is number => typeof s === "number");
		if (judgeScores.length > 0) {
			console.log(`LLM Judge Precision:   ${(avg(judgeScores) * 100).toFixed(1)}%`);
		}

		const tags = [...new Set(outcomes.map((o) => o.tag))];
		console.log("\n--- By Tag ---");
		for (const tag of tags) {
			const group = outcomes.filter((o) => o.tag === tag);
			if (tag === "negative") {
				const fps = group.filter((o) => o.falsePositive).length;
				console.log(`  ${tag.padEnd(20)} FP=${fps}/${group.length}`);
			} else {
				const r = avg(group.map((o) => o.recallAtK ?? 0)) * 100;
				const m = avg(group.map((o) => o.mrr ?? 0));
				console.log(
					`  ${tag.padEnd(20)} Recall@5=${r.toFixed(1)}%  MRR=${m.toFixed(3)}  n=${group.length}`,
				);
			}
		}

		const misses = outcomes.filter(
			(o) =>
				(o.recallAtK !== null && o.recallAtK < 1) || o.falsePositive === true,
		);
		if (misses.length > 0) {
			console.log(`\n--- Misses / False Positives (${misses.length}) ---`);
			for (const m of misses) {
				console.log(
					`  [${m.id}] expected=[${m.expectedKeys.join(",")}] got=[${m.retrievedKeys.join(",")}]`,
				);
			}
		}

		db.close();
	} finally {
		rmSync(tempDir, { recursive: true, force: true });
	}
}

main().catch((err) => {
	console.error("Eval failed:", err);
	process.exit(1);
});

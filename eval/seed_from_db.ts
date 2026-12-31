/**
 * Samples and anonymizes real human queries from the local SQLite database
 * into eval/seeded_candidates.jsonl so you can hand-label them into your
 * golden eval suite.
 *
 * Usage: bun run eval:seed [--limit 40]
 */

import { Database } from "bun:sqlite";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

function anonymizeText(text: string): string {
	return text
		.replace(/@[a-zA-Z0-9_]{3,}/g, "@user")
		.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "<email>")
		.replace(/\+?\d[\d\s()-]{8,}\d/g, "<phone>")
		.replace(/https?:\/\/\S+/g, "<url>")
		.trim();
}

function main() {
	const limitIdx = process.argv.indexOf("--limit");
	const limit =
		limitIdx !== -1 && process.argv[limitIdx + 1]
			? Math.min(200, Math.max(1, Number(process.argv[limitIdx + 1]) || 40))
			: 40;

	const dbPath = join(process.cwd(), "data/bot.db");
	if (!existsSync(dbPath)) {
		console.error(`No SQLite database found at ${dbPath}.`);
		process.exit(1);
	}

	const db = new Database(dbPath, { readonly: true });
	try {
		const rows = db
			.prepare(
				`SELECT chat_id, user_id, text, sent_at
				 FROM messages
				 WHERE is_bot_reply = 0
				   AND text IS NOT NULL
				   AND length(trim(text)) >= 10
				 ORDER BY sent_at DESC
				 LIMIT ?`,
			)
			.all(limit * 3) as Array<{
			chat_id: string;
			user_id: number;
			text: string;
			sent_at: number;
		}>;

		const chatMap = new Map<string, string>();
		const userMap = new Map<number, number>();
		const samples: Array<Record<string, unknown>> = [];
		const seenText = new Set<string>();

		for (const row of rows) {
			const clean = anonymizeText(row.text);
			if (!clean || clean.length < 10 || seenText.has(clean.toLowerCase())) {
				continue;
			}
			seenText.add(clean.toLowerCase());

			if (!chatMap.has(row.chat_id)) {
				chatMap.set(row.chat_id, `chat_${chatMap.size + 1}`);
			}
			if (!userMap.has(row.user_id)) {
				userMap.set(row.user_id, 1000 + userMap.size + 1);
			}

			samples.push({
				id: `seed_${String(samples.length + 1).padStart(3, "0")}`,
				tag: "real_sample",
				chatId: chatMap.get(row.chat_id),
				senderUserId: userMap.get(row.user_id),
				query: clean,
				expectedMemoryKeys: [],
			});
			if (samples.length >= limit) break;
		}

		const outPath = join(import.meta.dir, "seeded_candidates.jsonl");
		writeFileSync(
			outPath,
			`${samples.map((s) => JSON.stringify(s)).join("\n")}\n`,
			"utf8",
		);
		console.log(`Wrote ${samples.length} anonymized query candidates to ${outPath}`);
	} finally {
		db.close();
	}
}

main();

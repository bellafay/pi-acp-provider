#!/usr/bin/env node
/**
 * Summarizes the local ACP usage ledger that pi-acp-provider appends to
 * `~/.pi/agent/acp-usage/usage.jsonl` (one JSON line per finished prompt).
 *
 * Reads files only: no model call, no network, no conversation content — the ledger has none.
 *
 *   node scripts/acp-usage.mjs             # everything, grouped by agent and model
 *   node scripts/acp-usage.mjs --by-session
 *   node scripts/acp-usage.mjs --last 20    # the last 20 prompts
 *   node scripts/acp-usage.mjs --file /path/to/usage.jsonl
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
	const index = args.indexOf(name);
	return index >= 0 ? args[index + 1] : fallback;
};
const ledger = flag("--file", join(homedir(), ".pi", "agent", "acp-usage", "usage.jsonl"));
/** The live file and the single rotated generation the recorder keeps. */
const files = [ledger, `${ledger}.1`];

const samples = [];
for (const file of files) {
	let text;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		continue;
	}
	for (const line of text.split("\n")) {
		if (!line.trim()) {
			continue;
		}
		try {
			samples.push(JSON.parse(line));
		} catch {
			// A torn last line from a concurrent write is not worth failing over.
		}
	}
}
if (samples.length === 0) {
	console.log(`No usage samples yet (looked in ${files[0]}).`);
	console.log("They appear after a prompt runs against an ACP model. `usageStats: false` in settings.json turns them off.");
	process.exit(0);
}
samples.sort((left, right) => String(left.at).localeCompare(String(right.at)));

const last = Number(flag("--last", "0")) || 0;
const shown = last > 0 ? samples.slice(-last) : samples;

const unknown = (value) => value === null || value === undefined;
const sum = (rows, key) => rows.reduce((total, row) => total + (unknown(row[key]) ? 0 : row[key]), 0);
const countUnknown = (rows, key) => rows.filter((row) => unknown(row[key])).length;
const pct = (value) => `${(value * 100).toFixed(1)}%`;

/** Aggregate over rows; a rate is recomputed from the summed counts, not averaged per prompt. */
function aggregate(rows) {
	const input = sum(rows, "input");
	const cacheRead = sum(rows, "cacheRead");
	const cacheWrite = sum(rows, "cacheWrite");
	const prompt = input + cacheRead + cacheWrite;
	const durations = rows.map((row) => row.durationMs).sort((a, b) => a - b);
	return {
		prompts: rows.length,
		input,
		output: sum(rows, "output"),
		cacheRead,
		cacheWrite,
		thought: sum(rows, "thought"),
		hitRate: prompt > 0 ? cacheRead / prompt : 0,
		medianMs: durations.length > 0 ? durations[Math.floor(durations.length / 2)] : 0,
		maxConcurrency: Math.max(0, ...rows.map((row) => row.concurrency ?? 1)),
		sessions: new Set(rows.map((row) => row.session)).size,
		unknownRows: countUnknown(rows, "input"),
	};
}

function table(title, groups) {
	console.log(`\n${title}`);
	console.log("group".padEnd(30) + "prompts".padStart(8) + "input".padStart(10) + "output".padStart(9) + "cacheRead".padStart(11) + "cacheWrite".padStart(11) + "thought".padStart(9) + "hit".padStart(8) + "median".padStart(9) + "sess".padStart(6) + "conc".padStart(6));
	for (const [name, rows] of groups) {
		const stats = aggregate(rows);
		const unknownNote = stats.unknownRows > 0 ? ` (${stats.unknownRows} UNKNOWN)` : "";
		console.log(
			name.slice(0, 29).padEnd(30) +
				String(stats.prompts).padStart(8) +
				String(stats.input).padStart(10) +
				String(stats.output).padStart(9) +
				String(stats.cacheRead).padStart(11) +
				String(stats.cacheWrite).padStart(11) +
				String(stats.thought).padStart(9) +
				String(pct(stats.hitRate)).padStart(8) +
				`${stats.medianMs}ms`.padStart(9) +
				String(stats.sessions).padStart(6) +
				String(stats.maxConcurrency).padStart(6) +
				unknownNote,
		);
	}
}

const groupBy = (key) => {
	const groups = new Map();
	for (const row of shown) {
		const name = String(row[key] ?? "unknown");
		if (!groups.has(name)) {
			groups.set(name, []);
		}
		groups.get(name).push(row);
	}
	return [...groups].sort((left, right) => right[1].length - left[1].length);
};

if (args.includes("--by-session")) {
	table("Per session", groupBy("session"));
} else {
	table("Per model", groupBy("model"));
	table("Per agent", groupBy("agent"));
}

const total = aggregate(shown);
console.log(`\nTotal: ${total.prompts} prompts over ${total.sessions} sessions`);
console.log(`  prompt side: ${total.input} uncached + ${total.cacheRead} cache read + ${total.cacheWrite} cache write = ${total.input + total.cacheRead + total.cacheWrite} tokens`);
console.log(`  output ${total.output} tokens (${total.thought} of them reported as thinking)`);
console.log(`  cache hit rate ${pct(total.hitRate)}; median prompt ${total.medianMs} ms; max concurrency ${total.maxConcurrency}`);
if (total.unknownRows > 0) {
	console.log(`  UNKNOWN: ${total.unknownRows} prompts reported no usage (counted as 0 in the sums, never guessed)`);
}
console.log("\nNote: these are the counts the agent reported per prompt. Google's own accounting may include calls this");
console.log("provider cannot see (its internal safety or title models), so local prompts are not a quota statement.");

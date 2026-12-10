import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePromptUsage } from "../src/acp.ts";
import { buildSample, cacheHitRate, createUsageRecorder, sessionHandle } from "../src/usage-stats.ts";

const event = {
	agent: "fake",
	model: "fake/model-a",
	sessionId: "session-1",
	stop: "end_turn",
	durationMs: 1234.4,
	usage: { input: 100, output: 20, cacheRead: 300, cacheWrite: 0, thought: 7 },
	contextUsed: 400,
	concurrency: 2,
};

void test("thought tokens are parsed when the agent reports them, either spelling", () => {
	assert.equal(parsePromptUsage({ usage: { inputTokens: 1, thoughtTokens: 9 } })?.thought, 9);
	assert.equal(parsePromptUsage({ usage: { inputTokens: 1, thoughtsTokens: 4 } })?.thought, 4);
	assert.equal(parsePromptUsage({ usage: { inputTokens: 1 } })?.thought, 0);
	assert.equal(parsePromptUsage({}), undefined);
});

void test("the session handle is short, stable and not the session id", () => {
	const handle = sessionHandle("a-session-id");
	assert.match(handle, /^[0-9a-f]{12}$/);
	assert.equal(handle, sessionHandle("a-session-id"), "the same session keeps its handle");
	assert.notEqual(handle, sessionHandle("a-session-idi"));
	assert.equal(handle.includes("a-session-id"), false, "the id itself is not recoverable from the handle");
});

void test("the cache hit rate covers the prompt side only", () => {
	assert.equal(cacheHitRate(0, 0, 0), null, "nothing to rate");
	assert.equal(cacheHitRate(25, 75, 0), 0.75);
	assert.equal(cacheHitRate(50, 50, 100), 0.25);
});

void test("a sample carries counts and timings, never content", () => {
	const sample = buildSample(event, { sessionPrompts: 3, concurrency: 2 });
	assert.deepEqual(
		[sample.agent, sample.model, sample.reported, sample.input, sample.output, sample.cacheRead, sample.cacheWrite, sample.thought],
		["fake", "fake/model-a", true, 100, 20, 300, 0, 7],
	);
	assert.equal(sample.durationMs, 1234);
	assert.equal(sample.sessionPrompts, 3);
	assert.equal(sample.concurrency, 2);
	assert.equal(sample.session, sessionHandle("session-1"));
	assert.equal(sample.cacheHitRate, 0.75);
	assert.deepEqual(Object.keys(sample).sort(), [
		"agent",
		"at",
		"cacheHitRate",
		"cacheRead",
		"cacheWrite",
		"concurrency",
		"contextUsed",
		"durationMs",
		"input",
		"model",
		"output",
		"reported",
		"retries",
		"session",
		"sessionPrompts",
		"stop",
		"thought",
	]);
});

void test("an agent that reports no usage is recorded as unknown, not as zero", () => {
	const sample = buildSample({ ...event, usage: undefined, contextUsed: undefined }, { sessionPrompts: 0, concurrency: 1 });
	assert.equal(sample.reported, false);
	assert.deepEqual([sample.input, sample.output, sample.cacheRead, sample.cacheWrite, sample.thought, sample.cacheHitRate], [null, null, null, null, null, null]);
	assert.equal(sample.contextUsed, null);
});

void test("the recorder appends one line per prompt and counts prompts per session", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "acp-usage-unit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "nested", "usage.jsonl");
	const recorder = createUsageRecorder({ path });
	recorder.record(event);
	recorder.record(event);
	const lines = readFileSync(path, "utf8").trim().split("\n");
	assert.equal(lines.length, 2);
	assert.deepEqual(
		lines.map((line) => (JSON.parse(line) as { sessionPrompts: number }).sessionPrompts),
		[0, 1],
		"the second prompt of the same session knows one came before",
	);
});

void test("the recorder rotates a file that grows past its limit", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "acp-usage-rotate-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "usage.jsonl");
	const recorder = createUsageRecorder({ path, maxBytes: 1 });
	recorder.record(event);
	writeFileSync(path, "x".repeat(64));
	recorder.record(event);
	assert.equal(readFileSync(`${path}.1`, "utf8").startsWith("x"), true, "the oversized file was moved aside");
	assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1, "the new file starts over");
});

void test("a read-only destination never fails the turn", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "acp-usage-bad-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const messages: Array<string> = [];
	const recorder = createUsageRecorder({ path: dir, log: (message) => messages.push(message) });
	assert.doesNotThrow(() => recorder.record(event), "writing onto a directory path fails silently");
	assert.equal(messages.length, 1);
	assert.match(messages[0] ?? "", /usage stats/);
});

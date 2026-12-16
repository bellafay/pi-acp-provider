import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Message, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { createFileSessionStore, createMemorySessionStore } from "../src/session-store.ts";
import { createAgyQuotaReader, formatUsageReport, parseAgyQuotaOutput } from "../src/usage.ts";
import { createProviderFactory, fakeAgent, firstModel, messageText } from "./helpers.ts";

const makeProvider = createProviderFactory(false);

const ctx = (messages: Array<Message>, systemPrompt?: string, tools?: Array<Tool>): TranscriptContext => {
	const input: { messages: Array<Message>; systemPrompt?: string; tools?: Array<Tool> } = { messages };
	if (systemPrompt !== undefined) {
		input.systemPrompt = systemPrompt;
	}
	if (tools !== undefined) {
		input.tools = tools;
	}
	return normalizeContext(input);
};

const userMsg = (text: string, timestamp: number): Message => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

const emptyTool = (name: string): Tool => ({
	name,
	description: `Tool ${name}`,
	parameters: { type: "object", properties: {} },
});

void test("system prompt and Skills are sent once, skipped on incremental turns, and re-sent only when changed", async () => {
	const handle = makeProvider([fakeAgent({ id: "agy" })]);
	const model = firstModel(handle);
	const baseSystem = "Pi System Prompt\n<skills>skill-alpha, skill-beta</skills>";

	const u1 = userMsg("ECHO turn-1", 10);
	const s1 = handle.provider.stream(model, ctx([u1], baseSystem), { sessionId: "conv-1" });
	const r1 = await s1.result();
	const text1 = messageText(r1);
	assert.match(text1, /skill-alpha, skill-beta/);
	assert.match(text1, /ECHO turn-1/);

	const u2 = userMsg("ECHO turn-2", 20);
	const s2 = handle.provider.stream(model, ctx([u1, r1, u2], baseSystem), { sessionId: "conv-1" });
	const r2 = await s2.result();
	const text2 = messageText(r2);
	assert.doesNotMatch(text2, /skill-alpha, skill-beta/);
	assert.match(text2, /ECHO turn-2/);

	const updatedSystem = `${baseSystem}\nNew rule: always verify diffs.`;
	const u3 = userMsg("ECHO turn-3", 30);
	const s3 = handle.provider.stream(model, ctx([u1, r1, u2, r2, u3], updatedSystem), { sessionId: "conv-1" });
	const r3 = await s3.result();
	const text3 = messageText(r3);
	assert.match(text3, /New rule: always verify diffs/);
	assert.match(text3, /ECHO turn-3/);
});

void test("cross-restart session/load restores persisted ACP session without resending history or unchanged Skills", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-store-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const storePath = join(dir, "acp-sessions.json");

	const agentConfig = fakeAgent({
		id: "agy",
		env: { FAKE_LOAD_SESSION: "1", FAKE_AGENT_NAME: "stable-agy-test" },
	});
	const sys = "Pi System Prompt + AGENTS.md + SecretSkillDirective";

	// Process 1: establish session and run turn 1.
	const store1 = createFileSessionStore(storePath);
	const handle1 = makeProvider([agentConfig], { sessionStore: store1 });
	const model1 = firstModel(handle1);
	const u1 = userMsg("ECHO first-turn-secret-text", 100);
	const r1 = await handle1.provider.stream(model1, ctx([u1], sys), { sessionId: "pi-sess-resume" }).result();
	const match1 = /ECHO\[(sess-\d+)\]/.exec(messageText(r1));
	assert.ok(match1?.[1]);
	const originalSessionId = match1[1];

	// Verify persisted file has restrictive permissions and contains NO plaintext prompts, messages, or secrets.
	const mode = statSync(storePath).mode & 0o777;
	assert.equal(mode, 0o600);
	const rawStore = readFileSync(storePath, "utf8");
	assert.doesNotMatch(rawStore, /SecretSkillDirective/);
	assert.doesNotMatch(rawStore, /first-turn-secret-text/);
	assert.match(rawStore, new RegExp(originalSessionId));

	handle1.dispose();

	// Process 2: fresh provider + fresh file store reads persisted metadata and calls session/load.
	const store2 = createFileSessionStore(storePath);
	const handle2 = makeProvider([agentConfig], { sessionStore: store2 });
	const model2 = firstModel(handle2);
	const u2 = userMsg("ECHO second-turn-after-restart", 200);
	const r2 = await handle2.provider.stream(model2, ctx([u1, r1, u2], sys), { sessionId: "pi-sess-resume" }).result();
	const text2 = messageText(r2);

	assert.match(text2, new RegExp(`ECHO\\[${originalSessionId}\\]`));
	assert.doesNotMatch(text2, /SecretSkillDirective/);
	assert.doesNotMatch(text2, /first-turn-secret-text/);
	assert.match(text2, /second-turn-after-restart/);
	assert.equal(handle2.usage("agy")?.acpSessionId, originalSessionId);
	assert.equal(handle2.usage("agy")?.sessionLifecycle, "resumed");
});

void test("expired persisted session falls back cleanly to session/new and seeds only unseen history", async () => {
	const store = createMemorySessionStore();
	const sys = "Pi Skills v1";

	const handle1 = makeProvider(
		[fakeAgent({ id: "agy", env: { FAKE_LOAD_SESSION: "1", FAKE_AGENT_NAME: "stable-agy-test" } })],
		{ sessionStore: store },
	);
	const u1 = userMsg("ECHO old-question", 100);
	const r1 = await handle1.provider.stream(firstModel(handle1), ctx([u1], sys), { sessionId: "pi-sess-expired" }).result();
	handle1.dispose();

	// Process 2 simulates an expired session where session/load returns an RPC error.
	const handle2 = makeProvider(
		[fakeAgent({ id: "agy", env: { FAKE_LOAD_SESSION: "1", FAKE_FAIL_LOAD_SESSION: "1", FAKE_AGENT_NAME: "stable-agy-test" } })],
		{ sessionStore: store },
	);
	const u2 = userMsg("ECHO follow-up", 200);
	const r2 = await handle2.provider.stream(firstModel(handle2), ctx([u1, r1, u2], sys), { sessionId: "pi-sess-expired" }).result();
	const text2 = messageText(r2);

	assert.match(text2, /conversation-history/);
	assert.match(text2, /old-question/);
	assert.match(text2, /follow-up/);
	assert.equal(handle2.usage("agy")?.sessionLifecycle, "rebuilt");
});

void test("excludePiTools hides duplicate native helpers while keeping Pi and custom tools bridged", async () => {
	const handle = makeProvider([
		fakeAgent({
			id: "agy",
			piTools: "both",
			mcpTransport: "stdio",
			excludePiTools: ["google_search", "generate_image"],
		}),
	]);
	const model = firstModel(handle);
	const tools = [
		emptyTool("read"),
		emptyTool("edit"),
		emptyTool("bash"),
		emptyTool("google_search"),
		emptyTool("generate_image"),
		emptyTool("my_custom_pi_tool"),
	];
	const res = await handle.provider
		.stream(model, ctx([userMsg("WATCHTOOLS", 10)], "sys", tools), { sessionId: "conv-tools" })
		.result();
	const text = messageText(res);
	assert.match(text, /TOOLS<<<.*read.*>>>/);
	assert.match(text, /TOOLS<<<.*edit.*>>>/);
	assert.match(text, /TOOLS<<<.*bash.*>>>/);
	assert.match(text, /TOOLS<<<.*my_custom_pi_tool.*>>>/);
	assert.doesNotMatch(text, /google_search/);
	assert.doesNotMatch(text, /generate_image/);
});

void test("ACP session mode is synchronized via configOptions only when advertised", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-acp-mode-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const settingsLog = join(dir, "settings.log");

	const handle = makeProvider([
		fakeAgent({
			id: "agy",
			mode: "auto",
			env: { FAKE_MODELS: "config", FAKE_MODES: "1", FAKE_SETTINGS_LOG: settingsLog },
		}),
	]);
	const model = firstModel(handle);
	const u1 = userMsg("ECHO mode-check", 10);
	const r1 = await handle.provider.stream(model, ctx([u1]), { sessionId: "conv-mode" }).result();
	const logged = readFileSync(settingsLog, "utf8");
	assert.match(logged, /mode=auto/);
	assert.equal(handle.usage("agy")?.mode, "auto");

	// Switch to safe mode ("default") at runtime on the same session.
	const updated = handle.setAgentMode("agy", "default");
	assert.equal(updated.ok, true);
	const u2 = userMsg("ECHO mode-check-2", 20);
	await handle.provider.stream(model, ctx([u1, r1, u2]), { sessionId: "conv-mode" }).result();
	assert.match(readFileSync(settingsLog, "utf8"), /mode=default/);
	assert.equal(handle.usage("agy")?.mode, "default");
});

void test("autoApproveTools: false fails closed without an interactive policy", async () => {
	const handle = makeProvider([fakeAgent({ id: "agy", autoApproveTools: false })]);
	const res = await handle.provider.stream(firstModel(handle), ctx([userMsg("PERMISSION", 10)]), { sessionId: "conv-perm" }).result();
	assert.match(messageText(res), /\[approved=deny\]/);
});

void test("structured usage separates fresh input from cached tokens and tracks thought tokens", async () => {
	const handle = makeProvider([fakeAgent({ id: "agy", env: { FAKE_THOUGHT_TOKENS: "345" } })]);
	await handle.provider.stream(firstModel(handle), ctx([userMsg("USAGE", 10)]), { sessionId: "conv-usage" }).result();
	const snap = handle.usage("agy");
	assert.ok(snap);
	assert.equal(snap.lastTurn.input, 10);
	assert.equal(snap.lastTurn.output, 20);
	assert.equal(snap.lastTurn.thought, 345);
	assert.equal(snap.lastTurn.cacheRead, 30_000);
	assert.equal(snap.lastTurn.cacheWrite, 40);
	assert.equal(snap.contextUsed, 1234);
	assert.equal(snap.contextWindow, 200_000);

	const report = formatUsageReport(snap, undefined);
	assert.match(report, /input=10/);
	assert.match(report, /thought=345/);
	assert.match(report, /cacheRead=30,000/);
	assert.match(report, /Context: 1,234 \/ 200,000/);
});

void test("official agy usage parser strips spinner noise, caches results, and rejects non-agy commands", async () => {
	const raw = [
		"\r⠋ Fetching usage...\r⠙ Fetching usage...\rQuota:",
		"Gemini Models          Weekly Limit Remaining     15%   2026-12-16 12:27 CST",
		"Gemini Models          Five Hour Limit Remaining  94%   2026-12-16 13:16 CST",
		"Claude and GPT models  Weekly Limit Remaining     93%   2026-12-17 11:08 CST",
		"Claude and GPT models  Five Hour Limit Remaining  100%  ",
	].join("\n");

	const entries = parseAgyQuotaOutput(raw);
	assert.equal(entries.length, 4);
	assert.deepEqual(entries[0], {
		group: "Gemini Models",
		window: "Weekly Limit Remaining",
		remainingPercent: 15,
		resetAt: "2026-12-16 12:27 CST",
	});
	assert.equal(entries[3]?.remainingPercent, 100);
	assert.equal(entries[3]?.resetAt, undefined);

	// Also verify non-TTY TSV output produced by `agy usage` when stdout is piped.
	const tsv = [
		"Gemini Models\tWeekly Limit Remaining\t13%\t2026-12-16T04:27:06Z",
		"Gemini Models\tFive Hour Limit Remaining\t85%\t2026-12-16T05:16:21Z",
	].join("\n");
	const tsvEntries = parseAgyQuotaOutput(tsv);
	assert.equal(tsvEntries.length, 2);
	assert.equal(tsvEntries[0]?.remainingPercent, 13);
	assert.equal(tsvEntries[0]?.resetAt, "2026-12-16T04:27:06Z");

	let calls = 0;
	const reader = createAgyQuotaReader({
		ttlMs: 60_000,
		runCommand: async () => {
			calls++;
			return raw;
		},
	});
	const q1 = await reader.readQuota("/Users/bella/.local/bin/agy");
	const q2 = await reader.readQuota("/Users/bella/.local/bin/agy");
	assert.equal(calls, 1);
	assert.equal(q1.available, true);
	assert.equal(q2.entries.length, 4);

	const nonAgy = await reader.readQuota("/usr/local/bin/copilot");
	assert.equal(nonAgy.available, false);
	assert.equal(calls, 1);
});

/**
 * Structured ACP token/context usage tracking and read-only official `agy usage` quota reader.
 *
 * Design & safety invariants:
 * - Never triggers an LLM inference call to display usage or quota.
 * - Never accesses undocumented endpoints or extracts credentials.
 * - Strictly separates fresh input tokens from cached-read and cached-write tokens.
 * - Reports unavailable metrics explicitly instead of fabricating numbers.
 */

import { execFile } from "node:child_process";
import { basename } from "node:path";
import { promisify } from "node:util";
import type { AcpUsage } from "./acp.ts";

const execFileAsync = promisify(execFile);

export type AcpSessionLifecycle = "new" | "reused" | "resumed" | "rebuilt";

export interface TurnUsageBreakdown {
	input: number | undefined;
	output: number | undefined;
	thought: number | undefined;
	cacheRead: number | undefined;
	cacheWrite: number | undefined;
	piToolCalls: number;
	nativeToolCalls: number;
}

export interface SessionUsageTotals {
	input: number;
	output: number;
	thought: number | undefined;
	cacheRead: number;
	cacheWrite: number;
	piToolCalls: number;
	nativeToolCalls: number;
	turns: number;
}

export interface AcpUsageSnapshot {
	agentId: string;
	agentName: string;
	modelId: string;
	acpSessionId: string;
	sessionLifecycle: AcpSessionLifecycle;
	mode: string | undefined;
	contextUsed: number | undefined;
	contextWindow: number | undefined;
	lastTurn: TurnUsageBreakdown;
	sessionTotal: SessionUsageTotals;
	updatedAt: number;
}

export interface AgyQuotaEntry {
	group: string;
	window: string;
	remainingPercent: number;
	resetAt: string | undefined;
}

export interface AgyQuotaResult {
	available: boolean;
	entries: Array<AgyQuotaEntry>;
	fetchedAt: number;
	error?: string | undefined;
}

/** Strips ANSI CSI/OSC escape sequences and carriage-return spinner frames. */
export function stripTerminalNoise(raw: string): string {
	// Keep only the last segment after \r on each line so spinner frames collapse cleanly.
	const lines = raw.split("\n").map((line) => {
		const parts = line.split("\r");
		return parts.at(-1) ?? "";
	});
	// oxlint-disable-next-line no-control-regex
	return lines.join("\n").replaceAll(/\u001b\[[0-9;?]*[A-Za-z]/g, "").replaceAll(/\u001b\][^\u0007]*\u0007/g, "");
}

/**
 * Parses official `agy usage` CLI output in both non-TTY TSV format:
 *   Gemini Models\tWeekly Limit Remaining\t15%\t2026-12-16T04:27:06Z
 * and TTY table format:
 *   Quota:
 *   Gemini Models          Weekly Limit Remaining     15%   2026-12-16 12:27 CST
 */
export function parseAgyQuotaOutput(raw: string): Array<AgyQuotaEntry> {
	const cleaned = stripTerminalNoise(raw);
	const entries: Array<AgyQuotaEntry> = [];
	const rowPattern = /^(.+?)\s{2,}(.+?Limit Remaining)\s+(\d+(?:\.\d+)?)%(?:\s+(.+?))?\s*$/;
	for (const line of cleaned.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed === "Quota:") {
			continue;
		}
		if (line.includes("\t")) {
			const cols = line.split("\t").map((col) => col.trim());
			const [group, window, pctRaw, resetAt] = cols;
			const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(pctRaw ?? "");
			const remainingPercent = pctMatch ? Number(pctMatch[1]) : Number.NaN;
			if (group && window && Number.isFinite(remainingPercent)) {
				entries.push({
					group,
					window,
					remainingPercent,
					resetAt: resetAt || undefined,
				});
				continue;
			}
		}
		const match = rowPattern.exec(trimmed);
		if (!match) {
			continue;
		}
		const [, group, window, pct, resetAt] = match;
		const remainingPercent = Number(pct);
		if (!group || !window || !Number.isFinite(remainingPercent)) {
			continue;
		}
		entries.push({
			group: group.trim(),
			window: window.trim(),
			remainingPercent,
			resetAt: resetAt?.trim() || undefined,
		});
	}
	return entries;
}

export function isOfficialAgyCommand(command: string): boolean {
	return basename(command).replace(/\.(exe|cmd|bat)$/i, "") === "agy";
}

export interface QuotaReaderOptions {
	ttlMs?: number;
	timeoutMs?: number;
	runCommand?: (command: string, args: Array<string>, env: Record<string, string | undefined>, timeoutMs: number) => Promise<string>;
}

export function createAgyQuotaReader(options: QuotaReaderOptions = {}) {
	const ttlMs = options.ttlMs ?? 60_000;
	const timeoutMs = options.timeoutMs ?? 15_000;
	const runCommand =
		options.runCommand ??
		(async (command, args, env, timeout) => {
			const { stdout } = await execFileAsync(command, args, {
				env: { ...process.env, ...env },
				timeout,
				maxBuffer: 1024 * 1024,
			});
			return stdout;
		});
	const cache = new Map<string, AgyQuotaResult>();
	const inflight = new Map<string, Promise<AgyQuotaResult>>();

	async function readQuota(
		command: string,
		env: Record<string, string> = {},
		forceRefresh = false,
	): Promise<AgyQuotaResult> {
		if (!isOfficialAgyCommand(command)) {
			return {
				available: false,
				entries: [],
				fetchedAt: Date.now(),
				error: "Official quota CLI is only supported for the `agy` command.",
			};
		}
		const cached = cache.get(command);
		if (!forceRefresh && cached && Date.now() - cached.fetchedAt < ttlMs) {
			return cached;
		}
		const existing = inflight.get(command);
		if (existing) {
			return existing;
		}
		const promise = (async (): Promise<AgyQuotaResult> => {
			try {
				const output = await runCommand(command, ["usage"], env, timeoutMs);
				const entries = parseAgyQuotaOutput(output);
				const result: AgyQuotaResult = {
					available: entries.length > 0,
					entries,
					fetchedAt: Date.now(),
				};
				if (entries.length === 0) {
					result.error = "Official `agy usage` returned no parseable quota rows.";
				}
				cache.set(command, result);
				return result;
			} catch (error) {
				return {
					available: false,
					entries: [],
					fetchedAt: Date.now(),
					error: error instanceof Error ? error.message : String(error),
				};
			} finally {
				inflight.delete(command);
			}
		})();
		inflight.set(command, promise);
		return promise;
	}

	return { readQuota };
}

/** Merges a turn's raw ACP usage into an existing snapshot (preserving exact fresh-input vs cached separation). */
export function recordTurnUsage(
	previous: AcpUsageSnapshot | undefined,
	input: {
		agentId: string;
		agentName: string;
		modelId: string;
		acpSessionId: string;
		sessionLifecycle: AcpSessionLifecycle;
		mode: string | undefined;
		contextUsed: number | undefined;
		contextWindow: number | undefined;
		usage: AcpUsage | undefined;
		piToolCalls: number;
		nativeToolCalls: number;
	},
): AcpUsageSnapshot {
	const sameSession = previous?.acpSessionId === input.acpSessionId && previous.agentId === input.agentId;
	const baseTotals: SessionUsageTotals = sameSession
		? previous.sessionTotal
		: {
				input: 0,
				output: 0,
				thought: undefined,
				cacheRead: 0,
				cacheWrite: 0,
				piToolCalls: 0,
				nativeToolCalls: 0,
				turns: 0,
			};
	const turnInput = input.usage?.input;
	const turnOutput = input.usage?.output;
	const turnThought = input.usage?.thought;
	const turnCacheRead = input.usage?.cacheRead;
	const turnCacheWrite = input.usage?.cacheWrite;

	const totalThought =
		turnThought !== undefined ? (baseTotals.thought ?? 0) + turnThought : baseTotals.thought;

	return {
		agentId: input.agentId,
		agentName: input.agentName,
		modelId: input.modelId,
		acpSessionId: input.acpSessionId,
		sessionLifecycle: input.sessionLifecycle,
		mode: input.mode,
		contextUsed: input.contextUsed ?? (sameSession ? previous.contextUsed : undefined),
		contextWindow: input.contextWindow ?? (sameSession ? previous.contextWindow : undefined),
		lastTurn: {
			input: turnInput,
			output: turnOutput,
			thought: turnThought,
			cacheRead: turnCacheRead,
			cacheWrite: turnCacheWrite,
			piToolCalls: input.piToolCalls,
			nativeToolCalls: input.nativeToolCalls,
		},
		sessionTotal: {
			input: baseTotals.input + (turnInput ?? 0),
			output: baseTotals.output + (turnOutput ?? 0),
			thought: totalThought,
			cacheRead: baseTotals.cacheRead + (turnCacheRead ?? 0),
			cacheWrite: baseTotals.cacheWrite + (turnCacheWrite ?? 0),
			piToolCalls: baseTotals.piToolCalls + input.piToolCalls,
			nativeToolCalls: baseTotals.nativeToolCalls + input.nativeToolCalls,
			turns: baseTotals.turns + 1,
		},
		updatedAt: Date.now(),
	};
}

const fmtNum = (value: number | undefined): string => (value === undefined ? "unavailable" : value.toLocaleString("en-US"));

/** Formats a human-readable, zero-inference usage & quota report for Pi notifications. */
export function formatUsageReport(snapshot: AcpUsageSnapshot | undefined, quota: AgyQuotaResult | undefined): string {
	const lines: Array<string> = [];
	if (snapshot) {
		const ctxUsed = fmtNum(snapshot.contextUsed);
		const ctxWin = fmtNum(snapshot.contextWindow);
		const ctxPct =
			snapshot.contextUsed !== undefined && snapshot.contextWindow !== undefined && snapshot.contextWindow > 0
				? ` (${((snapshot.contextUsed / snapshot.contextWindow) * 100).toFixed(1)}%)`
				: "";
		lines.push(
			`ACP Session: ${snapshot.acpSessionId} [${snapshot.sessionLifecycle}]`,
			`Agent / Model: ${snapshot.agentName} / ${snapshot.modelId}${snapshot.mode ? ` (mode: ${snapshot.mode})` : ""}`,
			`Context: ${ctxUsed} / ${ctxWin}${ctxPct}`,
			`Last Turn Tokens: input=${fmtNum(snapshot.lastTurn.input)}, output=${fmtNum(snapshot.lastTurn.output)}, thought=${fmtNum(snapshot.lastTurn.thought)}, cacheRead=${fmtNum(snapshot.lastTurn.cacheRead)}, cacheWrite=${fmtNum(snapshot.lastTurn.cacheWrite)}`,
			`Session Totals (${snapshot.sessionTotal.turns} turn(s)): input=${fmtNum(snapshot.sessionTotal.input)}, output=${fmtNum(snapshot.sessionTotal.output)}, thought=${fmtNum(snapshot.sessionTotal.thought)}, cacheRead=${fmtNum(snapshot.sessionTotal.cacheRead)}, cacheWrite=${fmtNum(snapshot.sessionTotal.cacheWrite)}`,
			`Tool Calls: last(pi=${snapshot.lastTurn.piToolCalls}, native=${snapshot.lastTurn.nativeToolCalls}) | session(pi=${snapshot.sessionTotal.piToolCalls}, native=${snapshot.sessionTotal.nativeToolCalls})`,
			`Updated: ${new Date(snapshot.updatedAt).toISOString()}`,
		);
	} else {
		lines.push("ACP Session: none active yet.");
	}
	if (quota) {
		if (quota.available) {
			lines.push("Official Quota (non-inference `agy usage`):");
			for (const entry of quota.entries) {
				lines.push(`  - ${entry.group} | ${entry.window}: ${entry.remainingPercent}%${entry.resetAt ? ` (resets ${entry.resetAt})` : ""}`);
			}
		} else {
			lines.push(`Official Quota: unavailable (${quota.error ?? "unknown reason"})`);
		}
	}
	return lines.join("\n");
}

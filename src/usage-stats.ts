/**
 * Local, append-only accounting of what each ACP turn actually cost.
 *
 * WHY: the agent's own `session/prompt` result is the only place the real token counts exist; Pi keeps them
 * only in memory, and the agent's log files do not carry them at all. One JSON line per finished prompt makes
 * "what did this task cost" answerable after the fact without another model call and without a service.
 *
 * What is written: the agent id, the Pi model id, a hash of the ACP session id, the token counts the agent
 * reported, the turn's wall time, and counters. What is never written: prompt text, assistant text, tool
 * arguments, file paths from the conversation, credentials, or any identifier that leaves this machine.
 *
 * WARN: a field the agent did not report is `null` in the line and counted as UNKNOWN by the summary, never
 * as 0; ACP leaves `usage` optional and some agents omit it.
 */

import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

/** One finished `session/prompt`. */
export type PromptUsageSample = {
	/** ISO timestamp of the end of the prompt. */
	at: string;
	agent: string;
	/** The Pi model id the turn ran on (`<agent>` or `<agent>/<model>`), when known. */
	model?: string | undefined;
	/** First 12 hex characters of the SHA-256 of the ACP session id: stable within a session, not reversible. */
	session: string;
	/** The agent's `stopReason`. */
	stop: string;
	/** Whether the agent reported a `usage` object at all. */
	reported: boolean;
	input: number | null;
	output: number | null;
	cacheRead: number | null;
	cacheWrite: number | null;
	/** Reasoning tokens the agent billed, when it reports them separately. */
	thought: number | null;
	/** `cacheRead / (input + cacheRead + cacheWrite)`, or null when the prompt side is 0 or unreported. */
	cacheHitRate: number | null;
	/** Wall time of this prompt. */
	durationMs: number;
	/** Prompts this session had finished before this one: 0 means the session was fresh here. */
	sessionPrompts: number;
	/** Turns that were in flight at the end of this prompt, this one included. */
	concurrency: number;
	/** Retries this provider issued for this prompt. Always 0: it never re-sends a prompt on its own. */
	retries: number;
	/** Context size the agent last reported for the session (`usage_update.used`), when it did. */
	contextUsed: number | null;
};

/** What a turn reports when it settles. */
export type PromptUsageEvent = {
	agent: string;
	model?: string | undefined;
	sessionId: string;
	stop: string;
	durationMs: number;
	usage:
		| {
				input: number;
				output: number;
				cacheRead: number;
				cacheWrite: number;
				thought: number;
		  }
		| undefined;
	contextUsed: number | undefined;
	/** Turns running in this process when the prompt settled, this one included (default 1). */
	concurrency?: number | undefined;
};

export type UsageRecorderOptions = {
	/** File the samples are appended to; its directory is created on first write. */
	path: string;
	/** Rotate to `<path>.1` once the file exceeds this many bytes (default 5 MiB). */
	maxBytes?: number;
	log?: ((message: string) => void) | undefined;
};

export type UsageRecorder = {
	record(event: PromptUsageEvent): void;
};

/** Short, stable, non-reversible session handle: the same session keeps the same handle across turns. */
export function sessionHandle(sessionId: string): string {
	return createHash("sha256").update(sessionId).digest("hex").slice(0, 12);
}

const posix = (value: number): number | null => (Number.isFinite(value) && value >= 0 ? value : null);

/**
 * Cache hit rate over the prompt side only.
 * WHY: `input` is what the agent had to send uncached, the two cache counts are what it re-used; output and
 * thinking tokens say nothing about cache behaviour.
 */
export function cacheHitRate(input: number, cacheRead: number, cacheWrite: number): number | null {
	const prompt = input + cacheRead + cacheWrite;
	return prompt > 0 ? cacheRead / prompt : null;
}

export function buildSample(event: PromptUsageEvent, counters: { sessionPrompts: number; concurrency: number }): PromptUsageSample {
	const usage = event.usage;
	return {
		at: new Date().toISOString(),
		agent: event.agent,
		...(event.model !== undefined && { model: event.model }),
		session: sessionHandle(event.sessionId),
		stop: event.stop,
		reported: usage !== undefined,
		input: usage ? posix(usage.input) : null,
		output: usage ? posix(usage.output) : null,
		cacheRead: usage ? posix(usage.cacheRead) : null,
		cacheWrite: usage ? posix(usage.cacheWrite) : null,
		thought: usage ? posix(usage.thought) : null,
		cacheHitRate: usage ? cacheHitRate(usage.input, usage.cacheRead, usage.cacheWrite) : null,
		durationMs: Math.max(0, Math.round(event.durationMs)),
		sessionPrompts: counters.sessionPrompts,
		concurrency: counters.concurrency,
		retries: 0,
		contextUsed: event.contextUsed === undefined ? null : posix(event.contextUsed),
	};
}

/**
 * Appends one line per finished prompt. Every failure is swallowed into `log`: accounting must never fail a turn,
 * and a read-only home directory is not a reason to lose the answer.
 */
export function createUsageRecorder(options: UsageRecorderOptions): UsageRecorder {
	const maxBytes = options.maxBytes ?? 5 * 1024 * 1024;
	const log = options.log;
	/** Prompts finished per session handle, bounded so a long-lived process cannot grow without limit. */
	const perSession = new Map<string, number>();
	const MAX_TRACKED_SESSIONS = 512;
	let directoryReady = false;

	const rotateIfNeeded = (): void => {
		try {
			if (statSync(options.path).size < maxBytes) {
				return;
			}
			renameSync(options.path, `${options.path}.1`);
		} catch {
			// WHY: a missing file needs no rotation, and a rotation that fails must not block the append.
		}
	};

	const write = (sample: PromptUsageSample): void => {
		try {
			if (!directoryReady) {
				mkdirSync(dirname(options.path), { recursive: true });
				directoryReady = true;
			}
			const line = `${JSON.stringify(sample)}\n`;
			appendFileSync(options.path, line, { mode: 0o600 });
		} catch (error) {
			log?.(`usage stats: could not write ${options.path}: ${error instanceof Error ? error.message : String(error)}`);
		}
	};

	return {
		record(event: PromptUsageEvent): void {
			const handle = sessionHandle(event.sessionId);
			const sessionPrompts = perSession.get(handle) ?? 0;
			if (perSession.size < MAX_TRACKED_SESSIONS || perSession.has(handle)) {
				perSession.set(handle, sessionPrompts + 1);
			}
			const sample = buildSample(event, { sessionPrompts, concurrency: Math.max(1, event.concurrency ?? 1) });
			rotateIfNeeded();
			write(sample);
		},
	};
}

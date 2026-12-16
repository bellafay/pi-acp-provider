/**
 * Safe persistence for ACP session ids and non-sensitive sync metadata.
 *
 * Allows cross-restart session restoration via ACP `session/load` without
 * resending the full transcript or system instructions.
 *
 * Security invariants:
 * - Never stores OAuth tokens, API keys, cookies, MCP nonces/tokens, prompts,
 *   message contents, or file contents.
 * - System instructions are represented only by a SHA-256 digest.
 * - Messages are represented only by their opaque `messageKey` hashes.
 */

import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { errorMessage, isRecord } from "./acp.ts";
import { newSyncState } from "./session-sync.ts";
import type { SyncState } from "./session-sync.ts";

const STORE_VERSION = 1;
const MAX_ENTRIES = 200;

export interface PersistedSessionRecord {
	acpSessionId: string;
	agentId: string;
	conversationId: string;
	cwd: string;
	runtimeName: string;
	runtimeVersion: string;
	setupKey: string;
	systemPromptHash: string;
	first?: string | undefined;
	anchor?: number | undefined;
	lastStreamed?: number | undefined;
	delivered: Array<string>;
	seeded: Array<string>;
	shown: Array<string>;
	kept: Array<string>;
	ownStamps: Array<number>;
	ours: Array<string>;
	updatedAt: number;
}

export interface SessionStore {
	get(agentId: string, conversationId: string): PersistedSessionRecord | undefined;
	save(record: PersistedSessionRecord): void;
	delete(agentId: string, conversationId: string): void;
}

export function hashSystemPrompt(systemPrompt: string): string {
	return systemPrompt ? createHash("sha256").update(systemPrompt).digest("hex") : "";
}

export function serializeSyncState(
	base: Pick<PersistedSessionRecord, "acpSessionId" | "agentId" | "conversationId" | "cwd" | "runtimeName" | "runtimeVersion" | "setupKey">,
	state: SyncState,
): PersistedSessionRecord {
	return {
		...base,
		systemPromptHash: hashSystemPrompt(state.systemPrompt),
		...(state.first !== undefined && { first: state.first }),
		...(state.anchor !== undefined && { anchor: state.anchor }),
		...(state.lastStreamed !== undefined && { lastStreamed: state.lastStreamed }),
		delivered: [...state.delivered],
		seeded: [...state.seeded],
		shown: [...state.shown],
		kept: [...state.kept],
		ownStamps: [...state.ownStamps],
		ours: [...state.ours],
		updatedAt: Date.now(),
	};
}

/**
 * Restores a `SyncState` from a persisted record.
 * When `currentSystemPrompt` matches the persisted digest, `state.systemPrompt` is set to
 * `currentSystemPrompt` so unchanged system instructions / Skills are not re-sent after reload.
 * When it differs, a sentinel is used so `buildPromptBlocks` sends an update block once.
 */
export function restoreSyncState(record: PersistedSessionRecord, currentSystemPrompt: string): SyncState {
	const currentHash = hashSystemPrompt(currentSystemPrompt);
	const systemPrompt =
		record.systemPromptHash === ""
			? ""
			: record.systemPromptHash === currentHash
				? currentSystemPrompt
				: `__hash__:${record.systemPromptHash}`;
	const state = newSyncState(systemPrompt);
	state.first = record.first;
	state.anchor = record.anchor;
	state.lastStreamed = record.lastStreamed;
	for (const key of record.delivered) {
		state.delivered.add(key);
	}
	for (const key of record.seeded) {
		state.seeded.add(key);
	}
	for (const key of record.shown) {
		state.shown.add(key);
	}
	for (const key of record.kept) {
		state.kept.add(key);
	}
	for (const stamp of record.ownStamps) {
		state.ownStamps.add(stamp);
	}
	for (const id of record.ours) {
		state.ours.add(id);
	}
	return state;
}

const isStringArray = (value: unknown): value is Array<string> =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

const isNumberArray = (value: unknown): value is Array<number> =>
	Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item));

function parseRecord(value: unknown): PersistedSessionRecord | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const {
		acpSessionId,
		agentId,
		conversationId,
		cwd,
		runtimeName,
		runtimeVersion,
		setupKey,
		systemPromptHash,
		updatedAt,
	} = value;
	if (
		typeof acpSessionId !== "string" ||
		!acpSessionId ||
		typeof agentId !== "string" ||
		!agentId ||
		typeof conversationId !== "string" ||
		!conversationId ||
		typeof cwd !== "string" ||
		!cwd ||
		typeof runtimeName !== "string" ||
		typeof runtimeVersion !== "string" ||
		typeof setupKey !== "string" ||
		typeof systemPromptHash !== "string" ||
		typeof updatedAt !== "number" ||
		!Number.isFinite(updatedAt) ||
		!isStringArray(value.delivered) ||
		!isStringArray(value.seeded) ||
		!isStringArray(value.shown) ||
		!isStringArray(value.kept) ||
		!isNumberArray(value.ownStamps) ||
		!isStringArray(value.ours)
	) {
		return undefined;
	}
	return {
		acpSessionId,
		agentId,
		conversationId,
		cwd,
		runtimeName,
		runtimeVersion,
		setupKey,
		systemPromptHash,
		...(typeof value.first === "string" && { first: value.first }),
		...(typeof value.anchor === "number" && Number.isFinite(value.anchor) && { anchor: value.anchor }),
		...(typeof value.lastStreamed === "number" && Number.isFinite(value.lastStreamed) && { lastStreamed: value.lastStreamed }),
		delivered: value.delivered,
		seeded: value.seeded,
		shown: value.shown,
		kept: value.kept,
		ownStamps: value.ownStamps,
		ours: value.ours,
		updatedAt,
	};
}

const entryKey = (agentId: string, conversationId: string): string => `${agentId}\u0000${conversationId}`;

/** Creates a file-backed session store with 0600 permissions and atomic writes. */
export function createFileSessionStore(path: string, log?: (message: string) => void): SessionStore {
	const records = new Map<string, PersistedSessionRecord>();

	const load = (): void => {
		let json: unknown;
		try {
			json = JSON.parse(readFileSync(path, "utf8"));
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
				log?.(`session store ${path} could not be read: ${errorMessage(error)}`);
			}
			return;
		}
		if (!isRecord(json) || json.version !== STORE_VERSION || !Array.isArray(json.sessions)) {
			return;
		}
		for (const item of json.sessions) {
			const record = parseRecord(item);
			if (record) {
				records.set(entryKey(record.agentId, record.conversationId), record);
			}
		}
	};

	const flush = (): void => {
		const sorted = [...records.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_ENTRIES);
		records.clear();
		for (const item of sorted) {
			records.set(entryKey(item.agentId, item.conversationId), item);
		}
		try {
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const tmp = `${path}.${process.pid}.tmp`;
			writeFileSync(tmp, `${JSON.stringify({ version: STORE_VERSION, sessions: sorted }, null, 2)}\n`, {
				encoding: "utf8",
				mode: 0o600,
			});
			renameSync(tmp, path);
		} catch (error) {
			log?.(`session store ${path} could not be written: ${errorMessage(error)}`);
		}
	};

	load();

	return {
		get(agentId, conversationId) {
			if (!conversationId) {
				return undefined;
			}
			return records.get(entryKey(agentId, conversationId));
		},
		save(record) {
			if (!record.conversationId) {
				return;
			}
			records.set(entryKey(record.agentId, record.conversationId), record);
			flush();
		},
		delete(agentId, conversationId) {
			if (!conversationId) {
				return;
			}
			if (records.delete(entryKey(agentId, conversationId))) {
				flush();
			}
		},
	};
}

/** In-memory session store for tests. */
export function createMemorySessionStore(): SessionStore {
	const records = new Map<string, PersistedSessionRecord>();
	return {
		get: (agentId, conversationId) => (conversationId ? records.get(entryKey(agentId, conversationId)) : undefined),
		save(record) {
			if (record.conversationId) {
				records.set(entryKey(record.agentId, record.conversationId), record);
			}
		},
		delete(agentId, conversationId) {
			if (conversationId) {
				records.delete(entryKey(agentId, conversationId));
			}
		},
	};
}

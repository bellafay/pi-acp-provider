/**
 * Pi extension entry point: registers the `acp` provider.
 *
 * Every agent configured under `acp.agents` in Pi's `settings.json` becomes a
 * model, selected with `/model acp/<agent id>`. Each agent process is
 * spawned lazily on its first prompt, kept alive across prompts, and killed on
 * session shutdown so no orphans remain.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionAPI, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { autoApprove, autoReject, errorMessage, isRecord } from "./acp.ts";
import { loadSettings, resolveConfig } from "./config.ts";
import { ACP_TOOL_NAME, createAcpToolDefinition } from "./native-tools.ts";
import { ACP_PROVIDER_ID, createAcpProvider } from "./provider.ts";
import type { PermissionPolicy } from "./provider.ts";
import { createFileSessionStore } from "./session-store.ts";
import { createAgyQuotaReader, formatUsageReport, isOfficialAgyCommand } from "./usage.ts";

type PermissionUi = Pick<ExtensionUIContext, "select">;

/** Asks the user via a select dialog; denies when no dialog-capable UI exists. */
function interactivePolicy(getUi: () => PermissionUi | undefined): PermissionPolicy {
	return async (request, { agent, signal }) => {
		if (agent.autoApproveTools === true) {
			return autoApprove(request);
		}
		const ui = getUi();
		if (!ui) {
			return autoReject(request);
		}
		const chosen = await ui.select(
			`${agent.name} permission: ${request.title}`,
			request.options.map((option) => option.name),
			signal ? { signal } : undefined,
		);
		const option = request.options.find((candidate) => candidate.name === chosen);
		return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
	};
}

/**
 * The `acp` catalogue Pi persisted in `models-store.json`, its records as written; none when the file is
 * missing or malformed. Each record is checked when the catalogue seeds the provider's models.
 * WHY: Pi hands this catalogue over only through a model refresh, and at startup an unawaited
 * registration refresh can supersede the awaited one, so print mode, `--list-models` and routers
 * resolving models would otherwise see just the default `acp/<agent id>` models.
 * WARN: the extension reads the CLI's default store in the agent directory, since Pi does not tell
 * extensions which store its runtime uses. An SDK runtime with a custom `modelsStorePath` or an in-memory
 * store lists this catalogue until its first refresh, which replaces it wholly with that store's entries.
 */
function loadStoredModels(log: ((message: string) => void) | undefined): Array<unknown> | undefined {
	const path = join(getAgentDir(), "models-store.json");
	let json: unknown;
	try {
		json = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		// WHY: a first run has no store yet; one that exists but cannot be read or parsed is worth a trace.
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) {
			log?.(`the persisted catalogue ${path} could not be read: ${errorMessage(error)}`);
		}
		return undefined;
	}
	const entry = isRecord(json) ? json[ACP_PROVIDER_ID] : undefined;
	if (!isRecord(entry) || !Array.isArray(entry.models)) {
		return undefined;
	}
	// WHY: `Array.isArray` types the records `any[]`; the copy gives them the `unknown[]` the catalogue checks them as.
	return entry.models.map((model: unknown) => model);
}

export default function acpExtension(pi: ExtensionAPI): void {
	const settingsPath = join(getAgentDir(), "settings.json");
	const config = resolveConfig({ settings: loadSettings(settingsPath), env: process.env });
	const log = config.debug ? (message: string) => process.stderr.write(`[acp] ${message}\n`) : undefined;

	let ui: PermissionUi | undefined;
	const quotaReader = createAgyQuotaReader();
	const sessionStore = createFileSessionStore(join(getAgentDir(), "acp-sessions.json"), log);
	const handle = createAcpProvider({
		config,
		log,
		storedModels: loadStoredModels(log),
		sessionStore,
		...(config.agents.some((agent) => agent.autoApproveTools === false) && { permissionPolicy: interactivePolicy(() => ui) }),
		// Without the active mirror tool, Pi would answer the tool calls with "not found".
		nativeTools: () => config.nativeTools && pi.getActiveTools().includes(ACP_TOOL_NAME),
	});
	pi.registerProvider(handle.provider);
	if (config.nativeTools) {
		pi.registerTool(createAcpToolDefinition(handle.awaitTool));
	}

	// `/<agent id> <command>` runs a slash command the agent advertised
	// (e.g. Copilot's `/context`) by sending it to the agent as the prompt.
	for (const agent of config.agents) {
		pi.registerCommand(agent.id, {
			description: `Run a ${agent.name} slash command`,
			getArgumentCompletions: async (prefix) => {
				const items = (await handle.commands(agent.id))
					.filter((command) => command.name.startsWith(prefix.trim()))
					.map((command) => ({
						value: command.name,
						label: command.name,
						description: [command.description, command.hint && `(${command.hint})`].filter(Boolean).join(" "),
					}));
				return items.length > 0 ? items : null;
			},
			handler: async (args, ctx) => {
				if (!args.trim()) {
					const commands = await handle.commands(agent.id);
					const list = commands.map((command) => `/${agent.id} ${command.name}  ${command.description}`).join("\n");
					ctx.ui.notify(list || `${agent.name} has not advertised any commands yet.`, "info");
					return;
				}
				// Commands go to the agent, so make sure one of its models is active.
				const current = ctx.model;
				const onAgent = current?.provider === ACP_PROVIDER_ID && handle.agentFor(current.id) === agent.id;
				if (!onAgent) {
					const model = handle.provider.getModels().find((candidate) => candidate.id === agent.id);
					if (!model || !(await pi.setModel(model))) {
						ctx.ui.notify(`Could not switch to ${agent.name}.`, "error");
						return;
					}
				}
				pi.sendUserMessage(`/${args.trim()}`);
			},
		});
	}

	pi.registerCommand("acp-usage", {
		description: "Show ACP session token/context usage and official AGY quota (zero inference cost)",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const forceRefresh = tokens.includes("--refresh");
			const explicitAgent = tokens.find((token) => token !== "--refresh");
			const activeAgentId =
				explicitAgent ??
				(ctx.model?.provider === ACP_PROVIDER_ID ? handle.agentFor(ctx.model.id) : undefined) ??
				handle.usage()?.agentId ??
				config.agents.find((candidate) => isOfficialAgyCommand(candidate.command))?.id ??
				config.agents[0]?.id;
			const agent = config.agents.find((candidate) => candidate.id === activeAgentId);
			const snapshot = activeAgentId ? handle.usage(activeAgentId) : undefined;
			const quota =
				agent && isOfficialAgyCommand(agent.command)
					? await quotaReader.readQuota(agent.command, agent.env, forceRefresh)
					: undefined;
			ctx.ui.notify(formatUsageReport(snapshot, quota), "info");
		},
	});

	pi.registerCommand("acp-mode", {
		description: "Switch ACP session mode for an agent (e.g. default, auto, accept-edits, plan)",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const currentAgentId =
				(ctx.model?.provider === ACP_PROVIDER_ID ? handle.agentFor(ctx.model.id) : undefined) ??
				config.agents.find((candidate) => isOfficialAgyCommand(candidate.command))?.id ??
				config.agents[0]?.id;
			if (tokens.length === 0) {
				const summary = config.agents
					.map((agent) => `${agent.id}: mode=${agent.mode ?? "(agent default)"}, autoApproveTools=${String(agent.autoApproveTools)}`)
					.join("\n");
				ctx.ui.notify(summary || "No ACP agents configured.", "info");
				return;
			}
			const [first, second] = tokens;
			const targetIsAgent = config.agents.some((candidate) => candidate.id === first);
			const targetAgentId = targetIsAgent ? first : currentAgentId;
			const nextMode = targetIsAgent ? second : first;
			if (!targetAgentId) {
				ctx.ui.notify("No ACP agent available to configure.", "error");
				return;
			}
			const result = handle.setAgentMode(targetAgentId, nextMode === "clear" ? undefined : nextMode);
			ctx.ui.notify(result.message, result.ok ? "info" : "error");
		},
	});

	pi.on("session_start", (event, ctx) => {
		// A new Pi session (`/new`, `/resume`, `/fork`) gets new ACP sessions.
		handle.resetSession(ctx.cwd);
		ui = ctx.hasUI ? ctx.ui : undefined;
		if (event.reason === "startup" && config.agents.length === 0 && ctx.hasUI) {
			ctx.ui.notify(`ACP provider: no agents configured. Add "acp.agents" to ${settingsPath}.`, "warning");
		}
	});
	pi.on("session_shutdown", () => {
		ui = undefined;
		handle.dispose();
	});
}

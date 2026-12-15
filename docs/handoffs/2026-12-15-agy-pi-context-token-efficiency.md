# AGY ACP integration: context continuity and token efficiency

> Branch: `feature/agy-pi-context-token-efficiency-20261215`

## Goal

Use the official Google Antigravity CLI (`agy acp`) from inside Pi while keeping Pi as the primary workspace: Pi system prompt, context files, Skills, active tools, custom extensions, hooks, diffs, and session history remain visible and usable. Do not create a separate app workflow or a parallel OAuth/API integration.

## Changes already implemented on this branch

- Added an `agy` command preset: `piTools: both`, HTTP MCP when advertised (provider falls back to stdio), and Pi system prompt injection on the first ACP session prompt.
- Added `excludePiTools` per-agent configuration. The AGY preset excludes `google_search` and `generate_image` from the Pi MCP tool list because AGY already has native equivalents; this avoids nested helper ACP sessions and duplicate tool descriptions. Other Pi tools and custom extension tools remain bridged.
- Added per-agent `autoApproveTools`; AGY defaults to `false`, so non-Pi native AGY permission requests use Pi's interactive permission UI. Pi-owned MCP tool calls still rely on Pi's own permission/hook handling.
- Added configuration tests for the AGY preset.

## Critical architecture and safety requirements

1. Authentication, model discovery, inference, quota and usage must go only through the installed official `agy` CLI and its ACP protocol. Never implement OAuth clients, token extraction, direct `cloudcode-pa` calls, spoofed headers, proxy endpoints or raw model API forwarding.
2. Keep Pi as the host context source. Obtain system instructions and active tools from Pi's normalized current transcript/context APIs; do not create a second manually maintained Skills directory or copy all Skills into AGY's home directory.
3. Keep the current incrementally synchronized ACP session behavior. Do not resend the full Pi transcript every turn. Seed only messages AGY has not seen after session creation/reconstruction. Never replay tool calls as fresh user instructions.
4. Prefer ACP session resume/load when the official runtime supports it and the saved session is valid. Persist only opaque ACP session IDs plus safe metadata (Pi session identity, cwd, model, runtime version, tool signature). Do not persist OAuth credentials or tokens.
5. The current generic provider does not yet implement cross-process `session/load` restoration. The local `AcpClient` manages live in-process sessions and reconstructs from Pi history after restart. Add `session/load` only after validating official AGY capability and fake-agent tests; never silently claim cross-restart restoration works.
6. Do not set `systemPrompt: off`: that breaks the user's requirement that Pi Skills and shared context be visible. Do not set `piTools: off`: that breaks Pi tool/extension interoperability.
7. Tool deduplication must be based on explicit configured native-equivalent tool IDs, not fuzzy names. Keep Pi-specific and custom tools available.
8. Never change global permission defaults to make AGY quieter. The AGY preset's native permission prompts are interactive by default; preserve the user's ability to change this explicitly per agent. Avoid global YOLO/skip-permissions flags.
9. Do not log prompts, file contents, environment variables, OAuth values, bearer tokens, cookies, or MCP authorization headers. Debug logs must remain metadata-only and redact secrets.

## Token efficiency work to complete

- Add structured usage accounting from ACP `usage_update` and `session/prompt` usage without double-counting cached-read/cache-write tokens as fresh input tokens.
- Expose context used/window, input/output/thought/cached tokens, model, session ID, and timestamp in a local Pi status command/statusline. Usage display must not trigger an inference request.
- If official AGY CLI has a non-inference `agy usage` command, expose it as a read-only local command with caching/rate limiting. Do not query undocumented endpoints.
- Ensure model discovery is cached and does not repeatedly probe models or switch the user's active conversation session.
- Avoid duplicate system instructions: Pi's system prompt/Skills are sent once per ACP session (or updated only when changed). Keep AGY's native instructions and only add concise tool-routing guidance.
- Do not add a second summarizer/compactor by default. Preserve one authoritative compaction policy; any summary generation must be explicit, measured and counted.
- Avoid nested ACP helper sessions for tools AGY can already perform natively. For Pi-only capabilities, call the Pi MCP bridge.
- Ensure aborted/rejected prompts are not marked delivered; prevent accidental full-history replay on retry.

## Required implementation and tests for 本杰

1. Read the full repo, this branch diff, README, ACP protocol schema and current official AGY CLI docs before editing. Do not overwrite unrelated local work.
2. Verify installed `agy` path/version and whether `agy acp` advertises HTTP MCP, native tools, `session/load`, `usage_update`, modes and usage command. Use read-only probes first.
3. Complete `agy` session mode synchronization only through ACP methods and only when the runtime advertises the mode. Never pass undocumented launch flags or assume a mode ID.
4. Implement safe persisted ACP session restoration if supported. Validate cwd, session identity, tool wiring signature and runtime compatibility before loading; otherwise create a new session and seed only unseen history.
5. Add fake ACP tests for: system prompt/Skills sent once; incremental user messages; session reconstruction; resumed session; Pi tools/custom tools visible; duplicate native helper tools excluded; native AGY permission requests prompt/deny correctly; Pi MCP calls still use Pi permission hooks; cancellation; tool result continuation; no OAuth/token logging; usage parsing and cached-token accounting.
6. Run `npm run typecheck`, `npm run lint`, `npm test`, `npm audit --audit-level=moderate`. Report exact counts and failures; do not claim tests passed without logs.
7. Run an opt-in real ACP handshake and one low-risk read-only prompt using the already signed-in official `agy` CLI. Do not initiate a new browser OAuth login, clear credentials, switch Google accounts, or run destructive tools.
8. Run controlled A/B tests with the same model, thinking level, workspace, prompt and task: (A) official AGY CLI baseline, (B) current Pi ACP, (C) optimized Pi ACP. Record official usage fields, cached tokens, context usage, tool calls, wall time, retries and quota deltas. Never fabricate a percentage saving.
9. Keep all work on this feature branch. Commit and push. Do not merge to main.

## Acceptance criteria

- Pi remains the only daily UI; no app switching is required.
- Pi Skills, project instructions, custom extensions and tools are visible to AGY through the existing session/context bridge.
- The official AGY CLI is the only Google authentication/inference path.
- A normal turn does not resend the full transcript or full Skills content repeatedly.
- No duplicate Pi helper tool is advertised where AGY already has a native equivalent.
- Permissions remain safe and understandable; no silent YOLO mode.
- Session resume/reconstruction is tested and accurately reported.
- Usage metrics come from official ACP/CLI data and do not consume model inference.
- The A/B report distinguishes provider overhead from the inherent extra model/tool steps required by an agent.

## Important caveat

ACP transport itself does not inherently require an extra model call. An agent may nevertheless use additional model steps for planning, tool selection, and tool-result interpretation compared with a direct one-shot chat. Prompt/context size, tool schemas, duplicate helper sessions, history replay, retries and repeated compaction can add cost. Cached tokens may be billed differently from uncached input; do not assume every reported token reduces the subscription quota equally.

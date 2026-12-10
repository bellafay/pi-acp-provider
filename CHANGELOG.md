# Changelog

## 2.4.0 - 2026-12-10

Fewer agent starts and fewer model switches for the same work, plus local accounting.

### Added

- `usageStats` (default on) and `scripts/acp-usage.mjs`: one JSON line per finished prompt
  with input/output/cache read/cache write/thinking tokens, wall time, per-session prompt
  count, concurrency and reported context size. Counts the agent did not report are `null`
  and summarized as `UNKNOWN`; no prompt, reply, tool argument or credential is written.
- `thoughtTokens` (and the `thoughtsTokens` spelling) are parsed from the prompt result
  instead of being dropped, so a turn's thinking budget is visible to the ledger.
- `discoveryTtlHours` (default 12, `ACP_DISCOVERY_TTL_HOURS`): a persisted catalogue younger
  than the TTL is listed as-is, without starting the agent. `0` restores the old behaviour.
- `AcpClient.hasWorkOutside()` and the provider's idle release: an agent process that exists
  only because of model discovery is closed after a short grace period, and the slash commands
  it advertised are kept for completion.

### Fixed

- A Pi start no longer re-runs model discovery three times in a minute (measured: 24
  `session/set_config_option` calls with no prompt). The TTL check makes the later refreshes
  reuse the published catalogue.
- An agent process is no longer kept alive just to list models. Measured on Antigravity: two
  processes with zero prompts each polled `fetchAvailableModels` + `loadCodeAssist` every
  ~6 minutes, and a used session spent 42 such pairs for 4 model calls in 4 hours.

### Unchanged by design

- No retry, no re-send: a prompt is never submitted twice by this provider, and a cancelled
  turn still propagates `session/cancel`.

## 2.3.1 - 2026-12-10

### Fixed

- Pi MCP file tools are restricted to the authorized workspace and deny sensitive credential paths.
- Pi MCP shell calls reject parent-directory/absolute escape attempts, credential-bearing environment expansion, external transfer, and repository publication.

### Tests

- Added workspace-boundary regression coverage for local work, sensitive files, outside paths, and publication attempts.


## 2.3.0

The permission prompt now says what it is asking to approve.

### Added

- `AcpPermissionRequest.detail`: a one-line rendering of the tool call's arguments —
  the command line for terminal tools (`rawInput.CommandLine`), or the call's scalar
  arguments (`path=… content=…`), or a bounded JSON dump when the arguments are objects.
  Capped at 240 characters, with the same clipping marker used elsewhere.
- The interactive permission dialog renders it: `Antigravity permission: MCP Tool bash —
  printf X > file`. Before this, the prompt only ever showed the agent's own tool title,
  so "MCP Tool bash" could mean any command and a human had nothing to judge. Approval was
  therefore a blind click.

- MCP tools wrap their call in `Arguments`; that level is unwrapped so the prompt reads
  `command=printf X > file` instead of a JSON blob.
- The client remembers each tool call's latest `rawInput` (bounded to 200, dropped when the
  session ends). Antigravity's MCP permission requests carry only `ServerName`/`ToolName`,
  so without this the prompt had a title and nothing else. When a permission request arrives
  without arguments, the client fills them in from the tool call it names.

### Fixed

- A permission request whose only "detail" is its own title no longer repeats it
  (`pwd` / `pwd`), and a call with no usable arguments has no detail at all.

### Tests

- Six cases: terminal command line, MCP scalar arguments, object-only arguments,
  title-equals-detail / no arguments, truncation of a very long command, and a permission
  request that omits its arguments inheriting them from the earlier `tool_call` update.
  356 -> 362, all passing.


## 2.2.0

Security hardening from the Antigravity ACP isolation audit (`security/antigravity-acp-isolation-20261210`).

### Added

- `envAllowlist` per agent. When set, the ACP agent process is started with an
  empty environment plus exactly the named variables Pi actually has, plus
  `env`. Everything else Pi holds — its own state, HTTP proxies, provider API
  keys, CI secrets — no longer reaches the agent. `PATH` is not implied: an
  allowlist that omits it starts the agent without one and fails closed.
  Unset keeps the previous behaviour (inherit Pi's whole environment), so this
  is a backwards-compatible addition.
- Tests for the allowlist (`envFor`) and for per-agent parsing of
  `envAllowlist`, including the "not a string array" and "absent" cases.

### Changed

- Development dependencies pinned to `@earendil-works/pi-*` `1.8.0`, the
  version Pi ships that this extension runs against, instead of `^1.3.0`.
  `npm audit` on the full dependency tree drops from
  6 (3 critical, 2 high, 1 moderate) to 2 low, both in dev-only paths.
  Production installs (`npm audit --omit=dev`) remain at 0.

### Security notes

- `piTools: "pi"` alone does not disable an agent's own tools. The audited
  configuration therefore relies on the agent's own permission deny rules
  (`read_file(*)`, `write_file(*)`, `command(*)`) for that boundary, with
  `autoApproveTools: false` on the Pi side.

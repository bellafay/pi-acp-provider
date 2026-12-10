# Changelog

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

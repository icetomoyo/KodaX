# Embedded Host Hardening, Extension `tool:after`, Meta-Tool Policy & `provider.verify`

- **Date**: 2026-12-05
- **Target Version**: `v0.8.0` (`KodaX-next-dev`)
- **Features**: `FEATURE_328` (Tool Runtime Security Hardening, Read-Path Guard & Bash Spool Parity), `FEATURE_329` (Embedded Host Extension `tool:after`, Meta-Tool Session Policy & `provider.verify`, Protocol v2 Revision `3 -> 4`)
- **Source**: Production integration review with KBot desktop workbench (`createKodaXHost({ extensions })`) + architecture boundary alignment (2026-12-05).

## 1. Motivation & Design Boundaries

Embedded multi-session hosts (`createKodaXHost({ extensions })`) currently face four structural friction points that force brittle workarounds (global `api.registerTool` overrides of built-in tools, regex parsing of private text/filenames/seals, reverse-decoding opaque `mcp_search` cursors, and bypassing the Host to probe provider credentials):

1. **Runtime security & encoding gaps**:
   - `isBashReadCommandAutoAllowed` lacks Windows `PATHEXT` current-directory shadowing protection and `.git` symlink / `.git/config` external-execution + dangerous `GIT_*` env guards.
   - `toolGlob` passes raw `input.pattern` to `glob` without rejecting absolute paths or `..` traversal escaping `cwd`, and extensions lack a lightweight read-path guard hook for recursive `glob`/`grep` scans.
   - Bash overflow spool writes raw un-decoded bytes (breaking Windows GBK parity) with a private filename/tail seal, and `resolveToolOutputDir()` ignores `ctx.configHome`.
   - Skill directory loading/resource reads need default symlink traversal protection.
2. **Missing post-tool redaction/audit hook & structured tool facts**:
   - `ExtensionHookMap` has `tool:before` (without `undo` target path) and read-only notification `tool:result`, forcing hosts to globally override built-in tools for credential redaction and execution accounting.
   - `bash` and `web_fetch` emit prose-only strings instead of populating `StructuredToolResult.metadata`.
3. **Missing meta-tool scoping on `session.policy`**:
   - `mcp_search`/`mcp_describe`/`mcp_call` and `skill` multiplex multiple servers/skills behind single tool names, so `policy.tools` cannot scope allowed MCP servers, allowed Skills, or `skillDynamicContext`/hooks per Session.
4. **Missing `provider.verify` RPC, mandatory fake `apiKeyEnv`, and prose-only view notices**:
   - Hosts must bypass the Host to verify provider credentials, fabricate dummy `apiKeyEnv` when using `provider.key.set` or credential leases, inspect private files for connection metadata, and regex-match English notice text for `output_limit`.

## 2. Resolved Architecture Decisions (Agreed 2026-12-05)

1. **Read-path guard lives in `KodaXExtensionAPI` (NOT `CreateKodaXHostOptions`)**:
   - Add `ExtensionHookMap['path:read']` receiving `{ sessionId?, path, kind: 'file' | 'directory' }`, invoked fail-closed in `glob`, `grep` (before directory expansion and candidate admission), and `read`. Uses a **sync fast-path** (no timer allocated on synchronous return; `10_000ms` timeout only when a Promise is returned) to keep recursive directory scans fast. Keeps process-embedded extensions isomorphic with file extensions and preserves Host/Daemon option symmetry (ADR-094).
2. **`tool:after` is fail-closed with `30_000ms` timeout + `abortSignal` cancellation (no new config option)**:
   - Core use case is credential & sensitive-path redaction before canonical history commit and LLM dispatch.
   - Throwing or timing out MUST fail closed (`isError: true`, safe error message, Host diagnostic logged — NEVER leak unredacted raw output).
   - Default timeout: **`30_000ms`** (aligned with KodaX's `turn:complete` / `goal:before-continue` tier; avoids false fail-closed aborts on large streaming redaction / Windows Defender / SQLite / external DLP jitter while adding 0ms overhead to normal `<5ms` calls), racing `abortSignal` so `run.stop` exits immediately without waiting. Covers both built-in tools and `host_tool` leases with consistent `toolCallId`.
3. **Scoped `configHome` fix now; full multi-Host singleton removal deferred to `FEATURE_322`**:
   - Per ADR-094, one process runs one Host (concurrent isolated homes use child process `kodax host serve --stdio`).
   - This round updates `resolveToolOutputDir(configHome?)` (`KODAX_TOOL_OUTPUT_DIR` > `path.join(configHome, 'tool-results')` > `getAgentConfigPath('tool-results')`) and `bash-output-collector` to prefer `ctx.configHome` over global `setAgentConfigHome`.
4. **Precision `.gitmodules` handling in `isBashReadCommandAutoAllowed`**:
   - Clean repos containing a `.gitmodules` file (such as KodaX itself) MUST continue auto-allowing `git status`/`git diff`/`git log`.
   - Reject auto-allow when `.git` is a symlink, `git submodule` is invoked, `.gitmodules` is a symlink or contains shell/command directives (`!`), or `.git/config` / `config.worktree` contains external-command execution keys (`fsmonitor`, `filter`, `include`, `includeIf`, `diff` external/textconv, `submodule.*.update`, `attributesfile`, `sshCommand`, `hooksPath`, `credential.helper`, `editor`, `pager`, `askPass`, etc.), or dangerous `GIT_*` env vars are present.
5. **Plane-safe `provider.list` connection metadata**:
   - `provider.list` (`data` plane) adds only `protocol` to public `result`.
   - `baseUrl` and `apiKeyEnv` are exposed ONLY in `localResult` (local `owner` only), preserving remote minimal-exposure invariants; custom provider full configs remain on `settings` plane (`provider.custom.list`).
   - `provider.custom.upsert` allows omitting `apiKeyEnv`.
6. **Minimal structured `ViewItem.notice.code`**:
   - Five concrete codes derived from existing Host events: `output_limit`, `rate_limit`, `network`, `provider_declined`, `compaction`.
   - No automatic continuation or fallback orchestration in SDK.
7. **Rejected / Explicitly Out of Scope**:
   - **No `toClassifierInput` on `host_tool` lease descriptor**: JSON-RPC crosses transports (cannot carry JS functions); template DSLs add injection risk; existing `safeFallbackToClassifierInput` covers 60+ standard semantic field names.
   - **No per-session `api.registerTool`**: Custom tools migrate to `lease.register({ kind: 'host_tool' })`.
   - **No declarative `filesystemPolicy` engine, no `connection.*` entity, no plaintext key read RPC, no streaming DSML interceptor, no localized error copy**.

## 3. Confirmed `host_tool` Migration Notes

1. `host_tool` calls flow through `wrapCodingToolAsRunnable` / `agent-chain.ts` and therefore traverse both `tool:before` and `tool:after` with the exact same `toolCallId`.
2. Dynamic per-Run tool subsets or narrowed `inputSchema` work via registering distinct `host_tool` leases and passing `input.submit({ leases: { hostTools: leaseId } })` per Run — **provided `session.policy.leases` is not fixed on the Session** (a Session with fixed `policy.leases` forbids Run-level lease overrides per v2 contract).

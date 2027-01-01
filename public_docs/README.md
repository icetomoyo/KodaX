# KodaX Documentation

Documentation for KodaX users, product-client integrators, and trusted Host developers.

## Current Baseline (`v0.8.0-beta.1` Pre-Release)

This development tree (`v0.8.0-beta.1`; public npm `latest` remains `v0.7.97`)
runs Host protocol v2 exclusively (`kodax/2`, revision `13`; protocol v1 removed
in `FEATURE_314`) across five core workspace packages (`llm`, `agent`, `coding`,
`host`, `repl`) plus the optional `artifacts` workspace on **Node.js `>= 22.4.0`**.

In `v0.8.0-beta.1`, clients can attach temporary images to a single Run
(`kodax/2` revision 12) and limit provider requests per model turn with
`budget.maxProviderAttempts` (revision 13). Check the negotiated revision
before sending these fields. Track retries through `activity.providerRetry`.

Key capabilities in the `v0.8.0` line:

- **Host v2 (`kodax/2` rev 13) & transports**: shared local Host stdio bridge (`kodax host connect --stdio`), in-process Host library (`createKodaXHost`) & private stdio child (`spawnKodaXHostClient`), cross-process multimodal `host_tool` image results (`blobId` + `.media` pinning), machine-readable protocol contract & conformance fixtures, exact Runtime Skill resolution (`skill.resolve` + conditional `input.submit({ skill })`), capability-gated Agent prompts & per-Run `prompt.ephemeral` reference context (text + run-scoped ephemeral images on rev 12), typed `Promise<Leaf<T>>` Script leaves / `serialScope` / warm QuickJS Worker reuse (rev 11), and per-generation `budget.maxProviderAttempts` + structured `View.activity.providerRetry` (rev 13).
- **Runtime & REPL**: two-state `toolMode` (`script` default, `direct` opt-out), notes-only memory (`FEATURE_309`), Session wake (`FEATURE_323`), unified TUI v2 (`FEATURE_324`/`333`), first-class ACP persistence (`FEATURE_340`), live MCP progress & URI templates (`FEATURE_319`), native video input (`FEATURE_338`), and npm 12 `--ignore-scripts` supply-chain security with OIDC Trusted Publishing (`FEATURE_262`).
- **Release history**: Per-release details for `v0.8.0-beta.1`, `v0.8.0-alpha.*`, and the `v0.7.97` line live in [CHANGELOG.md](../CHANGELOG.md).

For TUI, desktop/IDE clients, and shared-Session automation, start with
`@kodax-ai/kodax/client`. Upgrading from `v0.7.x`? Start with the
[cross-minor-version upgrade guide](./getting-started/installation.md#upgrading-from-v07x-to-v080-cross-minor-version-upgrade)
and the [SDK migration guide](../docs/SDK_MIGRATION.md).

## Getting Started

- [Overview](./getting-started/overview.md) — What KodaX is and how it compares
- [Installation & Upgrade](./getting-started/installation.md) — npm, single binary, build from source, and `v0.7.x → v0.8.0` upgrade guide
- [Quickstart](./getting-started/quickstart.md) — Your first session

## Configuration

- [Providers & API Keys](./configuration/providers.md) — 16 built-in provider aliases
- [Custom Providers](./configuration/custom-providers.md) — OpenAI/Anthropic-compatible endpoints
- [Configuration Files](./configuration/config-files.md) — config.json, split files, env vars
- [Permission Modes](./configuration/permissions.md) — Plan / Edits / Auto[LLM] / Full Access + Exec Policy
- [Sandbox](./configuration/sandbox.md) — Optional OS-level containment (ASRT)
- [Memory](./configuration/memory.md) — Notes across sessions, background learning, `/memory`

## SDK

- [SDK overview](./sdk/overview.md) — install, package entries, v2 Host client versus in-process use, where data lives.
- [Host client](./sdk/host-client.md) — connect to a Host, follow Sessions, submit input, answer interactions.
- [Host platform](./sdk/host-platform.md) — roles, Session policy, leases, child Agents, A2A and ACP.
- [In-process](./sdk/in-process.md) — run KodaX inside your own Node process.
- [Optional modules](./sdk/optional-modules.md) — Artifact SDK, sandbox and media input.
- [Host protocol v2 spec](./sdk/host-protocol-spec.md) — language-neutral behavioral specification (`kodax/2` revision 13).
- [Host protocol v2 reference](./sdk/host-protocol-reference.md) — every method, generated from the code.
- [SDK migration](../docs/SDK_MIGRATION.md) — old-to-new calls, lifecycle and `v0.7.x → v0.8.0` migration checklist (Chinese).
- [Client contract](../docs/CLIENT_CONTRACT.md) — complete Product method inventory, observation, history and error semantics.
- [Artifact SDK](../docs/ARTIFACT_SDK.md) — optional independent package, shared-Host/Node setup, nine operations, format support, evidence and visual-review limits.

## Deployment

- [Run a KodaX Host](./deployment/host.md) — `host.json`, tokens, lifecycle, health, containers and services, web UI safety (`v0.8.0`).
- [Remote access](./deployment/remote-access.md) — reach your own Host from a phone through a tunnel and device pairing (`v0.8.0`).

## Guides

*(More standalone guides coming soon: CLI reference, REPL commands, sessions, multi-agent, skills, extensions, MCP, A2A, repo intelligence, memory, workflows, compaction, doctor, tools reference. Current Skill SDK semantics are documented in the SDK guides.)*

## Reference

*(Coming soon: troubleshooting, FAQ, comparison, license.)*

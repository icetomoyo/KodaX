# FEATURE_326 (v0.7.100) Test Guide — Run-Level Pause/Resume and Handoff Interaction

## Scope
- Protocol v2 (`HOST_PROTOCOL_REVISION = 3`): `RunWaiting` (`kind: 'context' | 'paused' | 'handoff'`, `reason?`, `interactionId?`), `run.pause`, `run.resume`, `interaction` `kind: 'handoff'`, and `interaction.respond({ kind: 'handoff' })` with `attachments` / `localAttachments` / `leases`.
- Active takeover (`run.pause` / `run.resume`) at atomic tool boundaries without firing `abortSignal` on in-flight tools, pausable `maxDurationMs` countdown, steer conflict, and `run.stop` while paused.
- Passive takeover via `StructuredToolResult.handoff` and `tool:before` returning `{ decision: 'handoff', ... }` (precedence `block > handoff > ask > allow`, zero execution and zero replay of intercepted tools), plus `dismiss -> cancelled`.
- Cold-restart persistence & recovery for both `paused` and `handoff` Runs (preserving checkpoint on Host shutdown, non-auto-resume on `run.recover`, rehydrating pending `handoff` interaction in `interaction.list` & `view.interactions`, and no tool replay).
- Role & transport access matrix (`owner` local attachments, remote `user` `BlobAttachment` only, `service` allowed `run.pause`/`run.resume` and refused `interaction.respond`).

## Automated Verification Commands

```powershell
npx vitest run `
  src/kodax-host.pause-handoff.test.ts `
  src/host-protocol/methods.test.ts `
  src/host-protocol/reference-doc.test.ts `
  src/host-protocol/connection.test.ts `
  src/runtime-daemon/host-rpc.test.ts
```

## Checklist
1. **Active takeover (H1)**: Verify `run.pause` during an active tool does not abort the tool, transitions to `waiting.kind === 'paused'`, keeps `run.wait` pending, rejects `steer` with `conflict`, pauses `maxDurationMs`, and resumes the same Run with `note` + `localAttachments` / `BlobAttachment`.
2. **Passive tool handoff (H2)**: Verify `StructuredToolResult.handoff` commits `tool_result` then suspends in `waiting.kind === 'handoff'`, exposes `kind: 'handoff'` in `interaction.list`, resumes on `interaction.respond`, and maps `dismiss` to `cancelled`.
3. **Policy hook handoff (H3)**: Verify `tool:before` `{ decision: 'handoff' }` obeys `block > handoff > ask > allow`, never executes or replays the intercepted tool, and delivers `[Tool deferred for human handoff: ...]` + human response to the next turn.
4. **Cold restart (H4)**: Verify closing and reopening a Host on the same `home` preserves both `paused` and `handoff` Runs, does not auto-resume via `run.recover`, rehydrates `handoff` with the same `interactionId`, and resumes cleanly without replaying completed tools.
5. **Role matrix & resend contract (H5)**: Verify remote `user` `localAttachments` rejection, `BlobAttachment` delivery via `blob.*`, `service` refusal on `interaction.respond`, and idempotent resend of `run.pause` and `run.resume` in `host-rpc.test.ts`.
6. **Build & bundle gate (H6)**: Verify `npm run build` succeeds across all workspaces, native binaries, CLI bundle, and SDK `.d.ts` bundles.

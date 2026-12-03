# FEATURE_321 Host library — test guide

An app can run a Host of its own: `createKodaXHost({ home })` from `/runtime` in its process, or
`spawnKodaXHostClient({ home })` from `/client` as a child speaking `kodax host serve --stdio`.
Decision: ADR-094; design: HLD §2/§3 and DD §3.1 "Host library"; embedder guide:
`public_docs/sdk/host-client.md#a-host-of-your-own`.

## Automated checks

```powershell
npx tsc -b tsconfig.build.json
npx tsc -p tsconfig.check.json --noEmit
npx tsc -p tsconfig.test.json --noEmit
node node_modules/vitest/vitest.mjs run src/kodax-host.test.ts src/stdio-host-client.test.ts src/host-protocol/scenario.contract.test.ts src/host-protocol/client.test.ts src/runtime-daemon/host.test.ts src/sdk-runtime.test.ts tests/runtime-public-entry.test.ts packages/agent/src/diagnostics.test.ts src/host-protocol/reference-doc.test.ts
npm run build:bundle
node --test tests/bundled-runtime-host.test.mjs
```

Run vitest from the repository root; package directories give false failures. Do not edit `src/`
while the stdio tests run: they spawn the Host from source and check its build fingerprint.

What they cover:

- `kodax-host.test.ts`: in-memory owner client without token or endpoint; writes only its own home
  whatever `KODAX_HOME` says; second Host in the process refused; diagnostics reach both the Host log
  and the embedder's sink; close ends only children under its home; `privateTo` makes launchers,
  `host serve` and `host status` fail at once naming the app; create again after close; the library
  source has no `process.exit`, signal handler or console write.
- `stdio-host-client.test.ts`: stdout carries only frames even when an extension prints; stdin end
  exits the child and its MCP server; `--orphan-exit-ms` / `--sessions-dir` refused; spawned client
  survives a killed child and ends it on close; a second client names the holder.
- `scenario.contract.test.ts`: the same v2 scenarios over IPC, memory and the stdio binding.
- `bundled-runtime-host.test.mjs`: `dist/sdk-runtime.js` runs a Host and never imports Ink or React.

## Manual checklist

Use a scratch directory, never `~/.kodax`, unless a step says so.

1. **In-process Host.** In a Node script, `createKodaXHost({ home: '<abs>/h1' })`, `connect`, create a
   Session and submit a short prompt with a configured provider. Expect the reply in the view, files
   only under `<abs>/h1`, no `daemon.json` endpoint or token file, nothing printed by KodaX.
2. **Home held.** While step 1 runs, set `KODAX_HOME=<abs>/h1` in another terminal and run
   `kodax host status`. Expect it to report the Host that serves only your app, with its PID, and
   `kodax host serve` on that root to fail at once.
3. **Close.** `await host.close()`; expect `closed` to settle, the lock released, a following
   `kodax host status` to say stopped, and the script to keep running (no exit).
4. **Relative home.** `createKodaXHost({ home: 'h1' })` rejects before anything is written.
5. **Child Host.** `spawnKodaXHostClient({ home: '<abs>/h2', client: { name: 'probe', version: '1' } })`;
   create a Session. Kill the `host serve --stdio` child from the task manager. Expect `onError` to
   hear the exit, the client to start a new child on `h2`, and the Session still listed.
6. **Windows Ctrl+C.** Run step 5 from a console and press Ctrl+C in the parent's console with a
   handler that keeps the parent alive. Expect the child to stop and the client to start another.
7. **Non-Node client.** `kodax host serve --stdio --home <abs>` and type
   `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}` as one line. Expect one JSON line
   back with `role: owner`. Type `not json` and expect one failure frame with `id: null` and
   `reason: parse_error`, with the process still serving. Pipe in a single line over 8 MiB on a
   fresh run and expect one `limit_exceeded` frame with `reason: invalid_frame`, then the exit.
   Close stdin on a fresh run and expect a clean exit.
8. **Electron.** In a packaged Electron main process, call `spawnKodaXHostClient`. Expect the child to
   start as Node (`ELECTRON_RUN_AS_NODE` scrubbed before KodaX loads) and the app window unaffected.

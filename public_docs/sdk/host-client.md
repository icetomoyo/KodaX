# Build a client of a KodaX Host

This guide is for you if you write a UI or a tool that talks to a KodaX Host: a Node app, a desktop
app or a web page. A Host is the process that keeps one person's Sessions and runs their agents.
Your client speaks the v2 protocol to it, shows what it does and sends what the person asks.

Related guides: [Overview](overview.md) for choosing an entry, the
[Host protocol reference](host-protocol-reference.md) for every method's params and result,
[Run a KodaX Host](../deployment/host.md), [Platform backends](host-platform.md), and
[In-process](in-process.md) and [Optional modules](optional-modules.md) for agents in your process.

For other languages, use the [Host protocol specification and conformance fixtures](host-protocol-spec.md).

## Choose an entry

| You want to | Use | From |
|---|---|---|
| Use the Host on this machine, and start it when none runs | `ensureKodaXHostClient` | `@kodax-ai/kodax/client` |
| Reach a Host over the network from Node | `connectKodaXHost` | `@kodax-ai/kodax/client` |
| Reach a Host from a web page | `connectKodaXHost` | `@kodax-ai/kodax/browser` |
| Run a Host of your own in this process | `createKodaXHost`, then `host.connect` | `@kodax-ai/kodax/runtime` |
| Run a Host of your own in a child process | `spawnKodaXHostClient` | `@kodax-ai/kodax/client` |

Each returns a `KodaXHostClient` whose first connection is open. If it cannot be opened, the promise
rejects with a `HostProtocolError`. All are built on `createKodaXHostClient({ open })`, but the
package exports nothing that opens such a connection, so use the entries above.

### The Host on this machine

```ts
import { ensureKodaXHostClient } from '@kodax-ai/kodax/client';

const host = await ensureKodaXHostClient({
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId, instanceSecret: savedSecret },
  onStartupProgress: progress => showProgress(progress),
  onError: error => console.warn(error),
});
```

- It starts the Host of this home when none runs, or replaces an idle older one. If the Host goes
  away later, the client starts it again.
- `homeDir` is the directory that contains `.kodax`, as with the CLI's `--home`.
  `daemonStartupTimeoutMs` limits how long the start may take.
- `userInputTimeoutMs` sets how long a question to the person waits on a Host this call starts. `0`, the
  default, waits indefinitely. A Host that already runs keeps its own setting.
- `instanceId` and `instanceSecret` let the Host recognise your app after a restart, so its work is
  still its own. Store them once per installation.
- `exitWhenIdle: true` makes a Host this client started stop about 30 seconds after its last client
  leaves, unless it still has work.
- `onError` receives what no call tells you, such as a failed reconnect.
- If it cannot start or use the Host, it rejects with `unavailable`, and `reason` says why. `retryable`
  says whether trying again can help. A cancelled start rejects with `cancelled`.

| `reason` | Meaning |
|---|---|
| `startup_timeout` | The Host did not become ready within `daemonStartupTimeoutMs`. |
| `host_busy` | An older Host has work, and it speaks only the older protocol, so it can be neither used nor replaced yet. |
| `host_too_old` | Another installation runs a Host from before protocol v2. Stop it from that installation (the error names the command), or update that installation. |
| `client_too_old` | This process loaded an earlier KodaX than the one installed. Restart it. |
| `home_private` | A program runs a Host of its own on this home. Close that program, or use another home. |
| `host_unhealthy` | A Host holds this home but does not answer as itself. |
| `startup_failed` | The Host process failed to start. The message says why. |
| `connect_failed` | The Host runs but could not be reached. |

The local connection has the `owner` role and its answers carry paths on this machine, so the client
is typed `KodaXHostClient<'local'>`. It names a project with `projectRoot`, an absolute path. It can
also manage the Host itself, with methods such as `host.get`, `host.preflight` and `host.stop`.

#### Startup progress

`onStartupProgress` receives the launcher's stages: `checking`, `starting`, `upgrading`, `waiting`
(with a `reason`: `connected_clients`, `host_starting` or `host_stopping`), `initializing` (with a
`phase`: `modules`, `extensions`, `runtime`, `recovery`, `mcp`, `sessions`, `a2a` or `listener`),
`connecting` and `ready`. `ready` means the client can be used, not that anything is drawn. The
callback is not awaited and its errors are ignored. It runs again when the client restarts the Host.

### Shared Host over stdio

A desktop app in any language can share the user's providers, credentials, Skills and Sessions with
the CLI and Space. Spawn `kodax host connect --stdio` with private pipes. To check support without
starting a Host, run `kodax host connect --help` and check for exit 0 and a usage line naming
`kodax host connect`. Some older builds show only group help.

- The bridge uses `KODAX_HOME` or the default user data root. `--home <dir>` selects `<dir>/.kodax`.
  `--timeout-ms` limits startup (default 60000). `-m`/`--provider`, `--model`,
  `--user-input-timeout-ms` and `--exit-when-idle` affect only a Host this bridge starts.
- Send one UTF-8 JSON-RPC frame per line. Start with `initialize` for `kodax/2` without `auth`.
  The bridge handles IPC credentials. Read stdout for frames and drain stderr for diagnostics.
  See the [stdio binding](host-protocol-reference.md#the-stdio-binding) for errors and exit codes.
- Give each concurrent window its own `(instanceId, instanceSecret)`. Reuse a pair only when
  reconnecting the same window. A second connection with that pair replaces the first (`4409 replaced`).
- Close stdin to disconnect. The bridge leaves the shared Host running. If the link breaks, spawn a
  new bridge, initialize again, restore subscriptions and call `lease.resume` for retained leases.
  Check what happened before repeating commands with an unknown outcome.
- On Windows invoke the executable directly or run Node with the package's `scripts/kodax-bin.cjs`.
  Avoid `cmd.exe /C kodax.cmd`. Leave the child outside a Job Object or enable
  `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`. Otherwise a Job with `KILL_ON_JOB_CLOSE` can kill the
  shared Host when the app exits.

### A Host on the network

```ts
import { connectKodaXHost } from '@kodax-ai/kodax/client'; // '@kodax-ai/kodax/browser' in a page

const host = await connectKodaXHost({
  url: 'https://alice.workspaces.example.com',
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId },
  credential: async () => (await fetch('https://app.example.com/api/kodax-token')).text(),
});
```

- `url` is `http`, `https`, `ws` or `wss`. An address without a path gets `/v2`.
- `credential` returns a JWT, for each connection and again at 80% of its life to renew it. A throw
  fails the first connect, is retried on a reconnect, and on renewal goes to `onError`.
- A browser paired with the Host leaves `credential` out; its cookie proves who it is. A page the
  Host serves passes `location.origin` as `url`.
- `instanceId` is required here: 4 to 128 letters, digits, `_` or `-`. `instanceSecret` (32 to 256
  characters) is optional; without it, leases end with each connection.
- Two connections with the same `instanceId` and `instanceSecret` are one client, and the Host
  closes the older one for good. Give each browser tab its own identity.
- Node needs version 22.4 or later, for the global `WebSocket`.

Tokens, roles, origins and pairing are set up on the Host side: see
[Run a KodaX Host](../deployment/host.md) and [Remote access](../deployment/remote-access.md).

### A Host of your own

When your app owns the agent and nobody else should reach its Sessions, run a Host that serves only
your app. It is the same Host as `kodax host serve`, so everything below in this guide applies.

**Give it a home of its own.** `home` is the data root itself (what `KODAX_HOME` names), as an
absolute path. While your Host runs, no other Host, CLI or app can serve that home: they fail at once
and name your app. Pointed at `~/.kodax`, it locks the person's CLI and KodaX Space out until it
closes. The Host does not open a socket, write a token or serve A2A or the network.

In this process:

```ts
import { createKodaXHost } from '@kodax-ai/kodax/runtime';

const kodax = await createKodaXHost({ home: path.join(app.getPath('userData'), 'kodax') });
const host = await kodax.connect({ client: { name: 'my-app', version: '1.0.0', instanceId: savedId } });
// ... use host as in the rest of this guide ...
await kodax.close();
```

- `connect` returns a `KodaXHostClient<'local'>` with the `owner` role, without a token. Connect as
  many clients as you like; each `instanceId` is one client.
- `close()` lets Runs settle for a bounded time, ends the clients and gives up the home. `closed`
  settles when the Host ends, also when a client stopped it with `host.stop`. After it, the process
  can create a Host again.
- One Host per process. A second `createKodaXHost` while one runs is refused and names the home in
  use; to run several, use child processes.
- The Host never ends your process, installs no signal handler and does not write to stdout or
  stderr. On `close()` it ends the child processes it started, and no others.
- `defaultProvider`, `defaultModel`, `permissionTimeoutMs` and `userInputTimeoutMs` mean what they
  mean for `kodax host serve`.

**Your own tool policy.** v2 has no `beforeToolExecute` callback. Its place is an extension
`tool:before` hook, which runs on every tool call of every Run, after saved grants and under every
permission mode, Full Access included. `extensions` takes extensions as functions in your process, so
a hook can use your app's state:

```ts
const kodax = await createKodaXHost({ home, extensions: [(api) => {
  api.hook('tool:before', ({ name, input, sessionId, executionCwd }) => {
    if (name === 'bash' && !policy.allows(sessionId, input)) return { decision: 'ask', reason: 'Not on the allow list.' };
    return undefined;
  });
}] });
```

- Return nothing to let the call go on, a string to block it with that text as the tool result, or
  `false` to block it with a standard message.
- `{ decision: 'ask', reason }` asks the person: clients see a `permission` interaction with your
  reason and no `grantSuggestions`, answered with `allow_once` or `reject`. A block from any hook wins.
- `sessionId` is the Session the user started, also for calls its child Agents make. `executionCwd`
  is the directory the call runs in.
- `tool:before`, `tool:after` and `path:read` hook contexts also carry optional `actorPath`
  (canonical child actor path, such as `/root/researcher`) and `actorTurnId` when a child
  Agent invokes a tool (including nested `script_exec` calls). Root Runs omit both fields,
  so `actorPath !== undefined` identifies a child Actor without changing `sessionId`.
- Each function has the shape of an extension file's default export. They run after the home's own
  extensions and survive `extension.reload`. One that throws fails `createKodaXHost`.
- `spawnKodaXHostClient` and other Hosts take extensions only as files in their home.

**Your own tools.** The same functions can add tools with `api.registerTool`. A tool runs
in your process, and the Runs of every Session can use it:

```ts
api.registerTool({
  name: 'lookup_order',
  description: 'Finds an order by its id.',
  input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  sideEffect: 'readonly',
  toClassifierInput: (input) => `lookup_order ${JSON.stringify(input)}`,
  handler: async (input) => orders.describe(String(input.id)),
});
```

- `handler` returns the text the model reads, an array of `KodaXToolResultContentItem`
  (`{ type: 'text', text }` and `{ type: 'image', path, mediaType?, retention? }`), or a
  `StructuredToolResult` (`{ content, isError?, metadata?, handoff?, endRun? }`).
  An image item with `retention: { slot, keepLatest, evictAt?, label? }` is automatically pinned
  into the Session's `.media` store as a `VisualObservation` and folded to a text placeholder with
  its `observationId` once that slot exceeds `evictAt` (default `max(keepLatest * 2, keepLatest + 2)`
  to preserve prompt caches; set `evictAt: keepLatest` for strict sliding-window retention).
  Canonical history keeps every original frame, and the model can inspect folded frames via
  `visual_inspect`.
- Optional tool definition flags: `scriptCallable` (default `true` for extension/host tools; set
  `false` to keep a tool direct-only and unreachable inside `script_exec`), `deferLoading: true`
  (omit infrequent schemas from `tools[]` until discovered via `tool_search`), and
  `describeForReview` (provide target facts to the Auto reviewer). Returning
  `endRun: { reason? }` ends the Run cleanly after the tool batch settles without another model
  call; returning `handoff` suspends the Run for human takeover.
- `sideEffect` says what the tool changes. Plan mode runs only `readonly` tools. Calls of
  other tools go through approval, as KodaX's own do.
- `toClassifierInput` is one short line that says what a call does, for the Auto mode
  reviewer. Keep file contents and secrets out of it.
- A tool with the name of a KodaX tool takes its place.
- A backend outside your process lends tools with a
  [`host_tool` lease](host-platform.md#lend-tools) instead.

#### From `runKodaX` to a Host of your own

| With `runKodaX` | With a Host of your own |
|---|---|
| `events.beforeToolExecute` | The `tool:before` hook above |
| `context.assertReadablePath` | The extension `path:read` hook (`api.hook('path:read', ...)`) guards `read`, `glob`, `grep` and `assertReadablePath` before directory expansion or file reads; ask about `bash` via `tool:before`. |
| `registerTool` on an extension runtime | `api.registerTool` above |
| `context.excludeTools` | `policy.tools` of the Session, a list of the tools that stay. See [which to take away](host-platform.md#set-limits-with-a-session-policy). |
| `context.prompt` | `policy.prompt` of the Session, with the same `kodaxGuidance` and `context` |
| `context.resolveShellPermissionMode` | `permissionMode` in `session.settings.update` |
| `context.shellExecution` | `shellExecution` in `session.settings.update` |
| `runWithProviderCredential` | `provider.key.set`, or a [credential lease](host-platform.md#lend-credentials) that keeps the key in your app |
| `verifyProviderCredential` | `provider.verify` |
| `options.compaction` | Compaction is automatic. `compactionTriggerPercent` and `compactionTriggerTokens` in `session.settings.update` set when it starts; `session.compact` compacts now. |
| `usage` in the result | `stats.get`, `stats.requests` and `stats.tools` |
| `session.storage` | The Host keeps every Session in its home |

A Host in your process shares these with the rest of the process, and the sharing is not removed:

- **The data root.** While the Host runs, it is the process's: other KodaX library calls in your
  process read and write the Host's home too.
- **Environment variables.** The `KODAX_*` variables that the home's `config.json` sets go into
  `process.env`.
- **Registries and services.** The provider and tool registries, the language servers and, on
  Windows, the process helper.

A sink you set with `setKodaXDiagnosticSink` keeps working: it receives every diagnostic in the
process, and the Host also writes them to the log in its home. If the sharing does not suit you, use
a child process.

In a child process:

```ts
import { spawnKodaXHostClient } from '@kodax-ai/kodax/client';

const host = await spawnKodaXHostClient({
  home: '/var/lib/my-app/kodax',
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId },
});
// ... use host ...
host.close(); // ends the child
```

- It takes the options of `createKodaXHost` plus `client`, `onError` and `recoveryLeases`, and
  starts `kodax host serve --stdio` with the same Node (in Electron, as Node) and the KodaX it was
  loaded from.
- The child serves only this client and shares nothing with your process. Closing the client ends
  the child. If the child dies, the client starts another on the same home and recovers, as it does
  after any lost connection. `onError` hears why it died.
- The first start may take up to 60 seconds before it fails with `unavailable`; the error quotes
  what the child wrote to stderr.
- On Windows the child shares your console, so a Ctrl+C there stops it too, and the client then
  starts another. Elsewhere it runs in its own process group.

Apps not written in Node can run `kodax host serve --stdio --home <dir>` themselves, which serves
`<dir>/.kodax`; the binding is in the [protocol reference](host-protocol-reference.md#the-stdio-binding).

## What the handshake tells you

`host.handshake` is what the Host granted the current connection:

| Field | Meaning |
|---|---|
| `role` | `owner`, `user` or `service`. For display and diagnosis only. |
| `subject` | Who the credential names. |
| `host` | The Host's `id` and `version`. |
| `methods` | Every method this connection may call. |
| `features` | Optional features. This Host sends none. |
| `locks` | Settings the Host operator fixed for this connection, such as `fullAccess`. |
| `limits` | `maxFrameBytes`, and when present `idleTimeoutMs`, `blobChunkBytes`, `maxBlobBytes`, `blobQuotaBytes`. |
| `expiresAt` | When the credential ends, in UTC milliseconds. Absent when it does not expire. |

Decide what to offer from `methods` and `locks`, not from `role`: what a role may do can change
between Host versions. Read the handshake again after each reconnect.

```ts
const can = (method: string) => host.handshake.methods.includes(method);
const showSettings = can('session.settings.update');
const showFullAccess = !host.handshake.locks.includes('fullAccess');
```

## The core loop

Every call goes through `host.call(method, params)`. A command, a call that changes something,
carries a `requestId` you make with `createRequestId()`. Times are UTC milliseconds. Cursors and
revisions are opaque: pass them back, do not parse them. The Host refuses params it does not know.
Ignore result fields you do not know.

### Sessions

```ts
import { createRequestId } from '@kodax-ai/kodax/client';

const { session } = await host.call('session.create', {
  requestId: createRequestId(), project: 'app', title: 'Fix the build',
});
```

- `project` is a path inside the Host's workspace. The local owner uses `projectRoot` instead.
- `session.list` pages with `limit` and `cursor`, and filters by `project`, `tag`, `surface`,
  `includeArchived` and `includeTemporary`. `temporary: true` Sessions are hidden by default in both
  `session.list` and `host.observeHost`; pass `includeTemporary: true` to list live temporary
  Sessions. `session.get` reads one Session (including by id when hidden).
- `session.archive`, `session.unarchive` and `session.delete` each name a state, so sending one
  again changes nothing.

### Follow the Session view

```ts
const observation = await host.observeSession(session.id, {
  onView: (view, { reset }) => render(view, reset),
  onClosed: reason => showClosed(reason),
});
```

- `onView` gets the whole view after every change; the client applies the Host's patches for you.
  The promise resolves once the first view arrived. After a reconnect, the client subscribes again
  and sends a fresh view.
- The second argument says where the view stands: its `epoch`, and `reset`. `reset` is true when
  the view is in another epoch than the last one the observer got: the Host restarted, or the
  Session was rewound or moved to another branch. A reconnect to the same epoch is not a reset, and
  compacting the Session keeps the epoch.
- `onClosed` means the Host ended the view for good, for example because the Session was deleted.
- `observation.close()` stops following. It does not stop any Run.

The view (`HostSessionView`) holds `items` (the conversation), `session`, `runs`, `queue` (inputs
waiting), `interactions`, `settings` (what is in effect), the `workflows` the Session started, and
when present `activity`, `contextBudget` and `sandbox`. An item with `textTotal` carries only the
end of its text; `item.read` pages through all of it. A tool item's `tool.change` says what a file
tool changed. Values you only show, such as an item's `type`, are open strings: show the text of an
item type you do not know.

`items` holds the newest 150. To show more, keep the items that leave the view, and read older
ones with `history.read`:

- Within one epoch, a `settled` item that leaves slid out of the window. The conversation still
  has it, and `history.read` returns it under the same id, also while its Run goes on. Keep it.
- A `live` item that leaves was discarded or replaced, for example when a provider request was
  retried. Drop it.
- On `reset`, drop everything you kept, slid-out items included, and read history again.

Some items are for people only and never come back from `history.read`: notices, a Run's error,
and side-chat reports, of which the view shows the newest 8. Task results, and messages saved by
old builds without an id, can carry another id in `history.read` than in the view.

A command's answer and the view change it causes can arrive in either order. Match them by id, for
example by a user item's `inputIds`.

`host.observeHost({ onView })` follows the Host document the same way: the newest Sessions
(including `titleSource` and `lastRun.summary`), the Runs at work, and what waits on a person
in any Session. It never continues a Run it lists; only a Session view does.

`host.observeActor(sessionId, actorPath, { onView })` follows a single child subagent's turns,
live progress, outputs, and errors over `view.subscribe` (`target.kind: 'actor'`), using the
same `ViewItem` shape as Session views. It carries the child's recent progress and its outputs,
not a full transcript: the Host keeps only a bounded window of a running child, so a long child
cannot grow the view without limit. Use `session.rename` (`{ requestId, sessionId, title? }`)
to rename a Session manually or regenerate its title.

After a Run the user typed completes, a Session view may carry `suggestion` (`{ text, runId }`):
a guess of the user's next message. Show it as ghost text in the input box, and fill it in only on
an explicit key (the REPL uses `Tab` or `→`). Enter on an empty input sends nothing, so a user who
did not read the guess never sends it by accident. The Host drops `suggestion` when the next
input is accepted. `config.update({ nextStepSuggestion: false })` turns it off.

### Submit input

```ts
const { input } = await host.call('input.submit', {
  requestId: createRequestId(), sessionId: session.id, text: 'Run the tests and fix what fails.',
});
```

- The `requestId` is the input's id. Keep it until you know what became of it.
- The answer is the input's state, not its result: `queued`, `submitted` (with `runId`), `withdrawn`
  or `dropped`.
- `delivery` is `immediate`, `after_turn`, `steer` or `redirect`. `steer` and `redirect` name a Run
  in `targetRunId`.
- `input.get` reads an input again. `input.withdraw` takes back a queued one and returns its text.

### Answer interactions

A Run can stop to ask the person something. It shows in the view's `interactions`, for every client
attached to the Session. The first valid answer settles it.

| `kind` | Asks for | Answer with `response` |
|---|---|---|
| `question` | One choice from `options`, or typed text | `{ kind: 'question', answer }` |
| `question_multi` | Several questions at once | `{ kind: 'question_multi', answers }`, keyed by each question's text |
| `question_input` | Typed text | `{ kind: 'question_input', text }` |
| `permission` | Approval of a tool call | `{ kind: 'permission', decision }` |

```ts
await host.call('interaction.respond', {
  requestId: createRequestId(), interactionId: interaction.id,
  response: { kind: 'permission', decision: { type: 'allow_once' } },
});
```

- A permission's `request` gives `toolName`, `reason`, `risk` and `inputPreview`. When the tool
  would change a file, `diff` has the `path`, `added` and `removed` line counts, and `unified`
  hunks. Show them.
- `decision.type` is `allow_once`, `reject` (with an optional `reason` for the model), or
  `allow_session` / `allow_always` with `suggestionId` set to the `id` of one of its `grantSuggestions`.
- Some requests offer no `grantSuggestions`, and the answer covers only that call. Under Full Access only
  deleting an important folder asks this way (ADR-092): recursive deletion of a drive root, a
  top-level folder of a drive or of the home directory, the home directory, or the project root or an
  ancestor, and a glob such as `rm *` that selects everything in one of them. Saved grants never match
  it.
- `{ kind: 'skip' }` leaves a question unanswered. `{ kind: 'dismiss' }` closes it: a question goes
  unanswered, a permission is refused. Leave a `kind` you do not know unanswered.
- The answer's `status` is `answered`, `unanswered`, `dismissed`, or `already_resolved` when another
  answer came first.

### Read a Run's outcome

A Run is in progress until it has an `outcome`. Branch on that, not on `phase`.

```ts
import { HostProtocolError } from '@kodax-ai/kodax/client';

async function waitForOutcome(runId: string) {
  for (;;) {
    try {
      const { run } = await host.call('run.wait', { runId, timeoutMs: 60_000 });
      return run.outcome;
    } catch (error) {
      if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'timeout') throw error;
    }
  }
}
```

- `run.wait` answers once the Run has an outcome, or fails with `timeout` after `timeoutMs` (60 s at
  most). The Run goes on; ask again.
- `outcome.status` is `completed`, `failed`, `cancelled`, `interrupted` or `unknown`. `unknown` is
  not success: the Host cannot tell yet.
- `outcome.effects` says whether what the Run changed outside the conversation is known. `code` is
  stable for programs — for example `time_limit` or `token_limit` (`status: 'interrupted'` when
  `budget.maxDurationMs` or `budget.maxTokens` is reached), and `iteration_limit_wrapped_up`
  (`status: 'completed'` with `finalText` when `budget.wrapUpOnLastIter: true` synthesizes on the
  final turn). See [Session policy](host-platform.md#set-limits-with-a-session-policy) for
  `budget` (`maxTokens`, `wrapUpOnLastIter`), `allowPrivateNetwork`, and
  [Lend tools](host-platform.md#lend-tools) for per-tool `timeoutMs`, `lease.cancel`, and
  `answerToolCalls((call, { signal }) => ...)`.
- `outcome.failure.historyRejected: true` means the Session's previous Run ended with the same
  provider content rejection, so the history is the likely cause. You may offer `session.recover`;
  the Host changes nothing by itself.
- Wait through `notice.code: "output_limit_continuing"`. The Host can resume a cut-off text answer three times.
  `output_limit_exhausted` signals that all three attempts were used. Check the Run outcome even if you missed the notices.
  With `status: "interrupted"` and `code: "output_limit"`, the answer is incomplete. Keep `finalText` as partial output.
  Recovery also covers reasoning-only truncation. If no public text was produced, `finalText` is absent.
- `finalText` joins the answer segments without separators. A tool call starts a new answer.
  `finalTextTruncated` only indicates the 64,000 UTF-16 unit preview limit. For the full answer, call
  `item.read` on the settled assistant item for that answer and concatenate pages in `nextCursor` order.
  All continuations share that item. `run.list` omits the preview.

### Stop a Run

`run.stop` with a `requestId` and the `runId` asks a Run to stop. The answer only says the request
was recorded; the `outcome` says how the Run ended.
`session.cancel` with `ifRunId` stops every Run of the Session, but only while that Run is still
its current one, so a late Stop does not end work that started after it. Background work keeps
running; see below.

### Background work, wakes and schedules

A Session can start a turn without the user. A background command that ends, a child Agent or
Workflow that reports, a monitor that prints lines, a schedule that fires, or a message from another
Session wakes it: an idle Session starts a turn, a running turn takes the notice at its next step.
In the view and history such a turn starts with an item of type `task_completed` whose text says what
happened; a child Agent's or Workflow's report also carries `task`. Show it as an event, not as
something the user said.

- `wake` in the Session view says how many notices wait (`pending`) and, in `held`, why none starts
  now: `stop` (the user stopped a turn, so the Session's own background work waits for their next
  input), `limit` (20 turns ran without the user; their next input releases the rest) or `client`
  (`waitingFor` names what a client must lend). Show an unknown reason as held.
- `backgroundShells` in the view lists the Session's background commands: running ones first, then up to
  50 that ended, kept for review. Each has a `status` (`running`, `done`, `failed` or `stopped`; absent
  reads as `running`), and an ended one has `endedAt` and usually `exitCode`. Child Agents still at work are
  the `actor.tree` entries that have a `parentPath`, `state: 'running'` and a `currentTurnId`;
  `actor.interrupt` with its `path` as `actorPath` and that `turnId` stops one.
- A Stop ends only the turn and its foreground work. `session.background.stop` with a `shellId` stops
  one command; without it, all background work of the Session. `session.archive` stops it too.
- To ask before exiting, as the REPL does: the handshake's `lifecycle` says whether the Host outlives
  the client (`persistent`); the lists above say what still runs; `session.background.stop` stops it.
- `schedule.create` takes a `prompt` and either a five-field `cron` (Host local time) or
  `delaySeconds` (at least 60). `schedule.list` and `schedule.delete` manage them. A schedule fires
  only while the Host runs; one missed while it was down fires once when it starts. `schedule.create`
  is never resent, because a second create is a second schedule.

### Pause, resume and human handoff

A Run can pause cleanly at an atomic tool boundary for human takeover — either initiated by a client
or requested by a tool / policy hook — without aborting in-flight tools or losing state across Host
restarts (protocol revision 3):

- **Active takeover**: `run.pause({ requestId, runId, reason? })` requests a soft pause. Any tool
  call already running finishes and commits its `tool_result` first, then the Run enters
  `waiting: { kind: 'paused', since, reason? }`. Resume the same Run with
  `run.resume({ requestId, runId, note?, attachments?, localAttachments?, leases? })`, optionally
  attaching a human note and fresh screenshot (pinned as a `VisualObservation`).
- **Passive handoff**: An in-process tool (`api.registerTool`) can return
  `{ content, handoff: { reason, instructions?, category?, target? } }` (`StructuredToolResult`) to
  commit its `tool_result` and immediately suspend with a pending `kind: 'handoff'` interaction.
  Alternatively, a `tool:before` hook can return `{ decision: 'handoff', reason, instructions?, category?, target? }`
  (precedence: `block > handoff > ask > allow`), which skips executing the tool and suspends so a
  human can handle it without automatic tool replay afterward.
- **Answering a handoff**: Call `interaction.respond` with
  `{ kind: 'handoff', status: 'completed' | 'cancelled' | 'failed', note?, attachments?, localAttachments? }`.
  Sending `dismiss` settles it as `cancelled`. Pending `handoff` interactions survive Host restarts
  and reappear in `interaction.list` and the Session view.
- **While suspended**: `maxDurationMs` countdown pauses, `run.wait` stays pending, `steer` fails
  with `conflict`, `run.recover` leaves `paused`/`handoff` Runs suspended, and `run.stop` terminates
  them cleanly. Remote `user` connections send `attachments` (`BlobAttachment` via `blob.*`);
  `localAttachments` is restricted to local (`owner`) connections. `service` connections may call
  `run.pause` and `run.resume`, but cannot answer `interaction.respond`.

### Read history

- `history.read` without a cursor returns the newest page, oldest item first. `nextCursor` reads the
  page before it, `newerCursor` the page after. Its items have the same shape as view items.
- `history.search` finds text anywhere on the active branch of the Session (including compacted
  ancestors, while excluding abandoned edit/retry sibling branches). `history.read` with
  `around: { itemId: hit.itemId }` opens the page around a hit.
- A cursor or id that fails with `resync_required` belongs to a conversation the Host no longer
  keeps. Start again from the newest page.

### Change settings

```ts
const { revision } = await host.call('session.settings.get', { sessionId });
await host.call('session.settings.update', {
  requestId: createRequestId(), sessionId, ifRevision: revision,
  patch: { permissionMode: 'accept-edits', effort: null },
});
```

- `session.settings.get` returns the Session's own choices. The view's `settings` shows what is in
  effect, Host defaults included.
- `null` clears a setting, so it follows the Host's default again.
- With `ifRevision`, the update fails with `conflict` when the settings changed since you read them.
  Read them again, then decide.
- A locked setting is refused with `forbidden` (reason `locked`).
- `patch.workMode` (`'agent' | 'coding'`, default `'coding'`) selects the working surface and locks
  after the Session's first admitted Run (`workModeLocked`). `patch.toolMode` (`'script' | 'direct'`,
  default `'script'`) selects tool orchestration independently of `workMode`, stays changeable at any
  idle boundary, and resets to `'script'` when set to `null`. Legacy values `'workMode: "script"'`,
  `'code_mode'` and `'code_mode_only'` are rejected with `invalid_params`.
- `provider.list` and `provider.reasoning.efforts` fill model and effort pickers.
- `patch.shellExecution`, sent only by the `owner`, sets the shell and environment the Session's
  commands get, as `context.shellExecution` does [in process](in-process.md#shell-execution).
  `environment.inherit: 'none'` gives commands only what the OS needs, and `denyPatterns` removes
  variables by name, such as keys your app keeps in its environment.
- `patch.writableRoots` and `patch.readOnlyRoots` are also `owner`-only session-local lists of up to
  16 existing absolute directories (never saved to `config.json`). A `readOnlyRoot` may sit inside
  the project or a `writableRoot`, but may not equal or contain the project root or any
  `writableRoot` (`invalid_params`). Text writes (`write`, `edit`, `undo`, including symlinks) are
  refused inside `readOnlyRoots` in every permission mode including `full-access`; in `plan`,
  `accept-edits` and `auto`, the shell sandbox enforces `denyWrite` (and grants Windows `allowRead`
  for external read-only roots), while `full-access` keeps direct-host `bash` execution.

## More of a conversation

### Retry, edit and branches

A Session's conversation is a tree. `session.lineage.get` reads it, oldest entry first, and
`activeEntryId` is where the next Run goes on from. Three commands move the conversation. Each
fails with `conflict` while the Session is running.

| You want to | Call | What happens to the rest |
|---|---|---|
| Retry or edit a message in a new Session | `session.fork` with `turn` and `before: true`, then `input.submit` to the new Session | The source Session stays as it was. |
| Retry or edit in place | `session.rewind` to the turn before it, then `input.submit` | The later turns leave the conversation. |
| Go back to another branch | `session.branch.select` | The branch you leave stays in the tree. |

A `turn` comes from `history.resolveTurn`:

```ts
// Edit the user message `itemId` in a new Session.
const { turn } = await host.call('history.resolveTurn', { sessionId, turn: { kind: 'item', itemId } });
if (turn) {
  const { session: copy } = await host.call('session.fork', {
    requestId: createRequestId(), sessionId, turn: turn.ref, before: true,
  });
  await host.call('input.submit', { requestId: createRequestId(), sessionId: copy.id, text: editedText });
}
```

- `turn.kind` is `latest`, `previous`, `index` (from the oldest, which is 0) or `item`, for the
  turn a view or history item belongs to. When none matches, `unavailable` comes instead of `turn`.
- A `ref` stands for the conversation as you read it. If the conversation changed since, the
  command fails with `resync_required`; resolve the turn again.
- To retry the newest answer in place, resolve `{ kind: 'previous' }`, rewind to it and submit the
  question again. A Session with one turn has no previous turn; fork it with `before: true` instead.
- `session.rewind` and `session.branch.select` also take an `entry` from the tree with
  `ifActiveEntryId`, the `activeEntryId` you read. They fail with `resync_required` when the
  conversation moved on.
- `summarize: true` on `session.branch.select` puts a summary of the branch you leave after the
  entry, so the model knows what was tried.
- `session.lineage.label` names an entry. A label can stand in for the entry's id.
- None of them undoes what tools changed on disk.
- The followed view arrives with `reset` after a rewind or a branch switch.

`session.recover` starts a new Session from a summary of this one, made without a model call. It
is for a conversation that cannot go on, such as one whose Run failed with `historyRejected`.

### Side chat

`session.side.open` returns the side chat of a Session: a Session of its own that can read the
conversation so far and does not change it. Submit input to it as to any Session. Asking again
returns the same side chat; there is one for each branch of the conversation and each client
identity. A side chat's `session.sideChat` names the Session it was opened from.

### Goals

A goal keeps the Session working towards an objective. While the goal is `active`, a Run whose
model stops before the goal is reached goes on.

```ts
await host.call('session.goal.create', {
  requestId: createRequestId(), sessionId, objective: 'All tests in packages/api pass.', tokenBudget: 2_000_000,
});
```

- The goal applies from the next Run. Create one on a new Session before its first input, or on a
  Session that is not running.
- `status` is `active`, `paused`, `budget_limited` (it used `tokenBudget`), `blocked` (the model
  reported an obstacle, named in `blocker`) or `complete`.
- A Session has one goal at a time. `session.goal.pause`, `resume` and `clear` change it while the
  Session is idle. `session.goal.get` reads it, with `tokensUsed` and `timeUsedSeconds`.
- `session.goal.resume` with `tokenBudget` gives the goal that limit, and also takes up a
  `budget_limited` goal. The limit must be above `tokensUsed`.
- `session.goal.charge` adds `tokens` spent for the goal outside the Session, such as by other
  Sessions you run for it, so they count against `tokenBudget`. It works while the Session runs:
  the Run adds them at its next step or its end. The SDK does not send it again on its own; read
  the goal to see whether it counted.

**Work outside the Session.** When the model hands work to something outside the Session, such as
other Sessions or a queue of your app, and stops to wait, an `active` goal would continue the Run
at once. KodaX waits by itself only for the Session's own child Agents. For other work, two hooks
of an extension in your process keep the goal waiting; `pending` stands for your app's own record:

```ts
api.hook('goal:before-continue', ({ sessionId }) => (pending.has(sessionId) ? false : undefined));
api.hook('tool:before', ({ name, input, sessionId }) => {
  if (name !== 'update_goal' || input.status !== 'complete' || !sessionId || !pending.has(sessionId)) return undefined;
  return 'update_goal: the work you handed out has not reported back. Check its results before you complete the goal.';
});
```

- `goal:before-continue` returning `false` ends the Run instead of continuing it. The goal stays
  `active` and goes on in the next Run, so submit the results as input when they arrive. It is
  asked after `turn:complete`; a hook that throws or takes longer than 30s lets the goal continue.
- The model completes a goal with its `update_goal` tool, so a `tool:before` hook on that tool
  holds completion while work is open. The text you return is the tool result the model reads.

### Commands, Skills and review

- `command.list` lists the commands a person may start: prompt commands and extension commands.
  `command.execute` runs one by name, as a person who types `/name args`. A command that needs the
  model starts a Run and answers with it. One the Host finishes itself answers with `success` and
  a `message`.
- `command.readPrompt` returns the text a prompt command would send, so you can show it or let
  the person edit it first.
- `skill.list` and `skill.get` show the Skills of a project. The model loads a Skill by itself
  when it needs one, and an input that starts with `/name` runs that Skill.
- `review.start` reviews the changes in the Session's project, as `/review` does. `args` choose
  what to compare, such as `--staged` or a base commit.
- `run.startTool` runs one tool the person named, without the model. Passing
  `tool: 'script_exec'` with `{ code, bindings? }` runs a deterministic Script cell with
  deep-frozen read-only `bindings` (zero LLM turns). The tool goes through the
  same permission checks, and the person's `text` becomes their message in the conversation.
- `session.notice.append` adds a line people read and the model does not, such as what a command
  of your own printed.

The REPL's own commands, such as `/model`, are not in `command.list`. Build them from the
methods in this guide.

### Workflows

A workflow is a script that runs many Agents for one task.

- `workflow.start` starts one as a Run of the Session. `name` picks a built-in workflow
  (`parallel-investigation`, `scoped-review`) or a saved one. Saved workflows are in the
  project's `.kodax/workflows/` and in `workflows/` under the Host's configuration directory
  (`~/.kodax/` by default); the project's wins when both have the name. `request` instead asks
  the Host to write a script for what you describe.
- `workflow.list` and `workflow.get` show how they stand. The Session view's `workflows` lists the
  ones the Session started.
- `workflow.pause` keeps a workflow from starting more Agents; those running go on.
  `workflow.resume` lets it go on. `workflow.stop` stops it.
- The model can start a workflow too, with its `run_workflow` tool.

## Settings a person manages

These are on the settings plane: the owner and `user` connections reach them, a `service` does
not. A Host operator can lock some of them; see [the handshake](#what-the-handshake-tells-you).

| Settings screen | Methods |
|---|---|
| Models and effort | `provider.list` (with `configured`: whether the Host can call it), `provider.reasoning.efforts`, and `provider`, `model` and `effort` in `session.settings.update`. `provider.reasoning.probe` asks the provider which efforts a model accepts; it costs one request per effort. |
| Provider keys | `provider.key.get` says whether a key is kept and where it comes from (`source`), never the key. `provider.key.set` saves one in the Host's `auth.json`; `provider.key.remove` deletes it. A key in the Host's environment comes first. |
| Custom providers | `provider.custom.list`, `upsert` and `remove`. The fields are in [Custom providers](../configuration/custom-providers.md). |
| MCP servers | `mcp.server.list` with each server's state, `mcp.server.validate` to check a configuration without saving it, `mcp.server.upsert` and `remove`. A running server keeps its old configuration until `mcp.server.reload`. `mcp.tool.list` and `mcp.tool.refresh` show their tools. |
| Configuration | `config.get` returns what is saved and what is in effect. `config.update` changes it, with `ifRevision`. `config.reload` reads it again after something else changed the file. |
| Extensions | `extension.list` shows what loaded and what failed. `extension.reload` loads changed modules again. |
| Saved approvals | `permission.grant.list` and `permission.grant.revoke`. |
| Memory | `memory.*`; see [Platform backends](host-platform.md#memory). |

`provider.reasoning.probe`, `mcp.server.reload` and `extension.reload` are never resent; see
[`unknown_outcome`](#unknown_outcome).

## Usage and troubleshooting

- `stats.get` gives a Session's totals of requests, tokens and tool calls. `stats.requests` and
  `stats.tools` list them one by one.
- A view item cut short carries `textTotal`. `item.read` pages through its whole text, its tool
  input, or its saved tool output.
- An `internal` error carries `incidentId`. It names the entry in the Host log; show it to the
  person so a support request can quote it.
- The owner can read `host.logs`, the Host's newest log entries, and `session.diagnostics`, a
  record of a Session and its Run to attach to a support request.
- `host.get` says which Host this is, its version and how much work it holds. Its
  `integrations` say when something configured does not work, such as A2A; the Host runs either
  way.

### Verify a visual deliverable

Default guidance asks the Agent to use `visual-review` and inspect actual
rendered pixels at the requested states. This is model guidance. The Host
does not force a tool call or gate Run completion on it. A direct inspection
can establish pixel facts. Record Skill use and visual checks separately.

| Evidence | How to check it |
|---|---|
| Available or disclosed | `skill.list` and `skill.resolve` report availability. Check the actual model request for the catalog entry to prove disclosure. |
| Invoked and loaded | For a model call, correlate the `skill` tool input and successful result with the playbook in the next request. An exact `input.submit({ skill })` can inject the body on the first turn without a `skill` tool call. Save the target and receipt together. |
| Image read | Page through `stats.tools` for a completed, successful `read` under the Run, including leaves inside `script_exec`. A trusted Host extension can match `tool:after` input path and image result to the call. |
| Image supplied | With a headless `createKodaXHost` and an image-capable test provider, match the image's `observationId` and bytes to a `tool_result` image in the next `stream` request. Check the final file separately for changes. |

Revision 9 exposes no combined Skill lifecycle or image-delivery receipt.
`stats.requests` counts requests without showing their image payloads.
Provider input proves SDK delivery to that adapter. To verify transmission,
inspect the serialized request at a controlled endpoint. Verify the reported
pixel facts against the actual render.

## Reliability

### Connection states

```ts
const stopListening = host.onConnectionChange((state) => {
  if (state.state === 'reconnecting') showOffline(state.attempt);
  else if (state.state === 'connected') offer(host);
  else showClosed(state.error?.kodaxCode ?? 'closed');
});
```

The listener is called at once with the current state. `connected` carries the `handshake`, and
`draining: true` once the Host says it is stopping: start nothing new until the next connection.

- `reconnecting`: the link was lost. The client opens a new one by itself, waiting from half a
  second up to 30 seconds between attempts. Calls made meanwhile wait for the next connection.
- `closed` is for good: you called `close()`, the client exited, or the Host refused in a way trying
  again would not change, such as a revoked device. `host.closed` settles then.

The client already acts on the Host's close codes; see the table in
[Run a KodaX Host](../deployment/host.md#who-can-connect). When it reconnects to a different Host,
one that replaced the old one, it continues once each Run of a followed Session that was left
part-way (phase `recovering`). It never continues a Run this client asked to stop.

### Resending and `requestId`

On reconnect the client retries queries and outstanding `resend: 'auto'`
commands unchanged unless cancelled. Keep one `requestId` per intent.
Deduplication depends on retained state. See the [exact Skill receipt and
cancellation rules](host-protocol-spec.md#exact-skill-receipts-and-duplicate-prevention)
before retrying `input.submit`.

### `unknown_outcome`

A few commands have `resend: 'never'`: `host.stop`, `client.exit.request`, `mcp.server.reload`,
`extension.reload` and `provider.reasoning.probe`. Sending one again could stop a replacement Host
or repeat paid work. When such a command loses its link, the call rejects with `unknown_outcome`:
the Host may or may not have done it. Read what happened, for example with `mcp.server.list`, before
you send it again.

A call in flight when you close the client also rejects with `unknown_outcome`. Keep the `requestId`
and look the result up later. For an input, `input.get` with the `requestId` as `inputId` tells you
its state.

### Errors

Every call rejects with `HostProtocolError`. Branch on `kodaxCode`, never on the message. `reason`
is open-ended detail for display and logs. `retryable` says whether trying again can help.

| `kodaxCode` | What to do |
|---|---|
| `invalid_params`, `method_not_found` | Fix the call. |
| `unauthorized`, `forbidden` | The credential or role does not allow it. `reason` says more, such as `locked`. |
| `not_found` | The thing is gone. |
| `conflict` | The state is not what the command needs: a stale `ifRevision`, a busy Session, a different answer under the same `requestId`. Read again. |
| `invalid_state` | The Host cannot do this now, or does not speak this protocol. |
| `resync_required` | A cursor, turn or view position is stale. Read again from the start. |
| `limit_exceeded` | Too large, such as a frame over `maxFrameBytes`. |
| `overloaded`, `unavailable`, `timeout` | Retryable. Wait `retryAfterMs` when present. |
| `cancelled` | You cancelled the call. |
| `unknown_outcome` | See above. |
| `internal` | A Host failure. Show `incidentId`; it names the entry in the Host log. |

To give up on a call, pass `{ signal }` as the third argument. Aborting asks the Host to cancel and
still waits for its answer, because only the Host knows what happened. A call still waiting for a
reconnect rejects with `cancelled` at once.

## Files

### Images and attachments

Images go up in chunks of at most `limits.blobChunkBytes`, so other messages keep flowing. A blob
belongs to one Session.

```ts
import { createHash } from 'node:crypto'; // Node, with the image in a Buffer `bytes`

const chunkBytes = host.handshake.limits.blobChunkBytes ?? 512 * 1024;
const sha256 = createHash('sha256').update(bytes).digest('hex');
let { blobId, received } = await host.call('blob.begin', {
  requestId: createRequestId(), sessionId, mediaType: 'image/png', byteLength: bytes.length, sha256,
});
while (received < bytes.length) {
  const data = bytes.subarray(received, received + chunkBytes).toString('base64');
  ({ received } = await host.call('blob.write', { requestId: createRequestId(), sessionId, blobId, offset: received, data }));
}
const { blob } = await host.call('blob.commit', { requestId: createRequestId(), sessionId, blobId });
await host.call('input.submit', {
  requestId: createRequestId(), sessionId, text: 'What is in this picture?', attachments: [{ blobId: blob.blobId }],
});
```

- `received` is where to write next. For bytes the Host already has, `blob.begin` answers with all
  of them received, so you only commit.
- `blob.commit` checks the bytes against `sha256`. Bytes that do not match end the upload.
- The local owner can attach files on its machine with `localAttachments`.
- A view item's `attachments` give a `blobId`; only the local owner also gets the `path`. `blob.read`
  returns the bytes in base64 chunks; follow `nextCursor` until it is absent. A cursor that fails
  with `resync_required` means the blob changed.

### Read the workspace

A network connection to a Host with a workspace can read it, but not change it. Paths are inside the
workspace, with `/` between names and `.` for the workspace itself.

- `workspace.list` lists a directory, a page at a time.
- `workspace.read` returns a file in base64 chunks with `nextCursor`. A cursor whose file changed
  fails with `resync_required` (`file_changed`).
- `workspace.gitDiff` returns what git sees changed under a directory, as a unified diff;
  `staged: true` compares the index with `HEAD`. A diff over 256 KiB is cut and says `truncated`.

Secrets such as `.env` and `.ssh` are refused with `forbidden` and left out of listings and diffs. A
Host without a workspace, and the local connection, refuse these methods with `forbidden`
(`workspace_not_configured`).

## When WebSockets are blocked

`connectKodaXHost` tries a WebSocket first. If that does not open, it falls back to plain HTTP on
the same port: one server-sent event stream down, POSTs up. Your code does not change. Once HTTP
worked, the same client object tries it first on the next connection, and goes back to WebSocket if
HTTP stops working. Your ingress must not buffer `/v2/events` ([Run a KodaX Host](../deployment/host.md)).

## Leave the Host

`host.close()` closes the client for good; Runs go on. The local owner can call
`client.exit.request` to stop this client's own work on the Host, and with `shutdownHost: true` also
the Host when no other client is connected. The client then closes. `host.stop` fails with
`conflict` while stopping would cut work short; `host.preflight` says what is in the way.

## Moving from the v1 client

The older product client, `ensureKodaXClient` / `connectKodaXClient` returning `KodaXProductClient`,
was removed in `v0.8.0-alpha.1` (FEATURE_314 T15).
[协议 v2：v1 方法对照](../../docs/SDK_MIGRATION.md#协议-v2v1-方法对照未发布) maps each v1 call to its v2 method.

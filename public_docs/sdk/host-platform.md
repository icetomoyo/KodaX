# Run a platform backend on a KodaX Host

This guide is for a platform team whose backend uses a KodaX Host for its users. The
backend connects as the `service` role, or as the owner when it runs on the Host's
machine. It sets limits on Sessions, lends keys and tools, and starts child Agents.
One Host belongs to one person. Your platform decides who that person is and which Host
they get. The Host does not keep tenants apart inside itself.

- Connecting, the core loop and errors: [Build a client](host-client.md).
- Every method with its params and result: [Host protocol reference](host-protocol-reference.md).
- `host.json`, tokens, roles and `userLocks`: [Run a KodaX Host](../deployment/host.md).
- Embedding KodaX in your own process: [In-process](in-process.md).

## Who may call what

The Host sorts its methods into planes, and each role reaches some of them. The data
plane holds Sessions, Runs, history, child Agents and memory. The settings
plane holds the person's configuration, providers, MCP servers and extensions. The
trusted plane holds leases, `session.policy.update`, `session.promote` and the trusted
params below. The local plane manages the Host itself and paths on its machine.

| Role | Connects with | Reaches |
|---|---|---|
| `owner` | The local token file, as `ensureKodaXHostClient` does | data, settings, trusted, local |
| `user` | A JWT whose `sub` is the Host's `server.owner`, or a paired device | data, settings |
| `service` | A JWT whose `sub` is listed in `server.services` | data, trusted |

A `service` may not call `interaction.respond`, because an approval or a question is
addressed to the person. A `user` may not call `agent.registration.*`, because external
Agent registrations stay with the owner.

Only a role that reaches the trusted plane may send these params:

- `policy` on `session.create`.
- `budget`, `prompt` and `leases` on `input.submit`.
- `leases` on `run.startTool`, `run.recover`, `command.execute`, `review.start`,
  `agent.reviewLean`, `actor.spawn`, `actor.followup`, `workflow.start`,
  `session.compact` and `provider.reasoning.probe`.
- `script` on `workflow.start`. A script runs without a sandbox.

Network roles name a project with `project`, a path inside the workspace. `projectRoot`,
`localAttachments` and `mcpServers` on `session.create` are for the owner only.

A method your connection lacks fails with `method_not_found`, the same answer as for a
method the Host lacks. A param your role may not send fails with `forbidden`, reason
`param_not_allowed`. Decide what to do from the handshake's `methods`, not from `role`.

## Set limits with a Session policy

A policy binds every Run of a Session, whoever submits it. Set it on `session.create`:

```ts
const { session } = await host.call('session.create', {
  requestId: createRequestId(),
  project: 'app',
  policy: {
    tools: ['read', 'grep', 'glob', 'lookup_order'],
    budget: { maxIter: 40, maxDurationMs: 10 * 60_000 },
    interactions: 'reject',
  },
});
```

| Field | What it fixes |
|---|---|
| `tools` | The only tools a Run may use, by name. Absent leaves the Host's own limit. |
| `budget` | `maxIter` (most model turns), `maxProviderAttempts` (rev 13, physical requests per logical turn), `maxDurationMs`, `maxTokens` (cumulative Run + child tokens), and `wrapUpOnLastIter`. |
| `allowPrivateNetwork` | Defaults to `true` (keeps localhost/intranet access). Set `false` to block direct private/loopback `web_fetch` targets from hop 0 (monotonic; child Runs and child Actors cannot widen it). |
| `agentProfile` | Who the model is: `id`, `name`, `version`, `surface`, `instructions`. |
| `prompt` | Rules and references every Run starts with. See the next section. |
| `interactions` | `wait` puts questions and approvals to a person. `reject` answers them at once. |
| `leases` | Leases every Run of the Session uses. See [Which key a Run uses](#which-key-a-run-uses). |
| `defaultSkill` | `{ name }`: the Skill each input runs through, with the input as its arguments. |

Limits nest. The Host's `server.tools` holds for every Run. A Session policy narrows it,
and a Run narrows the Session. Where two layers set the same limit, the lower one holds.
Nothing a Session or a Run sends lifts `server.tools`.

A Host of your own (`createKodaXHost`, `spawnKodaXHostClient` or `kodax host serve --stdio`)
does not read `server.tools`. There, the Session policy is the only limit.

**Take KodaX tools away.** `tools` lists the tools that stay, so build it from what the
Session has. Read `tool.list` for a Session whose policy has no `tools`, drop the names
you do not want, and send the rest with `session.policy.update`. Child agents get the
same limit. A name the Host does not know matches nothing and fails nothing, so check
the names against `tool.list`. The model reaches MCP tools through `mcp_search`,
`mcp_describe` and `mcp_call`; keep them to keep MCP.

When your app has its own version of one of these, take KodaX's away:

| Your app has its own | KodaX tools |
|---|---|
| Agents and delegation | `spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `list_agents`, `interrupt_agent`, `agent_output`, `list_dispatchable_agents`, `run_workflow` |
| Scheduled work | `schedule`, `schedules` |
| Messages between Sessions | `list_sessions`, `send_session_message` |
| Memory | `memory` |

Omitting `memory` from the tool policy runs the Session without the Host owner's memory. The
model is not shown the memory index, and nothing after a Run writes to the memory.

- `maxDurationMs` counts from when the Run starts working, time spent waiting for a
  person included. A Run that reaches it ends `interrupted` with the code `time_limit`.
- `maxTokens` (revision 7) caps cumulative `inputTokens + outputTokens` across the Run
  and any child Agents it spawns. Where both Session policy and `input.submit.budget` set
  `maxTokens`, the lower holds. Once reached after a model turn, the Run stops without
  dispatching further tools or turns and ends `interrupted` with the code `token_limit`.
- `wrapUpOnLastIter` (revision 7, default `false`): with `maxIter: N` (`N >= 2`), a Run
  gets up to `N - 1` tool-calling turns plus 1 final synthesis turn. When a Run that
  already executed at least one tool turn reaches its final `maxIter` turn, the Host keeps
  tool schemas intact for prompt-cache reuse while setting `toolChoice: 'none'` and
  prompting the model to write its final synthesis (in both `direct` and `script` modes)
  without exceeding `maxIter`. The Run settles `completed` with `finalText` and
  `code: 'iteration_limit_wrapped_up'` (`limitReached` is omitted). `maxIter: 1` never
  disables Turn 1 tools. Once set to `true` in Session policy, a Run cannot turn it back
  to `false`.
- A Run that used all its turns without wrapping up has `limitReached: true` in its outcome.
- `allowPrivateNetwork` (revision 7, default `true`): built-in `web_fetch` always refuses
  cloud metadata addresses, public-to-private redirects, and credential-bearing URLs
  (`username:password@`, on initial requests and redirects). Leaving `allowPrivateNetwork`
  omitted or `true` preserves default `localhost` and intranet access. Setting it to `false`
  blocks direct loopback, private, link-local and CGNAT targets from hop 0 (including DNS
  resolution) across the Run and its child Actors, while still allowing public hostnames
  reached through a local HTTP proxy (`NODE_USE_ENV_PROXY=1`).
- A Session a service creates without `interactions` is `reject`. One a person creates
  is `wait`.
- `session.policy.get` reads the policy. `session.policy.update` replaces all of it for
  Runs that start later; a Run already working keeps the policy it started with.
- With `defaultSkill`, an input that names another Skill (`/summarize the memo`) runs
  through that one instead. The Skill is looked up when the Run starts, so a queued input
  takes the one its Session has then. When the project has no Skill of that name, the
  input fails with `not_found` and the reason `default_skill_unavailable`. A Session whose
  agent is not built on a Skill leaves the field out.

`agent` on `session.create` names an Agent from `agent.list`. Its instructions and tools
are copied into the policy, where they narrow what `policy` sets, and the Session starts
on that Agent's model. Sending `agent` with `policy.agentProfile` fails with
`invalid_params`. An unknown name fails with `not_found`.

`budget` on `input.submit` narrows one Run further. An input with `budget` or `prompt`
starts a Run of its own. It is not joined with other waiting inputs and cannot `steer`.

## Customize the prompt

`prompt` adds your rules and references to what the model reads. Set it as
`policy.prompt` on the Session, as `prompt` on one input, or both.

```ts
prompt: {
  context: [
    { key: 'house-style', kind: 'rule', text: 'Answer in British English.' },
    { key: 'order-faq', kind: 'reference', text: faqText },
  ],
},
```

- A `rule` is to be followed. A `reference` is material to draw on. A rule carries your
  authority, so put text from your users in a `reference`.
- `key` is lowercase letters, digits, `.`, `_` and `-`, up to 64 characters.
- At most 64 entries. All the text together stays within 32,000 characters.
- The model reads the Session's entries first, then the Run's. A Run entry may not reuse
  a key of the Session.
- A Run's entries hold for that Run. The next Run tells the model they are no longer
  available.
- `kodaxGuidance: 'omit'` leaves out the Host's own working guidance.
- **`prompt.ephemeral`** (per-Run only; `kodax/2` revision 10 for text, revision 12 for
  images): attaches untrusted turn-start snapshots (`{ key, text?, images? }[]`, up to 16
  entries, 16,000 characters, and 8 images uploaded via `blob.begin({ ephemeral: true })`)
  strictly to one `input.submit` Run:
  - Both text-only and image-bearing entries use unified **Run-start projection** onto the
    Run's opening user turn with deterministic structural fencing and a single shared trust
    notice (so snapshots stay chronologically before tool results instead of trailing after
    them; ACP CLI-bridge keeps an `ephemeralSuffix` fallback).
  - Entries are never persisted in canonical history, `history.read`, compaction,
    `session.fork`, or `session.rewind`, are stripped from recovery checkpoints so
    `run.recover` never replays stale snapshots, and are isolated from child Agents and
    Workflows.
  - Forbidden on `SessionPolicy.prompt`: passing `policy.prompt.ephemeral` to
    `session.create` or `session.policy.update` is rejected both in TypeScript and at
    runtime (`invalid_params`).

## Lend credentials

A credential lease lets a Run use your keys instead of the Host's. The Host asks your
connection for a key when a Run needs one, so the key is never saved on the Host.

```ts
await host.call('lease.register', {
  requestId: 'acme-keys', kind: 'credential', providers: ['anthropic'],
});
host.answerLeaseRequests(async (request) => vault.keyFor(request.provider));
```

Then send `leases: { credential: 'acme-keys' }` on `input.submit`, or bind the lease in
the Session policy.

- The lease id is the `requestId` of `lease.register`. Sent again, it answers with the
  same lease. Different content under the same id fails with `conflict`.
- `providers` lists 1 to 64 providers. `expiresAt`, in UTC milliseconds, ends the lease.
  Without it, the lease lasts until `lease.revoke`.
- The request names the `provider`, the `sessionId`, the `target` (a Run, child turn,
  workflow or operation) and the `purpose`. Use them to pick the key and bill the right
  account.
- Return `undefined` when you have no key. The model call then fails. Without a handler,
  every request is refused at once.
- What your handler throws goes to `onError`. The Host is told only a fixed word, so a
  key in an error message never leaves your process.

### Which key a Run uses

1. If the Session's policy binds a credential lease, every Run of the Session uses it.
   So does every child turn a client starts there.
2. Otherwise a Run uses the lease sent with the call that started it.
3. Otherwise it uses the Host's own keys: its environment first, then `provider.key.set`.

In a Session whose policy binds leases, a call that sends its own fails with
`invalid_params`, reason `lease_bound_by_session`.

Binding a lease to a Session ties the Session to your client instance:

- Your connection needs an `instanceSecret`. Without one, the Host refuses with
  `invalid_params`, reason `instance_identity_required`.
- Your instance must hold the lease. Otherwise the Host refuses with `not_found`, reason
  `lease_not_found`.
- While your instance is away, a Run that needs the key is refused at submit with
  `unavailable`, reason `lease_holder_away`.

## Lend tools

A `host_tool` lease lends tools that run in your backend. The model calls them like its
own tools.

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{
    name: 'lookup_order',
    description: 'Finds an order by its id.',
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
    sideEffect: 'none',
  }],
});
host.answerToolCalls(async (call, { signal }) => ({
  content: await orders.describe(call.input.id, { signal }),
}));
```

Then send `leases: { hostTools: 'acme-tools' }` on `input.submit`, or bind the lease in
the Session policy.

- A lease lends 1 to 64 tools. A name starts with a letter and holds letters, digits,
  `_`, `.` and `-`. It must not be the name of a tool the Host has.
- `sideEffect` is `none`, `idempotent` or `non_idempotent`. A `none` tool only reads,
  and the model may call it while it plans. Other tools do not run in plan mode.
- `scriptCallable` (optional boolean, default `true` for lent tools) controls whether a
  `script_exec` cell may invoke the tool. Set `false` for client-UI or stateful tools that
  should only run as direct top-level calls.
- `timeoutMs` (revision 7, optional integer from `1_000` to `3_600_000` ms) overrides the
  Host's default reverse-call timeout (`KODAX_REVERSE_CALL_TIMEOUT_MS`, 60 seconds) for
  that specific tool, so long-running business tools can run beyond 60 s without raising the
  process-wide limit. `timeoutMs` is part of `lease.register` idempotency: reusing a
  `requestId` with a different `timeoutMs` fails with `conflict`.
- **Cancellation (`lease.cancel` and `AbortSignal`, revision 7)**: when the Host stops
  waiting for an in-flight `host_tool` call — because the parent Run stopped (`run_stopped`),
  the call's timeout expired (`timeout`), or the lease was revoked (`lease_revoked`) — the
  Host sends a best-effort one-way notification `lease.cancel { callId, leaseId, reason }`.
  `KodaXHostClient` aborts the `{ signal }` passed as the second argument to
  `answerToolCalls((call, { signal }) => ...)` (and also aborts it if the connection drops
  or the client closes), suppressing any late `lease.complete` once aborted. Existing 1-arg
  handlers (`answerToolCalls((call) => ...)`) keep working unchanged.
- `content` is what the model reads. Describe the shape of the optional
  `structuredContent` in `outputSchema`. Your handler may also return
  `endRun: { reason? }` (to finish the Run cleanly once the tool batch settles, without
  another model call) or `handoff: { reason, instructions?, category?, target? }` (to
  suspend the Run for human takeover).
- The JSON result limit defaults to 1 MiB (`KODAX_HOST_TOOL_MAX_RESULT_BYTES`).
  Uploaded image bytes do not count toward it. The frame limit still applies.
- A call answered with an error reaches the model as a call whose outcome is unknown.
  What your handler throws goes to `onError`. The Host is told only
  `host_tool_unavailable` or `host_tool_failed`.

Nothing is offered unless it is named:

- A Run gets a lease's tools only when its input or its Session names the lease.
- Tool limits go by name and apply to lent tools too. If `server.tools` or
  `policy.tools` is set, add your tool names to it.
- A tool outside a limit is not offered to the model. A `run.startTool` for it fails
  the Run with "Tool is not active".
- In a `reject` Session, a tool call that needs approval is not run. The model is told
  that nobody is there to ask.

An in-process library without an approval callback denies tools that change state.
[In-process](in-process.md) covers it.

### Return images from a lent tool

Use a string for `content` on every revision. When `host.handshake.revision >= 8`, you
can also return 1–32 ordered text and image blocks, including up to 8 images. Each
image must be a PNG, JPEG, WebP or GIF of at most 10 MiB. The optional `mediaType`
must match the upload.

For a renderer, implement `uploadPng` with the [chunked upload](host-client.md#images-and-attachments)
through `blob.commit` and return `blob.blobId`. Use the call's Session and pass
`{ signal }` as the third argument to each `host.call` so cancellation can stop the upload.

```ts
host.answerToolCalls(async (call, { signal }) => {
  const { text, png, width, height } = await renderer.preview(call.input, { signal });
  const structuredContent = { width, height };
  if (host.handshake.revision < 8) return { content: text, structuredContent };
  const blobId = await uploadPng(call.sessionId, png, signal);
  return {
    content: [
      { type: 'text', text },
      { type: 'image', blobId, retention: { slot: 'viewport', keepLatest: 2, evictAt: 2 } },
    ],
    structuredContent,
  };
});
```

On the wire, send this result in `lease.complete` with the original `callId`.
Only committed upload IDs (`b_…`) from this Session work. Local paths, inline bytes
and view attachment IDs (`a_…`) are invalid. Keep reading notifications and processing
replies while `run.wait` is pending. Stop uploading on a matching `lease.cancel`.

The Host stores admitted images in Session `.media` even without `retention`.
A corrupt image becomes an unavailable notice. Other blocks and `structuredContent`
remain available to Script. Read a view attachment with `blob.read` using its own ID.

With `retention`, the Host folds older images in the same `slot` into text when
their count exceeds `evictAt` (1–128), keeping `keepLatest` (1–64) images. The
default threshold is `max(2 * keepLatest, keepLatest + 2)`. Set it equal to
`keepLatest` for a strict window as above. Smaller thresholds are invalid.
Use nonblank names of up to 128 characters for `slot` and the optional `label`.
Folding changes the model request only. The model can reopen a frame with
`visual_inspect` using the folded marker's `observationId`.

### Tell the Auto reviewer what a call acts on

In Auto mode a reviewer model decides whether a tool call may run. A tool that changes
state goes to that reviewer. The reviewer sees the tool name and its input. An input such
as `{ jobId: 'j-81' }` does not say whether the job deploys to staging or to production.

Set `reviewFacts: true` on such a tool and answer review requests:

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{ name: 'deploy', description: 'Runs a deploy job.', sideEffect: 'non_idempotent',
    inputSchema: { type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId'] },
    reviewFacts: true }],
});
host.answerToolReviews(async (request) => {
  const job = await jobs.get(String(request.input.jobId));
  return job ? `job ${job.id} deploys to ${job.environment} / ${job.service}` : undefined;
});
```

- The Host asks only before the reviewer judges a call. It asks for tools that set
  `reviewFacts`.
- Return one or two plain sentences about the real target, at most 1024 characters.
  Longer text is cut. Return `undefined` when you have nothing to add.
- The reviewer reads your text together with the input. Your text adds facts and does
  not replace the input.
- The Host waits at most 3 seconds. If you are away, the time runs out, or your handler
  throws, the review goes ahead without your text, exactly as it would without
  `reviewFacts`.
- Quote text from the environment, such as a button label, only as data. The reviewer
  reads your text as data, not as instructions, so a label that argues for allow does
  not steer it.
- The reviewer's bundled policy asks only for credential access, changes to KodaX
  permission settings and system disruption. To have a business risk asked about,
  such as a production deploy, state it in the user policy (`autoReview.policy`) or
  in an administrator policy. Your text lets that rule reach a call whose input is
  only an id.
- A tool whose `sideEffect` is `idempotent` or `non_idempotent` is reviewed as a
  change outside the session.

### Defer infrequent lent tools and correlate calls

When your backend lends many business tools, set `deferLoading: true` on the infrequent
ones so their schemas do not ride every turn:

```ts
await host.call('lease.register', {
  requestId: 'acme-tools', kind: 'host_tool',
  tools: [{
    name: 'export_audit_csv',
    description: 'Exports an audit log to CSV. Accepts date range and column filters.',
    inputSchema: { type: 'object', properties: { from: { type: 'string' }, to: { type: 'string' } }, required: ['from', 'to'] },
    sideEffect: 'none',
    deferLoading: true,
  }],
});
host.answerToolCalls(async (call) => {
  // Correlate execution with tool:before / tool:after and permission.toolCallId
  audit.linkExecution(call.toolCallId, call.callId);
  return { content: await audits.exportCsv(call.input) };
});
```

- **Use `deferLoading: true` only for infrequent lent tools.** Frequent tools pay an extra
  `tool_search` turn if deferred.
- From Turn 1, a deferred lent tool is omitted from `tools[]`, and a one-line summary
  (the first sentence of `description`, up to 160 characters; no `shortHint` field) is
  listed in `tool_search`'s description. The model fetches the full schema with
  `tool_search("select:NAME")` and invokes it via `tool_call` (or direct name call), while
  `tools[]` stays byte-identical for prompt-cache stability.
- Without built-in `tool_search` and `tool_call` in the turn, `deferLoading` falls back to
  resident exposure. Deferred lent tools are excluded from Script cell leaves.
- `tool:before`, `tool:after`, approvals, Auto review, `endRun` and `handoff` all operate
  on the original tool name and input.
- Lent tools are discovered through `tool_search`. The Host does not inject a Host tool
  directory section into the Run context, and lent-only Runs without real MCP servers no
  longer expose `mcp_search`, `mcp_describe` or `mcp_call`.
- **`lease.request` (`kind: 'host_tool'`) optional `toolCallId`**: carries the same opaque
  call identifier seen in `tool:before`, `tool:after` and `permission.toolCallId`
  (bridged calls through `tool_call` read `<outerId>:<toolName>`). Compare it for equality
  only and do not parse it. `callId` remains the key for `lease.complete`. `toolCallId`
  may be absent when no model call id exists (for example, an internal call), and it is
  not added to `host_tool_review` or `lease.call.get`.

## Keep leases across reconnects

A lease belongs to your client instance, not to one connection.

- Connect again with the same `instanceId` and `instanceSecret` and you keep your
  leases. Without `instanceSecret`, leases end with each connection.
- The SDK does not resume leases for you. After a reconnect, call `lease.resume` with
  the `kind` and `leaseId`. A tool lease then gets the calls that waited while you were
  away.
- After a Host restart, `lease.resume` fails with `not_found`. Register again under the
  same `requestId`.
- Each key request and tool call waits at most 60 seconds by default, time you are away
  included. The Host's `KODAX_REVERSE_CALL_TIMEOUT_MS` changes that default, and a `host_tool`
  may set its own per-tool `timeoutMs` (`1_000`–`3_600_000` ms). A key request also ends at
  the lease's `expiresAt`.
- When a Host is replaced while a Run is part-way, the SDK continues the Run on the new
  Host. Pass `recoveryLeases: async (runId) => ({ credential: 'acme-keys' })` to
  `connectKodaXHost` so the continued Run gets your leases.

`lease.call.get` tells you what became of a tool call, by its `callId`. The Host keeps
the latest 1000 calls:

| State | Meaning |
|---|---|
| `waiting` | Not sent yet, because your client was away |
| `sent` | Sent and not answered yet |
| `completed` | Answered with a result |
| `unknown` | Sent, then the link was lost, the time ran out, or you answered with an error |
| `not_sent` | The time ran out before it was sent |

A call is never sent twice. Make a `non_idempotent` tool safe to retry by keeping its
`callId` in your own store.

## Start child Agents

A child Agent works on its own objective inside a Session. Your backend starts it as
the Session's main Agent would.

```ts
const { actorPath, turnId } = await host.call('actor.spawn', {
  requestId: createRequestId(), sessionId: session.id,
  taskName: 'audit', objective: 'Check the order totals in data/.',
  forkTurns: 'none',
  capabilities: { filesystem: 'read', network: false, canAskUser: false },
});
```

- `taskName` gives the path `/root/<taskName>`. A name in use fails with `conflict`.
- `forkTurns` controls how many of the child actor's own prior turns are replayed on
  follow-up turns: `all` (the default), `none`, or a positive turn count. The initial
  spawn always starts clean from `objective`.
- `capabilities` narrows what the child may do: `tools`, `filesystem` (`none`, `read`
  or `write`), `network`, `providers` and `canAskUser`.
  - `filesystem: 'none'` excludes local filesystem read/write tools and shell tools
    (`bash`, `run_skill_script`), while keeping non-filesystem tools (such as `web_fetch`
    when `network: true` or lent `host_tool`s).
  - `filesystem: 'read'` (also used by `spawn_agent({ read_only: true })`) excludes
    built-in file writers (`write`, `edit`, `multi_edit`, `insert_after_anchor`, `undo`)
    while keeping read and verification tools (including `bash` when permitted by the
    Session's tool ceiling and permission mode).
  - `filesystem: 'write'` permits file edits within the parent permission ceiling.
- When a `full-access` Session requires strict zero-shell isolation for child Agents, use
  one of three deterministic controls:
  1. **Session-wide**: omit `bash` from `SessionPolicy.tools` so neither the root nor any
     child can see or call `bash`.
  2. **Per-child allowlist**: pass `capabilities: { filesystem: 'read', tools: ['read', 'glob', 'grep'] }`
     (or any explicit tool list without `bash`) to `actor.spawn`, while keeping `bash` on
     the root Run.
  3. **Per-actor extension hook**: inspect `ctx.actorPath` in a `tool:before` hook and
     return a refusal string when `ctx.actorPath !== undefined && ctx.name === 'bash'`
     (root Runs omit `actorPath`, so root `bash` calls continue unaffected).
- A child turn runs within its Session's tools, time limit and leases, and within the
  Host's tools.
- `actor.followup` gives a child a new objective. An idle child starts a turn
  (`started_turn`). A busy child takes it into its current turn (`current_turn`).
  `ifRevision` is the actor `revision` the child must still have.
- `leases` on both methods follow [Which key a Run uses](#which-key-a-run-uses). A lent
  key is for a new turn only. Sent for a turn in progress, it fails with
  `invalid_params`.
- A turn that stopped at its limit has `terminationReason: 'iteration_limit'`.

## Approvals and questions

A Run can stop to ask for approval or for an answer. The Session's `interactions`
decides what happens:

- `reject`: nobody is asked. The model is told so, and a tool call that needs approval
  is not run.
- `wait`: every client attached to the Session sees the request. An approval waits 30
  minutes by default (see [Run a KodaX Host](../deployment/host.md)); a question waits
  until someone answers it.

A `service` connection cannot answer, because the request is addressed to the person.
To answer on a person's behalf, show the request in their own client, which connects as
`user` and calls `interaction.respond`. A client on the Host's machine is the owner and
may answer too. [Build a client](host-client.md) shows the call.

A permission request carries `toolName`, `reason`, `risk`, `inputPreview` and, for a
file change, `diff` with `path`, `added`, `removed` and `unified` hunks. `path` is
absent when the file is outside the workspace. Only the owner also gets `hostPath`.

Grants made by `allow_session` and `allow_always` answers are listed by
`permission.grant.list` and taken back with `permission.grant.revoke`; a `service` may
call both. The Host's security log records each decision as `permission_decided`.

## Memory

Memory holds the notes the agent keeps about the person and a project. It is on the
data plane, so every role may use it.

- Memory methods are `memory.list`, `get`, `create`, `update`, `approve` and `forget`.
  `scope` is `user`, which follows the person into every project, or `project`, named
  by `project`.
- A note the agent inferred is a `candidate`. Only `active` notes are read into a Run.
  `memory.approve` makes a note active. Forgetting a candidate rejects it, and
  forgetting a note that is gone succeeds.
- A note that looks like a key or token fails with `invalid_params`, reason
  `secret_in_note`.

```ts
const { note } = await host.call('memory.get', { scope: 'user', id: 'style' });
await host.call('memory.update', {
  requestId: createRequestId(), scope: 'user', id: 'style',
  ifRevision: note.revision, body: 'Prefers short answers.',
});
```

`ifRevision` applies a change only to the version you read: the note's `revision`, a
string. A note that changed meanwhile fails with `conflict`, reason `revision_mismatch`.
Read it again, then decide.

## Settings, MCP and extensions

The settings plane is for the person, so a `service` does not reach it. A backend sets
what it needs on each Session instead: the policy, and `session.settings.update` for
the model, effort, permission mode and `maxIter`.

A `user` connection may change the person's settings: `config.*`, custom providers, MCP
servers and extension reloads. `config.update` and `session.settings.update` take
`ifRevision` and fail with `conflict` when the settings changed since you read them.

`userLocks` in `host.json` takes items away from `user` connections. The locks are
`providers`, `mcp`, `extensions`, `permissions` and `fullAccess`;
[Run a KodaX Host](../deployment/host.md#the-persons-settings) says what each fixes.

- `mcpStdio` applies by itself when `server.tools` leaves out `bash`. A stdio server is
  then refused with reason `tool_ceiling`.
- A locked call fails with `forbidden`, reason `locked`. The handshake's `locks` lists
  what holds. Locks apply to `user` only, so the owner and services get empty `locks`.
- What a `user` never gets, whatever the locks, is listed in the same section.

## A2A

KodaX speaks [A2A](https://a2a-protocol.org) both ways, set up with the `kodax a2a`
commands.

**Calling other agents.** `kodax a2a add <name> <cardUrl>` adds a remote agent. The
Host registers it as the Agent `external:<name>`.

- `--credential-env <NAME>` sends a bearer token from that environment variable. The
  `--oauth-*` flags set up OAuth2 client credentials instead.
- `--effect none|read|write|unknown` declares what the agent may change.

**Publishing an agent.** `kodax a2a expose [agent]` publishes the default Agent, or a
Markdown Agent from `~/.kodax/agents`. `--auth` chooses how callers prove who they are:

| `--auth` | Callers send |
|---|---|
| `bearer-env` (default) | The token in `--token-env` (default `KODAX_A2A_TOKEN`). They act as `--principal`. |
| `oauth2-jwt` | An access token from `--oauth-issuer`, checked against `--oauth-audience` and `--oauth-jwks-url`. `--required-scope` adds scopes. |
| `host` | The same JWTs as v2 clients, at `/a2a` on the Host's port. See [Run a KodaX Host](../deployment/host.md#serve-a2a-on-the-same-port). |

- A missing or invalid token gets `401`. With `oauth2-jwt`, a valid token without a
  required scope gets `403` with `insufficient_scope`.
- `--workspace-mode managed|fixed`, `--workspace-root` and
  `--workspace-access none|read|write` set where the agent works.
- `kodax a2a serve` runs the Host in the foreground and serves A2A on a loopback port,
  `127.0.0.1:8765` by default.
- Serving never decides whether the Host starts (ADR-093). Startup waits at most 3 seconds for
  it. A failure (a busy port, a task store in use, an unreadable `tasks.json`, a broken Agent
  binding) becomes the `a2a` integration diagnostic with `code: 'activation-failed'`, the cause and
  the fix, in `host.get`'s `integrations`. Serving retries after 30 s, 60 s and 120 s, then every 5
  minutes, and at once when `a2a.json` changes. Show the diagnostic; the Host is usable.
- In code, `@kodax-ai/kodax/a2a` has `discoverA2ARegistration`, `createKodaXA2AServer`
  and `safeA2AFetch`, among others.

## ACP

`kodax acp serve` speaks the Agent Client Protocol on stdio, for editors. It runs on the
shared Host of this machine. `kodax acp serve --help` lists its options;
`--permission-mode` defaults to `accept-edits`. `KODAX_ACP_LOG` sets its stderr log level:
`off`, `error`, `info` (the default) or `debug`.

Keep the `sessionId` from `session/new`. The first input makes the draft durable in the Host. After reconnecting, use `session/load` to receive messages and tool calls in chronological order, or `session/resume` to continue immediately. An unused draft expires on Host restart. Create a new session if the Host returns `-32002`. Use `session/list` with an absolute `cwd` to filter sessions and its returned cursor to fetch the next page. Supply the full `mcpServers` list on load. On resume, omit it to preserve the session’s servers or pass `[]` to clear them. Stdio, HTTP and SSE are supported.

The `cwd` filter matches the session’s execution directory, including SDK overrides. Keep following `nextCursor` even when a filtered page is empty. If a saved tool output file has expired, replay shows its retained preview with a truncation marker and continues.

Read `mode`, `model` and `thought_level` from `configOptions`. A session keeps the defaults captured when it was created. Opening a session clears explicit effort choices the model no longer supports. After selecting a `provider/model` with `session/set_config_option`, refresh the effort selector from the response. ACP checks normal and plan mode separately and clears only incompatible efforts. A login or credential failure returns `-32000`, invalid parameters return `-32602`, and 403, 429 and server errors return `-32603`. Display the diagnostic from `error.data.details`.

Use `--append-system-prompt-file <path>` to read UTF-8 instructions at startup and apply them when creating or reopening a session. These requests also accept `{"kodax":{"systemPrompt":{"append":"Use the project glossary."}}}` in `_meta`. On reopen, omitting the value preserves the session instructions and an empty string clears them. All prompt context text shares a limit of 32,000 UTF-16 code units. Repeat `--skill-dir <absolute-directory>` to discover skills for the session. Existing write permissions still apply.

The command menu lists invocable skills as `/skill:<name>`. Send `/compact [instructions]` to get the native compaction result. Image prompts take up to 32 base64-encoded JPEG, PNG, GIF or WebP blocks with the matching MIME type. Text is optional.

## External Agents

On a Host, external Agents come from A2A configuration. The owner manages their
registrations with `agent.registration.*`. A Host without external Agents answers those
methods with `method_not_found`.

Any role that may start child Agents may start one on an external Agent. List them for a
Session first:

```ts
const { items } = await host.call('actor.agents', { sessionId: session.id });
const partner = items.find(agent => agent.id === 'partner');
```

- Each Agent comes with its `protocol`, its `configurationRevision`, what a child it runs
  can be asked to do (`control`), and what a task may change (`effects`).
- `dispatch.status` is `dispatchable` or `degraded` when the Agent takes work now, and
  `busy` when it is at its limit of tasks and takes work once one ends. Otherwise it is
  `unavailable`. `dispatch.reasons` says why, for display.
- An Agent with `effects.remote` of `write` or `unknown` takes only work sent with
  `readOnly: false`. Pass the same `readOnly` to `actor.agents` to see that.

```ts
const { actorPath, turnId } = await host.call('actor.spawn', {
  requestId: createRequestId(), sessionId: session.id,
  taskName: 'partner-review', objective: 'Review the order totals.',
  agent: { id: partner.id, ifRevision: partner.configurationRevision },
});
```

- The Agent takes the objective alone and runs on its own credentials. `forkTurns`,
  `capabilities` and `leases` sent with `agent` fail with `invalid_params`.
- The Host checks the Agent before the child starts. An unknown id fails with
  `not_found`. A changed `configurationRevision` fails with `conflict`. A busy Agent
  fails with `unavailable`, so send it again later. An Agent that cannot take work
  otherwise fails with `invalid_state`, or `unavailable` with `retryAfterMs`.
- Read, follow up, message and interrupt the child with the other `actor.*` methods.
  The owner reads which Agent ran a turn in its `metadata` (`agentId`, `readOnly`,
  `protocol`, `expectedConfigurationRevision`) and its artifacts in `artifactDetails`.

To run an executor plane of your own, use `createAgentExecutorPlane` from
`@kodax-ai/kodax/agent` in your process.

## A trusted Main on the same machine

An app next to the Host, such as a desktop shell, connects with `ensureKodaXHostClient`.
It is the `owner` and reaches every plane. It sets the same `policy`, `prompt`, `budget`
and `leases` as a service, and it can answer approvals.

The older product client, `ensureKodaXClient` / `connectKodaXClient`, took an
`authorizeExecution` option, often built with the `createExecutionProfile` helper, to
authorize each Run in the Main process. That client was removed in `v0.8.0-alpha.1`. Move that logic to a Session `policy` and to
leases; see [Moving from the v1 client](host-client.md#moving-from-the-v1-client).

# KodaX Host protocol v2: method reference

<!-- Generated from packages/host/src/host-protocol/. Do not edit by hand: run
     node node_modules/vitest/vitest.mjs run packages/host/src/host-protocol/reference-doc.test.ts -u -->

Every method a v2 client may send to a Host, generated from the method table
the Host checks requests against. How to connect and call them is in
[Build a client of a Host](host-client.md); a platform backend is in
[Run a platform on a Host](host-platform.md).

- **Kind**: a *query* reads and is safe to repeat. A *command* changes state
  and uses `requestId` to identify retries while the Host retains the record.
  A *subscription* starts or ends a stream of patches.
  A *notification* gets no answer. The *handshake* opens the connection.
- **Resend**: what the SDK does with a command the link lost on the way.
  *auto*: sent again under the same `requestId`. *never*: the call fails with
  `unknown_outcome`, and the caller reads what happened.
- **Who**: the roles that may call the method. `initialize` returns the exact
  list for a connection in `methods`; a Host operator can lock settings
  further (`locks`).
- Params are strict: a field not listed is an error. Every params and result
  object may also carry `_meta`. Fields deeper than two levels show as
  `object`; the TypeScript types exported from `@kodax-ai/kodax/client` have them.

## The stdio binding

Both commands provide one owner connection per child. Send UTF-8 JSON-RPC
2.0, one frame per line ending in `\n`. Read frames from stdout and drain
stderr separately. Send `initialize` with `protocol: "kodax/2"` and omit
`auth`. Wait for success before making calls. A malformed message gets a
failure with `id: null` and the connection continues. A line over 8 MiB
gets `limit_exceeded` with `reason: invalid_frame` and ends the link.
There are no stdio close codes. EOF on stdout means the connection ended.

**Shared Host.** `kodax host connect --stdio` finds or starts the local Host
and handles IPC authentication. Supplying `auth` returns `unauthorized`
with `reason: unsupported_auth_scheme` and closes the bridge.

- Give each concurrent window a separate `(instanceId, instanceSecret)`
  pair. Reusing a live pair replaces the earlier connection (`4409 replaced`).
- Closing stdin disconnects only this client. The bridge exits 0 on EOF,
  handled SIGINT/SIGTERM or a clean Host disconnect, 1 on startup failure,
  a broken link or an oversized frame, and 2 on CLI usage errors. If it
  received `initialize` before startup failed, its reply carries
  `error.data.kodaxCode`, `reason` and `retryable` when available.
- The bridge forwards `host.draining`. It never reconnects or replays
  calls after a lost session. See [recovery and launch options](host-client.md#shared-host-over-stdio).
- On Windows launch the executable directly, avoiding `cmd.exe /C kodax.cmd`.
  Leave the bridge outside a Job Object or enable
  `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK` so closing a kill-on-close Job
  cannot terminate a shared Host the bridge started.

**Private Host.** `kodax host serve --stdio --home <dir>` holds
`<dir>/.kodax` exclusively. Other launchers on that root fail with
`home_private`. Ending stdin asks this Host to stop its Runs within a
bounded time and exit. It opens no endpoint or network listener, writes
no token and serves no A2A. It refuses `--orphan-exit-ms` and
`--sessions-dir`. Node clients can use `spawnKodaXHostClient`.

## Contents

- **connection**: [`initialize`](#initialize), [`ping`](#ping)
- **auth**: [`auth.renew`](#authrenew)
- **request**: [`request.cancel`](#requestcancel)
- **provider**: [`provider.list`](#providerlist), [`provider.reasoning.efforts`](#providerreasoningefforts), [`provider.custom.list`](#providercustomlist), [`provider.custom.upsert`](#providercustomupsert), [`provider.custom.remove`](#providercustomremove), [`provider.reasoning.probe`](#providerreasoningprobe), [`provider.verify`](#providerverify), [`provider.key.get`](#providerkeyget), [`provider.key.set`](#providerkeyset), [`provider.key.remove`](#providerkeyremove), [`provider.reasoning.forget`](#providerreasoningforget)
- **command**: [`command.list`](#commandlist), [`command.readPrompt`](#commandreadprompt), [`command.execute`](#commandexecute)
- **skill**: [`skill.list`](#skilllist), [`skill.get`](#skillget), [`skill.resolve`](#skillresolve)
- **tool**: [`tool.list`](#toollist)
- **agent**: [`agent.list`](#agentlist), [`agent.reviewLean`](#agentreviewlean), [`agent.registration.list`](#agentregistrationlist), [`agent.registration.upsert`](#agentregistrationupsert), [`agent.registration.setEnabled`](#agentregistrationsetenabled), [`agent.registration.remove`](#agentregistrationremove)
- **session**: [`session.list`](#sessionlist), [`session.get`](#sessionget), [`session.mcpServers.update`](#sessionmcpserversupdate), [`session.create`](#sessioncreate), [`session.policy.get`](#sessionpolicyget), [`session.policy.update`](#sessionpolicyupdate), [`session.archive`](#sessionarchive), [`session.unarchive`](#sessionunarchive), [`session.rename`](#sessionrename), [`session.delete`](#sessiondelete), [`session.promote`](#sessionpromote), [`session.promotion.get`](#sessionpromotionget), [`session.compact`](#sessioncompact), [`session.lineage.get`](#sessionlineageget), [`session.lineage.label`](#sessionlineagelabel), [`session.branch.select`](#sessionbranchselect), [`session.notice.append`](#sessionnoticeappend), [`session.goal.get`](#sessiongoalget), [`session.goal.create`](#sessiongoalcreate), [`session.goal.update`](#sessiongoalupdate), [`session.goal.pause`](#sessiongoalpause), [`session.goal.resume`](#sessiongoalresume), [`session.goal.clear`](#sessiongoalclear), [`session.goal.charge`](#sessiongoalcharge), [`session.fork`](#sessionfork), [`session.recover`](#sessionrecover), [`session.rewind`](#sessionrewind), [`session.side.open`](#sessionsideopen), [`session.settings.get`](#sessionsettingsget), [`session.settings.update`](#sessionsettingsupdate), [`session.cancel`](#sessioncancel), [`session.background.stop`](#sessionbackgroundstop), [`session.diagnostics`](#sessiondiagnostics)
- **view**: [`view.subscribe`](#viewsubscribe), [`view.unsubscribe`](#viewunsubscribe)
- **item**: [`item.read`](#itemread)
- **history**: [`history.read`](#historyread), [`history.search`](#historysearch), [`history.resolveTurn`](#historyresolveturn)
- **input**: [`input.submit`](#inputsubmit), [`input.get`](#inputget), [`input.withdraw`](#inputwithdraw)
- **run**: [`run.get`](#runget), [`run.list`](#runlist), [`run.wait`](#runwait), [`run.stop`](#runstop), [`run.pause`](#runpause), [`run.resume`](#runresume), [`run.startTool`](#runstarttool), [`run.recover`](#runrecover)
- **review**: [`review.start`](#reviewstart)
- **schedule**: [`schedule.create`](#schedulecreate), [`schedule.list`](#schedulelist), [`schedule.delete`](#scheduledelete)
- **blob**: [`blob.begin`](#blobbegin), [`blob.write`](#blobwrite), [`blob.commit`](#blobcommit), [`blob.read`](#blobread)
- **interaction**: [`interaction.list`](#interactionlist), [`interaction.respond`](#interactionrespond)
- **permission**: [`permission.grant.list`](#permissiongrantlist), [`permission.grant.revoke`](#permissiongrantrevoke)
- **stats**: [`stats.get`](#statsget), [`stats.requests`](#statsrequests), [`stats.tools`](#statstools)
- **actor**: [`actor.agents`](#actoragents), [`actor.tree`](#actortree), [`actor.get`](#actorget), [`actor.output`](#actoroutput), [`actor.wait`](#actorwait), [`actor.spawn`](#actorspawn), [`actor.followup`](#actorfollowup), [`actor.send`](#actorsend), [`actor.interrupt`](#actorinterrupt)
- **workflow**: [`workflow.list`](#workflowlist), [`workflow.get`](#workflowget), [`workflow.start`](#workflowstart), [`workflow.pause`](#workflowpause), [`workflow.resume`](#workflowresume), [`workflow.stop`](#workflowstop)
- **workspace**: [`workspace.list`](#workspacelist), [`workspace.read`](#workspaceread), [`workspace.gitDiff`](#workspacegitdiff)
- **host**: [`host.get`](#hostget), [`host.preflight`](#hostpreflight), [`host.stop`](#hoststop), [`host.logs`](#hostlogs)
- **client**: [`client.exit.request`](#clientexitrequest), [`client.exit.get`](#clientexitget), [`client.exit.list`](#clientexitlist)
- **repo**: [`repo.intelligence.inspect`](#repointelligenceinspect), [`repo.intelligence.prewarm`](#repointelligenceprewarm)
- **device**: [`device.pair`](#devicepair), [`device.list`](#devicelist), [`device.revoke`](#devicerevoke)
- **config**: [`config.get`](#configget), [`config.update`](#configupdate), [`config.reload`](#configreload)
- **mcp**: [`mcp.server.list`](#mcpserverlist), [`mcp.server.get`](#mcpserverget), [`mcp.server.validate`](#mcpservervalidate), [`mcp.server.upsert`](#mcpserverupsert), [`mcp.server.remove`](#mcpserverremove), [`mcp.server.reload`](#mcpserverreload), [`mcp.tool.list`](#mcptoollist), [`mcp.tool.refresh`](#mcptoolrefresh)
- **extension**: [`extension.list`](#extensionlist), [`extension.reload`](#extensionreload)
- **memory**: [`memory.list`](#memorylist), [`memory.get`](#memoryget), [`memory.create`](#memorycreate), [`memory.update`](#memoryupdate), [`memory.approve`](#memoryapprove), [`memory.forget`](#memoryforget)
- **lease**: [`lease.register`](#leaseregister), [`lease.resume`](#leaseresume), [`lease.revoke`](#leaserevoke), [`lease.complete`](#leasecomplete), [`lease.call.get`](#leasecallget)

## connection

### `initialize`

Opens the connection: the protocol revision, who the client is and how it proves it. The answer lists what this connection may call.

Kind: handshake · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `protocol` | "kodax/2" | yes |  |
| `revision` | integer | yes | The newest revision the client speaks. The connection uses the lower of the two sides'. |
| `client` | object | yes |  |
| `client.name` | string | yes |  |
| `client.version` | string | yes |  |
| `client.instanceId` | string | yes | Stable for one installed client, so its requests and leases survive a reconnect. |
| `client.instanceSecret` | string | no | Proves a reconnecting client is the same instance. Without it the id alone identifies the client, and its leases end with each connection. |
| `auth` | object | no | Absent when the transport already proved who the client is, as a paired browser's cookie does. |
| `auth.scheme` | "ipc" or "jwt" | yes |  |
| `auth.token` | string | yes |  |
| `purpose` | "probe" or "startup" | no | `probe`: the connection only checks whether the Host is up (`ping`, `host.get`, `host.preflight`). It does not count as a connected client, so polling it never keeps an idle Host running. `startup` (revision 2): the launcher that started the Host checks that it is ready. It may call what a probe may, and counts as a connected client, so the new Host does not exit before the launcher's own client connects. |
| `lifecycle` | "persistent" | no | `persistent` (revision 2): keep the Host running after its last client leaves, until `host.stop`. Only an owner connection without a `purpose` may ask. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `protocol` | "kodax/2" | yes |  |
| `revision` | integer | yes |  |
| `role` | "owner" or "user" or "service" | yes | For display and diagnosis. Clients decide what to offer from `methods` and `locks`. |
| `subject` | string | yes |  |
| `host` | object | yes | `profile` and `build` mean what they mean in `host.get`, so a launcher learns which Host answered without asking for its status. Absent from a Host from before them. |
| `host.id` | string | yes |  |
| `host.version` | string | yes |  |
| `host.profile` | string | no |  |
| `host.build` | object | no |  |
| `methods` | string[] | yes | Every method this connection may call. |
| `features` | string[] | yes |  |
| `locks` | string[] | yes | Settings the Host operator fixed for this connection. |
| `expiresAt` | integer | no | When the credential ends, in UTC milliseconds. Absent when it does not expire. |
| `lifecycle` | "persistent" or "interactive" | no | Revision 2. `persistent`: the Host runs until it is stopped. `interactive`: it exits once its clients have gone and its work is idle. Absent when no launcher manages the Host. |
| `retention` | "explicit" or "service" | no | Revision 2. Why a Host that would exit with its clients keeps running: a client asked (`explicit`) or the Host serves others, such as A2A (`service`). Absent otherwise. |
| `limits` | object | yes |  |
| `limits.maxFrameBytes` | integer | yes |  |
| `limits.idleTimeoutMs` | integer | no | The Host hangs up when it hears nothing from the client for this long, so the client pings more often. The client may treat the same silence from the Host as a lost connection. Absent on a local connection. |
| `limits.blobChunkBytes` | integer | no | The most bytes one `blob.write` carries and one `blob.read` returns. |
| `limits.maxBlobBytes` | integer | no | The most bytes one blob may hold. |
| `limits.blobQuotaBytes` | integer | no | The most bytes all the blobs on the Host may hold together. An upload that would pass it is refused. |

### `ping`

Answers at once, so a client can tell the link is alive.

Kind: query · Who: owner, user, service

No params.

Empty result.

## auth

### `auth.renew`

A new token for the same subject and role, sent before `expiresAt`. Any other subject or role ends the connection.

Kind: handshake · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `token` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `expiresAt` | integer | no |  |

## request

### `request.cancel`

Gives up a request this client sent that is still running, by its `id`. The request fails with `cancelled`.

Kind: notification · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `id` | string or integer | yes |  |

## provider

### `provider.list`

The providers the Host knows, with their models and whether the Host can call them.

Kind: query · Who: owner, user, service

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].model` | string | yes |  |
| `items[].models` | string[] | yes |  |
| `items[].configured` | boolean | yes |  |
| `items[].source` | string | yes |  |
| `items[].protocol` | string | no |  |
| `items[].reasoningCapability` | string | yes |  |
| `items[].capabilityProfile` | object | yes |  |
| `nextCursor` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `provider.reasoning.efforts`

The efforts a Session on this model can be set to. A provider the Host does not know gets the efforts every model takes.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `provider` | string | yes |  |
| `model` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | string[] | yes |  |
| `nextCursor` | string | no |  |

### `provider.custom.list`

The custom providers saved in the Host's configuration.

Kind: query · Who: owner, user

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `nextCursor` | string | no |  |

### `provider.custom.upsert`

Adds a provider, or replaces the one of the same `name`. Fails with `invalid_params` when the Host cannot use it.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | object | yes | Every field, with examples, is in `public_docs/configuration/custom-providers.md`. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `provider` | object | yes |  |

### `provider.custom.remove`

Answers the same whether or not the provider was there, so it is safe to send again.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `name` | string | yes |  |

Empty result.

### `provider.reasoning.probe`

Asks the provider which of `efforts` a model accepts, by sending one small request for each, and remembers the answers for the model picker. Costs a request per effort.

Kind: command · Resend: never · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | string | yes |  |
| `model` | string | no |  |
| `efforts` | string[] | yes |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls get their provider keys from this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].effort` | string | yes |  |
| `items[].status` | string | yes |  |
| `items[].error` | string | no |  |
| `nextCursor` | string | no |  |

### `provider.verify`

Checks connectivity and credentials for a registered provider or an unsaved custom provider `draft`, without writing to disk or modifying the global provider registry. Sends one minimal probe request to the upstream.

Kind: command · Resend: never · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | string | no |  |
| `draft` | object | no |  |
| `model` | string | no |  |
| `apiKey` | string | no | One-shot API key used only for this verification request; never saved. |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls get their provider keys from this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `ok` | boolean | yes |  |
| `latencyMs` | integer | no |  |
| `error` | object | no |  |
| `error.code` | string | yes |  |
| `error.message` | string | yes |  |
| `error.httpStatus` | integer | no |  |

### `provider.key.get`

Whether the Host keeps a key for a provider, and where it takes the key from.

Kind: query · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `provider` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `provider` | string | yes |  |
| `apiKeyEnv` | string | yes | The environment variable that supplies the key instead, when it is set where the Host runs. |
| `stored` | boolean | yes | Whether a key is saved on the Host for the provider's current connection. |
| `source` | string | yes | Where the Host takes the key from now: `environment` (used first), `file`, `cloud`, `oauth`, `external` or `missing`. |
| `revision` | string | yes | Opaque. Send it as `ifRevision` to change the key only while nobody else has. |

### `provider.key.set`

Saves a key for the provider on the Host, bound to the provider's current connection. The Host uses it when its environment holds no key. Fails with `conflict` when `ifRevision` is out of date, unless the same key is saved already; with `not_found` for a provider the Host does not know; and with `invalid_params` for one that signs in another way.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | string | yes |  |
| `key` | string | yes | On one line. Kept in the Host's `auth.json` and never sent back. |
| `ifRevision` | string | no | The `revision` the change was made against. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `provider` | string | yes |  |
| `apiKeyEnv` | string | yes | The environment variable that supplies the key instead, when it is set where the Host runs. |
| `stored` | boolean | yes | Whether a key is saved on the Host for the provider's current connection. |
| `source` | string | yes | Where the Host takes the key from now: `environment` (used first), `file`, `cloud`, `oauth`, `external` or `missing`. |
| `revision` | string | yes | Opaque. Send it as `ifRevision` to change the key only while nobody else has. |

### `provider.key.remove`

Deletes the saved key. Answers with the state when none is saved, so it is safe to send again.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | string | yes |  |
| `ifRevision` | string | no | The `revision` the change was made against. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `provider` | string | yes |  |
| `apiKeyEnv` | string | yes | The environment variable that supplies the key instead, when it is set where the Host runs. |
| `stored` | boolean | yes | Whether a key is saved on the Host for the provider's current connection. |
| `source` | string | yes | Where the Host takes the key from now: `environment` (used first), `file`, `cloud`, `oauth`, `external` or `missing`. |
| `revision` | string | yes | Opaque. Send it as `ifRevision` to change the key only while nobody else has. |

### `provider.reasoning.forget`

Forgets what probing learned, for one model, one provider, or all of them.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `provider` | string | no |  |
| `model` | string | no |  |

Empty result.

## command

### `command.list`

The commands `command.execute` runs: prompt commands and extension commands a person may start. The REPL's own commands, such as `/model`, are not among them; the REPL runs them itself.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].aliases` | string[] | no |  |
| `items[].description` | string | yes |  |
| `items[].source` | string | yes |  |
| `items[].location` | string | no |  |
| `items[].usage` | string | no |  |
| `items[].argumentHint` | string | no |  |
| `items[].userInvocable` | boolean | no |  |
| `items[].disableModelInvocation` | boolean | no |  |
| `items[].allowedTools` | string | no |  |
| `items[].context` | string | no |  |
| `items[].agent` | string | no |  |
| `items[].model` | string | no |  |
| `nextCursor` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `command.readPrompt`

The text a prompt command sends to the model, with `args` added the way running the command adds them. No `prompt` when the Session has no such command, or the Host carries the command out itself.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `name` | string | yes |  |
| `args` | string[] | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `prompt` | object | no |  |
| `prompt.title` | string | yes |  |
| `prompt.text` | string | yes |  |

### `command.execute`

Runs a command under the name `command.list` gives it, as a person does who types `/name args`. A command that works through the model or a tool starts a Run and is answered with it. A command the Host finishes itself is answered with `success`. The Session must not be at work, because the command acts on it; `help` as the first of `args` only asks what the command is for and is answered at any time. Fails with `not_found` when no command a person may run has the name.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `name` | string | yes |  |
| `args` | string[] | no | What the person typed after the name, word by word. |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | no | The Run the command started. Absent when the Host finished the command itself. |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |
| `success` | boolean | no | Whether a command the Host finished itself did what was asked. Absent with `run`: the outcome of the Run tells. |
| `message` | string | no | What the command says to the person. |

## skill

### `skill.list`

The Skills a Run in the project can use.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `sessionId` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].description` | string | yes |  |
| `items[].source` | string | yes |  |
| `items[].argumentHint` | string | no |  |
| `items[].userInvocable` | boolean | no |  |
| `items[].disableModelInvocation` | boolean | yes |  |
| `nextCursor` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `skill.get`

One Skill by its exact name. No `skill` when the project and the Host have none by that name.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | no |  |
| `name` | string | yes |  |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `skill` | object | no |  |
| `skill.name` | string | yes |  |
| `skill.description` | string | yes |  |
| `skill.source` | string | yes |  |
| `skill.argumentHint` | string | no |  |
| `skill.userInvocable` | boolean | no |  |
| `skill.disableModelInvocation` | boolean | yes |  |
| `skill.content` | string | yes |  |
| `skill.scripts` | object[] | no |  |
| `skill.references` | object[] | no |  |
| `skill.assets` | object[] | no |  |
| `skill.templates` | object[] | no |  |
| `skill.resources` | object[] | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `skill.resolve`

Resolves one Skill target without side effects and issues short-lived admission evidence in Session scope when ready.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `target` | object | yes |  |
| `target.kind` | "skill" | yes |  |
| `target.origin` | "builtin" or "extension" or "user" or "project" or "session" | yes |  |
| `target.provider` | string | no | `builtin`: optional, normalized to `'kodax.builtin'`. `extension`: required non-reserved provider id. `user` \| `project` \| `session`: forbidden. |
| `target.key` | string | yes | Stable Skill key (SKILL.md canonical name, 1..128 non-whitespace non-control chars). |
| `sessionId` | string | no |  |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `state` | "ready" or "not_found" or "ambiguous" or "policy_blocked" or "unsupported_in_scope" or "unavailable" | yes |  |
| `scope` | "session" or "project" | yes |  |
| `resolved` | object | no |  |
| `resolved.target` | object | yes |  |
| `resolved.description` | string | yes |  |
| `resolved.argumentHint` | string | no |  |
| `resolved.menuVisible` | boolean | yes | Whether clients should offer this Skill in command menus; not an execution gate. |
| `resolved.provenance` | object | yes |  |
| `resolved.revision` | string | yes |  |
| `resolved.eligibility` | object | yes |  |
| `evidence` | string | no |  |
| `expiresAt` | integer | no |  |

The owner on the Host's own machine also receives paths on that machine.

## tool

### `tool.list`

The tools a Run of the Session can use.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].sideEffect` | string | yes |  |
| `items[].planModeAllowed` | boolean | yes |  |
| `nextCursor` | string | no |  |

## agent

### `agent.list`

The Agents a Session can be created as (`session.create` with `agent`).

Kind: query · Who: owner, user, service

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].description` | string | yes |  |
| `items[].tools` | string[] | no |  |
| `items[].provider` | string | no |  |
| `items[].model` | string | no |  |
| `items[].effort` | string | no |  |
| `nextCursor` | string | no |  |

### `agent.reviewLean`

Has the model add KodaX's guidance for small, focused changes to the project's AGENTS.md where it is missing, as a person does who types `/agents lean`. The model may edit AGENTS.md. Starts a Run. Without an AGENTS.md the Host answers with `success` false and a `message`. The Session must not be at work.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | no | The Run the command started. Absent when the Host finished the command itself. |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |
| `success` | boolean | no | Whether a command the Host finished itself did what was asked. Absent with `run`: the outcome of the Run tells. |
| `message` | string | no | What the command says to the person. |

### `agent.registration.list`

Fails with `method_not_found` when the Host was started without external Agents.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].agentId` | string | yes |  |
| `items[].displayName` | string | yes |  |
| `items[].description` | string | no |  |
| `items[].managementOwner` | string | no |  |
| `items[].enabled` | boolean | yes |  |
| `items[].executorId` | string | yes |  |
| `items[].protocol` | string | yes |  |
| `items[].configurationRevision` | string | yes |  |
| `items[].endpointIdentityHash` | string | yes |  |
| `items[].credentialConfigured` | boolean | yes |  |
| `items[].capabilities` | object | yes |  |
| `items[].effects` | object | yes |  |
| `items[].health` | object | no |  |
| `items[].diagnostics` | string[] | yes |  |
| `nextCursor` | string | no |  |

### `agent.registration.upsert`

Registers an external Agent, or replaces the one of the same `agentId`. The same content under the same `configurationRevision` is safe to send again; different content must come with a new revision.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `registration` | object | yes |  |
| `ifRevision` | string or null | no |  |
| `ifOwner` | string or null | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `registration` | object | yes |  |
| `registration.agentId` | string | yes |  |
| `registration.displayName` | string | yes |  |
| `registration.description` | string | no |  |
| `registration.managementOwner` | string | no |  |
| `registration.enabled` | boolean | yes |  |
| `registration.executorId` | string | yes |  |
| `registration.protocol` | string | yes |  |
| `registration.configurationRevision` | string | yes |  |
| `registration.endpointIdentityHash` | string | yes |  |
| `registration.credentialConfigured` | boolean | yes | Whether a credential is bound to it. The credential itself never comes back. |
| `registration.capabilities` | object | yes |  |
| `registration.effects` | object | yes |  |
| `registration.health` | object | no |  |
| `registration.diagnostics` | string[] | yes |  |

### `agent.registration.setEnabled`

Turns an Agent on or off. `claimOwner` also claims an Agent no manager owns yet. Fails with `not_found` when no Agent has the id.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `agentId` | string | yes |  |
| `enabled` | boolean | yes |  |
| `claimOwner` | string | no |  |
| `ifRevision` | string or null | no |  |
| `ifOwner` | string or null | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `registration` | object | yes |  |
| `registration.agentId` | string | yes |  |
| `registration.displayName` | string | yes |  |
| `registration.description` | string | no |  |
| `registration.managementOwner` | string | no |  |
| `registration.enabled` | boolean | yes |  |
| `registration.executorId` | string | yes |  |
| `registration.protocol` | string | yes |  |
| `registration.configurationRevision` | string | yes |  |
| `registration.endpointIdentityHash` | string | yes |  |
| `registration.credentialConfigured` | boolean | yes | Whether a credential is bound to it. The credential itself never comes back. |
| `registration.capabilities` | object | yes |  |
| `registration.effects` | object | yes |  |
| `registration.health` | object | no |  |
| `registration.diagnostics` | string[] | yes |  |

### `agent.registration.remove`

Answers the same whether or not the Agent was there, so it is safe to send again. Fails with `conflict` when the Agent is there but no longer meets `ifRevision` or `ifOwner`.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `agentId` | string | yes |  |
| `ifRevision` | string or null | no |  |
| `ifOwner` | string or null | no |  |

Empty result.

## session

### `session.list`

The Sessions, a page at a time.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `includeArchived` | boolean | no |  |
| `includeTemporary` | boolean | no | Include `temporary` Sessions while they are still alive. Absent or `false` hides them. |
| `tag` | string | no |  |
| `surface` | string | no |  |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].title` | string | yes |  |
| `items[].titleSource` | "first_input" or "generated" or "custom" | no |  |
| `items[].tag` | string | no |  |
| `items[].archived` | boolean | yes |  |
| `items[].project` | string | no |  |
| `items[].branch` | string | no |  |
| `items[].surface` | string | no |  |
| `items[].profileId` | string | no |  |
| `items[].messageCount` | integer | no |  |
| `items[].createdAt` | integer | no |  |
| `items[].lastMessageAt` | integer | no |  |
| `items[].sideChat` | object | no |  |
| `items[].revision` | string | no |  |
| `items[].recovery` | object | no |  |
| `items[].lastRun` | object | no |  |
| `nextCursor` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.get`

One Session. `phase` is `idle` or the phase of the Run that decides what the Session is doing; `runId` names that Run.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no | How the Session's title was chosen. Absent reads as `first_input`. |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no | Where the Session works, as a path inside the Host's workspace. Absent when it works outside it. |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no | Messages in the conversation as the model sees it now. |
| `session.createdAt` | integer | no | UTC milliseconds. |
| `session.lastMessageAt` | integer | no | When a person or the model last added to the conversation. UTC milliseconds. |
| `session.sideChat` | object | no | Present on a side conversation: the Session it was opened from. |
| `session.revision` | string | no | Changes when the Session's title, tag or place does. Compare, do not parse. |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no | The newest Run of the Session that has ended, among the Runs the Host still keeps. `status` is that Run's `outcome.status`. `endedAt` is UTC milliseconds, absent when the Host does not know it. `summary` is a short single-line preview of the Run's final assistant reply (<=160 chars). |
| `phase` | string | yes |  |
| `runId` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.mcpServers.update`

Replaces this Session's private MCP servers while idle. An empty map releases them.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `mcpServers` | object | yes | Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `updated` | boolean | yes |  |
| `servers` | string[] | yes |  |

### `session.create`

Creates a Session. Its `policy` binds every Run, and only `session.policy.update` changes it.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `title` | string | no |  |
| `tag` | string | no |  |
| `surface` | string | no |  |
| `profileId` | string | no |  |
| `policy` | object | no | Binds every Run of the Session, and a fork of it keeps it. Only `session.policy.update` changes it. Only owner and service may send it. |
| `policy.tools` | string[] | no | The only tools a Run may use, by name. Absent leaves the Host's own limit. |
| `policy.mcpServers` | string[] | no | The only MCP servers a Run may see or call. Absent leaves all configured servers visible; `[]` blocks all MCP servers. |
| `policy.skills` | string[] | no | The only Skills a Run may see or invoke (via the `skill` tool or `/skill:<name>`). Absent leaves all discovered Skills available; `[]` blocks all Skills. |
| `policy.skillExecution` | object | no | Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). Setting either to `false` cannot be widened by a child Run. |
| `policy.allowBackgroundShell` | boolean | no | When `false`, disables background/monitor shell execution, hides `background_shells`, and folds `bash` into `script_exec`. Cannot be widened by a child Run. |
| `policy.allowPrivateNetwork` | boolean | no | When `false`, `web_fetch` refuses direct private/loopback targets from hop 0 (while keeping proxied public hostnames working). Defaults to `true`; `false` cannot be widened by a child Run or child Actor. |
| `policy.maxBashTimeoutSeconds` | integer | no | Maximum foreground `bash` timeout in seconds (integer `1..3600`). Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). Cannot be widened by a child Run or child Actor. |
| `policy.budget` | object | no |  |
| `policy.agentProfile` | object | no | Who the model is in this Session. |
| `policy.prompt` | object | no | What every Run starts with. A Run adds its own entries after these. |
| `policy.interactions` | "wait" or "reject" | no | Whether a Run puts its questions and approval requests to a person. `wait` shows them to the clients attached and waits as long as the Host allows. `reject` answers them at once: the model is told that nobody is there to ask, and a tool call that needs approval is not run. A Session a service creates without saying is `reject`; one a person creates is `wait`. |
| `policy.defaultSkill` | object | no | The Skill each input of the Session runs through, with the text of the input as its arguments. An input that names another Skill runs through that one instead. It is read when a Run starts, so an input waiting in the queue takes the one its Session has then. When the project of the Session has no Skill of that name, the input is refused with `not_found` and the reason `default_skill_unavailable`, or, if it waited, stays queued saying so. |
| `policy.leases` | object | no | Leases of the creator that every Run of the Session uses, whoever submits it. Their requests go to the client instance that bound them, which must hold them and connect with an `instanceSecret`. A Run there brings no leases of its own. While that instance is away, a Run that needs the key is refused with `unavailable`, and a tool call waits for it to come back. After a Host restart it registers again under the same `requestId`. |
| `policy.verification` | object | no | What every Run is checked against before it counts as done. A Run that is continued after a restart keeps the one it started with. Anyone who can reach the Session reads it through `session.policy.get`. |
| `agent` | string | no | The name of an Agent from `agent.list`. The Session is created as that Agent: its instructions and tools are copied into the policy, where they narrow what `policy` fixes, and the Session starts on its model. A later change to the Agent does not reach the Session. Fails with `not_found` when no such Agent is installed, and with `invalid_params` when `policy.agentProfile` is sent as well. |
| `draft` | boolean | no | Held in the Host's memory until its first input is saved, so a conversation a person opens and never uses leaves nothing behind. A Host that restarts first no longer has it. |
| `temporary` | boolean | no | Deleted asynchronously by the Host once its Run has committed its terminal outcome and no client observes it, so a one-off task leaves nothing behind and its observer can still read the reply. Cleanup failure is logged via Host diagnostics and reclaimed by Host maintenance rather than rejecting `run.wait`. Queued inputs do not start another Run. |
| `cacheAffinityKey` | string | no | Optional stable logical key hashed by the Host to derive provider `promptCacheKey` / `metadata.user_id` across stateless or `temporary` Sessions (e.g. group chats or recurring jobs). |
| `mcpServers` | object | no | MCP servers of this Session alone, by name, configured as for `mcp.server.upsert`. Their tools join the Host's for its Runs, and other Sessions do not see them. Owner only: a stdio server is a command on the Host. Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no | How the Session's title was chosen. Absent reads as `first_input`. |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no | Where the Session works, as a path inside the Host's workspace. Absent when it works outside it. |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no | Messages in the conversation as the model sees it now. |
| `session.createdAt` | integer | no | UTC milliseconds. |
| `session.lastMessageAt` | integer | no | When a person or the model last added to the conversation. UTC milliseconds. |
| `session.sideChat` | object | no | Present on a side conversation: the Session it was opened from. |
| `session.revision` | string | no | Changes when the Session's title, tag or place does. Compare, do not parse. |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no | The newest Run of the Session that has ended, among the Runs the Host still keeps. `status` is that Run's `outcome.status`. `endedAt` is UTC milliseconds, absent when the Host does not know it. `summary` is a short single-line preview of the Run's final assistant reply (<=160 chars). |

The owner on the Host's own machine also receives paths on that machine.

### `session.policy.get`

What binds every Run of the Session. Anyone who can reach the Session may read it.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `policy` | object | yes |  |
| `policy.tools` | string[] | no | The only tools a Run may use, by name. Absent leaves the Host's own limit. |
| `policy.mcpServers` | string[] | no | The only MCP servers a Run may see or call. Absent leaves all configured servers visible; `[]` blocks all MCP servers. |
| `policy.skills` | string[] | no | The only Skills a Run may see or invoke (via the `skill` tool or `/skill:<name>`). Absent leaves all discovered Skills available; `[]` blocks all Skills. |
| `policy.skillExecution` | object | no | Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). Setting either to `false` cannot be widened by a child Run. |
| `policy.allowBackgroundShell` | boolean | no | When `false`, disables background/monitor shell execution, hides `background_shells`, and folds `bash` into `script_exec`. Cannot be widened by a child Run. |
| `policy.allowPrivateNetwork` | boolean | no | When `false`, `web_fetch` refuses direct private/loopback targets from hop 0 (while keeping proxied public hostnames working). Defaults to `true`; `false` cannot be widened by a child Run or child Actor. |
| `policy.maxBashTimeoutSeconds` | integer | no | Maximum foreground `bash` timeout in seconds (integer `1..3600`). Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). Cannot be widened by a child Run or child Actor. |
| `policy.budget` | object | no |  |
| `policy.agentProfile` | object | no | Who the model is in this Session. |
| `policy.prompt` | object | no | What every Run starts with. A Run adds its own entries after these. |
| `policy.interactions` | "wait" or "reject" | no | Whether a Run puts its questions and approval requests to a person. `wait` shows them to the clients attached and waits as long as the Host allows. `reject` answers them at once: the model is told that nobody is there to ask, and a tool call that needs approval is not run. A Session a service creates without saying is `reject`; one a person creates is `wait`. |
| `policy.defaultSkill` | object | no | The Skill each input of the Session runs through, with the text of the input as its arguments. An input that names another Skill runs through that one instead. It is read when a Run starts, so an input waiting in the queue takes the one its Session has then. When the project of the Session has no Skill of that name, the input is refused with `not_found` and the reason `default_skill_unavailable`, or, if it waited, stays queued saying so. |
| `policy.leases` | object | no | Leases of the creator that every Run of the Session uses, whoever submits it. Their requests go to the client instance that bound them, which must hold them and connect with an `instanceSecret`. A Run there brings no leases of its own. While that instance is away, a Run that needs the key is refused with `unavailable`, and a tool call waits for it to come back. After a Host restart it registers again under the same `requestId`. |
| `policy.verification` | object | no | What every Run is checked against before it counts as done. A Run that is continued after a restart keeps the one it started with. Anyone who can reach the Session reads it through `session.policy.get`. |

### `session.policy.update`

Replaces the whole policy, for the Runs that start from then on. A Run already working keeps the policy it started with. Leases in it are bound as `session.create` binds them, to the client instance that sends this.

Kind: command · Resend: auto · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `policy` | object | yes |  |
| `policy.tools` | string[] | no | The only tools a Run may use, by name. Absent leaves the Host's own limit. |
| `policy.mcpServers` | string[] | no | The only MCP servers a Run may see or call. Absent leaves all configured servers visible; `[]` blocks all MCP servers. |
| `policy.skills` | string[] | no | The only Skills a Run may see or invoke (via the `skill` tool or `/skill:<name>`). Absent leaves all discovered Skills available; `[]` blocks all Skills. |
| `policy.skillExecution` | object | no | Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). Setting either to `false` cannot be widened by a child Run. |
| `policy.allowBackgroundShell` | boolean | no | When `false`, disables background/monitor shell execution, hides `background_shells`, and folds `bash` into `script_exec`. Cannot be widened by a child Run. |
| `policy.allowPrivateNetwork` | boolean | no | When `false`, `web_fetch` refuses direct private/loopback targets from hop 0 (while keeping proxied public hostnames working). Defaults to `true`; `false` cannot be widened by a child Run or child Actor. |
| `policy.maxBashTimeoutSeconds` | integer | no | Maximum foreground `bash` timeout in seconds (integer `1..3600`). Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). Cannot be widened by a child Run or child Actor. |
| `policy.budget` | object | no |  |
| `policy.agentProfile` | object | no | Who the model is in this Session. |
| `policy.prompt` | object | no | What every Run starts with. A Run adds its own entries after these. |
| `policy.interactions` | "wait" or "reject" | no | Whether a Run puts its questions and approval requests to a person. `wait` shows them to the clients attached and waits as long as the Host allows. `reject` answers them at once: the model is told that nobody is there to ask, and a tool call that needs approval is not run. A Session a service creates without saying is `reject`; one a person creates is `wait`. |
| `policy.defaultSkill` | object | no | The Skill each input of the Session runs through, with the text of the input as its arguments. An input that names another Skill runs through that one instead. It is read when a Run starts, so an input waiting in the queue takes the one its Session has then. When the project of the Session has no Skill of that name, the input is refused with `not_found` and the reason `default_skill_unavailable`, or, if it waited, stays queued saying so. |
| `policy.leases` | object | no | Leases of the creator that every Run of the Session uses, whoever submits it. Their requests go to the client instance that bound them, which must hold them and connect with an `instanceSecret`. A Run there brings no leases of its own. While that instance is away, a Run that needs the key is refused with `unavailable`, and a tool call waits for it to come back. After a Host restart it registers again under the same `requestId`. |
| `policy.verification` | object | no | What every Run is checked against before it counts as done. A Run that is continued after a restart keeps the one it started with. Anyone who can reach the Session reads it through `session.policy.get`. |
| `ifPrompt` | object or null | no | With this precondition, only policy.prompt is accepted and replaced. Use null for an absent prompt. |
| `ifPrompt.kodaxGuidance` | "keep" or "omit" | no | `omit` leaves out the Host's own working guidance. |
| `ifPrompt.context` | object[] | no | Each key names one entry. All the text together stays within 32,000 characters. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `policy` | object | yes |  |
| `policy.tools` | string[] | no | The only tools a Run may use, by name. Absent leaves the Host's own limit. |
| `policy.mcpServers` | string[] | no | The only MCP servers a Run may see or call. Absent leaves all configured servers visible; `[]` blocks all MCP servers. |
| `policy.skills` | string[] | no | The only Skills a Run may see or invoke (via the `skill` tool or `/skill:<name>`). Absent leaves all discovered Skills available; `[]` blocks all Skills. |
| `policy.skillExecution` | object | no | Controls Skill dynamic execution (`!`cmd`` blocks and frontmatter command hooks). Setting either to `false` cannot be widened by a child Run. |
| `policy.allowBackgroundShell` | boolean | no | When `false`, disables background/monitor shell execution, hides `background_shells`, and folds `bash` into `script_exec`. Cannot be widened by a child Run. |
| `policy.allowPrivateNetwork` | boolean | no | When `false`, `web_fetch` refuses direct private/loopback targets from hop 0 (while keeping proxied public hostnames working). Defaults to `true`; `false` cannot be widened by a child Run or child Actor. |
| `policy.maxBashTimeoutSeconds` | integer | no | Maximum foreground `bash` timeout in seconds (integer `1..3600`). Omitted defaults to `300`s (`KODAX_HARD_TIMEOUT`). Cannot be widened by a child Run or child Actor. |
| `policy.budget` | object | no |  |
| `policy.agentProfile` | object | no | Who the model is in this Session. |
| `policy.prompt` | object | no | What every Run starts with. A Run adds its own entries after these. |
| `policy.interactions` | "wait" or "reject" | no | Whether a Run puts its questions and approval requests to a person. `wait` shows them to the clients attached and waits as long as the Host allows. `reject` answers them at once: the model is told that nobody is there to ask, and a tool call that needs approval is not run. A Session a service creates without saying is `reject`; one a person creates is `wait`. |
| `policy.defaultSkill` | object | no | The Skill each input of the Session runs through, with the text of the input as its arguments. An input that names another Skill runs through that one instead. It is read when a Run starts, so an input waiting in the queue takes the one its Session has then. When the project of the Session has no Skill of that name, the input is refused with `not_found` and the reason `default_skill_unavailable`, or, if it waited, stays queued saying so. |
| `policy.leases` | object | no | Leases of the creator that every Run of the Session uses, whoever submits it. Their requests go to the client instance that bound them, which must hold them and connect with an `instanceSecret`. A Run there brings no leases of its own. While that instance is away, a Run that needs the key is refused with `unavailable`, and a tool call waits for it to come back. After a Host restart it registers again under the same `requestId`. |
| `policy.verification` | object | no | What every Run is checked against before it counts as done. A Run that is continued after a restart keeps the one it started with. Anyone who can reach the Session reads it through `session.policy.get`. |

### `session.archive`

Takes the Session out of the list; `session.list` with `includeArchived` still shows it. Its background work stops first: an archived Session starts no turn to hear it end.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

Empty result.

### `session.unarchive`

Puts an archived Session back in the list.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

Empty result.

### `session.rename`

Renames the Session. With `title`, sets it manually (`custom`); without `title`, regenerates it from recent conversation (`custom`). A manual title is never overwritten by automatic first-turn naming.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `title` | string | no | Manual title. Omit to regenerate a title from the recent conversation. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.delete`

Succeeds when the Session is already gone: what was asked for holds.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

Empty result.

### `session.promote`

Gives a Session its lasting tag once, as when a quick question becomes a working Session; the id and the conversation stay. `ifRevision` is the Session's `revision` as the caller read it. Fails with `conflict`: `revision_mismatch` when the Session changed since, so read it again; `already_promoted` when another request promoted it, which no retry changes. Sent again with the same `requestId`, `tag` and `ifRevision`, it answers with the Session as promoted.

Kind: command · Resend: auto · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `ifRevision` | string | yes |  |
| `tag` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.promotion.get`

The Session as promoted by the `session.promote` sent under `promotionId` as its `requestId`, for a caller who lost the answer. Fails with `not_found` (`promotion_not_found`) when that request did not promote it.

Kind: query · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `promotionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.compact`

Replaces the older part of the conversation with a summary, so the model has room to go on. Answers once that is done, which takes as long as a model call. Sent again under the same `requestId`, it answers with the compaction the first one made. Fails with `conflict` while the Session is running or another request is compacting it, and with `unavailable` when the summary could not be made; the conversation is unchanged in both cases.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `instructions` | string | no | What the summary should take care to keep. |
| `leases` | object | no | The summary is a model call, which gets its provider key from `leases.credential`. Only owner and service may send it. |
| `leases.credential` | string | no | The model calls get their provider keys from this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `compacted` | boolean | yes | False when the conversation was too short to need it. |
| `tokensBefore` | number | yes | The size of the conversation, in the model's tokens, before and after. |
| `tokensAfter` | number | yes |  |
| `memorySeed` | object | no | Structured decisions and context extracted from the summary, when compaction committed. |
| `memorySeed.objective` | string | no |  |
| `memorySeed.constraints` | string[] | yes |  |
| `memorySeed.progress` | object | yes |  |
| `memorySeed.keyDecisions` | string[] | yes |  |
| `memorySeed.nextSteps` | string[] | yes |  |
| `memorySeed.keyContext` | string[] | yes |  |
| `memorySeed.importantTargets` | string[] | yes |  |
| `memorySeed.tombstones` | string[] | yes |  |

### `session.lineage.get`

The conversation tree of the Session, the oldest entry first. `activeEntryId` is where the conversation stands: the next Run goes on from it. Fails with `resync_required` when the entry a `cursor` names is gone; read again from the start.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].parentId` | string | no |  |
| `items[].type` | string | yes |  |
| `items[].createdAt` | integer | no |  |
| `items[].role` | string | no |  |
| `items[].preview` | string | no |  |
| `items[].targetId` | string | no |  |
| `items[].label` | string | no |  |
| `items[].truncatedCount` | integer | no |  |
| `nextCursor` | string | no |  |
| `activeEntryId` | string | no | Absent while the Session has no conversation. |

### `session.lineage.label`

Puts a label on an entry, or takes its label off when `label` is absent. Answers with the entry that records it. When the entry already carries what is asked, as when this is sent again, it records nothing and answers with the entry that recorded it. Fails with `conflict` when no entry matches, and while the Session is running.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `entry` | string | yes |  |
| `label` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `entry` | object | yes |  |
| `entry.id` | string | yes |  |
| `entry.parentId` | string | no |  |
| `entry.type` | string | yes |  |
| `entry.createdAt` | integer | no |  |
| `entry.role` | string | no |  |
| `entry.preview` | string | no |  |
| `entry.targetId` | string | no |  |
| `entry.label` | string | no |  |
| `entry.truncatedCount` | integer | no |  |

### `session.branch.select`

Moves the conversation to another entry of its tree. The next Run goes on from there, and what came after stays in the tree as a branch. With `summarize`, a summary of the branch that is left is put after the entry, so the model knows what was tried. A switch already in place changes nothing, so it is safe to send again. Fails with `conflict` when no entry matches, and while the Session is running; with `resync_required` when the conversation no longer stands on `ifActiveEntryId`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `entry` | string | yes |  |
| `summarize` | boolean | no |  |
| `ifActiveEntryId` | string | yes | The `activeEntryId` of the tree as the client read it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no | How the Session's title was chosen. Absent reads as `first_input`. |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no | Where the Session works, as a path inside the Host's workspace. Absent when it works outside it. |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no | Messages in the conversation as the model sees it now. |
| `session.createdAt` | integer | no | UTC milliseconds. |
| `session.lastMessageAt` | integer | no | When a person or the model last added to the conversation. UTC milliseconds. |
| `session.sideChat` | object | no | Present on a side conversation: the Session it was opened from. |
| `session.revision` | string | no | Changes when the Session's title, tag or place does. Compare, do not parse. |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no | The newest Run of the Session that has ended, among the Runs the Host still keeps. `status` is that Run's `outcome.status`. `endedAt` is UTC milliseconds, absent when the Host does not know it. `summary` is a short single-line preview of the Run's final assistant reply (<=160 chars). |

The owner on the Host's own machine also receives paths on that machine.

### `session.notice.append`

Adds a line to the conversation that people read and the model does not, such as what a command of the client's own printed. `itemId` is the id of the item a Session view shows the notice as; `history.read` leaves notices out. Sent again under the same `requestId`, it answers with the notice it added the first time. Fails with `conflict` while the Session is running.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `text` | string | yes |  |
| `source` | string | no | What printed the notice, such as the name of a command. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `itemId` | string | yes |  |

### `session.goal.get`

The goal of the Session. `goal` is absent when it has none.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `goal` | object | no |  |
| `goal.id` | string | yes |  |
| `goal.objective` | string | yes |  |
| `goal.status` | "active" or "paused" or "budget_limited" or "blocked" or "complete" | yes |  |
| `goal.tokenBudget` | number | no | The most tokens the goal may use. Absent when it has no limit. |
| `goal.tokensUsed` | number | yes |  |
| `goal.timeUsedSeconds` | number | yes |  |
| `goal.blocker` | string | no | The kind of obstacle the model last reported. |
| `goal.createdAt` | number | yes | UTC milliseconds. |
| `goal.updatedAt` | number | yes |  |

### `session.goal.create`

Gives the Session a goal. A Session has one goal at a time, so this fails with `conflict` while another goal stands that is not complete; clear that one first. Asking for the goal the Session already has answers with it as it stands. A Session with no conversation yet takes it for its first Run. Also fails with `conflict` while the Session is running.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `objective` | string | yes |  |
| `tokenBudget` | integer | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `goal` | object | yes |  |
| `goal.id` | string | yes |  |
| `goal.objective` | string | yes |  |
| `goal.status` | "active" or "paused" or "budget_limited" or "blocked" or "complete" | yes |  |
| `goal.tokenBudget` | number | no | The most tokens the goal may use. Absent when it has no limit. |
| `goal.tokensUsed` | number | yes |  |
| `goal.timeUsedSeconds` | number | yes |  |
| `goal.blocker` | string | no | The kind of obstacle the model last reported. |
| `goal.createdAt` | number | yes | UTC milliseconds. |
| `goal.updatedAt` | number | yes |  |

### `session.goal.update`

Revises the Session's current goal in place while keeping its `id` and accumulated usage (`tokensUsed`, `timeUsedSeconds`). At least one of `objective` or `tokenBudget` must be provided; `tokenBudget: null` clears the budget cap. Fails with `conflict` when the Session has no goal, the goal is `complete`, `goalId` does not match the current goal, the new `tokenBudget` is not above `tokensUsed`, or the Session is running. When raising or clearing `tokenBudget` on a `budget_limited` goal, status moves to `paused` so the caller resumes explicitly via `session.goal.resume`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `goalId` | string | no |  |
| `objective` | string | no |  |
| `tokenBudget` | integer or null | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `goal` | object | yes |  |
| `goal.id` | string | yes |  |
| `goal.objective` | string | yes |  |
| `goal.status` | "active" or "paused" or "budget_limited" or "blocked" or "complete" | yes |  |
| `goal.tokenBudget` | number | no | The most tokens the goal may use. Absent when it has no limit. |
| `goal.tokensUsed` | number | yes |  |
| `goal.timeUsedSeconds` | number | yes |  |
| `goal.blocker` | string | no | The kind of obstacle the model last reported. |
| `goal.createdAt` | number | yes | UTC milliseconds. |
| `goal.updatedAt` | number | yes |  |

### `session.goal.pause`

Sets an `active` goal aside. Fails with `conflict` for a goal in any other state but `paused`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `goal` | object | yes |  |
| `goal.id` | string | yes |  |
| `goal.objective` | string | yes |  |
| `goal.status` | "active" or "paused" or "budget_limited" or "blocked" or "complete" | yes |  |
| `goal.tokenBudget` | number | no | The most tokens the goal may use. Absent when it has no limit. |
| `goal.tokensUsed` | number | yes |  |
| `goal.timeUsedSeconds` | number | yes |  |
| `goal.blocker` | string | no | The kind of obstacle the model last reported. |
| `goal.createdAt` | number | yes | UTC milliseconds. |
| `goal.updatedAt` | number | yes |  |

### `session.goal.resume`

Takes a `paused` goal up again. With `tokenBudget`, the goal takes that limit, which also takes up a `budget_limited` goal; the limit must be above its `tokensUsed`. Fails with `conflict` for a goal in any other state but `active` (with that limit, when one is asked for).

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `tokenBudget` | integer | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `goal` | object | yes |  |
| `goal.id` | string | yes |  |
| `goal.objective` | string | yes |  |
| `goal.status` | "active" or "paused" or "budget_limited" or "blocked" or "complete" | yes |  |
| `goal.tokenBudget` | number | no | The most tokens the goal may use. Absent when it has no limit. |
| `goal.tokensUsed` | number | yes |  |
| `goal.timeUsedSeconds` | number | yes |  |
| `goal.blocker` | string | no | The kind of obstacle the model last reported. |
| `goal.createdAt` | number | yes | UTC milliseconds. |
| `goal.updatedAt` | number | yes |  |

### `session.goal.clear`

Leaves the Session without a goal. Succeeds when it already has none.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

Empty result.

### `session.goal.charge`

Adds `tokens` spent for the goal outside the Session, such as by other Sessions you ran for it, so they count against its `tokenBudget`. Works while the Session is running: its Run adds them at its next step or its end. Fails with `conflict` when the Session has no goal. Not sent again on its own; read the goal to learn whether it counted.

Kind: command · Resend: never · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `tokens` | integer | yes |  |

Empty result.

### `session.fork`

A new Session that starts with the conversation of this one: all of it, or the part `turn` or `entry` keeps. The source is unchanged. The fork runs as its source does and is bound by the same policy. Sent again under the same `requestId`, it answers with the Session the first one made. Fails with `conflict` while the source is running, and with `resync_required` when the conversation changed since `turn` was named.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `turn` | string | no | Keeps the conversation up to the end of this turn. Not to be sent with `entry`. |
| `before` | boolean | no | Sent with `turn`: keeps what came before the turn and leaves the turn out. |
| `entry` | string | no | Keeps the conversation up to this entry of the tree. |
| `title` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.recover`

A new Session that starts from a summary of what this one learned, for a conversation that can no longer go on as it is. The summary is put together without a model call. The source is unchanged, and the new Session is bound by the same policy. Sent again under the same `requestId`, it answers with the Session the first one made. Fails with `conflict` while the source is running or has no conversation.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `title` | string | no |  |
| `reason` | string | no | Why the conversation is being left, kept at the head of the summary. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.rewind`

Takes the conversation back to where `turn` or `entry` ends: what came after leaves the conversation the model reads. One of the two says where to. A rewind that is already in place changes nothing, so it is safe to send again. Fails with `conflict` while the Session is running or `entry` names nothing, and with `resync_required` when the conversation changed since `turn` was named or no longer stands on `ifActiveEntryId`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `turn` | string | no | Goes back to the end of this turn. Not to be sent with `entry` or `ifActiveEntryId`. |
| `entry` | string | no | Goes back to this entry of the tree. Sent with `ifActiveEntryId`. |
| `ifActiveEntryId` | string | no | The `activeEntryId` of the tree as the client read it. A turn carries this check itself. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.side.open`

The side chat of the Session: a Session of its own that can read the conversation so far and leaves it untouched. One exists for each branch of the conversation and each client identity, so asking again answers with the same one. Fails with `conflict` when `sessionId` is itself a side chat.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `session` | object | yes |  |
| `session.id` | string | yes |  |
| `session.title` | string | yes |  |
| `session.titleSource` | "first_input" or "generated" or "custom" | no |  |
| `session.tag` | string | no |  |
| `session.archived` | boolean | yes |  |
| `session.project` | string | no |  |
| `session.branch` | string | no |  |
| `session.surface` | string | no |  |
| `session.profileId` | string | no |  |
| `session.messageCount` | integer | no |  |
| `session.createdAt` | integer | no |  |
| `session.lastMessageAt` | integer | no |  |
| `session.sideChat` | object | no |  |
| `session.revision` | string | no |  |
| `session.recovery` | object | no |  |
| `session.lastRun` | object | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `session.settings.get`

The Session's settings and their `revision`.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `settings` | object | yes |  |
| `settings.provider` | string | no |  |
| `settings.model` | string | no |  |
| `settings.effort` | string | no |  |
| `settings.planModeEffort` | string | no |  |
| `settings.permissionMode` | "plan" or "accept-edits" or "auto" or "full-access" | no |  |
| `settings.workMode` | "agent" or "coding" | no |  |
| `settings.toolMode` | "direct" or "script" | no |  |
| `settings.autoModeClassifierModel` | string | no |  |
| `settings.compactionTriggerPercent` | number | no |  |
| `settings.compactionTriggerTokens` | number | no |  |
| `settings.maxIter` | number | no |  |
| `settings.repoIntelligenceMode` | "auto" or "off" or "light" or "full" | no |  |
| `settings.repoIntelligenceTrace` | boolean | no |  |
| `settings.compactionReasoning` | boolean or object | no |  |
| `revision` | string | yes | Changes whenever a setting does. |
| `workModeLocked` | boolean | yes | The Session has history, so `workMode` can no longer change. `toolMode` still can. |

The owner on the Host's own machine also receives paths on that machine.

### `session.settings.update`

Answers with the settings as they are after the change. With `ifRevision`, fails with `conflict` when the settings changed since that revision was read, unless they already hold what the patch asks, as when it is sent again after it applied.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `patch` | object | yes |  |
| `patch.provider` | string or null | no |  |
| `patch.model` | string or null | no |  |
| `patch.effort` | string or null | no |  |
| `patch.planModeEffort` | string or null | no |  |
| `patch.permissionMode` | "plan" or "accept-edits" or "auto" or "full-access" or null | no |  |
| `patch.workMode` | "agent" or "coding" or null | no |  |
| `patch.toolMode` | "direct" or "script" or null | no |  |
| `patch.autoModeClassifierModel` | string or null | no |  |
| `patch.compactionTriggerPercent` | number or null | no |  |
| `patch.compactionTriggerTokens` | integer or null | no |  |
| `patch.maxIter` | integer or null | no |  |
| `patch.repoIntelligenceMode` | "auto" or "off" or "light" or "full" or null | no |  |
| `patch.repoIntelligenceTrace` | boolean or null | no |  |
| `patch.compactionReasoning` | boolean or object or null | no |  |
| `patch.shellExecution` | object or null | no | Only owner may send it. |
| `patch.writableRoots` | string[] or null | no | Only owner may send it. |
| `patch.skillDirs` | string[] or null | no | Only owner may send it. |
| `patch.readOnlyRoots` | string[] or null | no | Only owner may send it. |
| `ifRevision` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `settings` | object | yes |  |
| `settings.provider` | string | no |  |
| `settings.model` | string | no |  |
| `settings.effort` | string | no |  |
| `settings.planModeEffort` | string | no |  |
| `settings.permissionMode` | "plan" or "accept-edits" or "auto" or "full-access" | no |  |
| `settings.workMode` | "agent" or "coding" | no |  |
| `settings.toolMode` | "direct" or "script" | no |  |
| `settings.autoModeClassifierModel` | string | no |  |
| `settings.compactionTriggerPercent` | number | no |  |
| `settings.compactionTriggerTokens` | number | no |  |
| `settings.maxIter` | number | no |  |
| `settings.repoIntelligenceMode` | "auto" or "off" or "light" or "full" | no |  |
| `settings.repoIntelligenceTrace` | boolean | no |  |
| `settings.compactionReasoning` | boolean or object | no |  |
| `revision` | string | yes | Changes whenever a setting does. |
| `workModeLocked` | boolean | yes | The Session has history, so `workMode` can no longer change. `toolMode` still can. |

The owner on the Host's own machine also receives paths on that machine.

### `session.cancel`

Stops everything the Session is doing, provided `ifRunId` is still its current Run: a Stop that arrives late must not end work started after it. A Stop that names a Run which already ended is refused with `conflict` and reason `stale_run`; the client reads the Session again instead of retrying.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `ifRunId` | string | yes |  |

Empty result.

### `session.background.stop`

Stops the Session's background work, which outlives a Stop of its turn. With `shellId`, only that command from the view's `backgroundShells`; without, every background command and every child Agent still at work. What the stopped Agents report waits for the user's next input. Work that already ended is left as it is, so sending this again is harmless; `stopped` counts only what this request asked to stop.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `shellId` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `stopped` | integer | yes |  |

### `session.diagnostics`

A record of the Session and its Run for a support request. Its shape is versioned by `schemaVersion` and sent as the Host wrote it; read it, do not branch on it.

Kind: query · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `runId` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `diagnostics` | object | yes |  |

## view

### `view.subscribe`

Returns the current view and streams changes through `view.patch`. In a Session view, a running tool's `tool.progress` is its latest progress message. Optional `tool.progressValue` and `tool.progressTotal` give the reported amount and positive total in the same units. All three disappear when the tool settles.

Kind: subscription · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `subscriptionId` | string | yes | Chosen by the client, so it can end a subscription whose answer it never received. |
| `target` | object | yes | One of the forms in the rows below. |
| `target.kind` | "session" or "host" or "actor" | yes | Names the form; the other fields depend on it. |
| `target.sessionId` | string | yes | With `kind: "session"`. |
| `target.sessionId` | string | yes | With `kind: "actor"`. |
| `target.actorPath` | string | yes | With `kind: "actor"`. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `subscriptionId` | string | yes |  |
| `epoch` | string | yes |  |
| `seq` | integer | yes |  |
| `snapshot` | object | yes | Its shape differs between the forms; the client types have each. |

The owner on the Host's own machine also receives paths on that machine.

### `view.unsubscribe`

Succeeds whether or not the subscription still exists.

Kind: subscription · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `subscriptionId` | string | yes |  |

Empty result.

## item

### `item.read`

The whole of one item of a Session's view, a page at a time.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `itemId` | string | yes |  |
| `part` | "text" or "input" or "output" | no | `text` when absent. `output` is the complete output a tool item's `outputSaved` announces. |
| `cursor` | string | no | From a previous page of the same part. Absent for the first page. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `text` | string | yes |  |
| `total` | integer | yes | UTF-16 units in the whole part. |
| `nextCursor` | string | no |  |

## history

### `history.read`

Without `cursor` and `around`, answers with the newest page.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `limit` | integer | no | Counts entries of the conversation. One entry can show as several items. |
| `cursor` | string | no |  |
| `around` | object | no | Answers with the page around what `history.search` found. Not to be sent with `cursor`. |
| `around.itemId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].type` | string | yes |  |
| `items[].state` | "live" or "settled" | yes |  |
| `items[].text` | string | yes |  |
| `items[].textTotal` | integer | no |  |
| `items[].at` | integer | no |  |
| `items[].endedAt` | integer | no |  |
| `items[].runId` | string | no |  |
| `items[].inputIds` | string[] | no |  |
| `items[].attachments` | object[] | no |  |
| `items[].tool` | object | no |  |
| `items[].notice` | object | no |  |
| `items[].task` | object | no |  |
| `status` | string | yes |  |
| `issues` | object[] | yes |  |
| `issues[].code` | string | yes |  |
| `issues[].message` | string | yes |  |
| `issues[].entryCount` | integer | yes |  |
| `nextCursor` | string | no |  |
| `newerCursor` | string | no |  |
| `locatedItemId` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `history.search`

Finds text anywhere in what the Session said, including what was summarised away since.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `query` | string | yes |  |
| `limit` | integer | no |  |
| `role` | "user" or "assistant" | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes | Best match first. |
| `items[].itemId` | string | yes | Reads with `item.read`, and names the place for `history.read`'s `around`. |
| `items[].role` | "user" or "assistant" | yes |  |
| `items[].at` | integer | no |  |
| `items[].snippet` | string | yes | The text around the match. |

### `history.resolveTurn`

Names one turn of the conversation: a message of the user and what the Session answered. The answer's `ref` is what `session.fork` and `session.rewind` take. Without `turn`, names the newest one.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `turn` | object | no | One of the forms in the rows below. |
| `turn.kind` | "latest" or "previous" or "index" or "item" | yes | Names the form; the other fields depend on it. |
| `turn.index` | integer | yes | With `kind: "index"`. |
| `turn.itemId` | string | yes | With `kind: "item"`. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `turn` | object | no |  |
| `turn.ref` | string | yes |  |
| `turn.index` | integer | yes | Counts from the oldest turn, which is 0. |
| `turn.excerpt` | string | yes | The start of the user's message, to show which turn this is. |
| `turn.hasLaterTurn` | boolean | yes |  |
| `unavailable` | string | no | Set in place of `turn` when no turn can be named, with the reason, such as `no_turns` or `item_not_found`. |

## input

### `input.submit`

The input's id is the `requestId`, so a client that lost the answer reads `input.get` under the id it sent. The Host deduplicates the same input within its Session while the acceptance record is retained.

`budget` and `prompt` are for the Run of this input alone. They narrow what the Session allows and cannot widen it. An input that carries either starts a Run of its own: it is not joined with other waiting inputs, and it cannot `steer`, because a steer joins a Run that is already working.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `text` | string | no | Required non-empty text when `skill` is omitted; optional pure-data arguments when `skill` is set. |
| `delivery` | "immediate" or "after_turn" or "steer" or "redirect" | no |  |
| `targetRunId` | string | no |  |
| `localAttachments` | object[] | no | Only owner may send it. |
| `localAttachments[].kind` | "image" or "file" or "video" | yes |  |
| `localAttachments[].path` | string | yes |  |
| `localAttachments[].mediaType` | string | no |  |
| `localAttachments[].name` | string | no |  |
| `localAttachments[].source` | "user-inline" or "clipboard" or "drag-drop" or "file-picker" | no |  |
| `localAttachments[].description` | string | no |  |
| `attachments` | object[] | no | Images the Session holds, uploaded with `blob.*`. |
| `attachments[].blobId` | string | yes |  |
| `attachments[].name` | string | no |  |
| `budget` | object | no | Only owner and service may send it. |
| `budget.maxIter` | integer | no | The most model turns the Run may take. |
| `budget.maxProviderAttempts` | integer | no | The most physical provider generation requests per logical model turn, including the first attempt (revision 13). |
| `budget.maxDurationMs` | integer | no | The longest the Run may work, in milliseconds, counted from when it starts working and including time it waits for a person. The Host stops a Run that reaches it; its outcome then has the code `time_limit`. |
| `budget.maxTokens` | integer | no | The most cumulative tokens (`inputTokens + outputTokens`) the Run and its child Agents may use. When reached after a model turn, the Run stops before dispatching further tools or iterations; its outcome has status `interrupted` and code `token_limit`. |
| `budget.wrapUpOnLastIter` | boolean | no | When `true`, if a Run that already executed at least one tool turn reaches its final allowed turn (`maxIter`), that final turn keeps tool schemas intact for prompt-cache reuse while setting `toolChoice: 'none'` and prompting the model to output its final synthesis instead of stopping empty; its outcome has status `completed` and code `iteration_limit_wrapped_up`. Once set to `true` on the Session policy, a Run cannot disable it. |
| `prompt` | object | no | Read by the model after the entries of the Session. An entry may not reuse a key of the Session. `context` entries hold for this Run and the next Run tells the model they are no longer available; `ephemeral` entries (`kodax/2` revision 10; `images` in revision 12) use unified Run-start projection onto the opening user turn (with ACP CLI-bridge fallback to `ephemeralSuffix`) and are never persisted in history. Only owner and service may send it. |
| `prompt.kodaxGuidance` | "keep" or "omit" | no | `omit` leaves out the Host's own working guidance. |
| `prompt.context` | object[] | no | Each key names one entry. All the text together stays within 32,000 characters. |
| `prompt.ephemeral` | object[] | no | Per-turn untrusted reference snapshots (`{ key, text?, images? }`) for this Run only (<= 16 entries, <= 16,000 chars, <= 8 images total). |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |
| `skill` | object | no | Exact Skill invocation bound to short-lived `skill.resolve` evidence (`kodax/2` revision 9). |
| `skill.target` | object | yes |  |
| `skill.evidence` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `input` | object | yes |  |
| `input.id` | string | yes |  |
| `input.state` | "queued" or "submitted" or "withdrawn" or "dropped" | yes |  |
| `input.runId` | string | no |  |
| `input.admissionError` | object | no | Present on a queued input that cannot start as things are. `code` says what is missing. |

### `input.get`

One input, by the id its client chose, and what became of it.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `inputId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `input` | object | yes |  |
| `input.id` | string | yes |  |
| `input.state` | "queued" or "submitted" or "withdrawn" or "dropped" | yes |  |
| `input.runId` | string | no |  |
| `input.admissionError` | object | no | Present on a queued input that cannot start as things are. `code` says what is missing. |

### `input.withdraw`

Takes back a queued input. Sent again, it answers the same.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `inputId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `input` | object | yes |  |
| `input.id` | string | yes |  |
| `input.text` | string | yes |  |
| `input.delivery` | string | no |  |
| `input.targetRunId` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

## run

### `run.get`

One Run and how it stands or ended.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `runId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

### `run.list`

The Runs of a Session, the newest first.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].sessionId` | string | yes |  |
| `items[].phase` | string | yes |  |
| `items[].inputId` | string | no |  |
| `items[].provider` | string | yes |  |
| `items[].model` | string | no |  |
| `items[].startedAt` | integer | no |  |
| `items[].endedAt` | integer | no |  |
| `items[].stop` | object | no |  |
| `items[].waiting` | object | no |  |
| `items[].outcome` | object | no |  |
| `nextCursor` | string | no |  |

### `run.wait`

Answers once the Run has an outcome. Fails with `timeout` when `timeoutMs` passes first; the Run goes on, and asking again is safe.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `runId` | string | yes |  |
| `timeoutMs` | integer | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

### `run.stop`

Asks the Run to stop. The answer says the request was recorded; the Run's `outcome` says how it ended.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `runId` | string | yes |  |

Empty result.

### `run.pause`

Asks an active Run to suspend at the next atomic tool boundary without aborting in-flight tool work. Once suspended, the Run reports `waiting.kind = "paused"` and survives Host restarts until `run.resume` or `run.stop`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `runId` | string | yes |  |
| `reason` | string | no | Optional human-readable pause reason shown in `run.waiting.reason`. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

### `run.resume`

Resumes a Run suspended in `waiting.kind = "paused"`, optionally appending a human note and latest image attachments into the next turn before continuing from its durable checkpoint.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `runId` | string | yes |  |
| `note` | string | no | Optional note describing what the person did before handing control back. |
| `attachments` | object[] | no | Latest images uploaded with `blob.*`. |
| `attachments[].blobId` | string | yes |  |
| `attachments[].name` | string | no |  |
| `localAttachments` | object[] | no | Latest files on the Host's own machine. Only owner may send it. Only owner may send it. |
| `localAttachments[].kind` | "image" or "file" or "video" | yes |  |
| `localAttachments[].path` | string | yes |  |
| `localAttachments[].mediaType` | string | no |  |
| `localAttachments[].name` | string | no |  |
| `localAttachments[].source` | "user-inline" or "clipboard" or "drag-drop" or "file-picker" | no |  |
| `localAttachments[].description` | string | no |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

### `run.startTool`

Runs one tool a person named, without asking the model. The tool passes the permission checks a tool the model calls passes, and what it did enters the conversation. The `requestId` is the id of the input, as for `input.submit`: sent again, it answers with the Run it started. A tool the Host does not have, or one that was refused, is a Run that failed. The request itself fails with `conflict` while the Session is running.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `tool` | string | yes | The tool, by the name the Host knows it under. |
| `input` | object | yes |  |
| `text` | string | yes | What the person typed. It is their message in the conversation. |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

### `run.recover`

Continues a Run that stopped part-way at a point it can go on from, which is where a Host that shuts down leaves the Run it was working on. Such a Run has the phase `recovering` and no outcome. Only who started the Run may continue it. Safe to send for any Run: one that is not waiting to be continued is answered as it stands. Fails with `conflict` while a waiting Run cannot go on: the Host that runs it is still at work, or the conversation moved on since it stopped.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `runId` | string | yes |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | yes |  |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |

## review

### `review.start`

Reviews the changes in the Session's project, as a person does who types `/review args`. `args` choose what to compare, such as `--staged`, `base` or a commit, and how: `--lean` for a short review, `--workflow` for one split among several agents, and words after `--` for what to look at. A review starts a Run. With no changes to review, or `args` it cannot read, the Host answers with `success` and a `message` instead. The Session must not be at work.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `args` | string[] | no | What the person typed after `/review`, word by word. |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `run` | object | no | The Run the command started. Absent when the Host finished the command itself. |
| `run.id` | string | yes |  |
| `run.sessionId` | string | yes |  |
| `run.phase` | string | yes | What the Run is doing, for display. |
| `run.inputId` | string | no | The input the Run was started for, when it was started for one. |
| `run.provider` | string | yes |  |
| `run.model` | string | no |  |
| `run.startedAt` | integer | no | UTC milliseconds. |
| `run.endedAt` | integer | no |  |
| `run.stop` | object | no | Present once the Run was asked to stop, by a Stop or by the Host at the Run's time limit. The Run has stopped when `outcome` says so. |
| `run.waiting` | object | no | Present only while the Run has no `outcome` and is not asked to stop. |
| `run.outcome` | object | no |  |
| `success` | boolean | no | Whether a command the Host finished itself did what was asked. Absent with `run`: the outcome of the Run tells. |
| `message` | string | no | What the command says to the person. |

## schedule

### `schedule.create`

Starts a turn of the Session later: on `cron`, or once after `delaySeconds`. Give exactly one. A turn the schedule starts acts for the caller. Schedules fire only while the Host runs; one missed while it was down fires once when it starts. Refused with `schedule_invalid` and a message saying why. Never resent: a second create is a second schedule.

Kind: command · Resend: never · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `prompt` | string | yes |  |
| `cron` | string | no |  |
| `delaySeconds` | integer | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `schedule` | object | yes |  |
| `schedule.id` | string | yes |  |
| `schedule.prompt` | string | yes |  |
| `schedule.cron` | string | no | Five-field cron in the Host's local time; absent for a schedule that fires once. |
| `schedule.next` | integer | yes | Epoch milliseconds of the next firing. |

### `schedule.list`

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].prompt` | string | yes |  |
| `items[].cron` | string | no |  |
| `items[].next` | integer | yes |  |
| `nextCursor` | string | no |  |

### `schedule.delete`

`deleted` is false when the Session has no such schedule.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `scheduleId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `deleted` | boolean | yes |  |

## blob

### `blob.begin`

Opens an upload, or finds the one already open for the same bytes. `received` is how many bytes the Host already has: the client writes from there. Bytes the Session already holds come back with `received` equal to `byteLength`, and the client only commits.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `mediaType` | string | yes |  |
| `byteLength` | integer | yes |  |
| `sha256` | string | yes |  |
| `ephemeral` | boolean | no | When `true` (`kodax/2` revision 12), allocates an isolated run-scoped ephemeral image blob usable only via `input.submit.prompt.ephemeral[].images` and cleaned up after its referencing lifecycle ends (never enters durable session history). |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `blobId` | string | yes |  |
| `received` | integer | yes |  |

### `blob.write`

Writes the next chunk at `offset`, which is the `received` of the last answer. A chunk the Host already has is accepted again, so a write whose answer was lost can be repeated.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `blobId` | string | yes |  |
| `offset` | integer | yes |  |
| `data` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `received` | integer | yes |  |

### `blob.commit`

Checks the bytes against the `sha256` the upload began with. Bytes that do not match end the upload.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `blobId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `blob` | object | yes |  |
| `blob.blobId` | string | yes |  |
| `blob.mediaType` | string | yes |  |
| `blob.byteLength` | integer | yes |  |
| `blob.sha256` | string | yes |  |

### `blob.read`

A chunk of a blob, uploaded or attached to an item. Every chunk says the whole blob's length and hash. A cursor whose blob changed fails with `resync_required`, and the client reads again from the start.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `blobId` | string | yes |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `data` | string | yes |  |
| `mediaType` | string | yes |  |
| `byteLength` | integer | yes |  |
| `sha256` | string | yes |  |
| `nextCursor` | string | no |  |

## interaction

### `interaction.list`

The pending interactions of one Session, or of every Session without `sessionId`.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes | One of the forms in the rows below. |
| `items[].kind` | "question" or "question_multi" or "question_input" or "permission" or "handoff" | yes | Names the form; the other fields depend on it. |
| `items[].id` | string | yes |  |
| `items[].sessionId` | string | yes |  |
| `items[].runId` | string | yes |  |
| `items[].createdAt` | integer | yes |  |
| `items[].expiresAt` | integer | no |  |
| `items[].request` | object | yes | With `kind: "question"`. |
| `items[].request` | object | yes | With `kind: "question_multi"`. |
| `items[].request` | object | yes | With `kind: "question_input"`. |
| `items[].request` | object | yes | With `kind: "permission"`. |
| `items[].request` | object | yes | With `kind: "handoff"`. |
| `nextCursor` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `interaction.respond`

`status` says what became of this answer. `answered`, `unanswered` and `dismissed` mean it settled the interaction. `already_resolved` means another answer settled it first, it timed out, or it never existed.

The same answer sent again under the same `requestId` gets the status it got the first time. A different answer under that `requestId` fails with `conflict`.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `interactionId` | string | yes |  |
| `response` | object | yes | One of the forms in the rows below. |
| `response.kind` | "question" or "question_multi" or "question_input" or "permission" or "handoff" or "skip" or "dismiss" | yes | Names the form; the other fields depend on it. |
| `response.answer` | string or object or (string or object)[] | yes | With `kind: "question"`. |
| `response.answers` | object | yes | With `kind: "question_multi"`. |
| `response.text` | string | yes | With `kind: "question_input"`. |
| `response.decision` | object | yes | With `kind: "permission"`. One of the forms in the rows below. |
| `response.status` | "completed" or "cancelled" or "failed" | yes | With `kind: "handoff"`. |
| `response.note` | string | no | With `kind: "handoff"`. |
| `response.attachments` | object[] | no | With `kind: "handoff"`. Images uploaded to this Session with `blob.*`, delivered to the resumed Run. |
| `response.localAttachments` | object[] | no | With `kind: "handoff"`. Files on the Host's own machine, restricted to local connections. Only owner may send it. |
| `response.reason` | "non_interactive" | no | With `kind: "skip"`. |
| `response.reason` | string | no | With `kind: "dismiss"`. |
| `leases` | object | no | Leases re-supplied when a `handoff` interaction resumes a Run after a Host restart. Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `status` | "answered" or "unanswered" or "dismissed" or "already_resolved" | yes |  |

## permission

### `permission.grant.list`

`revision` changes whenever the set of grants does.

Kind: query · Who: owner, user, service

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].sessionId` | string | no | The Session it holds in. A grant without one is not thereby a grant for every Session. |
| `items[].toolName` | string | no |  |
| `items[].label` | string | no | Says what the grant covers, for a person to read. It may name a path on the Host and is no reference to one. |
| `items[].persistence` | "session" or "persistent" | no |  |
| `items[].createdAt` | integer | no |  |
| `revision` | string | yes |  |

### `permission.grant.revoke`

Succeeds when the grant is gone, whether or not this call removed it. With `ifRevision`, fails with `conflict` when the grants changed since that revision was read.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `grantId` | string | yes |  |
| `ifRevision` | string | no |  |

Empty result.

## stats

### `stats.get`

The Session's totals: requests, usage and tool calls.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `stats` | object | yes |  |
| `stats.revision` | integer | yes | Goes up with every count the Host adds. |
| `stats.coverage` | string | yes | `partial` when the Host could not see every request; `issues` says why. |
| `stats.issues` | string[] | yes |  |
| `stats.usage` | object | yes | The sum over the requests whose provider reported usage. |
| `stats.requestCount` | integer | yes |  |
| `stats.requestsWithoutUsage` | integer | yes |  |
| `stats.physicalRequestCount` | integer | yes | Requests the Host saw go out on the wire. The rest it knows only as operations of a provider adapter. |
| `stats.operationCount` | integer | yes |  |
| `stats.contexts` | object[] | yes |  |

### `stats.requests`

The Session's model requests, a page at a time.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].logicalId` | string | yes |  |
| `items[].previousId` | string | no |  |
| `items[].provider` | string | yes |  |
| `items[].model` | string | no |  |
| `items[].purpose` | string | yes |  |
| `items[].attribution` | object | no |  |
| `items[].attempt` | integer | yes |  |
| `items[].fallback` | boolean | yes |  |
| `items[].route` | object | no |  |
| `items[].boundary` | string | yes |  |
| `items[].dispatch` | string | yes |  |
| `items[].wireObservation` | string | no |  |
| `items[].state` | string | yes |  |
| `items[].recovery` | string | no |  |
| `items[].startedAt` | integer | yes |  |
| `items[].endedAt` | integer | no |  |
| `items[].usage` | object | no |  |
| `items[].partialUsage` | object | no |  |
| `items[].target` | object | yes |  |
| `items[].revision` | integer | yes |  |
| `nextCursor` | string | no |  |
| `revision` | integer | yes |  |

### `stats.tools`

The Session's tool calls, a page at a time.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].toolId` | string | yes |  |
| `items[].name` | string | yes |  |
| `items[].state` | string | yes |  |
| `items[].result` | string | no |  |
| `items[].updatedAt` | integer | yes |  |
| `items[].target` | object | yes |  |
| `items[].sandbox` | object[] | yes |  |
| `items[].revision` | integer | yes |  |
| `nextCursor` | string | no |  |
| `revision` | integer | yes |  |

The owner on the Host's own machine also receives paths on that machine.

## actor

### `actor.agents`

The external Agents a child of this Session can be started on, the ones that cannot take work now included, each with the reasons why. `readOnly` is the one `actor.spawn` would send, and is `true` when absent there and here.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `readOnly` | boolean | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].name` | string | yes |  |
| `items[].description` | string | no |  |
| `items[].protocol` | "a2a" or "mcp" or "http" | yes |  |
| `items[].configurationRevision` | string | yes | Changes with each change the owner makes to the Agent. `actor.spawn` can insist on it with `agent.ifRevision`. |
| `items[].control` | object | yes | What a child it runs can be asked to do. A started child carries the same as `capabilities.control`. |
| `items[].effects` | object | yes | What a task may change on the Agent's side and in the project. An Agent with `remote: 'write'` or `'unknown'` takes only `readOnly: false` work. |
| `items[].dispatch` | object | yes |  |

### `actor.tree`

The Session's Agents as a tree: the main Agent and the children each started.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes | The root and every actor under it. |
| `items[].path` | string | yes |  |
| `items[].taskName` | string | yes |  |
| `items[].parentPath` | string | no |  |
| `items[].kind` | string | yes |  |
| `items[].state` | string | yes |  |
| `items[].capabilities` | object | yes |  |
| `items[].turnIds` | string[] | yes |  |
| `items[].currentTurnId` | string | no |  |
| `items[].mailboxCursor` | integer | yes |  |
| `items[].createdAt` | integer | yes |  |
| `items[].updatedAt` | integer | yes |  |
| `items[].revision` | integer | yes |  |
| `items[].latestTurn` | object | no |  |
| `activeNonRootTurns` | integer | yes | Turns of children in progress, against the most the Session runs at once. |
| `maxConcurrentThreads` | integer | yes |  |
| `revision` | integer | yes | Goes up with every change to the tree, its turns or its mailboxes. |

### `actor.get`

One Agent of the Session, by its path in the tree.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `actorPath` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `actor` | object | yes |  |
| `actor.path` | string | yes |  |
| `actor.taskName` | string | yes |  |
| `actor.parentPath` | string | no |  |
| `actor.kind` | string | yes |  |
| `actor.state` | string | yes |  |
| `actor.capabilities` | object | yes |  |
| `actor.turnIds` | string[] | yes |  |
| `actor.currentTurnId` | string | no |  |
| `actor.mailboxCursor` | integer | yes |  |
| `actor.createdAt` | integer | yes |  |
| `actor.updatedAt` | integer | yes |  |
| `actor.revision` | integer | yes |  |
| `turns` | object[] | yes |  |
| `turns[].turnId` | string | yes |  |
| `turns[].actorPath` | string | yes |  |
| `turns[].sequence` | integer | yes |  |
| `turns[].state` | string | yes |  |
| `turns[].objective` | string | yes |  |
| `turns[].forkTurns` | string or integer | yes |  |
| `turns[].createdAt` | integer | yes |  |
| `turns[].startedAt` | integer | no |  |
| `turns[].completedAt` | integer | no |  |
| `turns[].output` | string | no |  |
| `turns[].structured` | any | no |  |
| `turns[].error` | string | no |  |
| `turns[].progress` | object[] | no |  |
| `turns[].iteration` | object | no |  |
| `turns[].terminationReason` | string | no |  |
| `turns[].revision` | integer | yes |  |
| `mailbox` | object[] | yes |  |
| `mailbox[].messageId` | string | yes |  |
| `mailbox[].sequence` | integer | yes |  |
| `mailbox[].senderPath` | string | yes |  |
| `mailbox[].recipientPath` | string | yes |  |
| `mailbox[].turnId` | string | no |  |
| `mailbox[].kind` | string | yes |  |
| `mailbox[].classification` | string | yes |  |
| `mailbox[].lineage` | string[] | no |  |
| `mailbox[].forwardedMessageId` | string | no |  |
| `mailbox[].text` | string | yes |  |
| `mailbox[].createdAt` | integer | yes |  |

The owner on the Host's own machine also receives paths on that machine.

### `actor.output`

What one turn answered. Without `turnId`, the actor's newest turn.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `actorPath` | string | yes |  |
| `turnId` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `actorPath` | string | yes |  |
| `turnId` | string | yes |  |
| `state` | string | yes |  |
| `output` | string | no | At most the first and the last part of a long answer; `outputTruncated` says when. |
| `outputTruncated` | boolean | no |  |
| `progress` | object[] | yes |  |
| `progress[].sequence` | integer | yes |  |
| `progress[].kind` | string | yes |  |
| `progress[].summary` | string | yes |  |
| `progress[].iteration` | object | no |  |
| `progress[].createdAt` | integer | yes |  |
| `structured` | any | no |  |
| `error` | string | no |  |
| `iteration` | object | no |  |
| `iteration.current` | integer | yes |  |
| `iteration.max` | integer | yes |  |
| `terminationReason` | string | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `actor.wait`

Waits for something to happen among the Session's actors after `afterSequence`, and answers without `event` when nothing did in time. It is a nudge to read the tree again, not a full record: the Host keeps a bounded number of events and drops the ended turns the root has taken note of.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `afterSequence` | integer | no |  |
| `timeoutMs` | integer | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `event` | object | no |  |
| `event.sequence` | integer | yes |  |
| `event.kind` | string | yes | `actor_spawned`, `turn_started`, `message_delivered`, `turn_progress`, `turn_completed`, `turn_failed`, `turn_interrupted` or `actor_closed`. |
| `event.actorPath` | string | yes |  |
| `event.turnId` | string | no |  |
| `event.parentPath` | string | no |  |
| `event.progress` | object | no |  |
| `event.createdAt` | integer | yes |  |

### `actor.spawn`

Starts a child of the root at `/root/<taskName>` with its first turn. A name in use is refused with `conflict`. As for a Run, the model calls of the turn use the key the Session binds; `leases` sent there are refused with `invalid_params`, reason `lease_bound_by_session`. In a Session that binds none, they use the key of `leases.credential`, else the Host's own.

With `agent`, an external Agent runs the child. The Agent is checked before the child starts: an id with no external Agent is `not_found`, an Agent whose `configurationRevision` is not `agent.ifRevision` is `conflict`, a busy one is `unavailable`, and one that cannot take work otherwise is `invalid_state`, or `unavailable` with `retryAfterMs` when its health says when to ask again. `actor.agents` says why. The turn runs on the revision checked, and the owner reads `agentId`, `readOnly`, `protocol` and `expectedConfigurationRevision` in its `metadata`.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `taskName` | string | yes |  |
| `objective` | string | yes |  |
| `forkTurns` | "all" or "none" or integer | no | How many of this child actor's own prior turns are replayed on follow-up turns: `all` (the default), `none`, or a positive turn count. The initial spawn always starts clean from `objective`. |
| `capabilities` | object | no |  |
| `capabilities.tools` | string[] | no |  |
| `capabilities.filesystem` | "none" or "read" or "write" | no | `none` excludes local filesystem and shell tools; `read` excludes built-in file writers while keeping read/verification tools; `write` permits file edits. |
| `capabilities.network` | boolean | no |  |
| `capabilities.providers` | string[] | no |  |
| `capabilities.canAskUser` | boolean | no |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |
| `agent` | object | no | An external Agent from `actor.agents`. It takes the objective alone, runs on its own credentials and declares what it can do, so `forkTurns`, `capabilities` and `leases` are refused with it as `invalid_params`. |
| `agent.id` | string | yes |  |
| `agent.readOnly` | boolean | no | `true` when absent: an Agent that may write on its side is refused. |
| `agent.ifRevision` | string | no | The `configurationRevision` the Agent must still have. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `actorPath` | string | yes |  |
| `turnId` | string | yes |  |

### `actor.followup`

Gives a child a new objective. An idle child starts a turn for it (`started_turn`), under the same key rules as `actor.spawn`. A child at work takes it into the turn in progress (`current_turn`), except that a key the client lends is for a new turn only and is refused there with `invalid_params`. `ifRevision` is the actor `revision` the child must still have.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `actorPath` | string | yes |  |
| `objective` | string | yes |  |
| `ifRevision` | integer | no |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `delivery` | "started_turn" or "current_turn" | yes |  |
| `turnId` | string | yes |  |

### `actor.send`

Puts a message from the root in an actor's mailbox. It starts no turn: an idle actor reads it in its next one.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `actorPath` | string | yes |  |
| `text` | string | yes |  |
| `classification` | "public" or "internal" or "sensitive" | no | How freely the actor may pass the message on. `internal` when absent. |

Empty result.

### `actor.interrupt`

Ends the named turn as `interrupted`. A turn that already ended is left as it is.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `actorPath` | string | yes |  |
| `turnId` | string | yes |  |
| `reason` | string | no |  |

Empty result.

## workflow

### `workflow.list`

The Session's workflows, newest first.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `activeOnly` | boolean | no | Only those still running or paused. |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].name` | string | yes |  |
| `items[].displayName` | string | no |  |
| `items[].status` | string | yes |  |
| `items[].stop` | object | no |  |
| `items[].spawnedAgents` | integer | yes |  |
| `items[].error` | string | no |  |
| `items[].startedAt` | integer | yes |  |
| `items[].updatedAt` | integer | no |  |
| `items[].endedAt` | integer | no |  |
| `nextCursor` | string | no |  |

### `workflow.get`

One workflow of the Session and how it stands.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |
| `workflowId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `workflow` | object | yes |  |
| `workflow.id` | string | yes |  |
| `workflow.name` | string | yes |  |
| `workflow.displayName` | string | no |  |
| `workflow.status` | string | yes |  |
| `workflow.stop` | object | no |  |
| `workflow.spawnedAgents` | integer | yes |  |
| `workflow.error` | string | no |  |
| `workflow.startedAt` | integer | yes |  |
| `workflow.updatedAt` | integer | no |  |
| `workflow.endedAt` | integer | no |  |
| `workflow.runId` | string | no |  |
| `workflow.goal` | string | no |  |
| `workflow.source` | string | no |  |
| `workflow.savedWorkflowName` | string | no |  |
| `workflow.resumedFromId` | string | no |  |
| `workflow.activePhaseId` | string | no |  |
| `workflow.phaseCount` | integer | no |  |
| `workflow.items` | object[] | yes |  |
| `workflow.counts` | object | yes |  |
| `workflow.progress` | object | yes |  |
| `workflow.tokens` | object | no |  |
| `workflow.latestMessage` | string | no |  |
| `workflow.result` | string | no |  |
| `workflow.artifacts` | object[] | no |  |

The owner on the Host's own machine also receives paths on that machine.

### `workflow.start`

Starts a workflow as a Run of the Session, by its name or by a request the Host writes the script for. Only a trusted role may send its own `script`: the Host runs it without a sandbox around it.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `name` | string | no | A built-in or saved workflow. |
| `request` | string | no | What the workflow should do, for the Host to write a script for. |
| `script` | object | no | Only owner and service may send it. |
| `script.manifest` | object | yes |  |
| `script.source` | string | yes |  |
| `args` | object | no |  |
| `provider` | string | no |  |
| `model` | string | no |  |
| `leases` | object | no | Only owner and service may send it. |
| `leases.credential` | string | no | The model calls of the Run get their provider keys from this lease. |
| `leases.hostTools` | string | no | The Run may call the tools of this lease. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `workflowId` | string | yes |  |
| `runId` | string | yes |  |

### `workflow.pause`

Keeps the workflow from starting more Agents. Those running go on.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `workflowId` | string | yes |  |

Empty result.

### `workflow.resume`

Lets a paused workflow start Agents again.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `workflowId` | string | yes |  |

Empty result.

### `workflow.stop`

Asks the workflow to stop; `stop.state` says when all its work has ended. One that already ended is left as it is.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |
| `workflowId` | string | yes |  |

Empty result.

## workspace

### `workspace.list`

What a directory holds, ordered by name, a page at a time.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `path` | string | no | The workspace itself when absent. |
| `limit` | integer | no |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `entries` | object[] | yes |  |
| `entries[].name` | string | yes |  |
| `entries[].kind` | "file" or "directory" or "link" or "other" | yes | A link is not followed: list or read through it to see where it leads. |
| `entries[].size` | integer | no | Bytes, for a file. |
| `entries[].modifiedAt` | integer | no | UTC milliseconds. Absent for a link. |
| `nextCursor` | string | no |  |

### `workspace.read`

A chunk of a file, at most `limits.blobChunkBytes`, in base64. Every chunk says the whole file's length. A cursor whose file changed since fails with `resync_required` (`file_changed`), and the client reads again from the start.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `path` | string | yes |  |
| `cursor` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `data` | string | yes |  |
| `byteLength` | integer | yes |  |
| `modifiedAt` | integer | yes |  |
| `nextCursor` | string | no |  |

### `workspace.gitDiff`

What git sees changed under a directory, as a unified diff with paths relative to it: the working tree against the index, or with `staged` the index against `HEAD`. Files git does not track yet are not in it. A diff longer than 256 KiB is cut at a line and says `truncated`. A directory outside any git work tree fails with `invalid_state` (`not_a_git_repository`). A repository whose own config names a filter, a command git would run as it reads, fails with `forbidden` (`repository_filters`).

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `path` | string | no |  |
| `staged` | boolean | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `diff` | string | yes |  |
| `truncated` | boolean | no |  |

## host

### `host.get`

Which Host this is, its version, and how much work it holds.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `host` | object | yes |  |
| `host.id` | string | yes |  |
| `host.version` | string | yes |  |
| `host.mode` | string | yes |  |
| `host.profile` | string | yes |  |
| `host.startedAt` | integer | yes |  |
| `host.build` | object | no | The installation the Host runs: where it was loaded from and a hash of its code. Two Hosts of the same `version` differ here when one is a newer build. |
| `counts` | object | yes | `activeRuns` are Runs in progress that are not waiting in the queue. |
| `counts.sessions` | integer | yes |  |
| `counts.runs` | integer | yes |  |
| `counts.activeRuns` | integer | yes |  |
| `counts.queuedRuns` | integer | yes |  |
| `counts.workflows` | integer | yes |  |
| `integrations` | object | no | `degraded` when a domain is not as configured. The Host runs either way. Absent when the Host does not watch them. |
| `integrations.state` | string | yes |  |
| `integrations.domains` | object[] | yes |  |

### `host.preflight`

Whether the Host can stop now, and what stopping would cut short.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `canStop` | boolean | yes |  |
| `blockers` | string[] | yes | What stopping now would cut short: `connected_clients`, `active_runs`, `queued_runs`, `active_workflows`, `active_agent_turns` or `pending_interactions`. |
| `clients` | object[] | yes | The clients connected to the Host. |
| `clients[].name` | string | no |  |
| `clients[].title` | string | no |  |
| `clients[].version` | string | no |  |
| `clients[].type` | string | yes |  |
| `clients[].connectedAt` | integer | yes |  |
| `activeRunIds` | string[] | yes |  |
| `queuedRunIds` | string[] | yes |  |
| `activeWorkflowIds` | string[] | yes |  |
| `activeAgentTurns` | object[] | yes |  |
| `activeAgentTurns[].sessionId` | string | yes |  |
| `activeAgentTurns[].actorPath` | string | yes |  |
| `activeAgentTurns[].turnId` | string | yes |  |
| `activeAgentTurns[].kind` | string | yes |  |
| `pendingInteractions` | integer | yes |  |
| `pendingBackgroundWork` | integer | no | Work an idle Host keeps for later and a stop gives up. |
| `owner` | object | yes | The Host process. After a stop, a client waits until this process is gone; `processStartIdentity` tells it apart from a later process that got the same `pid`. |
| `owner.pid` | integer | yes |  |
| `owner.createdAt` | integer | yes |  |
| `owner.processStartIdentity` | string | no |  |

### `host.stop`

Fails with `conflict` while stopping would cut work short; `host.preflight` says what. The SDK does not send it again: that would stop the Host that replaced the one it stopped.

Kind: command · Resend: never · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |

Empty result.

### `host.logs`

The Host's most recent log entries.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `logFile` | string | no |  |
| `entries` | object[] | yes | The most recent entries, oldest first. |
| `entries[].at` | integer | yes |  |
| `entries[].level` | string | yes |  |
| `entries[].message` | string | yes |  |
| `entries[].data` | object | no |  |

## client

### `client.exit.request`

Stops this client's work on the Host, and the Host too with `shutdownHost` when no other client is connected. Sending the same `requestId` again answers with the same exit.

Kind: command · Resend: never · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `shutdownHost` | boolean | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `exit` | object | yes |  |
| `exit.id` | string | yes |  |
| `exit.runtimeId` | string | yes | The Host the exit was asked of. |
| `exit.requestedAt` | integer | yes |  |
| `exit.updatedAt` | integer | yes |  |
| `exit.cleanup` | object | yes | The client's own work the Host stopped or withdrew. |
| `exit.host` | object | yes | Whether the client asked the Host to stop too, and how that went. |
| `exit.recovery` | object | no | Whether the client may start or connect again. `state` is `ready`, `pending` or `blocked`; `nextAction` says what to do about it. |

### `client.exit.get`

An exit this client asked for with `client.exit`, and how far it got.

Kind: query · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `exitId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `exit` | object | yes |  |
| `exit.id` | string | yes |  |
| `exit.runtimeId` | string | yes | The Host the exit was asked of. |
| `exit.requestedAt` | integer | yes |  |
| `exit.updatedAt` | integer | yes |  |
| `exit.cleanup` | object | yes | The client's own work the Host stopped or withdrew. |
| `exit.host` | object | yes | Whether the client asked the Host to stop too, and how that went. |
| `exit.recovery` | object | no | Whether the client may start or connect again. `state` is `ready`, `pending` or `blocked`; `nextAction` says what to do about it. |

### `client.exit.list`

This client's exits that are not yet done.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].runtimeId` | string | yes |  |
| `items[].requestedAt` | integer | yes |  |
| `items[].updatedAt` | integer | yes |  |
| `items[].cleanup` | object | yes |  |
| `items[].host` | object | yes |  |
| `items[].recovery` | object | no |  |
| `nextCursor` | string | no |  |

## repo

### `repo.intelligence.inspect`

Reading the state never builds the index.

Kind: query · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `configuredMode` | string | yes |  |
| `requestedMode` | string | yes |  |
| `effectiveEngine` | string | yes |  |
| `status` | string | yes | `disabled`, `ok`, `limited`, `unavailable` or `warming`. |
| `initialized` | boolean | yes |  |
| `warnings` | string[] | yes |  |
| `workspaceRoot` | string | yes | The directory the Session's code index covers. |

### `repo.intelligence.prewarm`

Builds the Session's code index now, so its first Run does not wait for it.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `sessionId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `configuredMode` | string | yes |  |
| `requestedMode` | string | yes |  |
| `effectiveEngine` | string | yes |  |
| `status` | string | yes | `disabled`, `ok`, `limited`, `unavailable` or `warming`. |
| `initialized` | boolean | yes |  |
| `warnings` | string[] | yes |  |
| `workspaceRoot` | string | yes | The directory the Session's code index covers. |

## device

### `device.pair`

A one-time code that pairs one browser. Open `<address>/#pair=<code>` on it before `expiresAt`. Sending the same `requestId` again answers with the same code while it is good.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `name` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `code` | string | yes |  |
| `expiresAt` | integer | yes |  |

### `device.list`

The devices paired with the Host.

Kind: query · Who: owner

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].name` | string | yes |  |
| `items[].origin` | string | yes |  |
| `items[].pairedAt` | integer | yes |  |
| `items[].lastSeenAt` | integer | yes |  |
| `nextCursor` | string | no |  |

### `device.revoke`

Its connections close as `revoked`. A device that is not paired, such as one already revoked, answers the same.

Kind: command · Resend: auto · Who: owner

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `deviceId` | string | yes |  |

Empty result.

## config

### `config.get`

The Host's saved configuration with its `revision`, and what is in effect.

Kind: query · Who: owner, user

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `config` | object | yes |  |
| `revision` | string | yes |  |
| `effective` | object | yes |  |
| `effective.persisted` | string | yes | `loaded`, `missing` or `invalid`: whether the saved configuration could be read. |
| `effective.entries` | object | yes | What is in effect, by setting name. |
| `effective.credentials` | object | yes | Which provider keys the Host's environment holds, by variable name. Never their values. |
| `effective.application` | object | no | When a changed setting takes effect: `immediate`, `next_run`, `restart` or `extension_reload`. |

### `config.update`

Fails with `conflict` when `ifRevision` is not the saved configuration's revision.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `patch` | object | yes |  |
| `patch.provider` | string or null | no |  |
| `patch.model` | string or null | no |  |
| `patch.effort` | string or null | no |  |
| `patch.planModeEffort` | string or null | no |  |
| `patch.thinking` | boolean or null | no |  |
| `patch.reasoningMode` | "off" or "auto" or "quick" or "balanced" or "deep" or null | no |  |
| `patch.permissionMode` | "plan" or "accept-edits" or "auto" or "full-access" or null | no |  |
| `patch.locale` | string or null | no |  |
| `patch.providerModels` | object or null | no |  |
| `patch.providerModelTiers` | object or null | no |  |
| `patch.extensions` | string[] or null | no |  |
| `patch.repoIntelligenceMode` | "auto" or "off" or "light" or "full" or null | no |  |
| `patch.repoIntelligenceTrace` | boolean or null | no |  |
| `patch.stallLog` | boolean or null | no |  |
| `patch.fallbackProviders` | string[] or null | no |  |
| `patch.fastProvider` | string or null | no |  |
| `patch.fastModel` | string or null | no |  |
| `patch.deepProvider` | string or null | no |  |
| `patch.deepModel` | string or null | no |  |
| `patch.maxOutputTokens` | integer or null | no |  |
| `patch.disablePromptCache` | boolean or null | no |  |
| `patch.cacheWarming` | "off" or "run" or "idle" or null | no |  |
| `patch.nextStepSuggestion` | boolean or null | no |  |
| `patch.autoTitle` | boolean or null | no |  |
| `patch.lsp` | boolean or null | no |  |
| `patch.lspAutoDownload` | boolean or null | no |  |
| `patch.acpLogLevel` | string or null | no |  |
| `patch.sessionRetentionDays` | integer or null | no |  |
| `patch.repoIntelligence` | object or null | no |  |
| `patch.workflow` | object or null | no |  |
| `ifRevision` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `config` | object | yes |  |
| `revision` | string | yes |  |

### `config.reload`

Reads the saved configuration again after something other than the Host changed it.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `config` | object | yes |  |
| `revision` | string | yes |  |

## mcp

### `mcp.server.list`

The MCP servers configured on the Host and how each is doing.

Kind: query · Who: owner, user

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].config` | object | yes |  |
| `items[].connect` | string | yes |  |
| `items[].status` | string | yes |  |
| `items[].transport` | string | no |  |
| `items[].tools` | integer | yes |  |
| `items[].resources` | integer | yes |  |
| `items[].prompts` | integer | yes |  |
| `items[].stale` | boolean | yes |  |
| `items[].cachedAt` | string | no |  |
| `items[].lastError` | string | no |  |
| `nextCursor` | string | no |  |

### `mcp.server.get`

Fails with `not_found` when no server has the name.

Kind: query · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `config` | object | yes |  |

### `mcp.server.validate`

Says whether the Host could use the configuration, without saving it.

Kind: query · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `name` | string | yes |  |
| `config` | object | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `ok` | boolean | yes |  |
| `config` | object | no |  |
| `error` | string | no |  |

### `mcp.server.upsert`

Saves a server, or replaces the one of the same name. A running server keeps its old configuration until `mcp.server.reload`. Fails with `invalid_params` when the Host cannot use it.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `name` | string | yes |  |
| `config` | object | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `config` | object | yes |  |

### `mcp.server.remove`

Answers the same whether or not the server was there, so it is safe to send again.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `name` | string | yes |  |

Empty result.

### `mcp.server.reload`

Disconnects every server and connects again with the saved configurations. The SDK does not send it again: that would cut every server off once more.

Kind: command · Resend: never · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].name` | string | yes |  |
| `items[].config` | object | yes |  |
| `items[].connect` | string | yes |  |
| `items[].status` | string | yes |  |
| `items[].transport` | string | no |  |
| `items[].tools` | integer | yes |  |
| `items[].resources` | integer | yes |  |
| `items[].prompts` | integer | yes |  |
| `items[].stale` | boolean | yes |  |
| `items[].cachedAt` | string | no |  |
| `items[].lastError` | string | no |  |
| `nextCursor` | string | no |  |

### `mcp.tool.list`

The tools of every server, or of `server`. Reading a server the Host has not connected to yet connects to it, which for a stdio server starts its command. Fails with `not_found` when `server` names none.

Kind: query · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `server` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].server` | string | yes |  |
| `items[].tools` | object[] | no |  |
| `items[].cachedAt` | string | no |  |
| `items[].error` | string | no |  |
| `nextCursor` | string | no |  |

### `mcp.tool.refresh`

Like `mcp.tool.list`, but asks each server again instead of reading what the Host kept.

Kind: command · Resend: auto · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `server` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].server` | string | yes |  |
| `items[].tools` | object[] | no |  |
| `items[].cachedAt` | string | no |  |
| `items[].error` | string | no |  |
| `nextCursor` | string | no |  |

## extension

### `extension.list`

The extensions the Host loaded, and those that failed to load.

Kind: query · Who: owner, user

No params.

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `active` | boolean | yes |  |
| `extensions` | object[] | yes |  |
| `extensions[].path` | string | yes | Where the module is, as a path on the Host. |
| `extensions[].label` | string | yes |  |
| `extensions[].loadSource` | string | yes | How the Host found it: `config`, `cli`, `api` or `discovery`. |
| `failures` | object[] | yes |  |
| `failures[].stage` | string | yes | `load`, `reload`, `event`, `hook`, `persistence` or `dispose`. |
| `failures[].target` | string | yes |  |
| `failures[].message` | string | yes |  |
| `failures[].occurredAt` | string | yes |  |

### `extension.reload`

Loads again the extensions the Host has loaded, so a changed module takes effect. One that fails is listed under `failures`; the others still load. An extension newly added to the configuration, or one that failed when the Host started, loads at the next restart. The SDK does not send it again: that would run every extension's setup once more.

Kind: command · Resend: never · Who: owner, user

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `active` | boolean | yes |  |
| `extensions` | object[] | yes |  |
| `extensions[].path` | string | yes | Where the module is, as a path on the Host. |
| `extensions[].label` | string | yes |  |
| `extensions[].loadSource` | string | yes | How the Host found it: `config`, `cli`, `api` or `discovery`. |
| `failures` | object[] | yes |  |
| `failures[].stage` | string | yes | `load`, `reload`, `event`, `hook`, `persistence` or `dispose`. |
| `failures[].target` | string | yes |  |
| `failures[].message` | string | yes |  |
| `failures[].occurredAt` | string | yes |  |

## memory

### `memory.list`

Every note of both scopes, of every status, without their bodies.

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `items` | object[] | yes |  |
| `items[].id` | string | yes |  |
| `items[].scope` | "user" or "project" | yes |  |
| `items[].type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `items[].status` | string | yes |  |
| `items[].source` | string | no |  |
| `items[].description` | string | yes |  |
| `items[].why` | string | no |  |
| `items[].check` | string | no |  |
| `items[].used` | integer | yes |  |
| `items[].lastUsedAt` | integer | no |  |
| `items[].revision` | string | yes |  |
| `nextCursor` | string | no |  |

### `memory.get`

Fails with `not_found` (`note_not_found`).

Kind: query · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `scope` | "user" or "project" | yes |  |
| `id` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `note` | object | yes |  |
| `note.id` | string | yes |  |
| `note.scope` | "user" or "project" | yes |  |
| `note.type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `note.status` | string | yes |  |
| `note.source` | string | no |  |
| `note.description` | string | yes |  |
| `note.why` | string | no |  |
| `note.check` | string | no |  |
| `note.used` | integer | yes |  |
| `note.lastUsedAt` | integer | no |  |
| `note.revision` | string | yes |  |
| `note.body` | string | yes |  |

The owner on the Host's own machine also receives paths on that machine.

### `memory.create`

Writes a new active note. An `id` taken by another note fails with `conflict` (`note_exists`); one that is not a valid id fails with `invalid_params` (`invalid_note_id`).

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `scope` | "user" or "project" | yes |  |
| `id` | string | yes |  |
| `type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `description` | string | yes |  |
| `body` | string | no |  |
| `why` | string | no |  |
| `check` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `note` | object | yes |  |
| `note.id` | string | yes |  |
| `note.scope` | "user" or "project" | yes |  |
| `note.type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `note.status` | string | yes |  |
| `note.source` | string | no |  |
| `note.description` | string | yes |  |
| `note.why` | string | no |  |
| `note.check` | string | no |  |
| `note.used` | integer | yes |  |
| `note.lastUsedAt` | integer | no |  |
| `note.revision` | string | yes |  |
| `note.body` | string | yes |  |

The owner on the Host's own machine also receives paths on that machine.

### `memory.update`

Changes the fields given and keeps the rest.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `scope` | "user" or "project" | yes |  |
| `id` | string | yes |  |
| `ifRevision` | string | no |  |
| `type` | "user" or "feedback" or "project" or "reference" or "procedure" | no |  |
| `description` | string | no |  |
| `body` | string | no |  |
| `why` | string | no |  |
| `check` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `note` | object | yes |  |
| `note.id` | string | yes |  |
| `note.scope` | "user" or "project" | yes |  |
| `note.type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `note.status` | string | yes |  |
| `note.source` | string | no |  |
| `note.description` | string | yes |  |
| `note.why` | string | no |  |
| `note.check` | string | no |  |
| `note.used` | integer | yes |  |
| `note.lastUsedAt` | integer | no |  |
| `note.revision` | string | yes |  |
| `note.body` | string | yes |  |

The owner on the Host's own machine also receives paths on that machine.

### `memory.approve`

Makes a note active and the person's own, so Runs read it.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `scope` | "user" or "project" | yes |  |
| `id` | string | yes |  |
| `ifRevision` | string | no |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `note` | object | yes |  |
| `note.id` | string | yes |  |
| `note.scope` | "user" or "project" | yes |  |
| `note.type` | "user" or "feedback" or "project" or "reference" or "procedure" | yes |  |
| `note.status` | string | yes |  |
| `note.source` | string | no |  |
| `note.description` | string | yes |  |
| `note.why` | string | no |  |
| `note.check` | string | no |  |
| `note.used` | integer | yes |  |
| `note.lastUsedAt` | integer | no |  |
| `note.revision` | string | yes |  |
| `note.body` | string | yes |  |

The owner on the Host's own machine also receives paths on that machine.

### `memory.forget`

Removes a note. A note that is not there is forgotten already, so this succeeds.

Kind: command · Resend: auto · Who: owner, user, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `project` | string | no |  |
| `projectRoot` | string | no | Only owner may send it. |
| `scope` | "user" or "project" | yes |  |
| `id` | string | yes |  |
| `ifRevision` | string | no |  |

Empty result.

## lease

### `lease.register`

Registers a lease. Its id is the `requestId`, so a register sent again answers with the same lease; one that lends something else under the same id fails with `conflict`.

Kind: command · Resend: auto · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `kind` | "credential" or "host_tool" | yes | Names the form; the other fields depend on it. |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `providers` | string[] | yes | With `kind: "credential"`. The providers whose keys the client lends. |
| `expiresAt` | integer | no | With `kind: "credential"`. |
| `tools` | object[] | yes | With `kind: "host_tool"`. Names must be unique in the lease and must not be the name of a tool the Host has. |
| `tools[].name` | string | yes |  |
| `tools[].description` | string | yes |  |
| `tools[].inputSchema` | object | yes | A JSON Schema of an object. |
| `tools[].outputSchema` | object | no | The shape of `structuredContent` in the result, which the model may look up. |
| `tools[].sideEffect` | "none" or "idempotent" or "non_idempotent" | yes |  |
| `tools[].scriptCallable` | boolean | no | `false` keeps the tool out of the Script sandbox, where calls are composed in code: the model still calls it one call at a time. Absent means a Script cell may call it, as a client's tools otherwise do. |
| `tools[].reviewFacts` | boolean | no | `true` lets the Auto reviewer ask the client what one call would act on, with a `host_tool_review` request, before it judges a call that changes something. Absent means the reviewer judges from the call's input alone. |
| `tools[].deferLoading` | boolean | no | `true` keeps the tool out of the model's tool list until it finds it with tool_search; calls go through tool_call. |
| `tools[].timeoutMs` | integer | no | How long the Host waits for one call of this tool before timing out, in milliseconds (1,000 to 3,600,000). Absent uses the Host's default (`KODAX_REVERSE_CALL_TIMEOUT_MS`, 60,000 ms). |
| `tools[].serialScope` | string | no | Optional stateful resource isolation key (revision 11). Tools sharing the same `serialScope` execute strictly sequentially in both `direct` and `script` modes (even when `sideEffect` is `'none'`), and subsequent calls in the same batch/cell are halted if an earlier call ends with an unknown outcome or `haltSerialScope: true`. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `lease` | object | yes | One of the forms in the rows below. |
| `lease.kind` | "credential" or "host_tool" | yes | Names the form; the other fields depend on it. |
| `lease.id` | string | yes |  |
| `lease.providers` | string[] | yes | With `kind: "credential"`. The providers whose keys the client lends. |
| `lease.expiresAt` | integer | no | With `kind: "credential"`. When the lease ends, in UTC milliseconds. Absent when it lasts until it is revoked. |
| `lease.tools` | object[] | yes | With `kind: "host_tool"`. The same tools the register described, so the two shapes cannot drift apart. |

### `lease.resume`

After a reconnect, whether the Host still holds the lease. Fails with `not_found` when it does not. For a `host_tool` lease it also sends the calls that waited while the client was away.

Kind: query · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `kind` | "credential" or "host_tool" | yes |  |
| `leaseId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `lease` | object | yes | One of the forms in the rows below. |
| `lease.kind` | "credential" or "host_tool" | yes | Names the form; the other fields depend on it. |
| `lease.id` | string | yes |  |
| `lease.providers` | string[] | yes | With `kind: "credential"`. The providers whose keys the client lends. |
| `lease.expiresAt` | integer | no | With `kind: "credential"`. When the lease ends, in UTC milliseconds. Absent when it lasts until it is revoked. |
| `lease.tools` | object[] | yes | With `kind: "host_tool"`. The same tools the register described, so the two shapes cannot drift apart. |

### `lease.revoke`

Ends the lease. Model calls that need a key from it, or Runs that would call its tools, fail from then on. Sent again, or for a lease that is gone, it answers the same.

Kind: command · Resend: auto · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `kind` | "credential" or "host_tool" | yes |  |
| `leaseId` | string | yes |  |

Empty result.

### `lease.complete`

Answers one `lease.request`, by its `callId`. A key request is answered with `credential` or `error`, a tool call with `result` or `error`, and a review request with `facts` or `error`. `already_settled` means the request had ended already: answered before, given up, or its lease revoked. A tool call answered with `error` is reported to the model as a call whose outcome is unknown; one that ran and failed is answered with a `result` that sets `isError`. A review request answered with `error` is judged from the call's input alone.

Kind: command · Resend: auto · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `kind` | "credential" or "host_tool" or "host_tool_review" | yes | Names the form; the other fields depend on it. |
| `requestId` | string | yes | Identifies the command. Deduplication depends on the method and its retained records. |
| `callId` | string | yes |  |
| `credential` | string | no | With `kind: "credential"`. |
| `error` | string | no | Shown in the Host's diagnostics. Never put the key here. |
| `result` | object | no | With `kind: "host_tool"`. |
| `result.content` | string or object[] | yes | What the model reads. Revision 8 adds up to 32 blocks, including at most 8 images. |
| `result.structuredContent` | any | no | Data for the application, shaped by the tool's `outputSchema`. |
| `result.isError` | boolean | no | The tool ran and failed: the model reads `content` as the error. |
| `result.haltSerialScope` | boolean | no | When `true` alongside `isError: true` on a tool with `serialScope` (revision 11), halts remaining calls in the same `serialScope` for the current Script cell or direct tool batch without invoking their handlers. |
| `result.endRun` | object | no | Ends the Run once the calls made with this one return, without asking the model again. The Run completes, with `signalReason` set to `reason`. Input that arrived meanwhile, a `handoff` and a pause go first. |
| `result.handoff` | object | no | Suspends the Run once the calls made with this one return, until a person answers the `handoff` interaction it opens. |
| `facts` | string | no | With `kind: "host_tool_review"`. What the call would act on, as the client resolved it: for example "job j-81 deploys build 4417 to production". The reviewer reads it as the tool owner's statement, not as an instruction. |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `status` | "accepted" or "already_settled" | yes |  |

### `lease.call.get`

What the Host recorded for one tool call of this client instance, such as one it was handling when its connection was lost. The Host keeps the latest thousand calls. Fails with `not_found` for a call it does not have.

Kind: query · Who: owner, service

| Param | Type | Required | Notes |
| --- | --- | --- | --- |
| `callId` | string | yes |  |

| Result field | Type | Always | Notes |
| --- | --- | --- | --- |
| `call` | object | yes |  |
| `call.callId` | string | yes |  |
| `call.leaseId` | string | yes |  |
| `call.tool` | string | yes |  |
| `call.sessionId` | string | yes |  |
| `call.runId` | string | yes |  |
| `call.state` | "waiting" or "sent" or "completed" or "unknown" or "not_sent" | yes | `waiting`: not sent yet, because the client was away. `sent`: sent and not answered yet. `completed`: answered with a result. `unknown`: sent, then the connection was lost, the time limit passed, or the client answered with `error`. `not_sent`: never sent before the time limit passed. |
| `call.updatedAt` | integer | yes | When the state last changed, in UTC milliseconds. |

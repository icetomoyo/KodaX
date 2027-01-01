# Implementing a KodaX Host protocol v2 client

These rules apply to `kodax/2` revision 13. For integration choices see the
[SDK overview](overview.md). For a TypeScript implementation see the
[Host client guide](host-client.md). The generated
[method reference](host-protocol-reference.md) lists the request and reply fields.

## Pin the contract and run the fixtures

Use both files from one package version or one
[GitHub Release tag](https://github.com/icetomoyo/KodaX/releases).
Verify each download with its `.sha256` file or the release `SHA256SUMS`.

| npm export | Release asset |
|---|---|
| `@kodax-ai/kodax/protocol/contract.json` | `kodax-host-protocol-v2-rev13.contract.json` |
| `@kodax-ai/kodax/protocol/conformance.json` | `kodax-host-protocol-v2-rev13.conformance.json` |

Read the contract as a directory of JSON Schema 2020-12 fragments.
`contractFormat` versions this directory independently of the wire revision.
Check that `protocol` and `revision` match across the two files. Run each row
in the four fixture arrays independently and compare with `expected`.

- `codec` contains raw frame strings, including broken JSON. Compare the
  envelope kind and the indicated id, error code or decoded error fields.
- `viewSync` tests either a position (`current`, `patch`) or an atomic
  operation list (`view`, `ops`). Use a generic view, preserve the original,
  and compare the complete result, including unknown keys.
- `closeCodes` maps each numeric code to an action and a client error.
- `wireSamples` contains decoded frames. Check the envelope first. Select
  the schema by method or by `responseTo` for a success. Check request
  parameters strictly and decode Host outputs tolerantly. `reject` means
  Host Zod validation failed, including checks absent from the generated
  JSON Schema: retention checks and `prompt.ephemeral` checks (duplicate
  keys, `Managed Run Context` envelope markers, the 16,000-character
  aggregate length limit, non-empty `text`/`images` requirement, and the
  8-image per-Run limit). After validation check for `answer_required`,
  `host_tool_blocks_unsupported` (revisions below 8), rejection of
  `input.submit` with `skill` on revisions below 9, rejection of
  `input.submit` with `prompt.ephemeral` on revisions below 10,
  `host_tool_serial_scope_unsupported` (revisions below 11), and
  `ephemeral_media_unsupported` (`blob.begin({ ephemeral: true })` and
  `prompt.ephemeral[].images` on revisions below 12). Use the row's
  `revision` when supplied. `accept` covers only these fixture checks.
  No live Session, blob store, credential or access check is implied.

## Connect and negotiate

Send one UTF-8 JSON-RPC 2.0 object per frame. Send `initialize` first and
wait for its success. Stay within `preInitializeFrameChars` and
`initializeTimeoutMs`. Offer your highest revision and use the lower of
the two peers' revisions. Use the returned `methods`, `locks` and `limits`
on each connection. Check `restricted` parameter paths against the role's
planes. Probe and startup connections have only `access.probeMethods`.

- Over WebSocket use `/v2`. For HTTP fallback, POST an empty body to
  `/v2/events`. Read the SSE `open` event's `stream`. POST that name followed
  by LF and one or more LF-separated frames to `/v2/messages`, one POST at
  a time. Limit each frame to `maxFrameBytes` and the entire UTF-8 body
  including stream name and separators to `maxFrameBytes` + 64 bytes
  (default `maxHttpMessagesBodyBytes`). An oversized body gets HTTP 413.
  Read frames from `message` events and close codes from `close`.
- For stdio send one line per frame terminated by LF. Omit `auth`. Read
  stdout for frames and drain stderr separately. EOF ends the connection
  without a close code. An oversized line ends the link.
- `kodax host connect --stdio` finds or starts a shared Host and handles
  IPC authentication. Closing stdin detaches this client. The bridge
  forwards `host.draining` and never reconnects or replays calls.
- `kodax host serve --stdio --home <dir>` runs a private Host exclusively
  on `<dir>/.kodax`. Closing stdin starts shutdown. See the
  [stdio binding](host-protocol-reference.md#the-stdio-binding) for exit codes.

Reuse `instanceId` and `instanceSecret` across reconnects. Give concurrent
clients separate pairs. A new connection with the same pair replaces the old
one. Renew an expiring credential with `auth.renew` before `expiresAt` using
the same subject and role. If `limits.idleTimeoutMs` is present, send `ping`
during quiet periods. The SDK checks every third of the interval and pings
if it has sent nothing in that period.

## Decode and retry

Use a safe integer or a string of 1–128 UTF-16 code units (`maxRpcIdUnits`)
as each outstanding request's `id`. JSON Schema `maxLength` counts code points.
Check Host string limits in UTF-16 units too, including `preInitializeFrameChars`.
An id of 65 😀 characters takes 130 units and fails with `-32600`.
Preserve its type in replies. Omit it for notifications, which get no reply.
Only failures may carry `id: null`. Malformed JSON gets `-32700`. Batches
and positional parameters get `-32600`. A success carries an object result.

Send only declared method parameters. The Host rejects unknown fields
on strict input objects. Output schemas describe what this Host emits.
Clients **must accept extra fields at every depth** in `result`, `localResult`,
error data and server notification `params` or `localParams`, even where
a schema says `additionalProperties: false`. Continue checking known fields.
Use local variants for the local plane when supplied.

Branch on `error.data.kodaxCode`. Treat an unknown code as `internal` with
`retryable: false` and reason `unknown_error_code:<code>`. Show `reason` and
`incidentId` for diagnosis. Honor `retryAfterMs` when retrying.

A command's `requestId` identifies one intent across connections. Use a new
one for each new intent. `request.cancel` names the outstanding RPC `id`.
After link loss, queries can be repeated. Retry `resend: auto` commands
with unchanged parameters and the same `requestId`. A reply can reflect
current state. Reusing an id for a different intent can give `conflict`.
For `noResendCommands` that may have arrived, surface `unknown_outcome`
and reconcile by reading state. After sending an `endsClientCommands`
command, a lost link ends the client. A refusal leaves it usable.

On `host.draining` start no work and continue reading until disconnect.
Follow the matching `closeCodes` entry’s `action` on network closure. `stop` ends recovery,
`reconnect` opens a new link (refresh credentials first for 4401), and
`back_off` delays the first attempt. Unknown codes such as 1006 mean
`reconnect` with retryable `unavailable`. Reinitialize on each new link.

## Synchronize a view

Choose a fresh `subscriptionId` before `view.subscribe`. Buffer matching
`view.patch` notifications until the snapshot arrives. Install its view,
`epoch` and `seq`, then replay buffered patches in arrival order. Ignore
messages for obsolete links or subscriptions. `view.reset` replaces the
snapshot and position. `view.closed` ends the subscription.

Apply a patch only for the same epoch and exactly `seq + 1`. Apply its
operations in order to a working copy. Publish the copy and advance the
position together only after all operations succeed.

- `item.put` first removes an existing item with the same id. Insert the
  entire replacement immediately before `before`, or last if omitted.
  To update in place, name the following item if there is one.
- `item.remove` removes the named item.
- `item.append` appends to `text` only. Increase `textTotal` by the appended
  length only if the total was already present.
- `set` replaces a top-level key. An absent `value` deletes the key.
  JSON `null` sets it to null. Preserve unfamiliar keys and item fields.

A missing target or anchor gives `missing_item`. An unknown operation,
an unsupported append field or `set` on `items` gives `unknown_op`.
On either failure, a gap, repeat or epoch change, discard the patch,
keep the old copy intact and resubscribe for a fresh snapshot. Unsubscribe
the old id when possible. Resubscribe after reconnecting as well.

Count text lengths and offsets in **UTF-16 code units**. `A` and `好` each
add one, `😀` adds two. `ViewItem.textTotal` counts the full text when
`text` is a suffix. Its start is the total minus the suffix length.
`ToolCall.inputTotal` counts the full input when `inputText` is a prefix.
For Session views, `viewSync.itemTextUnits` caps the suffix at 6144 units.
The start advances in `itemTextStep` increments (3072), adjusted to avoid
splitting surrogate pairs. Tool input prefixes use `itemInputUnits` (2048).
Actor text uses a separate suffix of up to `actorItemTextUnits` (32768).
Accept a whole item replacement when the displayed window moves.

## Resume leases and upload blobs

A reconnecting holder calls `lease.resume` for each lease. Without an
instance secret, leases end with the connection. Register again on
`not_found`, including after a Host restart. A waiting tool call can be
delivered on resume. A sent call lost in flight can have state `unknown`.
Check `lease.call.get` and reconcile side effects before considering a new
call. `not_sent` means it never went out. The Host keeps up to
`maxHostToolInvocationStates` recent tool call records.

Answer `lease.request` with `lease.complete` using `callId`. Send exactly one
of `error` or the answer for that kind — `credential` for `credential`,
`result` for `host_tool`, or `facts` for `host_tool_review`. The handler
checks this after Zod validation. Both or neither yield `invalid_params`
with reason `answer_required`. A tool that ran and failed returns
`result.isError`. Sending `error` instead reports an
unknown outcome. Stop work on a matching best-effort `lease.cancel` and
suppress a late completion. `already_settled` ends the exchange.

The default reverse call timeout is 60000 ms (`defaultReverseCallTimeoutMs`).
A tool can specify `timeoutMs`. The Host measures the whole wire `result`
as compact JSON in UTF-8, excluding uploaded blob bytes. The default limit
is 1 MiB (`defaultHostToolMaxResultBytes`). Host settings can override both defaults.

Revision 7 accepts a string for tool `result.content`. Blocks require
revision 8 or later (`host_tool_blocks_unsupported` on older revisions).
Respect the block, image count and image
size limits. Each image needs a committed `blobId` in the call's Session.
An explicit `mediaType` must match the upload. For a retention slot,
check `evictAt >= keepLatest` whenever `evictAt` is present. The generated
JSON Schema omits both this comparison and the answer exclusivity rule.

1. Hash the original bytes with SHA-256. Send the lowercase hex digest,
   media type and byte length to `blob.begin`. Equal bytes in one Session
   share a blob. Keep the returned opaque `blobId`.
2. Resume at `received` **bytes**. Send base64 chunks up to
   `blobChunkBytes` decoded bytes with `blob.write`. Advance to the returned
   `received`. Repeat a lost write unchanged. Never skip ahead.
3. When `received` equals `byteLength`, even immediately after begin, call
   `blob.commit`. A hash mismatch discards the upload.
4. For `blob.read`, follow `nextCursor` until absent. Verify the whole
   length and digest. Restart from the beginning on `resync_required`.

## Resolve and invoke Skills explicitly (revision 9)

The first implementation is in `0.8.0-alpha.1` (a prerelease). On every connection,
check `handshake.protocol === 'kodax/2'`, `handshake.revision >= 9` and membership
of `skill.resolve`, `input.submit` and `input.get` in `handshake.methods`. Also check
`run.wait` or `run.get` for outcome tracking. Older Hosts reject `input.submit` carrying
`skill` with `invalid_params` and start no Run.

- **`skill.resolve`** is strictly read-only (no extension loading/reloading,
  hooks, dynamic commands, or credential requests). It returns one of six
  mutually exclusive states: `ready`, `not_found`, `ambiguous`,
  `policy_blocked`, `unsupported_in_scope`, or `unavailable`.
- **`provenance.verification`**: `'verified'` means the Host attested the
  registration origin (builtin `'kodax.builtin'` or a loaded extension exporting
  a valid non-reserved `id`) — it is **not** a cryptographic publisher signature.
  Local directories (`user`, `project`, `session`) are `'local_unverified'` and
  forbid `target.provider` (`invalid_params`).
- **Visibility vs. eligibility (`v0.7.94` contract)**: `resolved.menuVisible`
  reflects `user-invocable !== false` for client command menus only and is not
  an execution gate. `resolved.eligibility` reports actual explicit and model
  invocation eligibility (`disable-model-invocation` disables `model` only);
  explicit blocking is governed by `session.policy.skills`.
- **Short-lived `evidence` & conditional `input.submit({ skill })`**: `evidence`
  is issued only for `scope: 'session'` when `state === 'ready'`. It is an
  in-memory opaque token bound to Host, Session, principal/subject, target,
  canonical root, length-prefixed `revision`, and extension registration
  generation. Passing `skill` on `input.submit` allows omitted or empty `text`,
  treats `text` strictly as pure-data `$ARGUMENTS` (no slash routing or second
  template pass while keeping template-authored dynamic commands), supports
  `immediate` delivery on an idle non-side Session only, and fails closed with
  zero Runs on any drift, reload, or policy tightening.

### Exact Skill receipts and duplicate prevention

Save the Host store identity, `sessionId` and `requestId` before sending. Within
one runtime store the key is **(sessionId, requestId)**, shared by input kinds
and callers. Another Session can use the same ID independently. A caller with
data access to this regular Session can read the receipt across connections
and subjects. Keep different tenants in separate Host stores.

```ts
const { input } = await client.call('input.get', { sessionId, inputId: requestId });
```

`submitted` and `runId` confirm admission. Read the Run separately for its outcome.
The receipt and duplicate check use the same Run status record. There is no
time-based expiry. Memory eviction, idle journal cleanup, evidence expiry,
Skill edits, reloads, lease revocation and Host restarts leave this record
intact. Deleting a regular Session preserves the receipt, even after restart.
Submitting again requires a live Session. Revision 9 has no public `run.delete`.
If the Run record is lost from memory and storage, there is no tombstone.
A submission under that ID can start **another Run** if current admission
checks pass. The same Session and request IDs can produce the same `runId`
even when the provider executes twice. A restored backup can likewise lack
newer receipts.

An identical retry by the original requester returns the retained receipt.
The Host checks Session access, referenced leases and blobs before deduplication.
Changing the requester, text, normalized target, evidence token, attachments,
Run options or execution binding can produce `conflict / request_id_reused`.
An expired token on an unaccepted request gives `resync_required / skill_evidence_expired`.
Refreshing evidence changes the intent.

| Lookup result | What the caller knows |
|---|---|
| `not_found / input_not_found` | No receipt is visible now. Never accepted, still in flight and no longer retained are indistinguishable. |
| `unauthorized`, `forbidden` or method unavailable to this connection | Check identity, role and handshake. Acceptance remains unknown. |
| `unavailable`, `overloaded`, `timeout`, lost connection or cancelled lookup | Keep the original IDs and retry the query when possible. |

After an uncertain submission, reconcile with `input.get` before authorizing
new work. The reconnecting `KodaXHostClient` automatically resends an outstanding
`input.submit` unchanged on link loss (`resend: 'auto'`), including exact Skills.
An already aborted call signal prevents sending. Aborting during reconnect
stops waiting for the next link. After send, abort requests best-effort
`request.cancel` and waits for the reply. A receipt may still arrive. If the link
then drops, an aborted call can reject with `unknown_outcome` without resending.
Use a fresh signal for lookup and `run.stop` to stop an admitted Run.

### Waiting inputs with private leases

Before delivery the Host rechecks Session policy and private leases for each
`after_turn` input, including each member of a batch. Rebinding one input
does not authorize the others. Valid inputs before a blocked item may proceed.
The blocked input remains withdrawable. `input.get` returns `queued` with an
`admissionError.code` describing the cause.

| Code | Cause |
|---|---|
| `default_skill_unavailable` | The default or previously recognized inline Skill is unavailable or disallowed by the current policy. |
| `execution_binding_changed` | The Session now binds leases that conflict with the request's private leases. |
| `execution_binding_unavailable` | A required lease or connection is unavailable, including a private lease replaced under the same ID. |

If the same client instance reconnects and resumes its original private leases
before the Host checks the input for delivery, the input can proceed without
resubmission. If the check has already blocked the input, `lease.resume` alone
does not retry it. Check `input.get` before explicitly rebinding or withdrawing it.

Re-registering a lease under the same ID creates a new registration. An
`after_turn` input using the new registration waits for a new Run. A `steer`
targeting the Run that uses the old registration fails with `conflict`.

This queue fix has no separate handshake flag.

## Per-Run ephemeral reference context (revision 10)

Before sending `prompt.ephemeral` on `input.submit`, check
`handshake.protocol === 'kodax/2'` and `handshake.revision >= 10`. Older Hosts
(revision 9 and below) reject `input.submit` carrying `prompt.ephemeral` with
`invalid_params` and start no Run.

- **Schema & limits (`RunPromptSpec.ephemeral`)**: optional array of up to 16
  untrusted reference entries `{ key, text }` on `input.submit.prompt`
  (`restricted.prompt = 'trusted'`, so only `owner` and `service` may send it).
  Each `key` matches `/^[a-z0-9][a-z0-9._-]{0,63}$/` and must be unique within
  the array. Each `text` must contain non-whitespace text and must not contain a
  Managed Run Context boundary marker (`=== Managed Run Context ===` /
  `=== End Managed Run Context ===`). Combined `ephemeral` text is capped at
  16,000 characters independently of `prompt.context`'s 32,000-character limit.
  `ephemeral` is reference-only: `kind` and `rule` entries are rejected
  (`invalid_params`).
- **Forbidden on `SessionPolicy`**: `SessionPolicy.prompt` remains `PromptSpec`
  (only `kodaxGuidance` and `context`). Passing `policy.prompt.ephemeral` to
  `session.create` or `session.policy.update` fails with `invalid_params`.
- **Admission & idempotency**: inputs carrying `prompt.ephemeral` follow the
  per-Run `prompt` admission rules — each starts its own Run, is never batched
  with queued inputs, and rejects `delivery: 'steer'`. The normalized
  `ephemeral` list is included in the input intent digest, so reusing a
  `requestId` with different ephemeral snapshots returns `conflict`
  (`request_id_reused`), while `input.get` receipt recovery does not depend on
  the ephemeral payload.
- **Delivery, non-persistence & isolation**: entries are rendered as untrusted
  reference snapshots inside a deterministic structural fence
  (`<ephemeral-turn-context trust="untrusted">` with a single shared group
  trust notice and per-entry `<ephemeral-reference key="...">` /
  `<ephemeral-observation key="...">` tags; amended by `ADR-112` /
  `FEATURE_347` on 2027-01-01). Both text-only and image-bearing entries are
  unified onto wire-only **Run-start projection** onto the Run's opening user
  turn (strictly before later tool calls and tool results, while ACP CLI-bridge
  providers keep an `ephemeralSuffix` fallback because they send only the
  latest message). If mid-Run compaction removes the Run's opening user turn,
  Run-start text-only and image-bearing snapshots are dropped alike rather than
  re-projected onto synthetic checkpoints or later steers. Entries are never
  written to canonical history, `history.read`, `managedContextRetention`
  (producing zero refresh or `"No longer available"` retirement lines),
  `session.fork`, `session.rewind`, or compaction, are never forwarded to
  spawned child Agents or Workflows, and are stripped from durable recovery
  checkpoints so `run.recover` never replays stale snapshots.
- **Provider compatibility (fail-fast)**: if the selected provider does not
  natively support `ephemeralSuffix` (`!provider.supportsEphemeralSuffix()`),
  the Run fails explicitly before streaming rather than silently dropping the
  snapshot or injecting it into persistent history.

## Stateful Host tool serialization (revision 11)

Before sending `HostTool.serialScope` on `lease.register` or
`HostToolResult.haltSerialScope` on `lease.complete`, check
`handshake.protocol === 'kodax/2'` and `handshake.revision >= 11`. Older Hosts
(revision 10 and below) reject both fields with `invalid_params` and
`data.reason: 'host_tool_serial_scope_unsupported'`.

- **Shared serial domain (`HostTool.serialScope`)**: optional identifier
  matching `/^[A-Za-z0-9_.-]{1,64}$/`. Tools sharing a `serialScope` execute
  strictly sequentially in both `script` (`Promise.all`) and `direct` batches,
  even when marked `sideEffect: 'none'`. Tools with distinct scopes or no scope
  may still run concurrently.
- **Scope-level failure halting (`HostToolResult.haltSerialScope`)**: optional
  boolean on `lease.complete`. When `isError: true` and `haltSerialScope: true`
  are returned — or when a Host tool fails with `host_tool_unknown`
  (`outcomeUnknown: true`) — subsequent calls in the same `serialScope` within
  that cell or batch are halted with `SERIAL_SCOPE_HALTED` without invoking
  their handlers. Ordinary `isError: true` responses do not halt the scope, so
  in-cell fallback branching (`if (r.isError)`) continues to work.

## Run-scoped ephemeral multimodal observations (revision 12)

Before sending `ephemeral: true` on `blob.begin` or `images` on
`input.submit.prompt.ephemeral`, check `handshake.protocol === 'kodax/2'` and
`handshake.revision >= 12` (clients must always gate capability on the
negotiated handshake revision rather than error `reason`). Genuine legacy Hosts
built for revision 11 or earlier reject the unknown fields via strict schema
validation with `invalid_params` and start no Run. On revision 12+ Hosts whose
connection negotiated down to revision 10–11, both calls fail with
`invalid_params` and `data.reason: 'ephemeral_media_unsupported'` (0 Runs); on
a connection negotiated down to revision 9 or earlier, `blob.begin` with
`ephemeral: true` returns `ephemeral_media_unsupported` while `input.submit`
rejects `prompt.ephemeral` first with `ephemeral_context_unsupported` (0 Runs).

- **Isolated ephemeral blobs (`blob.begin({ ephemeral: true })`)**: accepts
  supported image types (`image/png`, `image/jpeg`, `image/webp`, `image/gif`,
  up to 10 MiB each) into an isolated namespace and directory (`be_<sha256>`),
  separate from durable session blobs (`b_<sha256>`) while preserving
  SHA-256-based `blob.begin` idempotency. Cross-namespace use fails with
  `invalid_params` (`ephemeral_blob_mismatch`).
- **Extended `RunPromptSpec.ephemeral`**: entries accept
  `{ key, text?, images?: [{ blobId, name? }] }` (at least one of `text` or
  `images` is required; optional `name` must not contain Managed Run Context
  markers, line breaks `\r`/`\n`, or `]`), capped at 8 images total per Run (text remains capped
  at 16 entries / 16,000 characters), keeping `restricted.prompt = 'trusted'`,
  rejection on `SessionPolicy.prompt`, single-Run isolation, no batching, and
  `delivery: 'steer'` rejection.
- **Storage & cleanup contract**: ephemeral observations never enter durable
  session history (canonical history, `history.read`, `kodax.visual`,
  `session.fork`, `session.rewind`, compaction, child Agents, Workflows, or
  `run.recover` checkpoints); temporary on-disk staging during transport/Run is
  cleaned up after its lifecycle ends. On Run terminalization, `input.withdraw`,
  `dropped`, Session deletion, and Host startup/shutdown, ephemeral blobs with
  no remaining live Run or queued-input references in the Session are unlinked
  immediately. Orphaned uploads (abandoned, committed-but-unsubmitted, or
  rejected submissions) are reclaimed without requiring a Host restart after
  `limits.unusedEphemeralBlobMs` (15 minutes), while sparing live references.
- **Idempotency & lookup ordering**: `inputIntentDigest` hashes normalized
  content `sha256` and optional `name` without reading disk files. The Host
  checks idempotency and conflict **before** resolving ephemeral blob files for
  a new `requestId`: after a Run ends and its ephemeral blobs are deleted,
  retrying the same `requestId` with the same intent still returns the existing
  receipt, reusing `requestId` with a swapped image still returns `conflict`
  (`request_id_reused`), and `input.get` does not touch blob storage.
- **Wire projection, anchor loss, caching & provider isolation**: all
  `prompt.ephemeral` entries — both image-bearing observations (each image
  paired with its own entry `text` caption) and standalone text-only references
  — are unified onto wire-only projection onto the **Run's opening user turn**
  inside one deterministic `<ephemeral-turn-context trust="untrusted">` fence
  with a single shared group trust header (strictly before later tool calls and
  tool results, preserving chronological order without mutating canonical
  history; ACP CLI-bridge providers keep an `ephemeralSuffix` fallback for
  standalone text entries). If mid-Run history compaction removes the Run's
  opening user turn, all turn-start ephemeral snapshots (both images and
  text-only entries) are dropped rather than re-projected onto synthetic
  checkpoints or later steers. On Anthropic, iteration 1 pins the cache
  breakpoint before the opening turn (`runStart - 1`, or `'none'` at index `0`)
  to avoid cache-write surcharges on single-turn Runs, advancing normally on
  tool iterations 2+. Requests carrying `prompt.ephemeral` omit `nativeHistory`
  capture on Anthropic native-history models and bypass `previous_response_id`
  continuation on OpenAI Responses cached WebSockets without affecting normal
  non-ephemeral turns.
- **Capability rejection & safe downgrade (`ephemeral_media_unsupported` /
  `ephemeral_context_unsupported`)**:
  - `input.submit` synchronously validates ephemeral media support against the
    Session's effective `(provider, model)` **before** starting any Run or
    writing history; when the request also carries standalone text-only
    `prompt.ephemeral` entries, it synchronously validates native
    `ephemeralSuffix` support as well. Unsupported routes fail with
    `kodaxCode: 'invalid_state'`, `reason: 'ephemeral_media_unsupported'` (or
    `'ephemeral_context_unsupported'`), `retryable: false` — guaranteeing **0
    Runs started, 0 history written, and an unconsumed `requestId`** so clients
    can safely downgrade and resubmit under a new `requestId`. (Pure text-only
    `prompt.ephemeral` requests keep revision 10 execution-time fail-fast
    compatibility.)
  - If a Session switches to an unsupported route while an `after_turn` input
    is queued, drain-time admission fails with
    `input.admissionError = { code: 'ephemeral_media_unsupported' | 'ephemeral_context_unsupported', message }`
    (still 0 Runs / 0 history written; withdrawable for degraded resubmission).
  - If an already-started Run falls back or switches mid-Run to an unsupported
    route, the Run fails fast with `outcome.status = 'failed'` and
    `failure.code = 'ephemeral_media_unsupported'` (or
    `'ephemeral_context_unsupported'`); because the user message is already in
    history, clients must not blindly resubmit it as a new input.

## Provider attempt budgets and retry observability (revision 13)

Before sending `budget.maxProviderAttempts` on `session.create`,
`session.policy.update`, or `input.submit`, check
`handshake.protocol === 'kodax/2'` and `handshake.revision >= 13`. Genuine
legacy Hosts built for revision 12 or earlier reject the unknown budget field
via strict schema validation (`invalid_params`, 0 Runs). Revision 13+ Hosts
negotiated down to revision 12 or earlier reject it with `invalid_params` and
`data.reason: 'provider_attempts_budget_unsupported'` (0 Runs).

- **Per-generation physical attempt ceiling (`budget.maxProviderAttempts`)**:
  positive integer (`>= 1`) capping the total physical model-generation
  requests issued for one logical model turn (including the initial request,
  error retries, non-streaming fallbacks, empty-completion retries, L1
  `max_tokens` escalations, L5 continuations, text-recovery diagnosis, and
  context-overflow recovery re-entries). A normal tool turn resets the counter
  for the next generation. Auxiliary calls outside the primary model sampling
  loop (compaction summarization when budget permits compaction, post-Run
  `next_step_suggestion`, background `memory_reflect`, and first-input title
  generation) are not counted against `maxProviderAttempts`. On
  `transport: 'auto'` OpenAI Responses WebSockets, a pre-dispatch WebSocket
  handshake failure may fall back to the single HTTP generation request; once a
  generation request has been dispatched, implicit resends are forbidden under
  the budget, with one narrow protocol-compatibility exception: on a
  `budget.wrapUpOnLastIter` final turn that sends `tool_choice: 'none'`, an
  explicit upstream `tool_choice` rejection (not a reasoning-parameter, auth,
  rate-limit, context-overflow, or unrelated HTTP 400/422 error) may drop
  `tool_choice` and retry once so the wrap-up turn can still synthesize on
  gateways that reject `tool_choice: 'none'`.
  Where both `SessionPolicy.budget.maxProviderAttempts` and
  `input.submit.budget.maxProviderAttempts` are set, the lower value holds;
  omitting the field keeps existing retry and recovery defaults unchanged.
- **Structured retry progress (`activity.providerRetry`)**: additive optional
  object on `View.activity` (`{ attempt, maxAttempts, delayMs, errorClass,
  httpStatus?, retryAfterMs? }`), populated together with `activity.retryAt`
  only when a provider retry is actively scheduled (never emitted once the
  retry policy or `maxProviderAttempts` has exhausted). Always satisfies
  `1 <= attempt < maxAttempts` and is cleared alongside `retryAt` when the next
  request segment begins, output/tool streaming starts, tools execute, or the
  Run settles.

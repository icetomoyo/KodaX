# Issue 453: an oversized daemon frame

Fixed after `v0.7.97-rc.5`, unreleased. Unit tests cover the Run result and
send oversized responses and notifications through a real socket pair. Run
these steps against a real Host before release.

## Contract

- A Run result from `runs.await` or the run handle has no
  `runtimeSessionSnapshot`. The Host has already saved the Session's
  extension records.
- A response over 8 MiB fails only its request with `response_too_large`
  (`data: { method, bytes, limit, fields }`). The connection stays open.
- `fields` lists the byte sizes of the largest fields, largest first.
- An oversized `session.view` becomes `status: interrupted`. Another
  oversized subscription notification becomes `subscription.error`. Any other
  oversized notification is dropped.
- The Host logs `runtime.daemon.transport` with the method, size and
  `fields`.
- The 8 MiB limit is unchanged.

## Setup

- A KodaX build that contains the fix, used as both the Host and the SDK.
- KodaX Space connected to that Host.
- A session with more than 8 MiB of `kodax.script` records, such as a copy
  of the Space session `01a221d8-ae0a-776e-9a87-81bc867ccb07` from the
  report. To build one, run an AMA task in script mode whose script calls
  `create_artifact({ kind: "image", content: "data:image/jpeg;base64,…" })`
  with 300–400 KB images until the session file passes 10 MB.

## Cases

### 1. A Run in a session with large records completes

1. In KodaX Space, send a short prompt in the large session in AMA script
   mode and let the Run finish.
2. Expected: the Run shows as completed and the session stays usable.
3. Expected: `daemon.log` has no `runtime.daemon.transport` line, and
   Space's `space-main.jsonl` has no "frame exceeds" line.
4. Expected: the session file still has the new `kodax.script` records of
   this Run.

### 2. Other sessions keep working

1. In KodaX Space, open the large session and two small ones.
2. Expected: all three leave "正在准备会话" and work normally.

### 3. Resume keeps the records

1. Restart the Host and reopen the large session.
2. Expected: the session opens with its earlier messages, and the session
   file still has the `kodax.script` records of every earlier Run.

### 4. An oversized response still fails alone

Only `transport.test.ts` covers this; it uses a 512-byte limit. No Run
result over 8 MiB is known after the fix. If one occurs, expected: the call
rejects with `response_too_large`, the client does not reconnect,
`runs.read(runId)` succeeds, and `daemon.log` names the largest fields.

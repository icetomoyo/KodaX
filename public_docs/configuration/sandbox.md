# Sandbox

KodaX supports an optional OS-level sandbox for model-issued shell commands.
On Windows, ASRT owns network/account setup while the KodaX native runner owns
the restricted token and process Job; macOS and Linux use ASRT's platform
backends directly.

## Activate the sandbox

```bash
kodax sandbox doctor    # Prove target start and check readiness
kodax sandbox setup     # Activate
```

These are host control-plane commands: run them directly in the user's terminal,
not through KodaX's Bash tool. Inside the REPL, use `/sandbox` for read-only
readiness diagnostics. A doctor launched through Bash is itself sandboxed; on
Windows the restricted account cannot inspect the host-owned ASRT state database,
so that nested result does not describe host readiness. This containment is
expected and must not be repaired by granting the sandbox account access to host
control state.

`kodax setup` and first-run setup also check sandbox readiness once. A bare
interactive Windows CLI startup (including `kodax -r`) checks the installed
setup generation before creating the REPL Runtime. With the unreleased Issue 341
fix, startup also verifies the live NUL device's sandbox-account grant before
accepting a current marker: the disk marker can survive a reboot while that
device grant does not. This check is read-only; command admission still owns
full fail-closed verification. A missing or stale generation, or a failed NUL
check, enters the existing setup boundary
in a child process, so `kodax -r` and new-session startup keep a live elapsed-time
indicator while concurrent startups converge on one install and followers
recheck the winner. After repair, one no-side-effect command must prove target
start and exit before startup reports the sandbox ready.
The explicit sandbox doctor may republish a missing protected-cache executable
from the exact hash pinned in the running package. It does not run setup, open
UAC, or repair ACL policy; those remain exclusive to `kodax sandbox setup`.
Print-mode, daemon, and SDK startup never activate setup automatically, and
ordinary tool calls never run setup or wait on its lock.
Setup omits historical read roots whose files no longer exist from native
installation preflight, while retaining those roots in its migration marker.

Trusted text tools have a separate native diagnostic because they do not use
the shell sandbox. Run `kodax doctor --native-text` to explicitly load and
verify the packaged trusted-text addon. This check does not require
`kodax sandbox setup` and does not change shell sandbox state.

## Platform backends

| Platform | Backend | Dependencies |
|---|---|---|
| **Windows** | Restricted sandbox account + network policy | None (UAC during activation; healthy generation upgrades preserve the existing SID) |
| **macOS** | Seatbelt (`sandbox-exec`) | ripgrep (Apple Silicon: `brew install ripgrep`; Intel Mac: official `ripgrep` release archive on `PATH`, since Homebrew ended Intel macOS bottles) |
| **Linux** | bubblewrap | `bubblewrap`, `socat`, `ripgrep` |

`getKodaXSandboxSetupGuidance(doctor)` preserves the reported diagnostics and
offers repairs for the dependencies actually reported missing. A JavaScript
interpreter failure (for example, `spawnSync node ENOENT`) is separate from
missing bubblewrap, socat, or ripgrep. KodaX uses `KODAX_A2A_NODE` when supplied,
otherwise Electron reuses its own executable in Node mode; Electron does not
need a separate `node` on PATH. For a standalone bundled CLI, an optional repair
is to provide an existing Node.js executable through `KODAX_A2A_NODE`, or install
Node.js >=22.4.0 on PATH. Check an explicitly configured executable before
installing another interpreter.

ASRT's missing seccomp-helper warning means Unix socket restrictions may be
unavailable. It does not alone make doctor unready and is not repaired by
installing Node.js or the three backend packages. The optional repair is to
restore the distribution's `apply-seccomp` helper for the host platform and
architecture. The warning remains visible even when doctor reports ready.

These repairs are optional for ordinary tools: sandbox unavailability continues
through the existing permission policy, without a new dependency-installation
gate. Authorized fallback is recorded as host execution, never as isolated.
The explicit `runKodaXSandboxed()` API still requires isolation and returns
structured unavailability instead of silently executing on the host.

KodaX never runs `sudo` or a package manager automatically. Edits and
Auto[LLM] attempt the sandbox first. Completion is silently authorized; only a
proven pre-start denial or unavailable backend reaches Exec Policy and the
profile-specific host boundary. A target-started or uncertain invocation is
never replayed.

On Linux, the kernel and host security policy must also permit unprivileged
user namespaces. Some hardened distributions disable them even when
`bubblewrap` is installed. KodaX does not change sysctls or AppArmor policy;
if the broker proves the wrapper could not spawn the target, the standalone SDK reports
`reason: 'backend_launch_failed'` with a bounded diagnostic instead of claiming
that the command completed inside the sandbox. A spawned wrapper that exits
without target-start authority, or any missing or invalid broker-only control
frame, returns `execution_uncertain`; the command may have started and must not
be retried blindly.

## REPL diagnostics

In the REPL, `/sandbox` refreshes readiness and diagnostics without activating
the backend or requesting elevation. Per-command sandbox routing remains
internal and is not shown in normal command history.

## Environment, reads, writes, and network

Sandboxed commands inherit the host environment, including ordinary
development identity, and can access external networks. A fixed internal deny
set removes KodaX/Electron execution-control variables. Reads are broad,
including Agent Home, credential locations, and global Git configuration.
Writes stay bounded to the workspace and platform temporary roots. On Windows,
the target receives an empty private child below the system temporary directory,
and `TEMP`, `TMP`, and `TMPDIR` point to it for the target lifetime. POSIX keeps
its platform-canonical Temp roots and inherited Temp variables. The obsolete
`sandbox.envPass` input is ignored.

## Historical Windows workspace Shell behavior (v0.7.86-v0.7.95)

Windows workspace Shell calls preserve the case-insensitive `PATH`/`Path` and
`PATHEXT` environment contract across the Runtime and sandbox brokers. KodaX
derives read grants from the final resolved PATH and shell executable, including
the bounded traversal needed by profile-manager junctions, rather than granting
the whole user application tree. `cmd.exe` command arguments retain their
verbatim-argument contract, so quoted paths and profile-managed executables are
not re-parsed by an intermediate broker.

The packaged Electron and Runtime smoke paths exercise this behavior. A missing
or unprovable sandbox lifecycle attestation after target start remains
fail-closed; KodaX does not retry a command that may already have started.
Commands with the same canonical workspace, Agent Home, additional filesystem,
toolchain, and network policy can share one Windows policy group across KodaX
processes. An incompatible policy or sandbox infrastructure failure before
target start returns to the separate host-boundary decision. Runtime sandbox capability v3 first fenced older daemon policy
revisions in v0.7.86. The v0.7.95 contract was `sandboxRuntime:5`: auto-start
replaces an idle v4-or-older Windows daemon and fails closed while it is busy.
The v5 advance marks self-healing Windows cleanup
(`delayedEffectDrainRecovery: 'automatic'`,
`sameBootAclRecovery: 'sandbox-user-process-probe'`): the machine-global
cleanup Job is recoverable across reboots, recovery tickets repair without
operator input, and background retries observe the exact daemon and supervisor
process generations. Those `model-filesystem-effects.*` files describe only
the historical v0.7.86-v0.7.95 coordinator. v0.7.96 ignores them and does not
acquire that command-lifetime fence; deleting them is neither required nor a
supported recovery step for an older running binary.

## Trusted text tools (v0.7.96)

On Windows, Linux, and macOS, Runtime `write`, `edit`, `multi_edit`,
`insert_after_anchor`, and `undo` are trusted KodaX host operations. They do not enter ASRT, a
workspace session, the native shell runner, or a sandbox helper. The host
authorizes the final canonical local path and uses a short cross-Runtime
per-file kernel lock, locked reread, revision/content CAS, a flushed
same-directory temporary file, and atomic replacement. Symlink/reparse and
multi-link targets, remote filesystems, and sensitive KodaX/Git control
locations fail closed; Windows additionally rejects UNC/device/ADS and other
alias namespaces. These tools are host-policy
constrained; they are not advertised as OS-token-sandboxed writes.

Atomic replacement is the commit point. If a Unix parent-directory flush or
escape rollback cannot be proven after that point, the tool returns
`text_mutation_commit_uncertain` with the complete pre/post receipt and tells
the caller to reread; do not retry the same edit blindly. Existing-file edits
retain their Undo backup. An uncertain Undo rebinds that backup to the observed
post-commit revision for a later CAS-checked resolution. A newly created file
still reports `before.state: missing` in the error receipt, but this does not
create a legacy Undo entry that deletes the file. Linux ZFS and casefold directories
are currently rejected because their namespace case/normalization semantics are
not yet proven by the native descriptor path.

Arbitrary shell programs do not participate in the text-tool lock. If the
locked final reread observes a shell change, the text operation returns a
structured stale conflict and does not overwrite the newer bytes; an
incompatible writer handle at that reread returns contention. On Windows a
delete/write reservation excludes a new writer between final CAS and the
POSIX-semantics atomic replace while compatible readers keep complete old/new
handles. On Unix, an uncooperative write, replace, or rename after final reread
remains an ordinary operating-system race.
Different canonical files do not share a transaction lock.

On Windows the kernel lock lives in a private namespace bound to the trusted
host user, so the restricted shell account cannot precreate its name. On Unix,
a fixed per-UID system coordination root is host-owned with mode `0700` and is
shared across Runtime config homes; its per-resource inode carries kernel
`flock`. The native binding is stored separately below
`KODAX_HOME/native-text-state-v1` and loaded through a no-follow descriptor
whose digest matches its content-addressed directory. Sandboxed shell policy
may read those roots but cannot write them; standalone SDK policy may deny
reads explicitly. Symlinked Agent Home state fails closed for mutation. File presence
does not mean the lock is held. Process death releases either lock
automatically and no PID/ticket recovery protocol is required. Unix atomic
replacement preserves ownership, mode, copyable extended attributes, ACLs,
and user-modifiable file flags or fails closed. On Linux, the filesystem
manages security labels such as `security.kysec` and `security.selinux` on
the replacement, and KodaX preserves `security.capability`. On macOS, the
filesystem manages attributes and storage flags such as `UF_COMPRESSED`.
When the original has no ACL, KodaX clears the replacement's inherited ACL.
On Windows, replacing a file left by an older sandbox identity makes the new
file trusted-host-owned while retaining its ordered effective ACE policy. The
filesystem may canonicalize DACL protection/inheritance control at the atomic
namespace commit; stale inherited authority is not copied from a former parent.
A low-integrity sandbox label normalizes to ordinary
host integrity instead of being reapplied. Thus an obsolete sandbox owner cannot permanently
block Write/Edit and does not require manual ACL repair.

## Background commands and session reuse (v0.7.96)

Windows v2 shell commands use a separate native host/runner protocol. ASRT
supplies the network proxy, WFP/CA integration, and the dedicated account;
KodaX supplies a restricted policy token, framed stdin/stdout/stderr, and a
no-breakaway, kill-on-close Job. The target is created suspended and assigned
to that Job before it may run, and a nonce-bound private desktop whose access
requires the exact policy capability avoids both
the known null-desktop loader failure and exposure to the interactive desktop. No filesystem-effect fence, workspace-session
owner, reset, cleanup, or poison gate spans the command lifetime, so shell
commands from different policies, Sessions, and Runtime processes may overlap.
A long-running shell therefore cannot make a trusted text tool unavailable.
Workspace-local `.kodax/runtime` state is readable but excluded from shell
write authority even though the surrounding workspace is writable; Session journals,
cursor files, daemon records, and grants remain host-owned control state.
The private desktop uses an ephemeral full-policy capability. Filesystem write
authority instead uses stable capabilities derived from the setup's persistent
filesystem nonce, final canonical root, and `allowRead`/`allowWrite`/`denyWrite`
clause. Every canonical root receives the same stable capability ACE set; a
read-only command token activates `allowRead` plus `denyWrite`, while a writable
token activates `allowWrite`. The dedicated account,
per-launch logon, and Everyone SIDs remain in the restricting set because real
subprocess creation requires them, matching current Codex; Issue 309 documents
the remaining ambient-trustee child-DACL boundary. The shared sandbox group
supplies the normal access-check pass. The target's enabled Windows traverse
privilege reaches an exact allowed root without persistent ACEs on its private
ancestors; KodaX never rewrites a profile/container DACL merely to make a child
root reachable. Every target is preflighted before mutation. A complete exact
ACL policy is a read-only fast path; effective inherited normal-token grants
are accepted, while a missing exact restricted capability is converged with
`SET_ACCESS` and re-read without a cross-process target mutex. Windows
`WRITE_RESTRICTED` does not enforce restricting SIDs for reads, so per-command
`denyRead` returns structured `unsupported_policy` before doctor, setup, DACL
mutation, or target start. Ordinary command start/exit performs no
execution-logon ACL mutation, cleanup, receipt scan, or
`windows-deny-*.json` publication. Explicit setup alone retires
pre-cutover execution receipts and their legacy ACEs.
Within one Runtime, commands whose canonical network policy and sandbox-account
generation match share one reusable process-level ASRT network broker; their native
requests, restricted policy tokens, controller connections, and Jobs remain
independent. The broker is referenced while starting or leased and detached
from the Node event loop only while idle. A readiness, target-start, or
terminal-proof failure, or trusted terminal proof of runner/controller loss,
immediately detaches that broker generation from reuse;
existing holders are not stopped, and a later caller uses a new generation.
Each startup/control phase has a 15-second bound without replacing the command
deadline. A caller-local timeout releases only its own reference and does not
cancel a healthy shared startup; a sequential caller may still join it. If
an OS bind fails, that broker returns a structured startup error rather than
waiting for another command lifecycle. Different network policies never share
that authority. ASRT 0.0.65 consumes two ports for each distinct broker and has
no authenticated connection identity for routing unlike policies through one
ingress. KodaX supplies a 64-port range for up to 32 exact authorities and lets
the OS arbitrate binds across Runtime processes; it does not add a process-local
capacity gate, evict another idle authority, widen a policy, or serialize shell
lifetimes.
The broker also owns a verified native liveness controller. Its named pipe is
created with a protected Host/SYSTEM-only DACL, rejects remote clients, and
keeps multiple pending instances for concurrent host launches. Restricted
targets cannot connect to or exhaust this control path. Broker/controller loss
closes the affected controller handles and drains their Jobs. A broker-attributed
command failure only detaches that generation from future reuse; it does not close
unrelated active holders.
This authority split and its private-Temp/recovery contract are advertised as
`sandboxRuntime:11`; auto-started clients
replace an idle older daemon and fail closed instead of joining a busy one.
Each loaded embedded Windows native manifest resolves the executable for its
content hash. A Host-side use runs the hash-verified shipped image in place
from the install folder; a sandbox identity runs the exact verified
protected-cache executable. Only a missing exact generation
consults mutable package or npm-link source and publishes atomically. This keeps
overlapping old/new processes on their own native evidence schemas without a
shell lock, queue, or command retry.
Upgrading an existing Windows installation enters the versioned setup boundary
once, either from explicit `kodax sandbox setup` or bare interactive CLI startup.
Setup generation 10 upgrades healthy generation 8 or released generation 9 in
place, reuses a healthy fixed account SID/group and filesystem nonce, and records protocol 10 in
protected machine state without replaying completed legacy ACL cleanup.
Generation 8 remains the proof boundary for that one-time migration. Only
missing or damaged account identity rotates.
Every protocol-10 request includes
the marker path/digest; the native host holds the marker without delete sharing
through durable target `Started`, so setup and command start cannot cross.
Doctor and native shell admission remain
fail-closed if that state is missing or mismatched; trusted text tools remain
available throughout. The embedded release manifest pins each native sidecar
protocol/SHA-256 plus the ASRT release version/SHA-256. Host startup writes
nothing to LocalAppData: the Host runs its own uses, including the text
binding, from the install folder. Only images a sandbox identity runs are
staged in a protected content-addressed store under
`%LOCALAPPDATA%\KodaXNativeArtifactsV3`, independent of
`KODAX_HOME`; ASRT is checked before materialization and again before broker
startup. The text binding is never staged for the sandbox; the dedicated
sandbox group SID receives read/execute, but not write/delete, on the staged
shell artifact;
local Users receive only read/execute on the pinned ASRT executable.
The current workspace sandbox grants broad host reads, including Agent Home,
credential locations, and global Git configuration. During upgrade, versioned
setup generation 8 removes only the exact obsolete KodaX sandbox-account read-
deny ACEs and keeps a healthy account generation stable.
Unrelated administrator ACLs are preserved byte-for-byte, and an ambiguous ACL
fails closed instead of being rewritten. Ordinary command admission never runs
that legacy cleanup or revokes another Session's shared ACL state; independent
Runtime processes keep separate requests, tokens, control channels, and Jobs.
Each shell receives a unique empty Temp child. The shared system Temp/AppData
roots are never ordinary-admission ACL targets, including when `KODAX_HOME` is
nested below them. Protected Agent Home directories are materialized only when
an actual requested write root contains them; Temp placement alone does not
widen that authority or add a lock, setup call, or shared ACL mutation.
The fixed hashed Temp parent is only a naming container and is not owned or
removed by an individual command. After native lifecycle/Job-drain proof,
KodaX removes only that command's unique leaf; if Windows still reports the leaf
busy after a brief bounded retry, KodaX emits a cleanup warning without changing
the already proven command result. Missing lifecycle proof remains fail-closed.
The ASRT directory is not passed as a final-target policy root. A fixed
System32 provisioner runs only during explicit artifact/setup bootstrap. One
setup-only elevated native parent receives a small explicit base64 envelope,
reads a versioned digest-bound single-use request from the protected control
directory, verifies the protected non-ready `installing` marker, and
synchronously converges NUL compatibility plus profile read capabilities. The
NUL grant belongs to a live kernel device and can be lost on reboot while the
disk setup marker remains current. Interactive Windows CLI startup checks the
live NUL grant before skipping setup recovery; repair may request UAC again and
preserves a healthy account's SID. SDK/daemon startup and ordinary commands
remain verify-only. The setup caller atomically publishes the ready marker only
after confirmed parent success; no helper overlaps ordinary admission and shared system Temp is not
prewarmed or rewritten;
ordinary command admission verifies already-provisioned artifacts and control
state without launching synchronous PowerShell. Text content and shell stdin
never enter it. Started-or-unknown cleanup succeeds only with a verified Job-
drained terminal record. Control repair may retire an atomic staging file only
after its exact creator PID is dead and two launch budgets have elapsed.

In a bundled build, the package-source ASRT executable may be a package-store
hardlink. KodaX does not trust that link relationship: it performs a
handle-bound bounded read and requires the complete bytes to match the embedded
release SHA-256 before copying them into the protected cache. Filesystem
development manifests and sources remain single-link. The executable used by
the broker still has one link and must pass the protected ACL and digest checks.
This prevents a valid installation layout from being mistaken for sandbox failure.

If a prior host died before a native request was consumed, explicit setup can
self-heal the protected control directory after proving the sandbox SID idle.
It retires only an expired request whose creator PID is dead, an aged
unconsumed network request from a dead PID, or a dead-owner terminal record
that already says `jobDrained: true`. Doctor never performs this cleanup.
Live, unexpired, malformed, unknown, and `windows-deny` recovery records remain
fail-closed instead of being treated as disposable files.

The final target is in its Job at process creation. ASRT still creates the
shared-account runner before KodaX code can apply runner-process hardening;
Issue 307 tracks that narrow upstream pre-main window, which current Codex also
retains. The KodaX host requests inherited error-mode suppression before ASRT
launch and runner code repeats it after entry, but the ASRT-owned cross-account
creation contract still controls loader faults before runner `main`; final target
faults are suppressed. It does not affect trusted text tools. Closing it requires an ASRT
creation-time process/thread security contract or privileged spawn service,
not another post-spawn patch.

Issue 309 documents the remaining Windows compatibility limitation: an explicit
ACE for a retained compatibility trustee can bypass a later root capability.
The ACE may be left by a sandbox command or already exist on an external or
host-owned descendant. KodaX requires exact write capabilities for declared
write roots and group-based normal-pass access for read roots, but the primary account, logon, and Everyone SIDs must remain
for working subprocesses; closing explicit child-DACL reuse needs a different
loader/token architecture.

Linux and macOS shell calls remain ASRT-contained per command through
bubblewrap or Seatbelt/`sandbox-exec`. They do not keep a KodaX workspace-
session owner, reset/poison state, or filesystem-effect lease across the shell
lifetime. On every platform, an arbitrary shell writer is an ordinary OS race
and does not join trusted-text CAS.

## SDK sandbox

The post-alpha.10 Windows readiness fix also verifies setup-owned filesystem
capability ACEs in the calling process's filesystem view. A current marker,
healthy account or NUL access alone is not readiness. The check does not repair
ACLs, elevate or mutate accounts; explicit setup can repair the existing account
in place. A pre-start failure retains its diagnostic before ordinary Host
authorization. It does not imply sandboxed completion or authorize replay after
target start. See [Issue 372's acceptance contract](../../docs/test-guides/ISSUE_372_v0.7.97_REGRESSION_GUIDE.md).

SDK command targets inherit the environment of their execution host. SDK
embedders can also use the standalone shell sandbox capability
independently through `@kodax-ai/kodax/sandbox`. Its readiness and setup state
apply to shell/process containment only. A failed or unavailable shell runner
does not change the trusted text-tool path. An unavailable result may include
`reason: 'doctor_not_ready' | 'backend_launch_failed'`; the latter also includes
a bounded `diagnostic` and is never reported as a sandboxed completion. A
separate `execution_uncertain` result means target-start authority could not be
recovered and callers must reread external state before deciding what to do.

## See also

- [Permissions](./permissions.md) — Permission modes and Auto Mode
- [Configuration files](./config-files.md) — Config.json reference
- [SDK sandbox API](../sdk/optional-modules.md#standalone-sandbox) — SDK sandbox subpath

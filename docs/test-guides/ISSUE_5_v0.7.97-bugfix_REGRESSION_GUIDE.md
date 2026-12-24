# Issue 5: Kylin KySec overwrites keep LSM labels and stay atomic

Fixed in `v0.7.97-bugfix` (ADR-105). The unit and integration tests run on every
Unix; the KySec-specific cases skip where the filesystem applies no
unwritable `security.*` labels or where `kysec_set` is unavailable/denied.
Run these steps on a real Kylin machine (KySec enforcing) before release.

## Contract

- The first write to a path and every later write or edit succeed when the
  target carries `security.*` labels.
- An overwrite keeps the target's `security.*` name/value pairs unchanged.
  When an atomic replace would change them, the commit restores the KySec
  `exectl` mark with `kysec_set` after the rename, so the replace stays
  atomic (the inode changes) and the mark survives.
- If the mark cannot be restored (no `kysec_set`, a denied probe, non-Kylin
  labels, or unrestorable kid/protect fields), the whole write fails with an
  explicit error and the target is untouched; the agent may retry with
  in-place tools (`cat`, shell redirection) at its own risk.
- A restore that fails only after the rename surfaces as
  `committed_uncertain`: the content is committed and the error says the
  mark could not be restored.
- `user.*` extended attributes, ownership and permissions survive an
  overwrite.
- The revision rotates on every write; a stale expected revision still
  reports `stale`.

## Setup

- Kylin V10 SP1 or later with KySec enforcing (the desktop default).
- A KodaX build that contains the fix, as the CLI or inside KodaX Space.
- `getfattr`/`setfattr` (package `attr`), and `kysec_set` for case 3
  (no sudo needed on a permissive desktop; sudo on a hardened system).

## Cases

### 1. Repeated writes to one file

1. In a KodaX session, `write` a new file, `write` it again with different
   content, then `edit` it.
2. Expected: all three succeed. Before the fix, the second and third failed
   with `cannot preserve trusted text extended attribute`.
3. `getfattr -d -m- <file>` still shows the original `security.ksip` value.

### 2. Session temporary directory

Same as case 1 with a file under the session scratch directory
(`.agent/tmp/sessions/<id>/`), the path the original report used.

### 3. A trusted script stays executable (the ~/.bashrc scenario)

1. `printf '#!/bin/sh\necho before\n' > /tmp/tx.sh`
2. `kysec_set -n exectl -v trusted /tmp/tx.sh`
3. In a KodaX session, `edit` the file so it prints `after`.
4. Expected: `getfattr -n security.ksip --only-values /tmp/tx.sh` still
   contains `trusted`, `sh /tmp/tx.sh` prints `after`, and
   `stat -c %i /tmp/tx.sh` shows a *new* inode — the replace stayed atomic
   and `kysec_set` restored the mark.

### 4. A write that cannot restore the mark fails loudly

1. Make `kysec_set` unavailable for the session — for example, run KodaX
   with a PATH that lacks `/usr/sbin` and has no `kysec_set` elsewhere —
   and use a file whose replacement would change the mark (case 3 setup).
2. `edit` the file.
3. Expected: the write fails with `...cannot be restored...; the write was
   refused`, the file keeps its old content and mark, and no
   `.kodax-tx-*.tmp` file is left behind.

### 5. user.* attributes survive

1. `setfattr -n user.kodax_tx -v kept <file>` on a file KodaX will edit.
2. `edit` the file.
3. Expected: `getfattr -n user.kodax_tx --only-values <file>` prints
   `kept`.

## Automated coverage

`cargo test --manifest-path native/windows-text-transaction/Cargo.toml --locked --no-default-features`

- `overwrite_commit_succeeds_when_security_labels_are_unwritable`: the
  reported failure; skips where no unwritable `security.*` labels exist.
- `overwrite_preserves_existing_security_attributes`: labels survive
  unchanged.
- `overwrite_keeps_kysec_trusted_scripts_executable`: case 3, automated,
  including the inode-change assertion; runs without elevation on
  permissive Kylin, skips elsewhere.
- `overwrite_preserves_user_extended_attributes`: case 5, automated.
- Unit tests: the filter keeps every non-`security.*` namespace; the label
  comparison never sees `user.*`; the restore validation accepts only a
  restorable ksip mark; a refused restore fails the whole write with the
  target untouched (case 4); on Kylin, the restore keeps the replace atomic
  and the script executable, and an injected restore failure surfaces as
  `CommittedUncertain`.

Validated on Kylin V10 SP1 (KySec enforcing): the full native suite passes,
and a packaged hot-fix binary passed a live overwrite plus trusted-script
smoke.

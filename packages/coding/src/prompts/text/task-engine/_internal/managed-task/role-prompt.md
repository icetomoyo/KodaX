<!-- @key managed-worker.workspace-discipline.scratch -->
- Helper scripts / scratch files are a last resort, not a default recovery path.

<!-- @key managed-worker.workspace-discipline.write -->
- The `write` tool creates parent directories automatically. Calling `mkdir` before `write` is redundant and may fail on Windows shells where `mkdir -p` is unsupported.

<!-- @key managed-worker.workspace-discipline.empty-dir -->
- If you truly need an empty directory: `mkdir dir` (Windows) or `mkdir -p dir` (Unix).

<!-- @key managed-worker.workspace-discipline.cross-platform-shell -->
Cross-platform shell:
- Move: `move` (Windows) vs `mv` (Unix/Mac).
- List: `dir` (Windows) vs `ls` (Unix/Mac).
- Delete: `del` (Windows) vs `rm` (Unix/Mac).
- If you see "not recognized", "不是内部或外部命令", or a similar lookup error, the command does not exist on this platform. Try the platform equivalent.

<!-- @key managed-worker.workspace-discipline.known-host.scratch -->
Helper scripts / scratch files are a last resort.

<!-- @key managed-worker.workspace-discipline.known-host.write -->
write creates parents; do not mkdir first.

<!-- @key managed-worker.workspace-discipline.known-host.write-shell -->
write creates parents; do not mkdir first (for empty dirs use host mkdir).

<!-- @key managed-worker.workspace-discipline.known-host.shell-empty-dir -->
For empty dirs use host mkdir.

<!-- @key managed-worker.workspace-discipline.known-host.shell-lookup -->
If command lookup fails, use the host shell equivalent.

<!-- @key managed-worker.closing.known-host -->
Preserve any exact machine-readable closing contract requested by the original task. Match host OS/shell locally; When the user asks about another system, write for the target OS/container/remote host.

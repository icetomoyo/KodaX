# Issue 456: the Windows sandbox launch probe and the Host's cwd

Fixed after `v0.7.97-rc.7`, unreleased. Unit tests simulate a cwd the
sandbox account cannot open. Run these steps on a real Windows machine
before release.

## Contract

- Explicit doctor (`kodax sandbox doctor`, `doctorKodaXSandbox()`) gives the
  same answer whatever the Host's cwd is.
- When setup ran but a sandboxed process still cannot start, the setup
  result has `status: 'unavailable'`, `error` and
  `code: 'launch_probe_failed'`.

## Setup

- Windows 10 or 11 with a ready KodaX sandbox (`kodax sandbox doctor`
  reports `ready: true` from your home folder).
- An app installed per user under `%LOCALAPPDATA%\Programs`, for example
  Obsidian or VS Code.
- A KodaX build that contains the fix.

## Cases

### 1. Doctor from a per-user install folder

1. `cd "%LOCALAPPDATA%\Programs\<app>"`
2. Run `kodax sandbox doctor`.
3. Expected: `ready: true`, `setupRequired: false`, and no
   `Sandbox launch probe failed` diagnostic. A build without the fix
   reports `0x8007010B` here.

### 2. KodaX Space installed per user

1. Install KodaX Space per user (default path) on a build that contains the
   fix, and start it from its shortcut.
2. Expected: the sandbox status is ready, with no setup prompt.
3. Expected: no UAC prompt appears.

### 3. Setup result code

1. This case needs a sandbox that cannot start a process. One way: in a
   test VM, stop the Secondary Logon service (`sc stop seclogon`) and set
   it to disabled. If doctor then reports a different, earlier failure,
   setup may not run the probe; that is a setup problem, not this case.
2. Call `activateKodaXSandbox()` from an SDK script and approve UAC.
3. Expected: `status: 'unavailable'`, `code: 'launch_probe_failed'`, and
   `error` starting with `Sandbox launch probe failed:`.
4. Restore the Secondary Logon service afterwards.

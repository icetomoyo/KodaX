# Installation & Upgrade

## Quick install (npm)

```bash
npm i -g @kodax-ai/kodax
# Or for the latest v0.8.0 pre-release:
npm i -g @kodax-ai/kodax@beta

# Pick any one you have an API key for (`kodax setup --help` lists all):
export ZHIPU_API_KEY=...        # ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY /
                                # KIMI_API_KEY / KIMI_CODE_API_KEY / QWEN_API_KEY /
                                # QWEN_TOKEN_API_KEY / ZHIPU_CODING_API_KEY /
                                # ZAI_CODING_API_KEY / MINIMAX_CODING_API_KEY /
                                # MIMO_API_KEY / MIMO_CODING_API_KEY / ARK_CODING_API_KEY

kodax
```

That's it. You're in the REPL — ask anything in natural language. On a new
machine, bare interactive `kodax` first checks for supported API-key environment
variables. If none exists, KodaX only prints Windows, macOS, and Linux setup
instructions and exits without creating configuration or collecting a key.
After setting the variable, close the current terminal, open a new one, and run
`kodax` again. If a supported credential exists but no provider is selected,
KodaX opens the provider/model metadata setup. Use `kodax setup` to rerun the
flow, `kodax setup --custom` for a guided custom provider, and
`kodax setup --help` (or REPL `/setup --help`) for paths, provider variables,
commands, and shortcuts.

### Supply-chain security

Since `v0.8.0-alpha.1`, KodaX requires no dependency lifecycle scripts:
`npm i -g --ignore-scripts @kodax-ai/kodax` installs cleanly, and official npm
releases publish via GitHub Actions OIDC with SLSA provenance (`npm audit signatures`).

### Sandbox readiness on first run

Interactive setup also checks the optional ASRT sandbox once. A bare
interactive Windows CLI startup checks the installed generation before the REPL
and uses the existing UAC setup boundary to self-heal stale state; healthy
upgrades preserve the sandbox SID and concurrent startups converge on one setup.
A current marker takes the fast path; when migration is actually required,
startup shows live elapsed time while the setup child runs. Print-mode, Host
daemon, SDK, and ordinary tool execution never activate setup automatically.

Optional OS sandbox dependencies (not required for ordinary permission handling):

- **Windows**: No external packages; run `kodax sandbox setup` once (one UAC prompt).
- **macOS (Apple Silicon)**: `brew install ripgrep` (Seatbelt `sandbox-exec` is built in).
- **macOS (Intel `x64`)**: Homebrew no longer provides Intel macOS bottles; install `ripgrep` from the official GitHub release archive into `/usr/local/bin` (or another directory on `PATH`).
- **Linux**: Install `bubblewrap`, `socat`, and `ripgrep`. Unprivileged user namespaces must also be permitted by the host kernel/security policy; KodaX diagnoses but never modifies that policy.

## Single binary (no Node.js required)

Download a Bun-compiled standalone archive for `win-x64`, `darwin-arm64`,
`darwin-x64`, `linux-x64`, or `linux-arm64` from
[GitHub Releases](https://github.com/icetomoyo/KodaX/releases). Extract the
full archive and keep the executable together with its bundled native helpers
(`kodax-windows-sandbox.exe`, trusted-text addon, etc.). No Node.js
installation is required.

## Build from source

```bash
git clone https://github.com/icetomoyo/KodaX.git
cd KodaX
npm install --ignore-scripts
npm run build
npm link
```

## Upgrading from v0.7.x to v0.8.0 (Cross-Minor-Version Upgrade)

`v0.8.0` is a breaking minor release that retires Host protocol v1, legacy
governed memory, and several deprecated CLI forms. Direct in-place upgrades are
supported from **`v0.7.79` or later** (if you are on an older `0.7.x` release,
back up `~/.kodax` first and review [CHANGELOG.md](../../CHANGELOG.md)).

### Step-by-step upgrade procedure

1. **Back up your data root (recommended)** — Copy `~/.kodax` (or `$KODAX_HOME`)
   before upgrading if you might need to roll back to `0.7.x`.
2. **Verify Node.js version (npm installs only)** — Upgrade Node.js to **`>= 22.4.0`**
   (standalone binaries do not require Node.js).
3. **Stop all running KodaX instances and Hosts** — Close every REPL, IDE/ACP
   session, and KodaX Space window sharing the same `KODAX_HOME`, then stop the
   background Host:
   - On `0.8.0-alpha.*` / `0.8.0-beta.*`: `kodax host stop`
   - On `0.7.x`: stop the running daemon/Host before replacing files.
   - **Windows note**: A running Host keeps its native helpers open inside the
     install directory, so npm or archive replacement fails with `EPERM`/`EBUSY`
     until every KodaX process has exited.
4. **Upgrade KodaX (and any co-installed clients)** — Run
   `npm i -g @kodax-ai/kodax` (or `@kodax-ai/kodax@beta` for pre-releases), or
   replace the extracted standalone archive. If you use KodaX Space, ACP editors,
   or custom SDK clients against the same `KODAX_HOME`, upgrade them together
   because `v0.8.0` speaks `kodax/2` exclusively.
5. **Verify health after upgrade**:
   ```bash
   kodax --version
   kodax doctor
   kodax doctor --native-text
   kodax sandbox doctor
   ```

### What changes automatically vs. what requires attention

| Area | What changed in `v0.8.0` | Action needed |
|---|---|---|
| **Runtime floor** | Node.js `>= 22.4.0` (was `>= 20`) | Upgrade Node.js or switch to the single binary. |
| **Host protocol** | Protocol v1 and v1 SDK clients removed; `kodax/2` (revision 13) only | Upgrade any shared-home clients (Space, ACP, custom apps). See [SDK Migration](../../docs/SDK_MIGRATION.md). |
| **CLI commands** | Legacy `daemon` subcommand removed; `-s list/delete/delete-all/cleanup-acp`, `-y`/`--auto`, `-n`/`--new`, and `--extension` removed; usage errors exit `2` | Update scripts to `kodax host …` and `kodax sessions …`; add `--json` where scripts parse CLI output. |
| **Memory** | Legacy governed memory and `/experimental-memory` removed; notes-only memory is always on | Automatic: existing memory converts once into notes (original files stay on disk); approved learned skills copy once into user skills. |
| **A2A config** | `integrations/a2a.json` moves to v2 schema | Automatic: existing v1 config is read and converted in memory with zero downtime, and written as v2 on the next config save. |
| **REPL & tool mode** | Unified TUI v2; Sessions default to `toolMode: 'script'` | Pass `--no-script` or run `/script off` in REPL if you prefer `direct` tool mode. |
| **Windows sandbox** | Native helpers run in place from the install directory | Healthy setups preserve the existing sandbox SID; run `kodax sandbox setup` only if `kodax sandbox doctor` asks for repair. |

## Requirements

- **Node.js** >= 22.4.0 (for npm install / source build; not needed for single binary)
- **TypeScript** >= 5.7.0 (root uses 5.9.x; only needed for source build)
- An API key for any supported LLM provider

## Next steps

- [Quickstart](./quickstart.md) — Your first KodaX session
- [Providers & API keys](../configuration/providers.md) — All built-in providers
- [Custom providers](../configuration/custom-providers.md) — Point KodaX at any OpenAI/Anthropic-compatible endpoint
- [Sandbox](../configuration/sandbox.md) — Optional OS-level shell containment
- [SDK Migration Guide](../../docs/SDK_MIGRATION.md) — Detailed SDK & protocol v2 upgrade checklist

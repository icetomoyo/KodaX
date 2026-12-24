# KodaX SDK overview

This is the entry page for building on KodaX. Read it first: it shows the
ways to use KodaX, everything KodaX already does for an agent app and where
each part is explained, and how versions stay compatible. It also covers
installing the package, where KodaX keeps its data, and what a Windows or
Electron app must do. The other guides take it from there:

| Guide | For you if you |
|---|---|
| [Build a client of a Host](host-client.md) | Write a UI or tool that talks to a KodaX Host: a Node app, a desktop app or a web page. |
| [Platform backends](host-platform.md) | Run a backend next to a Host that lends keys and tools, starts agents, manages memory, or speaks A2A or ACP. |
| [Run KodaX in your process](in-process.md) | Call the agent, sessions, prompts, models, MCP, Skills or workflows as libraries inside your own process. |
| [Optional modules](optional-modules.md) | Need artifact rendering, the standalone sandbox, or media input. |
| [Host protocol specification](host-protocol-spec.md) | Implement a v2 client in another language and run the conformance fixtures. |
| [Host protocol reference](host-protocol-reference.md) | Need every v2 method with its params and result. |

To run a Host for other people, see [Run a KodaX Host](../deployment/host.md).
To reach your own Host from a phone, see [Remote access](../deployment/remote-access.md).

## Three ways to use KodaX

**Talk to a shared Host.** A Host owns one person's settings, Sessions and
memory, and runs their agents. Your app is a client: it submits input, answers
approvals and questions, and shows what the Host reports. The CLI, the terminal
UI and your app can all use the same `kodax host serve` at once. Use this for
products that share the person's KodaX. See [Build a client of a Host](host-client.md)
and [Platform backends](host-platform.md).

**Run a Host of your own.** The same Host and the same v2 client, serving a
data root that only your app uses. `createKodaXHost` from `/runtime` runs it in
your process; `spawnKodaXHostClient` from `/client` runs it in a child process
and talks to it over stdin and stdout. Use this when your app owns the agent
and nobody else should reach its Sessions. See
[A Host of your own](host-client.md#a-host-of-your-own).

**Run agents directly in your process.** Call `runKodaX` and the other libraries directly.
Your process owns the run, its Session file and its approvals. Use this for
scripts, tests, servers that own their own agent loop, and agents built on
the framework. See [Run KodaX in your process](in-process.md).

A Host gives you more than `runKodaX` does: everything in the next section
that has no entry under "In your process" exists only on a Host. An app that
needs those should run a Host of its own rather than rebuild them.

## What KodaX does for you

Look for your need here before you build it. "On a Host" names the v2 methods
and links the guide section that explains them; the
[method reference](host-protocol-reference.md) has every param and result.
"In your process" names what a `runKodaX` caller uses, and "—" means the
guides do not offer it there.

### Conversations

| You need to | On a Host | In your process |
|---|---|---|
| Start, list, archive and delete conversations | `session.create`, `session.list`, `session.archive`, `session.delete` ([Sessions](host-client.md#sessions)) | `createSessionManager` ([Keep sessions on disk](in-process.md#keep-sessions-on-disk)) |
| Show a conversation as it happens, to several screens at once | `view.subscribe` ([Follow the Session view](host-client.md#follow-the-session-view)) | `events.onTextDelta` and the other callbacks in `events` |
| Send text and images, and more while a Run works | `input.submit`, `input.withdraw` ([Submit input](host-client.md#submit-input)) | The prompt of `runKodaX` |
| Answer approvals and the model's questions | `interaction.list`, `interaction.respond` ([Answer interactions](host-client.md#answer-interactions)) | [`events.beforeToolExecute`](in-process.md#approve-tool-calls) |
| Stop a Run | `run.stop` ([Stop a Run](host-client.md#stop-a-run)) | `options.abortSignal` |
| Read and search earlier messages | `history.read`, `history.search` ([Read history](host-client.md#read-history)) | `loadSession`, `readFullTranscript` |
| Retry or edit a message, go back to another branch | `history.resolveTurn`, `session.fork`, `session.rewind`, `session.branch.select` ([Retry, edit and branches](host-client.md#retry-edit-and-branches)) | `forkSession`, `rewindSession` |
| Ask something on the side without changing the conversation | `session.side.open` ([Side chat](host-client.md#side-chat)) | — |
| Keep the agent working until an objective is reached | `session.goal.*` ([Goals](host-client.md#goals)) | — |
| Keep a long conversation within the context window | Automatic. `session.compact` compacts now. | [Automatic](in-process.md#context-compaction) |
| Start over from a conversation that cannot go on | `session.recover` ([Retry, edit and branches](host-client.md#retry-edit-and-branches)) | — |

### Models and keys

| You need to | On a Host | In your process |
|---|---|---|
| Let a person pick the provider, model and effort | `provider.list`, `provider.reasoning.efforts`, `session.settings.update` ([Change settings](host-client.md#change-settings)) | [Models and providers](in-process.md#models-and-providers) |
| Keep provider keys | `provider.key.set` ([Settings a person manages](host-client.md#settings-a-person-manages)), or a [credential lease](host-platform.md#lend-credentials) that keeps keys in your app | `runWithProviderCredential` from `/llm` |
| Add a provider | `provider.custom.upsert`, with the fields in [Custom providers](../configuration/custom-providers.md) | `registerCustomProviders` from `/llm` |
| Check that a key works | `provider.verify` ([protocol reference](host-protocol-reference.md#providerverify)) | `verifyProviderCredential` from `/llm` |

### Tools and what they may do

| You need to | On a Host | In your process |
|---|---|---|
| Approve, ask about or block each tool call | A [`tool:before` hook](host-client.md#a-host-of-your-own) | [`events.beforeToolExecute`](in-process.md#approve-tool-calls) |
| Give the model your app's tools | `api.registerTool` in an extension, or a [`host_tool` lease](host-platform.md#lend-tools) from a backend (with optional `scriptCallable`, `deferLoading`, `reviewFacts`, `endRun`/`handoff`) | `registerTool` on an extension runtime (with `deferLoading`, `describeForReview`, `endRun`/`handoff`) |
| Compose multi-step tool calls in an isolated script cell | `toolMode: 'script'` (the default) or `'direct'` in `session.settings.update`; `run.startTool({ tool: 'script_exec' })` for deterministic runs without a model | `toolMode: 'script'` on `runManagedTask` with writable storage (`runKodaX`/`startKodaX` stay direct) |
| Hide KodaX's own tools or fence read-only directories | The Session's `policy.tools` ([which tools](host-platform.md#set-limits-with-a-session-policy)) and `readOnlyRoots` / `writableRoots` in `session.settings.update` | `context.excludeTools` |
| Fix limits no person can loosen: tools, budget, interactions | The Session's `policy` ([Set limits with a Session policy](host-platform.md#set-limits-with-a-session-policy)) | Your own `runKodaX` options |
| Change the system prompt | [Customize the prompt](host-platform.md#customize-the-prompt) | [Shape the prompt](in-process.md#shape-the-prompt) |
| Choose the shell and environment of commands | `shellExecution` in `session.settings.update`, owner only | [`context.shellExecution`](in-process.md#shell-execution) |
| Run one tool a person names, without the model | `run.startTool` ([Commands, Skills and review](host-client.md#commands-skills-and-review)) | — |

### Skills, commands, MCP, extensions and memory

| You need to | On a Host | In your process |
|---|---|---|
| Find Skills and let the model use them | `skill.list`, `skill.get` (built-ins include `code-review`, `tdd`, `git-workflow`, `skill-creator`, `visual-review`, `visual-craft`; filterable via `policy.skills`). The model loads a Skill with its `skill` tool. | [Skills](in-process.md#skills) |
| Offer slash commands and code review | `command.list`, `command.execute`, `review.start` ([Commands, Skills and review](host-client.md#commands-skills-and-review)) | — |
| Add MCP servers and let the model find their tools | `mcp.server.*`, `mcp.tool.*`, or `mcpServers` on `session.create`. The model searches the tools when it needs them. ([Settings a person manages](host-client.md#settings-a-person-manages)) | [MCP servers](in-process.md#mcp-servers) |
| Add hooks, tools and commands as code | Extensions, listed in the Host's [configuration files](../configuration/config-files.md); `extension.list`, `extension.reload` | An extension runtime |
| Let the agent remember across Sessions | Automatic. `memory.*` shows and edits it ([Memory](host-platform.md#memory)). | — |

### Agents, workflows and background work

| You need to | On a Host | In your process |
|---|---|---|
| Run child agents | The model's `spawn_agent`. Your app uses `actor.*` ([Start child Agents](host-platform.md#start-child-agents)). | [Agents](in-process.md#agents) |
| Run many agents on one task by a script | `workflow.*` ([Workflows](host-client.md#workflows)) | [Workflows](in-process.md#workflows) |
| Run work later, or after a command in the background ends | [Schedules and wakes](host-client.md#background-work-wakes-and-schedules) | — |
| Work with agents in other systems | [A2A](host-platform.md#a2a), [ACP](host-platform.md#acp), [External Agents](host-platform.md#external-agents) | `/a2a` |

### Files

| You need to | On a Host | In your process |
|---|---|---|
| Attach images and files | `blob.*` and `input.submit` ([Images and attachments](host-client.md#images-and-attachments)) | [Media input](optional-modules.md#media-input) |
| Show the project's files and git changes | `workspace.list`, `workspace.read`, `workspace.gitDiff` ([Read the workspace](host-client.md#read-the-workspace)) | — |
| Render PDF, DOCX and PPTX for the model to look at | [Artifact SDK](optional-modules.md#artifact-sdk) | [Artifact SDK](optional-modules.md#artifact-sdk) |

### Running a Host, usage and troubleshooting

| You need to | On a Host | In your process |
|---|---|---|
| Count tokens, model requests and tool calls | `stats.get`, `stats.requests`, `stats.tools` ([Usage and troubleshooting](host-client.md#usage-and-troubleshooting)) | `usage` in the result |
| Find out why something failed | `incidentId`, `host.logs`, `session.diagnostics`, `host.get` ([Usage and troubleshooting](host-client.md#usage-and-troubleshooting)) | `failure` in the result ([Read the outcome](in-process.md#read-the-outcome)) |
| Survive dropped connections without doing a command twice | `requestId` and the connection states ([Reliability](host-client.md#reliability)) | — |
| Decide what each caller may do | Roles and planes ([Who may call what](host-platform.md#who-may-call-what)) | — |
| Reach a Host from another device | [Remote access](../deployment/remote-access.md) | — |

`provider.key.set` keeps the key in the Host's `auth.json`. Only the user
who runs the Host can read that file, commands in the sandbox cannot, and no
method sends the key back.

KodaX leaves these to your app:

- **Documents as input.** A Host input takes images only, and the `read`
  tool reads text and images, not PDF or Office files. Extract the text in
  your app, or give the model a tool that does. [Artifacts](optional-modules.md)
  renders PDF, DOCX and PPTX to images through tools you register.
- **Separate agents talking to each other.** A Session has one main agent
  and the children it starts. When each of several bots is its own Session,
  your app routes their messages and decides whose turn it is.
- **Keeping reads inside a folder.** `tool:before` sees each call's input,
  not every file the tool opens. A `glob` pattern can match files outside its
  `path`, and `bash` reads files without naming them to the hook. Check the
  pattern, and ask about `bash`.

## Install

```bash
npm install @kodax-ai/kodax
```

- Node.js 22.4 or later. This includes the Node.js inside Electron when your
  Electron main process loads KodaX.
- One package. Every entry below is a subpath of `@kodax-ai/kodax`; there is
  no second package to install.
- ESM only. The package declares only the `import` condition, so `require()`
  of any entry fails with `ERR_PACKAGE_PATH_NOT_EXPORTED`.

### Load it from CommonJS

An Electron main process, or a bundle built with `format: 'cjs'`, is
CommonJS. Load KodaX there with a dynamic `import()`:

```ts
// Types are erased at compile time, so a type-only import is fine in CommonJS.
import type { KodaXHostClient } from '@kodax-ai/kodax/client';

let host: KodaXHostClient<'local'> | undefined;

async function startKodaX(): Promise<void> {
  const { ensureKodaXHostClient } = await import('@kodax-ai/kodax/client');
  host = await ensureKodaXHostClient({ client: { name: 'my-app', version: '1.0.0' } });
}
```

Use `import type` for types. A plain `import { ... }` that names a value
becomes a `require()` call in CommonJS output.

Many bundlers turn `await import(x)` into `require(x)` when they emit
CommonJS. Keep KodaX out of the bundle so the dynamic import survives:

- esbuild: `external: ['@kodax-ai/kodax', '@kodax-ai/kodax/*']`.
- webpack: list each subpath you use in `externals`.
- Vite (SSR or Electron main builds): add them to `ssr.external`.

If you still see `ERR_PACKAGE_PATH_NOT_EXPORTED`, the bundler rewrote the
import. Fix the bundler settings first.

## Package entries

| Entry | What it is for | Guide |
|---|---|---|
| `@kodax-ai/kodax/client` | The v2 Host client for Node: `ensureKodaXHostClient` starts or joins the Host on this machine, `connectKodaXHost` reaches one over the network, `spawnKodaXHostClient` runs a Host of your own in a child process. | [Host client](host-client.md), [Platform backends](host-platform.md) |
| `@kodax-ai/kodax/browser` | The v2 Host client for a web page: `connectKodaXHost`, with no Node dependency. | [Host client](host-client.md) |
| `@kodax-ai/kodax/a2a` | An A2A 1.0 client executor and an A2A server for a KodaX agent. | [Platform backends](host-platform.md) |
| `@kodax-ai/kodax/coding` | The coding agent as a library: `runKodaX`, coding tools, prompts, extensions, workflows. | [In-process](in-process.md) |
| `@kodax-ai/kodax/agent` | The generic agent framework under the coding agent: Runner, sessions, Skills, MCP, data-root helpers. | [In-process](in-process.md) |
| `@kodax-ai/kodax/llm` | Providers and models: resolve a provider, read model capabilities. | [In-process](in-process.md) |
| `@kodax-ai/kodax/session` | Session files on disk: list, load, fork, rewind, delete and watch Sessions. | [In-process](in-process.md) |
| `@kodax-ai/kodax/skills` | Only the Skills part: discover, load, expand and run Skills. | [In-process](in-process.md) |
| `@kodax-ai/kodax/mcp` | Only the MCP part: transports, capability provider, catalog. | [In-process](in-process.md) |
| `@kodax-ai/kodax/repl` | The interactive terminal (Ink and React) and its configuration helpers, such as `loadConfig` and `listMcpServers`. Importing it loads Ink and React. | [In-process](in-process.md) |
| `@kodax-ai/kodax/media` | Image, file and video input artifacts, clipboard images, model input capabilities. | [Optional modules](optional-modules.md) |
| `@kodax-ai/kodax/sandbox` | Run your own commands inside the OS sandbox. | [Optional modules](optional-modules.md) |
| `@kodax-ai/kodax/artifacts`, `/artifacts/client`, `/artifacts/runtime`, `/artifacts/kodax` | Render and inspect documents and images (PPTX, PDF, DOCX, images, SVG, HTML) and read the pixels as evidence. | [Optional modules](optional-modules.md) |
| `@kodax-ai/kodax/runtime` | `createKodaXHost`, a Host in your process, plus `copyKodaXDataRoot` and provider credential helpers. Importing it does not load Ink or React. | [Host client](host-client.md#a-host-of-your-own), this page |
| `@kodax-ai/kodax` (root) | Everything in `/coding`, plus the terminal entry, the ACP server and the sandbox functions. | Prefer a subpath |

Import from the narrowest entry that has what you need. A subpath loads less
than the root, and `/repl` is the only one that needs Ink and React.

## Versions and compatibility

The Host protocol is `kodax/2`. Within it, the client sends the newest
`revision` it speaks in `initialize`, and the connection uses the lower of the
client's and the Host's. This release (`v0.8.0-alpha.6`) speaks revision 11. A
client and a Host from different KodaX releases therefore work together, each
using what both know.

- Decide what to offer from the handshake, not from a version number:
  `methods` lists what this connection may call and `locks` what the Host
  operator fixed. See [What the handshake tells you](host-client.md#what-the-handshake-tells-you).
- Ignore result fields, view items and interaction kinds you do not know. A
  later revision adds them, and the Host never needs you to understand them.
- The set of error codes is closed. A new code comes only with a new revision.
- `ensureKodaXHostClient` replaces an idle Host from an earlier KodaX with the
  installed one. When it cannot, it says why in `reason`, such as `host_busy`
  or `client_too_old`; see [The Host on this machine](host-client.md#the-host-on-this-machine).
- [CHANGELOG](../../CHANGELOG.md) lists what each release adds or changes.

### The v1 client (removed in `v0.8.0-alpha.1`)

Before v2, apps used the v1 product client (`ensureKodaXClient`,
`connectKodaXClient`, `KodaXProductClient` from `/client`) or the low-level
v1 Runtime from `/runtime` (`ensureKodaXRuntime`, `connectKodaXRuntime`,
`createKodaXRuntime`). Host protocol v1 and those entries were removed in
`v0.8.0-alpha.1` (FEATURE_314 T15). Use the v2 client (`ensureKodaXHostClient`,
`connectKodaXHost`, `spawnKodaXHostClient`, `createKodaXHost`).

- Do not mix them. A client uses one protocol, not both.
- [Protocol v2: v1 method mapping](../../docs/SDK_MIGRATION.md#协议-v2v1-方法对照未发布)
  maps each v1 call to its v2 method (Chinese).
- [Moving from the v1 client](host-client.md#moving-from-the-v1-client)
  covers the differences a UI notices.
- The [Client contract](../../docs/CLIENT_CONTRACT.md) and
  [Space seams](../../docs/SPACE_SDK_SEAMS.md) describe the v1 product
  client (Chinese). A v2 client does not need them.

## Where data lives

KodaX keeps everything for one person in one data root: settings, provider
keys, Sessions, memory, Skills and the Host's own state.

| Setting | Names | Data root |
|---|---|---|
| `KODAX_HOME` | the data root itself | the value. It must be an absolute path; a relative value is ignored. |
| `homeDir` option, CLI `--home` | the directory that holds `.kodax` | `<homeDir>/.kodax` |
| neither | | `~/.kodax` |

`homeDir: '/data/team'` and `KODAX_HOME=/data/team/.kodax` name the same data
root. `homeDir: '/data/team/.kodax'` names `/data/team/.kodax/.kodax`, which is
a different root with different Sessions.

**One Host per data root.** Every client that names the same root shares one
Host. `ensureKodaXHostClient({ homeDir })` joins it, or starts it when none
runs. A second `kodax host serve` on a root that a live Host owns exits with a
non-zero code. To serve two people, give each their own root and their own Host.

### In your own process

```ts
import { resolveKodaXHome } from '@kodax-ai/kodax/agent';

const home = resolveKodaXHome(); // { path, source: 'env' | 'default', ignoredEnv? }
if (home.ignoredEnv) warn(`KODAX_HOME=${home.ignoredEnv} is not absolute and was ignored`);
```

`resolveKodaXHome({ env?, homeDir? })` reads `KODAX_HOME` and changes nothing.
`ignoredEnv` holds a `KODAX_HOME` that was skipped because it is not absolute.

Library code in your process picks the data root in this order:
`setAgentConfigHome(path)`, then `KODAX_HOME`, then `~/.kodax`. Set
`KODAX_HOME` before your first import of KodaX, because some paths, such as
`KODAX_DIR` from `/repl`, are fixed when their module loads. Call
`setAgentConfigHome` once at startup, before any other KodaX call. It sets one
value for the whole process. Do not switch it per request or per tenant: Sessions,
credentials and memory all read the same root, so two tenants in one process
would share state. Serve each tenant from its own process or its own Host.

### Your app's own files

`getAppDataDir(appId)` (from `/coding` or `/agent`) gives your app its own
directory inside the data root, `<data root>/apps/<appId>/`, and creates it.

```ts
import { getAppDataDir } from '@kodax-ai/kodax/coding';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = getAppDataDir('my-app'); // ~/.kodax/apps/my-app/
writeFileSync(path.join(dir, 'window-state.json'), JSON.stringify(windowState));
```

- `appId` must match `^[a-z][a-z0-9-]{1,31}$`: lowercase letters, digits and
  `-`, 2 to 32 characters, starting with a letter.
- `kodax` and names starting with `kodax-` are reserved and throw.
- It follows the same order as above, so a `setAgentConfigHome` call made
  first moves it too.
- Your app owns that directory. KodaX never writes to it, and migrating or
  cleaning it is up to you.

### Moving a data root

`copyKodaXDataRoot({ from, to, exclude?, onProgress?, signal? })` from
`/runtime` copies a data root to a new place:

```ts
import { copyKodaXDataRoot, KodaXDataRootCopyError } from '@kodax-ai/kodax/runtime';

try {
  const { files, bytes, rebasedFiles, skipped } = await copyKodaXDataRoot({ from: oldRoot, to: newRoot });
} catch (error) {
  if (error instanceof KodaXDataRootCopyError) showCopyError(error.code);
  else throw error;
}
```

- It copies and never moves. The source is only read, and the SDK never
  deletes it.
- The target must be missing or empty. It refuses (`host_running`) while a
  Host still uses the source, so stop every client first.
- Absolute paths to the old root inside `.json` and `.jsonl` files are
  rewritten to the new root.
- State that belongs to one machine or process, such as the Host's own
  runtime files and locks, is not copied.
- The copy selects nothing. Point your app at the new root afterwards, with
  `KODAX_HOME` or `homeDir`, before its first KodaX call.

The full rules, the list of what is not copied and the error codes are in
[Relocating a data root](../../docs/SDK_MIGRATION.md#relocating-a-data-root-copykodaxdataroot).

## Windows and Electron

### Keep the terminal's input

On Windows, a dev script that starts Electron with `stdio: 'inherit'` can leave
PowerShell or Windows Terminal unable to take keyboard input. KodaX does not
read stdin. The open input handle the Electron child inherits causes it. Give
the child no stdin:

```js
import { spawn } from 'node:child_process';

const electron = spawn(electronBin, [appEntry], {
  stdio: ['ignore', 'inherit', 'inherit'], // stdin: 'ignore', not 'inherit'
  shell: false,
});
```

To check what importing the Client does to stdin, run this in a fresh terminal from the project containing your installed SDK. Compare the raw-mode flag and the number of data listeners before and after the import. Substitute the SDK entry your app uses if it differs.

```sh
node --input-type=module -e "const stdin = () => ({raw: process.stdin.isRaw, listeners: process.stdin.listenerCount('data')}); const before = stdin(); await import('@kodax-ai/kodax/client'); console.log({before, after: stdin()})"
```

### Background processes

You need no console-hiding code around KodaX. The processes KodaX starts in
the background, such as Git probes, provider CLIs, language servers and
sandbox helpers, ask Windows to hide their window. Editors, terminals and
commands meant to be interactive still open one.

### Packaged Electron apps

KodaX loads native helpers from files on disk, and it cannot read them from
inside an `asar` archive. Unpack them. With `electron-builder`:

```json
{
  "asar": true,
  "asarUnpack": [
    "node_modules/@kodax-ai/kodax/dist/native/**/*",
    "node_modules/@anthropic-ai/sandbox-runtime/vendor/srt-win/**/*",
    "node_modules/**/@anthropic-ai/sandbox-runtime/vendor/srt-win/**/*"
  ]
}
```

KodaX looks for each file under `app.asar.unpacked`. A file that is missing
there fails with a message that names it, before any sandboxed process starts.
The artifact renderers have their own needs; see
[Optional modules](optional-modules.md#artifact-sdk).

## Develop against a local KodaX checkout

To try your app against an unreleased KodaX, link a local checkout:

```bash
# In the KodaX checkout
npm install
npm run build     # the link points at dist/, not the sources
npm link

# In your app
npm link @kodax-ai/kodax
```

- Run `npm run build` again after each change in KodaX, then restart your app.
- To undo: `npm unlink @kodax-ai/kodax` in your app, then
  `npm unlink -g @kodax-ai/kodax`.
- For a snapshot instead of a live link, run
  `node scripts/release.mjs --pack-only` in KodaX and `npm install` the
  `.tgz` it writes. That tarball is for local testing only: it holds the
  native helpers for your own platform, and npm refuses to publish it.

## More

- [Artifact SDK](../../docs/ARTIFACT_SDK.md): supported formats and setup.
- [SDK migration](../../docs/SDK_MIGRATION.md): old calls and their
  replacements, release by release (mostly Chinese).
- [CHANGELOG](../../CHANGELOG.md): what changed in each release.

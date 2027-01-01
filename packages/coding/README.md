# @kodax-ai/coding

KodaX Coding Agent 的核心实现，包含 coding preset、tool registry、role prompts、Script 执行单元、repo intelligence、session/runtime middleware、extension runtime 和 workflow integration。源码开发时可从 `@kodax-ai/coding` 引入；npm SDK 用户通常从 `@kodax-ai/kodax/coding` 引入。

## 概述

`packages/coding` 依赖 `llm` 和 `agent`，但不依赖 `repl`。它是“可嵌入的 coding agent”，适合 CLI、IDE、桌面壳或自动化宿主直接调用。

当前内置工具不是早期的 8 个文件工具，而是 50+ 个扁平 tool definition，按职责大致分为：

- 文件与搜索：`read`, `write`, `edit`, `multi_edit`, `insert_after_anchor`, `glob`, `grep`, `undo`
- Shell / Web：`bash`, `web_search`, `web_fetch`
- Agent 协作与控制：`spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `interrupt_agent`, `list_agents`, `agent_output`
- MCP：`mcp_search`, `mcp_describe`, `mcp_call`, resource / prompt helpers
- Worktree / user interaction / goal / todo：`worktree_create`, `ask_user_question`, `get_goal`, `todo_update`, ...
- Repo intelligence / LSP：`repo_overview`, `changed_scope`, `module_context`, `lsp_definition`, `symbol_context`, `impact_estimate`, ...
- Construction and self-extension: tool/agent scaffold, validate, stage, test, activate, self-modify helpers

`wait_agent` is a model-facing mailbox yield, not an Actor event reader. It
wakes for scoped Agent messages/completions, root user input, interruption, or
timeout; progress events remain available to UI and SDK event consumers without
resampling the parent model. The tool returns only a wake acknowledgement;
authenticated Agent evidence and structured completion metadata are injected
once at the next safe Runner boundary. Use `list_agents` for tree state and
`agent_output` for a targeted known result. SDK callers that need raw event
replay/long-poll continue to use the Actor event APIs directly.

v0.7.77 adds one shared six-pattern AMA catalog. The Worker composes useful
stages through the existing Actor tools and may attach validated
`quality_strategy` metadata; coding derives a bounded, fact-only
`PatternTrace` for the existing Sidecar. This does not activate Workflow,
create a fixed Agent topology, or add another quality judge.

The same release adds the JSON-only `KodaXShellExecutionContract`. Configured
Runtime sessions and runs inherit the host environment except for fixed
KodaX/Electron execution-control variables, resolve it in the effective cwd,
execute through the same explicit interpreter, inherit the
contract into native children and deterministic evaluators, and bind exact
command grants to the contract fingerprint. The feature is opt-in; callers
without `shellExecution` keep the legacy platform-shell interpreter path.
Model-issued commands therefore support ordinary authenticated development
without a second passthrough configuration.

With FEATURE_309, an eligible root Run reads the project and user note indexes. After a failed tool batch it can consult the relevant note. The [memory guide](../../public_docs/configuration/memory.md) covers capture, confirmation and deletion.

Auto[LLM] is sandbox-first: a sandbox-completing call is silent, and only a
proven pre-start denial or unavailable sandbox reaches the Runtime-owned LLM
reviewer. Reviewer allow authorizes one host attempt; concern blocks the attempt
without opening an approval prompt. Full Access samples the profile once at
Bash entry, skips sandbox and every approval path, and runs directly unless an
explicit forbidden rule or Codex dangerous-command policy blocks; it asks only
before deleting an important folder (`detectCatastrophicShellCommand`, ADR-092).
Legacy Rules settings normalize to Auto[LLM] and the old rules files are inert.

When `session.autoResume` or `session.resume` is set without an explicit ID,
the coding-runtime middleware requests a broad newest-first list and selects the
first record with `msgCount > 0`; empty ACP/bootstrap placeholders cannot shadow
the latest real conversation. A caller-provided ID always wins.

In `v0.8.0`, sessions default to `toolMode: 'script'` (QuickJS `script_exec`
cells with typed `Promise<Leaf<T>>` leaves and `serialScope` failure halting;
opt out with `toolMode: 'direct'`), prompts and workspace probes are
capability-gated from the executable tool surface, and in-process entry points
without `events.beforeToolExecute` run read-only tools only. Per-release
runtime history lives in [CHANGELOG.md](../../CHANGELOG.md) and
[docs/SDK_MIGRATION.md](../../docs/SDK_MIGRATION.md).

## 安装 / 导入

```bash
npm install @kodax-ai/kodax
```

```typescript
import { runKodaX, KodaXClient, KODAX_TOOLS } from '@kodax-ai/kodax/coding';
```

仓库内部开发可直接使用 workspace 包名：

```typescript
import { runKodaX } from '@kodax-ai/coding';
```

## Skill 调用所有权

`runKodaX`/`startKodaX` 的模型路径只把允许模型调用的 Skill metadata 注入
system context；内置 `skill` 工具会再次执行 `disableModelInvocation` admission。
显式用户 slash 解析属于 CLI/REPL 宿主层，SDK 宿主应使用
`@kodax-ai/kodax/repl` 的 `resolveUserSkillInvocation`/`prepareInvocationExecution`，
或直接使用 `@kodax-ai/kodax/skills` 的 `SkillRegistry.invoke()`。不要仅把
`/hidden-skill` 原始文本传给模型并期待它获得显式用户权限。

当显式 Skill 启动 Workflow 或 child Agent 时，coding runtime 只信任宿主传入
的结构化 `context.skillInvocation`。它会把当前 Skill 内容和资源根传给 child；
child objective 自己生成的新 slash 引用仍走受限模型工具，不能扩大权限。

## 单次任务

```typescript
import { runKodaX, type KodaXEvents } from '@kodax-ai/kodax/coding';

const events: KodaXEvents = {
  onTextDelta: (text) => process.stdout.write(text),
  onToolResult: (result) => console.log(`[tool] ${result.name}`),
  onComplete: () => console.log('\nDone'),
};

const result = await runKodaX(
  {
    provider: 'zhipu-coding',
    reasoningMode: 'auto',
    events,
  },
  'Read package.json and summarize the workspace.',
);

console.log(result.lastText);
```

## 连续会话

```typescript
import { KodaXClient } from '@kodax-ai/kodax/coding';

const client = new KodaXClient({
  provider: 'zhipu-coding',
  reasoningMode: 'auto',
  events: {
    onTextDelta: (text) => process.stdout.write(text),
  },
});

await client.send('Read package.json');
await client.send('What workspace packages exist?');

console.log(client.getSessionId());
console.log(client.getMessages().length);
```

## 长运行任务句柄

```typescript
import { startKodaX } from '@kodax-ai/kodax/coding';

const session = startKodaX(
  {
    provider: 'zhipu-coding',
    effort: 'medium',
    events: {
      onTextDelta: (text) => process.stdout.write(text),
    },
  },
  'Investigate the failing tests.',
);

const result = await session.result;
console.log(result.success);
```

## 常用公开能力

- Run API: `runKodaX`, `startKodaX`, `KodaXClient`
- Tools: `KODAX_TOOLS`, `executeTool`, `registerTool`, `KODAX_TOOL_REQUIRED_PARAMS`
- Repo intelligence: protocol helpers and premium/native mode integration
- Provider policy: capability checks, model hints, fallback helpers
- Adaptive AMA: shared pattern catalog, strategy validation, bounded
  `PatternTrace`, and Sidecar strategy context
- Shell execution: `KodaXShellExecutionContract`,
  `normalizeShellExecutionContract`, `shellExecutionContractFingerprint`, and
  `clearShellExecutionEnvironmentCache`
- Note memory: scoped note indexes and `memory` tool for eligible root Runs. Set `noteReflection: 'off'` to disable background reflection while recording reads.
- Workflows: `createCodingWorkflowBackend`, `runWorkflowFromOptions`, `generateWorkflowFromOptions`, `createWorkflowRunManager`, `createWorkflowLifecycleController`, built-in/saved workflow discovery
- Events: `KodaXEvents.onSidecarMessage` surfaces Sidecar Verifier `revise` / `blocked` messages for SDK and headless hosts
- Types: `KodaXOptions`, `KodaXResult`, `KodaXEvents`, `KodaXSidecarMessageEvent`, `KodaXToolExecutionContext`, session and task types

## 构建与测试

```bash
npm run build -w @kodax-ai/coding
npm test -- packages/coding/src
```

## License

[KodaX-AI Fair Core License (KAI-FCL) 1.1](LICENSE). KodaX 0.7.70 and later
are source-available / fair-core, not OSI open source. Commercial or managed
use requires KodaX-AI authorization. Earlier released Apache-2.0 copies keep
their existing license.

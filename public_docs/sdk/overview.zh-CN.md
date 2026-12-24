# KodaX SDK 概览

这是基于 KodaX 开发的入口页，请先读它：它说明使用 KodaX 的几种方式、KodaX
已经替 Agent 应用做好的全部能力以及每项在哪里讲，还有版本之间怎样保持兼容。
它也讲怎样安装包、KodaX 把数据放在哪里，以及 Windows 或 Electron 应用要做什么。
后面的事交给其他指南：

| 指南 | 适合你，如果你 |
|---|---|
| [编写 Host 客户端](host-client.zh-CN.md) | 要写一个和 KodaX Host 通信的界面或工具：Node 应用、桌面应用或网页。 |
| [平台后端](host-platform.zh-CN.md) | 要在 Host 旁边运行后端，出借密钥和工具、启动 Agent、管理记忆，或者对接 A2A、ACP。 |
| [在你的进程里运行 KodaX](in-process.zh-CN.md) | 要在自己的进程里把 Agent、会话、提示词、模型、MCP、Skill 或工作流当作库来调用。 |
| [可选模块](optional-modules.zh-CN.md) | 需要文件渲染、独立沙箱或媒体输入。 |
| [Host 协议规范](host-protocol-spec.zh-CN.md) | 使用其他语言实现 v2 客户端并运行一致性测试。 |
| [Host 协议参考](host-protocol-reference.md) | 需要每个 v2 方法的参数和结果。 |

要为别人运行 Host，见 [运行 KodaX Host](../deployment/host.zh-CN.md)。
要从手机访问自己的 Host，见 [远程访问](../deployment/remote-access.zh-CN.md)。

## 使用 KodaX 的三种方式

**和共享的 Host 通信。** Host 拥有一个人的设置、会话和记忆，并运行这个人的
Agent。你的应用是客户端：提交输入，回应审批和提问，展示 Host 报告的内容。CLI、
终端界面和你的应用可以同时使用同一个 `kodax host serve`。要和这个人的 KodaX
共享时用这种方式。见 [编写 Host 客户端](host-client.zh-CN.md) 和
[平台后端](host-platform.zh-CN.md)。

**运行你自己的 Host。** 同样的 Host、同样的 v2 客户端，服务一个只有你的应用
使用的数据根。`/runtime` 里的 `createKodaXHost` 在你的进程里运行它；`/client`
里的 `spawnKodaXHostClient` 在子进程里运行它，通过 stdin 和 stdout 通信。
Agent 归你的应用所有、别人不该碰到它的会话时用这种方式。见
[自己的 Host](host-client.zh-CN.md#自己的-host)。

**在你的进程里直接运行 Agent。** 直接调用 `runKodaX` 和其他库。运行、它的会话文件和它的
审批都归你的进程所有。适合脚本、测试、自己掌管 Agent 循环的服务端，以及基于
框架构建的 Agent。见 [在你的进程里运行 KodaX](in-process.zh-CN.md)。

Host 能做的比 `runKodaX` 多：下一节里"在你的进程里"一列没有内容的能力，只有 Host
上有。需要这些能力的应用，应该运行自己的 Host，而不是重新实现它们。

## KodaX 替你做了什么

动手实现之前，先在这里找你的需求。"在 Host 上"一列是 v2 方法，并链接到讲解它们的
指南章节；每个参数和结果见[方法参考](host-protocol-reference.md)。"在你的进程里"
一列是 `runKodaX` 调用方用的东西，"—"表示指南没有在进程内提供它。

### 对话

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 新建、列出、归档和删除对话 | `session.create`、`session.list`、`session.archive`、`session.delete`（[Session](host-client.zh-CN.md#session)） | `createSessionManager`（[把会话保存到磁盘](in-process.zh-CN.md#把会话保存到磁盘)） |
| 实时展示对话，可同时显示在多个界面上 | `view.subscribe`（[跟随 Session 视图](host-client.zh-CN.md#跟随-session-视图)） | `events.onTextDelta` 和 `events` 里的其他回调 |
| 发送文字和图片，Run 运行中也能继续发 | `input.submit`、`input.withdraw`（[提交输入](host-client.zh-CN.md#提交输入)） | `runKodaX` 的 prompt |
| 回应审批和模型的提问 | `interaction.list`、`interaction.respond`（[回答交互](host-client.zh-CN.md#回答交互)） | [`events.beforeToolExecute`](in-process.zh-CN.md#审批工具调用) |
| 停止 Run | `run.stop`（[停止 Run](host-client.zh-CN.md#停止-run)） | `options.abortSignal` |
| 读取和搜索之前的消息 | `history.read`、`history.search`（[读取历史](host-client.zh-CN.md#读取历史)） | `loadSession`、`readFullTranscript` |
| 重试或编辑一条消息，回到另一条分支 | `history.resolveTurn`、`session.fork`、`session.rewind`、`session.branch.select`（[重试、编辑和分支](host-client.zh-CN.md#重试编辑和分支)） | `forkSession`、`rewindSession` |
| 在旁边问点事，不改动对话 | `session.side.open`（[旁聊](host-client.zh-CN.md#旁聊)） | — |
| 让 Agent 一直干到目标达成 | `session.goal.*`（[目标](host-client.zh-CN.md#目标)） | — |
| 让长对话留在上下文窗口内 | 自动进行。`session.compact` 立即压缩。 | [自动进行](in-process.zh-CN.md#上下文压缩) |
| 从无法继续的对话重新开始 | `session.recover`（[重试、编辑和分支](host-client.zh-CN.md#重试编辑和分支)） | — |

### 模型和密钥

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 让人选择提供商、模型和推理强度 | `provider.list`、`provider.reasoning.efforts`、`session.settings.update`（[修改设置](host-client.zh-CN.md#修改设置)） | [模型与 provider](in-process.zh-CN.md#模型与-provider) |
| 保管提供商密钥 | `provider.key.set`（[人管理的设置](host-client.zh-CN.md#人管理的设置)），或者用[凭证租约](host-platform.zh-CN.md#出借凭证)把密钥留在你的应用里 | `/llm` 的 `runWithProviderCredential` |
| 添加提供商 | `provider.custom.upsert`，字段见[自定义提供商](../configuration/custom-providers.zh-CN.md) | `/llm` 的 `registerCustomProviders` |
| 检查密钥能不能用 | `provider.verify`（[协议参考](host-protocol-reference.md#providerverify)） | `/llm` 的 `verifyProviderCredential` |

### 工具和它们能做什么

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 逐次批准、询问或拦下工具调用 | [`tool:before` 钩子](host-client.zh-CN.md#自己的-host) | [`events.beforeToolExecute`](in-process.zh-CN.md#审批工具调用) |
| 让模型使用你应用的工具 | 扩展里的 `api.registerTool`，或者后端用 [`host_tool` 租约](host-platform.zh-CN.md#出借工具)出借（支持 `scriptCallable`、`deferLoading`、`reviewFacts`、`endRun`/`handoff`） | 扩展运行时的 `registerTool`（支持 `deferLoading`、`describeForReview`、`endRun`/`handoff`） |
| 在隔离脚本单元格里组合多步工具调用 | `session.settings.update` 的 `toolMode: 'script'`（默认）或 `'direct'`；无模型确定性执行用 `run.startTool({ tool: 'script_exec' })` | `runManagedTask` 配可写存储时设 `toolMode: 'script'`（`runKodaX`/`startKodaX` 保持直调） |
| 隐藏 KodaX 自带的工具或划定只读目录 | Session 的 `policy.tools`（[去掉哪些](host-platform.zh-CN.md#用-session-策略设上限)）与 `session.settings.update` 的 `readOnlyRoots`/`writableRoots` | `context.excludeTools` |
| 设定谁都放宽不了的上限：工具、预算、交互 | Session 的 `policy`（[用 Session 策略设上限](host-platform.zh-CN.md#用-session-策略设上限)） | 你自己的 `runKodaX` 选项 |
| 修改系统提示词 | [定制提示词](host-platform.zh-CN.md#定制提示词) | [定制提示词](in-process.zh-CN.md#定制提示词) |
| 选择命令用的 shell 和环境 | `session.settings.update` 的 `shellExecution`，仅 owner | [`context.shellExecution`](in-process.zh-CN.md#shell-执行) |
| 不经过模型，运行人点名的一个工具 | `run.startTool`（[命令、Skill 和评审](host-client.zh-CN.md#命令skill-和评审)） | — |

### Skill、命令、MCP、扩展和记忆

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 找到 Skill 并让模型使用 | `skill.list`、`skill.get`（内置含 `code-review`、`tdd`、`git-workflow`、`skill-creator`、`visual-review`、`visual-craft`，可用 `policy.skills` 裁剪）。模型用自己的 `skill` 工具加载 Skill。 | [Skill](in-process.zh-CN.md#skill) |
| 提供斜杠命令和代码评审 | `command.list`、`command.execute`、`review.start`（[命令、Skill 和评审](host-client.zh-CN.md#命令skill-和评审)） | — |
| 添加 MCP 服务器，让模型找到它们的工具 | `mcp.server.*`、`mcp.tool.*`，或 `session.create` 的 `mcpServers`。模型需要时再搜索这些工具。（[人管理的设置](host-client.zh-CN.md#人管理的设置)） | [MCP 服务器](in-process.zh-CN.md#mcp-服务器) |
| 用代码添加钩子、工具和命令 | 扩展，列在 Host 的[配置文件](../configuration/config-files.zh-CN.md)里；`extension.list`、`extension.reload` | 扩展运行时 |
| 让 Agent 跨 Session 记住事情 | 自动进行。`memory.*` 查看和编辑它（[记忆](host-platform.zh-CN.md#记忆)）。 | — |

### Agent、工作流和后台工作

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 运行子 Agent | 模型的 `spawn_agent`。你的应用用 `actor.*`（[启动子 Agent](host-platform.zh-CN.md#启动子-agent)）。 | [Agent](in-process.zh-CN.md#agent) |
| 用脚本让多个 Agent 完成一个任务 | `workflow.*`（[工作流](host-client.zh-CN.md#工作流)） | [Workflow](in-process.zh-CN.md#workflow) |
| 稍后执行任务，或在后台命令结束后接着干 | [定时与唤醒](host-client.zh-CN.md#后台工作唤醒和定时任务) | — |
| 和其他系统里的 Agent 协作 | [A2A](host-platform.zh-CN.md#a2a)、[ACP](host-platform.zh-CN.md#acp)、[外部 Agent](host-platform.zh-CN.md#外部-agent) | `/a2a` |

### 文件

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 附加图片和文件 | `blob.*` 和 `input.submit`（[图片和附件](host-client.zh-CN.md#图片和附件)） | [媒体输入](optional-modules.zh-CN.md#媒体输入) |
| 展示项目文件和 git 改动 | `workspace.list`、`workspace.read`、`workspace.gitDiff`（[读取工作区](host-client.zh-CN.md#读取工作区)） | — |
| 把 PDF、DOCX 和 PPTX 渲染给模型看 | [Artifact SDK](optional-modules.zh-CN.md#artifact-sdk) | [Artifact SDK](optional-modules.zh-CN.md#artifact-sdk) |

### 运行 Host、用量和排查

| 你要 | 在 Host 上 | 在你的进程里 |
|---|---|---|
| 统计 token、模型请求和工具调用 | `stats.get`、`stats.requests`、`stats.tools`（[用量和排查](host-client.zh-CN.md#用量和排查)） | 结果里的 `usage` |
| 查明失败原因 | `incidentId`、`host.logs`、`session.diagnostics`、`host.get`（[用量和排查](host-client.zh-CN.md#用量和排查)） | 结果里的 `failure`（[读取结果](in-process.zh-CN.md#读取结果)） |
| 连接断开也不把命令做两次 | `requestId` 和连接状态（[可靠性](host-client.zh-CN.md#可靠性)） | — |
| 决定每个调用方能做什么 | 角色和平面（[谁能调用什么](host-platform.zh-CN.md#谁能调用什么)） | — |
| 从另一台设备访问 Host | [远程访问](../deployment/remote-access.zh-CN.md) | — |

`provider.key.set` 把密钥存在 Host 的 `auth.json` 里。只有运行 Host 的用户能读这个文件，
沙箱里的命令读不到，也没有任何方法会把密钥发回来。

下面这些留给你的应用：

- **把文档作为输入。** Host 的输入只接受图片，`read` 工具只读文本和图片，不读 PDF 和
  Office 文件。在你的应用里提取文本，或者给模型一个能提取文本的工具。
  [Artifacts](optional-modules.zh-CN.md) 能通过你注册的工具把 PDF、DOCX 和 PPTX 渲染成图片。
- **几个独立 Agent 互相对话。** 一个 Session 有一个主 Agent 和它启动的子 Agent。几个 Bot
  各是一个 Session 时，由你的应用转发它们的消息，并决定轮到谁。
- **把读取限制在一个文件夹里。** `tool:before` 看到的是每次调用的输入，不是工具打开的每个文件。
  `glob` 的匹配模式可以匹配到 `path` 之外的文件，`bash` 读文件也不会把文件名报给钩子。
  请检查匹配模式，并对 `bash` 发起询问。

## 安装

```bash
npm install @kodax-ai/kodax
```

- Node.js 22.4 或更高版本。Electron 主进程加载 KodaX 时，Electron 内置的
  Node.js 也要满足这一点。
- 只有一个包。下面每个入口都是 `@kodax-ai/kodax` 的子路径，不用再装第二个包。
- 只支持 ESM。包只声明了 `import` 条件，所以对任何入口调用 `require()` 都会
  报 `ERR_PACKAGE_PATH_NOT_EXPORTED`。

### 在 CommonJS 里加载

Electron 主进程，或者用 `format: 'cjs'` 构建的产物，都是 CommonJS。在那里用
动态 `import()` 加载 KodaX：

```ts
// 类型在编译时会被擦除，所以在 CommonJS 里只导入类型没有问题。
import type { KodaXHostClient } from '@kodax-ai/kodax/client';

let host: KodaXHostClient<'local'> | undefined;

async function startKodaX(): Promise<void> {
  const { ensureKodaXHostClient } = await import('@kodax-ai/kodax/client');
  host = await ensureKodaXHostClient({ client: { name: 'my-app', version: '1.0.0' } });
}
```

类型用 `import type` 导入。普通的 `import { ... }` 只要导入了值，在 CommonJS
产物里就会变成一次 `require()` 调用。

很多打包工具在输出 CommonJS 时会把 `await import(x)` 改写成 `require(x)`。
把 KodaX 排除在打包之外，动态导入才能保留下来：

- esbuild：`external: ['@kodax-ai/kodax', '@kodax-ai/kodax/*']`。
- webpack：在 `externals` 里列出你用到的每个子路径。
- Vite（SSR 或 Electron 主进程构建）：把它们加到 `ssr.external`。

如果仍然看到 `ERR_PACKAGE_PATH_NOT_EXPORTED`，说明打包工具改写了这次导入。
先修好打包配置。

## 包入口

| 入口 | 用途 | 指南 |
|---|---|---|
| `@kodax-ai/kodax/client` | Node 用的 v2 Host 客户端：`ensureKodaXHostClient` 启动或加入本机的 Host，`connectKodaXHost` 通过网络连接 Host，`spawnKodaXHostClient` 在子进程里运行你自己的 Host。 | [Host 客户端](host-client.zh-CN.md)、[平台后端](host-platform.zh-CN.md) |
| `@kodax-ai/kodax/browser` | 网页用的 v2 Host 客户端：`connectKodaXHost`，不依赖 Node。 | [Host 客户端](host-client.zh-CN.md) |
| `@kodax-ai/kodax/a2a` | A2A 1.0 客户端执行器，以及为 KodaX Agent 提供的 A2A 服务端。 | [平台后端](host-platform.zh-CN.md) |
| `@kodax-ai/kodax/coding` | 作为库使用的编码 Agent：`runKodaX`、编码工具、提示词、扩展、工作流。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/agent` | 编码 Agent 底下的通用 Agent 框架：Runner、会话、Skill、MCP、数据根辅助函数。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/llm` | 提供商和模型：解析提供商，读取模型能力。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/session` | 磁盘上的会话文件：列出、加载、分叉、回退、删除和监听会话。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/skills` | 只有 Skill 部分：发现、加载、展开和运行 Skill。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/mcp` | 只有 MCP 部分：传输、能力提供者、目录。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/repl` | 交互式终端（Ink 和 React）及其配置辅助函数，比如 `loadConfig` 和 `listMcpServers`。导入它会加载 Ink 和 React。 | [进程内](in-process.zh-CN.md) |
| `@kodax-ai/kodax/media` | 图片、文件和视频输入构件，剪贴板图片，模型输入能力。 | [可选模块](optional-modules.zh-CN.md) |
| `@kodax-ai/kodax/sandbox` | 在操作系统沙箱里运行你自己的命令。 | [可选模块](optional-modules.zh-CN.md) |
| `@kodax-ai/kodax/artifacts`、`/artifacts/client`、`/artifacts/runtime`、`/artifacts/kodax` | 渲染和检查文档与图片（PPTX、PDF、DOCX、图片、SVG、HTML），并把像素作为证据读出来。 | [可选模块](optional-modules.zh-CN.md) |
| `@kodax-ai/kodax/runtime` | `createKodaXHost`，在你的进程里运行 Host，以及 `copyKodaXDataRoot` 和提供商凭据辅助函数。导入它不会加载 Ink 或 React。 | [自己的 Host](host-client.zh-CN.md#自己的-host)、本页 |
| `@kodax-ai/kodax`（根入口） | `/coding` 的全部内容，加上终端入口、ACP 服务端和沙箱函数。 | 优先用子路径 |

从包含所需内容的最窄入口导入。子路径比根入口加载得少，而且只有 `/repl` 需要
Ink 和 React。

## 版本和兼容

Host 协议是 `kodax/2`。在它之内，客户端在 `initialize` 里发送自己支持的最新
`revision`，连接使用客户端和 Host 两者中较低的那个。这个版本（`v0.8.0-alpha.6`）支持 revision 11。
所以来自不同 KodaX 版本的客户端和 Host 可以一起工作，各自使用双方都支持的部分。

- 根据握手决定提供什么，不要根据版本号：`methods` 列出这个连接能调用的方法，
  `locks` 列出 Host 运维者固定的设置。见[握手告诉你什么](host-client.zh-CN.md#握手告诉你什么)。
- 忽略你不认识的结果字段、视图条目和交互类型。之后的 revision 会增加它们，
  Host 从不要求你理解它们。
- 错误码是封闭的集合。新的错误码只随新的 revision 出现。
- `ensureKodaXHostClient` 会用已安装的版本替换来自较早 KodaX 的空闲 Host。
  替换不了时，它在 `reason` 里说明原因，比如 `host_busy` 或 `client_too_old`；
  见[这台机器上的 Host](host-client.zh-CN.md#这台机器上的-host)。
- [CHANGELOG](../../CHANGELOG.md) 列出每个版本新增和改变的内容。

### v1 客户端（已在 `v0.8.0-alpha.1` 移除）

在 v2 之前，应用使用 v1 产品客户端（`/client` 里的 `ensureKodaXClient`、
`connectKodaXClient`、`KodaXProductClient`），或者 `/runtime` 里的 v1 底层
Runtime（`ensureKodaXRuntime`、`connectKodaXRuntime`、`createKodaXRuntime`）。
Host 协议 v1 及这些入口已在 `v0.8.0-alpha.1`（FEATURE_314 T15）移除，请改用
v2 客户端（`ensureKodaXHostClient`、`connectKodaXHost`、`spawnKodaXHostClient`、
`createKodaXHost`）。

- 不要混用。一个客户端只用一种协议，不要两种都用。
- [协议 v2：v1 方法对照](../../docs/SDK_MIGRATION.md#协议-v2v1-方法对照未发布)
  列出每个 v1 调用对应的 v2 方法。
- [从 v1 客户端迁移](host-client.zh-CN.md#从-v1-客户端迁移)
  讲界面能察觉到的差异。
- [客户端契约](../../docs/CLIENT_CONTRACT.md)和 [Space 接缝](../../docs/SPACE_SDK_SEAMS.md)
  描述的是 v1 产品客户端。v2 客户端不需要它们。

## 数据放在哪里

KodaX 把一个人的所有东西放在一个数据根里：设置、提供商密钥、会话、记忆、
Skill，以及 Host 自己的状态。

| 设置 | 指向 | 数据根 |
|---|---|---|
| `KODAX_HOME` | 数据根本身 | 这个值。它必须是绝对路径；相对路径会被忽略。 |
| `homeDir` 选项、CLI `--home` | 包含 `.kodax` 的目录 | `<homeDir>/.kodax` |
| 都没有 | | `~/.kodax` |

`homeDir: '/data/team'` 和 `KODAX_HOME=/data/team/.kodax` 指的是同一个数据根。
`homeDir: '/data/team/.kodax'` 指的是 `/data/team/.kodax/.kodax`，那是另一个
数据根，会话也不同。

**一个数据根一个 Host。** 指向同一个数据根的客户端共用一个 Host。
`ensureKodaXHostClient({ homeDir })` 加入这个 Host；没有 Host 在运行时就启动
一个。如果某个数据根已经被活着的 Host 占用，再在它上面运行
`kodax host serve` 会以非零退出码退出。要服务两个人，就给每人一个自己的数据根
和自己的 Host。

### 在你自己的进程里

```ts
import { resolveKodaXHome } from '@kodax-ai/kodax/agent';

const home = resolveKodaXHome(); // { path, source: 'env' | 'default', ignoredEnv? }
if (home.ignoredEnv) warn(`KODAX_HOME=${home.ignoredEnv} is not absolute and was ignored`);
```

`resolveKodaXHome({ env?, homeDir? })` 读取 `KODAX_HOME`，不做任何改动。
`ignoredEnv` 存放因为不是绝对路径而被跳过的 `KODAX_HOME`。

你进程里的库代码按这个顺序选数据根：先 `setAgentConfigHome(path)`，然后
`KODAX_HOME`，最后 `~/.kodax`。在第一次导入 KodaX 之前设置 `KODAX_HOME`，因为
有些路径在模块加载时就固定了，比如 `/repl` 里的 `KODAX_DIR`。启动时调用一次
`setAgentConfigHome`，要在其他 KodaX 调用之前。它为整个进程设置一个值。不要按
请求或按租户切换它：会话、凭据和记忆读的都是同一个数据根，一个进程里的两个
租户会共享状态。每个租户用自己的进程或自己的 Host 来服务。

### 你的应用自己的文件

`getAppDataDir(appId)`（来自 `/coding` 或 `/agent`）在数据根里给你的应用一个
专属目录 `<data root>/apps/<appId>/`，并创建它。

```ts
import { getAppDataDir } from '@kodax-ai/kodax/coding';
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const dir = getAppDataDir('my-app'); // ~/.kodax/apps/my-app/
writeFileSync(path.join(dir, 'window-state.json'), JSON.stringify(windowState));
```

- `appId` 必须匹配 `^[a-z][a-z0-9-]{1,31}$`：小写字母、数字和 `-`，2 到 32 个
  字符，以字母开头。
- `kodax` 和以 `kodax-` 开头的名字是保留名，会抛错。
- 它遵循上面同样的顺序，所以先调用 `setAgentConfigHome` 也会让它跟着移动。
- 这个目录归你的应用所有。KodaX 从不写它，迁移和清理都由你负责。

### 迁移数据根

`/runtime` 里的 `copyKodaXDataRoot({ from, to, exclude?, onProgress?, signal? })`
把数据根复制到新位置：

```ts
import { copyKodaXDataRoot, KodaXDataRootCopyError } from '@kodax-ai/kodax/runtime';

try {
  const { files, bytes, rebasedFiles, skipped } = await copyKodaXDataRoot({ from: oldRoot, to: newRoot });
} catch (error) {
  if (error instanceof KodaXDataRootCopyError) showCopyError(error.code);
  else throw error;
}
```

- 它只复制，从不移动。源目录只会被读取，SDK 从不删除它。
- 目标必须不存在或为空。只要还有 Host 在使用源目录，它就拒绝执行
  （`host_running`），所以先停掉所有客户端。
- `.json` 和 `.jsonl` 文件里指向旧数据根的绝对路径会被改写为新数据根。
- 属于某台机器或某个进程的状态不会复制，比如 Host 自己的运行时文件和锁。
- 复制本身不会切换数据根。之后在应用第一次调用 KodaX 之前，用 `KODAX_HOME`
  或 `homeDir` 指向新数据根。

完整规则、不复制的内容清单和错误码见
[迁移数据根](../../docs/SDK_MIGRATION.md#relocating-a-data-root-copykodaxdataroot)。

## Windows 和 Electron

### 保住终端的输入

在 Windows 上，用 `stdio: 'inherit'` 启动 Electron 的开发脚本，可能让
PowerShell 或 Windows Terminal 无法再接收键盘输入。KodaX 不读 stdin。原因是
Electron 子进程继承了打开的输入句柄。不要给子进程 stdin：

```js
import { spawn } from 'node:child_process';

const electron = spawn(electronBin, [appEntry], {
  stdio: ['ignore', 'inherit', 'inherit'], // stdin 用 'ignore'，不要用 'inherit'
  shell: false,
});
```

要检查导入 Client 对 stdin 的影响，在新终端中进入已安装 SDK 的项目，运行以下命令，比较导入前后的原始模式标记和 data 监听器数量。如果应用使用其他 SDK 入口，将 import 中的包名换成实际入口。

```sh
node --input-type=module -e "const stdin = () => ({raw: process.stdin.isRaw, listeners: process.stdin.listenerCount('data')}); const before = stdin(); await import('@kodax-ai/kodax/client'); console.log({before, after: stdin()})"
```

### 后台进程

你不需要在 KodaX 周围写隐藏控制台的代码。KodaX 在后台启动的进程，比如 Git
探测、提供商 CLI、语言服务器和沙箱辅助进程，都会请求 Windows 隐藏窗口。编辑器、
终端和本来就要交互的命令仍会打开窗口。

### 打包后的 Electron 应用

KodaX 从磁盘文件加载原生辅助程序，无法从 `asar` 归档里读取它们。要把它们解包。
使用 `electron-builder` 时：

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

KodaX 会到 `app.asar.unpacked` 下找每个文件。如果文件不在那里，会在任何沙箱
进程启动之前报错，并在消息里给出文件名。文件渲染器另有要求，见
[可选模块](optional-modules.zh-CN.md#artifact-sdk)。

## 用本地 KodaX 检出目录开发

要让你的应用试用尚未发布的 KodaX，链接一个本地检出目录：

```bash
# 在 KodaX 检出目录里
npm install
npm run build     # 链接指向 dist/，不是源码
npm link

# 在你的应用里
npm link @kodax-ai/kodax
```

- KodaX 每次改动后都要重新运行 `npm run build`，再重启你的应用。
- 撤销：在你的应用里运行 `npm unlink @kodax-ai/kodax`，然后运行
  `npm unlink -g @kodax-ai/kodax`。
- 如果要快照而不是实时链接，在 KodaX 里运行
  `node scripts/release.mjs --pack-only`，再用 `npm install` 安装它生成的
  `.tgz`。这个压缩包只用于本地测试：它只包含你所在平台的原生辅助程序，npm
  也会拒绝发布它。

## 更多

- [Artifact SDK](../../docs/ARTIFACT_SDK.md)：支持的格式和配置。
- [SDK 迁移](../../docs/SDK_MIGRATION.md)：旧调用及其替代，按版本列出（大部分是中文）。
- [CHANGELOG](../../CHANGELOG.md)：每个版本的变化。

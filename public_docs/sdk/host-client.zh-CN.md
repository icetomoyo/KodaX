# 编写 KodaX Host 的客户端

如果你在写一个和 KodaX Host 对话的 UI 或工具，比如 Node 应用、桌面应用或网页，这篇指南就是写给你的。Host 是保存一个人的 Session 并运行他的 Agent 的进程。你的客户端用 v2 协议和它通信，展示它在做什么，并把这个人的要求发给它。

相关指南：选择入口和安装见[概览](overview.zh-CN.md)；每个方法的参数和结果见 [Host 协议参考](host-protocol-reference.md)；运行 Host 见[运行 KodaX Host](../deployment/host.zh-CN.md)；向 Host 出借密钥或工具的后端见[平台后端](host-platform.zh-CN.md)；在你自己的进程里运行 Agent 见[进程内](in-process.zh-CN.md)和[可选模块](optional-modules.zh-CN.md)。

使用其他语言实现客户端时，见 [Host 协议规范和一致性测试夹具](host-protocol-spec.zh-CN.md)。

## 选择入口

| 你想要 | 用 | 从 |
|---|---|---|
| 使用这台机器上的 Host，没有运行时启动它 | `ensureKodaXHostClient` | `@kodax-ai/kodax/client` |
| 在 Node 里通过网络连接 Host | `connectKodaXHost` | `@kodax-ai/kodax/client` |
| 在网页里连接 Host | `connectKodaXHost` | `@kodax-ai/kodax/browser` |
| 在这个进程里运行你自己的 Host | `createKodaXHost`，然后 `host.connect` | `@kodax-ai/kodax/runtime` |
| 在子进程里运行你自己的 Host | `spawnKodaXHostClient` | `@kodax-ai/kodax/client` |

每个入口都返回一个 `KodaXHostClient`，返回时第一条连接已经打开。打不开时，promise 以 `HostProtocolError` 拒绝。这些入口都建立在 `createKodaXHostClient({ open })` 之上，但包里没有导出任何能打开这种连接的东西，所以请用上面的入口。

### 这台机器上的 Host

```ts
import { ensureKodaXHostClient } from '@kodax-ai/kodax/client';

const host = await ensureKodaXHostClient({
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId, instanceSecret: savedSecret },
  onStartupProgress: progress => showProgress(progress),
  onError: error => console.warn(error),
});
```

- 这个 home 没有 Host 运行时，它会启动一个；有一个空闲的旧版本 Host 时，它会替换掉。之后 Host 退出了，客户端会再次启动它。
- `homeDir` 是包含 `.kodax` 的目录，和 CLI 的 `--home` 一样。`daemonStartupTimeoutMs` 限制启动最多花多久。
- `userInputTimeoutMs` 设定这次调用启动的 Host 上，向人提的问题最多等多久。默认 `0` 表示一直等。已经在运行的 Host 保留它自己的设置。
- `instanceId` 和 `instanceSecret` 让 Host 在重启后认出你的应用，它的工作仍然归它所有。每次安装存一次。
- `exitWhenIdle: true` 让这个客户端启动的 Host 在最后一个客户端离开约 30 秒后停止，除非它还有工作。
- `onError` 接收没有哪个调用会告诉你的事，比如一次失败的重连。
- 启动不了或用不了 Host 时，它以 `unavailable` 拒绝，`reason` 说明原因。`retryable` 表示重试是否有用。取消的启动以 `cancelled` 拒绝。

| `reason` | 含义 |
|---|---|
| `startup_timeout` | Host 没能在 `daemonStartupTimeoutMs` 内就绪。 |
| `host_busy` | 一个较旧的 Host 有工作在做，而它只会旧协议，所以暂时既不能用也不能替换。 |
| `host_too_old` | 另一份安装运行着协议 v2 之前的 Host。从那份安装停掉它（错误消息里写了命令），或者更新那份安装。 |
| `client_too_old` | 这个进程加载的 KodaX 比已安装的旧。重启它。 |
| `home_private` | 有程序在这个 home 上运行着自己专用的 Host。关掉那个程序，或者换一个 home。 |
| `host_unhealthy` | 有 Host 占着这个 home，但它的回答对不上它自己。 |
| `startup_failed` | Host 进程没能启动。消息里写了原因。 |
| `connect_failed` | Host 在运行，但连不上。 |

本地连接的角色是 `owner`，它的回答里带有这台机器上的路径，所以客户端的类型是 `KodaXHostClient<'local'>`。它用 `projectRoot`（绝对路径）指定项目。它还能管理 Host 本身，用的是 `host.get`、`host.preflight` 和 `host.stop` 这类方法。

#### 启动进度

`onStartupProgress` 接收启动器的阶段：`checking`、`starting`、`upgrading`、`waiting`（带 `reason`：`connected_clients`、`host_starting` 或 `host_stopping`）、`initializing`（带 `phase`：`modules`、`extensions`、`runtime`、`recovery`、`mcp`、`sessions`、`a2a` 或 `listener`）、`connecting` 和 `ready`。`ready` 表示客户端可以用了，不表示已经画出了什么。回调不会被等待，它抛出的错误会被忽略。客户端重启 Host 时，它会再次被调用。

### 通过 stdio 连接共享 Host

任意语言编写的桌面应用都可以和 CLI、Space 共用用户的提供商、凭据、技能与会话。用独立管道启动 `kodax host connect --stdio`。探测支持情况时运行 `kodax host connect --help`，确认退出码为 0 且用法行包含 `kodax host connect`。这不会启动 Host。部分旧版只显示命令组帮助。

- 默认使用 `KODAX_HOME` 或用户的默认数据根。传 `--home <dir>` 时使用 `<dir>/.kodax`。`--timeout-ms` 限制启动时间，默认 60000 毫秒。`-m`/`--provider`、`--model`、`--user-input-timeout-ms` 与 `--exit-when-idle` 只影响本次新启动的 Host。
- 每行发送一帧 UTF-8 JSON-RPC。先发送 `kodax/2` 的 `initialize`，省略 `auth`，桥接进程负责 IPC 鉴权。从 stdout 读取帧，同时读取 stderr 诊断。错误和退出码见 [stdio 绑定](host-protocol-reference.md#the-stdio-binding)。
- 为每个并发窗口分配独立的 `(instanceId, instanceSecret)`，仅在同一窗口重连时复用。同时使用同一对身份会让新连接替换旧连接（`4409 replaced`）。
- 关闭 stdin 即可断开，共享 Host 继续运行。断线后需重新启动桥接进程、握手、恢复订阅，并用 `lease.resume` 恢复保留的租约。结果未知的命令要先核对执行情况再决定是否重发。
- Windows 上直接启动可执行文件，或用 Node 运行包内的 `scripts/kodax-bin.cjs`，避免 `cmd.exe /C kodax.cmd`。建议不套 Job Object。如果使用 Job，必须启用 `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`，否则应用退出时带有 `KILL_ON_JOB_CLOSE` 的 Job 可能一并结束共享 Host。

### 网络上的 Host

```ts
import { connectKodaXHost } from '@kodax-ai/kodax/client'; // '@kodax-ai/kodax/browser' in a page

const host = await connectKodaXHost({
  url: 'https://alice.workspaces.example.com',
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId },
  credential: async () => (await fetch('https://app.example.com/api/kodax-token')).text(),
});
```

- `url` 是 `http`、`https`、`ws` 或 `wss`。没有路径的地址会补上 `/v2`。
- `credential` 返回一个 JWT。每次连接都会调用它；token 的有效期过了 80% 时，还会再调用它来续期。它抛出错误时，首次连接会失败，重连则稍后再试。续期失败会交给 `onError`。
- 和 Host 配对过的浏览器不传 `credential`，由 cookie 证明身份。Host 自己提供的页面把 `location.origin` 作为 `url` 传入。
- 这里必须传 `instanceId`：4 到 128 个字母、数字、`_` 或 `-`。`instanceSecret`（32 到 256 个字符）可选；不传时，租约随每条连接结束。
- `instanceId` 和 `instanceSecret` 相同的两条连接是同一个客户端，Host 会永久关闭较旧的那条。给每个浏览器标签页各自的身份。
- Node 需要 22.4 或更高版本，因为要用全局 `WebSocket`。

Token、角色、来源和配对都在 Host 一侧设置：见[运行 KodaX Host](../deployment/host.zh-CN.md)和[远程访问](../deployment/remote-access.zh-CN.md)。

### 自己的 Host

Agent 归你的应用所有、别人不该碰到它的会话时，运行一个只服务你的应用的 Host。它和 `kodax host serve` 是同一个 Host，所以本指南后面的内容都适用。

**给它一个自己的 home。** `home` 就是数据根本身（`KODAX_HOME` 指向的那个目录），要用绝对路径。你的 Host 运行期间，别的 Host、CLI 或应用都不能服务这个 home：它们会立刻失败，并说出你的应用的名字。如果指向 `~/.kodax`，在它关闭之前，这个人的 CLI 和 KodaX Space 都用不了。这个 Host 不开 socket，不写 token，也不提供 A2A 或网络服务。

在这个进程里：

```ts
import { createKodaXHost } from '@kodax-ai/kodax/runtime';

const kodax = await createKodaXHost({ home: path.join(app.getPath('userData'), 'kodax') });
const host = await kodax.connect({ client: { name: 'my-app', version: '1.0.0', instanceId: savedId } });
// ... 按本指南其余部分使用 host ...
await kodax.close();
```

- `connect` 返回一个角色为 `owner` 的 `KodaXHostClient<'local'>`，不需要 token。想连多少个客户端都可以；每个 `instanceId` 是一个客户端。
- `close()` 给 Run 一段有上限的时间收尾，然后结束客户端并交出 home。Host 结束时 `closed` 会落定，客户端用 `host.stop` 停掉它时也一样。之后这个进程可以再创建一个 Host。
- 一个进程一个 Host。已有一个在运行时，再调用 `createKodaXHost` 会被拒绝，错误里给出正在使用的 home；要运行多个，就用子进程。
- Host 从不结束你的进程，不安装信号处理器，也不写 stdout 或 stderr。`close()` 时它结束它自己启动的子进程，不碰别的。
- `defaultProvider`、`defaultModel`、`permissionTimeoutMs` 和 `userInputTimeoutMs` 的含义和 `kodax host serve` 里一样。

**你自己的工具策略。** v2 没有 `beforeToolExecute` 回调，取代它的是扩展的 `tool:before` 钩子。它在每个 Run 的每次工具调用上运行，在已保存的授权之后、所有权限模式下都运行，Full Access 也不例外。`extensions` 接受你进程里以函数形式给出的扩展，所以钩子可以用你应用自己的状态：

```ts
const kodax = await createKodaXHost({ home, extensions: [(api) => {
  api.hook('tool:before', ({ name, input, sessionId, executionCwd }) => {
    if (name === 'bash' && !policy.allows(sessionId, input)) return { decision: 'ask', reason: 'Not on the allow list.' };
    return undefined;
  });
}] });
```

- 什么都不返回，调用照常进行；返回字符串，调用被拦下，这段文字作为工具结果；返回 `false`，调用被拦下并给出标准提示。
- 返回 `{ decision: 'ask', reason }` 会去问人：客户端看到一个带你的原因、没有 `grantSuggestions` 的 `permission` 交互，只能用 `allow_once` 或 `reject` 回答。任何一个钩子拦下都优先。
- `sessionId` 是用户开启的那个 Session，子 Agent 发起的调用也报它。`executionCwd` 是调用运行的目录。
- `tool:before`、`tool:after` 与 `path:read` 钩子上下文还提供可选的 `actorPath`（规范子 Actor 路径，如 `/root/researcher`）与 `actorTurnId`，在子 Agent 调用工具时（含 `script_exec` 嵌套调用）填充，根 Run 省略这两个字段；因此 `actorPath !== undefined` 即可识别子 Actor，同时保持 `sessionId` 为父会话 ID 不变。
- 每个函数的形状和扩展文件的默认导出一样。它们在 home 自己的扩展之后运行，`extension.reload` 后依然保留。其中一个抛错，`createKodaXHost` 就失败。
- `spawnKodaXHostClient` 和其他 Host 只接受放在 home 里的扩展文件。

**你自己的工具。** 同样的函数可以用 `api.registerTool` 添加工具。工具在你的进程里运行，每个 Session 的 Run 都能用：

```ts
api.registerTool({
  name: 'lookup_order',
  description: 'Finds an order by its id.',
  input_schema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
  sideEffect: 'readonly',
  toClassifierInput: (input) => `lookup_order ${JSON.stringify(input)}`,
  handler: async (input) => orders.describe(String(input.id)),
});
```

- `handler` 返回模型读到的文字、`KodaXToolResultContentItem[]` 数组（`{ type: 'text', text }` 与 `{ type: 'image', path, mediaType?, retention? }`），或 `StructuredToolResult`（`{ content, isError?, metadata?, handoff?, endRun? }`）。带 `retention: { slot, keepLatest, evictAt?, label? }` 的图片会被 Host 自动 pin 进 Session 的 `.media` 目录并登记 `VisualObservation`；同槽位图片超过滞回高水位 `evictAt`（默认 `max(keepLatest * 2, keepLatest + 2)` 以保护 Prompt Cache，传 `evictAt: keepLatest` 则为严格滑窗）时，更早的帧在发往模型前自动折叠为带 `observationId` 的占位文本，规范历史仍完整保留原图，模型需要时可用 `visual_inspect` 回看。
- 工具定义的可选字段：`scriptCallable`（扩展与出借工具默认 `true`，设 `false` 表示仅限顶层直调、不可进 `script_exec`）、`deferLoading: true`（低频工具从第一轮起不进 `tools[]`，经 `tool_search` 按需取回 schema）与 `describeForReview`（为 Auto 审查者补充目标事实）。返回 `endRun: { reason? }` 可在当前工具批次结算后正常结束 Run（不再采样模型）；返回 `handoff` 则挂起等待人工接管。
- `sideEffect` 说明工具会改变什么。Plan 模式只运行 `readonly` 工具。其他工具的调用和 KodaX 自带工具一样要经过审批。
- `toClassifierInput` 是一行简短说明，告诉 Auto 模式的审查器这次调用做什么。不要放文件内容和密钥。
- 和 KodaX 工具同名的工具会取代它。
- 不在你进程里的后端改用 [`host_tool` 租约](host-platform.zh-CN.md#出借工具)出借工具。

#### 从 `runKodaX` 换到自己的 Host

| 用 `runKodaX` 时 | 用自己的 Host 时 |
|---|---|
| `events.beforeToolExecute` | 上面的 `tool:before` 钩子 |
| `context.assertReadablePath` | 扩展的 `path:read` 钩子（`api.hook('path:read', ...)`）在目录展开和文件读取前统一拦截 `read`、`glob`、`grep` 与 `assertReadablePath`；`bash` 通过 `tool:before` 管控。 |
| 扩展运行时的 `registerTool` | 上面的 `api.registerTool` |
| `context.excludeTools` | Session 的 `policy.tools`，列的是留下的工具。见[去掉哪些](host-platform.zh-CN.md#用-session-策略设上限)。 |
| `context.prompt` | Session 的 `policy.prompt`，`kodaxGuidance` 和 `context` 含义相同 |
| `context.resolveShellPermissionMode` | `session.settings.update` 的 `permissionMode` |
| `context.shellExecution` | `session.settings.update` 的 `shellExecution` |
| `runWithProviderCredential` | `provider.key.set`，或者用[凭证租约](host-platform.zh-CN.md#出借凭证)把密钥留在你的应用里 |
| `verifyProviderCredential` | `provider.verify` |
| `options.compaction` | 压缩自动进行。`session.settings.update` 的 `compactionTriggerPercent` 和 `compactionTriggerTokens` 决定何时开始；`session.compact` 立即压缩。 |
| 结果里的 `usage` | `stats.get`、`stats.requests` 和 `stats.tools` |
| `session.storage` | Host 把每个 Session 都存在自己的 home 里 |

进程里的 Host 和进程的其余部分共享下面这些，而且这种共享不会去掉：

- **数据根。** Host 运行期间，它就是整个进程的数据根：你进程里其他 KodaX 库调用读写的也是 Host 的 home。
- **环境变量。** home 的 `config.json` 设置的 `KODAX_*` 变量会写进 `process.env`。
- **注册表和服务。** 提供商和工具注册表、语言服务器，以及 Windows 上的进程辅助程序。

你用 `setKodaXDiagnosticSink` 设置的接收器照常工作：它会收到进程里的每条诊断，Host 还会把它们写进自己 home 里的日志。如果这种共享不适合你，就用子进程。

在子进程里：

```ts
import { spawnKodaXHostClient } from '@kodax-ai/kodax/client';

const host = await spawnKodaXHostClient({
  home: '/var/lib/my-app/kodax',
  client: { name: 'my-app', version: '1.0.0', instanceId: savedId },
});
// ... 使用 host ...
host.close(); // 结束子进程
```

- 它接受 `createKodaXHost` 的选项，外加 `client`、`onError` 和 `recoveryLeases`。它用同一个 Node（在 Electron 里以 Node 方式运行）和加载它的那份 KodaX 启动 `kodax host serve --stdio`。
- 子进程只服务这个客户端，不和你的进程共享任何东西。关闭客户端就会结束子进程。子进程死掉时，客户端会在同一个 home 上再启动一个并恢复，就像任何一次断线之后那样。`onError` 会收到它死掉的原因。
- 首次启动最多可能花 60 秒，超时后以 `unavailable` 失败；错误里会引用子进程写到 stderr 的内容。
- 在 Windows 上，子进程和你共用控制台，所以在那里按 Ctrl+C 也会停掉它，然后客户端会再启动一个。在其他平台上，它运行在自己的进程组里。

不是用 Node 写的应用可以自己运行 `kodax host serve --stdio --home <dir>`，它服务的是 `<dir>/.kodax`；绑定规则见[协议参考](host-protocol-reference.md#the-stdio-binding)。

## 握手告诉你什么

`host.handshake` 是 Host 给当前连接的授权：

| 字段 | 含义 |
|---|---|
| `role` | `owner`、`user` 或 `service`。只用于显示和诊断。 |
| `subject` | 凭证指名的是谁。 |
| `host` | Host 的 `id` 和 `version`。 |
| `methods` | 这条连接可以调用的全部方法。 |
| `features` | 可选功能。这个 Host 不发送任何功能。 |
| `locks` | Host 运营者为这条连接锁定的设置，比如 `fullAccess`。 |
| `limits` | `maxFrameBytes`，以及存在时的 `idleTimeoutMs`、`blobChunkBytes`、`maxBlobBytes`、`blobQuotaBytes`。 |
| `expiresAt` | 凭证何时到期，单位是 UTC 毫秒。不过期时没有这个字段。 |

根据 `methods` 和 `locks` 决定提供什么，不要根据 `role`：一个角色能做什么，可能随 Host 版本变化。每次重连后重新读取握手。

```ts
const can = (method: string) => host.handshake.methods.includes(method);
const showSettings = can('session.settings.update');
const showFullAccess = !host.handshake.locks.includes('fullAccess');
```

## 核心流程

每个调用都经过 `host.call(method, params)`。命令（会改变东西的调用）带一个 `requestId`，用 `createRequestId()` 生成。时间都是 UTC 毫秒。游标和修订号是不透明的：原样传回，不要解析。Host 会拒绝它不认识的参数。结果里你不认识的字段，忽略即可。

### Session

```ts
import { createRequestId } from '@kodax-ai/kodax/client';

const { session } = await host.call('session.create', {
  requestId: createRequestId(), project: 'app', title: 'Fix the build',
});
```

- `project` 是 Host 工作区里的路径。本地 owner 改用 `projectRoot`。
- `session.list` 用 `limit` 和 `cursor` 分页，按 `project`、`tag`、`surface`、`includeArchived` 和 `includeTemporary` 过滤。`temporary: true` 会话在 `session.list` 和 `host.observeHost` 中默认隐藏；传入 `includeTemporary: true` 可列出存活的临时会话。`session.get` 读取一个 Session（按 id 访问不受隐藏影响）。
- `session.archive`、`session.unarchive` 和 `session.delete` 各自指定一个状态，所以重复发送不会改变什么。

### 跟随 Session 视图

```ts
const observation = await host.observeSession(session.id, {
  onView: (view, { reset }) => render(view, reset),
  onClosed: reason => showClosed(reason),
});
```

- 每次变化后，`onView` 都会拿到完整的视图；客户端替你应用 Host 发来的补丁。第一份视图到达后，promise 才完成。重连后，客户端重新订阅并发出一份新视图。
- 第二个参数说明这份视图处在哪里：`epoch` 和 `reset`。视图与观察者上一次拿到的不在同一个 epoch 时，`reset` 为 true：Host 重启了，或者 Session 被回退、切到了另一个分支。重连后仍在同一个 epoch，不算 reset；压缩 Session 也不换 epoch。
- `onClosed` 表示 Host 永久结束了这个视图，比如 Session 被删除了。
- `observation.close()` 停止跟随。它不会停止任何 Run。

视图（`HostSessionView`）包含 `items`（对话）、`session`、`runs`、`queue`（等待中的输入）、`interactions`、`settings`（实际生效的设置）、Session 启动的 `workflows`，以及存在时的 `activity`、`contextBudget` 和 `sandbox`。带 `textTotal` 的条目只包含文本的末尾；用 `item.read` 分页读取全文。工具条目的 `tool.change` 说明文件工具改了什么。只用于显示的值，比如条目的 `type`，是开放的字符串：遇到不认识的条目类型，显示它的文本。

`items` 只放最新的 150 项。要显示更多，就留住离开视图的条目，更早的用 `history.read` 读：

- 同一个 epoch 里，`settled` 的条目离开视图，是滑出了窗口。对话里还有它，`history.read` 用同一个 id 返回它，Run 还在进行时也一样。留着它。
- `live` 的条目离开视图，是被丢弃或替换了，比如 provider 请求重试了。丢掉它。
- 遇到 `reset`，丢掉留下的一切，包括滑出窗口的条目，再重新读历史。

有些条目只给人看，`history.read` 永远不会返回：提示、Run 的错误，以及旁聊报告（视图只显示最新的 8 条）。任务结果，以及旧版本保存的没有 id 的消息，在 `history.read` 里的 id 可能和视图里不同。

命令的回答和它引起的视图变化，到达顺序不确定。按 id 对应它们，比如用户条目的 `inputIds`。

`host.observeHost({ onView })` 用同样的方式跟随 Host 文档：最近的 Session（含 `titleSource` 和
`lastRun.summary`）、正在工作的 Run，以及任何 Session 里等人回答的事项。它不会继续文档里列出的
Run，只有 Session 视图会。

`host.observeActor(sessionId, actorPath, { onView })` 通过 `view.subscribe`（`target.kind: 'actor'`）
订阅单个子 Agent 的轮次、实时进度、输出与错误，条目形状与 Session 视图复用同一 `ViewItem`。
它给的是子 Agent 最近的进度和输出，不是完整对话：Host 对运行中的子 Agent 只保留有限的窗口，
长时间运行的子 Agent 不会让视图无限增长。
调用 `session.rename`（`{ requestId, sessionId, title? }`）可手动重命名或重新生成 Session 标题。

用户亲自输入的 Run 完成后，Session 视图可能带 `suggestion`（`{ text, runId }`），即对用户下一句话的猜测。
把它作为输入框里的灰色提示显示，只在用户按明确的键时填入（REPL 用 `Tab` 或 `→`）。
空输入框按 Enter 什么都不发，没看提示的用户不会误发出去。下一条输入被接受时 Host 清掉 `suggestion`。
`config.update({ nextStepSuggestion: false })` 关闭。

### 提交输入

```ts
const { input } = await host.call('input.submit', {
  requestId: createRequestId(), sessionId: session.id, text: 'Run the tests and fix what fails.',
});
```

- `requestId` 就是这条输入的 id。在知道输入的结果之前，一直保留它。
- 回答是输入的状态，而不是它的结果：`queued`、`submitted`（带 `runId`）、`withdrawn` 或 `dropped`。
- `delivery` 是 `immediate`、`after_turn`、`steer` 或 `redirect`。`steer` 和 `redirect` 用 `targetRunId` 指定一个 Run。
- `input.get` 再次读取一条输入。`input.withdraw` 撤回一条排队中的输入，并返回它的文本。

### 回答交互

Run 可以停下来问这个人一些事。问题出现在视图的 `interactions` 里，连到这个 Session 的每个客户端都能看到。第一个有效的回答决定结果。

| `kind` | 询问 | 用 `response` 回答 |
|---|---|---|
| `question` | 从 `options` 里选一个，或输入文字 | `{ kind: 'question', answer }` |
| `question_multi` | 一次问几个问题 | `{ kind: 'question_multi', answers }`，以每个问题的文本为键 |
| `question_input` | 输入文字 | `{ kind: 'question_input', text }` |
| `permission` | 批准一次工具调用 | `{ kind: 'permission', decision }` |

```ts
await host.call('interaction.respond', {
  requestId: createRequestId(), interactionId: interaction.id,
  response: { kind: 'permission', decision: { type: 'allow_once' } },
});
```

- 权限请求的 `request` 给出 `toolName`、`reason`、`risk` 和 `inputPreview`。工具要改文件时，`diff` 里有 `path`、`added` 和 `removed` 行数，以及 `unified` 差异块。把它们显示出来。
- `decision.type` 是 `allow_once`、`reject`（可带给模型看的 `reason`），或 `allow_session` / `allow_always`，后两者要带 `suggestionId`，值为请求的某个 `grantSuggestions` 的 `id`。
- 有的请求不带 `grantSuggestions`，回答只覆盖这一次调用。Full Access 下只有删除重要文件夹这样询问（ADR-092）：递归删除磁盘根目录、磁盘或主目录下的顶层文件夹、主目录、项目根目录或其上级，以及选中其中一个文件夹全部内容的通配（如 `rm *`）。已保存的授权不会匹配它。
- `{ kind: 'skip' }` 让问题保持未回答。`{ kind: 'dismiss' }` 关闭它：问题算作未回答，权限算作拒绝。遇到不认识的 `kind`，不要回答。
- 回答的 `status` 是 `answered`、`unanswered`、`dismissed`，或者另一个回答先到时的 `already_resolved`。

### 读取 Run 的结果

Run 在有 `outcome` 之前都算进行中。根据它判断，不要根据 `phase`。

```ts
import { HostProtocolError } from '@kodax-ai/kodax/client';

async function waitForOutcome(runId: string) {
  for (;;) {
    try {
      const { run } = await host.call('run.wait', { runId, timeoutMs: 60_000 });
      return run.outcome;
    } catch (error) {
      if (!(error instanceof HostProtocolError) || error.kodaxCode !== 'timeout') throw error;
    }
  }
}
```

- `run.wait` 在 Run 有了结果时回答，或者过了 `timeoutMs`（最多 60 秒）以 `timeout` 失败。Run 会继续；再问一次即可。
- `outcome.status` 是 `completed`、`failed`、`cancelled`、`interrupted` 或 `unknown`。`unknown` 不是成功：Host 暂时还说不准。
- `outcome.effects` 说明 Run 在对话之外改了什么是否已知。`code` 对程序是稳定的——例如触及 `budget.maxDurationMs` / `budget.maxTokens` 时的 `time_limit` / `token_limit`（`status: 'interrupted'`），以及开启 `budget.wrapUpOnLastIter: true` 末轮无工具收尾时的 `iteration_limit_wrapped_up`（`status: 'completed'` 且带回 `finalText`）。`budget`（`maxTokens`、`wrapUpOnLastIter`）、`allowPrivateNetwork` 见 [Session 策略](host-platform.zh-CN.md#用-session-策略设上限)；单工具 `timeoutMs`、`lease.cancel` 与 `answerToolCalls((call, { signal }) => ...)` 见[出借工具](host-platform.zh-CN.md#出借工具)。
- `outcome.failure.historyRejected: true` 表示该 Session 的上一个 Run 也以同样的 Provider 内容拒绝结束，历史很可能是原因。可以提示用户用 `session.recover` 继续；Host 不会自动改动任何东西。
- 收到 `notice.code: "output_limit_continuing"` 时继续等待。即使只生成了思考块，Host 也会尝试自动续写，最多三次，耗尽时发出 `output_limit_exhausted`。即使错过通知，也应以 Run 结果为准。`status: "interrupted"` 且 `code: "output_limit"` 表示答复未完成，可将 `finalText` 保存为部分结果。若始终没有公开正文，则省略 `finalText`。
- `finalText` 直接拼接同一回答的各续写段。工具调用前的文字不计入后续答复。`finalTextTruncated` 仅表示预览超过 64,000 个 UTF-16 单元。各续写段共用同一条 assistant 项，用已结算的该项 ID 调用 `item.read`，按 `nextCursor` 逐页读取并直接拼接即可得到全文。`run.list` 不包含预览。

### 停止 Run

带 `requestId` 和 `runId` 调用 `run.stop`，请求停止一个 Run。回答只说明请求已记录；Run 怎么结束的，看 `outcome`。带 `ifRunId` 的 `session.cancel` 停止 Session 的所有 Run，但只在那个 Run 仍是它当前的 Run 时生效，所以迟到的停止不会结束之后才开始的工作。后台工作继续运行，见下文。

### 后台工作、唤醒和定时任务

Session 可以在没有用户输入时开始一轮。后台命令结束、子 Agent 或 Workflow 报告、Monitor 输出、定时任务到点、别的 Session 发来消息，都会唤醒它：空闲的 Session 开一轮，正在跑的一轮在下一步收到。视图和历史里，这样的一轮以 `task_completed` 类型的条目开始，文本说明发生了什么；子 Agent 或 Workflow 的报告还带 `task`。把它显示成事件，不要当作用户说的话。

- 视图的 `wake` 说明有几条在等（`pending`），`held` 说明为什么现在不开一轮：`stop`（用户停过一轮，Session 自己的后台工作等用户下一次输入）、`limit`（连续 20 轮没有用户，用户下一次输入放行）或 `client`（`waitingFor` 说明客户端要借出什么）。不认识的原因按暂停显示。
- 视图的 `backgroundShells` 列出本 Session 的后台命令：运行中的排前面，结束的保留至多 50 条供回看。每条带 `status`（`running`、`done`、`failed` 或 `stopped`；缺省按 `running` 读），结束的带 `endedAt`，通常还有 `exitCode`。还在干活的子 Agent 是 `actor.tree` 里带 `parentPath`、`state: 'running'` 和 `currentTurnId` 的条目；以它的 `path` 作 `actorPath`、带这个 `turnId` 调 `actor.interrupt` 停一个。
- Stop 只结束这一轮和它的前台工作。`session.background.stop` 带 `shellId` 停一条命令，不带则停这个 Session 的全部后台工作。`session.archive` 也会停掉它们。
- 想像 REPL 那样退出前询问：握手的 `lifecycle` 说明 Host 是否比客户端活得久（`persistent`）；上面的列表说明还有什么在跑；`session.background.stop` 停掉它们。
- `schedule.create` 接收 `prompt`，以及五段 `cron`（Host 本地时间）或 `delaySeconds`（至少 60）之一；用 `schedule.list` 和 `schedule.delete` 管理。Host 运行时才触发；停机期间错过的在启动时补一次。`schedule.create` 不会重发，因为再发一次就是第二个定时任务。

### 暂停、恢复与人工接管（Handoff）

Run 支持在原子工具边界安全挂起等待人工操作，既支持客户端主动接管，也支持工具或策略钩子被动求助，不强杀在途工具，且支持 Host 冷重启恢复（协议 revision 3）：

- **主动接管**：调用 `run.pause({ requestId, runId, reason? })` 请求软暂停。正在执行的工具批次会先自然完成并落盘 `tool_result`，随后 Run 进入 `waiting: { kind: 'paused', since, reason? }`。人类操作完成后调用 `run.resume({ requestId, runId, note?, attachments?, localAttachments?, leases? })` 在同一个 Run 上续跑，可附带人类备注与最新截图（自动入库为 `VisualObservation`）。
- **被动接管**：进程内工具（`api.registerTool`）可返回 `{ content, handoff: { reason, instructions?, category?, target? } }`（`StructuredToolResult`），先落盘结果再挂起并生成一条 `kind: 'handoff'` interaction；或者在 `tool:before` 钩子中返回 `{ decision: 'handoff', reason, instructions?, category?, target? }`（优先级 `block > handoff > ask > allow`），跳过执行该工具并直接挂起请人接管，交还后不会自动重放被拦截工具。
- **响应接管**：通过 `interaction.respond` 发送 `{ kind: 'handoff', status: 'completed' | 'cancelled' | 'failed', note?, attachments?, localAttachments? }` 续跑；发送 `dismiss` 等价于 `cancelled`。Host 重启后待答 `handoff` interaction 会自动重新出现在 `interaction.list` 与会话视图中。
- **挂起期间行为**：Run 的 `maxDurationMs` 计时暂停，`run.wait` 不提前结束，`steer` 返回 `conflict`，`run.recover` 不会自动解挂 `paused` / `handoff`，`run.stop` 可随时干净终止。远程 `user` 连接通过 `blob.*` 传 `attachments`（`BlobAttachment`），`localAttachments` 仅限本机 `owner` 连接；`service` 连接可调 `run.pause`/`run.resume`，但不能应答 `interaction.respond`。

### 读取历史

- 不带游标的 `history.read` 返回最新的一页，最旧的条目在前。`nextCursor` 读它前面的一页，`newerCursor` 读后面的一页。它的条目和视图条目形状相同。
- `history.search` 在 Session 的当前活动分支内查找文本（包含已压缩的祖先轮次，自动排除 edit/retry 留下的废弃分支）。用 `around: { itemId: hit.itemId }` 调用 `history.read`，就能打开命中结果所在的那一页。
- 以 `resync_required` 失败的游标或 id 属于 Host 已不再保留的对话。从最新一页重新开始。

### 修改设置

```ts
const { revision } = await host.call('session.settings.get', { sessionId });
await host.call('session.settings.update', {
  requestId: createRequestId(), sessionId, ifRevision: revision,
  patch: { permissionMode: 'accept-edits', effort: null },
});
```

- `session.settings.get` 返回这个 Session 自己的选择。视图的 `settings` 显示实际生效的设置，包括 Host 默认值。
- `null` 清除一项设置，让它重新跟随 Host 的默认值。
- 带 `ifRevision` 时，如果设置在你读取之后变了，更新会以 `conflict` 失败。重新读取，再做决定。
- 被锁定的设置会以 `forbidden`（reason 为 `locked`）拒绝。
- `patch.workMode`（`'agent' | 'coding'`，默认 `'coding'`）选择工作面，并在首次 Run 接纳后锁定（`workModeLocked`）。`patch.toolMode`（`'script' | 'direct'`，默认 `'script'`）独立选择工具编排方式，不受 `workModeLocked` 锁死，可在任意空闲边界切换，设 `null` 恢复默认 `'script'`；旧值 `workMode: 'script'`、`'code_mode'` 与 `'code_mode_only'` 均以 `invalid_params` 拒绝。
- `provider.list` 和 `provider.reasoning.efforts` 用来填充模型和推理强度的选择器。
- `patch.shellExecution` 只有 `owner` 能发，设置这个 Session 的命令用什么 shell 和环境，和[进程内](in-process.zh-CN.md#shell-执行)的 `context.shellExecution` 一样。`environment.inherit: 'none'` 只给命令留下操作系统需要的变量，`denyPatterns` 按名字去掉变量，比如你的应用放在环境里的密钥。
- `patch.writableRoots` 和 `patch.readOnlyRoots` 同样只限 `owner` 设置，各最多 16 个已存在的绝对目录（仅会话级生效，不写入 `config.json`）。`readOnlyRoots` 允许在项目目录或 `writableRoots` 内打只读洞，但不能等于或包含项目根或任意 `writableRoot`（否则报 `invalid_params`）。`write`/`edit`/`undo`（含符号链接）在所有权限模式（含 `full-access`）下均硬拒绝写入 `readOnlyRoots`；`plan`/`accept-edits`/`auto` 模式下 Shell 沙箱通过 `denyWrite` 拦截写入（Windows 上同时为外部只读目录补充 `allowRead`），而 `full-access` 保持直连宿主机 `bash` 执行。

## 对话的更多能力

### 重试、编辑和分支

Session 的对话是一棵树。`session.lineage.get` 读取它，最旧的条目在前；`activeEntryId` 是下一个 Run 接着往下走的位置。下面三个命令移动对话，Session 运行时都会以 `conflict` 失败。

| 你想 | 调用 | 其余部分会怎样 |
|---|---|---|
| 在新 Session 里重试或编辑一条消息 | 带 `turn` 和 `before: true` 调 `session.fork`，再对新 Session 调 `input.submit` | 源 Session 保持原样。 |
| 原地重试或编辑 | `session.rewind` 回到它之前的那一轮，再 `input.submit` | 之后的轮次离开对话。 |
| 回到另一条分支 | `session.branch.select` | 离开的分支仍留在树里。 |

`turn` 来自 `history.resolveTurn`：

```ts
// 在新 Session 里编辑用户消息 `itemId`。
const { turn } = await host.call('history.resolveTurn', { sessionId, turn: { kind: 'item', itemId } });
if (turn) {
  const { session: copy } = await host.call('session.fork', {
    requestId: createRequestId(), sessionId, turn: turn.ref, before: true,
  });
  await host.call('input.submit', { requestId: createRequestId(), sessionId: copy.id, text: editedText });
}
```

- `turn.kind` 是 `latest`、`previous`、`index`（从最旧的一轮数起，最旧的是 0）或 `item`（视图或历史条目所在的那一轮）。没有匹配的轮次时，返回 `unavailable` 而不是 `turn`。
- `ref` 代表你读到的那份对话。如果对话之后变了，命令以 `resync_required` 失败；重新解析这一轮。
- 想原地重试最新的回答：解析 `{ kind: 'previous' }`，rewind 到它，再提交一次那个问题。只有一轮的 Session 没有上一轮；改用 `before: true` fork 它。
- `session.rewind` 和 `session.branch.select` 也接受树里的 `entry`，同时带上你读到的 `activeEntryId` 作 `ifActiveEntryId`。对话已经往前走了时，它们以 `resync_required` 失败。
- `session.branch.select` 带 `summarize: true` 时，会在目标条目之后放一段离开的分支的摘要，让模型知道试过什么。
- `session.lineage.label` 给条目起名字。名字可以代替条目的 id。
- 它们都不会撤销工具在磁盘上做的改动。
- rewind 或切换分支之后，跟随的视图会带 `reset` 到达。

`session.recover` 从这个 Session 的摘要新建一个 Session，摘要不调用模型生成。它用于无法继续的对话，比如 Run 以 `historyRejected` 失败的那种。

### 旁聊

`session.side.open` 返回一个 Session 的旁聊：一个独立的 Session，能读到目前为止的对话，但不会改动它。像对任何 Session 一样向它提交输入。再次请求会得到同一个旁聊；对话的每条分支、每个客户端身份各有一个。旁聊的 `session.sideChat` 指明它从哪个 Session 打开。

### 目标

目标让 Session 朝一个目的持续工作。目标处于 `active` 时，模型在达成目标之前停下的 Run 会继续。

```ts
await host.call('session.goal.create', {
  requestId: createRequestId(), sessionId, objective: 'packages/api 的测试全部通过。', tokenBudget: 2_000_000,
});
```

- 目标从下一个 Run 开始生效。可以在新 Session 收到第一条输入之前创建目标，也可以在没有运行的 Session 上创建。
- `status` 是 `active`、`paused`、`budget_limited`（用完了 `tokenBudget`）、`blocked`（模型报告了障碍，写在 `blocker` 里）或 `complete`。
- 一个 Session 同时只有一个目标。Session 空闲时，`session.goal.pause`、`resume` 和 `clear` 改变它。`session.goal.get` 读取它，包括 `tokensUsed` 和 `timeUsedSeconds`。
- 带 `tokenBudget` 的 `session.goal.resume` 给目标设定这个上限，也能让 `budget_limited` 的目标继续。上限必须大于 `tokensUsed`。
- `session.goal.charge` 把 Session 之外为这个目标花掉的 `tokens` 记到目标上，例如你为它运行的其他 Session，使它们计入 `tokenBudget`。Session 运行时也可以调用：Run 在下一步或结束时把它们加上。SDK 不会自动重发它；读取目标即可知道是否已计入。

**Session 之外的工作。** 模型把工作交给 Session 之外的地方（例如其他 Session 或你应用的队列）然后停下等待时，`active` 的目标会立刻让 Run 继续。KodaX 只会自己等待 Session 自己的子 Agent。对其他工作，用你进程里扩展的两个钩子让目标等待；`pending` 代表你应用自己的记录：

```ts
api.hook('goal:before-continue', ({ sessionId }) => (pending.has(sessionId) ? false : undefined));
api.hook('tool:before', ({ name, input, sessionId }) => {
  if (name !== 'update_goal' || input.status !== 'complete' || !sessionId || !pending.has(sessionId)) return undefined;
  return 'update_goal: the work you handed out has not reported back. Check its results before you complete the goal.';
});
```

- `goal:before-continue` 返回 `false` 时，Run 结束而不是继续。目标保持 `active`，在下一个 Run 中继续，所以结果到达时把它们作为输入提交。它在 `turn:complete` 之后被询问；抛出异常或超过 30 秒的钩子会让目标继续。
- 模型用 `update_goal` 工具完成目标，所以这个工具上的 `tool:before` 钩子可以在工作未完成时拦住完成。你返回的文本就是模型读到的工具结果。

### 命令、Skill 和评审

- `command.list` 列出人可以启动的命令：prompt 命令和扩展命令。`command.execute` 按名字运行一个，如同人输入 `/name args`。需要模型的命令会启动一个 Run 并返回它；Host 自己完成的命令返回 `success` 和 `message`。
- `command.readPrompt` 返回 prompt 命令会发送的文本，你可以先展示它，或让人先编辑。
- `skill.list` 和 `skill.get` 显示项目的 Skill。模型需要时会自己加载 Skill；以 `/name` 开头的输入会运行那个 Skill。
- `review.start` 像 `/review` 一样评审 Session 所在项目的改动。`args` 选择比较什么，比如 `--staged` 或一个基准提交。
- `run.startTool` 不经过模型，运行人点名的一个工具。传 `tool: 'script_exec'` 与 `{ code, bindings? }` 可在零 LLM 回合下运行确定性脚本单元格，并注入深冻结只读 `bindings`。工具同样经过权限检查，人的 `text` 成为他们在对话里的消息。
- `session.notice.append` 添加一行人能看到、模型看不到的内容，比如你自己的命令打印的结果。

REPL 自己的命令（比如 `/model`）不在 `command.list` 里。用本指南里的方法自己实现它们。

### 工作流

工作流是为一个任务运行多个 Agent 的脚本。

- `workflow.start` 把它作为 Session 的一个 Run 启动。`name` 选择内置工作流（`parallel-investigation`、`scoped-review`）或保存的工作流。保存的工作流在项目的 `.kodax/workflows/`，以及 Host 配置目录（默认 `~/.kodax/`）下的 `workflows/`；两处同名时项目里的优先。`request` 则让 Host 按你的描述写一个脚本。
- `workflow.list` 和 `workflow.get` 显示它们的状态。Session 视图的 `workflows` 列出这个 Session 启动的工作流。
- `workflow.pause` 让工作流不再启动新的 Agent，正在运行的继续。`workflow.resume` 让它继续。`workflow.stop` 停止它。
- 模型也可以用它的 `run_workflow` 工具启动工作流。

## 人管理的设置

这些属于设置平面：owner 和 `user` 连接能用，`service` 不能。Host 运维者可以锁定其中一部分；见[握手](#握手告诉你什么)。

| 设置界面 | 方法 |
|---|---|
| 模型和推理强度 | `provider.list`（`configured` 表示 Host 能否调用它）、`provider.reasoning.efforts`，以及 `session.settings.update` 里的 `provider`、`model` 和 `effort`。`provider.reasoning.probe` 询问提供方某个模型接受哪些强度；每个强度花一次请求。 |
| 提供方密钥 | `provider.key.get` 说明是否保存了密钥、来自哪里（`source`），从不返回密钥本身。`provider.key.set` 把密钥存进 Host 的 `auth.json`；`provider.key.remove` 删除它。Host 环境里的密钥优先。 |
| 自定义提供方 | `provider.custom.list`、`upsert` 和 `remove`。字段见[自定义提供方](../configuration/custom-providers.zh-CN.md)。 |
| MCP 服务器 | `mcp.server.list`（带每个服务器的状态）；`mcp.server.validate` 检查配置但不保存；`mcp.server.upsert` 和 `remove`。正在运行的服务器在 `mcp.server.reload` 之前沿用旧配置。`mcp.tool.list` 和 `mcp.tool.refresh` 显示它们的工具。 |
| 配置 | `config.get` 返回保存的内容和实际生效的内容。`config.update` 修改它，带 `ifRevision`。别的东西改了文件之后，`config.reload` 重新读取。 |
| 扩展 | `extension.list` 显示加载成功和失败的扩展。`extension.reload` 重新加载改动过的模块。 |
| 保存的批准 | `permission.grant.list` 和 `permission.grant.revoke`。 |
| 记忆 | `memory.*`；见[平台后端](host-platform.zh-CN.md#记忆)。 |

`provider.reasoning.probe`、`mcp.server.reload` 和 `extension.reload` 从不重发；见 [`unknown_outcome`](#unknown_outcome)。

## 用量和排查

- `stats.get` 给出 Session 的请求、token 和工具调用总数。`stats.requests` 和 `stats.tools` 逐条列出。
- 被截断的视图条目带 `textTotal`。`item.read` 分页读取它的全文、工具输入或保存下来的工具输出。
- `internal` 错误带 `incidentId`。它指向 Host 日志里的条目；展示给人，方便求助时引用。
- owner 能读 `host.logs`（Host 最新的日志条目）和 `session.diagnostics`（一个 Session 和它的 Run 的记录，可以附在求助请求里）。
- `host.get` 说明这是哪个 Host、它的版本和它手上有多少工作。它的 `integrations` 会在某项配置不起作用时说明，比如 A2A；Host 照常运行。

### 核对视觉交付

默认提示要求 Agent 使用 `visual-review`，按指定状态检查真实渲染结果。Host 不强制
触发工具，也不以工具调用作为 Run 完成条件。主 Agent 直接检查成品可以提供像素证据。
验收时应分开记录 Skill 使用情况和实际检查结果。

| 要核对的事实 | 证据 |
|---|---|
| 可用与已披露 | `skill.list` 和 `skill.resolve` 反映可用性。要证明已向模型披露，核对实际请求中的目录条目。 |
| 已调用与已加载 | 模型调用时，核对 `skill` 工具参数、成功结果和后续请求中的正文。精确 `input.submit({ skill })` 可以在首轮直接注入正文，无需模型另调 `skill`。应一起保存目标与收据。 |
| 读取成品 | 分页查 `stats.tools` 中该 Run 已完成且成功的 `read`，包括 `script_exec` 叶调用。在可信 Host 扩展中用 `tool:after` 核对调用的输入路径和图片结果。 |
| 图片进入请求 | 用无界面的 `createKodaXHost` 和支持图片的测试 provider，核对下一次 `stream` 请求中 `tool_result` 的图片 `observationId` 和字节。另行比对成品是否被修改。 |

修订版 9 没有统一的 Skill 生命周期或图片交付收据。`stats.requests` 提供请求统计，
不展示图片载荷。provider 入参只能证明 SDK 已交给适配器。核对实际传输时，
在受控端点检查序列化后的请求，像素结论还需与真实成品对照。

## 可靠性

### 连接状态

```ts
const stopListening = host.onConnectionChange((state) => {
  if (state.state === 'reconnecting') showOffline(state.attempt);
  else if (state.state === 'connected') offer(host);
  else showClosed(state.error?.kodaxCode ?? 'closed');
});
```

监听器注册时会立即以当前状态被调用一次。`connected` 带有 `handshake`；Host 宣布要停止后还带 `draining: true`，这时不要再开始新的工作，等下一条连接。

- `reconnecting`：连接断了。客户端自己打开新连接，两次尝试之间从半秒等到最多 30 秒。期间发出的调用会等下一条连接。
- `closed` 是永久的：你调用了 `close()`，客户端已退出，或者 Host 的拒绝不会因为重试而改变，比如设备被吊销。这时 `host.closed` 完成。

客户端已经按 Host 的关闭码处理；关闭码表见[运行 KodaX Host](../deployment/host.zh-CN.md#谁能连进来)。客户端重连到另一个 Host（替换了旧 Host 的那个）时，会把所跟随 Session 中做到一半的每个 Run（phase 为 `recovering`）各继续一次。它从不继续这个客户端要求停止的 Run。

### 重发与 `requestId`

重连时，客户端会原样重试尚未完成且未取消的查询和 `resend: 'auto'` 命令。
同一意图沿用同一个 `requestId`。防重依赖保留中的记录。重试 `input.submit` 前请看
[精确 Skill 的收据与取消规则](host-protocol-spec.zh-CN.md#精确-skill-的收据与防重)。

### `unknown_outcome`

少数命令是 `resend: 'never'`：`host.stop`、`client.exit.request`、`mcp.server.reload`、`extension.reload` 和 `provider.reasoning.probe`。再发一次可能会停掉替换上来的 Host，或者重复付费的工作。这类命令断开时，调用以 `unknown_outcome` 拒绝：Host 可能做了，也可能没做。再次发送之前，先看看发生了什么，比如用 `mcp.server.list`。

你关闭客户端时还在进行中的调用，也会以 `unknown_outcome` 拒绝。保留 `requestId`，之后再查结果。对于输入，把 `requestId` 作为 `inputId` 传给 `input.get`，就能知道它的状态。

### 错误

每个调用都以 `HostProtocolError` 拒绝。根据 `kodaxCode` 判断，不要根据消息文本。`reason` 是用于显示和日志的开放细节。`retryable` 说明重试是否有用。

| `kodaxCode` | 怎么做 |
|---|---|
| `invalid_params`、`method_not_found` | 修正调用。 |
| `unauthorized`、`forbidden` | 凭证或角色不允许。`reason` 有更多信息，比如 `locked`。 |
| `not_found` | 对象已经不在了。 |
| `conflict` | 状态不是命令需要的：`ifRevision` 过期、Session 正忙、同一个 `requestId` 下有不同的回答。重新读取。 |
| `invalid_state` | Host 现在做不了，或者不支持这个协议。 |
| `resync_required` | 游标、轮次或视图位置过期了。从头重新读取。 |
| `limit_exceeded` | 太大了，比如帧超过 `maxFrameBytes`。 |
| `overloaded`、`unavailable`、`timeout` | 可以重试。有 `retryAfterMs` 时先等这么久。 |
| `cancelled` | 你取消了调用。 |
| `unknown_outcome` | 见上文。 |
| `internal` | Host 出错。显示 `incidentId`；它指向 Host 日志里的那条记录。 |

要放弃一个调用，把 `{ signal }` 作为第三个参数传入。中止会请 Host 取消，并仍然等它回答，因为只有 Host 知道发生了什么。还在等重连的调用会立即以 `cancelled` 拒绝。

## 文件

### 图片和附件

图片按块上传，每块最多 `limits.blobChunkBytes`，这样其他消息不会被堵住。一个 blob 属于一个 Session。

```ts
import { createHash } from 'node:crypto'; // Node 中，图片是 Buffer `bytes`

const chunkBytes = host.handshake.limits.blobChunkBytes ?? 512 * 1024;
const sha256 = createHash('sha256').update(bytes).digest('hex');
let { blobId, received } = await host.call('blob.begin', {
  requestId: createRequestId(), sessionId, mediaType: 'image/png', byteLength: bytes.length, sha256,
});
while (received < bytes.length) {
  const data = bytes.subarray(received, received + chunkBytes).toString('base64');
  ({ received } = await host.call('blob.write', { requestId: createRequestId(), sessionId, blobId, offset: received, data }));
}
const { blob } = await host.call('blob.commit', { requestId: createRequestId(), sessionId, blobId });
await host.call('input.submit', {
  requestId: createRequestId(), sessionId, text: 'What is in this picture?', attachments: [{ blobId: blob.blobId }],
});
```

- `received` 是下一次写入的位置。Host 已经有这些字节时，`blob.begin` 回答全部已收到，你只需提交。
- `blob.commit` 用 `sha256` 校验字节。不匹配时，这次上传作废。
- 本地 owner 可以用 `localAttachments` 附上本机的文件。
- 视图条目的 `attachments` 给出 `blobId`；只有本地 owner 还会拿到 `path`。`blob.read` 以 base64 分块返回字节；一直跟随 `nextCursor`，直到它不存在。游标以 `resync_required` 失败，说明 blob 变了。

### 读取工作区

连到有工作区的 Host 的网络连接可以读取工作区，但不能修改。路径都在工作区内，名字之间用 `/` 分隔，`.` 表示工作区本身。

- `workspace.list` 一页一页地列出目录。
- `workspace.read` 以 base64 分块返回文件，带 `nextCursor`。文件变了之后，游标会以 `resync_required`（`file_changed`）失败。
- `workspace.gitDiff` 以 unified diff 返回 git 看到的某个目录下的改动；`staged: true` 比较暂存区和 `HEAD`。超过 256 KiB 的 diff 会被截断并标明 `truncated`。

`.env`、`.ssh` 这类机密会以 `forbidden` 拒绝，也不会出现在列表和 diff 里。没有工作区的 Host，以及本地连接，会以 `forbidden`（`workspace_not_configured`）拒绝这些方法。

## WebSocket 被拦截时

`connectKodaXHost` 先试 WebSocket。打不开时，它改用同一端口上的普通 HTTP：一条 server-sent events 流向下，POST 向上。你的代码不用改。HTTP 成功过之后，同一个客户端对象在下次连接时先试 HTTP，HTTP 不通了再回到 WebSocket。你的 ingress 不能缓冲 `/v2/events`（见[运行 KodaX Host](../deployment/host.zh-CN.md)）。

## 离开 Host

`host.close()` 永久关闭客户端；Run 会继续。本地 owner 可以调用 `client.exit.request` 停止这个客户端自己在 Host 上的工作；带 `shutdownHost: true` 时，没有其他客户端连着的话也会停止 Host。之后客户端关闭。停止会打断工作时，`host.stop` 以 `conflict` 失败；`host.preflight` 说明是什么挡着。

## 从 v1 客户端迁移

旧的产品客户端，即返回 `KodaXProductClient` 的 `ensureKodaXClient` / `connectKodaXClient`，已在 `v0.8.0-alpha.1`（FEATURE_314 T15）移除。[协议 v2：v1 方法对照](../../docs/SDK_MIGRATION.md#协议-v2v1-方法对照未发布)列出了每个 v1 调用对应的 v2 方法。

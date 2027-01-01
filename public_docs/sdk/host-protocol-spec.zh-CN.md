# 实现 KodaX Host 协议 v2 客户端

本文适用于 `kodax/2` 修订版 13。选择接入方式见 [SDK 概览](overview.zh-CN.md)，
TypeScript 用法见 [Host 客户端指南](host-client.zh-CN.md)，各方法的参数与结果见
[自动生成的方法参考](host-protocol-reference.md)。

## 固定版本并运行一致性测试

从同一 npm 版本或同一 [GitHub Release 标签](https://github.com/icetomoyo/KodaX/releases)
获取两份文件。用各自的 `.sha256` 或发布页的 `SHA256SUMS` 校验下载内容。

| npm 导出 | Release 文件 |
|---|---|
| `@kodax-ai/kodax/protocol/contract.json` | `kodax-host-protocol-v2-rev13.contract.json` |
| `@kodax-ai/kodax/protocol/conformance.json` | `kodax-host-protocol-v2-rev13.conformance.json` |

契约按用途组织 JSON Schema 2020-12 片段。`contractFormat` 表示文件结构版本，
与线协议修订号独立。确认两份文件的 `protocol` 和 `revision` 相同。
独立运行夹具中四组数组的每一项，将结果与 `expected` 比较。

- `codec` 提供原始帧字符串，包括损坏的 JSON。比较信封类型以及样例列出的
  id、错误码或解码后的错误字段。
- `viewSync` 用 `current` 和 `patch` 测位置判断，或用 `view` 和 `ops` 测原子更新。
  使用通用视图，保留原对象，比较包含未知键在内的完整结果。
- `closeCodes` 给出每个数字关闭码对应的动作和客户端错误。
- `wireSamples` 提供已解码的帧。先检查信封，再按方法名或成功帧的 `responseTo`
  选择 Schema。严格校验请求参数，宽容读取 Host 输出。`reject` 表示 Host 的
  Zod 校验失败，包括生成的 JSON Schema 中无法表达的检查：保留策略检查与
  `prompt.ephemeral` 检查（重复键、`Managed Run Context` 信封标记、
  16,000 字符的总长度上限、单条目须至少含 `text` 或 `images` 以及单 Run 最多 8 张图片）。
  校验通过后按下文检查 `answer_required`、`host_tool_blocks_unsupported`（低于修订版 8）、
  低于修订版 9 时拒绝含 `skill` 的 `input.submit`、
  低于修订版 10 时拒绝含 `prompt.ephemeral` 的 `input.submit`、
  `host_tool_serial_scope_unsupported`（低于修订版 11），以及
  `ephemeral_media_unsupported`（低于修订版 12 时拒绝 `blob.begin({ ephemeral: true })` 与含 `images` 的 `prompt.ephemeral`）。
  样例指定 `revision` 时以它为准。`accept` 只涉及这些夹具检查，
  不依赖实际会话、blob 存储、凭据或授权。

## 连接与协商

每帧发送一个 UTF-8 编码的 JSON-RPC 2.0 对象。先发 `initialize`，等成功后再调用。
遵守握手上限 `preInitializeFrameChars` 和 `initializeTimeoutMs`。报出支持的最高
修订号，双方采用较低值。每次连接以返回的 `methods`、`locks` 和 `limits` 为准。
按角色可用平面检查 `restricted` 标记的参数路径。探测连接和启动检查连接仅可用
`access.probeMethods`。

- WebSocket 路径为 `/v2`。使用 HTTP 回退时，向 `/v2/events` 发送空 POST，
  读取 SSE `open` 事件的 `stream`。向 `/v2/messages` 按顺序逐次 POST，
  正文为流名称、LF 和一帧或多帧，帧之间用 LF 分隔。每帧最多 `maxFrameBytes`
  字节，整个 UTF-8 正文含流名称和分隔符最多 `maxFrameBytes` + 64 字节
  （默认值见 `maxHttpMessagesBodyBytes`），正文超限返回 HTTP 413。
  `message` 事件带帧，`close` 事件带关闭码。
- stdio 每帧一行，以 LF 结尾，省略 `auth`。从 stdout 读帧，同时单独读取 stderr。
  stdout 的 EOF 表示连接结束，没有关闭码。超长行会断开连接。
- `kodax host connect --stdio` 查找或启动共享 Host，并处理 IPC 认证。
  关闭 stdin 仅断开本客户端。桥接进程转发 `host.draining`，不会重连或重放调用。
- `kodax host serve --stdio --home <dir>` 启动独占 `<dir>/.kodax` 的私有 Host。
  关闭 stdin 启动停机流程。退出码见 [stdio 绑定](host-protocol-reference.md#the-stdio-binding)。

重连时复用 `instanceId` 和 `instanceSecret`。并发客户端应各用一对，
复用同一对会替换旧连接。在 `expiresAt` 前用 `auth.renew` 以相同主体和角色续期。
若返回 `limits.idleTimeoutMs`，空闲时应发 `ping`。SDK 每隔超时值的三分之一
检查一次，若这段时间没有发帧就发 `ping`。

## 解码与重发

每个待答请求使用独立的安全整数或长度为 1–128 个 UTF-16 代码单元的字符串
作为 `id`（见 `maxRpcIdUnits`）。JSON Schema 的 `maxLength` 按码点计数。
还须按 UTF-16 代码单元检查 Host 的字符串上限，包括 `preInitializeFrameChars`。
由 65 个 😀 组成的 id 占 130 个单元，返回 `-32600`。回复保留 id 类型。通知省略
`id`，不应答。只有失败帧可带 `id: null`。JSON 解析失败返回 `-32700`，
批量数组和位置参数返回 `-32600`。成功帧的结果是对象。

方法入参只发声明的字段。Host 拒绝严格输入对象中的未知字段。输出 Schema
描述当前 Host 发送的内容。客户端**必须容忍所有层级的新增字段**，包括
`result`、`localResult`、错误数据和服务端通知的 `params` 或 `localParams`，
即使 Schema 标明 `additionalProperties: false`。继续检查已知字段的类型。
本地平面在存在本地变体时使用该变体。

按 `error.data.kodaxCode` 分支。把未知码视为 `internal`，`retryable` 取
`false`，原因为 `unknown_error_code:<code>`。用 `reason` 和 `incidentId`
辅助诊断。重试时遵守 `retryAfterMs`。

同一命令意图跨连接使用相同的 `requestId`。新意图换新值。`request.cancel`
引用待答请求的 RPC `id`。断线后可以重查。对 `resend: auto` 命令，
按原参数和原 `requestId` 重发，回复可能反映当前状态。同一 id 用于不同意图
可能返回 `conflict`。若 `noResendCommands` 中的命令可能已到达，应报告
`unknown_outcome` 并读取状态核对。发出 `endsClientCommands` 中的命令后，
若连接丢失则结束客户端，若明确被拒则仍可使用。

收到 `host.draining` 后不再启动工作，继续读到断线。网络关闭时依
`closeCodes` 中的 `action` 处理。`stop` 结束恢复，`reconnect` 重连
（4401 先更新凭据），`back_off` 先等待再尝试。未知码如 1006 按
`reconnect` 和可重试的 `unavailable` 处理。每次重连重新握手。

## 同步视图

先选新的 `subscriptionId` 再发 `view.subscribe`。快照到达前缓存匹配的
`view.patch`。安装快照及其 `epoch` 和 `seq`，按到达顺序重放缓存。
忽略过期连接和旧订阅的消息。`view.reset` 替换快照和位置，
`view.closed` 结束订阅。

只接受同一 epoch 且序号恰好为 `seq + 1` 的补丁。在副本上依次执行，
全部成功才一起提交视图与位置。

- `item.put` 先移除同 id 的旧项，再将完整新项插入 `before` 指定的项之前。
  省略锚点就放到末尾。要原位更新非末项，应指定原来的下一项。
- `item.remove` 删除指定项。
- `item.append` 只可追加到 `text`。原本有 `textTotal` 时才加上追加长度。
- `set` 替换顶层键。缺少 `value` 表示删键。显式 `null` 表示置空。
  保留不认识的键和条目字段。

目标或锚点不存在返回 `missing_item`。未知操作、追加到其他字段或
用 `set` 修改 `items` 返回 `unknown_op`。任一操作失败、序号断层、
重复或 epoch 切换时，丢弃整个补丁，保持原副本不变，重新订阅获取快照。
尽可能取消旧订阅。断线重连后也应重新订阅。

文本长度与偏移以 **UTF-16 代码单元**计。`A` 和 `好` 各占一个，`😀` 占两个。
`ViewItem.textTotal` 存在时表示全文长度，`text` 是后缀，其起点为总长减后缀长度。
`ToolCall.inputTotal` 存在时表示完整输入长度，`inputText` 是前缀。
Session 视图的文本后缀最多为 `viewSync.itemTextUnits`（6144）个单元，起点按
`itemTextStep`（3072）步进，并调整边界以避开代理对。工具输入前缀上限为
`itemInputUnits`（2048）。Actor 文本后缀单独使用 `actorItemTextUnits`（32768）
作为上限。窗口移动时应接受整项替换。

## 恢复租约和上传 blob

重连后持有方逐个调用 `lease.resume`。没有实例密钥时租约随连接结束。
收到 `not_found` 时重新注册，包括 Host 重启的情况。等待中的工具调用可在恢复后送达。
已送达而失联的调用可能进入 `unknown`。先用 `lease.call.get` 查询并核对副作用，
再考虑发起新调用。`not_sent` 表示从未发出。Host 最多保留最近
`maxHostToolInvocationStates` 条工具调用记录。

用 `callId` 关联 `lease.request` 和 `lease.complete`。每次回复必须在 `error`
与该类型的答案字段之间二选一。`credential` 类型用 `credential` 字段，
`host_tool` 用 `result`，`host_tool_review` 用 `facts`。Host 在 Zod 校验后
检查此规则，两者都发或都不发会返回 `invalid_params`，原因为 `answer_required`。
工具已执行但失败时返回
`result.isError`。返回 `error` 表示结果未知。`lease.cancel` 尽力送达，
收到后停止匹配的工作并抑制迟到的完成通知。`already_settled` 表示调用已经结束。

反向调用默认超时为 60000 毫秒（`defaultReverseCallTimeoutMs`），工具可单独设
`timeoutMs`。Host 按线上整个 `result` 的紧凑 JSON 计算 UTF-8 字节数，
不含单独上传的 blob 字节。默认上限为 1 MiB（`defaultHostToolMaxResultBytes`）。
Host 设置可覆盖这两个默认值。

修订版 7 的工具 `result.content` 使用字符串。文本和图片块要求修订版 8 或更高，
低版本返回 `host_tool_blocks_unsupported`。
遵守内容块数、图片数和图片大小限制。每张图应使用在该调用所属会话中已提交的
`blobId`。显式 `mediaType` 须与上传类型一致。保留策略的 `evictAt` 若存在，
须大于等于 `keepLatest`。生成的 JSON Schema 未包含这项比较和答案互斥规则。

1. 对原始字节计算 SHA-256，以小写十六进制摘要、媒体类型和字节数调用
   `blob.begin`。同一会话内相同字节去重。保留返回的 `blobId`，不要解析它。
2. 从 `received` 指示的**字节**偏移续写。`blob.write` 发送 base64 块，
   解码后不超过 `blobChunkBytes`。按回复的 `received` 前进。丢失回复时可原样重发，
   不可跳过字节。
3. `received` 等于 `byteLength` 时调用 `blob.commit`，即使 begin 后立刻满足也要提交。
   哈希不匹配时丢弃上传内容。
4. 用 `blob.read` 读取，跟随 `nextCursor` 直到它消失。校验整体长度和摘要。
   遇到 `resync_required` 从头读取。

## 精确解析与有条件调用 Skill（修订版 9）

首个实现版本为预发布版 `0.8.0-alpha.1`。每次连接都要检查
`handshake.protocol === 'kodax/2'`、`handshake.revision >= 9`，且 `handshake.methods`
包含 `skill.resolve`、`input.submit`、`input.get`。跟踪结果还需 `run.wait` 或 `run.get`。
旧版 Host 收到携带 `skill` 的 `input.submit` 会直接返回
`invalid_params` 且启动 0 个 Run。

- **`skill.resolve`**：严格只读（不加载/重载扩展、不跑 hooks、不展开动态命令、
  不请求凭据），返回 6 个互斥确定状态之一：`ready`、`not_found`、`ambiguous`、
  `policy_blocked`、`unsupported_in_scope`、`unavailable`。
- **`provenance.verification`**：`'verified'` 仅表示 Host 确认注册来源（内置
  `'kodax.builtin'` 或导出合法非保留 `id` 的已加载扩展），**不代表**密码学意义
  上的发布者数字签名；本机松散目录（`user`/`project`/`session`）为
  `'local_unverified'`，且禁止传入 `target.provider`（否则 `invalid_params`）。
- **可见性与执行资格（保持 `v0.7.94` 契约）**：`resolved.menuVisible` 对应
  `user-invocable !== false`，仅表示 `/` 命令菜单可见性，**不是**执行拦截开关；
  `resolved.eligibility` 如实报告显式与模型调用资格（`disable-model-invocation`
  仅禁模型发现/调用），显式调用拦截由 `session.policy.skills` 控制。
- **短期 `evidence` 与条件准入 `input.submit({ skill })`**：仅在 `scope === 'session'`
  且 `state === 'ready'` 时签发内存态不透明 `evidence`，绑定 Host、Session、主体、
  目标、规范目录、长度前缀 `revision` 与扩展注册代次。携带 `skill` 时 `text` 可省略
  或为空串，严格作为纯数据 `$ARGUMENTS`（跳过 slash 路由且不做二次模板扫描，同时
  保留模板自身声明的动态命令）；首版仅支持空闲非 side 会话的 `immediate` 投递，
  发生漂移、原样重载或策略收紧时 fail-closed 且零 Run。

### 精确 Skill 的收据与防重

发送前保存 Host 存储标识、`sessionId` 和 `requestId`。同一运行时存储内以
**(sessionId, requestId)** 为键，各输入类型和调用方共享。不同 Session 可独立使用
相同 ID。对普通 Session 有数据访问权的调用方可跨连接、跨主体查询收据。
不同租户应隔离 Host 存储。

```ts
const { input } = await client.call('input.get', { sessionId, inputId: requestId });
```

`submitted` 和 `runId` 证明已受理，执行结果需另查 Run。收据和防重共用 Run 状态记录，
没有固定到期时间。内存淘汰、空闲日志清理、证据过期、Skill 编辑、扩展重载、
租约撤销和 Host 重启均不删除该记录。删除普通 Session 后，重启仍可查历史收据，
重新提交则要求 Session 存在。修订版 9 没有公开的 `run.delete`。若内存和持久化存储
都失去 Run 记录，Host 不保留单独的删除标记。此时同 ID 提交通过当前准入检查后
可能**再次启动 Run**。相同 Session 和请求 ID 即使触发两次模型执行，也可能得到
相同的 `runId`。恢复旧备份也可能缺少后续收据。

原请求者以相同意图重试可取回保留中的收据。Host 会先检查 Session 访问、引用的
租约和 blob。变更请求者、文本、规范化目标、证据、附件、Run 选项或执行授权可能
触发 `conflict / request_id_reused`。尚未受理且证据过期时返回
`resync_required / skill_evidence_expired`。重新解析得到的新证据会改变意图。

| 查证结果 | 含义与处理 |
|---|---|
| `not_found / input_not_found` | 当前查不到，无法区分从未受理、仍在途和记录已丢失。 |
| `unauthorized`、`forbidden` 或当前连接不可用该方法 | 核对身份、角色和握手，受理状态仍未知。 |
| `unavailable`、`overloaded`、`timeout`、断线或取消查询 | 保留原标识，恢复后重试查询。 |

提交结果未知时先用 `input.get` 查证。可重连的 `KodaXHostClient` 在断线后会原样重发
尚未完成的 `input.submit`（`resend: 'auto'`），包括精确 Skill。调用前已取消的
信号会阻止发送。重连等待期间取消会结束等待。发送后取消会尽力发出 `request.cancel`
并等待答复，仍可能收到受理收据。此时若断线，已取消的调用可能以 `unknown_outcome`
结束且不再重发。查证时换用新信号，停止已受理的 Run 用 `run.stop`。

### 带私有租约的排队输入

Host 在交付前逐条核对普通 `after_turn` 输入的 Session 策略和私有租约，合批时也一样。
重新绑定一条输入不会授权其他输入。阻塞项之前通过核对的输入可以继续执行。
阻塞项保留原文且可撤回，`input.get` 返回 `queued` 和对应的 `admissionError.code`。

| 错误码 | 原因 |
|---|---|
| `default_skill_unavailable` | 默认 Skill 或入队时已识别的内联 Skill 不可用，或当前策略已禁止使用。 |
| `execution_binding_changed` | Session 新绑定的租约与请求私有租约冲突。 |
| `execution_binding_unavailable` | 所需租约或连接不可用，包括同 ID 替换私有租约的情况。 |

同一客户端实例在交付检查前重连并恢复原私有租约，排队输入可继续执行，无需重发。
若输入已被阻塞，单独调用 `lease.resume` 不会重试。先用 `input.get` 查证，再决定是否重新绑定或撤回。

用同一 ID 重新注册租约后，使用新租约的 `after_turn` 输入会等待新 Run。
使用新租约向仍绑定旧租约的 Run 提交 `steer` 会返回 `conflict`。

此队列修复没有独立的握手标志。

## 请求级瞬态参考上下文（修订版 10）

在 `input.submit` 中携带 `prompt.ephemeral` 前，先检查
`handshake.protocol === 'kodax/2'` 与 `handshake.revision >= 10`。旧版 Host
（修订版 9 及以下）收到含 `prompt.ephemeral` 的 `input.submit` 会直接返回
`invalid_params` 且启动 0 个 Run。

- **数据结构与限额（`RunPromptSpec.ephemeral`）**：`input.submit.prompt` 上的可选
  瞬态参考数组（沿用 `restricted.prompt = 'trusted'`，仅 `owner` 与 `service`
  可发），最多 16 条 `{ key, text }`。`key` 须匹配
  `/^[a-z0-9][a-z0-9._-]{0,63}$/` 且在数组内唯一；`text` 须含非空白字符且禁止
  包含 Managed Run Context 边界标记（`=== Managed Run Context ===` /
  `=== End Managed Run Context ===`）。所有条目总长度独立上限为 16,000 字符
  （与 `prompt.context` 的 32,000 字符互不挤占）。仅支持不可信参考数据，禁止传
  `kind` 或 `rule`（否则返回 `invalid_params`）。
- **禁止写入 `SessionPolicy`**：`SessionPolicy.prompt` 保持原 `PromptSpec`（仅含
  `kodaxGuidance` 与 `context`）。向 `session.create` 或 `session.policy.update`
  传入 `policy.prompt.ephemeral` 一律返回 `invalid_params`。
- **准入与幂等**：携带 `prompt.ephemeral` 的输入沿用单次 `prompt` 准入规则——
  独占一个 Run、不与排队输入合批、拒绝 `delivery: 'steer'`。归一化后的
  `ephemeral` 内容计入输入意图摘要，同 `requestId` 换瞬态快照会返回 `conflict`
  （`request_id_reused`）；已受理 Run 的 `input.get` 收据恢复不依赖原瞬态正文。
- **投递、非持久化与隔离**：条目渲染为不可信参考快照，并以确定性结构围栏包裹
  （`<ephemeral-turn-context trust="untrusted">`、同组仅发一次的共享信任声明及
  逐条 `<ephemeral-reference key="...">` / `<ephemeral-observation key="...">`；
  由 2027-01-01 `ADR-112` / `FEATURE_347` 修订）。纯文本与带图条目统一采用仅作用于
  wire 副本的 **Run 起始投射**，附加至本 Run 开场用户轮次（严格先于后续工具调用与
  工具结果；ACP CLI 桥接因仅发送最新消息而保留 `ephemeralSuffix` 回退）。若 Run
  中途压缩移走了开场用户轮次，纯文本与带图起始快照同步丢弃，不再回挂至合成检查点
  或后续 `steer`。条目绝不写入 canonical history、`history.read`、
  `managedContextRetention`（零刷新/零 `"No longer available"` 退休行）、
  `session.fork`、`session.rewind` 或 compaction；不下发给子 Agent 或 Workflow；
  持久化检查点显式剥离 `ephemeral`，`run.recover` 不会重放过期快照。
- **Provider 兼容性（fail-fast）**：若目标 Provider 不原生支持 `ephemeralSuffix`
  （`!provider.supportsEphemeralSuffix()`），Run 在发送模型请求前显式报错失败，
  绝不静默丢弃或偷偷拼入持久历史消息。

## 有状态宿主工具串行域（修订版 11）

在 `lease.register` 中携带 `HostTool.serialScope` 或在 `lease.complete` 中携带
`HostToolResult.haltSerialScope` 前，先检查 `handshake.protocol === 'kodax/2'` 与
`handshake.revision >= 11`。旧版 Host（修订版 10 及以下）会以 `invalid_params`
及 `data.reason: 'host_tool_serial_scope_unsupported'` 拒绝这两个字段。

- **共享串行域（`HostTool.serialScope`）**：匹配 `/^[A-Za-z0-9_.-]{1,64}$/` 的可选
  标识符。共享同一 `serialScope` 的工具在 `script`（`Promise.all`）与 `direct`
  双模式下均严格串行执行，包括 `sideEffect: 'none'` 的只读工具；不同串行域或未声明
  串行域的工具仍可并发执行。
- **同域失败阻断（`HostToolResult.haltSerialScope`）**：`lease.complete` 上的可选
  布尔值。当返回 `isError: true` 且 `haltSerialScope: true`，或发生
  `host_tool_unknown`（`outcomeUnknown: true`）时，同一 cell/batch 内该 `serialScope`
  后续调用会被调度层直接拦截并返回 `SERIAL_SCOPE_HALTED`（不触发处理器）；普通
  `isError: true` 不会阻断串行域，保留 cell 内 `if (r.isError)` 容错分支。

## Run 级瞬态多模态观测（修订版 12）

在 `blob.begin` 中携带 `ephemeral: true` 或在 `input.submit` 的 `prompt.ephemeral`
条目中携带 `images` 前，先检查 `handshake.protocol === 'kodax/2'` 与
`handshake.revision >= 12`（客户端一律以握手版本号判定能力，不要依赖错误 `reason`
识别旧版 Host）。真正的旧版 Host（修订版 11 及以下构建）因严格 Schema 校验
（`z.strictObject`）拒绝未知字段，返回 `invalid_params` 且启动 0 个 Run。支持
修订版 12 的新 Host 在连接向下协商为修订版 10–11 时，两者均返回 `invalid_params`
并附带 `data.reason: 'ephemeral_media_unsupported'`（0 个 Run）；当连接向下协商为
修订版 9 及以下时，`blob.begin({ ephemeral: true })` 返回 `ephemeral_media_unsupported`，
而 `input.submit` 会先因 `prompt.ephemeral` 需要修订版 10 返回
`ephemeral_context_unsupported`（同样 0 个 Run）。

- **隔离的临时 Blob（`blob.begin({ ephemeral: true })`）**：仅支持受支持的图片类型
  （`image/png`、`image/jpeg`、`image/webp`、`image/gif`，单图 ≤ 10 MiB）。Host 为其
  分配独立前缀与独立目录的 `blobId`，与普通会话 Blob 物理隔离（保留基于 SHA-256 的
  `blob.begin` 幂等重发）。跨区混用（普通 Blob 传入 `prompt.ephemeral` 或临时 Blob
  传入 `attachments` / `host_tool` / `run.resume` / `handoff`）均返回
  `invalid_params`（`ephemeral_blob_mismatch`）。
- **扩展的 `RunPromptSpec.ephemeral`**：条目形态为
  `{ key, text?, images?: [{ blobId, name? }] }`（`text` 与 `images` 至少提供一项；
  可选 `name` 不得包含 Managed Run Context 标记、换行符 `\r`/`\n` 或 `]`），
  单 Run 跨全部条目最多 8 张图片（文本仍为 ≤ 16 条 / ≤ 16,000 字符），沿用
  `restricted.prompt = 'trusted'`、禁止出现在 `SessionPolicy.prompt`、独占 Run、
  不合批、拒绝 `delivery: 'steer'` 的既有契约。
- **存储与清理契约**：不进入持久会话历史（canonical history、`history.read`、
  `kodax.visual`、`session.fork`、`session.rewind`、compaction、子 Agent、Workflow
  或 `run.recover` 检查点），允许传输期临时落盘，生命周期结束后清理：Run 终态（完成/
  失败/取消）、排队输入 `input.withdraw`、`dropped`、Session 删除及 Host 启动/关闭
  时，在确认该 Session 内存中已无其他活跃 Run 或排队输入引用该 `blobId` 后立即从磁盘
  删除；上传中断、已 commit 未提交或提交被拒的孤儿临时 Blob 由清扫机制在短有界 TTL
  （`limits.unusedEphemeralBlobMs`，默认 15 分钟）后回收，不依赖 Host 重启。
- **幂等与校验顺序**：`inputIntentDigest` 基于归一化后的内容 SHA-256 与可选 `name`
  计算，不依赖磁盘 Blob 是否仍存在。Host 先执行幂等与冲突判定，再为全新 `requestId`
  解析临时 Blob 文件；因此 Run 结束且临时 Blob 删除后，同 `requestId` + 同意图重试仍
  返回既有收据，同 `requestId` + 换图仍返回 `conflict`（`request_id_reused`），
  `input.get` 亦不依赖 Blob 存储。
- **线投影、锚点退场、缓存与 Provider 隔离**：全部 `prompt.ephemeral` 条目——包括
  携带 `images` 的多模态观测（图片与其同条目 `text` 图注成对）以及独立纯文本条目——
  统一在发往模型的 wire 副本中投影于**本 Run 起始用户轮次**（不改 canonical 历史，
  以确定性 `<ephemeral-turn-context trust="untrusted">` 围栏与同组共享一次的信任
  声明包裹，严格先于后续工具调用与工具结果；ACP CLI 桥接对独立纯文本保留
  `ephemeralSuffix` 回退）。若 Run 中途发生历史压缩导致开场用户轮次移出窗口，全部
  起始瞬态快照（含纯文本与图片及其图注）同步丢弃，不再回挂至合成检查点或后续
  `steer`。Anthropic 首轮缓存断点停在 `runStart - 1`（索引为 `0` 时显式传 `'none'`），
  避免无工具单轮写缓存溢价，第 2 轮工具迭代起恢复正常断点。携带 `prompt.ephemeral`
  的请求在 Anthropic 原生历史模型上跳过 `nativeHistory` 捕获，在 OpenAI Responses
  WebSocket 缓存模式下按次跳过 `previous_response_id` 续接与记录，不影响无瞬态参考
  的正常对话。
- **能力不支持与安全降级（`ephemeral_media_unsupported` /
  `ephemeral_context_unsupported`）**：
  - `input.submit` 在启动 Run 与写入历史**之前**按 Session 当前有效 `(provider, model)`
    同步检查瞬态媒体能力；当混合请求同时包含独立纯文本 `prompt.ephemeral` 条目时，
    一并同步校验原生 `ephemeralSuffix` 能力。不支持时返回 RPC 错误（`kodaxCode:
    'invalid_state'`，`reason: 'ephemeral_media_unsupported'` 或
    `'ephemeral_context_unsupported'`，`retryable: false`），严格保证 **0 Run、0
    历史写入、`requestId` 未被消费**，客户端可安全降级并用新 `requestId` 重提。（纯
    文本 `prompt.ephemeral` 请求保持修订版 10 执行期 fail-fast 兼容行为。）
  - 若 `after_turn` 排队期间会话被切换至不支持的路由，出队准入失败并写入
    `input.admissionError = { code: 'ephemeral_media_unsupported' | 'ephemeral_context_unsupported', message }`
    （仍为 0 Run / 0 历史写入），客户端可 `input.withdraw` 后降级重提。
  - 若 Run 启动后在中途因回退或切模型遇到不支持路由，Run 以 `failed`（`failure.code:
    'ephemeral_media_unsupported'` 或 `'ephemeral_context_unsupported'`）终结；此时
    用户消息已入历史，客户端不可当作未受理请求盲目重发。

## Provider 请求预算与重试可观测性（修订版 13）

在 `session.create`、`session.policy.update` 或 `input.submit` 中传入
`budget.maxProviderAttempts` 前，先检查 `handshake.protocol === 'kodax/2'` 与
`handshake.revision >= 13`。真正的旧版 Host（修订版 12 及以下构建）按严格 Schema
返回 `invalid_params` 且启动 0 个 Run；修订版 13+ Host 向下协商至修订版 12 及以下时，
返回 `invalid_params` 并附带 `data.reason: 'provider_attempts_budget_unsupported'`
（同样 0 个 Run）。

- **单次逻辑生成的物理请求上限（`budget.maxProviderAttempts`）**：正整数（`>= 1`），
  单调封顶单次逻辑模型采样发出的物理生成请求总数（含首次请求、错误退避重试、非流式
  回退、HTTP 200 空回复重试、L1 `max_tokens` 升级、L5 截断续写、文本二分诊断以及
  上下文溢出恢复重入）。正常工具执行完成后的下一次逻辑生成重新计数。主模型采样循环
  之外的独立辅助模型调用（预算允许触发压缩时的压缩摘要调用、Run 结束后的
  `next_step_suggestion`、后台 `memory_reflect`、首轮自动标题）不计入该上限。在
  `transport: 'auto'` 的 OpenAI Responses WebSocket 路径下，尚未发送生成请求前的
  WebSocket 握手失败仍允许安全回退为单次 HTTP 生成请求；生成请求一旦发出或状态不确
  定时禁止隐式重发，仅保留一项窄口径协议兼容例外：在 `budget.wrapUpOnLastIter` 尾
  轮发送 `tool_choice: 'none'` 时，若上游返回显式 `tool_choice` 拒绝（不含推理参数、
  鉴权限流、上下文溢出或无关 HTTP 400/422 错误），允许剥离 `tool_choice` 一次性降
  级重发，以确保不兼容网关仍可完成收尾总结。`SessionPolicy.budget` 与 `input.submit.budget` 同时指定时取较小
  值；省略该字段时既有重试与恢复行为完全不变。
- **结构化重试状态（`activity.providerRetry`）**：`View.activity` 新增可选对象
  `{ attempt, maxAttempts, delayMs, errorClass, httpStatus?, retryAfterMs? }`，仅在
  确有重试被调度并等待执行时随 `activity.retryAt` 一起发布（策略或预算已耗尽时绝不
  发布虚假倒计时），恒满足 `1 <= attempt < maxAttempts`，并在新请求段开始、开始生成、
  工具执行或 Run 终结时随 `retryAt` 一并清空。

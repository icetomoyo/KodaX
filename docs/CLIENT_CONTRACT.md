# KodaX Client 接口契约

> **`v0.8.0-beta.1` 说明（2027-01-01）**：Host 协议 v1 与旧 `KodaXProductClient` 包装层已在 `0.8.0-alpha.1`（`FEATURE_314 T15`）移除。当前 CLI、SDK 与 Web 客户端统一经 `KodaXHostClient`（`@kodax-ai/kodax/client` / `/browser`、`kodax host connect --stdio` 或进程内 `createKodaXHost` from `/runtime`）调用 `kodax/2`（revision 13）协议。修订版 9（`FEATURE_344`）新增只读 `skill.resolve` 与有条件 `input.submit({ skill })`（`provenance.verification: 'verified'` 仅表示 Host 确认注册来源而非发布者签名，保持 `v0.7.94` 的 `menuVisible` 与 `eligibility` 分离，已受理收据在 Run 状态记录保留期间可通过 `input.get` 跨断线、重载与重启查询，详见[收据与防重](../public_docs/sdk/host-protocol-spec.zh-CN.md#精确-skill-的收据与防重)）。修订版 10（`FEATURE_345`）引入按工具能力门控的 Agent 提示词面与零无关工作区探测（保留 `AGENTS.md` 按 `projectRoot` 加载与宿主权限权威），并在 `input.submit` 的 `RunPromptSpec` 新增请求级瞬态参考上下文 `prompt.ephemeral`（纯不可信参考 `{ key, text?, images? }[]`，≤ 16 条 / 独立 ≤ 16,000 字符，不落盘/不入历史/不下发子 Agent/`run.recover` 剥离、`!supportsEphemeralSuffix()` 显式 fail-fast，`SessionPolicy.prompt` 与 rev ≤ 9 均以 `invalid_params` 拒绝，详见[请求级瞬态参考上下文](../public_docs/sdk/host-protocol-spec.zh-CN.md#请求级瞬态参考上下文修订版-10)）。修订版 11（ADR-113）在 `lease.register` 的 `HostTool` 新增可选有状态资源串行域 `serialScope`（`^[A-Za-z0-9_.-]{1,64}$`，在 `direct` 与 `script` 双模式统一串行，含 `sideEffect: 'none'` 只读工具），在 `lease.complete` 的 `HostToolResult` 新增可选同域阻断信号 `haltSerialScope`（与 `isError: true` 同用或发生 `host_tool_unknown` 时由调度层拦截同 cell/batch 后续同域调用并返回 `SERIAL_SCOPE_HALTED`，普通 `isError` 保留容错分支；rev ≤ 10 传入两字段以 `host_tool_serial_scope_unsupported` 拒绝）；同时将既有 `HostTool.outputSchema` 透传渲染为 `script_exec` 的泛型 `Promise<Leaf<T>>`（具名类型别名去重与多行缩进，`direct` 模式首轮零膨胀）、按暴露工具能力裁剪 `script_exec` 默认提示词、补充脚本叶入参轻量 Schema 路径校验，并在同 Session 内复用温热 Script Worker + 已编译 QuickJS WASM（每 cell 仍独立 `Runtime`/`Context`，异常硬杀）。修订版 12 扩展 `prompt.ephemeral[].images` 与 `blob.begin({ ephemeral: true })`（隔离 `be_<sha256>` 命名空间、单 Run ≤ 8 张图、生命周期终结即删 + 15 分钟孤儿 TTL、提交前同步能力校验，详见[Run 级瞬态多模态观测](../public_docs/sdk/host-protocol-spec.zh-CN.md#run-级瞬态多模态观测修订版-12)）。修订版 13 新增 `budget.maxProviderAttempts`（单次逻辑模型生成的物理请求上限）与 `View.activity.providerRetry` 结构化重试状态（详见[Provider 请求预算与重试可观测性](../public_docs/sdk/host-protocol-spec.zh-CN.md#provider-请求预算与重试可观测性修订版-13)）。`FEATURE_347`（修订 ADR-112，无协议升版）将纯文本与带图 `prompt.ephemeral` 统一至 Run 起始开场用户轮次投射（带确定性结构围栏与同组共享一次的信任声明，ACP CLI 桥接保留 `ephemeralSuffix` 回退；开场锚点被压缩移除时同步丢弃），收窄 `ClientSessionPolicy.prompt` TS 类型排除 `ephemeral`，明确 `budget.wrapUpOnLastIter: true` 配合 `maxIter: N`（`N >= 2`）提供 `N - 1` 轮工具调用加 1 轮总结并以 `code: 'iteration_limit_wrapped_up'` 结算（省略 `limitReached`），并确保配置 `budget.maxProviderAttempts` 时 `tool_choice: 'none'` 的 HTTP 400 协议兼容回退继续生效。完整 v2 方法见 [Host 协议参考](../public_docs/sdk/host-protocol-reference.md) 与 [Host 协议规范](../public_docs/sdk/host-protocol-spec.zh-CN.md)，迁移对照见 [SDK 迁移说明](SDK_MIGRATION.md)。下文保留历史 v1 契约演进记录，不代表已删除的 v1 接口仍可用。

> `v0.8.0-beta.1` 支持仅供本次 Run 使用的临时图片（`kodax/2` 修订版 12）。修订版 13 支持通过 `budget.maxProviderAttempts` 限制每轮模型生成的请求次数，并通过 `activity.providerRetry` 查看重试状态。发送新字段前请检查握手协商出的修订版。 会话策略与单次输入同时指定上限时取较小值。初次请求和恢复请求都计入上限，正常工具轮后重新计数。

本文面向 CLI、SDK 和未来 Web 客户端。产品客户端读取 Host 事实、提交意图；Host 执行并保存工作。显示层不读取或写入 Session 文件，不另建运行状态权威。

FEATURE_309 的 `v0.8.0-alpha.1` 开发版已移除下面历史 v1 清单中的 `memory.forProject` controller。客户端使用 Host v2 管理项目和用户笔记，见[笔记记忆迁移](SDK_MIGRATION.md#笔记记忆v080未发布)。

当前契约核对至 2026-10-29 源码 `b70d2d30`；tag 后新增能力与层级差异见
[SDK 一致性清单](SDK_MIGRATION.md#2026-10-29-改动对齐随-v0797-alpha11-发布)。这不是 npm 发布声明。

2026-11-01 审计补充以 `68a02521c` 及后续本地主分支修复为基线：Root/Space 的
凭证、Skill、模型能力和维护诊断衔接见
[T12-H 交接](SDK_MIGRATION.md#feature_302-t12-h账号保持与可重试升级随-v0797-alpha12-发布)与
[Issue 376 验收](test-guides/ISSUE_376_v0.7.97_REGRESSION_GUIDE.md)。前述日期区间为
历史清单范围，不表示后续未经验证的云账户或旧客户端已获得新能力。

可信 Main 的 `authorizeExecution`、canonical `historyBoundary` / Retry `before`、历史完整性与图片引用，以及宿主配置/统计/生命周期边界见 [Space SDK/Host 接缝](SPACE_SDK_SEAMS.md)。这些接缝补齐需要当前 SDK 与 Host，不能仅根据旧包版本假定支持。

2026-11-02 alpha.12 之后的未发布补齐：`productExecutionBinding:1` 支持可信 Main
默认 Skill 与实际消费时的业务解析，`sessionPromotion:1` 支持原 Session 的 CAS promotion。promotion 被拒时错误码是 `conflict`，`data.conflict` 区分原因：`revision_conflict` 表示 Session 元数据已变，重新读取后再试；`already_promoted` 表示已被另一个请求提升，重试无效。
Main 新类型包括 `KodaXClientHostServices`、`RuntimeDefaultSkill`、`RuntimeBusinessBinding`、
`RuntimeExecutionBindingSnapshot/Request/Resolver/Service`，从 `/client` 与 `/runtime` 导出。
Product 输入不能携带这些执行 authority；排队拒绝由 `ClientInputAdmissionError` 显式呈现，
会话 promotion 返回 `ClientSessionPromotionResult` 和权威 `ClientSession.metadataRevision`。
可信 Main 配置读写的原子提交、公开完整读取与可区分的配置锁忙/损坏错误见
[配置提交契约](SDK_MIGRATION.md#2026-11-02-核心配置提交补齐随-v0797-beta1-发布)；
这些维护入口不授予 Renderer 读取凭证或跳过绑定/CAS 的权限。
完整调用顺序、恢复/撤销与旧 Host 行为见 [SDK 迁移说明](SDK_MIGRATION.md)。

2026-10-02 主线 rc.14 修复融合仍属于 FEATURE_298 / v0.7.97。中断后的下一次运行只从当前分支的 canonical Session/lineage、Run status 和已成功保存的显示 checkpoint 读取有限恢复说明；不恢复持久事件日志，也不根据事件推导成功。Host 先等待现有 checkpoint 写入，再按 inputId/turnId、sourceRunId 和 outputId 确认来源，排除已提交的同一输出、Thinking、child 输出及普通通知。工具提出、执行开始、结果已保存分别记录；重复 callId 按所属 assistantOutputId 匹配；执行开始但没有已保存结果时，效果仍为 unknown。说明仅进入临时模型上下文，不能成为用户指令或正式会话正文。未落盘 token 不承诺硬崩溃恢复。

Shell 清理重试耗尽时保留 deferred 进程身份，允许后续对话和 Host close 继续；这不证明进程已退出，也不确认 Stop。ClientRunStatus 和 runs.await 的 ClientRunOutcome 都携带 Host terminal（含 effectOutcome）及实际 Stop 事实；产品继续消费 `effectOutcome: unknown`，不能将执行完成等同于副作用已确认。

2026-10-22 的检查点恢复接入 CLI（print、Ink、classic）与 `ensureKodaXClient`：启动器在本进程存活期间保留已认证身份，Host 连接丢失后自动重连并重新交付完整 Session 视图；正在观察或等待的原 Run 若有有效生成检查点，则经同一个 `runs.recover({sessionId, runId})` 接续。受信任 Main 的 `authorizeExecution` 在新 Host 上重新获取所需凭据/工具租约。Host 仍独占历史、Run 所有权、授权和副作用判定；客户端不重交输入、不重放工具、不拼接旧视图。Stop、显式退出/关闭、授权失败、历史变化和效果不明均不能绕过。底层 `ensureKodaXRuntime` 仍是单次连接启动器，`connectKodaXClient` 仍是被动连接；客户端自身也重启时需要调用方保存的原身份，不能借 Host 重启推导该授权。

> **Protocol v1 已移除（`v0.8.0-alpha.1`, FEATURE_314 T15）**：`ensureKodaXClient`、`connectKodaXClient`、`toKodaXProductClient`、`createKodaXRuntime`、`ensureKodaXRuntime`、`connectKodaXRuntime` 以及 v1 线路/能力键均已移除。请统一使用 Host 协议 v2 客户端（`@kodax-ai/kodax/client` 的 `ensureKodaXHostClient` / `connectKodaXHost` / `spawnKodaXHostClient`，或 `@kodax-ai/kodax/runtime` 的 `createKodaXHost`），详见 [Host client 指南](../public_docs/sdk/host-client.md) 与 [SDK 迁移指南](SDK_MIGRATION.md)。离线退出查询 `readKodaXClientExits` 仍在 `@kodax-ai/kodax/client` 导出。

从旧 `KodaXClient`、Runtime 或文件 API 接入迁移，先读 [SDK 迁移指南](SDK_MIGRATION.md)；v2 客户端见 [Host client 指南](../public_docs/sdk/host-client.md)。本文保留产品语义约束，历史上基于 v1 适配器的调用示例请按 [SDK 迁移指南](SDK_MIGRATION.md) 映射到 v2。

类型与行为以 [client-contract.ts](../packages/coding/src/client-contract.ts)、[SDK 入口](../src/sdk-client.ts)、[运行时适配器](../src/client-runtime-adapter.ts) 为准；产品决策见 [FEATURE_298 D01/T02](features/v0.7.97.md)。本文覆盖公开产品接口，不把 `/runtime` 的全部底层管理、执行和诊断 API 提升为产品承诺。

## 连接、启动与所有权

| 层 | 入口/职责 | 边界 |
| --- | --- | --- |
| 纯类型 | `@kodax-ai/coding/client-contract` | `KodaXProductClient` 和数据类型；无 Host 实例、存储对象、执行回调或 Node 启动代码 |
| Node 产品 SDK | `@kodax-ai/kodax/client` 的 `connectKodaXClient(options)` | 被动连接现有兼容 Host；不会启动、升级或替换进程 |
| Node 产品启动器 | `/client` 的 `ensureKodaXClient(options)` | 委托统一 `ensureKodaXRuntime` 并返回同一产品投影；启动和更新不复制到 UI |
| Node 启动器 | `@kodax-ai/kodax/runtime` 的 `ensureKodaXRuntime(options)` | 负责本机启动、兼容性校验和必要更新；返回底层 Runtime |
| 底层被动连接 | `/runtime` 的 `connectKodaXRuntime(options)` | `autoStart: true` 明确拒绝；启动必须使用 ensure |
| 底层兼容启动器 | `/runtime` 的 `createKodaXRuntime({ mode: 'daemon' })` | 仅委托统一 Host 启动/连接；默认与 embedded 构造、内部 owner 开关和函数型 executor 注入已退役 |

2026-10-29 未发布收口：公开 SDK 不再创建进程内产品 owner，根入口与 `/runtime`
均不导出内部构造器或 inline 所有权切换。旧 JavaScript 构造请求在启动副作用前返回
`runtime_host_migration_required`。独立 llm/agent/coding 库保留，不能作为共享产品
Session 的第二个写入者。旧所有权状态由统一启动器迁移，条件、降级限制和无法自动
识别的无 fence 旧宿主见 [Host 收口迁移](SDK_MIGRATION.md#统一-host-sdk-收口随-v0797-alpha12-发布)。

两个产品入口都返回 `Promise<KodaXProductClient>`；选项可以全部省略。连接时要求 Host 宣告整体 `productClient` v1 契约，覆盖统一业务入口和输出事实；不按单个方法维护客户端能力矩阵。旧 Host 缺少该契约时被动 connect 明确拒绝，ensure 仅沿用现有空闲升级机制，不能强停忙碌 Host 或回退私有执行。

| 选项 | `connectKodaXClient` | `ensureKodaXClient` | 含义 |
| --- | --- | --- | --- |
| `homeDir?: string` | 支持 | 支持 | 包含 `.kodax` 的目录，与 CLI `--home` 的基础目录含义一致 |
| `clientInfo?: RuntimeClientInfo` | 支持 | 支持 | 客户端元数据及可选的 Host 颁发身份凭据 |
| `endpoint?: string` | 支持 | 不支持 | 指定本地 socket/Windows named pipe；省略时使用该 home 的 Host |
| `token?: string` | 支持 | 不支持 | 显式 Host token；省略时从该 home 的 Host 状态读取 |
| `daemonStartupTimeoutMs?: number` | 不支持 | 支持 | 本机 Host 启动等待期限，单位毫秒；省略时采用运行时默认值 |
| `userInputTimeoutMs?: number` | 不支持 | 支持 | 新 Host 的普通提问期限，默认 `0` 无限等待；正值到期返回 unanswered，不修改已运行 Host |
| `onStartupProgress?: (progress: ClientStartupProgress) => void \| Promise<void>` | 支持 | 支持 | 本机启动/连接阶段观察；不等待显示工作，不改变启动结果 |
| `authorizeExecution?: KodaXClientHostAuthorization` | 支持 | 支持 | 可信 Main 的执行授权回调；binding 与 Workflow 上限见 [Space SDK/Host 接缝](SPACE_SDK_SEAMS.md#可信执行授权) |

`ClientStartupProgress` 是纯数据契约，由统一 Node 启动器报告实际阶段：`checking` 检查本机 Host，`starting` 创建 Host，`upgrading` 对符合条件的空闲旧 Host 发起正常更新，`connecting` 建立并认证 Client，`ready` 表示 Client 已通过身份与能力校验、接口可用。`waiting` 附带实际等待原因：`connected_clients` 等待其他客户端退出以允许更新，`host_starting` 等待 Host 就绪，`host_stopping` 等待原 Host 退出。被动 connect 只报告连接阶段，不启动或更新 Host；阶段可以随既有重试重复，连续相同通知会合并，轮询不逐次发通知。

启动新 Host 时还会报告 `{ stage: 'initializing', phase }`：`modules` 加载模块，
`extensions` 发现/加载扩展，`runtime` 装配 Runtime，`recovery` 清理历史子进程并恢复
任务状态，`mcp` 初始化/预热 MCP，`sessions` 恢复会话资源，`a2a` 初始化 Agent 连接，
`listener` 打开 Client 连接入口。阶段在真实操作前报告，快速阶段可能被轮询合并，
不承诺完整重放或百分比；连接已有 Host/等待其他启动者时仍可只报告原有阶段。
父进程复用原就绪轮询，读取既有 bootstrap 日志尾部最多 4 KiB，以本次启动标识和
PID 匹配固定阶段；不增加 RPC、探测、定时器、等待或 owner 状态文件。没有回调时
不启用该日志通道；进度不参与 Ready、超时、清理或所有权裁决。

回调可省略；同步抛错或异步拒绝通过现有诊断报告，不改变认证、更新、等待期限、取消、清理或 Promise 结果。回调不被等待，显示层应快速返回。失败或取消不会报告 `ready`，成功仍以返回的 Client 为准。通知仅在本机调用期间产生，不新增 Host RPC、Run 状态或持久事件日志；不包含 token、命令、进程身份或构建指纹。

CLI 用同一通知驱动加载动画，模块加载、旧子进程清理、Session 读取和工作区准备仍由实际执行它们的 CLI 报告。REPL 的可选 `onBeforeRender` 在恢复提示及初始 banner/TUI 输出前通知调用方清除加载显示；它不是 Host-ready 或输入-ready 信号。SDK 可以用同一 `onStartupProgress` 显示自己的进度，无需依赖终端组件。

`EnsureKodaXClientOptions` 扩展 `Omit<ConnectKodaXClientOptions, 'endpoint' | 'token'>`，避免把任意远端连接当作可由本机更新的安装。`RuntimeClientInfo` 在提供时要求 `name`，其可选字段是 `title`、`version`、`clientType`、`instanceId`、`instanceSecret`。clientType 为 app/cli/diagnostic/automation/unknown，仅供展示；name/title/version 也不证明权限。instanceId/instanceSecret 是 Host 颁发的身份与凭据，应按底层身份契约保管，不能通过自填展示元数据获取管理权限。

`endpoint` 不是 HTTP/WebSocket URL。运行时连接实现依赖 Node；浏览器可通过 `import type` 使用纯契约，但当前没有可直接在浏览器运行的远程 transport 或已实现 Web 服务。

Host 的身份是数据根：每个 `homeDir`/`KODAX_HOME` 只有一个 Host（ADR-075），同一实际 sessions 存储根也只能由一个独立 Host 写入。原先选择 Host 位置的 `profile` 选项已删除；JavaScript 调用方仍传入时抛出 `runtime_host_migration_required`，需要隔离时使用独立的 `homeDir` 或 `KODAX_HOME`，见 [One Host per KODAX_HOME](SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed)。线上字段 `identity.profile` 保留且固定为 `default`，只供旧客户端校验。旧客户端以其他目录名（如老 Space 的 `coder`）启动的 Host 占有 Session 存储时，`ensure`、被动 `connect` 与 `kodax host start|stop|status|logs|restart` 都作用于该 Host，此时 `identity.profile` 报告它的目录名；`readKodaXClientExits` 读取本 home 所有 Host 目录的回执，该 Host 被替换后其退出回执仍可恢复。凭据 profile、Agent/执行 profile 与 Session `profileId` 不受影响。启动器需要区分包版本、运行中的 Host 实例以及实际加载的构建：相同版本号并不证明 clean/build 前后的代码相同。内部 `RuntimeIdentity.build` 的 origin/fingerprint 用于启动器比较与诊断，不进入业务 view，UI 不据每次补丁维护能力矩阵。

启动器把"能否使用"与"是否替换"分开判定。能否使用只看协议与必需 capability：缺少必需 capability 才是不兼容，须在可安全替换时替换，否则明确报错。包版本与构建身份只决定是否替换：启动器先验证当前磁盘构建与自身加载时冻结的构建一致，长寿命旧 SDK 在磁盘被重建后明确拒绝代为更新；能够证明语义版本较旧的 Host，以及相同版本、相同 origin、不同 fingerprint 的 Host，在空闲时执行正常更新。替换因 Host 忙碌或仍有其他客户端连接而无法进行时，启动器以真实客户端身份直接使用该兼容 Host，不等待启动期限耗尽。相同版本但 origin 不同的 Host 归属另一安装，本启动器从不接管它，而是直接使用；fingerprint 不同时记录 `runtime.daemon.compatible-host` 诊断。缺少构建身份的同版本旧 Host 仍须明确报错。被动 connect 不因本机构建不同要求替换兼容 Host，从而允许其他版本客户端及未来 Web 连接。因此，任何客户端可观察的 Host 行为变化都必须提升对应 capability 版本，不能只依赖包版本或构建差异表达。

构建身份按实际文件字节计算，不判定代码是否语义等价。origin 是实际启动入口的规范路径（Windows 统一大小写），fingerprint 是有序运行文件路径、大小和内容的 SHA-256。源码启动覆盖 `src` 生产代码、四个 workspace 的实际 `dist`、当前平台的 native 产物、包及锁文件和运行所需配置模板/启动脚本；dist 启动覆盖实际 bundle、分块与随附运行资产；binary 启动覆盖实际可执行文件及 builtin/vendor/native/worker 等 sidecar。它不读取用户配置，不创建 build manifest 或新配置。

哈希跳过测试、文档、声明文件、source map 和构建元数据/缓存；源码模式读取已编译 native 候选，不扫描 Rust 源码或其编译缓存。实现用固定 64 KiB 缓冲区分块读取；缺失必需文件、读取失败或目录循环明确报错。字节相同的重建可复用 Host；字节不同即使语义相同仍是不同构建。该身份不是文件监视器：重建后的旧 SDK 需重新加载，磁盘被并发修改不构成任意时点原子安装保证。

自动更新仅适用于可验证身份、可正常管理且空闲的旧 Host：请求正常 shutdown，等待原进程真实退出，然后启动并连接目标构建。需要更新但 Host 忙碌、身份变化或不能确认退出时明确失败并给出重试入口；较新且兼容的 Host 可直接连接，较新但不兼容时明确拒绝，不降级。并发启动的初始化握手及更新前只读管理预检遇到 `conflict`，或可重连的 `protocol_closed` / `transport_error`，可在既有预算内释放连接、退避并重新观察当前 Owner；停机请求和业务操作失败不因此重放。损坏数据、无效帧及主动关闭不按瞬时连接冲突处理。启动中的 owner 等待就绪，退出中的 owner 等待精确进程退出后再进入原有锁竞争。整个过程不强停工作、不启动第二个写入者。普通 connect 保持被动，即使启动器能够更新也不替用户执行更新。

多个启动器同时刷新时，临时连接也受 `connected_clients` 保护。失败者先释放连接，在同一个启动截止时间内退避并重新探测；退避窗口兼顾上次检查耗时，避免固定的短间隔持续打断另一个启动器的慢预检。重试不重置期限，也不因客户端自称 launcher 而忽略它。底层启动取消信号会终止退避。竞争持续到期限时明确失败，不保证任意竞争都能收敛，不新增跨进程选举或恢复票据。现有启动进度类型不变，只读预检重试使用 `checking`，连接竞争及旧进程退出仍使用对应 `waiting` 原因。

`disconnect()` 仅释放本连接；`ClientObservation.close()` 仅结束一个观察。它们不表示 Run 停止或 Host 退出。`host.shutdown()` 请求空闲 Host 正常关闭，返回 `{ accepted: true }` 只代表接收请求，不能替代启动器对退出和清理完成的确认。

Host owner 实际销毁视图服务时，先停止新的读取、刷新和监听注册，再等待该服务已准入
的视图与条目读取及检查点保存。已从 Session map 释放的在途读取仍须结算，不能在关闭
完成后重建存储索引；并发关闭共享结算，保存失败继续传播。这是 Host 内部关闭边界，
不把 Client 断连或结束单个观察改成 Host 退出。

启动历史进程恢复由取得独占 Owner 和 Session 存储所有权的共享 Host 在就绪前执行；连接客户端不重复扫描。退出收尾仅处理本进程精确注册的子进程，保留 Job、supervisor、实际退出及持久化清理结果的验证。私有 embedded Runtime 和被动 connect 不执行共享 Host 的全局恢复。预检对已认领且验证过 admission 的 Actor 使用现场控制器，其余读取规范 Actor 元数据；仍覆盖全部 admitted、未归档 Session，保留并发写入、文件身份和 Owner 检查，忙时持久化不妨碍读取现场状态。恢复列表索引不构成空闲证明。

### 通过 stdio 连接本机共享 Host（v2，未发布）

`kodax host connect --stdio` 复用本机启动器查找或启动共享 Host，父进程以 `owner` 身份发送不带 `auth` 的 `kodax/2` 握手。每个并发窗口使用独立的 `(instanceId, instanceSecret)`。stdin EOF 只断开此连接，桥接进程不会自动停止共享 Host、重连或重放请求。Windows 上直接启动程序，避免 `cmd.exe /C kodax.cmd`，不套 Job 或启用 `JOB_OBJECT_LIMIT_SILENT_BREAKAWAY_OK`。详见[接入指南](../public_docs/sdk/host-client.zh-CN.md#通过-stdio-连接共享-host)和[协议参考](../public_docs/sdk/host-protocol-reference.md#the-stdio-binding)。

### 自己的 Host（v2，未发布）

应用独占 Agent 时运行只服务自己的 Host（ADR-094）。它就是 `kodax host serve` 的 Host，v2 契约全部适用；下面只列不同之处。用法见 [A Host of your own](../public_docs/sdk/host-client.md#a-host-of-your-own)。

- **入口**：进程内用 `/runtime` 的 `createKodaXHost({ home })`，再 `host.connect({ client })` 得到 `KodaXHostClient<'local'>`；子进程用 `/client` 的 `spawnKodaXHostClient({ home, client })`，它启动 `kodax host serve --stdio`。两者的连接都是 `owner`，不需要凭据。
- **home**：数据根本身，必须是绝对路径。运行期间锁住这个数据根：别的 Host、CLI、启动器立即失败（`home_private`），错误给出持有者的应用名（锁记录的 `privateTo`）。不开 socket，不写 token，不起 A2A 或网络监听。
- **进程内的共享**：一个进程一个 Host，第二个 `createKodaXHost` 被拒绝并给出正在使用的 home。运行期间数据根是进程级的（`setAgentConfigHome`），home 的 `config.json` 设置的 `KODAX_*` 写进 `process.env`，提供商与工具注册表、LSP、Windows 进程辅助程序全进程共用。Host 在嵌入方的诊断接收器之上叠加一个接收器，两边都收到诊断，Host 另写自己 home 下的日志。
- **边界**：Host 不结束进程，不装信号处理器，不写 stdout/stderr。`close()` 在有上限的时间里让 Run 收尾，结束客户端，只结束本 home 下自己启动的子进程，然后放开 home；`closed` 在 Host 结束时落定（含 `host.stop`），之后可再创建。导入 `/runtime` 不加载 Ink/React。
- **子进程**：`--stdio` 下 stdout 只有帧，其他输出改到 stderr；stdin 结束即 Host 收尾退出。首次握手最长 60 秒，超时以 `unavailable` 失败并引用子进程 stderr。子进程退出后客户端在同一 home 重启并按普通断线恢复；只有子进程曾经成功服务过才重试。Windows 上子进程与父进程共用控制台（不 `detached`），Ctrl+C 会一起停掉它，客户端随后重启；其他平台子进程在自己的进程组里。
- **stdio 绑定**：每行一个 JSON-RPC 帧，没有关闭码，stdout 结束即断开；消息格式错误时 Host 回一条 `id: null` 的失败，连接继续；超过 8 MiB 的行得到一条 `limit_exceeded`（`reason: invalid_frame`）后断开。`--stdio` 拒绝 `--orphan-exit-ms` 和 `--sessions-dir`。规则见 [协议参考：The stdio binding](../public_docs/sdk/host-protocol-reference.md#the-stdio-binding)。

`sessions.list()` 按 `lastMessageAt`（最近真实用户/助手对话消息时间）倒序，缺失时用 `createdAt`，再按创建时间及 ID 倒序稳定排序。`ClientSession` / `ClientSessionSummary` 提供可选 `lastMessageAt`；读取、标题/设置/Actor 保存、合成唤醒和历史压缩不产生新对话时间，历史复制沿用来源时间。时间只用于列表展示，不定义跨 Session 的事件顺序。旧记录只在有可靠消息时间时补充该事实，缺失时回退创建时间，不用文件 mtime 推测。

筛选和排序先于 `limit`。`before` 仍按 `createdAt` 过滤。新不透明游标保存返回时的排序边界，锚点删除或活动更新后仍可继续；分页是实时列表，不提供跨页快照，新活动可能使记录移到已浏览边界之前，刷新第一页获取最新结果。SDK、Host 和裸 `kodax -r` 采用相同时间与排序语义；裸恢复列表保持只读，不启动 Host 来显示列表。

完整客户端退出使用 `lifecycle.requestExit/readExit/listPendingExits`，断连后使用 `/client` 的 `readKodaXClientExits` 查询持久化回执。它结算本客户端工作，保护其他客户端，并分别报告请求接受、本客户端清理、精确 Host 退出与 unknown。恢复读提供独立 `recovery.state: ready/pending/blocked`、`reason`、`nextAction` 与 `checkedAt`；ready 只证明可以启动/连接，不把原 cleanup/执行 unknown 改成成功；原 Host 进程退出后只等待仍存活的进程，其余缺口作为 ready 的 `reason` 保留。Space 用 recovery 判断启动门禁；字段缺失时不能推断 ready。`listPendingExits` 排除已 ready 的历史，`readExit` 和离线查询继续保留它们。旧退出请求不能清理或停止替换 Host。累计用量、请求/工具执行事实及根/子上下文快照使用 `statistics.read/readRequests/readTools`；不由最新 activity 或 permissionMode 推断。独立 `agents.spawn/followup` 使用可信 Main authorizer 的 `agent_spawn/agent_followup` 接缝，新的 native turn 单独授权。持久化、断连、Host 重启和 adapter 可观察性边界详见 [Space 接缝](SPACE_SDK_SEAMS.md)。

## 公开域与全部方法

下表的方法名对应 `KodaXProductClient`；具体参数联合、可选字段和返回类型直接引用 TypeScript 定义。

| 域 | 方法 | 语义与结果 |
| --- | --- | --- |
| `host` | `shutdown` | 请求正常关闭空闲 Host |
| `lifecycle` | `requestExit`, `readExit`, `listPendingExits` | 请求本客户端完整退出、查询回执及尚未结算的退出请求；接收、清理、Host 退出与 unknown 分开报告 |
| `statistics` | `read`, `readRequests`, `readTools` | 读取累计用量、上下文快照及分页请求/工具执行事实；不从当前活动或显示项推算 |
| `commands` | `execute`, `readPrompt` | 按注册名称/参数执行，或只取可编辑纯文本；可信 hooks/model/tools/fork 元数据不返回客户端 |
| `review` | `start` | Host 捕获 git diff、构造普通 review 或既有 scoped-review workflow，并返回对应 Run |
| `agents` 审查 | `reviewLean` | Host 读取该 Session 项目的 AGENTS.md 并启动精简审查；缺文件明确返回失败消息 |
| `sessions` 压缩 | `compact` | 手动压缩接受自定义指令；Host 检查 idle、执行并提交，返回 tokens/messages/report、可选有界 `memorySeed` 或明确失败原因 |
| v1 `memory`（历史） | `forProject`（v0.8.0 开发版已删除） | Host 派生项目身份；返回 refs/inbox/proposal/reviews 查询、remember/forget/approve/reject、rebuild 和可信 open target |
| `learning` | `list`, `get`, `getSnapshot`, `events`, `subscribe`, `acknowledge`, `snooze`, `reject`, `disable`, `rollback`, `promote`, `review`, `trust` | 客户端通知状态保持原作用域；治理动作修改 Host 共享事实，沿用已有订阅流 |
| `sessions` 基本管理 | `create`, `list`, `read`, `delete`, `archive`, `unarchive` | 创建、查询、删除和归档 Host 所有的 Session；`list` 接受项目、scope、归档、分页、tag、surface 过滤 |
| `sessions` 设置 | `getSettings`, `updateSettings` | 返回原始 Session 覆盖；下一次物理请求采用新选择，patch 的 `null` 清除覆盖并恢复 Host profile 配置，缺失不制造新的执行默认值 |
| `sessions` 条件设置 | `getSettingsVersioned`, `updateSettingsVersioned` | 读取 `{ revision, value }`；更新必须携带 `{ expectedRevision }`，过期时 `conflict` 且不写入，错误的 `data` 是 `{ conflict: 'revision_conflict', currentRevision }`，用来和其他 `conflict` 区分。复用 Host 既有设置 CAS，普通编辑无需使用，不新增操作回执或恢复协议 |
| `sessions` Auto 诊断 | `getAutoModeStats` | 返回现有 Host Auto 拒绝、熔断和分类器健康事实；非 Auto 为 undefined，不创建第二套权限状态 |
| `sessions` 显示 | `observe`, `readItem` | 当前显示视图及其替换；补读显示项的完整正文或工具输入 |
| `sessions` 图片附件 | `readItem(..., {part:'attachment', attachmentIndex, attachmentOffset, expectedImageSha256})` | 读取该 Host 项已附带的 PNG、JPEG、WebP 或 GIF 字节块，返回实际 mediaType；不接受客户端文件路径 |
| `sessions` 历史 | `readHistory`, `readHistoryEntry`, `searchHistory`, `resolveHistoryTurn` | 规范对话分页、超大项正文和全 Session 搜索。支持时可定位搜索结果，并为 Fork/回退解析完整轮尾。 |
| `sessions` 目标 | `readGoal`, `createGoal`, `pauseGoal`, `resumeGoal`, `clearGoal` | 读取及修改共享持久目标；创建、状态转换和预算遵守领域约束 |
| `sessions` 通知 | `appendNotice` | 由 Host 保存通知正文及可选来源 |
| `sessions` 分支 | `readLineage`, `labelEntry`, `selectBranch`, `rewindSession`, `forkSession`, `recoverSession` | 读取分支、标签、选择头、回退，以及派生新 Session |
| `inputs` | `submit`, `read`, `withdraw` | 提交有身份的用户意图、查询接收状态、撤回队列项并取回原始输入 |
| `runs` | `startTool`, `read`, `recover`, `stop`, `await` | 显式工具执行、读取生命周期、在有效授权下接续原 Run 的生成检查点、停止单 Run、等待真实终态 |
| `sessions` 停止 | `cancel` | 固定已有 Run 的 Session 顺序边界，停止边界内的排队及活动 Run，返回请求接收与清理确认事实 |
| `workflows` | `start`, `list`, `get`, `subscribe`, `pause`, `resume`, `stop` | Host 内启动和控制声明式工作流；读取完整进度快照，订阅既有工作流事件；控制方法返回是否成功 |
| `interactions` | `list`, `respond` | 查询待答请求，以精确 requestId 回答；首个有效答案生效 |
| `permissions` | `listGrants`, `revokeGrant` | 读取显式授权和 revision；按 grantId + expectedRevision 撤销 |
| `registrations` | `list`, `upsert`, `setEnabled`, `remove` | 管理外部 Agent 注册；保留领域配置 revision 和管理归属约束 |
| `agents` | `tree`, `detail`, `spawn`, `send`, `followup`, `interrupt`, `output`, `wait` | 查询和控制 Session Actor；`wait` 按 sequence 等待一个事件或超时，支持调用侧 AbortSignal |
| `config` | `read`, `readEffective`, `patch`, `reload` | 读取已保存默认值或有效执行配置、修改及重载用户默认配置；独立于 Session 覆盖 |
| `catalog` | `extensions`, `providers`, `models`, `reasoningEfforts`, `probeReasoningEfforts`, `forgetCapabilities`, `commands`, `skills` | Host 已加载扩展的诊断及发现的 Provider/模型/推理档位/命令/技能；probe 明确发起 Provider 请求，连接与普通发现不隐式探测 |
| `mcp` | `status`, `listServers`, `getServer`, `validateServer`, `upsertServer`, `deleteServer`, `reloadServers`, `listTools` | 管理纯 MCP 配置、读取 Host 当前连接状态和查询工具；可执行连接留在 Host |
| 连接 | `disconnect` | 释放本连接及其资源，保留共享 Host 和工作 |

### 配置生效边界

`config.patch/reload` 成功表示保存或重读完成，不代表活跃 Run 已改变。
`config.readEffective().application` 是 Host 对每个公开配置字段的应用契约：

| 边界 | 字段 | 确认方式 |
| --- | --- | --- |
| `immediate` | fallbackProviders、stallLog | 后续请求/日志采用新值；不改变已发出的请求 |
| `next_run` | provider/model、effort/planModeEffort/thinking/reasoningMode、permissionMode/agentMode、maxOutputTokens、disablePromptCache、cacheWarming、lsp、fast/deep Provider/Model、repoIntelligenceMode/Trace、workflow | 在新 Run 准入时捕获；活跃 Run 不因全局 patch/reload 改写 |
| `extension_reload` | extensions | 等待 Host 的 integration watcher 校验并 reconcile，新增和删除都不用重启；检查 catalog.extensions 与配置状态 |
| `restart` | locale、providerModels、lspAutoDownload、acpLogLevel、sessionRetentionDays、repoIntelligence | 重启 Host 后检查相应能力；旧进程不承诺应用 |

`extensions` 读写的是 Host 实际加载的那份：`integrations/extensions.json` 存在时读写它（清空时文件保留、列表为空），
不存在时读写 `config.json`。这个文件变了，配置的 revision 也跟着变。

按新 Run 捕获的输出、缓存、LSP 和模型分层默认低于真正的外部环境变量，低层 SDK
显式 Run 参数优先。`fallbackProviders/stallLog` 保留既有即刻控制：显式
`config.patch` 可更新其进程环境投影，不能将这条路径误认为只保存下次默认。
Session 覆盖仍遵循已有解析顺序；清除上述 next_run 保存值时仅清除其旧启动投影，
保留真正外部环境。`applied:true` 表示该值已接入对应应用边界，不能解释为当前每个 Run
已采用它。旧 Host 缺少 application 时保留未知，不由客户端补造支持。

extensions 还遵循已有配置来源优先级：integrations/extensions.json 存在时，config.json
中的旧 extensions 字段不再是生效来源；不能用 core config patch 覆盖它。watcher
异步应用配置，失败保留上一份有效快照。可信 Runtime 的
`catalog.reloadExtensions()` 只重载已加载扩展的代码，不等于重读新增路径配置。
Main 的可信 Runtime 连接可用 `(await runtime.daemon.inspect()).integrations?.domains`
读取实际来源和诊断，再配合 Product 的 `catalog.extensions()` 确认已加载能力。
只读集成健康时用 `runtime.daemon.integrations()`（`daemon.integrations.get`），它不跑
daemon preflight，适合状态面板轮询；Host 以 `integrationConfigResilience.healthQuery`
声明支持，旧 Host 上客户端抛 `daemon_upgrade_required`。
A2A 服务不决定 Host 能否启动（ADR-093）：端口被占、任务库被锁或不可读等失败时
Host 照常 ready，`a2a` 域带 `code: 'activation-failed'` 的诊断，`message` 是写给
用户的原因与修复方法；Host 自动重试，`a2a.json` 改动后立即重试，恢复后诊断消失。
`restart` 表示 SDK 承诺的重新装配边界；单个读取路径更早看到保存值，不证明整个
执行进程已完成重配。locale 等消费端选项还需相应 UI/客户端重新读取或重启。

`sessions.updateSettings` 是另一条契约：provider/model/reasoning/effort/thinking、
permissionMode/planModeEffort 在下一次物理请求采用新选择，已发出的请求保持原样；
运行中选 plan 权限也更新实际 effort。workMode 受安全空闲门禁约束；agentMode
修改供后续独立 Run 使用，已接受的排队/续接输入保留原执行模式。
`runs.read(runId).workMode` 报告实际模式；缺失时表示旧 Run 未记录，不能拿 Session
当前选择补齐。`runs.read().effectiveConfig` 是最后一次实际装配的模式、profile、验证要求和
工具集合：`toolScope` 包含可执行的 deferred/Script 叶工具，`modelToolScope` 是请求模型
看到的 schema。显式工具调用省略 modelToolScope，旧 Run/尚未装配时省略整个快照。
快照会随请求更新并持久化，重连与 Host 重启不依赖客户端重新推导；不表示操作已获审批。
Partner persona 不额外禁止 write/bash/edit/子任务；显式工具策略和授权继续约束能力。
显式 profile 与工具策略的 Agent 组合参见
[迁移契约](SDK_MIGRATION.md#2026-10-30-sdk-组合契约修复随-v0797-alpha12-发布)。

`workflows.start` 接收 `inline`（manifest + source）、`request` 或 `name` 声明式来源，返回 `declined` 原因或 `started` 的 runId。它不接收预执行模块或函数。MCP 配置允许 stdio、SSE、HTTP 等 MCP transport；这不意味着产品 Client transport 已支持这些协议。

`workflows.get` 返回现有工作流进程的完整数据快照，包括 items、counts、progress 与 lineage；`list` 保留计数、起止时间和 runDir，不让 UI 从摘要推算进度。`subscribe` 复用已有事件流，返回可关闭的订阅，不代表断线期间事件会无限重放。客户端重新连接后应重新读取快照。所有这些类型都是数据，不暴露 Host 执行对象。

`workflows.list` 的 `displayName` 与 `updatedAt` 来自同一 Host process snapshot；更新时间不是开始时间、结束时间或客户端读取时间。旧 Host 的列表缺少更新时间时，SDK 通过已有 `get` 只读补齐，补读失败明确拒绝；未设置显示名称不触发补读。不同 RPC 之间可能有真实进度更新，字段一致性以稳定读取窗口为准，不承诺跨调用原子快照。

`permissions.listGrants` 保留 Host 记录的可选 `sessionId`，用于区分不同 Session 的同标签授权。字段缺失只表示未提供 Session 归属，不能据此推断为全局授权；`persistence` 仍按原语义解释。撤销继续只使用 `grantId + expectedRevision`，revision 过期时的 `conflict` 同样带 `data: { conflict: 'revision_conflict', currentRevision }`，显示字段不构成新的授权依据，不公开内部 matcher。线上方法 `permission.grants.revoke` 可以不带 `expectedRevision`，这时按 `grantId` 直接撤销，不做 revision 比较。

Learning/Workflow 订阅的 `ready` 只表示 Host 已完成注册，不表示快照同步。Workflow 可传可选 `onError`；Learning 的 `ready` 及 iterator `next` 保留早期失败，多个 `next` 按 FIFO 接收事件。故障拒绝所有等待并终止观察；显式 `return` 清空事件、令剩余等待 `done`，不会重写已经拒绝的 Promise。主动关闭发生在握手前时 `ready` 拒绝，迟到的成功握手只释放远端订阅。

传输断连、Host 学习服务故障与 Run 终态是独立事实。消费者报告观察错误，重新订阅并等待 `ready`，再读取 snapshot/list/get；读取期间的通知作为再次刷新信号，按领域 revision 去重，不重放 mutation。Ink Learning 和工作流完成观察使用这一恢复顺序，Session.observe 保留自身恢复语义。

该保证要求 Host 公告 `subscriptionLifecycle: { version: 1, errorNotifications: true }`。订阅请求显式 opt-in `reportErrors`，Host 才发送 `subscription.error`，避免旧 SDK 收到未知通知；不新增 RPC，也不提升 productClient v1。新 SDK 可连接旧 Host 使用其他兼容功能，但 Learning/Workflow 订阅在发送 RPC 前返回 `daemon_upgrade_required`，不宣称旧 Host 能报告内部观察失败。自实现 Product Client 需为这两类订阅提供 `ready`；同步注册可返回已完成 Promise。

`catalog.commands/skills` 的 `source` 是 Host 解析出的注册来源字符串。Provider 的 capabilityProfile 描述后端执行特点；客户端不自行猜测 Provider 行为，不将探测失败伪装成不支持。config/Session 设置可选字段及默认规则由类型与 Host 解析决定，不应靠 UI 复制默认值逻辑。

产品 Session 未在 profile 或会话覆盖中指定权限模式时，Host 的有效模式为 `accept-edits`，`view.settings` 与产品输入实际执行使用同一默认。`getSettings` 继续只返回原始会话覆盖，清除覆盖后重新继承 Host 默认，不补写 config 或 Session 文件。明确的 `plan`、`auto`、`full-access` 等仍按既有优先级处理。底层 `/runtime` 未声明权限的调用不因此取得产品默认授权；UI 不能通过启动时写入本地默认修补两端差异。

产品 `workflows.start` 同样采用这些有效默认值，不能因为它没有普通 inputId 就退回另一套执行设置。产品适配器通过既有底层 workflow.start 的 `settingsDefaults: 'product'` 意图选择该规则；这不是认证凭据，也不写入 Session 覆盖。Host 在首次执行及运行中设置变化时保持同一解析规则。该可选底层参数要求 Host 声明 `workflowSettingsDefaults: { version: 1 }`；新 SDK 在旧 Host 上发送此类请求前返回 `daemon_upgrade_required`，不静默忽略。未指定该参数的底层 Runtime 调用保留原权限默认，`KodaXProductClient` 不增加方法或调用参数。

Session 可选 `planModeEffort` 表达明确的计划模式默认：Host 仅在模式为 `plan` 且没有 Session `effort` 覆盖时采用它；离开计划模式后恢复原有 effort 解析，客户端无需回写缓存。`null` 清除覆盖。既有 `sharedSessionSettings.keys` 声明支持；旧 Host 未列出该键时，新 SDK 在发送包含该字段的设置 mutation 前返回 `daemon_upgrade_required`，其他设置仍可使用，不提升整个 productClient 版本。ACP 初始化只提交明确的选项/环境意图，普通 prompt 不回写缓存设置；显式 prompt effort 和模式切换仍提交对应的窄设置意图。计划批准使用完整 `options.plan`，Host 模式变化通过 ACP `current_mode_update` 显示。

Session 可选 `workMode` 为 `agent | coding`，缺失或 `null` 清除后采用 Coding；它不是权限或 AMA 模式，也不是全局 config 字段。`script` 自 revision 5 起不再是工作面，v2 与进程内 Runtime API 的入参与返回都拒绝它（`invalid_params`）；CLI `--work-mode script` 与 REPL `/work-mode script` 在入口映射为 `{ workMode: 'coding', toolMode: 'script' }` 后才调用 v2，遗留会话文件与 Run 恢复点在读取时将 `workMode: 'script'` 及历史 `toolMode: 'code_mode' | 'code_mode_only'` 懒迁移为 `toolMode: 'script'`。
仅首次 Run 被接纳前经同一 Session owner 选择；之后普通、versioned mutation 和单次 Run 参数均拒绝改成其他模式（同值写入允许）。版本化设置快照返回只读 `workModeLocked`；Host 持久化该事实，重启、历史清理或 Run 索引淘汰不会解锁，已有完整 lineage 的会话同样锁定。
选择随 Session 重启恢复，模型切换不修改它。旧 Host 未在 `sharedSessionSettings.keys` 声明 workMode 时，客户端在 mutation 前明确拒绝并要求升级。
新版 Host 仅为新会话显式记录首轮前状态；旧版或导入会话缺少该事实时保持原模式，需新建会话才能另选。不在启动时读取、改写所有历史正文。
旧格式 Session 的同一 Run/Turn generation 恢复延续原有效执行模式：原身份、已停止 owner、精确 checkpoint 和 fresh authority 均须通过现有校验。它不选择或回写 Session 模式，也不写入新的锁标记；后续新 Run 和设置 mutation 继续受 Session 锁约束。持久 Run 模式与原执行快照不一致时拒绝恢复；新绑定不能改变原有效模式。显式新格式锁元数据不享有该兼容路径。
Script 选择及 Run 准入进行无工具、无模型的本地 VM 可用性检查；失败保留原选择，不能先生成再发现执行器缺失。
首轮提供完整叶契约，原生控制项、undo 和支持后台命令的 bash 保留；回执与原生错误证据保留，未结算 cell 不自动重放。
当前 Windows 离线证据及尚未验证的完整任务效果见 [Issue 394](KNOWN_ISSUES.md#issue-394-agent-and-script-whole-task-non-inferiority-is-unproven)。

`catalog.extensions()` 返回 Host 已加载的扩展和注册诊断，只有纯数据，不包含处理函数或 Node 运行时对象。`mcp.status()` 只读当前连接状态，不唤醒 lazy server；`reloadServers()` 明确重建连接集合，`listTools({forceRefresh:true})` 明确刷新目录。REPL 的 `/extensions`、`/mcp` 使用这些相同入口，客户端无需另建 extension runtime。

无交互的 one-shot CLI 在订阅视图后提交输入：属于本次 Run 的权限请求及时拒绝；单选、多选、自由输入等普通问题使用 `{ kind: 'skip', reason: 'non_interactive' }`，不代填默认值；MCP 映射为协议 `cancel`。模型收到正常的 `unanswered/non_interactive` 工具结果，Run 按实际执行结果结算；不把跳过一个问题等同于停止整个 Run。这个行为属于该 CLI 消费者，不改变 Host 的全局审批超时，也不回答其他 Run 的请求；可处理交互的 SDK/Web 消费者仍使用同一 Interaction 契约。

one-shot 的调用设置仍临时写入共享 Session，并非独立的 Run 设置层。持久 Session 只在设置版本仍等于该次写入的版本时恢复；另一 Client 修改过任意设置后，保留新的设置事实并报告恢复冲突，调用旗标中未被覆盖的字段可能继续保留。初次应用也使用读到的版本，避免在读取与应用之间覆盖新编辑。不通过读后无条件写入、重试旧恢复或创建第二份设置权威来消除冲突。

`commands.execute` 接收 `sessionId`、`inputId`、注册 `name` 和可选 `args`；`review.start` 接收 Session/Input 身份及参数，`agents.reviewLean` 接收 Session/Input 身份。三者都要求 `run:control`，实际执行保留忙时拒绝。帮助和命令正文读取不经过执行的空闲门禁。承接 FEATURE_299 后，未声明 `execution: configuration` 的 extension handler 经正常工具执行入口运行，立即返回 `started.runId`；没有模型调用或没有输出也仍有真实工具 Run。Host 保存一次原始输入，并为 handler 提供所属 Run、取消信号及受检工具调用。handler 返回模型 invocation 时在同一 Run 内继续执行，复用原 inputId 和工具历史；模型、工具限制与 fork 仍由 Host 从注册结果解析。声明 `execution: configuration` 的命令才直接返回 `completed`，不伪造执行 scope。`completed.success` 和可选 `message` 是该动作的结果，`started.runId` 只是已启动身份；客户端随后观察 Session、等待 `runs.await`，不能把它重新提交为输入。

prompt/extension 的模型偏好、工具限制、hooks 和 fork 由 Host 从可信注册来源执行。hook shell 沿用正常工具授权路径；PostToolUse 与 Stop/SubagentStop 结算后才报告终态，fork 结果提交回原 Session 后才完成。`disableModelInvocation` 不禁止用户显式调用。低层 daemon 输入也不能携带 Host-only command 描述符来注入这些策略。

Ink 的命令结果和设置快捷键反馈通过既有 `sessions.appendNotice` 保存为 client-only 通知，再由 Host view 显示；不能只追加到会被下一帧替换的本地 history。通用命令输出收集路径（如 `/model` 查询、切换结果和错误）在没有启动 Run/模型 invocation 时，将输入与结果一起记录；设置快捷键和会话操作 callback 的反馈单独记录结果。这些通知不提交给模型；已启动 Run 的输入继续由 Host 唯一保存。通知保存失败应显示原结果及保存失败原因，不重试执行命令。切换 Session 后的反馈属于切换后的 Session，不携带旧 Session 的命令回显。

注册命令的第一个参数为 `help`、`--help` 或 `-h` 时，沿用原帮助语义，只返回说明，不执行 handler 或模型。客户端使用 Host 命令目录的名称及 aliases 判定注册命令，不能因为本地没有 extension runtime 就当作未知命令，也不能让同名 Skill 抢占已注册命令；`/skill:name` 保留显式 Skill 含义。

交互式 CLI 和单次 CLI 都把 Skill 原文通过 `inputs.submit` 交给 Host，不在客户端预先执行动态上下文或 hooks。单次调用的既有 repoIntelligenceMode/Trace 参数与模型、effort 等参数通过 Session 设置表达；持久 Session 在调用结束后恢复原覆盖，临时 Session 由 Host 按既有生命周期清理。设置恢复失败会明确诊断。单次 CLI 为保留原 JSON/text 进度格式，仍使用底层只读进度适配器；它不执行任务、不提交输入、不裁决终态，产品结算由 `runs.await` 决定。

`commands.readPrompt` 是明确的 SDK 纯读取能力，返回 `{title, text}` 或 `null`。它不会调用 extension handler、运行 hooks、保存输入或启动模型；取消读取后的本地草稿没有执行效果，编辑后通过普通 `inputs.submit` 提交也不携带原命令的权限元数据。当前 CLI 没有新增草稿按钮或 `--manual` 标志；旧 hook 阻止执行的 manual output 是结果提示，不被解释成编辑器模式。

命令或 review 的回复丢失时不能透明重放：extension 副作用可能已发生，即使没有 Run 或用户输入可查询。若收到 started 身份，直接跟随原 Run；没有收到身份时只能检查已知领域事实、显示结果不确定并由用户决定后续操作，不能自动重跑 handler。

在 v1 中，`memory.forProject` 返回的 controller 仅含已有用户操作。proposal 预览附带 `revision` 和 `expectedFingerprints`，批准/拒绝应回传所见版本，forget 应传已读正文指纹；Host 重新校验精确引用，过期预览不能批准新内容。`reviewerProviderConfigured()` 是取得 plane 时的状态；需要刷新时重新调用 `forProject`。doctor 使用这些查询事实，`ensureOpenTarget` 只验证路径和必要目录，本地编辑器由 UI 打开。Learning 的 acknowledge/snooze 只改变调用客户端的通知状态，disable/promote 等治理动作则对其他客户端可见。Learning 拒绝时的错误码：找不到是 `not_found`（`data.reason: capability_not_found`），名字或 slug 对应多个是 `invalid_params`（`ambiguous_name`），生命周期不允许或该 capability 不支持此动作是 `conflict`（`data.conflict: invalid_transition` / `unsupported_action`），执行期间 capability 已变是 `conflict`（`revision_conflict`），存储损坏是 `data_corrupt`；以前这些都报 `internal_error`。

手动 compact 和领域修改丢失回复后不能自动重放。调用方应读当前历史、预览或领域状态；`compacted: false` 的 `reason` 需原样处理，不能把 Provider 失败显示为“无需压缩”。

### 侧聊与发给父会话的留言

支持 `sideChat: 1` 的 Host 提供 `client.sessions.openSide(parentSessionId)`。返回的 `ClientSession.sideChat` 包含 `parentSessionId` 和 `boundary`，空历史时边界为 `null`。并发打开同一主体、父 Session 和分支会复用同一子 Session。后续通过 `inputs.submit`、`sessions.observe` 和 `runs.stop` 使用子 ID。恢复跨连接私聊需要保留客户端的原有主体身份。普通 Session 列表隐藏侧聊。

侧 Run 的可用工作区工具限于执行策略允许的 `read`、`glob`、`grep`。Host 为该 Run 绑定 `send_to_parent({text, wake?})` 的唯一收件人。工具的回执可为 `queued` 或 `delivered`；后者表示已进入父模型上下文。父会话的 canonical 记录带有 `_synthetic: true`、`_source: 'side-chat'` 和发送者、消息 ID、正文。Provider 使用其支持的消息角色；模型通过固定的侧 Agent 署名与正文中的来源 ID 识别留言。父侧视图提供署名回执。Host 用侧 Run 和工具调用 ID 对账。旧 Host 经能力协商返回不支持；需要受限凭证的空闲父会话等待其调用方重新准入。

结束侧聊用 `sessions.delete(侧 ID)`，REPL 的 `/side end` 先停止在途的侧 Run 再删除。删除父 Session 会一并删除它的侧聊。Host 不提供按父 Session 查侧聊的接口，也不报告继承了多少历史；客户端自己记住打开过的侧 ID（ADR-081）。

### 会话唤醒、后台工作与定时任务（FEATURE_323，ADR-096）

没有用户输入时，Session 只经唤醒收件箱开始一轮：后台命令结束、后台子 Agent 或 Workflow 报告、Monitor 输出、定时任务到点、别的 Session 发来消息。Session 空闲就开一轮；正在跑就在下一步并进这一轮；用户的一轮会带上所有放行的唤醒。这样开的一轮在 Session 文件里是 `_synthetic: true`、`_source: 'session-wake'` 的用户消息，`inputIds` 记下送达的唤醒；v2 视图和历史里它是 `task_completed` 类型的条目，文本说明发生了什么，子 Agent 或 Workflow 的报告还带 `task`。客户端把它显示成事件，不当作用户说的话。

- 视图的 `wake`（可选）：`pending` 是还没送达的条数，`held` 说明为什么现在不开一轮。`reason` 是 `stop`（用户停过这一轮，Session 自己的后台完成等用户下一次输入）、`limit`（连续 20 轮没有用户输入，用户下一次输入放行）或 `client`（这一轮需要客户端借出的东西，`waitingFor` 说明是什么）。不认识的原因按“暂停”显示。
- 视图的 `backgroundShells`（可选）：本 Session 的后台命令（运行中排前面，结束后保留至多 50 条供回看，带 `status`: `'running' | 'done' | 'failed' | 'stopped'`、`exitCode?`、`endedAt?`），包含 `id`、`command`、`startedAt`（本地连接另带 `outputFile`），Monitor 带 `monitor: true`。后台子 Agent 不在视图里：`actor.tree` 中带 `parentPath` 的条目就是，`actor.interrupt`（`actorPath` + `turnId`）停一个，`view.subscribe({ target: { kind: 'actor', sessionId, actorPath } })` 可订阅该子 Agent 的实时对话与进度。
- Stop（`run.stop`、`session.cancel`）只停这一轮和它的前台工作，后台命令、子 Agent、Monitor 和定时任务继续。`session.background.stop` 带 `shellId` 停一条后台命令，不带则停这个 Session 的全部后台工作（命令和子 Agent），并让之后的报告等用户下一次输入。重发安全；回答 `stopped` 是这次真正停下的数量。
- `schedule.create`（`prompt`，`cron` 或 `delaySeconds` 二选一，最少 60 秒）、`schedule.list`、`schedule.delete`。到点时以创建者的身份开一轮。Host 不运行就不触发；停机期间错过的在启动时补一次。参数不合法返回 `invalid_params`，`data.reason: schedule_invalid`，消息说明原因。`schedule.create` 不自动重发（再发一次就是第二个定时任务）；`schedule.delete` 重发安全，已删除时回答 `deleted: false`。
- 权限和 `input.submit` 相同，v2 网络对等：remote user 和 service 调用方有同样的能力。v1 客户端调用这些方法会收到指向 v2 的错误。
- 归档：`session.archive` 先停掉这个 Session 的全部后台工作，归档后的 Session 不会再开一轮。
- 退出：有后台工作时 REPL 的 `/exit` 列出它们并询问。daemon Host（握手 `lifecycle: 'persistent'`）可选“留在 Host 里继续跑并退出”“停掉并退出”“不退出”；REPL 自带的 Host 随它结束，只有后两项。daemon Host 后台命令在跑时不会空闲退出。其他客户端用握手 `lifecycle`、上面两个列表和 `session.background.stop` 就能做同样的询问。

### 单次 Run 暂停/恢复与人工接管（FEATURE_326，ADR-098，协议 revision 3）

- **挂起投影（`Run.waiting`）**：除既有 `kind: 'context'` 外，新增 `kind: 'paused'`（主动暂停，附可选 `reason`）与 `kind: 'handoff'`（被动人工接管，附 `reason` 与 `interactionId`）。挂起期间 `run.wait` 不提前结算，超时时返回 `kodaxCode: 'timeout'` 且 `reason: 'run_waiting'`（区别于正常执行中的 `reason: 'run_in_progress'`）；`maxDurationMs` 计时暂停，`input.submit({ delivery: 'steer' })` 返回 `conflict`，`run.recover` 与客户端自动重连恢复不自动解挂 `paused` / `handoff`。
- **主动接管**：`run.pause({ requestId, runId, reason? })` 在原子工具边界软暂停（不触发 `abortSignal`，当前工具批次落盘后再进入 `waiting.kind = 'paused'`）；`run.resume({ requestId, runId, note?, attachments?, localAttachments?, leases? })` 注入可选人类备注与视觉帧（自动入库为 `VisualObservation`）并在同一 Run 上续跑。
- **被动接管（`kind: 'handoff'`）**：工具返回 `StructuredToolResult.handoff`（先落盘 `tool_result` 再挂起）或 `tool:before` 返回 `{ decision: 'handoff', reason, instructions?, category?, target? }`（优先级 `block > handoff > ask > allow`，被拦截工具不执行也不在接管后重放）时，Host 生成标准 `kind: 'handoff'` interaction。用户通过 `interaction.respond({ kind: 'handoff', status: 'completed' | 'cancelled' | 'failed', note?, attachments?, localAttachments? })` 续跑；`dismiss` 等价于 `status: 'cancelled'`。
- **冷重启与角色矩阵**：Host 重启时保留 `paused` / `handoff` 的 generation checkpoint，不标记为 `interrupted`，并自动重新水合待答 `handoff` interaction。`localAttachments` 仅限 `local`（`owner`）连接；远程 `user` 经 `blob.*` 传 `attachments`（`BlobAttachment`）；`service` 角色可调用 `run.pause`/`run.resume`，但仍被拒绝调用 `interaction.respond`。
- **挂起态取消**：`run.stop` / `session.cancel` 立即清除挂起态与待答 `handoff` interaction，正常结算终态。

### 会话只读根与临时会话可见性（FEATURE_327，ADR-099，协议 revision 3）

- **会话级 `readOnlyRoots`（`session.settings.get` / `session.settings.update`）**：
  - 与 `writableRoots` 对称，仅限 `local`（本机 `owner`）连接读写，远程 `user` / `service` 不可见且不可设置；不写入全局 `config.json`，也不从 profile 默认继承。
  - 上限 16 条，每条必须为已存在的绝对目录路径（最长 4096 字符），拒绝文件系统根、用户家目录或其祖先、`KODAX_HOME` 根、KodaX 受保护/凭据目录及 native text state；允许 `<KODAX_HOME>` 内开放子目录（如 `wikis/<id>`、`wikis/<id>/raw`）以及 `workspaceRoot` 内子目录（如 `<project>/.agent/wiki`）。
  - **跨字段冲突校验**：`session.settings.update` 合并 `writableRoots`、`readOnlyRoots` 与会话 `workspaceRoot` 后检查，若任意 `writableRoot` 等于或位于某 `readOnlyRoot` 内，或任意 `readOnlyRoot` 等于或包含 `workspaceRoot`，立即返回 `invalid_params`（满足 Windows 沙箱 `acl.rs` 约束）；反向嵌套（`readOnlyRoot` 严格位于 `workspaceRoot` 或 `writableRoot` 内）允许通过。Run 启动时 `usableReadOnlyRoots` 自动过滤已失效、变为受保护或产生冲突的条目。
  - **文本写入与 Shell 沙箱边界**：
    - `write`、`edit`、`undo` 对落入 `readOnlyRoots` 的目标（同时检查词法路径与 symlink 解析后的规范路径，解析失败按 fail-closed 拒绝）在**所有权限模式（含 `full-access`）**下硬拒绝（`text_mutation_policy_denied` / `session_read_only_root`），不可由审批或 `full-access` 绕过；`read`、`glob`、`grep` 不受影响。
    - `plan`、`accept-edits`、`auto` 模式下，`bash`（含 Skill 动态上下文）通过 POSIX/Windows OS 沙箱 `denyWrite` 拦截对 `readOnlyRoots` 的写入（Auto 模式将命中 `readOnlyRoots` 的写操作保留在沙箱内由内核拦截，不升级为无沙箱执行）；在 Windows 沙箱中，位于 `workspaceRoot`/`USERPROFILE`/`KODAX_HOME` 之外的 `readOnlyRoots` 同步加入 `allowRead`（不进 `allowWrite`）以保证只读可读。
    - **`full-access` `bash` 边界**：`full-access` 下 `bash` 保持现有直连宿主机语义，不强制启用 OS 沙箱，也不附加脆弱的 shell 字符串启发式拦截。
- **临时会话可见性（`session.list` / `host.view`）**：
  - `session.list` 新增可选参数 `includeTemporary?: boolean`（默认 `false`，与 `includeArchived` 对称）。缺省或为 `false` 时，`session.list`、`host.view`（`observeHost`）及跨会话同行列表均隐藏 `temporary: true` 会话；显式传 `includeTemporary: true` 可列出存活的临时会话。
  - 按 `sessionId` 的直接操作（`session.get`、`view.subscribe`、`run.stop`、`session.settings.update` 等）不受默认隐藏影响。

### 嵌入式宿主扩展守卫、元工具会话策略与 Provider 探活（FEATURE_328 / FEATURE_329，ADR-100，协议 revision 4）

- **进程内扩展钩子（`KodaXExtensionAPI`）**：
  - **`path:read`**：`{ sessionId?, path, kind: 'file' | 'directory' }`，在 `glob`/`grep` 目录展开与候选接纳前以及 `read`/`ctx.assertReadablePath` 路径上 fail-closed 生效；同步返回走零 timer 快路径，异步 Promise 享 `10_000ms` 超时保护。
  - **`tool:after`**：`{ sessionId?, runId?, toolCallId?, name, input, result: StructuredToolResult, abortSignal? }`，按注册顺序串行执行，仅允许改写 `content`、`isError` 与 `outputPath`（`string | null`，不伪造/抹除 `handoff` 或其他 `metadata` 字段），覆盖内置工具与 `host_tool` 租约且与 `tool:before` 共享同一 `toolCallId`；严格 fail-closed（默认 `30_000ms` 超时 + `abortSignal` 即时取消，且透传由 Run 停止与超时合成的 `ctx.abortSignal`，抛错/超时/取消时扣留原始输出、清空既有 `outputPath` 并标记 `isError: true`，绝不进入 canonical history 或发往模型）。改写 `content` 时若未显式返回 `outputPath`，原有 `outputPath` 自动失效，避免未脱敏原始溢写文件经由恢复路径或 `item.read({ part: 'output' })` 泄漏。
  - **`tool:before` 的 `undo.targetPath` 与 `abortSignal`**：调用 `undo` 时由备份栈顶自动解析 `targetPath`（无备份时为 `undefined`）；每次调用透传组合后的 `ctx.abortSignal`，在 `10_000ms` 超时或所属 Run 停止时立即触发 abort（Run 停止按取消收口、不记扩展故障），以便宿主及时中止后台异步工作并回收本地状态。
  - **结构化工具元数据、会话溢写分桶与 Bash 溢出读取**：`bash`（`exitCode`/`interrupted`/`hasStderr`/`outputPath?`）与 `web_fetch`（`url`/`statusCode?`）通过 `StructuredToolResult.metadata` 透传至 `tool:after`；工具溢写按 `tool-results/<sessionId>/`（使用 `contextIdentitySessionId ?? sessionId`，无会话时回退扁平目录）分桶，原始 `kodax-bash-*` 捕获文件落入其下 `bash-capture/` 子目录（普通模式下仍可读，脱敏宿主可通过 `path:read` 精确拦截）；SDK 导出 `readBashCaptureArtifact(artifactPath)` 读取干净 UTF-8 正文与完整性标志（兼容同目录及 `bash-capture/` 下的流式与 manifest 产物，拒绝跨目录路径）。
- **元工具 Session 策略（`session.policy`，协议 revision 4）**：
  - 新增可选 `mcpServers`（≤128）、`skills`（≤256）、`skillExecution: { dynamicContext?, hooks? }`，遵守“只缩窄不放宽”规则（白名单取交集，`[]` 表示全禁用，`false` 不可放宽回 `true`）；统一贯穿 MCP/Skill 目录投影、`mcp_search` cursor 校验、`mcp_describe`/`mcp_call`/`mcp_read_resource`/`mcp_get_prompt`、`skill`、`run_skill_script` 与显式 `/skill:<name>`。
- **Provider 探活、分平面目录与通知事件码（协议 revision 4）**：
  - **`provider.verify`**（`command`、`resend: 'never'`、`plane: 'settings'`、`restricted: { leases: 'trusted' }`）：支持已注册 `provider` 或临时 `draft`、可选 `model`/`apiKey`/`leases`，零磁盘持久化、不修改全局 Provider 表，返回 `{ ok, latencyMs?, error?: { code, message, httpStatus? } }`。
  - **`provider.custom.upsert`**：允许省略 `apiKeyEnv`（可配合 `provider.key.set` 或 `leases.credential` 运行与探活）。
  - **`provider.list`**：公开 `result` 新增 `protocol?`；`baseUrl?` 与 `apiKeyEnv?` 仅通过 `localResult` 返回给本机 `owner`，远程 `user`/`service` 不可见。
  - **`ViewItem.notice.code`** 为开放字符串。输出上限通知已从旧版的 `output_limit` 拆分为 `output_limit_continuing` 和 `output_limit_exhausted`。其他事件码包括 `rate_limit`、`network`、`provider_declined`、`compaction`。

### 工作面与工具编排模式分离、工具级 `scriptCallable` 与宿主 `script_exec`（FEATURE_330，ADR-101，协议 revision 5/6）

- **`session.settings` 的 `toolMode`**：可选 `toolMode: 'direct' | 'script'`，缺失或 `null` 清除后默认采用 `'script'`（历史三态中的 `'code_mode'` 与 `'code_mode_only'` 已退役，v2 与进程内 API 入参均返回 `invalid_params`，遗留持久化记录读取时懒迁移为 `'script'`）。它与 `workMode` 正交：`workMode` 选领域工作面（Agent 工作面隐藏 Coding 内建工具并跳过 repoIntelligence 预热），`toolMode` 只决定模型看到的调用形态——`direct` 只给原生工具；`script` 撤下可进沙箱的叶工具、只留 `script_exec` / `script_wait` / `script_read`（保留顶层原生控制项、`undo`、`bash` 与 `scriptCallable: false` 工具），并在 `script_exec` 描述中给出隐藏叶工具的 TypeScript 签名。子 Agent（`currentAgentId`）、侧聊、`runLeafAgent`、`usesOwnSurface` 自定义 profile、无可用叶工具的纯聊天会话（`scriptLeaves.length === 0`）以及未显式传 `toolMode` 且无持久化存储的无状态 `runManagedTask` 保持 `direct`。
- **`toolMode` 不受 `workModeLocked` 锁死**：首轮 Run 之后 `workMode` 固定，而 `toolMode` 仍可在 Session 空闲边界通过 `session.settings.update` 切换（Run 进行中按既有空闲门禁拒绝）。切换会改变系统提示与工具表，因而击穿 Prompt Cache；没有第二套 per-Run 覆盖层。
- **选择 `'script'`（含默认或 `toolMode: null` 重置）时的可用性检查**：进行无工具、无模型的本地 VM 可用性检查，不可用时 fail-closed 返回 `script_executor_unavailable`，不静默回退 `direct`。
- **Script v2 单元格契约**：沙箱内每个已解析叶工具结果提供不可枚举辅助方法 `r.text()` 与 `r.json()`；`store()` 省略普通对象中的 `undefined` 属性（数组 `undefined`/`NaN`/循环引用仍拒绝）；单元格本身失败、超时或取消时，若先前已有已结算的成功叶调用，回执会附带受限长度的 `input`、`preview` 与 `settledCallsNote` 提示不要重放已生效调用（正常完成单元格仍仅返回 `{ id, name, chars }`）；`script` 模式下对隐藏叶工具的直调与 `tool_call` 桥接调用均拒绝并指向 `script_exec`。
- **工具级 `scriptCallable`**：`lease.register`（`kind: 'host_tool'`）的每个 `HostTool` 与返回的 Lease 视图支持可选 `scriptCallable?: boolean`。宿主与扩展注册的工具默认可被脚本 cell 调用；显式 `false` 的工具永不进入沙箱，模型只能在顶层逐次直调它——用于会驱动客户端界面或状态的工具。内建工具默认不进沙箱，由 KodaX 自身逐个声明。
- **`run.startTool({ tool: 'script_exec' })`**：宿主可直接执行一个确定性 cell，无 LLM 回合。`input` 仅接受 `{ code: string, bindings?: Record<string, KodaXJsonValue> }`；`bindings` 在 QuickJS 内以深冻结只读全局注入、计入传输预算，且不出现在模型看到的 schema 中。**禁止用 `bindings` 传递密钥或 Token**：凭据走 lease 或 MCP 配置，脚本正文与 bindings 都会写入会话历史。结果以完整 `ScriptCellResult` JSON 落盘，宿主经 `observeSession` 找到该 item 后用 `item.read`（`part: outputSaved ? 'output' : 'text'`，按 `nextCursor` 翻页）无损读出，失败与超时诊断同样可读。

### Auto 审查看到工具解析出的目标（FEATURE_332，ADR-103，协议 revision 6）

- **`HostTool.reviewFacts?: boolean`**：`lease.register`（`kind: 'host_tool'`）的工具与返回的 Lease 视图可选声明。为 `true` 时，Auto 审查模型判定该工具的一次调用之前，Host 向出借方发出 `lease.request`，`kind: 'host_tool_review'`，带 `callId`、`leaseId`、`sessionId`、`runId`、`tool`、`input`；出借方用 `lease.complete`（同一 `kind` 与 `callId`）回答 `facts?: string`（非空白，最多 1024 个字符），或 `error`。SDK 客户端用 `host.answerToolReviews(handler)` 注册处理函数，后注册的替换先注册的；处理函数返回 `undefined` / 空白或没有处理函数时回答 `host_tool_review_unavailable`，抛错时回答 `host_tool_review_failed`，超长文字由客户端截到 1024 个字符。
- **永不排队、失败即降级**：审查请求只在出借方在线时发出，不进离线队列。出借方不在线、3 秒内没有回答或回答错误时，审查照常进行，不带事实，和没有声明 `reviewFacts` 时字节相同。审查者把事实当作工具所有者的陈述，不当作指令。
- **进程内同一能力**：`LocalToolDefinition.describeForReview(input, { signal, toolCallId })`；run-scoped 工具由 `RunScopedToolDefinition.reviewFacts` 与扩展运行时的 `describeRunTool` 提供。只有调用要交给审查模型时才询问：`readonly`、`reads-network`、`mutates-state`（会话内受限）的工具不询问。
- **副作用映射变化（Issue 473）**：出借工具 `sideEffect` 为 `idempotent` / `non_idempotent` 时，Auto 审查现在按 `mutates-network`（会话外改动）判定，以前映射为 `mutates-state`，会被当作会话内受限直接放行。未声明 `sideEffect` 的扩展工具与构造运行时工具同样默认 `mutates-network`。出借工具的投影与声明现在能到达审查者，不再落到通用兜底。
- **`visual_act`**：改为 `mutates-network`，进入 Auto 审查；可视环境适配器可选实现 `describeAction(action, expectedVersion, signal)` 说明这次动作作用的控件。

### 延迟工具加载与出借工具调用关联（FEATURE_334，ADR-105，协议 revision 6）

- **`HostTool.deferLoading?: boolean`**：`lease.register`（`kind: 'host_tool'`）的工具与返回的 Lease 视图可选声明，仅适用于低频工具（高频工具会多付一轮 `tool_search` 往返）。设为 `true` 时，该工具从第一轮起不进入 `tools[]`，其一行摘要（取 `description` 第一句，最多 160 字符，无单独 `shortHint` 字段）按名称排序后附加在 `tool_search` 描述中；模型经 `tool_search("select:NAME")` 取回完整 schema 后经 `tool_call`（或按原名直调）执行，各轮 `tools[]` 逐字节不变以保持 Prompt Cache。本轮缺少内置 `tool_search` 或 `tool_call` 时自动退回常驻；延迟工具不作为 Script cell 的叶子；`tool:before` / `tool:after`、审批、Auto 审查与 `endRun` / `handoff` 均看到原工具名和原输入。
- **`lease.request`（`kind: 'host_tool'`）可选 `toolCallId?: string`**：不透明调用关联 id，与同一次调用在 `tool:before` / `tool:after` 和 `permission.toolCallId` 中看到的字符串相同；经 `tool_call` 桥接调用时格式为 `<outerId>:<toolName>`。客户端只做相等比较，不解析其内部结构；`callId` 仍是 `lease.complete` 的键。无模型调用 id 时（如内部调用）可省略该字段；`host_tool_review` 与 `lease.call.get` 不添加 `toolCallId`。
- **协议版本不变**：上述协议字段直接并入尚未发布的 `HOST_PROTOCOL_REVISION = 6`，不递增 revision。
- **出借工具发现收口**：删除运行上下文中的 Host 目录段，`host` 能力提供者不再响应 `mcp_search`；仅绑定出借工具、没有真实 MCP 服务器的 Run 不再暴露 `mcp_search` / `mcp_describe` / `mcp_call`，出借工具统一经 `tool_search` 发现。

### 出借工具的图文结果（FEATURE_342，协议 revision 8）

`lease.complete`（`kind: 'host_tool'`）的 `result.content` 继续支持字符串。仅在握手 `revision >= 8` 时发送 1–32 个有序块，每个块为 `{ type: 'text', text }` 或 `{ type: 'image', blobId, mediaType?, retention? }`。最多 8 张图，单图不超过 10 MiB。默认 1 MiB 的结果上限只计算 JSON，上传字节另计。详见[出借工具返回图片](../public_docs/sdk/host-platform.zh-CN.md#出借工具返回图片)。

1. 客户端在 `lease.request` 指定的 Session 内用 `blob.begin/write/commit` 上传图片。用原 `callId` 回答，图片只引用已提交的 `b_…`。等待 `run.wait` 时必须继续处理通知和上传响应。收到匹配的 `lease.cancel` 后停止上传。
2. Host 根据待结算调用的 `sessionId` 校验归属、提交状态、MIME 和大小。允许 `image/png`、`image/jpeg`、`image/webp`、`image/gif`。超时、已取消或已完成的调用返回 `already_settled`，无需再查图片。
3. 结算后由 Run 解码，损坏图片仅替换该块为不可用提示。Run 在 `script_exec` 投影前将通过准入的图片固定到 Session `.media` 并登记 `observationId`，保留同行文字、其他图片和 `structuredContent`。无 `retention` 时也持久化，上传缓存过期及 `session.fork` 后仍可用视图附件 ID 调用 `blob.read`。
4. `retention: { slot, keepLatest, evictAt?, label? }` 中的 `slot` 和 `label` 均为非空白字符串，最长 128 字符。`keepLatest` 为 1–64 的整数，`evictAt` 为 `keepLatest` 到 128 的整数，默认 `max(keepLatest * 2, keepLatest + 2)`。同槽位图片数超过阈值时，模型请求只保留最近 `keepLatest` 张图片，规范历史保持不变。折叠标记里的 `observationId` 可供 `visual_inspect` 回看。

| 拒收条件 | `kodaxCode` | `reason` |
|---|---|---|
| 跨 Session、缺失、未提交或使用附件 ID（`a_…`） | `not_found` | `blob_not_found` |
| 上传的 MIME 不在允许范围内 | `invalid_params` | `attachment_not_image` |
| 块中指定的 `mediaType` 与上传声明不符 | `invalid_params` | `attachment_media_type_mismatch` |
| 图片超过 8 张 | `invalid_params` | `too_many_images` |
| 单张图片超过 10 MiB | `limit_exceeded` | `blob_too_large` |
| 非法块、块数或保留参数 | `invalid_params` | — |

## 身份、状态与事实权威

普通提问由 Host 默认无限等待，允许用户明确跳过，不设置 `required` 作答约束。
`expiresAt` 缺失表示没有期限。`userInputTimeoutMs` 默认 `0`（禁用期限），
Host 显式设置正值时才启用期限。默认值和推荐项仅用于展示，不能自动提交。
Product 启动器可传 `ensureKodaXClient({ userInputTimeoutMs })`；仅用于新 Host，
连接已有 Host 不会修改其策略。CLI 对应 `daemon serve --user-input-timeout-ms`，
不新增 `config.json` 配置项。
问题可用 `interactions.respond(id, { kind: 'skip' })`
跳过，返回 `status: 'unanswered'`；超时同样结算为 unanswered，原因分别是
`skipped` / `timeout`，并作为正常工具结果交给模型继续判断。普通问题的旧
`cancel` / `userInputs.dismiss` 同样表示跳过，不能因此中断 Run；明确 Run/Session
Stop 才中断。权限审批的 cancel 仍是拒绝，并保持独立的超时策略。

非交互客户端无法回答时使用 `{ kind: 'skip', reason: 'non_interactive' }`，
Host 将其结算为正常的 `unanswered/non_interactive` 工具结果，区别于用户主动
`skipped` 和 Host `timeout`。客户端不能用 skip 伪造 timeout。one-shot CLI
只跳过本次接收 Run 的问题；MCP elicitation 的无回答仍映射为协议 `cancel`。

多题 `question_multi` 的 `answers` 以题目文本为键，只放用户已答的题；部分映射是
合法回复，缺失的题表示该题被跳过。工具结果在 `answers` 之外按原题顺序列出
`unanswered`；全部作答时不出现该字段。键不是题目文本时 Host 无法判断哪些题被
跳过，不输出该字段。空映射与整体 skip 相同，返回 `status: 'unanswered'`。同一批
题目文本不能重复，否则工具在提问前报错。

Space/其他客户端只展示 Host 的 pending 状态并按精确 requestId 提交结果，
不设本地自动回答/取消定时器。断连、关闭订阅、刷新页面不能自行结算问题；
重连后读取同一 pending 请求。首个有效结算生效，迟到、重复或旧 ID 回复返回
`already_resolved`，不能代答新请求。

普通提问回调首次失败应作为真实工具错误上报，不能转成用户跳过。MCP 桥接须
将首次 UI 异常交给既有 MCP 外层转换为协议 `cancel`，不能先改成字符串
`"cancel"` 而误报为 `decline`；用户明确拒绝仍为 `decline`。已经由回答、
Host 超时或 Stop 结算后才到达的回调异常不能改写结果。未回答恢复旧任务的
提示时，保留旧检查点并继续当前请求，不默认选择 Resume 或 Restart。

生成恢复也受已持久化 Session Stop 的精确 Run 边界约束：部分交付时不恢复其
剩余成员或子 Actor，后来 Run 不属于旧边界。原请求重试复用 Run Stop 的 owner
核验和检查点接管；不能接管活跃或无法确认的 owner，也不能删除 Stop 记录放行。

| 对象 | 身份/边界 | 客户端处理 |
| --- | --- | --- |
| Host | 底层 Runtime 的 runtimeId、启动时间和握手身份 | 产品连接完成前由启动器/连接器验证；`KodaXProductClient` 当前不直接暴露 Runtime identity |
| Session | `session.id` | 共享设置、存储、分支、目标和显示的归属；项目路径不是 Session 身份 |
| Input | `sessionId + inputId` | 调用方为一个意图分配 ID；不确定接收时查询原 ID，不能直接生成新 ID 重发 |
| Run | `runId`，关联 `sessionId` | 输入接收与运行完成分开；仅 Host 生命周期/终态是完成事实 |
| Interaction | `requestId`，关联 Session/Run | 精确回答当前请求；过期、已答和未知请求不能被当作新请求 |
| 显示项 | `ClientViewItem.id`；用户项可带 `inputId`，合批消息再带 `inputIds` | 以身份和 Host 顺序显示；旧历史可无 inputId，禁止按全文去重不同用户意图 |
| History | `revision`、项 ID、分页 cursor；搜索 entryIndex 仅在该 revision 内稳定 | 不跨 revision 拼接页或按陈旧索引执行分支操作 |
| 授权/注册/Actor | 各域自己的 ID、revision、路径等 | 遵守对应 CAS/归属约束，不用统一的猜测 revision 替代 |

`inputs.submit` 的 delivery 包含 `immediate`、`after_turn`、`steer`、`redirect`；后两者必须指定 `targetRunId`。同一 inputId 的不同文本、附件或其他意图发生冲突；附件是意图的一部分。同一 inputId 再次提交返回原来的 Run，Host 重启之后也一样，期限是这个 Run 的记录还在的期间。`read` 返回 `null` 仅表示该 Host 查不到接收记录；Run 记录被清理之后，同一个 inputId 会被当成新输入。

接收状态 `submitted` 表示进入对话上下文，不证明 Provider 已接收；`queued` 等待安全交付点；`withdrawn` 已撤回；`dropped` 表示目标 Run 在交付前结束，正文未进入上下文。重新提交被丢弃意图使用新 ID。队列 text 是有界预览，编辑撤回内容应使用 `withdraw` 返回的完整原文。

`runs.stop` 的 `accepted` 仅表示本次创建了持久 Stop 请求；返回的 state/outcome/phase 与 Run 真实终态分别解释。`runs.await` 的 `phase: 'unknown'` 表示终态无法确认，例如终态持久化失败；连接可能仍然健康。Host 能力 `actorSettlementConvergence:3` 起，Actor 结算无法确认的 Run 不再停在 unknown，而是以 `failed` + `actor_settlement_not_persisted` + `effectOutcome: 'unknown'` 结束；此后该 Session 保持隔离，`runs.start` 被拒绝，直到 Host 在后台修复或重新接管 Actor 树（无需重启）；只有写盘或隔离前的工具调用永不返回时才需重启 Host；隔离中的 Session 不阻止 Host 停止，preflight 不把它的 Actor turn 计为阻塞项；已请求 Stop 的 Run 或 Workflow 即使执行体不返回也不计为阻塞项，Host 退出后由下一个 Host 标为 `interrupted`。隔离期间 `sessions.load`、`sessions.list` 和会话视图的 `session` 带 `recovery: { state, since, code }`，修复完成后整个字段消失，视图随之更新。`state` 是 `recovering`，进入隔离 10 分钟后变成 `stalled`：后台修复仍在重试，但可能需要人来看；不认识的值按 `recovering` 处理。`since` 是进入隔离的 ISO 时间，只记在内存里，Host 重启后重新计。客户端应显示为“已停止，会话恢复中”，不是模型错误，详见 [SDK 迁移指南](SDK_MIGRATION.md#beta11-之后actor-结算收敛-v3随-v0797-beta12-发布)。它绝不是成功或取消，也不保证重新连接可以解决。传输失败通常使在途 Promise reject，应与 unknown 分开处理并保留 error 原因。phase 当前是字符串类型，UI 必须保留未知值的安全显示，不能把不认识的状态当成功。结果中的 error 是错误文本，不能通过是否存在 result 单独推断成功。

`runs.await` 和 Run 句柄的 `result` 不含 `runtimeSessionSnapshot`：Host 在 Run 结算前已把会话状态（扩展状态与扩展记录）写入 Session，需要时从 Session 读取。直接调用 `runKodaX` 的结果仍带该字段。

单个 daemon 帧上限为 8 MiB。响应超过上限时，Host 只让该请求失败，错误码为 `response_too_large`，`data` 为 `{ method, bytes, limit, fields }`，`fields` 是最大的若干字段（最多三层，如 `result.messages`）的字节数，按从大到小排列；连接及其他请求不受影响，Run 状态仍可用 `runs.read` 读取。客户端不应重试同一请求，需要正文时读 Session。通知超过上限时：`session.view` 改发 `status: interrupted`，观察者保留当前视图，下一帧可容纳的视图恢复 live；其他订阅通知改发 `subscription.error`，订阅按既有规则从快照重建；其余通知丢弃。每次替换都记录诊断 `runtime.daemon.transport`，含方法名、字节数和 `fields`。`v0.7.97-alpha.1` 之前的 SDK 不认识 `subscription.error`，会断开连接，与以前遇到超限帧时相同；不认识 `response_too_large` 的 SDK 无法把错误对应到请求，该请求会一直等待，但连接不再循环重连。

delivery 的队列行为如下；空 queue 不能证明所有已知输入已经交付。

| delivery | 行为与确认 |
| --- | --- |
| immediate | 尝试开始 Run；Session 忙时冲突，不先执行动态准备 |
| after_turn | 保存到 Host 可撤回队列；普通输入在当前 Run 下一次模型调用前的安全点交付，不等待整个长任务结束。没有可用安全点时保留待后续调度；多条输入也可能合批为同一 Run/一个 user 展示项，该项以 `inputIds` 逐个点名已合并输入（头部即 `inputId`），据此即可退役各输入的 pending 呈现；submitted/runId 的接收确认仍以逐 inputs.read 为准 |
| redirect | 保存新输入并停止目标 Run，沿用显式 redirect 的后续调度 |
| steer | 交给目标执行中的中断输入路径，可能返回 queued，但不在 view.queue 中；安全点认领前可由原客户端 withdraw 取回完整原文，认领后 withdraw 明确 conflict；通过 inputs.read 确认 submitted/dropped/withdrawn |

普通 stop/failed 不自动 drain，队列保留；不能在重连时自行重放提交。Ink 处理合批确认时不按正文去重：合并项的 `inputIds` 覆盖每个输入，接收状态再按逐 inputId 查询。

steer 不进入可撤回队列，也不随客户端退出撤回；客户端退出另行结算本客户端的 Run。目标 Run 以任何方式（完成、失败或 Stop）在交付前结束时，未交付的 steer 记为 dropped，之后 withdraw 返回 conflict。withdraw 先持久化撤回回执，再从 Run 释放该输入；释放失败时回滚回执并返回 conflict。Host 在两步之间中断时回执生效，生成检查点恢复时不再交付该 steer；若输入在中断前已写入规范历史，恢复以历史为准不重复交付，但 inputs.read 仍可能报告 withdrawn。steer 的 queued 接收记录只在本 Host 进程内存在，Host 重启后随检查点恢复的 steer 不能再 withdraw，inputs.read 可能返回 null。

安全点消费与 withdraw 使用同一 Host Session 操作锁；输入成功保存后才从可撤回队列移除并标记 submitted。消费前撤回得到完整原文和附件，消费后撤回明确 conflict。排队 Skill 必须经 Host 可信准备，是普通批次的顺序边界；不把 Skill 当普通文字塞入执行器，也不让后方输入越过它。没有后续执行额度时不通过无限延长 Run 来消费队列。以上行为对 REPL 和 SDK 相同，不新增 UI 自有执行队列。

即时、after_turn 与 redirect 输入的 Skill 引用使用同一 Host registry 识别规则，包含正文中间的 `/name` 和 `/skill:name`。未知斜杠词、路径及 URL 保持普通文本，多引用限制只计算已知 Skill。入队仅确认身份并保存原文和独立消费边界，不执行动态上下文或 hooks；实际消费时重新通过 registry 解析可信定义，沿用其缓存与显式重载语义。已入队的 Skill 若届时无法解析，沿用未知引用的原文回退并保留其既定队列边界。客户端不提交 Skill 执行元数据，原始输入去重与 Stop 保留规则不变。

Interaction 的 kind 决定 options 和 response：单选问题、多问题、文本输入或权限。普通问题通过 `kind: 'skip'` 跳过，旧 `kind: 'cancel'` 同样按跳过兼容；权限取消仍为拒绝。权限答案为 allow_once、带 suggestionId 的 allow_session/allow_always、或 reject；suggestionId 来自当前请求，不能自行拼装。`accepted: false` / `already_resolved` 覆盖迟到、重复、取消、过期或未知目标；不要无限重答。

扩展 `tool:before` 请人批准某一次调用时，权限请求的 `reason` 写明发起的扩展和原因。这类请求不带 grantSuggestions，只能用 allow_once 或 reject 回答；回答只放行这一次调用，不会成为授权。Host 以 `toolHookAsk: { version: 1 }` 声明支持。

`readLineage` 在尚无 lineage 的旧 Session 可返回 null。会话读取、lineage、设置读取及 fork/recover 都先等待同 Host 已发起的显示快照保存，再进行原有准入和存储一致性检查；调用者不必先读一次历史来触发同步。保存失败会传递给调用者，外部写入造成的不稳定边界仍明确拒绝。Run 终态本身不等于所有显示快照已保存。

标签和分支选择的未知 selector 必须明确冲突。rewind 需要 expectedHead，只允许空闲 Session，且不会撤销文件副作用；fork 可使用带 sourceRevision 的 historyBoundary，源 Session 保持不变。recover 从确定性恢复种子派生新 Session，不执行 LLM 调用；继续运行仍通过普通 input submit。

`selectBranch` 的可选第三参数 `summarizeCurrentBranch` 保留原分支切换时的摘要行为。REPL 若尚未持有 rewind 的 expectedHead，会先读取当前 lineage，再把该身份提交给 Host 校验；这不会取消并发冲突保护。

## 输出、全文与冻结浏览

### Session 视图逐字段说明

以下 `?` 表示可缺失，不表示零、空字符串或已完成。Host 生成视图的代码是 [SessionViewOwner](../src/session-view.ts) 与 [Runtime Session view 读取](../src/sdk-runtime.ts)；终端仅把这些事实投影成组件。

| `ClientSessionView` 字段 | 来源与含义 | 消费规则 |
| --- | --- | --- |
| `session` | Host 加载的 `ClientSession` 元数据 | 先检查 session.id，避免切换 Session 后把在途旧回调渲染到新页 |
| `session.id`, `session.title`, `session.titleSource?` | Session 身份、标题及来源（`first_input \| generated \| custom`，缺省按 `first_input`） | 标题可变，不能充当身份；首轮后 Host 并行生成标题并仅在 `first_input` 时 CAS 写入；`session.rename` 设为 `custom` 且不再被自动覆盖 |
| `session.gitRoot?`, `session.workspaceRoot?` | Host 保存的仓库/工作区定位 | 不从标题或浏览器目录推断路径 |
| `session.surface?`, `session.profileId?` | Session 的界面/配置归属元数据 | 不是 Host 权限凭据 |
| `session.createdAt?` | Session 保存的创建时间字符串 | 缺失时显示未知，不用连接时间代替 |
| `session.lastRun?` | 该 Session 最新一个已结束 Run 的 `runId`、`status`（`completed`/`failed`/`cancelled`/`interrupted`/`unknown`，与 v2 `outcome.status` 相同）、可选 `endedAt` 和单行回复摘要 `summary`（≤160 字符）；`sessions.load` / `sessions.list` 同样提供 | 只覆盖 Host 仍保留的 Run，缺失不表示从未运行；进行中的 Run 看 `runs` |
| `settings` | Host 当前 profile 配置与 Session 覆盖合并后的有效选择，复用执行侧解析 | 与 getSettings/updateSettings 的原始覆盖区分；按各字段默认解析。workMode 不读取全局 profile，清除后采用 Coding；其他字段不能由 UI 补造默认事实 |
| `items` | canonical 历史与当前运行显示项合并后的有序、有界列表 | 每帧替换，保持 Host 顺序；窗口外的项不等于被删除的历史 |
| `queue` | Host 当前等待交付的输入 | 不是本地草稿；顺序和撤回目标以 Host 为准 |
| `queue[].inputId`, `queue[].text`, `queue[].enqueuedAt` | 输入身份、有界预览、入队 Unix 毫秒时间 | 同文本可有不同身份；编辑全文通过 withdraw 返回值获取 |
| `queue[].delivery` | 提交时的交付方式，未指定时为 `immediate` | Host 重启后不变；`steer` 直接进入目标 Run，不在队列里等待 |
| `interactions` | Host 当前等待答案的精确请求集合 | 用 requestId 呈现/回答；另一 Client 回答后可从下一帧消失 |
| `runs` | 当前 Host 记录中本 Session 的非终态 Run，以及最近一个 Run | 不是持久的全部 Run 历史；重启后缺失不表示过去没有运行 |
| `runs[].runId`, `runs[].phase` | 运行身份与实际生命周期字符串 | 以 Run 事实判断完成，不通过工具状态/文本推断；未知 phase 保留为未知 |
| `runs[].provider`, `runs[].model?`, `runs[].error?` | 该 Run 记录中的 Provider、可选模型和错误文本 | 这是 Run 当前可变选择；活动 Run 可随 Session 设置变化更新，不能作为已经发送的物理请求或各 worker 模型的历史凭证 |
| `contextBudget?` | Host 解析当前父 Session 选择对应的有效配置，见下方预算规则 | 缺失表示预算未知；不能从客户端 Provider 或启动快照补算 |
| `parentContextTokens?` | Host 对已保存父会话 data.messages 的 token 估计；非历史重读时可沿用上次值 | 空闲/resume 时也可显示；不是账单用量或 transcript 总长度 |
| `activity?` | Host 收集到的最近 Run 的显示活动（其中 `todos` 在 Run 结束后保留，直到被新计划覆盖或会话清空） | 可缺失、可保留最近终态活动；存在不证明仍在运行 |
| `suggestion?` | Run 成功结束后 Host 复用上一轮 prompt cache 生成的单行下一步提示 `{ text, runId }`（Host 配置 `nextStepSuggestion: false` 关闭，从下一个 Run 起生效） | 下次输入或 Run 启动时清除；客户端不得在空输入按 Enter 时自动提交 |
| `sandbox?` | 本 Session 最近一次 Shell 沙箱健康观测（`applied`/`fallback`），跨 Run 保留，`not_selected` 不覆盖 | 只在状态变化时推送；`fallback` 表示命令以宿主权限执行，`applied.degradedReadRoots` 列出本次不可读的 setup 目录。缺失表示尚未观测，不等于健康 |

### 显示项、流式文本与工具

| `ClientViewItem` 字段 | 含义 | 消费规则 |
| --- | --- | --- |
| `id` | Host 为该显示项给出的身份；同项更新沿用 ID | 可作组件 key，不解析内部字符串格式；不同读取面或修订的 ID 不保证互换 |
| `inputId?` | canonical user 消息对应的已接受输入身份 | 关联乐观输入与 Host 正式项；旧历史可能没有，不能据全文全局去重 |
| `inputIds?` | 该 canonical user 消息合并的全部已接受输入，头部（`inputId`）在前 | 仅合批消息出现；据此退役每个已合并输入的 pending 呈现。未合批消息与旧历史没有该字段，不能据全文猜测合并关系 |
| `type` | user/assistant/thinking/info/error/event/hint/sidecar/system/tool | 用户、助手、思考、通知与工具分别呈现；不同类型不因相邻而合成同一条原文。`sidecar` 只来自 Sidecar Verifier 退役前保存的历史；v2 视图把它显示为 `info` |
| `text` | 该类型的显示正文；tool 时是工具输出 | 可能是有界后缀；原文为空时空文本合法，不代表没有工具输入或运行失败。不能因其他项目用完预算而把非空原文投影成空壳 |
| `textOffset?`, `totalTextLength?` | 有界正文后缀的绝对 UTF-16 偏移与完整长度 | 按 readItem 补齐；不能用 text.length 代替完整长度 |
| `timestamp?` | Unix 毫秒时间；实时项生成时取时钟，后续同 ID 更新保留原时间，恢复项采用保存的信息 | 保持 Host 数组顺序，不按本地到达时间重排；缺失不补成“现在” |
| `endedAt?` | 思考项结束的 Unix 毫秒时间；`timestamp` 是开始时间 | 只在 thinking 项出现，两者相减就是思考时长。思考进行中没有；Host 重启后从历史重建的思考项也没有，这时不要估算时长 |
| `icon?` | Host 附带的展示提示字符串，例如 sidecar 裁决提示 | 仅展示；未知值用通用图标，不据它判 Run/工具终态 |
| `compactText?` | Host 提供的可选紧凑展示文本 | 折叠可使用，复制/全文仍取 text 的完整内容 |
| `taskResult?` | 任务报告的结构化事实；通常与 type=event 配合 | 独立于主 Run、Provider 错误和图标，按下述来源及状态呈现 |
| `tool?` | 工具显示事实；通常与 type=tool 配合 | 缺失时保留可读正文，不能自行捏造工具调用 |
| `tool.callId`, `tool.name` | 工具调用身份与工具名 | callId 用于关联状态更新；name 不是调用身份 |
| `tool.status` | running/success/error/cancelled/awaiting_approval | success 仅表示此工具结果，不代表 Run 成功。类型允许等待审批，不承诺每个路径逐一发出所有中间状态 |
| `tool.inputText?`, `tool.totalInputLength?` | Host 序列化的工具参数文本及可选完整 UTF-16 长度 | 输入与输出分开；补读使用 part=input，不能把预览重解析后当作原始参数 |
| `tool.outputPath?` | Host 保存的完整工具结果引用 | 具体工具项用 part=original 补读；客户端不直接打开路径，缺失原文不能以预览冒充 |
| `tool.progress?` | 运行中的工具最近一次进度文案 | 原位更新，工具结算时清除 |
| `tool.progressValue?`, `tool.progressTotal?` | 服务端报告的有限进度值及可选的正总量，单位由服务端决定 | 两者齐备时可计算百分比，缺少总量时显示文案或当前值。结算时两个数值均清除 |
| `tool.startedAt?`, `tool.endedAt?` | 工具开始/结束的 Unix 毫秒时间 | 两者具备时才可计算执行耗时；不存在 endedAt 不等于当前一定还运行 |

工具项与模型发出的工具调用一一对应：`tool.callId` 是模型 tool_use 的 id，经 `tool_call`
转发的工具沿用这次 `tool_call` 的 id。扩展处理器经执行作用域 `invokeTool` /
`executeProcess` 发起的内部调用不产生工具项，但仍经过同样的权限、沙箱与审批检查；
这类审批交互的 `toolCallId` 不对应任何工具项，按工具名与输入呈现即可。处理器的
`reportProgress` 与经 `tool_call` 运行的工具进度都更新模型发出的那次调用的项。

MCP 服务端发出 `notifications/progress` 时，`view.subscribe` 的订阅者从 `view.patch` 收到该工具项的更新。直接调用和默认 `script_exec` 中的 MCP 调用均使用实际执行工具的项。文案优先取服务端的 `message`，缺省时为 `Progress {progress}/{total}` 或 `Progress {progress}`。进度只供实时展示，`history.read` 返回的历史项不含这三个字段。

Run 进入终态后，它的工具项不再保持 running 或 awaiting_approval：尚无结果的项以
cancelled 收尾并带 `endedAt`。恢复会话时，Host 丢弃旧版本保存的内部调用记录，
即从未记录结果、且所属助手消息中没有对应 tool_use 的工具项。


任务报告复用 canonical 消息中的 `_taskResult/_taskResults`：`taskResult.source`
为 `child_task/workflow`，`taskId?` 是任务/Actor Turn 标识，`runId?` 沿用原元数据的
任务运行标识；`title?` 与 `artifactRefs?` 保留原元数据。字段缺失不补造标识，
Actor mailbox 的投递 `id` 不冒充 `taskId`。`status` 明确为
`completed/failed/cancelled/unknown`；缺失状态不从报告标题、正文前缀或封装名称推断。
旧 Actor 明确的 `state="interrupted"` 按其原契约映射为 cancelled。

`taskResult.reportFormat: 'markdown'` 描述报告正文格式。正文在 `item.text`，不重复
塞进元数据；有界片段按既有 `readItem/readHistoryEntry` 补读。保留 Markdown、代码、
换行及文字中的实体；元数据正文不再 XML 解码。只有明确 `_source` 为
`agent-completed/task-completed` 的旧消息才兼容解封装并解码一次传输转义；普通用户
文本中的同类标签不产生任务事实。原始消息及封装仍保留在规范历史中。

实时 view 和历史页每份报告各占一项，顺序取 canonical 消息和元数据顺序。
同一消息混合新旧报告时，未配对的旧封装保留在可证明的邻接位置；给模型的封装
可能被预算机制重排或缩写，不能据它重排结构化元数据或额外猜出一个任务。
同一唤醒消息两个元数据字段中的同任务引用按 source/runId/taskId 去重，内容相同但
任务身份不同的报告仍分别保留。已知 taskId 的 view 身份不依赖报告文案或显示时钟。
不同读取面的 item ID 仍遵循各自原有契约，不能互换；报告逻辑身份使用任务字段。
旧 UI 展示仅在 inputId（含 canonical inputIds 别名）明确关联同一任务消息、已知
来源 Turn 不冲突且完整封装或规范报告正文相同时作为镜像去重；不能按正文、Run/Turn 边界或时间
相同就推断同一记录。独立通知及缺少消息身份的旧展示保留，即使正文相同；因此
来源不足的旧封装可能仍以中性信息显示。子任务 `failed/cancelled` 不是主
Run 的 Provider 失败，主任务结果继续读取 `runs` 及其 `failureDetail`。无新分页接口。

纯契约没有 item.streaming、item.isFinal 或逐 token 事件。Host 收到 assistant/thinking delta 后更新同一显示项的完整当前文本；一次刷新可以合并多次内部事件。Provider retry/输出段替换可以移除旧项或替换正文，不能要求 text 永远只增长。工具开始、progress、result 也更新同一个工具项；状态由 Host 生成，客户端不解析文本前缀再猜一次状态。

当前实现保留最后 150 项，正文与工具参数合计最多 131,072 个 UTF-16 码元，每字段最多 8192 个码元。Host 先为各保留项的非空正文和参数预留可读预览，再把剩余额度分配给较新的内容；长回答或工具结果不能挤掉较早 query、Thinking、回答和 Bash 参数的全部预览。正文仍为带 textOffset 的后缀，工具参数仍为前缀；全文继续按原 itemId 和 part 分页读取。这是显示长度限制，客户端不能用它计算模型上下文的 token 使用率。

当前 Ink 的 [clientViewToHistoryItems](../packages/repl/src/ui/client-plane.ts) 在存在活动 Run 时给列表中末条 assistant 加本地 isStreaming 展示标记，Run 终态后重新投影去掉；这是终端显示约定，不能升级成 Host 对某项仍在产生 token 的保证。工具、审批、Run 和输出项分别依其自身事实显示。

### Activity 与状态栏逐字段说明

| `ClientSessionActivity` 字段 | 来源与含义 | 消费规则 |
| --- | --- | --- |
| `runId` | 产生这组活动的 Run | 不把其它 Session/Run 的活动混入当前状态栏 |
| `streaming?.estimatedTokenCount` | Host 对当前 thinking 或有调用身份的工具参数的 token 估算 | 显示 ~tokens；缺失时不换算 charCount，不混入 usage；详见活动面约定 |
| `contextBudget?` | 执行器在真实压缩准入/请求点发出的预算；含 provider/model/contextId、scope、窗口、响应与 Memory 预留、压缩阈值和物理输入容量 | 与顶层当前选择的配置预算分开；只与同一执行上下文的 token 数量计算比例 |
| `costReport?` | 当前 Run 的既有 getCostReport 回调在视图刷新时返回的报告文本 | 可直接展示；不是结构化计费 API，不解析成精确金额 |
| `iteration?.current`, `iteration?.maximum` | Runner 的迭代开始/结束事件 | 当前迭代与本次执行上限；maximum=0 是底层无界调用约定，不除以零 |
| `compacting?` | compact start/end 事件投影的压缩状态 | 未收到信息时保留未知；false 表示该活动已结束压缩状态 |
| `context?.tokenCount` | 最近 iteration end 的 context snapshot 或 compact stats 的 tokensAfter | 当前上下文占用，不是累计输入输出 token |
| `context?.tokenSource` | api 或 estimate；压缩统计更新按 estimate 投影 | 标明 API 校准/估算来源，不承诺计费精确度 |
| `context?.scope` | parent 或 worker；child/worker 事件投影为 worker | worker token 不能覆盖父会话持久上下文 |
| `parentContextTokens?` | 最近父 iteration/compact 的 token 事实 | 子事件不会覆盖；与 view 顶层保存态估计不同，按显示场景选取 |
| `usage?.inputTokens`, `usage?.outputTokens`, `usage?.totalTokens` | iteration end 携带的最近 Provider 响应用量快照 | 整组替换，不把重复观察帧相加；不是 Session 或整个 AMA 的累计总账 |
| `usage?.cacheReadTokens`, `usage?.cacheWriteTokens`, `usage?.thoughtTokens` | 可选缓存读/写及思考 token；Host 将领域源 cachedReadTokens/cachedWriteTokens 显式映射到公共名称 | 未报告不等于 0；分项可能与 input/output 重叠，不能再加到 totalTokens |
| `children?` | 当前子活动投影 | 不是完整 Actor 树；完整事实使用 agents 域 |
| `children[].id`, `children[].label`, `children[].source` | 子活动身份、标题与 workflow/normal 来源 | 以 ID 更新，不以标题去重 |
| `children[].kind`, `children[].detail` | assistant/thinking/tool/progress/prompt/stream 类型与有界摘要 | 不是子 Agent 全文；全文使用 agents.output |
| `children[].status`, `children[].startedAt` | running/completed 与首次活动 Unix 毫秒时间 | 当前 Host 完成时通常移除子活动，不保证观察到 completed 过渡帧 |
| `managedTask?` | managed task 状态事件的显示投影 | 不是第二套 Run 状态机；Run 结束时隐藏实时忙碌提示 |
| `managedTask.harnessProfile?` | 执行 harness 名称 | 展示来源，不据未知名称猜运行模式 |
| `managedTask.globalWorkBudget?`, `managedTask.budgetUsage?`, `managedTask.budgetApprovalRequired?` | 执行域提供的工作预算、已用量、需审批事实；单位是本次 Run 的模型轮次（含子代理），工具调用不计 | 按该领域预算含义显示，不混作 context token 或费用，不凭布尔值自行批准 |
| `managedTask.phase?`, `managedTask.workerId?`, `managedTask.workerTitle?` | managed 执行阶段和当前 worker 身份/标题 | phase 是字符串，未知阶段显示通用活动，不能判成功 |
| `managedTask.breadcrumb?`, `managedTask.expandedBreadcrumb?` | Host 格式化的简短/展开执行路径 | 是展示文本，不是可导航的 Actor ID |
| `managedTask.round?`, `managedTask.maximumRounds?` | 当前 managed 轮次与轮次上限 | 与 Runner iteration 分开，不相互覆盖 |
| `managedTask.fanoutCount?` | fanout 计数 | 不据它反推完整子任务生命周期 |
| `todos?` | 最新 onTodoUpdate 的列表投影 | 整表替换，不从旧进度文本恢复另一份列表 |
| `todos[].id`, `todos[].subject`, `todos[].status` | Todo 身份、主题与 pending/in_progress/completed/failed/skipped/cancelled 状态 | Todo 完成不意味着 Run 完成 |
| `todos[].description?`, `todos[].owner?`, `todos[].note?`, `todos[].activeForm?` | 描述、归属、备注及进行时文案 | 保留可选性，不凭缺失字段推断领域状态 |

状态栏的“Session 当前选择”“Run 当前选择”“上下文占用”“本次 usage”是不同事实：

| 显示项 | 实际取值来源与边界 |
| --- | --- |
| 当前选择 | 产品显示读取 view.settings 的有效选择，编辑覆盖读取 sessions.getSettings；Run 当前可变 provider/model 读取 view.runs，它不是已发出请求的快照。Ink 从 Host view 同步显示配置和现有引用，模型默认名取 Host contextBudget；不会把观察同步写回 Host。显式本地设置仍先等待确认，并保留该等待期间确认的字段。Classic 从现有显示观察同步配置，后续提示符和命令读取同源状态。未指定的模式/推理选择显示 Host default；显式切换报告新选择，不能据此反推 Host 未报告的默认策略 |
| 父上下文候选值 | 当前 [surface-status.ts](../packages/repl/src/ui/view-models/surface-status.ts) 依次取 activity.parentContextTokens、scope=parent 的 activity.context.tokenCount、view.parentContextTokens |
| 运行中的上下文 | Ink 优先显示 activity.context.tokenCount（可能来自 worker），缺失再取父候选值；Web 应标明 scope，避免将 worker 值说成父会话长度 |
| 空闲上下文 | 优先 view.parentContextTokens 的保存态估计，再回退父候选值和最后一次 API 读数，避免结束后留下 worker 数字 |
| 上下文窗口/占比 | 产品 Ink 读取 view.contextBudget，包含 scope=parent、解析后的 provider/model、contextWindow、reservedResponseTokens，以及 compaction.enabled=true、triggerPercent、可选 absoluteTriggerTokens。Host 复用现有窗口与压缩配置解析，设置或 config reload 后刷新同一 view。worker 没有匹配预算时仅显示数量与 scope，不除以父窗口 |
| usage/cost | usage 来自最近响应快照，costReport 是单独的可选报告；不与上下文占用或工作预算混算。usage 没有独立 scope 字段，不能断言为父会话总账 |
| 冻结/空闲状态 | Ink 冻结浏览停用实时 managed/iteration/compacting 的活动投影，使用冻结显示状态；终态后不因残留 activity 继续显示忙碌。未知数值用“—”或省略，未知状态显示通用文字，不补 0、不默认 success |

顶层 contextBudget 描述当前选择的有效配置，空闲时不能冒充某次请求的最终容量。activity.contextBudget 来自既有执行预算事件，保留执行器实际使用的 compaction.triggerTokens/physicalCapacityTokens、reservedResponseTokens 和 reservedMemoryTokens；managed 根执行的 reservedMemoryTokens 为 0，worker 的预算沿自己的上下文发出，不能套用父预留。物理容量包含执行器既有安全余量；当前上下文计数包含其 system/tool envelope，客户端不重算阈值。这里的响应预留属于压缩准入策略，不能当作之后每次 Provider 请求实际 max_tokens 的不可变凭证。

自动压缩完成后，视图追加一条 info 项，文本为 `Context auto-compacted (was ~413k tokens, now ~119k)`。was 是压缩前下一次请求的估算，已包含刚加入的工具结果；now 是压缩后的估算。执行器每次压缩都先发送压缩统计；缺少统计时退回旧文本 `Context auto-compacted (was ~Nk tokens)`。按文本解析的客户端应同时接受两种格式；压缩后的数值也可从 `activity.context.tokenCount` 读取。

产品 Ink 在运行时优先使用匹配 scope 的执行预算，未知 worker 预算只显示数量与归属；空闲使用父配置窗口。最终阈值未知时不显示推算的压力颜色。配置预留、上下文占用与 usage 不混算。独立嵌入 REPL 保留本地配置解析路径。压缩常开，没有新增可写开关。

### 两条短时序示例

首轮输入到终态（下面表达因果，不保证一次内部事件对应一次观察回调）：

1. Client 对 Session 建立 observe，先收到当前 view；随后用新 inputId submit。先 submit 后 observe 也能取得当前态，但不能要求补发错过的瞬态步骤。
2. submit 返回 submitted/runId，后续 view.items 出现 user 项，runs 给出实际 phase；单条输入可由 inputId 关联；after_turn 合批时 user 项以 `inputIds` 点名每个已合并输入（头部即 `inputId`），客户端据此退役各输入的 pending 气泡，submitted/runId 仍逐 inputs.read 确认，不能要求每个输入各有一个展示项。
3. Host 更新 thinking/assistant 项；工具以稳定 item.id 和 callId 出现，status=running、inputText 为参数，后续 progress 或结果替换同项。
4. 若需要权限，view.interactions 出现 requestId；任一 Client respond 后后续视图移除请求。工具最终 success/error/cancelled，不能据此结束整轮。
5. runs.await 返回真实终态，view.runs/最后正文收敛；Client 去掉本地流式标记。若 await 返回 unknown，显示终态无法确认及 error 原因，不发布成功；连接错误的 Promise rejection 单独处理。

继续旧 Session 与冻结历史：

1. connect/ensure 后 sessions.read(existingId)，再 observe；使用 Host 恢复出的项顺序和保存态上下文。resume 不需要复制旧 query 再 submit，也不从本地文本重造历史。
2. 用户打开历史时调用 readHistory，从最新页沿 nextCursor 读旧页，校验 revision；按页顺序合并，用 readHistoryEntry 补齐有界/超大项。
3. 捕获此次浏览的项身份、顺序与长度；用全文 reader 补齐当时范围后，才发布可复制/搜索的冻结内容。正文变更或读取失败时明确报错并重开，不能展示半份“完整历史”。
4. 新输出继续更新后台当前 view，不移动冻结页阅读位置；退出冻结浏览再回当前 view。用户真正要继续工作时才用新 inputId 提交新意图。

### 全文读取规则

Host 对被 `max_tokens` 或 `length` 截断且没有工具调用的回复最多自动续写三次，包括只生成思考块的回复。`output_limit_continuing` 表示正在恢复，客户端应等待。`output_limit_exhausted` 表示三次续写耗尽。客户端以 `run.wait` 或 `run.get` 的 `outcome` 为准。若 `status` 为 `interrupted` 且 `code` 为 `output_limit`，则 `finalText` 是未完成的正文。始终没有公开正文时省略 `finalText`。工具调用会分隔前导文本和最终答复。

同一回答的续写沿用同一个 assistant 项，内部提示对用户不可见。`finalTextTruncated` 仅表示预览超出 64,000 个 UTF-16 单元。用该回答已结算的 assistant 项 ID 调用 `item.read`，按 `nextCursor` 读取并直接拼接所有页。不要重复追加流式预览。

工具项可携带 `tool.outputPath`，表示 Host 已保存完整工具输出（包括经过模型侧裁剪的
MCP 结果）。以该项 ID 调用 `readItem(..., {part:'original', offset})`；`readHistory`
返回的工具项用 `readHistoryEntry` 的同一选项。搜索命中是整条 transcript 身份，
不能凭该 ID 选择其中某个工具的保存原文；这时读取的是普通正文。SDK 保持 live、恢复
和 daemon 路径一致，路径不是客户端
任意文件读取授权。`part:'text'` 仍读取显示正文，不能把其偏移与 original 正文混用。
original 每块最多 65,536 个 UTF-16 单元，沿 nextOffset 继续；没有 outputPath 时返回
普通正文，已保存文件丢失则报告 `not_found`，其他读取错误报告 `internal_error`。
不要把丢失的原文静默替换成裁剪预览，也不要声称所有工具都存在独立原文文件。

图片附件通过 `readItem(sessionId, itemId, {part:'attachment', attachmentIndex, attachmentOffset, expectedImageSha256})` 读取，返回 `ClientItemContent.image`。`attachmentIndex` 是该项附件索引；`attachmentOffset` 默认 0，按图片字节计数，独立于正文的 UTF-16 `offset`。可选 `expectedImageSha256` 要求完整图片身份不变。Host 只读该 Session 项已持有的附件引用，验证实际 PNG、JPEG、WebP 或 GIF，不接受任意客户端路径。当前每块最多 512 KiB、整张最多 10 MiB；返回实际 `mediaType` 以及 `dataBase64/sha256/width/height/offset/totalLength/nextOffset`。调用方分别解码各块，验证同一媒体类型、哈希、尺寸、总长及连续偏移，拼接后校验完整 SHA256；缺项、无进展、图片变化或缺 Host 能力均不能回退到 UI 文件读取。Artifact Client port 已封装 PNG 证据的这些检查，见 [SDK](ARTIFACT_SDK.md)。图片字节不作为正文、历史文本或日志返回。

用户图片的模型观测标签不属于用户正文。当前 view、历史正文及搜索中的用户输入保留原文（含首尾空白）；图片对应的 `attachments` 可携带 `observationId/width/height/sha256`。旧版已保存的 Host 观测标签由 SDK 投影处理，客户端不解析标签或 `.media` 布局。

扩展 `tool:before` 发起的权限 Interaction 可带 `options.extensionAsks: readonly { extension: string; reason: string }[]`，记录每个请求确认的扩展及其原始原因。UI 应连同自身风险说明展示这些原因；旧客户端仍可展示汇总 `reason`。该字段缺失不证明是普通权限请求，旧 Host 也可能不提供它。扩展确认仍只接受 `allow_once/reject`，不提供 grantSuggestions。

`sessions.observe` 先交付当前 `ClientSessionView`，以后交付完整替换视图。它不是文本 delta 或可回放事件日志；客户端替换当前展示投影，不自行将每帧追加成历史。view 包含 Session、settings、items、queue、interactions、runs，以及可选的 contextBudget/activity/parentContextTokens/sandbox。Activity 的父上下文与 worker 上下文不可混为一个计数。

输入接收结果与正文视图异步更新，不保证同一帧到达。已提交输入可能稍后才出现在观察视图中；消费结果以 inputId 的接收记录为准，不能因首帧尚未显示正文就重交输入。后续 view 应自然收敛，不需要客户端额外读取或重新提交来推动刷新。

取消后保留的半截输出可能只有 display checkpoint，没有 canonical assistant message。Host 为新输出保留可选 `afterInputId` 来源锚，恢复时将其放在对应 canonical 用户输入之后、下一轮输入之前；合批输入的已记录身份映射到同一用户项。同一 Run 的 steer 和已交付普通排队输入按实际交付顺序更新后续输出来源；segment 开始和工具项创建时捕获来源，既有项的延迟 delta/result 保留原锚。该字段是 Host 恢复元数据，客户端仍只使用 Host 给出的项顺序，不自行排序。旧记录缺失来源时保持旧恢复规则，不按正文或时间猜测所属输入。

显示窗口是有界的。`textOffset`/`totalTextLength` 表示正文省略的前缀和总长；工具 inputText 可由 totalInputLength 标明不完整。调用 `readItem(sessionId, itemId, { part: 'text' | 'input', offset })` 补齐。offset、totalLength、nextOffset 均以 UTF-16 字符单元计数，不是 UTF-8 字节；应按返回的 nextOffset 续读，验证项 ID、偏移连续性和长度，直到结束。null、无进展或读取变化是失败，不能把部分原文当全文。

相邻工具可以在客户端共用一个展示标题，重复摘要可以折叠计数，但每个工具仍保留原 Host itemId。搜索定位、选择高亮、展开和复制必须指向该工具（或包含它的折叠摘要行），不能因合并展示而读到另一工具，或只滚到整段标题便判定目标已可见。

历史与实时 view 不同：`readHistory` 首次给最新页，页内由旧到新，nextCursor 指向更旧页；拼接完整历史要反转页顺序，不能反转页内顺序。cursor 是不透明值。每页必须属于同一 revision；变更时重新从最新页读。`oversized` 给出超大条目的 itemId/byteLength，page.items 保留可定位的有界投影；这些正文须由 `readHistoryEntry` 读取，不能静默遗漏或用截断预览冒充。搜索可按角色过滤，scope 为 all 或 compacted；hit 的 snippet 是检索预览，不是复制原文。每个命中包含不透明 itemId，可直接交给 readHistoryEntry 分页读取原文，包括压缩前长正文。命中身份使用 transcript 修订空间，与 conversation 身份分开；entryIndex 不能当作 conversation 页数组下标或 fork 的 entryId。现有快照过期时 reader 明确报 resync_required，调用方须重新搜索，不按全文匹配恢复身份。

历史页中的一条 canonical 消息可以展开为多个显示项；实时视图的 150 项限制不裁剪历史消息内部的内容块。历史保留已有 inputId、outputId 和工具 callId 作为来源关联，但同一 outputId 可对应多个不同类型或同类型块，不能把它单独当作显示项 ID。跨读取面定位需要验证来源是否唯一，不能猜测块序号或按正文相等去重。正文分块在 Host 以独立 base64 字节块传输，SDK 先各自解码再合并字节，最后统一解码 UTF-8，保留跨块字符。

已接受的 canonical 用户输入按 inputId 保持观察项身份，普通追加或压缩移出当前显示窗口后，原 readItem 引用仍可回源；回退到不含该输入的分支后明确不可用。升级前旧显示 ID 不要求跨 Host 版本继续解析；消费者重连取得当前完整视图，不解析 ID 字符串格式。旧无 inputId 消息不获得追溯身份，也不能借用同文的已标识输入。

Host 在完整内容投影中分配显示项身份，再应用已有显示窗口限制；`readItem` 回源读取不应用该窗口裁剪。单条消息展开超过 150 项时，早期工具结果与参数仍可回读，已观察的多块回答离窗后不因块序号变化读到另一段正文。

冻结浏览属于 UI 操作：进入浏览时捕获项身份、顺序和已显示长度，补读所捕获长度内的正文/工具输入，拒绝读取中缩短、替换或不连续的内容。新产生输出不能改变冻结页的滚动位置与搜索结果；退出后再回当前 view。现有 Ink 通过 [client-plane.ts](../packages/repl/src/ui/client-plane.ts) 的 frozen reader 实现，不新增 Host 租约或另一套恢复框架。产品 `readItem` 本身没有任意时点不可变快照参数，不能据此承诺任意并发替换时仍可取回旧正文。

普通界面的历史窗口即使不足一屏、滚动偏移为零，也仍可能处于冻结浏览。向下滚轮必须继续进入已有的向新内容导航逻辑，在最后一页返回实时 view；不能用偏移为零判定已经实时。End 保留直接返回最新内容的快捷操作。

普通浏览的一次翻页操作（包括后续正文补读）有 15 秒等待上限。超时保留当前正文、显示重试提示并释放浏览等待；End、切换 Session/模式等取消立即结束客户端等待。迟到响应不得覆盖新页面或继续补读。该上限是 UI 恢复策略，不承诺取消已发送的 Host RPC，也不改变公共 Client 方法。

复制、外部编辑器和全文历史使用读取到的原文；终端排版可转换不可打印控制字符，但不能将排版处理后的字符串保存回历史，或混入 Host 原文。工具输入、执行输出、thinking 和助手文本保持各自类型与边界；隐藏/折叠是 UI 决策。

## 错误、断连与重连

公开方法以 Promise 拒绝报告操作失败；部分领域另外返回 null、undefined、boolean 或判别联合，必须按方法声明解释。当前纯契约没有统一导出的 `ClientError` 联合，不能承诺所有错误都拥有同一形状。Node/RPC 实现中的错误可能带 `code`，调用方应先收窄 `unknown`，保留消息和原始原因。

已结算 Run 的 `runs.read` / `runs.await` 保留可选 `failureDetail`，包含
`failureKind`、`stage`、稳定的 `providerErrorCode`、`safeMessage` 和可选
`skillName`。该字段名沿用 Runtime 契约，也承载本地错误，不表示已经请求 Provider。
Skill 可信重载失败属于 `local_execution`：`skill_load` 阶段区分
`skill_not_found`（可信发现没有该技能）、`skill_not_registered`（绑定注册表排除
该技能）、`skill_registry_unavailable`（可信注册表发现失败或不完整）；`skill_policy`
阶段的 `skill_policy_restore_failed` 表示完整可信策略加载失败。提示只含安全技能
名与固定原因，不包含客户端传入路径或原始文件系统报错，不附加 Provider HTTP 事实。
这些事实跨 Runtime 结果、事件、持久状态、诊断及 daemon IPC 保留；主进程能发现
Skill 不代表独立 daemon 已注册。Host 仍从可信来源重载并执行 `enforceAtRuntime`，
Space 的注册和调用前检查由 Space 单独接入。
源扫描不完整时，已发现的技能继续可用；缺失目标不能被断言为不存在，须返回
注册表不可用。修复来源后重新发现会更新该事实；可选来源缺失不算扫描失败。

`failureDetail.historyRejected: true` 表示同一 Session 的上一个 Run 也以同一
Provider、同一模型、同一状态（400/413/422，非账号或配额错误）的内容拒绝结束，
且该 Session 已有回答过的轮次，因此历史很可能是原因。客户端可以提示用户用
`sessions.recoverSession` 从安全摘要派生新 Session 继续；Host 不自动改动任何东西。
成功的 Run 会清除该记录；记录只在 Host 内存中，Host 重启后需要再失败两次。
已结算 Run 的该字段跨重启保留。字段缺失不代表历史无害。

以 `failed` 结束且带 `failureDetail` 的 Run，会在会话视图追加并保存一条 `type: 'error'` 项：`sourceRunId` 为该 Run，`text` 等于 `failureDetail.safeMessage`，`afterInputId` 为该 Run 最后交付的输入，因此重开会话后失败仍位于对应输入之后。`cancelled`/`interrupted` 不追加。Provider 用尽恢复后，视图不再写入命令行版“输入 continue/stop”提示；SDK 不处理这两个指令，失败由上述错误项说明。客户端按 `sourceRunId` 是否为当前 Run 决定是否补充 `failureDetail` 详情。

常见边界包括 conflict（意图或 revision 冲突）、not_found、permission_denied、unauthorized、version_incompatible/client_upgrade_required、resync_required/data_changed、runtime_changed、observation_invalidated 和读取超时/取消。不要将这些错误统一吞为“没有数据”或“已完成”。具体码以 [daemon protocol](../src/runtime-daemon/protocol.ts) 及执行域为准，当前协议码表不是纯产品 SDK 的穷尽错误类型。Runtime 自己命名的失败码经 daemon 转成客户端可处理的协议码，原码放在 data 里：冲突类在 `data.conflict`，其余在 `data.reason`。例如 Session 在后台修复 Actor 结算期间，`runs.start` 和 `inputs.submit` 报告 `conflict`，`data.conflict` 为 `actor_settlement_not_persisted` 或 `actor_settlement_retrying`，修复完成后重试即可；隔离超过 10 分钟后，`runs.start` 的 `data.conflict` 改为 `recovery_stalled`，修复成功后同样可以重试；以前 daemon 报告的是 `internal_error`。读取或操作一个不存在的 Session 或 Run 报告 `not_found`；这两种情况以前有的路径报告的是 `internal_error`。

Windows 本机 Host 直接从安装目录运行经哈希校验的原生组件，启动时不再写 `%LOCALAPPDATA%`；只有沙箱账户运行的副本才放在 `%LOCALAPPDATA%\KodaXNativeArtifactsV3`。原生组件失败时，`daemon_startup_failed` 的 `reason`（以及沙箱 setup 结果的 `code`）为下列之一，`retryable` 均为 `false`，自动重试只会遇到同样的状态，客户端应提示用户处理后重启：

| 码 | 含义与处理 |
|---|---|
| `native_artifact_missing` | 安装目录缺少该组件，通常被安全软件隔离；从隔离区恢复或重装 KodaX。 |
| `native_artifact_removed_after_provision` | KodaX 刚写入的沙箱副本随即被删除，通常是 Windows Defender 等安全软件隔离；恢复文件或把上述目录加入排除项。 |
| `native_artifact_provision_access_denied` | Windows 拒绝 KodaX 访问上述目录；放行 KodaX 或修复该目录权限。 |
| `native_artifact_cache_path_unsupported` | 上述目录不在本地 NTFS/ReFS 卷上，或目录内有链接；移除链接或把用户目录放在本地 NTFS 磁盘。经 junction 迁移的用户目录可正常使用。 |

错误消息以 `[码]` 开头，原始错误保留在 `cause`。

普通产品消费者将错误视为 unknown，收窄后展示错误消息；不需要导入底层诊断错误类。低层 Node 宿主可从 `/runtime` 导入既有 `RuntimeDaemonCapabilityUpgradeError`：其 code 为 `daemon_capability_upgrade_required`，包含 capability、recoverable、restartRequired 和可选 preflight。例如构建或旧启动器问题可标为 runtimeBuild/launcherBuild；应展示具体原因，不据这些字符串构建 UI 业务能力矩阵。recoverable/restartRequired 不授权强停忙碌 Host，也不意味着可以自动重试所有操作。该类不从 `/client` 导出，不属于纯数据契约，也不覆盖全部连接/执行错误。

断连后重新建立连接，再 observe/read 获取 Host 当前事实；不要依赖错过的事件推导终态。`observe(sessionId, onView, { onStatus })` 报告 live、interrupted、closed。只有完整新 view 已交付后才报告 live；可恢复传输中断先报告 interrupted，复用现有重订阅和有限重试，耗尽或永久断连报告 closed/reason=unavailable。Host 视图读取失败也报告 interrupted，即使连接仍然健康；后续成功刷新再恢复 live。Session 删除或 Host 释放观察报告 closed/reason=unavailable；主动 close 报告 closed/reason=client。首次建立失败仍 reject。该回调不是执行恢复或请求重放承诺。Ink 在 interrupted 时保留正文、已打开的弹窗及草稿，不新开对话；只有新完整视图确认请求消失或观察永久关闭时，才清理本地弹窗。观察清理不等同用户 Esc、取消或拒绝，不能向 Host 自动发送答案。已打开弹窗的明确用户答案仍按 requestId 由 Host 裁决；传输失败须显式提示，不能自动重答。`agents.wait` 的局部 sequence 等待也不构成跨 Host 的全局恢复日志。

ACP 在观察中断或失效时报告当前 prompt 的投影失败，沿原有失败收尾请求停止该 Run；迟到的权限答复不会再提交。它不会把观察丢失转换成正常完成。

## 使用示例

需要启动便利的 Node 应用显式调用 ensure；业务操作仍使用同一 Client：

```ts
import { ensureKodaXClient } from '@kodax-ai/kodax/client';
import type { EnsureKodaXClientOptions } from '@kodax-ai/kodax/client';

const options: EnsureKodaXClientOptions = {
  clientInfo: { name: 'my-local-app', clientType: 'app' },
  daemonStartupTimeoutMs: 60_000,
};
const client = await ensureKodaXClient(options);
try {
  const sessions = await client.sessions.list();
  renderSessionList(sessions); // 本应用提供的列表渲染函数
} finally {
  await client.disconnect();
}
```

Node SDK 被动连接，并观察一次有身份的输入：

```ts
import { randomUUID } from 'node:crypto';
import { connectKodaXClient } from '@kodax-ai/kodax/client';
import type { ClientSessionView } from '@kodax-ai/kodax/client';

const client = await connectKodaXClient();
try {
  const session = await client.sessions.create({ projectPath: process.cwd() });
  const observation = await client.sessions.observe(session.id, (view: ClientSessionView) => {
    renderCurrentView(view); // 本应用提供的完整替换渲染函数
  }, { onStatus: (status) => renderObservationStatus(status) });
  try {
    const inputId = randomUUID();
    const accepted = await client.inputs.submit({ sessionId: session.id, inputId, text: '解释这个项目' });
    if (accepted.runId) {
      const outcome = await client.runs.await(accepted.runId);
      if (outcome.phase === 'unknown') throw new Error(outcome.error ?? 'Run 终态无法确认。');
      showRunOutcome(outcome); // 依 phase/error 显示真实结果
    }
  } finally {
    observation.close();
  }
} finally {
  await client.disconnect();
}
```

Web 的 UI 代码只依赖类型和注入的产品客户端，不导入 Node 启动器：

```ts
import type { KodaXProductClient, ClientSessionView } from '@kodax-ai/coding/client-contract';

export async function watchSession(
  client: KodaXProductClient,
  sessionId: string,
  replaceView: (view: ClientSessionView) => void,
) {
  return client.sessions.observe(sessionId, replaceView);
}
```

注入 client 的远程网关、认证和网络 transport 需要另行实现与评审；该例不表示浏览器已经能直接连本机 named pipe。

| 导出入口 | 可导入内容 |
| --- | --- |
| `@kodax-ai/kodax/client` 值 | `ensureKodaXHostClient`、`connectKodaXHost`、`spawnKodaXHostClient`、`createRequestId`、`HostProtocolError`、离线退出恢复查询 `readKodaXClientExits`（v1 `connectKodaXClient`、`ensureKodaXClient`、`toKodaXProductClient` 已于 `v0.8.0-alpha.1` 移除） |
| `/client` 类型 | `KodaXHostClient`、`EnsureKodaXHostClientOptions`、`ConnectKodaXHostOptions`、`SpawnKodaXHostClientOptions`、`RuntimeClientInfo`，以及 `export type *` 转出的纯契约声明，包括 `ClientStartupProgress`、`ClientHostStartupPhase`、`ClientExitRecovery`、`ClientSessionView`、`ClientViewItem`、`ClientRunOutcome`、`ClientObservation` |
| `@kodax-ai/coding/client-contract` 类型 | 纯产品数据契约；不包含 Node 连接器、启动器或诊断错误类 |
| `@kodax-ai/kodax/runtime` 值与类型 | `createKodaXHost`、`copyKodaXDataRoot`、提供商凭据辅助、`getKodaXRuntimeOwnerState`、`waitForRuntimeDaemonShutdown`、`RuntimeIdentity`、`RuntimeBuildIdentity`、`ClientStartupProgress`（v1 `createKodaXRuntime`、`ensureKodaXRuntime`、`connectKodaXRuntime` 与 `RuntimeDaemonCapabilityUpgradeError` 已于 `v0.8.0-alpha.1` 移除） |

`RuntimeClientInfo` 来自共享纯数据声明，并由 `/client` 与 `/runtime` 保留类型导出；它不把底层 Runtime 的 Node 类型依赖带入产品声明。未声明导出的依赖类型应从其所属包显式导入。消费者类型验证通过真实 `/client` 包入口覆盖 options 和核心 view/outcome/observation 类型，保持 `types: []` 的无 Node 类型环境；Node 诊断类另从 `/runtime` 消费，不用源码直导替代包导出验证。

## 产品入口与实际限制

CLI 的 Ink、classic、单次输入使用 Host v2 Client（`ensureKodaXHostClient`）；SDK `/client` 是同一产品面。A2A 服务由 Host 启动并注入 Runtime，在协议边界映射任务/流式通知；A2A 的 taskId 与 Session/Run ID 不能混用。ACP 默认入口使用 `ensureKodaXHostClient`，通过 v2 `input.submit`/`observeSession`/`interaction.respond` 转换协议请求；显式 Runtime 注入保留为 embedder 接缝。ACP 需要将协议 append 通知与共享当前态转换，ACP 本身不能表达任意输出替换，也没有完整 form/url 反向交互能力；不能承诺重连可以重造全部瞬态事件。

入口实现应使用同一启动/连接身份规则。底层显式嵌入、Host 内执行适配和产品入口必须分清；不能因为 storage、extension 或回调不可序列化，就在产品 Client 内另建私有执行 owner。入口的当前迁移状态以源码和 FEATURE_298 的验收记录为准，未迁移接缝不构成新的稳定产品能力。

当前没有承诺：浏览器远程传输、Host 崩溃后自动恢复全部执行、跨 Host 全局恰好一次提交、事件无限回放、任意时点全文快照、跨协议完全等价的瞬态输出。新增能力先扩展纯契约及 Host 实现，再让各 UI 消费；不以 UI 私有读取、版本分支或第二份执行状态绕过契约。

终端在首次观察失败或观察明确关闭时显示不可用状态，并在新执行前重新确认观察已经建立。这个检查发生在输入进入提交状态之前；确定未提交的原稿可以从本地输入历史恢复。已经提交但确认丢失的输入仍需查询 Host，恢复观察本身不会重新提交。临时 `interrupted` 保留既有传输恢复及 Stop 入口。同一会话重连沿用已打印位置和串行输出队列；切换会话会使旧回调失效，包含迟到的交互问题。

`/load` 和 `/sessions` 的消息数、工作区及变化提示来自 Host 会话元数据。客户端只展示这些信息，不据此检查会话文件、决定执行目录或覆盖目标设置；缺省消息数显示为不可用。

### ACP 会话生命周期（Host v2 修订 7）

`session/new` 直接返回 Host draft 的 ID，首次提交后持久化。新连接可用 `session/list` 按绝对 cwd 和游标发现会话。`session/load` 在响应前按顺序发送历史中的 user、thinking、assistant 和工具开始/结束通知；每条文本最多 64 KiB，保留最近的完整条目，最多 4 MiB / 4,000 帧。`session/resume` 只恢复当前设置和命令菜单。已失效的空 draft 返回 `-32002`。load 的 MCP 列表是权威配置，resume 省略列表会保留配置，显式空列表清空配置。活动 Run 期间更新 MCP 返回冲突。

`session/list` 的 `cwd` 按会话的实际执行目录匹配，包括嵌入式 SDK 的工作目录覆盖和指向同一目录的路径别名。列表每次筛选一页 Host 会话，即使当前页为空，只要返回 `nextCursor` 仍可读取下一页。设置 `--cwd` 后，固定目录优先，加载和续接其他目录的会话返回 `-32002`。若回放时工具输出原文件已被清理，Host 的 `item.read` 返回 `saved_output_missing` 原因，ACP 标记并展示保留的预览，继续回放。

刷新宿主指令时，`session.policy.update` 可带 `ifPrompt` 指定原有提示词（未设置时传 `null`），此时仅接受对 `policy.prompt` 的更新。Host 在同一次存储修改中检查前置条件并保留其余策略及租约归属。若提示词已变化则返回 `conflict`，ACP 重新读取并合并指令，最多尝试三次。

本地 Host 的 `session.settings.get` 和 `session.settings.update` 在同一修订下返回原始覆盖 `settings` 和合并会话创建时默认值后的 `effective`。ACP 从后者读取权限和模型。切换模型时分别校验常规档位 `baseEffort` 和规划档位 `planModeEffort`，保留新模型支持的选择。打开会话时，ACP 按修订号清除当前模型已不支持的显式档位。仅观察会话变化时不会写回。

新建、加载、续接均返回 `modes`、兼容旧客户端的 `models` 和完整的 `configOptions`。切换 `provider/model` 会重新校验 `thought_level`；`auto` 清除覆盖，`off` 对应 Host `none`。认证失败返回 `-32000`，无效参数返回 `-32602`，403、限流、超时和其他运行失败返回 `-32603`，客户端从 `error.data.details` 读取说明。正常完成、取消、轮次上限和 token 上限分别映射为 `end_turn`、`cancelled`、`max_turn_requests`、`max_tokens`。

Host 会话接受纯图片或图文输入，经 `blob.begin/write/commit` 上传后随 `input.submit` 交付。纯文本 `/compact [instructions]` 调用 `session.compact`。命令菜单由 `compact` 和当前会话的可调用技能组成。`options.runtime` 的嵌入式 ACP 路径继续使用原有能力声明。外部宿主接入步骤见 [ACP 指南](../public_docs/sdk/host-platform.zh-CN.md#acp)。

## 显式工具执行与 Session Stop（FEATURE_299 合入）

`runs.startTool({sessionId, inputId, name, input, rawInput})` 将用户明确指定的工具交给同一 Host。CLI 的 `!command` 使用这个入口；执行仍经过工具可见性、权限、Shell 边界、记录及取消规则，不直接启动客户端进程。相同 inputId 和意图返回同一 Run；同一身份换工具或参数拒绝。取得 Run 身份后通过 `runs.await` 和 Session 视图消费结果，开始执行不代表成功。

注册扩展命令的 handler 与随后模型接续属于同一个 Run，贡献快照保持到整个 Run 排空；期间热更新只影响之后的 Run。共享 MCP 调用沿用这个 Run 的 Session 归属，表单或 URL 交互进入同一 Interaction 面。MCP 目录查询与显式目录刷新也占用现有 provider 使用保护，替换连接会等待正在进行的读取结束；关闭中的连接不会另起握手进程。

`runs.stop(runId)` 只停止指定 Run，供 redirect 等局部操作使用。用户的整个 Session 停止操作使用 `sessions.cancel({sessionId, expectedRunId, requestId})`；在重试同一次请求时保留三个字段，不能换身份或用客户端 list/stop 循环替代。Host 固定当时的 Run 顺序边界，先处理排队 Run，再处理活动 Run；边界后的新提交不被这次请求取消。尚未消费的产品输入队列继续遵守原保留与撤回语义，不能当作排队 Run 擅自删除。

返回的 `accepted` 与清理确认不同；自然完成可以赢得终态竞态。重复请求不重新执行副作用。`unknown` 表示尚未确认清理，不能显示成已经停止。部分交付失败保留该请求的边界；原请求重试完成后才释放，其他请求不能替它解除。此处复用主线已有的领域停止记录，没有恢复已删除的通用 operation envelope。

## 活动面与批准计划

`activity.todos`、`children`、`managedTask`、`costReport` 是 Host 事实，终端直接消费；本地加载状态不能覆盖另一个客户端启动的活动 Run。`managedTask.childFanoutClass` 与 fanoutCount 共同驱动原 AMA 后台条。模型内调用工作流时，`activity.workflow` 复用已有 `ClientWorkflowProcess`，保留阶段、计数、状态和名称；子代理摘要作为可补读、可保存的显示项提供。临时 Worker 进度仍只属于活动面，不变成用户对话。

managed Worker 与 Script 根执行直接继承 Session effort；不能用已退役的
`balanced/deep` 角色默认压低 `high/xhigh/max`。显式 specialist 策略与子任务自身
选择独立；子任务显式 `auto` 表示 provider 自选，不等于省略并继承父级。
旧 Agent profile 在创建、构造 admission/resolution 等边界转换为原生 effort；
旧 SDK 的 reasoningMode/thinking 只作兼容输入，已有配置无需人工重写。

effort 拒绝通过现有保留通知提供；正常 profile 映射与已学习的回退不逐轮追加通知。
`activity.reasoning` 为当前主请求的结构化发送结果，含 provider/model、可选请求 ID、
requestedEffort、可选 sentEffort、fallbacks 和 `verified:false`。旧请求或 child
不能覆盖它，新请求开始时清空；没有 Provider 回调时不推断成功。缺失 sentEffort
表示没有该参数，不代表关闭 thinking。旧 Host 缺少整个字段时保留未知。
这些事实不改写 Session 选择或保存默认；`sentEffort` 也不证明服务端实际采用该强度。

`activity.streaming` 是当前请求的瞬时进度：thinking 提供既有 item 引用、完整字符数和可选 `estimatedTokenCount`；tool-input 提供工具名称、调用 ID，以及该调用的累计 `charCount` 和可选 `estimatedTokenCount`。两种估算都由 Host 在现有 80ms 视图合并时复用 `countTokens`，针对当前请求/调用收到的完整文本计算，先于显示裁剪；不是累计 Run usage、独立计费数或 Provider 报告值。纯 Client 不重新估算，也不从字符数直接换算。Ink/classic 以 `~… tokens` 明示估算；旧 Host 没有该字段时仅显示 Thinking/Receiving 工具标签，不伪装精确数值。缺少工具调用 ID 时不按名称拼接计数。Host 暂存完整累计参数用于估算，在请求替换、流结束、对应工具开始、Run 终态、Session reset/close 时释放；参数草稿不暴露或持久化到 view/checkpoint。Ink 用现有 spinner 显示实时计数，classic 按请求/阶段/调用去重输出进入时的快照，活动消失后清空去重状态。UTF-16 正文偏移与原始字符计数不因显示改用 token 而改变；这里不承诺逐字 JSON 预览。

计划批准使用已有 permission Interaction，`options.plan` 提供完整计划正文，不从截断的 inputPreview 恢复。首个有效回答生效；Host 确认当前 Run 仍在运行且仍为 Plan 模式后才应用批准结果。拒绝、取消及 Stop 不切换权限模式，客户端不能自行先显示已批准。

## 无人值守运行

定时任务、聊天渠道等无人值守宿主沿用同一产品面，没有单独的 Run authority API。
本节说明 SDK 已有的行为，以及宿主需要自行完成的部分。

**每个任务使用独立 Session。** 权限模式、模型等设置与历史都归属 Session。
`sessions.updateSettings` 修改的 permissionMode 会在活跃 Run 的下一次物理请求生效；
这是有意设计，用户可以随时放宽或收紧正在运行的工作，Agent 自身不能修改模式。
任务若与用户对话共用 Session，就会采用用户随后的模式选择，历史也会混在一起。
需要固定模式的任务，应在自己的 Session 中运行，运行期间不修改该 Session 设置。
Plan 模式下批准计划会把该 Session 切换为 accept-edits。

**确定性 inputId。** 同一次计划执行使用由任务身份与计划时间构成的固定 inputId。
接收不确定时用原 ID 调用 `inputs.read`，不要换新 ID 重发。用原 ID 重发是安全的：
Run 的记录还在时返回原来的 Run，Host 重启之后也一样。`read` 返回 null
只说明当前 Host 查不到记录。

**工具上限。** 可信 Main 的 `authorizeExecution` 可通过
`RuntimeExecutionAuthorization.tools` 或 `profile` 收窄本 Run 的工具集合，需要
`productExecutionProfile:2`。上限只收窄可用工具，不代替审批。

**持久授权。** `allow_always` 授权不带 Session 归属，按工具和 Host 签发的精确
matcher 匹配。它适用于同一 Agent Home 下的所有 Run，包括带授权记录的 Run，
前提是工具仍在上限内；`allow_session` 只在原 Session 内有效。Host 在发出权限请求前
查询授权；Auto 与 Full Access 先由各自策略决定，沙箱边界升级总是重新询问。
用户为交互工作授予的持久授权，因此也会放行任务中的相同调用。需要逐次判断的策略应放在扩展 `tool:before` 中：它在授权匹配之后运行，
抛错或超时即阻止。它可以返回 `{ decision: 'ask', reason }`，在任何权限模式下请人批准这一次调用，
包括 Full Access 和已有授权的调用；无人回答时按权限超时拒绝。进程内宿主的 `beforeToolExecute` 不会看到已被授权匹配的调用。钩子上下文的 `sessionId` 是用户发起的 Session，子 Agent 的调用也给出这个 Session；`tool:before`、`tool:after` 与 `path:read` 还提供可选 `actorPath` / `actorTurnId`（根 Run 省略，子 Actor 含 `script_exec` 嵌套调用填充），便于宿主按子 Actor 实施差异化守卫。`createKodaXHost({ extensions })` 以函数形式传入扩展，钩子可用应用自身的状态。

**Host v2 revision 7 预算、长耗时工具取消与网络策略（FEATURE_337，ADR-107）。**
- **`ClientSessionPolicy.budget` / `RunBudget`**：在既有 `maxIter`、`maxDurationMs` 基础上新增可选 `maxTokens`（累计主 Run 与派生子 Agent 的 `inputTokens + outputTokens`，Session 与 Run 取较小值，触顶以 `status: 'interrupted'`、`code: 'token_limit'` 终止）与 `wrapUpOnLastIter`（布尔值，默认 `false`，Session 设为 `true` 后子 Run 不可关回；此前至少执行过一轮工具且到达 `maxIter` 最后一轮时保留工具定义以复用 Prompt Cache、下发 `toolChoice: 'none'` 并提示输出最终总结，严格不超 `maxIter`，以 `status: 'completed'`、`code: 'iteration_limit_wrapped_up'` 返回完整 `finalText`，`maxIter: 1` 不禁用首轮工具）。
- **`ClientSessionPolicy.allowPrivateNetwork` 与 `web_fetch`**：内置 `web_fetch` 默认拒绝带 `username:password@` 凭据的 URL（含初始请求与每一跳重定向）；`allowPrivateNetwork` 省略/默认 `true`（兼容 `localhost` 与内网访问），设为 `false` 时首跳即阻断直连私网/回环/链路本地/CGNAT 目标且子 Run 与子 Actor 不可放宽，同时不误杀经本机 HTTP 代理访问的公网域名。
- **`HostTool.timeoutMs`、`lease.cancel` 与 `AbortSignal`**：`host_tool` 租约中的每个工具可声明独立 `timeoutMs`（`1_000`–`3_600_000` ms，省略沿用 `KODAX_REVERSE_CALL_TIMEOUT_MS` 默认 60s，参与 `lease.register` 幂等比对）。父 Run 停止（`run_stopped`）、单工具超时（`timeout`）或租约撤销（`lease_revoked`）时，Host 尽力发送单向通知 `lease.cancel { callId, leaseId, reason }`；`KodaXHostClient.answerToolCalls((call, { signal }) => ...)` 第二参数透传 `AbortSignal`（断连或客户端关闭时同样中止，中止后抑制晚到 `lease.complete`，兼容既有单参回调）。
- **`ClientSessionPolicy.allowBackgroundShell`、`maxBashTimeoutSeconds` 与 Script Cell 纯 Guest 截止时间（FEATURE_339，ADR-109，沿用协议 revision 7）**：`allowBackgroundShell: false` 禁用后台与 Monitor Shell、隐藏 `background_shells` 并将 `bash` 折叠进 `script_exec`（不可被子 Run / 子 Actor 放宽）。`maxBashTimeoutSeconds`（可选正整数 `1..3600`，省略默认 `300` 秒 / `KODAX_HARD_TIMEOUT`）控制单次前台 `bash` 超时上限，严格遵循 `Host ⊇ Session ⊇ Run / Child Actor` 单调收紧，在 `session.fork` 与代际恢复中保留、不进入 `session.settings`；设为 `< 60` 时同步约束未显式传 `timeout` 的默认 60s 超时。`script_exec` 的 60s 截止时间仅计 QuickJS guest 执行与准入前编排时长：已通过 `admit()` 准入的宿主工具（折叠 `bash`、`mcp_call` 与声明 `HostTool.timeoutMs` 的出借工具）按各自超时契约运行并暂停宿主 deadline 与 QuickJS worker 活跃切片计时；纯 guest 或并发 guest 死循环仍在 guest 预算内中断，外部 `run.stop`、`budget.maxDurationMs` 与 `script_wait({ cancel: true })` 随时即时中止并完成清理。
**逐次批准的请求。** 以下调用发出带 `reason` 的权限请求，不附授权建议，已有授权不放行，回答只覆盖这一次调用（rc.7 起）：Edits 与 Auto 下需要用户批准的 KodaX 状态写入（凭据、`config.json`、执行策略、项目 `.kodax/`、`extensions/`、`integrations/`，ADR-091），以及 Full Access 下删除重要文件夹的 Shell 命令（递归删除文件系统或盘符根、盘符或主目录下的顶层文件夹、主目录、项目根或其上级，以及选中其中全部内容的通配符，带不带 `-r` 均是；ADR-092）。rc.10 起 Full Access 直接写入 `extensions/` 与 `integrations/`，其余命令不再询问，包括 `mkfs`、`dd`、fork 炸弹和项目外更深层的删除。Edits 与 Auto 下的这些写入，以及 Full Access 下的这类删除，直接 SDK 入口交给 `beforeToolExecute`，没有钩子时拦截。
宿主可用 `permissions.listGrants` 和 `revokeGrant` 查看与撤销授权。

**每个交互都要结算。** 无人值守客户端必须回答或拒绝每个 Interaction。
权限请求默认 30 分钟后按拒绝结算（`daemon serve --permission-timeout-ms`，0 表示无期限）。
普通问题默认无期限（`--user-input-timeout-ms`，或新启动 Host 时的
`ensureKodaXClient({ userInputTimeoutMs })`）；不设期限又无人回答时 Run 会一直等待。
无法作答的客户端应像 one-shot CLI 一样处理本 Run 的交互：普通问题以
`{ kind: 'skip', reason: 'non_interactive' }` 跳过，权限请求附带原因拒绝。
这些期限是 Host 启动选项，连接已有 Host 不会修改其策略。

**Host 环境在启动时固定。** 守护 Host 启动时复制父进程环境，包括代理、证书、
`KODAX_HOME` 和 Provider 变量。修改这些变量后需要重启 Host 才生效。

## 2026-11-08 Space SDK contract repairs (shipped in v0.7.97-beta.4)

`productHistoryTurnResolution:2` distinguishes a message reading position from a
complete operation target. Pass the ready `resolveHistoryTurn` result unchanged
as `{turn}` to `forkSession` or `rewindSession`. It includes Session identity,
`startBoundary`, the tagged `historyBoundary` (`kind:'turn_end'`), and the
confirmed `expectedHead`. Fork with `{turn,before:true}` retains history before
the turn's genuine user input (Retry); it never drops only the last tool result.
The Host validates the canonical turn and tool pairing under the storage write
lock against that source revision. No stale mutation is silently retargeted or
replayed. Legacy untagged canonical boundaries retain safe message-prefix semantics;
tagged boundaries and resolved targets require complete turns. A tool-use
message boundary without its result is rejected with `invalid_params`. Generic lineage
selectors retain their existing low-level semantics.

`resolveHistoryTurn` returns `ready` or `unavailable`. Unavailable reasons are a
closed union: `unresolved_history`, `no_turns`, `no_previous_turn`,
`turn_not_found`, `unproven_source`, `item_not_found`, `not_canonical`, and
`incomplete_turn`. An incomplete tool exchange is not a ready turn-end target.
A view item selector (`source:'view'`) is proved by the input or output identity
its id carries. Since 2026-11-21 the item no longer has to be in a view at that
moment: a committed message the view window dropped, or one in a Session nobody
observes, resolves from the saved conversation. An id whose message was never
saved still resolves to `unproven_source`.
History reads, turn selection and derivation use `code:'resync_required'` when
the saved target expires. `ClientHistoryResyncError.data.reason` is
`revision_mismatch`, `source_changed`, `selection_expired`, `head_changed`, or
`writer_active`; treat a reason you do not recognize as `source_changed`.
A new reason therefore does not raise the `conversationHistory` capability: a
client that predates it keeps the `source_changed` handling it already had.
`writer_active` means another writer held the Session while the
read ran; the saved history did not necessarily change, and a short retry of the
same read usually succeeds. JSON-RPC preserves `data`; do not parse error messages. Re-read/reselect after
resync and confirm destructive operations again. Active-work conflicts remain
`conflict`; cancellation and deadline failures remain `read_cancelled` and
`read_timeout`. These are distinct recovery actions.

`productHistoryLocation:2` supplies `nextCursor` (older) and `newerCursor` (newer)
on every page that has the corresponding neighbor. Cursors are opaque and tied
to the same source; absent neighbors have no cursor. Never derive navigation
from displayed item counts. `cursor` and `around` are mutually exclusive in
TypeScript and at runtime. `readHistory` accepts `timeoutMs`/`signal` in its
options; `resolveHistoryTurn` accepts them as a third argument. One page budget
covers retry, projection and body-chunk reads; cancellation reaches Host work.

Page cursors, entry-body cursors, page item ids and search hits stay usable
after a Run saves to the Session (display checkpoints or appended turns) while
the entries they were issued for are an unchanged prefix of the newest history.
The Host keeps up to 16,384 superseded revisions per cache; when the log is
full it keeps the newest 8,192 and appends the new one. An older-page
`nextCursor`, a `newerCursor` and an entry-body cursor read at the revision they
were issued for, so the returned page carries that `revision` and
`sourceRevision` and the window never shifts; a `newerCursor` ends at that
revision's last entry, and a newer page needs a fresh newest read.
`around: { searchItemId }` and `resolveHistoryTurn` with a history item resolve
against the newest source. A revision whose entries were rewritten (for example
by compaction or rewind), or that has left the log, returns `data_changed` from
a page cursor and `resync_required` with `source_changed` from a selector. In
both cases re-read from the newest page.

| Revision domain | Producer and permitted use |
| --- | --- |
| Numeric observation revision | Ordering within the relevant observation/statistics stream; not a history selection token |
| `ClientHistoryPage.revision` (string) | Conversation projection; page/item body references and selectors copied from that page |
| `ClientHistorySearchResult.revision` (string) | Transcript search snapshot; use with its search hit item ID, not a conversation page item ID |
| `historyBoundary.sourceRevision` (string) | Canonical storage bundle identity; operation source CAS and saved view-item proof |
| `expectedHead` (string or null) | Confirmed branch head for Rewind; independent of revisions |

Strings are opaque and revisions from different domains are not interchangeable.
Source validation precedes reuse of the single retained turn projection; retained
source bytes are capped by the existing 64 MiB snapshot bound and released after
five minutes or Host close. The turn-start index is weakly held with that source.
Unchanged-source repeated selection avoids capture/projection reconstruction.
Cold reads, large uncached histories and source-identity searches can still scan
the full source; the API does not promise constant-time arbitrary selection.
These reads do not call a Provider or alter reasoning/model settings.

The shared capability vocabulary and version types are exported from `/client`
and `/runtime`. `/client` exposes `KODAX_RUNTIME_SDK_CAPABILITIES` and
`client.capabilities.{sdk,supports}`. SDK facts describe implemented adapters;
`supports(name,version)` checks the current connected Host, including after
launcher-owned reconnection. Dynamic Host configuration/availability is not
inferred from SDK module facts. See [startup migration](SDK_MIGRATION.md#space-sdk-repair-migration-2026-11-08-shipped-in-v0797-beta4).

For wire compatibility, new daemon SDKs explicitly request turn contract v2.
Requests without that negotiation retain the beta.3 ready-result shape and
`status:'stale'` response, including an untagged nested boundary. Old strict
clients therefore do not receive unsolicited target fields. New SDK turn
operations check the connected Host's v2 capability before sending them.

# Space 的 Product Client / Host 接缝

> **v0.8.0-alpha.1 更新（FEATURE_314 T15）**：本文下方各节记录了 `v0.7.97-beta.*` 期间 Space 通过 v1 Product Client（`ensureKodaXClient` / `connectKodaXClient`）接入的历史基线。Host protocol v1、v1 Product Client 以及 v1 `createKodaXArtifactPort` 均已在 `v0.8.0-alpha.1` 移除；当前所有客户端均使用协议 v2（`ensureKodaXHostClient` / `connectKodaXHost` / `spawnKodaXHostClient` 与 `createKodaXArtifactHostPort`）。详见 [SDK 迁移说明](SDK_MIGRATION.md) 与 [Host 客户端指南](../public_docs/sdk/host-client.zh-CN.md)。

## beta.7 的 SDK 接入修正

`v0.7.97-beta.7` 标签发布以下 Space 可见变化（Issue 408，npm 发布为手动步骤）。
用户图片的观测标签从当前 view、历史用户正文和搜索中移除；附件以可选的
`observationId/width/height/sha256` 暴露观测信息。Host 附件读取覆盖 PNG、JPEG、
WebP 和 GIF，返回实际 mediaType，保留 SHA256 校验与字节分块。客户端只用
`sessions.readItem`，不自行读 `.media`。三个 `visual_*` 工具的能力均为 `read`。
扩展审批增加可选 `options.extensionAsks: { extension, reason }[]`；展示每个扩展的
原因，并继续只允许一次或拒绝。迁移详见 [SDK 说明](SDK_MIGRATION.md#sdk-integration-corrections-shipped-in-v0797-beta7)。

## beta.6 的单 Host 与 `profile` 删除

`v0.7.97-beta.6` 标签发布以下 Space 可见变化（npm 发布为手动步骤）。每个 `KODAX_HOME` 只有一个 Host：`ensureKodaXClient`、`connectKodaXClient` 与 `readKodaXClientExits` 不再接受 `profile`，传入即以 `runtime_host_migration_required` 失败；`kodax daemon` 各命令与 `kodax a2a serve` 不再接受 `--profile`。隔离 Host 请使用独立的 `homeDir`、`--home` 或 `KODAX_HOME`。`identity.profile` 仍保留在线上且已弃用，当前 Host 始终报告 `default`。旧版 Space 以 `coder` 启动且仍持有 Session 存储的 Host 仍可被新客户端找到并接入，空闲时按常规升级替换；旧 Host 按 profile 拆分的 Session 设置、顺序、排队输入和 Session 级权限授予在新 Host 启动时合并一次，全局授予会被丢弃并需重新批准。来自不同安装或版本的 Space 与 CLI 共用一个兼容 Host；CLI 在 Space 打开时启动会接入 Space 的 Host 并保留 Provider 凭据。Session 设置不再随共享的用户默认值变化：Host 在创建 Session 时捕获一次用户级默认值，全局配置变化只影响之后创建的 Session。迁移细节见 [SDK 迁移说明](SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed)。

## beta.5 的权限请求与 Session 视图

`v0.7.97-beta.5` 标签发布以下 Space 可见变化（npm 发布为手动步骤）。扩展 `tool:before` 可在任何权限模式下请人批准某一次调用：它沿用普通权限 Interaction，`reason` 写明发起的扩展与原因，不带 grantSuggestions，只能回答 `allow_once` 或 `reject`，回答不会成为授权；Host 以 `toolHookAsk: { version: 1 }` 声明支持。`ClientSessionView.sandbox` 是新的可选字段，记录本 Session 最近一次 Shell 沙箱健康观测，`fallback` 表示命令以宿主权限执行，Windows 的 `applied.degradedReadRoots` 列出本次不可读的 setup 目录；缺失表示尚未观测，不等于健康。Runtime 拥有的 Session 中，`read` 为每张已接受图片返回不透明的 `observationId`。迁移细节见 [SDK 迁移说明](SDK_MIGRATION.md#sdk-hardening-migration-shipped-in-v0797-beta5)。

## beta.4 的历史契约 v2

`v0.7.97-beta.4` 标签发布 `productHistoryTurnResolution: 2` 与 `productHistoryLocation: 2`（npm 发布为手动步骤）。Fork/Rewind/Retry 交回 `resolveHistoryTurn` 的完整就绪结果 `{turn}`（Retry 用 `{turn, before: true}`），过期时按共享 `resync_required` 错误重新选择并确认；读取页保留两个不透明的相邻游标，`around` 与 `cursor` 不可同时使用，可传 AbortSignal 与超时取消。未协商 v2 的严格 beta.3 客户端保留原响应形状。由应用负责本地 Host 启动/升级时使用 `ensureKodaXClient({ requirements })`；可在历史编辑可用前打开的应用省略可选要求，按功能用 `client.capabilities.supports(...)` 检查。迁移细节见 [SDK 迁移说明](SDK_MIGRATION.md#space-sdk-repair-migration-2026-11-08-shipped-in-v0797-beta4)。

## beta.3 的会话历史

以下两个 Host 能力随 `v0.7.97-beta.3` 标签发布（npm 发布为手动步骤）。

| Host 能力 | 客户端行为 |
| --- | --- |
| `productHistoryLocation: 1` | 向 `sessions.readHistory` 传 `around: { searchItemId }` 或 `around: { historyBoundary }`，使用返回的 `locatedBoundaryId` 定位。按 `nextCursor` 读更早记录，按 `newerCursor` 读更新记录。仅搜索原文可用时保留原文预览。 |
| `productHistoryTurnResolution: 1` | 在 Fork/回退前调用 `sessions.resolveHistoryTurn`。行内目标传 SDK 项和来源，菜单使用 `latest` 或 `previous`，显式命令使用零基 `index`。完整轮尾包含已持久化的工具结果。写入时交回 `historyBoundary`，回退还须交回确认过的 `expectedHead`。 |

两个能力均支持可选建连要求。Space 在连接后按操作检查 Host 能力，使旧 Host 仍可提供已有的浏览及搜索原文。来源修订使用 SDK 返回的字符串；新保存的 view 项暂缺修订时，可以提交其稳定输入或输出身份由 SDK 验证。浏览与解析只读，均不调用模型。

## 2026-11-02 后续接手：默认方法与 Quick Ask（随 v0.7.97-beta.1 发布）

已发布 alpha.12 及 Space `codex/sdk-alpha12-preparation` 的先行适配仍是各自历史基线；
本节 Root 新接口已随 `v0.7.97-beta.1` 发布（npm 发布为手动步骤）。Root 不修改 Space 分支、keychain、凭证来源或账号选择。
完整类型、能力、失败码与恢复限制见 [SDK 迁移说明](SDK_MIGRATION.md)。

专家迁移采用 `productExecutionBinding:1`：可信 Main 的 `authorizeExecution` 注册
`services.executionBindings.register(resolver)`，仅对 input/recovery 返回该 binding lease；
其他命令、工具、Workflow、probe/compaction 与独立 Actor 保留各自授权。resolver
在真实消费时读取最后成功提交的专家/连接器记录，使用传入的 Session 专属 services
创建 profile，返回 `businessBinding`、`profile.defaultSkill` 与当前凭证/工具 lease。
在 Main 不拼 slash、不展开方法、不执行 hooks；Renderer 不提供这些 authority。
普通 Partner 不加工具禁用名单。显式 Skill 一轮优先，之后回到默认；被禁用、卸载或
撤销的选择在模型请求前拒绝，排队 `admissionError` 保留原问题，用户可重绑或撤回。
业务变更只采用已确认提交；写入中/失败的草稿不能成为 authority。

冷恢复按 resolver 的 `phase:'recovery'` 使用原 `recovery.snapshot` 和 persona/profile，
重新注册当前 lease、收紧工具上限。绑定身份/配置不同会拒绝，不偷偷采用当前专家或另一账号。
方法来源/策略变化会拒绝旧 checkpoint；已完成的准入 hooks 和动态上下文不重放。
独立 Actor 使用自己的声明。Space 应保留原 inputId、原问题和稳定 Main principal，
冷 Host 后重新注册 lease，再以原身份重绑尚未消费的输入。

Quick Ask 采用 `sessionPromotion:1`：读 Session 的 `metadataRevision`，生成并保存稳定
requestId，调用 `sessions.promote({sessionId,requestId,expectedRevision,tag})`。
确认返回的权威 Session 后才更新侧栏/ephemeral 状态；忙碌、冲突时保留原会话。
响应丢失/断连后按原 requestId 调 `sessions.readPromotion`，必要时原参数重试。
Host 原子保存元数据和回执，保留原 Session ID、历史、原生历史、lineage、附件和统计。
一次 promotion 后不同请求会 conflict；Fork/Recover 新会话拥有独立操作身份。
提交后重新同步 observation/history 修订及分页边界，不复用写入前的 cursor。
旧 Host 缺能力时要求安全升级，不能直写文件或另建 Session 绕过。

Space 最新已发布包验收基线为 `codex/sdk-alpha12-preparation@ca8d2313`。其追加的配置
原子性缺口已在 Root 后续实现补齐：所有核心配置 writer 共用锁与原子发布，坏文件不回落
空配置。公开完整读取、锁忙/读取失败语义、混合旧 writer 限制及 Main 复合修改方式见
[配置提交契约](SDK_MIGRATION.md#2026-11-02-核心配置提交补齐随-v0797-beta1-发布)。
Space 保留有限的明确锁忙重试，不能重试解析失败、绕过 CAS 或因改名默默采用另一账号。

接手验收还需 Space 自己完成：所有现有专家和普通 Partner 的共享 Host 流程、队列切换/
禁用/卸载、失败配置提交、显式方法覆盖、重连/冷恢复、连接器撤销、Actor 隔离以及
Quick Ask 侧栏与丢响应恢复。Root 的协议/真实 Host 测试不能替代这些产品验收。

Root 上轮功能基线 `b385395c9f8686aee182a4c6a38b4f3008421d32` 已在 `origin/KodaX`，
完整 CI 16 个任务成功、发布跳过；本机冻结全套 19252 通过、87 条件跳过、无失败/TODO。
设计子仓 `7927f835744643b418d463b10a2e1c1c4bdd12e8` 和 Space `ca8d2313` 保持原样。
这批接缝已随 `v0.7.97-beta.1` 发布：Space 先锁定该 SDK 包（npm 发布为手动步骤），再完成以上默认方法、排队/
恢复业务绑定、Quick Ask 与配置/账号保持验收。现有 API_KEY/config/broker 入口保留，
不得因错误、改名或重试改变账号来源。[完整验收与历史失败](test-guides/FEATURE_298_v0.7.97_TEST_GUIDE.md#最终验收2026-11-02随-v0797-beta1-发布)。

2026-11-02 Space 补审复现的 steer/redirect 两条漏测分支已补回归：同授权 steer 会先解析
binding 后进入原 Run；Main 保留该 Run 的业务/profile/credential/tool lease，变化仍 conflict。
redirect 保存显式方法身份，卸载后阻断而不执行默认方法；旧 null 标记也保守恢复或要求
确认。`skill` 持久字段不改名，继续兼容旧 checkpoint。接手时应锁定同时包含这轮补审
修正的 SDK，不能仅依赖之前 `b385395c9` 的 CI 通过记录；新增真实 Host 及发布包门禁见
[Space 补审修正](test-guides/FEATURE_298_v0.7.97_TEST_GUIDE.md#space-独立补审修正2026-11-02)。
上一轮功能提交为 Root `KodaX@00bfe7ed12407eda722a6bc4b15ace106e413dc5`，精确 SHA 的
[CI 41415454375](https://github.com/icetomoyo/KodaX/actions/runs/41415454375) 16 个任务通过、
发布跳过；本机专项 72 项、实际 dist 门禁 3 项通过，双轴复审无剩余项。尚未发新 SDK 包；
Space 分支、设计子仓与现有 alpha.12 tag 均保持原样，产品接入仍需在升级新包后验收。

随后普通 redirect 的第二次补审发现新旧 null 标记混淆，上述 CI 不覆盖该遗漏场景。
修正后 Host 为普通 Run 边界持久记录内部 `plainRunBoundary:true`；普通 after_turn 后的
redirect 不再误作旧显式方法，默认方法保持或消费前成功变更都在独立新 Run 中处理。
旧 null 无引用的普通输入可在原 principal 重绑后恢复；旧方法卸载、歧义引用仍拒绝回退。
Main/Renderer 不传该标记、不改 inputId，也不需自行迁移队列文件。发布和 Space 接手
必须包含本轮修正，[验证记录](test-guides/FEATURE_298_v0.7.97_TEST_GUIDE.md#普通-redirect-的补审修正2026-11-02) 单独列出，尚未 publish。
本轮普通 redirect 功能提交 `cd151cb1d`，最终含门禁修正候选
`962a41600d5676460e35866be908ec22b32c301b` 已在 Root 主分支；精确 SHA 的
[CI 41438153424](https://github.com/icetomoyo/KodaX/actions/runs/41438153424) 16 个任务成功、
发布跳过，本机相关 83 项、完整包回归 102 项、真实压力 9 次通过，双轴复审无剩余项。
新 SDK 仍待发布；Space 升级后验收默认保持/变更、普通与显式 redirect、冷恢复和原账号
保持，继续使用既有 API，不传内部队列标记，也不手改 pending 文件。

2026-10-18 的 Space 核查样本安装主 SDK `@kodax-ai/kodax@0.7.97-alpha.7`（用户提供，当时官方 registry 也可查该版本）；此前独立 `@kodax-ai/artifacts` 的 E404 仅保留为历史核查；当前分发方案只发布主包。本文接缝按当前开发树 `0.7.97-beta.6` 核对，不据此推断 Space 已升级；源码实现、npm 发布、Space 启用分别判断。下文旧日期的验收记录保留当时状态。业务操作采用 `/client`；可信 Main 负责授权与宿主配置，Space 负责输入身份、队列展示、view、IPC 与 Renderer 状态迁移。

## 2026-10-29 SDK 接入补充（随 v0.7.97-alpha.11 发布）

2026-10-30 的后续修复（已随 `v0.7.97-alpha.12` 发布）补齐统一 Host 的 Partner 准入、可信 profile 快照、
实际 Run workMode 查询、Actor checkpoint 跨进程恢复和配置应用边界。
采用 [SDK 组合契约](SDK_MIGRATION.md#2026-10-30-sdk-组合契约修复随-v0797-alpha12-发布)，不再使用
旧 Partner inline 例外。`services.createExecutionProfile` 在 Main 基于 Host 实际目录评估显式策略，并保留
profile/验证要求及工具元数据快照。Partner persona 默认不增加工具限制；显式上限
继续覆盖 native、桥接与派生子任务。实际模式与工具集合用 `runs.read().effectiveConfig` 查询。
根 Run 连续恢复仍取原工具上限与新授权的交集；Space 必须为当前 Host 重新绑定
有效 lease，不能用新 persona-only profile 清除旧上限。

下列 2026-10-29 清单核对至 `b70d2d30`。Space Main/Renderer 需按实际安装版本与 Host 能力接入，
不能从 alpha.10 包版本推导已具备 tag 之后的全部能力：

- 用 Session `workMode` 选择 Agent/Coding/实验性 Script；Coding 默认，普通与 CAS
  更新都须安全空闲。旧 Host 未在 `sharedSessionSettings.keys` 数组声明 `workMode`
  时明确拒绝，不能改写本地 config 代替。模型与权限选择独立。
- `activity.streaming.estimatedTokenCount` 覆盖 thinking 和有调用 ID 的工具参数，
  显示 `~… tokens`；缺少估算时只显示标签。字符偏移和 Provider usage 保持原义。
- MCP 等工具项有 `tool.outputPath` 时，Main 使用 `readItem`/`readHistoryEntry`
  的 `part:'original'` 补读 Host 原文；历史使用 readHistory 返回的工具项 ID，不能
  把整条 transcript 的搜索命中 ID 当作某个工具的原文身份。Renderer 不直接打开该路径。没有保存路径时
  返回普通正文，已保存文件丢失则报告错误，不能把预览冒充原文。
- 问题 UI 的本地 timeout 不结算 Host 请求；non_interactive 原因必须保留。
  Runtime facade 对有效请求的客户端 timeout 答案拒绝为 `invalid_input`。

任务报告继续消费下文的结构化元数据；独立 `/session` transcript 的 `taskResults`
现为 `KodaXTaskResultReport[]`，不要求每条都有 taskId，也不把 unknown 当成功。
完整能力与边界见 [迁移清单](SDK_MIGRATION.md#2026-10-29-改动对齐随-v0797-alpha11-发布)。

## 启动进度与 Renderer 交接

Main 调用 `ensureKodaXClient/connectKodaXClient` 时可传 `onStartupProgress`；如需展示，由 Space 经自己的 IPC 转发纯数据 `ClientStartupProgress`，Renderer 不导入 Node 启动器。ensure 报告 Host 检查、启动、更新、等待与连接；connect 只报告连接与就绪。该通知来自本机调用，不是 Session view、Run 事件或新 Host RPC。

新 Host 的主要内部步骤也通过同一回调报告 `stage: 'initializing'` 和固定 `phase`：
modules、extensions、runtime、recovery、mcp、sessions、a2a、listener。Space 可原样
转发并映射展示文案，无需自行探测 Host。阶段可跳过/重复，不表示百分比或就绪；
Host 的内部日志与启动 ID 仅用于 SDK 本机观测，不进入 Renderer 契约。

`ready` 只表示 Client 接口可用；Main 的 Session 读取和 Renderer 的首次渲染仍有自己的完成边界。回调应快速返回，其 Promise 不被等待，故障不改变启动结果。Space 根据启动 Promise 清除加载或展示失败，再在自身 UI 边界完成交接；不假定已存在自动 IPC 桥。REPL 使用 `onBeforeRender` 完成终端交接，桌面 UI 无需依赖它。阶段、等待原因与完整示例见 [Client 契约](CLIENT_CONTRACT.md#连接启动与所有权)和[英文指南](../public_docs/sdk/host-client.md#startup-progress)。

## 会话列表时间与启动职责

Main 从 `client.sessions.list()` 取得 `lastMessageAt` 和 Host 排序，Renderer 以 `lastMessageAt ?? createdAt` 显示时间，不按本地 mtime 或创建时间重新排序。游标原样透传；列表分页是实时边界，活动变化后刷新首页。标题、设置、Actor 状态和压缩不构成新对话；缺少可靠时间的旧记录回退创建时间。新增字段的源码支持不代表 Space 已更新或 npm 已发布。

历史进程恢复在取得所有权的共享 Host 就绪前完成。Space 连接不再重复扫描，不增加 Renderer 恢复职责；Host 退出仍保留原有进程、Job、supervisor 和持久化结果证明。启动进度继续复用 `ClientStartupProgress`。

## 子任务报告

Product view/history 的任务项为中性 `event`，提供 `taskResult`：source、可选 taskId、
runId、title、artifactRefs，独立的 completed/failed/cancelled/unknown 状态，以及
固定 `reportFormat: 'markdown'`。正文使用 item.text；大报告通过现有 readItem 或
readHistoryEntry 获取，不能把有界预览当成全文。SDK 不再让 Space 从完成标签、
正文前缀或 XML 转义猜状态，也不因子任务失败设置主 Run 的 Provider 错误。

元数据及原始报告优先，实时和恢复共用投影；只对明确任务来源的旧记录兼容解封装。
未知状态和标识继续未知，mailbox 投递 ID 不充当 Actor Turn ID。Space 按 Host 顺序
和给定 item ID 展示；跨 view/history 的任务关联使用 source/runId/taskId，不解析
item ID，也不按正文全局去重。已有中性展示与历史滚动实现保留，不新增分页接口。
这说明当前源码契约，不表示 Space 已升级或新 SDK 已发布。

## 普通问题与权限审批

SDK 的 Run 状态与终态结果保留可选 `failureDetail`。Skill 本地失败应按其
`local_execution` 分类、`skill_load/skill_policy` 阶段和稳定码展示，不能统一显示
Provider 请求失败；安全提示见 `safeMessage`，技能名见 `skillName`。Main 已发现
Skill 不代表独立 Host 已注册；Space 仍负责 Host 注册与调用前检查，SDK 继续
可信重载并执行运行时策略校验。完整码表见 [Client 契约](CLIENT_CONTRACT.md#错误断连与重连)。

普通问题的等待与结算由 Host 管理：默认无限等待，用户可明确 skip；Space 仅展示
pending 并按 requestId 提交回答或 `{ kind: 'skip' }`。断连或刷新不能自行结算。
`unanswered` 工具结果区分用户 `skipped`、Host `timeout` 与非交互客户端
`non_interactive`；明确 Stop 才中断 Run，权限审批仍保留独立拒绝与超时策略。
非交互客户端用 `{ kind: 'skip', reason: 'non_interactive' }` 表达无法回答；
one-shot CLI 仅处理自己的 Run，MCP elicitation 无回答仍转换成协议 `cancel`。
完整规则见 [交互事实权威](CLIENT_CONTRACT.md#身份状态与事实权威)。

Main 可在 `ensureKodaXClient` 启动新 Host 时传 `userInputTimeoutMs`，默认 `0`
无限等待，正值为毫秒；连接已有 Host 不会热更新等待策略。UI 回调故障是工具
错误，不能显示成用户跳过。Stop 边界由 Host 固定，过期 Stop 不得阻塞其后的 Run；
部分交付的持久 Stop 仍阻止原成员及其子 Actor 自动恢复，原请求可继续核验并完成。

## 可信执行授权

`connectKodaXClient` / `ensureKodaXClient` 的可选 `authorizeExecution(request, services)` 只在可信 Main 进程执行。回调使用同一连接的 `services.credentials` 与 `services.hostTools` 注册现有 lease，为本次操作返回非秘密 `credential` / `hostTools` binding，也可仅返回下述 Workflow 上限。回调与凭据值不会作为产品输入发送到 Host。配置回调的连接要求 `productExecutionAuthorization:2`；旧 Host 明确拒绝，不能忽略 binding 或策略继续执行。

`kind` 为 `input`、`command`、`review`、`agents_lean`、`tool`、`workflow`、`agent_spawn`、`agent_followup` 或 `compaction`，`input` 是对应业务意图的独立快照。Main 根据自己的 Session 授权、Provider allowlist 和操作用途作决策。SDK 丢弃产品 payload 中的授权字段，再附加 Main 返回的 binding。拒绝应抛出错误；返回 `undefined` 明确选择原有无 binding 路径，不代表拒绝。

```ts
import { connectKodaXClient } from '@kodax-ai/kodax/client';
import type { RuntimeScopedCredentialRequest } from '@kodax-ai/kodax/runtime';

// Main owns these values/functions; Renderer cannot supply them.
declare const approvedSessions: ReadonlySet<string>;
declare const readAuthorizedKeychainSecret:
  (request: RuntimeScopedCredentialRequest) => Promise<string | undefined>;
let lease: Promise<{ readonly id: string }> | undefined;
const client = await connectKodaXClient({
  async authorizeExecution(request, services) {
    const sessionId = request.input.sessionId;
    if (!sessionId || !approvedSessions.has(sessionId)) throw new Error('Session is not authorized.');
    lease ??= services.credentials.registerScoped({ providers: ['anthropic'] }, readAuthorizedKeychainSecret);
    return { credential: { leaseId: (await lease).id, mode: 'scoped', providers: ['anthropic'] } };
  },
});
```

同一回调可用 `services.hostTools.register(descriptors, handlers)` 注册 Artifact/Office/Space Control 的不可变描述符，再返回 `hostTools: {leaseId}`。注册不构成 ambient 授权。broker 仍需核验 Host 提供的 Session、目标身份、Provider 与 purpose；工具 handler 使用 Host 提供的 sessionId/runId/invocationId。秘密只经既有专用反向桥供给单次 Provider 请求，不进入输入、历史、配置或事件。

| 入口 | 授权归属 |
| --- | --- |
| 普通输入、Skill、command、review、显式工具 | 实际创建的 Run；可信准备、hooks、模型与工具执行共享该 Run 的授权，保留该 Session 的 MCP/extension 配置 |
| 排队消费 | 接收时保存非秘密授权上下文，实际消费时绑定 Run；不同授权不合批，也不注入另一授权的活动 Run |
| steer | 目标 Run 原有授权；不同授权返回 conflict，不替换或扩大它 |
| redirect | 旧 Run 保持原授权，新排队意图带自身授权 |
| Workflow | credential/tool binding 要求明确 sessionId；仅设置 Workflow 策略时可由 Host 创建临时 Session。实际 Run 与既有派生 Actor/Workflow scope，子任务按现有规则收窄 Provider 权限 |
| manual compaction | 仅使用 scoped credential；Host 创建 `session.compact` operation 身份，工具 lease 不参与 |
| automatic compaction、fallback、classifier、sidecar | 使用现有 Run resolver，每次实际请求重新检查 Provider 与 purpose |

实际 Provider 请求的 purpose 表示请求用途；Workflow 子 Agent 的普通模型请求仍可为 primary，目标为带 parentRunId 的 actor_turn。不能仅从 purpose 推断它不属于 Workflow。撤销、到期、断连和 Host 替换遵循现有 lease 生命周期。授权失效后的排队消费不会借用别的 Run 的授权；Host 诊断报告消费失败，尚未创建 Run 的输入仍可保持 queued，Space 可明确撤回/重新提交，不能无限等待一个不存在的 Run。未知 Host Tool 副作用不自动重放。

独立 `agents.spawn/followup` 使用同一 Main 回调，连接要求 `productActorAuthorization:1`。新 native turn 必须使用 scoped credential；Host 为实际 Actor/turn 创建独立执行上下文及 Run，不借用父 Run 的授权。broker 的 target 为 `actor_turn`，Provider allowlist 与 purpose 逐请求检查。Main 可返回 `tools: ['read', 'space_read']` 作为额外工具上限：模型 schema、实际调用、Host Tool runtime 和后代均收窄，仍执行 Session 的权限、Shell 与管理员策略。根 Run 同样支持独立 `authorization.tools`，并与 profile 上限取交集；缺省不增加限制，空数组拒绝全部工具。

新 turn 的 followup 重新授权；正在执行的 turn 保留原授权，不能用 followup 替换其 credential。独立子树有自己的客户端归属，其他客户端停止根 Run 不取消该子树。External Actor 使用原有 executor/credentialRef，不能绑定 native Provider credential、Host Tool runtime 或 native tools ceiling。授权和 handler 闭包不持久化；Host 重启恢复既有中断/未知事实，新执行须重新授权，旧工具副作用不重放。

## Workflow 宿主能力与上限

公开补齐限定为 `RuntimeExecutionAuthorization.workflowHostPolicy?: KodaXClientWorkflowHostPolicy`，只包含 `maxAgents` 和 `tokenBudget`。Main 可以仅返回策略，无需为了设置上限注册 credential/tool lease。普通 Product 输入、排队消费和 Skill/command/review 派生 Run 均绑定同一策略；独立 Actor 准入不从父 Run 借用策略，不能把此字段作为其授权。手动 compaction 不执行 Workflow，策略不应用于 summarizer。

```ts
import { connectKodaXClient } from '@kodax-ai/kodax/client';

const client = await connectKodaXClient({
  async authorizeExecution(request) {
    if (['input', 'command', 'review', 'agents_lean', 'tool', 'workflow'].includes(request.kind)) {
      return { workflowHostPolicy: { maxAgents: 16, tokenBudget: 100_000 } };
    }
    return undefined;
  },
});
// Existing Host configuration, used by subsequent Product Runs.
await client.config.patch({ workflow: { maxConcurrency: 8 } });
```

策略为准入时复制的 Run 作用域数据，不修改 Session 或全局配置。队列捕获该策略；不同策略或 principal 不合并到同一 Run，steer 不能替换活动 Run 的策略。同一 inputId 的重试仍校验原始意图和策略身份。断连后已接受的执行保留其捕获值；Host 重启不会恢复策略闭包、排队工作或自动续跑。Space 的策略持久化和 Main 重新授权仍由 Space 管理。SDK 的输入类型不含此字段，运行时丢弃 Product payload 中伪造的授权/策略字段。

`maxAgents` 是每个 Workflow 的正整数生命周期上限，异步 spawn 前预留名额，已确认创建后才记录实际数量，拒绝的启动释放预留；并发请求不能一起越过上限。`tokenBudget` 是非负整数输出 token 预算；`0` 保留现有无预算限制语义，Manifest 的更小预算仍有效。已知 output=0 仍保留为 0；直连引擎各响应轮及 verification repair 各次执行均有完整用量时才发布聚合 output。缺失用量或没有 output 分量的旧 backend 保持原有 totalTokens 保守兜底。预算耗尽后拒绝新增工作，不保证在途 Provider 响应能被截断到精确 token 数。Manifest、Main 上限、现有并发配置和系统上限取约束交集。并发继续使用 `config.workflow.maxConcurrency`，在 Product Run 启动时捕获，不增加另一个可调并发字段。v2 没有 Main 授权回调，Host 配置 `config.workflow` 也收 `maxAgents` 和 `tokenBudget`（含义同上），同样在 Product Run 启动时捕获；Run 自带上限时取较小的，配置的 `tokenBudget: 0` 不会放宽 Run 自带的预算。

Product AMA 仅在已有显式 Workflow 意图门控下提供 `run_workflow`；普通输入不自动启动 Workflow，直连 `coding` Run 继续使用显式 `workflows.start`。运行目录采用 Host 现有 profile/project 路径，Space 消费公开的 `workflows.list().runDir` 等结果，不传旧的 `workflowRunsBaseDir`。本轮不开放 `selfManual`、`promptOverlay` 或任意 Run options。

## 客户端退出与恢复

Product 连接要求 `productExitControl:1`。`disconnect()` 释放连接；`host.shutdown()` 仍是空闲 Host 的普通退出请求。完整客户端退出使用以下公开接口：

```ts
const receipt = await client.lifecycle.requestExit({ requestId: 'space-exit-123', shutdownHost: true });
const current = await client.lifecycle.readExit(receipt.requestId);
const unfinished = await client.lifecycle.listPendingExits();
// Main 保存原 clientInfo.instanceId / instanceSecret；断连、原 Host 已退出时也可查询。
const recovered = await readKodaXClientExits({ homeDir, profile, clientInfo });
```

`readKodaXClientExits` 从 `/client` 导出，只读退出回执，不连接或启动 Host，不重放工作，也不清理 Space 资源。稳定 instanceId 和至少 32 字符的 instanceSecret 由 Main 持有；退出回执按该客户端身份隔离。断连后用同一身份重连可查询并重试清理。新的客户端实例使用新身份，保存旧身份供旧退出查询；已接受退出的身份不能在同一 Host 再接收新工作。

| 事实 | 含义 |
| --- | --- |
| `accepted: true` | 退出意图已持久化；不证明清理或进程退出 |
| `cleanup.state: pending` | 本客户端工作正在结算 |
| `cleanup.state: succeeded` | 本客户端队列撤回、Run/Actor/compaction 取消与受管 Shell 清理已确认 |
| `cleanup.state: unknown/failed` | executor 或清理证据未确认，或明确失败；保留 issues 与目标身份，不推断成功 |
| `host.state: protected` | 其他客户端或受管工作仍占用 Host，退出请求被保护策略拒绝 |
| `host.state: accepted` | Host 接受退出控制；实际进程退出仍未证明 |
| `host.state: succeeded` | 原 owner 的持久化清理成功记录、PID generation 和 Windows Job/supervisor 退出已核验 |
| `host.state: unknown/failed` | 缺少证据或实际清理失败；连接 EOF 不作为成功证据 |
| `recovery.state: ready` | 当前允许通过 SDK 启动或连接 Host；不表示旧执行结果已知 |
| `recovery.state: pending/blocked` | 不能解除启动门禁；按 nextAction 继续核验或处理失败 |

**退出恢复收敛（2026-10-26）**：`readExit`、`listPendingExits` 和离线
`readKodaXClientExits` 返回新的 `recovery` 评估，包含 `state`、`reason`、
`nextAction`、`checkedAt`。初始 accepted 回执及旧 Host 可以缺少该字段；缺失
不能当成 ready，应使用包含本修复的 SDK 离线核验。查询只读，不改写原回执，
不将 `Client memory work remains unconfirmed.`、unknown Run/Actor/operation
或旧失败自动改成执行成功。

Space 启动应检查 `recovery.state`，不再单凭 `cleanup.state !== 'succeeded'`
持续返回 `cleanup_unverified`。即使客户端清理回执仍为 unknown，只要原 Host
的精确 process-start identity、Windows Job supervisor identity、进程退出及
匹配的成功 shutdown outcome 均通过核验，就可返回 ready；原回执、issues 和
执行引用继续保留。原 Host 进程已退出后，只有仍存活的进程（`daemon_active`、
`containment_active`，含 Windows Job 中仍在运行的成员）继续阻塞并 `retry_verification`。
其余无法再改变的缺口——Host 资源清理失败或失败的 shutdown outcome（`cleanup_failed`）、
缺失 outcome（`outcome_missing`）、无 Job 托管（`containment_unavailable`）、缺少精确身份
（`owner_identity_unverified`）、回执自相矛盾（`owner_identity_mismatch`）——都返回
`ready` + `start_or_connect`，缺口写在 `reason` 与 `host.message` 中作为证据；只有
`host_shutdown_verified` 证明原退出成功。永久阻塞只会迫使用户手动删除记录，而新 Host
本来就由 profile 锁隔离。本客户端清理 `failed` 只在原 Host 仍存活时阻塞；原 Host 退出后，
Run、排队输入与 actor turn 已随进程结束，该失败只作为证据保留（Issue 424）。清理抛错记为 `unknown`，不写终态 `failed`，`shutdownHost` 请求照常发出。没有 shutdown 请求、同一原 Host 仍运行且本客户端清理已确认时，
也可返回 ready 供新客户端实例连接；这不是关闭其他客户端工作。

| `recovery.nextAction` | Space 下一步 |
| --- | --- |
| `start_or_connect` | 经 `ensureKodaXClient` 启动或连接；不直接生成/杀死 Host |
| `retry_exit` | 原 Host 仍持有精确身份时，用原客户端身份和同一 requestId/意图重试清理；protected 不强制停机 |
| `retry_verification` | 重读原回执，等待真实进程/Job 退出或迟到证据；不按重试次数放行 |
| `inspect_failure` | 展示 issues / host.message / reason，处理身份或资源问题；不删除记录、也不忽略检查 |

```ts
const exits = await readKodaXClientExits({ homeDir, profile, clientInfo: previousClientInfo });
const blocked = exits.filter(exit => exit.recovery?.state !== 'ready');
if (blocked.length > 0) {
  showExitRecovery(blocked); // Display reason/nextAction; do not start a replacement.
} else {
  client = await ensureKodaXClient({ homeDir, profile, clientInfo: newClientInfo });
}
```

`listPendingExits` 排除 recovery 为 ready 的旧回执；`readExit` 与离线查询仍能
读取完整历史。晚到的 durable 清理结果按精确 owner 重读，即使 updatedAt 相同
也不丢弃；读取期间 owner 改变则阻塞。普通 32 条 shutdown outcome 窗口不会
淘汰仍被退出回执引用的证据。替换 Host 上重提旧退出只重新核验，不改写旧记录、
不建立新 Host 的退出 fence，也不执行其 cleanup/stop。这里的修复在当前源码
工作树中，版本号本身不能证明已发布包包含该行为。
新的退出意图应生成新的 requestId；不能复用旧退出 ID 来关闭替换 Host。

取消只作用于本客户端的排队输入、Run、独立 Actor 子树、显式 compaction 与 SDK 托管的 Memory 后台工作；其他客户端的 Run、Actor 和队列继续运行。Actor 持久化 interrupted 与 executor 已结束分别判断；受管 Shell identity 保留至精确清理验证成功。回执返回 runIds、actorTurns、operationIds、withdrawnInputs 及 issues。

同一 requestId 与同一退出意图幂等；Host 存活时可再次提交以重试未确认清理或先前 protected 的退出。回执持久化在 Host profile，断连后清理继续；Host 重启时旧请求只查询旧 owner，不作用于替代 Host。旧 pending 在 owner 丢失后返回 unknown，不能永久显示仍在处理。`replacementRunning` 表示原 Host 已核验退出且替代 Host 运行。inline Host 或缺少平台精确进程/containment 证据时不承诺实际进程退出。关闭自身窗口、IPC、Office/Artifact 与其他 Space 资源由 Space 完成。

退出保护在 Host 的 draining 边界内按 principal 判断，只豁免退出方自己的连接；A 断连后仍在线的空闲 B 也会阻止 Host 退出。退出 fence 同时覆盖 `/runtime` 的 `runs.submitInput`：after_turn 的新 Run 登记和 interrupt 的实际入队都需再次校验。取消并行触发，不等待不合作 compaction 才取消其他工作；有限结算等待后保留 operationIds 和 unknown，之后可重查、重试。未证明 executor 结束时不填成功，也不强迫任意进程内 custom adapter 退出。

## 统计与执行事实

Product 连接要求 `productExecutionFacts:1`。权威统计来自 `statistics.read(sessionId)`、`statistics.readRequests(sessionId, {cursor, limit})` 和 `statistics.readTools(sessionId, {cursor, limit})`。事实在执行边界持久化，断连后继续采集；Host 重启保留累计值和稳定身份。旧 Session 采集前的用量不能补算，返回 `coverage: partial` 与 issues。coverage 表示采集边界是否完整；执行完成与用量完整性仍需查看逐请求 state/usage 和 requestsWithoutUsage。

| 接口内容 | 公开语义 |
| --- | --- |
| 累计 `usage` | 全部已观察请求的归一化 input/output/cache/thought 用量；按稳定 requestId 更新去重。total 是 input+output，thought/cache 是相关分量，不再次叠加。Rewind/compaction 不清零已消耗用量；Fork 的新 Session 记录自己的新请求。缺失 usage 不猜算，查看 requestsWithoutUsage |
| `physicalRequestCount` / `operationCount` | 实际可观察的 wire 请求与只能观察到的 adapter operation 分开计数；requestCount 是两者总数 |
| `contexts[]` | 各根/子 context 最近一次请求准备时的 pressure、tokenBreakdown、窗口/保留量、target、runtimeId、contextRevision（如有）及 revision。属于带时间的估算快照，空闲或重启后不代表新请求已重新计算 |
| 请求事实 | requestId、logicalRequestId、provider/model、attempt、purpose、Run/Actor turn/compaction target、state/usage。原生 HTTP adapter 的 fetch 边界包括 SDK 内部 retry；首个 wire 请求细化已记录的 pending operation，保持 ID |
| fallback | 非 streaming fallback 保留 purpose=fallback；跨 Provider 子任务 fallback 另带 route.chainId/attempt/fromProvider，credential purpose 保持实际用途。previousRequestId 与 fallback 标志用于归属，不能仅凭 Provider 名称推断 |
| 工具事实 | Host 为每次实际调用生成 id；toolId 是 Provider 来源身份，重复 toolId 不合并调用。prepared/executing/completed/not_executed/unknown、结构化结果及实际 sandbox observation 序列分别保留 |
| Sandbox | applied 含实际 backend；fallback 含实际 reason/执行策略；not_selected 表示未选。空序列表示 adapter 未报告，不从 permissionMode 推断 backend |

分页 cursor 绑定 Session 与记录种类，限定开始分页时的条目数量；记录可以继续更新，消费方按 ID/revision upsert，完成分页后重新读取获得新条目。Host 崩溃后未完成请求/工具在原 owner 被确认失效时转 unknown，不自动重试，不填造 usage 或成功结果。custom/CLI adapter 未暴露内部 wire 时明确使用 `boundary: provider_operation, dispatch: unknown`，并报告 partial；不会把一次调用冒充其内部物理请求。统计不提供货币价格账本，也不要求解析 costReport。

Actor 观测身份独立于 credential lease：普通 ambient 子 Actor 也带实际 actorPath/turnId，工具与预算保留子 turn。Sandbox observation 按原顺序转发。SDK invocation 的 executionId 贯穿 prepared、执行、结果、观察和 bridge target；并发重复 Provider toolId 不合并，结果与恢复附件各自关联。`contextRevision` 是进程内 context/compaction 快照版本，不是跨重启的 CAS token；持久化读取使用事实 revision。

执行中的 operation-only adapter 返回 partial。原生 HTTP adapter 的暂态带 `wireObservation: pending`，首个 fetch 同 ID 细化为 `observed`；它不会因为暂态永久污染 coverage。无物理观察能力的 operation 带 `unavailable`。异常或取消后的 usage 仅保存 adapter 实际返回且已归一化的值，缺失用量不推测。

## canonical 操作边界

`readHistory` 返回分页/正文读取身份 `revision`、canonical 存储身份 `sourceRevision`、`status: resolved|partial|ambiguous` 和原有有界 `issues`。可证明 canonical 位置的条目带 `historyBoundary: {entryId, sourceRevision}`；同一消息的显示块共享该边界。记录原样回传，不能从显示 item ID、search entryIndex 或正文推导。

当前 Product 连接要求 `productHistoryBoundaries:1`，使旧 Host 缺失质量字段或 Retry 边界支持时在连接阶段明确失败。

| 动作 | 公共输入 |
| --- | --- |
| Fork | `forkSession(sessionId, {historyBoundary: item.historyBoundary})`，包含边界消息 |
| Retry | `forkSession(sessionId, {historyBoundary: userItem.historyBoundary, before: true})`，在查询前派生，再用新 inputId 提交原查询 |
| Rewind | `rewindSession(sessionId, {historyBoundary: item.historyBoundary, expectedHead})`，expectedHead 来自所见 lineage |

Retry 包括第一条查询之前的空历史；`before` 需要 canonical boundary。长查询须通过 `readHistoryEntry` 补读正文。Fork/Retry 不改变源 Session；这些动作都不回滚文件副作用。sourceRevision 失效返回 `resync_required`，head 变化返回 conflict；刷新后重新选择，不自动扩大选择范围。partial/ambiguous 不表示已浏览完整历史，也不保证每条记录都有可操作边界。

## 宿主配置与支持范围

| Space 能力 | 当前公开接入与限制 |
| --- | --- |
| 手册/可信系统指令 | Host 安装的 extension `provider:before` hook 用 `replaceSystemPrompt` 合并可信手册，随 Host integrations 生命周期加载。低层显式 Run 保留 `context.systemPromptOverride`（直连引擎）/`agentProfile.instructions`（AMA）；产品输入不开放任意 prompt/context。共享 Host hook 的适用范围由可信宿主策略选择。 |
| Shell | 可信 `/runtime` 的 Session `shellExecution` 设置，采用现有规范化 Shell contract 与 revision CAS；Product settings 只暴露已列出的业务选择。 |
| 工具/执行策略 | permissionMode、Plan 与审批经 `/client`；Host `execPolicy.adminRules/trustedProjectRoots`、`autoReview` 在 owner 启动时注入，附着已有 Host不覆盖它。Skill/command 的 allowedTools、hooks 来自可信注册来源（allowedTools 只参与策略身份，不限制工具）；Host Tool 描述符仅在绑定 Run 中提供。 |
| 结构化图片附件 | `view.items` / `readHistory().items[].attachments` 暴露用户/工具图片的 path、mediaType，用户观测可附 observationId、width、height、sha256。`readItem(sessionId, itemId, {part:'attachment', attachmentIndex, attachmentOffset, expectedImageSha256})` 从该 Host 项读取 PNG/JPEG/WebP/GIF，返回 `image` 实际 mediaType、字节 chunk（base64）、SHA256、宽高、总字节数与 nextOffset；每块最多512KiB、整图最多10MiB。只接受项身份/附件索引，不接受客户端路径；旧文本 offset 仍按 UTF-16。原始 picker source/name、file/video/native Office 对象不在此接口中。 |
| 详细统计 | 使用上述 statistics 结构化事实。view.activity.usage 保留最新活动展示语义；SDK 不提供货币价格账本。 |
| 退出/崩溃恢复 | 使用上述 lifecycle 与离线回执查询；SDK 结算自身受管工作，Space 管理自身资源。Host 重启不自动续跑队列、Provider 或未知工具调用。 |

回归入口：

```text
npx vitest run src/sdk-client.host-authorization.test.ts src/sdk-client.exit.test.ts src/sdk-client.statistics.test.ts src/sdk-client.derive.test.ts src/execution-facts.test.ts src/runtime-daemon/client-lifecycle.test.ts packages/coding/src/agent-runtime/__contract-tests__/cap-024-tool-dispatch.contract.test.ts
npx vitest run src/sdk-client.workflow-policy.test.ts packages/agent/src/workflow/runtime.test.ts packages/coding/src/workflows/agent-adapter.test.ts packages/coding/src/agent-runtime/run-substrate.capacity-accounting.test.ts
node --test tests/bundled-product-exit.test.mjs
```

这些测试覆盖真实 Host 上的 credential/tool bridge、排队授权隔离、steer 拒绝授权替换、Skill/command/review/Workflow/compaction、伪造 payload、撤销、canonical Fork/Retry/Rewind 与历史图片引用。退出专项覆盖已退出身份的 after_turn/interrupt 拒绝、异步准入竞态、不响应 abort 的 compaction 与其他任务并行取消；统计专项覆盖普通 ambient 子 Actor 归属、子工具 Sandbox 转发、重复 toolId 的执行/结果/附件隔离、bridge 目标身份，以及运行中的 operation-only adapter 质量。bundle 退出专项已纳入 `test:bundle`。其他现有 Provider/用途/生命周期边界仍由既有 Runtime 和反向桥回归验证。

`packages/coding/src/child-executor.test.ts` 另行验证 Actor/specialist 工具上限、只读子任务，以及 digest/structured-output repair 的无工具边界；Host Tool lease 不绕过这些限制。

本轮验收需同时包含独立 Actor 工具上限/客户端归属、显式 compaction 取消、累计用量、物理 retry、重复工具来源 ID、事实恢复，以及 bundle 的真实 daemon 退出与替代 Host 保护。构建和类型消费者检查不能由仅运行源码测试替代。尚未发布 npm 包。

事实存储、退出控制、客户端工作归属和 Provider observation 模块的 scoped coverage：语句 92.3%、分支 85.43%、函数 94.8%、行 95.93%；不是全仓覆盖率声明。

2026-10-09 本轮本地验收：关联回归 97 文件、977 测试通过；最终增量专项 7 文件、31 测试，以及工具分发合同 12 测试通过。bundle 的 2 项真实 daemon 测试验证立即断连后的空闲 peer 保护、精确进程退出及替代 Host 保护。packages、SDK bundle、声明构建、源码/测试类型检查，以及不加载 Node ambient types 的 Product Client 类型消费者均通过。Standards / Spec 最终复核无明确残余。未全量复跑仓库全部测试，未发布 npm，Space 安装包尚未更新。

2026-10-10 Workflow 补齐本地验收：关联回归 110 文件、1,349 测试通过；最终 scoped coverage 6 文件、171 测试通过，覆盖 Workflow runtime 与 Coding backend 两个模块，语句 88.39%、分支 74.56%、函数 89.24%、行 90.04%（不是全仓覆盖率）。真实 Host 专项包括 Product AMA Workflow 可用性、Main 上限、并发名额竞态、零输出预算、临时 Session、非法策略、现有并发配置、队列捕获/去重/steer 隔离、伪造 payload、跨客户端隔离和 Skill/command/review 准备。repair 混合已知/未知输出与直连引擎多轮缺失用量另有 RED→GREEN 回归。bundle 的 2 项真实 daemon 退出测试、packages/bundle/14 个 SDK 声明入口构建、源码/测试类型检查及无 Node ambient types 的 Product Client 消费者检查均通过。Standards：0 项明确残余；Spec：0 项明确残余。未全量复跑仓库全部测试，未发布 npm，Space 安装包尚未更新。

## 结果评审接缝（2026-10-11）

视觉评审复用当前 Run 的 tools、图片输入、artifact refs 和普通子 Actor；不新增独立 Client agent、quality API 或完成证书。静态、分页、交互和时序对象均按实际证据检查，缺少 renderer/vision 或未覆盖部分必须说明未验证。Goal 工具只更新 Host 原子 lineage；客户端继续通过 readGoal 和 view 读取。旧 verifier 实时事件及日志配置已退役，历史读取保留，详见 SDK_MIGRATION。

## Artifact SDK 接入（2026-10-18 单包分发修订）

仅安装和发布 `@kodax-ai/kodax`。Artifact 保留私有源码 workspace，经主包的
`/artifacts`、`/artifacts/client`、`/artifacts/runtime`、`/artifacts/kodax`
交付，不再安装或发布 `@kodax-ai/artifacts`。这次改变分发方式，原有九项操作和
唯一 `ArtifactExecutionPort` 保持，执行继续归同一 Host。

### Space 安装与启用

1. 在 KodaX 仓库安装依赖后执行 `node scripts/release.mjs --pack-only`，构建并审计
   主包 `kodax-ai-kodax-0.7.97-alpha.7.tgz`。本机打包只包含本机 native authority，
   保持 private，仅供本地安装；正式主包仍采用既有跨平台 CI 产物。
2. 在 Space 依赖目录执行 `npm install /absolute/path/to/kodax-ai-kodax-0.7.97-alpha.7.tgz`。
   Windows 含空格路径加引号，tarball 纳入可复现的依赖交付位置。已有 registry alpha.7
   不含本次新出口；未来发布包含本次改动的新版本后，正常升级这一个主包即可。
3. 在现有可信 Node Host 的扩展目录注册 adapter，例如
   `<Host homeDir>/.kodax/extensions/artifacts.mjs`。该目录必须能解析 Space 使用的
   同一主包；用户 home 下的扩展不会自动解析应用私有 node_modules，可沿用已有扩展
   依赖布局或使用从已安装 subpath 解析出的绝对 file URL，不引用源码仓库路径。

```js
import { registerArtifactTools } from '@kodax-ai/kodax/artifacts/kodax';
import { executeManagedProcess } from '@kodax-ai/kodax/coding';

export default api => registerArtifactTools(api, {
  execute: executeManagedProcess,
  nodeExecutable: process.execPath, // 在 Node Host 求值，不能使用 Electron 可执行文件。
});
```

扩展由既有 Host 启动生命周期加载。Space 使用相同 home/profile，已运行且尚未加载
该扩展的 Host 需按正常安全退出/启动流程更新。`client.catalog.extensions()` 可检查
加载错误。安装不自动注册工具、重启 Host 或准备 Chromium；模型自动审查仍需实际
工具暴露与 Provider 的图片输入能力。

Main 在已有 Client/Session 上绑定 SDK，Renderer 经现有 IPC 消费结果：

```ts
import { createArtifactSdk } from '@kodax-ai/kodax/artifacts';
import { createKodaXArtifactHostPort } from '@kodax-ai/kodax/artifacts/client';

// host 是 connectKodaXHost 得到的 v2 客户端；v1 的 createKodaXArtifactPort 已在 v0.8.0-alpha.1 移除。
const sdk = createArtifactSdk(createKodaXArtifactHostPort(host, sessionId));
const capabilities = await sdk.capabilities();
// 浏览器后端缺运行时，则在正常授权下显式 await sdk.prepare()。
const rendered = await sdk.render({ path: 'report.pdf', pages: [1] });
if (rendered.evidence) {
  const image = await sdk.readEvidence({
    source: rendered.evidence.source, raster: rendered.evidence.evidence[0]!,
  });
  // 经既有 IPC/图片通道消费 image；Renderer 不读取 Host 文件路径。
}
```

保留完整 `dist/artifacts/` 树、renderer/PDF worker 依赖与真实 Node 可执行文件；
Electron 使用 ASAR 时，worker 和其运行资源需解包为实际文件。主包安装体积会增加，
核心启动和正常连接不加载渲染依赖。PNG 整图不需要浏览器，其它浏览器后端通过
`prepare` 或可信 Host 配置的兼容 Chromium 准备，权限和沙箱机制保持。

### 实现、发布和验收状态

| 内容 | 状态 |
| --- | --- |
| FEATURE_301 分发设计 | 已修订为一个 npm 主包，源码 workspace 私有，旧独立发包计划撤回 |
| 构建/打包/发布 | 既有主包 build、pack、CI checksum 和单次 publish 路径包含 Artifact；不存在第二份发布物 |
| 文件渲染和取证 | 支持矩阵沿用现有实现；本地门禁检查四入口、资源、worker、PNG、纯类型消费，并可用显式 Chromium 验证 PPTX/PDF/DOCX |
| npm 与 Space 部署 | 新出口尚未发布；Space 应先装本地主包 tarball 或等待新版本，应用打包和实际启用尚未在本次执行 |
| 原有能力边界 | DOCX Word/WPS 保真、未提供的实时表面后端与完整自然任务修复/复查/交付闭环仍未验证 |

本地验证：`node --test tests/packed-artifacts.test.mjs tests/bundled-artifacts.test.mjs`；
浏览器验证先设置 `KODAX_ARTIFACT_TEST_BROWSER`。单包审计、发布与版本状态详见
[Artifact SDK](ARTIFACT_SDK.md#delivery-status-and-installation-2026-10-18)。

共享执行仍沿 `runs.startTool/await/stop`，PNG 经对应工具项和 `sessions.readItem`
附件字节块返回，不能在 UI 读 Host 路径或另起私有 renderer。取消只停止已接纳 Run 并
等待结算，断连/busy/unknown 不透明重放。取证 `ready` 与 Run 终态均不认证视觉质量，
视觉判断、修复与最终交付继续由现有 Agent 完成。原有模型观察与缺口见
[E2E 范围](test-guides/FEATURE_301_v0.7.97_TEST_GUIDE.md#natural-task-observations-2026-10-13)。


## FEATURE_302：共享凭证与 Space 迁移验收（2026-10-31，随 v0.7.97-alpha.12 发布）

Space 独立实现提交 `065cc39c` 复用实际 Runtime 配置根的 auth.json；同根 CLI 共享，
不同根隔离。Provider Key 与 OAuth/client-secret 在不同 namespace/精确绑定内，
Renderer 仅收到状态和revision，不读回秘密。Provider 更新用显示时的 revision，
条件冲突不现场补新版本；别名/配置提交有同路由证明、Core锁与原子写保护。

以上是 E/F/G 历史基线；账号来源以 T12-H（Space `437cac7d`）为准：同文件不代表
自动共享账号，旧 Space Key 自动迁到私有作用域且保留原副本。legacy/env/shared
首次来源须持久固定；env 消失、旧库故障、墓碑或连接变更不能悄悄采用 CLI 另一账号。
只有明确发布/采用操作改变共享选择。迁移、OAuth 切换和恢复保持连接 proof/epoch/owner
检查，失败不生成替代身份。完整来源规则见
[账号保持与升级验收](test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md#t12-h-upgrade-compatibility-acceptance--2026-10-31)。

可信 Main 保留现有 lease/session/provider/purpose 与物理 connectionFingerprint 校验，
按请求读取保存值，再使用批准的外部 env 或声明的 OAuth/cloud 身份。撤销先本地 fence，
Host 重启后重新绑定 authority；不把新 provider 接入变为更宽的工具或凭证授权。
OAuth/client identity 的存储变更不修改身份协议；active、retired、exitRecovery 原值迁移，
失败不轮换身份，Partner 其他 keychain 账户保留。原生高级连接经 SDK/CLI/config 设置，
原 Provider 表单维持支持的 OpenAI/Anthropic 编辑范围。

完整Space测试、实际第二Node进程及Windows隔离桌面Electron IPC通过；源码构建和
开发链接不代表正式安装包。先发布/锁定匹配SDK字节，再走现有生产包门禁。
[两仓最终证据与范围](test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md#t12-efg-final-offline-acceptance-2026-10-31)。

T12-I 在独立 Root 分支整合另一线程已提交的 `0fa38e5b2`，保留真实 Host 工具目录、
执行 profile、恢复上限、view close drain 和 Windows 回收契约。授权服务新方法
`createExecutionProfile` 由 Product Client 提供；需执行 profile 的 Main 必须使用实际
Session Host 目录求值。现有 Space 私有授权函数只消费 credentials，其类型准确声明
这一窄依赖，未伪造新方法，也未完成另一线程负责的 persona/Partner/profile 产品迁移。
Space 接手时同时携带 H/I 提交、保留来源选择测试；不要用旧的“共享文件优先”策略覆盖它们。

T12-J 已将这些 Root 接缝与另一线程 `a9587af7e` 的 MCP/Skill 修复整合到本地 `KodaX`
主分支，并同步设计子仓。Root 的合并后验收另记 FEATURE_302 测试指南 J 节；I 中的
Space 计数仍是该独立检查点的历史证据。本轮 Space 产品代码继续保留在 `da531f0a`，
由负责线程接手后续合入、persona/Partner/profile 和生产打包，未推送或发布。

## Issue 376 最新接手说明（2026-11-01，随 v0.7.97-alpha.12 发布）

Root 本轮修复已提交到本地 `KodaX`：`eb7d1a3bcb1426c8971437077201dc97b0ee7c95`
（起点 `3cd3e5af`），设计子仓仍为 `8574086208d6b5cc6ff6599c825fe88d986c4dd0`；
Space 仍保留独立 `da531f0a`，本轮未改 Space、未推送或发布。接手时先锁定包含本轮
修复的 SDK 字节，再走真实产品包验收：旧 key/配置/env 来源固定与墓碑规则不变；
OAuth 通过既有 broker 协商请求凭证 v1，刷新同一账号的被拒代次，不重放失败 POST，
Renderer 仍只拿状态；不要直接转发或持久化封装凭证。云稳定 replay 身份只能由可信
Main 验证 principal 后提供，不能以 profile 或未签名 claim 代替证明。保留 assistant
的 `nativeHistory` 增量片段及完整 canonical 内容，验证跨 JSON/分支/恢复时的图片、
thinking、动态工具、effort 与 cache；旧回调仍兼容，但没有新协商能力的回调不承诺稳定
刷新身份。统计 cursor 失效返回 conflict 时，从第一页重新同步并按 ID/revision upsert。
损坏账本/Extension/A2A 与未知锁的显式修复只在可信 Main/本地 CLI 执行：保留原件和
receipt/fence，实际核对外部效果后独立确认，不能由 UI 自动勾选“已核对”。旧非协作
writer 必须停止升级。继续保留账号来源选择、换号/撤销、活跃任务与退出/冷 Host 恢复
门禁，并合并原负责线程的 persona/Partner/profile 工作。全局工具输出自动 GC 尚是
独立能力，需要先闭合 Root/Space 与附件/分支引用；本轮保留旧原件，没有按 TTL 删除。
Root 离线 E2E 不代替真实 OAuth/云账号、Claude 签名缓存或 Space 成品验收；完整范围见
[SDK 迁移说明](SDK_MIGRATION.md)。

能力目录显示也须保留账号边界：不将某个 scope 的拒绝全局套给其他账号。主动 probe
继续对候选发出有界真实请求；普通生成才沿用 scoped 拒绝缓存。UI 展示请求/实际 effort
并保留用户默认值，不能为修复显示而扩大授权、发额外探测或偷偷换来源。

Root 最终安装包 E2E 98/98、Ink/Classic/流式历史 PTY 53/53、历史所有者切换 3/3、
真实 alpha.11 活跃 Host 升级 1/1 及 Windows 独立二进制通过。源码全量扫描的两处
失败和完整文件复测均保留记录，当前去重汇总为 19,188 通过、87 条件跳过、0 TODO，
不是一次全绿的冻结全套运行。交接时保留这个证据区别，并在 Space 锁定实际 SDK
字节后重跑产品侧账号来源、刷新/撤销、恢复、动态工具与原生历史链路。详见
[本轮最终验收](test-guides/ISSUE_376_v0.7.97_REGRESSION_GUIDE.md#final-local-acceptance-for-the-remaining-seams)。

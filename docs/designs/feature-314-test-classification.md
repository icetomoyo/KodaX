# FEATURE_314 T14 测试归类清单

经 v1 驱动 KodaX 的测试文件逐个归类，作为 T15 删除 v1 前的依据。删除时按这份清单处理，保证"删除且无替代"的引擎或产品行为测试为零。T15 完成后这份记录按设计记录生命周期收尾删除。

范围：112 个测试文件和 2 个测试辅助文件。先用 grep 找出所有碰到 v1 分发器、v1 客户端、v1 产品客户端（`connectKodaXClient` / `ensureKodaXClient`）、daemon 模式运行时、v1 schema 的文件，再逐个读。

## 类别

- **V1_WIRE**：测 v1 线路、schema、v1 客户端或 v1 产品客户端自身的机制。随 v1 删除，不需要替代。
- **ENGINE**：行为属于引擎，v1 只是测试到达引擎的路。改为直接驱动引擎（`createKodaXHostRuntime`，或 `tests/runtime-fixture.ts` 的非 daemon 模式）。
- **PRODUCT**：客户端跨过 Host 边界看到的行为。改为经内存传输的 v2 客户端（`createKodaXHost().connect()`）；需要真实进程或 socket 时用 `startRuntimeDaemonHost` 加 `connectHostRpc`，或 `tests/sdk-contract-host.fixture.ts`。需要注入或 mock 运行时的，用 `host-rpc.test.ts` 里的对端 harness。
- **COVERED**：同一行为、同一边界情况已经有 v2 或引擎测试。删除时再核对一次引用的测试。
- **V2_GAP**：今天无法经 v2 表达。见下节。
- **NOT_V1**：grep 误报，不经过 v1。

## 汇总

各组计数单位不同（有的按测试，有的按表格行），合计约数：V1_WIRE 约 225，PRODUCT 约 200，ENGINE 约 115，COVERED 约 75，V2_GAP 23 行（去重后见下节），其余为 NOT_V1。`src/sdk-runtime.test.ts` 的 354 个测试里只有 35 个经过 v1。

迁移工作量：ENGINE 多数是机械替换（产品客户端的调用一对一落在引擎上，例如 `sessions.observe` 换成 `runtime.sessions.observeView`）。PRODUCT 多数要按 v2 视图和结果重写断言。工作量大的几项：`sdk-client.repl-activity`（v2 REPL 测试没有覆盖活动渲染、/load、/tree、/rewind、/fork、/recover、Ctrl-C 停止）、`sdk-client.output-ownership`、`tests/sdk-input-recovery.e2e`（丢帧代理要改成 v2）、`tests/sdk-input-main.fixture.ts`、daemon-smoke 的两个空闲退出测试（v2 启动器固定 30 秒）。

## v2 缺口（owner 2026-12-02 已决定）

删除 v1 之后，下面这些行为没有任何客户端能到达。

**补进 v2**（引擎已有，v2 在边界丢掉了）：

2. 任务结果：v2 视图和历史条目没有 `taskResult`。**已补（T14）**：v2 条目加了 `task {source, status, taskId?, runId?, title?}`，报告正文仍是 `text`；REPL 的 v2 平面把它还原成 `taskResult`，restore-history 仍不把报告和同文本的提示合并。结果文件路径没有带出：Space 读 Workflow 结果用 `workflow.get` 的 `result`。`sdk-client.task-results`、`tests/sdk-workflow-final.e2e`（×5）迁到 v2 时断言 `task`。
3. 离线读退出回执：`readKodaXClientExits` 不连 Host，已经从 `@kodax-ai/kodax/client` 导出，Space 在用。不是协议缺口：T15 删 `src/sdk-client.ts` 的 v1 部分时保留它（可挪到单独模块）。`sdk-client.crash`、`sdk-client.exit` 改为直接测它。

**不需要协议改动**：

- Run 失败的上下文超限事实（`failure.contextOverflow`，`sdk-runtime.test.ts` "preserves {exact,lower_bound,unknown} capacity rejection facts"）。真实 Host 里 provider 的上下文超限会先压缩重试，再让 Run 进入 `waiting: {kind: context}` 等人处理，不会以失败结束；只有把 `runManagedTask` 整个 mock 掉的测试才走到失败。Space 和 REPL 都不读这个字段。改为引擎测试，v2 不加字段。
- 单个 Run 的 Workflow 上限（v1 `authorizeExecution` → `workflowHostPolicy {maxAgents, tokenBudget}`，`sdk-client.workflow-policy`）。Space 的值来自应用级设置，每个 Run 都一样，v2 Host 配置的 `config.workflow` 已有 `maxAgents` 和 `tokenBudget`（取较小值，0 不限）。Space 像同步 `maxConcurrency` 那样用 `config.update` 写入即可，`runtime-host-adapter.ts` 的 TODO 由 Space 线程处理。测试归为引擎测试：Host 配置的上限约束 Workflow。

**随 v1 退役**：

4. Host 进程死亡后续跑同一个专用 Actor 回合：退役（ADR-095，已在 T14 落地）。没有客户端用过，Space 也没有。重启后只有 `run.recover` 续跑检查点；客户端启动的 Actor 回合、它的嵌套子回合和 Actor Run 以 `interrupted` 结束，`workflows.start` 启动的 Workflow 及其叶子同样结束。引擎的 followup 恢复分支、`resumeCheckpoint` 选项与透传、`actorCheckpointRecovery` 能力、独立 Actor 和子回合的恢复文件都已删除。测试已改成断言 `interrupted`（`sdk-runtime.generation-actors`、`actor-races`、`actor-work-mode`、`actor-exceptions`、`tests/sdk-client-contract.e2e`），`sdk-contract-regressions` 和 `client-runtime-adapter.recovery` 里的透传测试已删。F323 不再需要那条"不起第二个执行者"的测试。
5. 新 Host 的可信 owner 策略 `execPolicy`（adminRules、trustedProjectRoots）和 `autoReview`（administratorPolicy、modelGuidance）。没有调用方。管理员命令规则改写进 Host 配置目录的 `exec-policy.jsonc`（Agent 写不了，最严格的规则胜出）。信任哪个仓库的策略文件应由用户决定，留给按仓库根目录的项目信任。T15 删代码时同步改文档：`docs/ADR.md:453` 那条改为撤回，`docs/DD.md:770` 一段、`docs/SDK_MIGRATION.md:981` 一行删掉，`public_docs/configuration/config-files*.md` 的 `trustedProjectRoots` 一句改成"只有诊断 CLI 加 `--trust-project-policy` 才读仓库策略文件"。
6. 单个 Run 收窄工具：没有调用方，Session 级 `policy.tools` 已覆盖。已核对：权限检查在调用时读当前注册的元数据（`isToolPlanModeAllowed` 走 `getActiveToolRegistration`），重新注册成 `mutates-fs` 的同名工具按新元数据由权限模式决定，不靠 Run 授权时的快照。`tests/sdk-profile-contract.e2e`。
7. 客户端要求工作模式 `requiredWorkMode` / `execution_mode_mismatch`：和 v2 设计不一致，工作模式是 Host 与 Session 的设置。旧落盘记录带这个字段时照样能读，忽略它。`tests/sdk-work-mode-authorization.e2e`（×5）。
8. 旧记忆控制器（remember、listRefs、readRef、forgetRef、rebuild、ensureOpenTarget、inbox 和 proposals）：新模型的 `memory.*` 已覆盖对应的检查。它和 F309 / Issue 411 一起定，Space 仍在用它。v2 REPL 已经不提供 `/memory` 的这个平面。
9. 自动模式统计 `getAutoModeStats`，以及 compact 不做时的原因字段：没有 v2 消费者。

**已在 T14 修复**：

- `ensureKodaXHostClient` 缺 `userInputTimeoutMs`（v1 `ensureKodaXClient` 有，CLIENT_CONTRACT 有记载）。已补上，并加了测试。
- 启动器在停止旧 Host 前没有重新核对安装是否被更新（v1 有这条规则）。已补上，并加了测试。

**已核对，不是缺口**：

- 排在"持久性未知"的 Actor Run 后面的回合后输入：这是 v1 可信接口 `run.input.submit`（`afterRunId`）的守卫，随 v1 退役。v2 的 `after_turn` 进 Session 队列，不需要指定 Run；队列里的输入等修复解除 Session 隔离后再执行，引擎测试 `sdk-runtime.actor-stop-late-commit` "starts a continuation queued behind Actor repair…" 已覆盖。
- `host.preflight.clients` 没有 instanceId 和连接 id：客户端只用它判断能否安全停 Host，数量就够。相关测试断言数量。
- v2 视图条目没有 `inputId`、`afterInputId`、`outputId`、`outputState`、`tool.assistantOutputId`：没有 v2 消费者需要它们，这些断言改为引擎测试。

## T14 结果

迁移已完成。ENGINE 改为直接驱动引擎，PRODUCT 改为 v2 客户端（内存 `createKodaXHost().connect()`，或 `startRuntimeDaemonHost` 加 `connectTestHost`），COVERED 删除前逐条核对了引用的测试。三个 typecheck 都无错误。

迁移中发现并修复的生产问题：

- `host-launcher.ts` 停旧 Host 时 `host.stop` 没带 `requestId`，真 Host 回 `invalid_params`，"先停旧 Host 再替换"这一步实际走不通。已修；`host-launcher.test` 的假 Host 改为按真实契约校验参数。
- 老会话（消息没有 input/answer id）在 v2 视图里的条目，`history.resolveTurn` 回 `unproven_source`。已改为按 Host 记录的 boundary 找唯一的保存条目（`history-turn.ts`）。
- v2 REPL 看不到模型启动的 Workflow 的实时进度：v2 activity 不带 workflow。REPL 平面盯 view 里的 Workflow 摘要，变化时读 `workflow.get`，放进当前 Run 的 activity；不改协议（`repl-host/plane.ts`）。
- Windows native 沙箱跑完的 bash 命令留下子进程登记记录：沙箱 cleanup 已证明 Job 排空，登记表不知道，in-process Host 的 `close()` 因"无法确认进程树"失败。模型 bash 和 Skill 动态命令都会触发，主线同样有。已修：native-job 沙箱 cleanup 成功后标记该子进程的进程树已确认（`markChildProcessTreeCleanupVerified`）。

留给 T15 随 v1 删除的测试：`server.test.ts` 的 38 个 V1_WIRE 测试；`sdk-client.domains.test.ts` 的 3 个（getAutoModeStats、compact 不做时的原因、旧记忆控制器）；`sdk-client.workflow-policy.test.ts` 经 `workflowHostPolicy` 的 11 个；`tests/sdk-profile-contract.e2e` 的单个 Run 收窄 1 个；`manager.test.ts` "shares attached shutdown…"（T15 同时删 `RuntimeDaemonLease.transport` 和 attached lease 的 `shutdown()`，生产只调 `close()`）；`sdk-runtime` "bootstraps trusted daemon policy…"；`src/sdk-client.agents.test.ts`（V1_WIRE，测 `toKodaXProductClient` 投影）。`src/sdk-client.exit-recovery.test.ts` 测 `readKodaXClientExits`，保留。

迁移带来的有意行为变化：`/tree` 找不到条目时提示 "Tree entry not found"；`after_turn` 输入并入它所跟的那一轮的 Run；完成的回合不带 `lastText`；`actor_settlement_not_persisted` 从 `conflict` 变为 `invalid_state`；超长 client info 由截断改为 `invalid_params`。

还开着的缺口（不阻塞 T15）：

- 启动器握手期间取消不生效（`HostRpcClientOptions` 没有 signal），发现到 ensureHost 之间不核对截止时间。
- `runtime.daemon.storage-owner` 诊断只在 v1 路径发出。
- 取消 `host.preflight` 不会停掉引擎扫描（`management.inspect()` 不传 signal）。
- 历史条目 id 和 blobId 在 Host 重启后会变。
- `skill.list` 没有 `userInvocableOnly`。
- 引擎 `observeView` 回调类型没有 `epoch`，`host-rpc.ts` 靠强转读。
- 已有风险（主线同样）：输入启动的 Run id 有 68 个字符，Workflow worktree 放在 Run 目录下，Windows 上很深的 home 会超出 Git 的路径长度。

## T14 扩展：bundled 测试、发布门禁、daemon 模式（2026-12-03）

原清单漏了跑在 `dist/` 上的测试、发布门禁和 daemon 模式的夹具，补做如下。CLI 和 REPL 走的产品路径改为 v2，或加了 v2 的同名测试；Space 今天仍走的 v1 路径保留原测试，标 `// V1_WIRE: deleted with v1 at T15 (FEATURE_314).`。

- bundled：`daemon-maintenance`、`daemon-help`、`shared-host-recovery` 改为 v2；`daemon-compaction`、`memory-review-shutdown`、`historical-host-upgrade`、`shared-profile-recovery`、`startup-recovery`、`cli-host-recovery`、`oauth-recovery`、`session-crash-recovery`、`product-exit`、`mcp-output-recovery`、`artifacts` 保留 v1 一份并加 v2 一份；`skills` 的共享 Host 目录测试改为 v2（v2 没有 agentMode，ama 一支去掉）。
- 发布门禁：`release-work-modes` 改为 v2；`packed-artifacts`、`host-build-acceptance` 加 v2 检查；`tests/fixtures/product-client-types/consumer.ts` 加 v2 导出的类型检查，v1 部分 T15 删。
- daemon 模式夹具：`repl-fixture-daemon`、`windows-daemon-handoff`、`scripts/test-electron-daemon-smoke.mjs` 的 v1 部分标 V1_WIRE；electron 夹具 `main.cjs` 像 Space 一样经 v1 `ensureKodaXRuntime` 嵌入，T15 改为 v2（`host.preflight` 的 `clients` 计数、`host.stop`）。
- `src/kodax_cli.run-options.test.ts` 删除（测的是已不存在的 v1 CLI 选项）；`src/cli-client-plane.ts` 删掉无人调用的 `createCliSessionCommands` / `createCliWorkflowControl`；队列图片回收的测试移到 `src/repl-host/plane.test.ts`，对真 Host 跑。

迁移中发现并修复的生产问题：Issue 464（next-dev 的 `build:dts` 失败）、465（CLI 启动的 Host 无人观察也写启动进度）、466（解不开的图片答 `internal`）、467（借出的 key 上压缩被拒答 `internal`）、468（Script 执行器不可用答 `internal`）。

T15 随 v1 删除的测试（追加）：上面各文件里标 V1_WIRE 的测试；`tests/sdk-work-mode-recovery.e2e` 的 3 个（见逐文件清单，改为一个旧记录照读、忽略 `requiredWorkMode` 的测试）；`tests/runtime-public-entry` 的 "exposes the v1 connections"。

还开着的缺口（不阻塞 T15）：

- v2 没有公开的凭据绑定：`createProviderCredentialAuthorizer` 接不到 v2 租约上，`src/host-credentials.ts` 的 `createHostCredentialService` 没有导出。oauth 测试内联了一份。Space 在 T15 要用。
- 显式 Skill 没有 v2 的 prepare 步骤（v1 `invocations.prepareSkill`）。v2 由 `input.submit` 文本里的 `/name` 展开加 `skill.get` 覆盖，暂不加方法。
- 没有公开的"只连接、不启动"本地 v2 客户端；v2 没有单次压缩请求的耗时。
- `config.json` 的 `autoMode.classifierModel` 到不了 v2 Host（T39 之后 REPL 不再推送，Host 的 Session 默认值只认平铺键）。待 owner 决定。
- SDK 启动的 Host 没有 provider 时答 `internal`（`ensureKodaXHostClient` 没有 `defaultProvider`）。
- REPL 权限模式的串行写入没有 v2 测试（TUI v2 的范围）。
- `host-build-acceptance` 的 `alive()` 在 Windows 上可能因 PID 复用误判。
- `KODAX_HOME` 不是规范 home 时，daemon 文件在 `<home>/runtime/daemon`，Run 状态在 `<home>/.kodax/runtime/profiles`（`host-serve.ts` "keeps its runtime state where it always has"）。旧 profile 状态合并跟着 Run 状态的根，读得到；home 保留（`createHomeRetention(paths.configHome)`）看的是 `<home>/runtime/profiles`，所以这类 home 的 profile 状态不会按保留期清理。只是不清理，不会删错。

## 删除时的其他注意

- `host-rpc.ts`（v2）从 v1 的 `src/runtime-daemon/server.ts` 导入 `stopHost` 等函数，T15 删除 server.ts 前要先搬走。
- `host serve` 的 `acquireRuntimeDaemonLease` 返回 v1 transport。`manager.test` 只剩 1 个测试依赖它，见上节。
- `tests/fixtures/product-client-types/consumer.ts` 是 `scripts/build-dts.mjs` 的打包类型检查（client 入口不依赖 Node 类型）。v2 导出的检查已加上，T15 只删 v1 部分，文件不能随 v1 删掉。
- `host-rpc.test.ts` 的 describe 名称还写着 "served by the v1 implementation"，T15 时改名。
- v2 还没测到、不需要新方法的边界（PRODUCT S）：side-chat 准入名单缺 `view.subscribe`；`request.cancel` 用在 `run.wait`、`actor.wait`、`host.preflight` 上；`actor.followup` 带过期的 `ifRevision`；Run 结局 `blocked`；service 连接没有 token subject；host_tool 租约冲突。

## 逐文件清单


Notes that apply to every file in this group:
- Almost every test builds the engine with `createKodaXRuntime({ homeDir, sharedDaemonHost: true })`, serves it with `startRuntimeDaemonHost` and attaches a v1 `connectKodaXClient`. Many tests then do most of their work through `runtime.*` engine calls and use the v1 client only to create a Session or submit input. Those tests are ENGINE with effort S.
- Things v2 dropped on purpose are not V2_GAP: session settings `agentMode`, `reasoningMode` and `thinking` (SDK_MIGRATION.md line 39), and the execution-binding resolver (`authorizeExecution` / `executionBindings`), which session.policy plus leases (credential, host_tool) replaced.
- "host-rpc NNNN" means src/runtime-daemon/host-rpc.test.ts, the test starting near line NNNN.

### src/sdk-client.artifacts.test.ts (1 test) — artifact registry reads behind a Session; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| artifact test | ENGINE | The artifact store and its reads belong to the engine. v1 is only used to create the Session and submit input. Drive it with `createKodaXHostRuntime`. | S |

### src/sdk-client.binding-controls.test.ts (3 tests incl. it.each) — steer/redirect admission under execution bindings; mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| binding resolver parts (authorizeExecution / executionBindings assertions) | V1_WIRE | This tests the v1 binding concept, which v2 replaced with session.policy plus leases. | - |
| steer at the wrong target / steer is idempotent | ENGINE | `runtime.runs` steer admission | S |
| queued redirect admission | ENGINE | engine queue admission | S |
| redirect waiting behind `after_turn` delivery | PRODUCT | v2 input.submit `delivery` + `targetRunId` | M |

### src/sdk-client.binding-recovery.test.ts (it.each, 5 rows) — recovery restores persona/skill/tool ceilings; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| binding parts | V1_WIRE | the v1 binding resolver | - |
| persona/skill/tool ceiling recovered after restart; legacy pendingInputs | ENGINE | Restart recovery happens in the engine. host-rpc 2142 and 2095 cover only part of it. | L |

### src/sdk-client.capabilities.test.ts (1 test) — provider capabilities as REPL /provider sees them; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| capabilities + REPL /provider callbacks | PRODUCT | Partly covered by host-rpc 4372 and 3244. The REPL /provider callbacks are still wired to KodaXProductClient and need a v2-backed callback. The agentMode steps are dropped in v2. | L |

### src/sdk-client.catalog.test.ts (11 tests) — command/skill/workflow/extension catalog and REPL commands; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| catalog listings (commands, skills, agents, extensions) | PRODUCT | Partly covered by host-rpc 169-200, 4280 and 1578. Rewrite against the v2 catalog methods. | M |
| REPL command tests (cli-client-plane callbacks) | PRODUCT | The REPL runs on the v1 product client, so these need a v2 callback layer. | L |
| stall sidecar | ENGINE | engine Run sidecar | S |
| workflow fallback | ENGINE | engine workflow selection | S |
| goal journal | ENGINE | engine goal journal | S |

### src/sdk-client.command-mcp-elicit.test.ts (it.each, 2 rows) — MCP elicitation raised by a command reaches the client; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| command → MCP elicit → client answer (each) | PRODUCT | v2 interaction request/answer over the in-memory Host | M |

### src/sdk-client.crash.test.ts (4 tests, 1 win32-only) — Host crash or kill, then the client sees an unknown exit and the receipts; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| Host crash → Run interrupted, client reconnect sees outcome (3 tests) | PRODUCT | v2 over IPC (`startRuntimeDaemonHost` + `connectHostRpc`) in a real child process | L |
| win32 kill variant | PRODUCT | same as above, over IPC | L |
| offline exit receipt read (`readKodaXClientExits`) | V2_GAP | This is a file-based reader in the v1 module src/sdk-client.ts. v2 `client.exit.list` needs a running Host, and there is no offline reader outside the v1 module. | L |

### src/sdk-client.default-skill.test.ts (1 test) — default Skill applied to a new Session; mostly COVERED
| test or group | class | target / evidence | effort |
|---|---|---|---|
| default skill applied | COVERED | host-rpc 2321 | - |
| persona + dynamic-command edge | PRODUCT | v2 session.create plus a command; not covered by 2321 | M |

### src/sdk-client.derive.test.ts (9 incl. 3 it.each) — fork/rewind/recover derived Sessions; mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| fork/rewind boundaries | COVERED | host-rpc 3018, 3045, 3092 | - |
| repeated call ids across a fork | PRODUCT | v2 item.read on the fork | M |
| fork keeps settings and provenance | PRODUCT | v2 session view | S |
| recover seed | PRODUCT | partly host-rpc 3136 | M |
| checkpoint it.each ×6 | ENGINE | engine session checkpoint | M |
| external writer → data_changed | ENGINE | engine storage watcher | S |

### src/sdk-client.domains.test.ts (18 incl. 1 it.each) — the domain calls on KodaXProductClient (commands, compact, review, prompts, extensions, memory); mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| REPL /new | PRODUCT | REPL on v1 client, needs a v2 callback layer | L |
| auto diagnostics (`getAutoModeStats`) | V2_GAP | There is no v2 method for auto-mode stats. | L |
| compact | COVERED | host-rpc 1873, 1940 | - |
| compact "reason" when nothing needs compacting | V2_GAP (minor) | v2 compact result has no no-op reason field | S |
| v1 scopes test | V1_WIRE | v1 capability scopes | - |
| forged commandInvocation | V1_WIRE | v2 strict schema rejects this shape | - |
| readPrompt; help/drafts while busy | PRODUCT | v2 prompt/command reads | M |
| extension scopes + session.cancel | PRODUCT | v2 extension.* + session.cancel | M |
| review / lean | COVERED | host-rpc 4219, 4257 | - |
| unreadable AGENTS.md | PRODUCT | v2 view/error | S |
| prompt hooks / fork isolation | ENGINE | engine prompt chain | M |
| registered prompt args | PRODUCT | partly host-rpc 2720 | M |
| atomic handler admission | PRODUCT | v2 admission errors | M |
| pinned contributions | ENGINE | engine contribution registry | S |
| scoped review workflow | PRODUCT | v2 review | M |
| extension command without LLM | COVERED | host-rpc 2771 | - |
| compact is exclusive | COVERED | host-rpc 1921, 1961 | - |
| legacy memory controller (remember/listRefs/proposals/approve/forgetRef/rebuild) | V2_GAP | There is no v2 surface for it. It is probably retired with F309, so the owner should decide whether to delete it or expose it. | L |

### src/sdk-client.execution-binding.test.ts (1 test) — after_turn merge with execution bindings; V1_WIRE + ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| binding parts | V1_WIRE | v1 binding resolver | - |
| after_turn merge; explicit Skill removed while queued | ENGINE | engine queue + skill resolution | S |

### src/sdk-client.exit.test.ts (4 tests) — client exit requests settle only that client's work; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| keeps replacement Host work alive across reconnects and replays of a verified old unknown exit | PRODUCT | client.exit.* over IPC | L |
| (same) offline `readKodaXClientExits` part | V2_GAP | no offline reader outside the v1 module | L |
| durably settles only this client work... | PRODUCT | Needs the real lifecycle controller. host-rpc 4058 uses a fake and 3814 covers refusal only. | L |
| (same) legacy connectKodaXRuntime submitInput after exit | V1_WIRE | v1 runtime connection | - |
| (same) readKodaXClientExits part | V2_GAP | as above | L |
| rechecks the trusted Host fence... | NOT_V1 | engine only (`runtime.runs.submitInput` with assertAdmission) | - |
| cancels ordinary owned work while an uncooperative compaction stays unknown | PRODUCT | v2 client.exit + view | M |

### src/sdk-client.goal.test.ts (4 tests) — goal lifecycle; mostly COVERED/ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| lifecycle conflicts | COVERED | host-rpc 2808 "sets, pauses, resumes and clears the goal of a Session, each safe to repeat" | - |
| notice | COVERED | host-rpc 2963 "adds a notice to the conversation once per request" | - |
| concurrent create | ENGINE | Partly covered by packages/coding/src/goal/session-binding.test.ts "serializes parallel goal claims so only one active goal is created". | S |
| no resurrect after restart | ENGINE | engine goal store | S |

### src/sdk-client.history.test.ts (7 incl. 1 it.each) — history paging, context budget, MCP originals; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| context budget projection (root/worker) | PRODUCT | v2 view `contextBudget` (host-view.ts:343) | M |
| MCP originals across restart (+ REPL classic display/frozen helpers) | PRODUCT | v2 item.read part `output` (maps to engine `original`, host-rpc.ts:600) | M |
| it.each page/entry checkpoint | ENGINE | engine history checkpoint | M |
| identical prompts keep their inputIds | PRODUCT | partly host-rpc 1712 | S |
| failed tool outcomes + paging | PRODUCT | v2 history page | S |
| paging / oversized / stable ids / tool input | COVERED | host-rpc 1634, 1656, 1712 | - |
| (same) createCliClientPlane part | PRODUCT | REPL plane on v1 | L |
| older cursor + search | COVERED | host-rpc 1703 "keeps reading the conversation a cursor came from...", 1675 "finds what was said..." | - |

### src/sdk-client.history-boundaries.test.ts (6 incl. 1 it.each ×4) — history projection of legacy FileSessionStorage messages; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| incomplete-tool fork | ENGINE | runtime.sessions.readHistory | S |
| attachments | PRODUCT | v2 item.read input part | M |
| oversized / UTF-8 chunking | ENGINE | runtime.sessions.readViewItem | M |
| 80-tool expansion, ordered blocks, observed ids after window (it.each) | ENGINE | partly host-rpc 1758 | M |

### src/sdk-client.history-turn.test.ts (1 test) — resolving a history turn; PRODUCT + V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| v1 capability keys; raw transport `session.history.resolveTurn` | V1_WIRE | v1 wire | - |
| legacy no-lineage turn, hidden tool results in fork, stale source_changed, cold resync, read_cancelled | PRODUCT | partly host-rpc 3018, 3045, 3092 | M |

### src/sdk-client.host-authorization.test.ts (1 large test) — credential/host-tool leases, actor narrowing, revocation; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| lease grants to queued input / steer / child / summarise | COVERED (part) | host-rpc 5218 "gives a queued input the leases its Session binds", 5258 "lets a person steer from another client", 3567 "starts a child ... with the key the client lends", 1940 "summarises with the key a client lends" | - |
| per-Run broker targets, stats.requests retry-attempt rows, workflow child host-tool narrowing, actor capability narrowing, revoked lease → credential_unavailable at submit, exit cancelling compaction | PRODUCT | none of these is covered in host-rpc 4833-5324 | L |
| spoofed `authorization` field | V1_WIRE | v2 strict schema rejects it | - |

### src/sdk-client.input-read-source.test.ts (5 tests) — reading the source of an input; ENGINE / NOT_V1
| test or group | class | target / evidence | effort |
|---|---|---|---|
| off-window read | ENGINE | partly host-rpc 1758 | S |
| restoreSessionViewItems pure (2 tests) | NOT_V1 | pure function, no v1 | - |
| abandoned branch after rewind | ENGINE | engine read | S |
| after compaction | ENGINE | partly host-rpc 1902 | S |

### src/sdk-client.inputs.test.ts (11 incl. 1 it.each) — input acceptance, drafts, temporary Sessions; mostly ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| draft settings during promotion | ENGINE | engine session promote | S |
| REPL drafts off disk | PRODUCT | partly host-rpc 300 "keeps a draft Session off disk..." | M |
| retry draft persistence | ENGINE | | S |
| accept once / conflict | COVERED | host-rpc 681 "starts one Run for an input and reports how it ended" | - |
| (same) concurrent two-client variant | ENGINE | engine requestId dedupe | S |
| persists before Provider | ENGINE | | S |
| original acceptance during compaction | ENGINE | | S |
| persistence failure | ENGINE | | S |
| temp Session deleted after disconnect | PRODUCT | v2 session.create `temporary` | M |
| old connection not resubmitted | V1_WIRE | v1 reconnect/resubmit | - |
| (same) new Host knows the input | COVERED | host-rpc 744 | - |
| temp cleanup failure | ENGINE | | S |
| queued image via localAttachments | PRODUCT | partly host-rpc 965 | M |

### src/sdk-client.inputs-late-cleanup.test.ts (1 test) — late input cleanup; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| late cleanup | ENGINE | engine queue cleanup | S |

### src/sdk-client.integration-diagnostics.test.ts (3 tests) — /ext and /mcp diagnostics in the REPL; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| /ext via catalog.extensions | PRODUCT | v2 extension.list covered by host-rpc 4533, but the REPL callback is on v1 | L |
| /mcp status lazy-not-woken + refresh | PRODUCT | v2 mcp.server.list / mcp.tool.refresh, partly host-rpc 4482; the lazy edge is not covered | L |
| drain catalog read before disposing | PRODUCT | Host dispose ordering | M |

### src/sdk-client.interactions.test.ts (14 incl. 6 it.each) — permissions, plans, questions, approvals; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each permission-default modes (×6, agentMode ama) | PRODUCT | v2 permission mode; agentMode is dropped | M |
| full plan, first approval, plan → accept-edits | PRODUCT | v2 interactions | M |
| plan reject/cancel/stop keeps the plan | PRODUCT | | M |
| explicit tool once without model | COVERED | host-rpc 1979 "runs a tool a person named once per request, without the model" | - |
| explicit tool cancelled at permission via session.cancel | PRODUCT | | M |
| constrained question, invalid answers | PRODUCT | partly host-rpc 1218 | M |
| same question to both clients + reconnect | COVERED (mostly) | host-rpc 1218 "shows a question to those attached and settles it with the first valid answer"; the reconnect step is PRODUCT S | S |
| initial prompt failure | ENGINE | runtime.runs.start events | S |
| Host timeout | ENGINE | | S |
| skip reasons / forged timeout / late reply | PRODUCT | partly host-rpc 1259 | M |
| multi-question | PRODUCT | | M |
| concurrent winner | PRODUCT | | S |
| cancel vs stop | PRODUCT | | M |
| permission approve once | COVERED | host-rpc 1322 "refuses the tool when a person closes the request, and runs it when they allow it" + 1412 | - |

### src/sdk-client.interrupted-recovery.test.ts (1 test) — recovery instructions after an interrupted Run; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| recovery instructions go into the next request and are not persisted | ENGINE | engine Run recovery | M |

### src/sdk-client.legacy-runs.test.ts (2 tests) — legacy Run records; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| tampered status.json reads as interrupted (daemon_crashed / runtime_restarted) | ENGINE | engine run store | S |
| deleted event files | ENGINE | engine run store | S |

### src/sdk-client.lifecycle.test.ts (3 tests) — idle shutdown, busy refusal, helper cleanup; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| idle shutdown keeps owner mode daemon | PRODUCT | v2 host.stop over IPC; host-rpc 4038 uses fakeManagement only | M |
| busy refusal + detach observe | PRODUCT | partly host-rpc 4038 | M |
| executor helper cleanup at shutdown | ENGINE | engine dispose; IPC only if the process matters | M |

### src/sdk-client.lineage.test.ts (19 tests) — side chats, labels, rewind, checkpoints; mostly ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| side chat: relay conclusion, wake, independent side, lost ack, compaction archive, delete + reopen, woken parent wording, no parent Run, unreadable binding, too-long report, half-open cleanup, crashed preparing binding, archived/side refusal, rewound before snapshot (14) | ENGINE | runtime.sessions.openSide with the per-requester principal (sideRequester) | S/M |
| one side per branch, leaf refusal, not_found | COVERED | host-rpc 3136, 3165 | - |
| checkpoint wait, append mode | ENGINE | already mostly runtime.sessions.transcript | S |
| legacy pathless Session | ENGINE | | S |
| labels / select | COVERED (mostly) | host-rpc 2879 "reads the tree a page at a time and labels an entry", 2922 "moves the conversation..." | - |
| rewind head_changed + rewind marker | COVERED (mostly) | host-rpc 3092; the rewind_marker truncatedCount detail is PRODUCT S | S |

### src/sdk-client.live-settings.test.ts (it.each, 3 rows) — live settings apply to the next request; ENGINE/PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| live settings for the next request, incl. compaction summary reasoning false | ENGINE | Use engine settings, or v2 config.update plus session settings. The reasoningMode/thinking session steps are dropped in v2, so rewrite them with effort only. | M |


Common facts:
- Every file except `mcp-create-rollback` reaches KodaX through `connectKodaXClient` (or `ensureKodaXClient`), which wraps a v1 daemon runtime in `toKodaXProductClient`. The Host comes from `startRuntimeDaemonHost` over a fixture runtime (`createKodaXRuntime({ sharedDaemonHost: true })`), and that runtime is the engine, not daemon mode.
- `toKodaXProductClient` maps calls 1:1 onto `KodaXRuntime`, so an ENGINE swap is mostly mechanical:
  - `sessions.observe` becomes `runtime.sessions.observeView`.
  - `readItem` becomes `runtime.sessions.readViewItem`.
  - `readHistory`, `readHistoryEntry` and `readLineage` keep their names on `runtime.sessions`.
  - `inputs.read` and `inputs.withdraw` become `runtime.runs.getInput` and `runtime.runs.withdrawInput`.
  - `runs.read` becomes `runtime.runs.get`.
- PRODUCT tests that spy on or mock the runtime need a harness that takes an injected runtime, because `createKodaXHost({home})` does not. Two harnesses exist:
  - the `connect(role, runtime, workspace)` peer harness in `src/runtime-daemon/host-rpc.test.ts`;
  - `startRuntimeDaemonHost` + `connectHostRpc`.
- v2 ViewItem has no `inputId`, `afterInputId`, `outputId`, `outputState`, `tool.assistantOutputId` or `taskResult`. Engine tests can keep asserting these fields through `observeView`. A product test cannot.

### src/sdk-client.mcp.test.ts (5 tests) — MCP reload, private per-Session MCP, MCP tool permission by annotation; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| reloads the actual Host MCP provider used by subsequent model tool calls | PRODUCT | v2 mcp.server.upsert/reload + mcp.tool.list. host-rpc.test MCP block (~4463ff) covers server CRUD, not that the next model tool call uses the reloaded provider | M |
| keeps the second session MCP provider usable after deleting the first private session | ENGINE | runtime.sessions.create({mcpServers}) / delete; refcount of shared child | S |
| asks before an unannotated MCP tool in accept-edits, and a session grant covers other arguments | ENGINE | permission decision; host-rpc 1364 covers grant/revoke for built-in tools only | S |
| runs a readOnlyHint MCP tool in accept-edits without asking | ENGINE | runtime fixture | S |
| lets plan mode call a readOnlyHint MCP tool and blocks an unannotated one | ENGINE | runtime fixture | S |

### src/sdk-client.mcp-create-rollback.test.ts (2 groups, 5 cases) — MCP child rollback when Session creation fails; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| releases the private MCP child when Session sidecar persistence fails | ENGINE | runs `toKodaXProductClient(runtime)` over the embedded runtime, with no wire. The adapter is deleted, so swap to runtime.sessions.create | S |
| it.each rolls back only owned MCP resources: save-failure / existing-sidecar / cleanup-failure / post-rename-cleanup | ENGINE | same swap | S |

### src/sdk-client.mcp-elicit.test.ts (2 groups) — elicitation attributed to the executing Session; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| attributes a shared MCP server elicitation to its executing Session | PRODUCT | two v2 clients: view.subscribe on two Sessions, then interaction.list/respond. The interaction must appear only in the active Session. Not covered | M |
| it.each maps an initial UI failure through the real SDK MCP bridge to cancel (confirm/url) | NOT_V1 | runtime + MCP bridge only | — |

### src/sdk-client.mcp-restart.test.ts (1 test) — per-Session MCP rebuilt across Host restart; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| rebuilds per-Session MCP resources across a Host restart and drops removed sessions | ENGINE | close and reopen the runtime on the same home; archive/unarchive; an outage keeps the intent | M |

### src/sdk-client.observe.test.ts (4 groups) — live Session view over IPC, item paging, failed-output replacement; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each clears active Session overrides to the same Host settings as the next Run | NOT_V1 | uses runtime.sessions.observeView directly | — |
| observes an actual Host current view and replaces settings without event cursors | PRODUCT | peer harness with the injected runtime (it spies `runtime.interactions.list`). It checks: peer views; contextBudget after config.reload; item.read; view.closed on delete. The v1 `onStatus` interrupted→live has no v2 form. Rewrite it to check that a projection read failure does not end the v2 subscription and later patches arrive. host-view.test only covers 'closed' | M |
| keeps continuous long output bounded on actual IPC and reads its complete content by stable identity | PRODUCT | v2 over IPC (startRuntimeDaemonHost + connectHostRpc). Asserts the frame bound and pages through item.read with a cursor. host-rpc 536 "pages a long item" is in-memory, not frame size on IPC | M |
| keeps earlier output and retry history when replacing exactly one failed output segment | ENGINE | runtime.sessions.observeView + reopen | S |

### src/sdk-client.observe-history.test.ts (12 groups) — view/history projection identity, paging, frozen locators; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each retains the previous saved turn across new input (checkpoint) | ENGINE | runtime.sessions.observeView / readHistory | S |
| pages back to the original query when the saved tail is a tool call without a result | ENGINE | readHistory | S |
| it.each preserves dated canonical tool facts and distinct repeated queries through history/observe | ENGINE | readHistory / observeView | S |
| keeps an interrupted draft inside its aliased input round when that input is outside the byte-budget page | ENGINE | asserts inputId/outputState, which are engine fields absent from v2 items | S |
| keeps checkpointed tools before continuations when the real byte-budget page has no shared anchor | ENGINE | readHistory | S |
| preserves accepted user identity when the literal text mentions internal worker prompts | ENGINE | inputId, an engine field | S |
| it.each shares the explicit $status tool outcome between view and history | ENGINE | observeView + readHistory | S |
| keeps canonical tool bodies and parameters complete across view and history without a display checkpoint | ENGINE | readViewItem / readHistoryEntry | S |
| it.each reads a frozen oversized assistant/tool by its original identity after it leaves the view and is archived | ENGINE | readHistoryEntry (v2 item.read has the same reach) | S |
| invalidates frozen tool and output locators after switching the canonical branch | ENGINE | readLineage / readHistoryEntry | S |
| shows pre-compaction conversation history in the current view after compaction | ENGINE | observeView | S |
| keeps settled output single between live items and conversation history | ENGINE | observeView + readHistory | S |

### src/sdk-client.output-ownership.test.ts (1 group, 2 cases) — HTTP provider → IPC → REPL classic display across restart; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each output ownership through classic display differ (createClassicPlaneDisplayDiffer / clientViewToHistoryItems) | PRODUCT | v2 over IPC plus the repl-host view adapter (`src/repl-host/view.ts`) in place of the v1 cli-client-plane display. Needs a new harness | L |

### src/sdk-client.permissions.test.ts (4 tests) — grants per Session, reject/cancel finality, stop invalidates a pending ask; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| lets a new client distinguish and revoke same-label grants in different Sessions | PRODUCT | v2 permission.grant.list/revoke across two Sessions and a new client. host-rpc 1364 has one Session only | M |
| reject and cancel decide this execution once and late answers never restart it | PRODUCT | v2 interaction.respond. host-rpc 1298 / 1322 cover reject and dismiss, not a late answer after the decision | M |
| stopping the run during a pending permission invalidates it without restarting work | PRODUCT | v2 run.stop while an interaction is open, then interaction.respond is refused and no new work starts. Not covered | M |
| keeps allowed work out of the reviewer and revokes grants by their own identity | COVERED | host-rpc.test "keeps a wider answer as a grant until it is revoked" (1364) | — |

### src/sdk-client.promotion.test.ts (5 tests; spawns real Hosts via ensureKodaXClient) — Quick Ask promotion; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| refreshes existing, peer and new observers after promotion without replacing history | PRODUCT | v2 session.promote with two view.subscribe clients and a new one; the history stays the same | M |
| promotes a Quick Ask through its independent Host and preserves the Session identity | ENGINE | host-rpc 453 covers promote / promotion.get / already_promoted. The remainder is engine: the receipt survives a restart, and list by tag | S |
| serializes peer promotion CAS and recovers a committed operation whose success response was lost: CAS race | ENGINE | runtime.sessions.promote concurrently | S |
| same test: lost success response | COVERED | host-rpc 453 (promotion.get after a commit) + host-client.test "hands the caller an unknown outcome…". The v1 frame-dropping proxy is a v1 mechanism | — |
| rejects a new promotion while busy but returns an already committed receipt without another write | ENGINE | runtime with a held Run | M |
| keeps crashed canonical/native history and attachments intact and gives forks their own promotion identity | ENGINE | runtime fixture | S |

### src/sdk-client.queue.test.ts (6 groups) — queue batching, withdraw, Skill prep at consumption; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| shares queued input, atomically withdraws exact input, and delivers the remaining batch in the next request | PRODUCT | two v2 clients: input.submit (queued), input.withdraw, and the view `queue`. host-rpc 796 covers one client's withdraw, not batch delivery or a second client | M |
| it.each prepares a mid-text Skill on after_turn/redirect consumption | ENGINE | runtime.runs submit | S |
| keeps unknown slash tokens, paths and URLs in the ordinary text batch | ENGINE | runtime | S |
| bounds queue previews and capacity while each client of the same person retrieves the complete withdrawal | PRODUCT | v2 view queue preview, a capacity conflict, and concurrent input.withdraw from two clients that each return the full text. Not covered | M |
| it.each retains undelivered text and starts no remaining work after stop/failure | ENGINE | runtime | S |
| keeps queued Skill raw text as its own batch and merges only the plain text around it | ENGINE | runtime | S |

### src/sdk-client.queue-boundary.test.ts (1 group, 5 cases) — mid-run delivery at provider boundary; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each deliver / skill-barrier / withdraw-race / stop / failure | ENGINE | runtime with a held provider; image snapshot | M |

### src/sdk-client.repl-activity.test.ts (1 test) — Ink attach to a busy Session, activity rendering, follow-ups; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| renders current Host activity and accepts follow-ups when attaching Ink to a busy Session | PRODUCT | REPL over v2 via `createReplHostBindings`, with the runtime injected through startRuntimeDaemonHost + v2 and `runManagedTask`/`startKodaX` mocked. The src/repl-host tests do not cover activity rendering, /load, /tree, /rewind, /fork, /recover, queueing from attached Ink, or Ctrl-C stop | L |

### src/sdk-client.repl-observation.test.ts (1 group, 2 cases) — draft kept while observation fails; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each classic/ink keeps an unsent draft when observation fails, then submits after observation recovers | PRODUCT | v2 `createReplClientPlane`. It patches plane.observe/readInput, so the failure injection must be reworked on the v2 plane | M |

### src/sdk-client.review-git.test.ts (1 group, 4 cases) — /review reports unavailable macOS Git without launching it; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each ordinary/workflow/base/commit reports unavailable macOS Git without launching Git | PRODUCT | v2 review.start {sessionId, args} returns CommandAnswer {success:false, message}. vi.mock still works on the in-memory Host. v2 params have no inputId | S |

### src/sdk-client.runs.test.ts (1 test) — Run lifecycle facts seen from two clients, stop acceptance vs terminal; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| reads the same lifecycle facts from both clients and separates stop acceptance from the terminal state | PRODUCT | two v2 clients: run.get shows `stop {requestedAt, confirmed:false}` while the executor hangs, then `confirmed:true`. host-rpc 764 only checks the confirmed end state from one client. run.get not_found is covered by host-rpc 930 | M |
| same test: repeat stop returns `accepted:false` | V1_WIRE | the v1 stop receipt. v2 run.stop answers `{}` and is idempotent (host-rpc 764) | — |

### src/sdk-client.runs-await.test.ts (1 test) — runs.await outcome and the stored maxIter reach the executor; COVERED
| test or group | class | target / evidence | effort |
|---|---|---|---|
| FEATURE_298 T35 runs.await resolves the terminal outcome and session settings carry maxIter | COVERED | host-rpc "says when a Run stopped at its turn limit" (868, stored maxIter reaches the executor); "changes what was chosen for a Session and clears a choice with null" (1475, maxIter set/clear); "refuses what names nothing…" (930–931, run.wait not_found); run.wait completed in many tests | — |

### src/sdk-client.session-recency.test.ts (1 test) — Session list ordered by last message, paging, unadmitted surface excluded; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| exposes the same recent-message facts and pagination through the shared Host Client | PRODUCT | v2 session.list {limit, cursor}: Sessions ordered by lastMessageAt and the custom surface excluded. host-rpc 405 "pages through Sessions" checks paging but not recency order or exclusion | S |

### src/sdk-client.settings.test.ts (1 test) — Session settings reach the next model request, isolated from other Sessions and saved defaults; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| applies Session settings to the next actual request without changing another Session or saved defaults | PRODUCT | v2 session.settings.update, config.update, then input.submit. Assert the provider's modelOverride (registerModelProvider works in-process). host-rpc 1475 / 1490 / 4280 cover the settings and config documents, not what the model request uses | M |

### src/sdk-client.startup.test.ts (2 tests) — one Host started through the SDK, startup progress stages; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| starts one Host through the product SDK and shares its Session with passive clients | PRODUCT | v2 `ensureKodaXHostClient({onStartupProgress})` with a real spawn, plus a passive `connectHostRpc`. host-launcher.test 70 and local-host-client.test 30 cover start/reconnect, not the progress sequence | M |
| reports MCP initialization while a configured server is still starting | PRODUCT | same launcher with a real slow MCP server. process.test 468 covers forwarding the 'mcp' phase with a fake child only | M |

### src/sdk-client.statistics.test.ts (6 tests) — execution facts: actor attribution, Sandbox observations, duplicate tool ids, coverage; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| attributes an ordinary ambient child request, tool and budget to its actual Actor turn | ENGINE | runtime statistics read/readRequests/readTools + agents tree. v2 stats.* carries every field if a product test is wanted | S |
| retains actual Sandbox observations reported by an ordinary child tool | ENGINE | as above | S |
| keeps duplicate Provider toolIds separate with their own Sandbox observations | ENGINE | as above | S |
| reports partial physical coverage while an operation-only adapter is still executing | ENGINE | as above | S |
| keeps a bridge target and its Sandbox sequence in one execution fact | ENGINE | as above | S |
| retains separate recovery artifacts despite duplicate Provider toolIds | ENGINE | already reads runtime.runs.await | S |

### src/sdk-client.steer.test.ts (7 groups) — steer/redirect delivery, withdraw, drop, exit; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each steers into the named active Run (image) at a safety point and rejects invalid or late targets | ENGINE | runtime submit with delivery 'steer'. v2 input.submit has delivery/targetRunId if a product test is wanted. host-rpc 5258 covers a cross-client steer under leases only | S |
| it.each withdraws an undelivered steer (image) before the safety point | ENGINE | runtime | S |
| drops an undelivered steer when its Run settles without a Stop | ENGINE | runtime | S |
| retains interrupted same-Run steer output after the delivered canonical input when reopened | ENGINE | observeView + reopen; asserts `afterInputId`, an engine field | S |
| redirect accepts the new input first, cancels the old Run, and keeps the requested follow-up | ENGINE | runtime | S |
| continues the redirect follow-up when cancellation actually interrupts the old Run | ENGINE | runtime | S |
| exits a client whose steer input is still queued without a failed cleanup (Issue 424) | PRODUCT | v2 client.exit.request {shutdownHost} + client.exit.get: cleanup not failed and runIds include the Run. host-rpc 4071 uses a stubbed exit answer | M |

### src/sdk-client.streaming.test.ts (1 test) — live thinking and tool-input streaming facts from a real HTTP provider; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| exposes bounded live thinking and tool input facts from the real Provider through the Host | PRODUCT | v2 view `activity.streaming` {kind, providerRequestId, itemId, charCount, estimatedTokenCount} through the peer harness. No v2 test checks how streaming is translated | M |

### src/sdk-client.task-results.test.ts (2 groups) — queued task reports kept across live view, history and restart; ENGINE + V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each (1, 3) preserves queued task reports over live IPC, history and Host restart | ENGINE | observeView / readHistory / readHistoryEntry / readViewItem + reopen the runtime | S |
| restores explicitly sourced legacy reports without inferring status from prose | ENGINE | runtime.sessions.readHistory | S |
| v2 visibility of the same reports | V2_GAP | v2 ViewItem / history item have no `taskResult` {source, taskId, status, reportFormat}, and host-view.ts drops it. SDK_MIGRATION documents `taskResult` as a product contract, so a v2 client cannot tell a report or its status | L |

### src/sdk-client.test.ts (3 groups) — v1 capability gating; Session read/settings round trip; mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| starts a basic Product client on an old Host without requiring optional history features | V1_WIRE | v1 capability keys / daemon_upgrade_required | — |
| it.each rejects an older Host without the required productClient/productHistoryBoundaries/productExecutionAuthorization contract | V1_WIRE | v1 capability negotiation | — |
| reads actual Host sessions through the product SDK without owning their lifetime | PRODUCT | v2 session.list {surface}; session.settings.update compactionReasoning set/false/null, shown in the view settings. host-rpc 1475 / 1578 cover clearing and view settings in general, not the surface filter or compactionReasoning | S |

### src/sdk-client.text-recovery.test.ts (1 group, 2 cases) — image-rejection recovery respects new input; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each current/other recovery respects Session input arriving during diagnosis | ENGINE | runtime submit; the provider mock already submits through the client, so swap that to runtime | S |

### src/sdk-client.workflow.test.ts (1 group, 2 cases) — workflow facts and control from two clients; COVERED + V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| shares workflow facts and control, olderSummary=true | V1_WIRE | simulates the old v1 wire summary shape | — |
| shares workflow facts and control, olderSummary=false: start/list/get/pause/resume/stop, Session scoping, unknown name | COVERED | host-rpc "starts a workflow once per request and shows it only through its Session" (3712), "pauses, resumes and stops a workflow…" (3773), "refuses a start that names no workflow it can run" (3846) | — |
| same test: inputId only within a Session; an invalid script settles the admitted Run | ENGINE | runtime.workflows.start | S |

### src/sdk-client.workflow-policy.test.ts (13 groups) — trusted Main Workflow ceilings (maxAgents/tokenBudget), budget charging; ENGINE + V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| makes explicitly requested Workflow available on the Product AMA path with a Host-owned run directory | ENGINE | runtime submit | S |
| enforces the trusted Main maxAgents ceiling on a declarative Product Workflow | ENGINE | pass `options.workflowHostPolicy` to the runtime | S |
| reserves maxAgents capacity before parallel child admissions can race | ENGINE | same | S |
| stops new Workflow work when the trusted output-token budget is exhausted | ENGINE | same | S |
| it.each charges failed Provider rounds with fallback result=known/unknown/throw/charged-throw/truncated-throw | ENGINE | same | S |
| preserves known zero output usage instead of spending input tokens against the output budget | ENGINE | same | S |
| supports a policy-only Workflow start when the Host creates the temporary Session | ENGINE | same | S |
| it.each rejects malformed or unsupported Main Workflow policy before dispatch | V1_WIRE | validation of the v1 `authorizeExecution` payload (runtime-daemon/server.ts ~2357). If the V2_GAP below is closed, it becomes v2 schema validation | — |
| uses the existing Host concurrency config for declarative Workflows | ENGINE | runtime config.workflow.maxConcurrency (v2 config.update has `workflow`) | S |
| it.each takes maxAgents/tokenBudget (and the lower of Host and Main) from the Host workflow config | ENGINE | runtime. The two Host-only cases are also expressible in v2 config.update + workflow.start | S |
| captures queued policy, preserves input identity and prevents different policies from entering the active Run | V2_GAP | v2 has no per-Run Workflow ceiling (see next row). The input-identity part is ENGINE S | L |
| ignores Renderer policy forgery and keeps a Main policy local to its execution | V1_WIRE | the v1 Renderer/Main authorization split. v2 strict params and `restricted: trusted` replace it | — |
| it.each retains Workflow ceilings through skill/command/review preparation | ENGINE | runtime with options.workflowHostPolicy | S |
| (product path of all ceiling tests) | V2_GAP | v2 input.submit / workflow.start / review.start / command take only `budget {maxIter, maxDurationMs}` and `leases`. Nothing lets a trusted caller send per-Run `workflowHostPolicy {maxAgents, tokenBudget}`; only the Host-wide config.workflow exists. ADR (v0.7.97-alpha.3 addendum) and CLIENT_CONTRACT document this as a Space contract | L |

### src/sdk-client.workflow-product-settings.test.ts (2 tests) — product workflows use product permission defaults; PRODUCT + V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| product workflows honor the same implicit and explicit Edits permission mode | PRODUCT | v2 workflow.start {script} (trusted) + interaction.list, in implicit and explicit accept-edits; input.submit and run.startTool do not ask. The low-level `runtime.workflows.start` without product defaults asks, which is ENGINE S | M |
| rejects product defaults on an older Host before sending a workflow request | V1_WIRE | `createRuntimeDaemonClient` capability gate | — |

### src/sdk-client.workflow-settings.test.ts (1 test) — Workflow children inherit Session model, MCP, credential scope and Plan policy; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| inherits Session model, MCP and Plan policy in real Workflow children | ENGINE | runtime.workflows.start with the session's settings and a private MCP | S |
| same test: scoped credential reaches Workflow children (via `connectKodaXRuntime` credentials.registerScoped) | PRODUCT | v2 lease.* + workflow.start {leases}. host-rpc 5296 lends a key to a Run, not to workflow children | M |

## Totals (rows)
ENGINE 56, PRODUCT 24, V1_WIRE 7, COVERED 4, V2_GAP 2, NOT_V1 2 (95 rows over 29 files).


Counts: V1_WIRE 39, ENGINE 7, PRODUCT 37, COVERED 14, V2_GAP 3, NOT_V1 51.
Counts are per `it` / `it.each` declaration, except where a row below splits one declaration.

### src/sdk-classic-plane.test.ts (2 tests) — classic console display over the CLI plane via toKodaXProductClient; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| classic display renders a long reply through readItem | PRODUCT | Target: tests/repl-v2-host.ts `replHost` + `createReplClientPlane` + `attachClassicPlaneDisplay`. src/repl-host/plane.test.ts covers long-reply readItem and readClientPlaneHistory, but not the classic display. | M |
| classic display does not reprint history | PRODUCT | Same target. No v2 test asserts the no-reprint rule. | M |

### src/sdk-client-plane.test.ts (3 tests) — Ink client-plane round trip over the v1 product client; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| view-driven round + settings | PRODUCT | Target: `replHost` + `createReplClientPlane`. The agentMode/thinking/reasoningMode assertions cannot hold, because the v2 plane retired those settings; drop them. Keep the check that a local switch preserves the external model; it is REPL client-session-settings logic. | M |
| abort signal -> stop -> interrupted | PRODUCT | plane.test 'stops the Session's Run' covers cancelSession, but not the runClientPlaneRound abort -> interrupted mapping. | M |
| after_turn queue -> continuation run result | PRODUCT | Needs a v2 rewrite over replHost (input.submit with after_turn delivery + run.wait). | M |

### src/sdk-contract-regressions.test.ts (9 tests) — assorted SDK contract regressions; mixed (ENGINE dominant)
| test or group | class | target / evidence | effort |
|---|---|---|---|
| partner admission (surface partner, profileId, startTool write) | ENGINE | Drive createKodaXHostRuntime directly. | S |
| SA Script audit (retired agentMode 'sa' -> managed_task) | ENGINE | Engine fixture without daemon mode. | S |
| each(permissionMode, planModeEffort) live effort change | ENGINE | Engine fixture. | S/M |
| Actor checkpoint recovery intent via the v1 proxy | RETIRED (ADR-095, test deleted in T14) | v2 `actor.followup` params are [actorPath, ifRevision, leases, objective, requestId, sessionId], with no `resumeCheckpoint`. The engine supports it (sdk-runtime.ts trusted.resumeCheckpoint; engine tests in sdk-runtime.actor-races / actor-work-mode / generation-actors). | L |
| numeric token config type | COVERED | host-rpc.test 'reads and changes the saved configuration…' round-trips maxOutputTokens 1234 via config.update. | S |
| reject profile/checkpoint on an older Host | V1_WIRE | v1 capability negotiation. | — |
| saved execution defaults apply to later Runs without touching env | ENGINE | Engine fixture: config change, then a later Run reads it. | M |
| config application unknown on an older Host | V1_WIRE | v1 capability negotiation. | — |
| effective tool scope vs extension ceiling | NOT_V1 | Engine/extension only. | — |

### src/sdk-invocations-daemon.test.ts (1 test) — invocations.prepare* over a v1 IPC client; ENGINE residual (mostly COVERED)
| test or group | class | target / evidence | effort |
|---|---|---|---|
| prepare skill / prompt command / review over daemon | ENGINE (mostly COVERED) | Covered by src/sdk-invocations.test.ts: 'prepares a Skill Host-side with expansion, metadata, and runtime policy', 'reports unknown skills…', 'prepares /review Host-side: diff capture, workflow pieces, empty, and error', 'prepares discovered prompt commands…'. NOT covered: review on a missing Session, review with a projectRoot outside the Session workspace, and review on an archived Session must reject. Move these three to the engine test. The product path is v2 review.start / agent.reviewLean, covered in src/repl-host/host-commands.test.ts. | S |

### src/sdk-profile-contract.test.ts (7 tests) — opaque profile identity and execution-profile contract; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| identity differential: opaque profileId… | ENGINE | Uses toKodaXProductClient only as a wrapper; call the engine runtime directly. | S |
| other 6 tests (reverse bridge, execution-profile, extension runtime) | NOT_V1 | The reverse bridge stays and migrates at T10. | — |

### src/sdk-prompt-spec.test.ts (3 tests) — prompt spec / persona placement in the Run envelope; mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| authorized profile prompt in the Run envelope (ensureKodaXClient + authorizeExecution) | PRODUCT | Target: v2 session.create with policy {agentProfile.instructions, prompt{kodaxGuidance:'omit', context[]}} and a credential lease, then inspect the provider request. host-rpc.test 'continues a Run as the persona it started as…' covers part of it. It does not check that the persona starts the system prompt, that rules go into the conversation rather than the system prompt, or kodaxGuidance 'omit'. | M |
| deprecated coding-mode start | NOT_V1 | Engine. | — |
| reject prompt spec on an older Host | V1_WIRE | v1 capability check. | — |

### src/sdk-runtime.config.test.ts (6 tests) — saved configuration and config home; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| first 5 tests (incl. each x2) | NOT_V1 | Engine fixture. | — |
| uses homeDir config for SDK auto-started daemon runtimes | PRODUCT | Auto-start with homeDir belongs to the launcher (T13; launchLocalHost homeDir). The lock_busy conflict {source:'configuration', reason:'lock_busy'} and read_failed without leaking file content go through v2 config.update / config.get. No v2 test covers lock_busy or read_failed. The shutdownRuntimeDaemon helper sends raw v1 'runtime.shutdown'; switch it to host.stop. | M (L for the auto-start part) |

### src/sdk-runtime.external-agents.test.ts (8 tests) — external Agent registration and executor plane; mixed
| test or group | class | target / evidence | effort |
|---|---|---|---|
| stop preflight with an active external turn; redacted registration/durable; capability metadata | NOT_V1 | Engine. The capability metadata test reads engine capability keys, which T15 may affect. | — |
| launchRuntime mode daemon rejects externalAgents injection (x2) | V1_WIRE | The entry point is deleted. createKodaXHost has no externalAgents option, so the guard is structural. | — |
| fails closed when the executor plane is not enabled | NOT_V1 (+v1 tail) | Engine part stays. Delete the v1 dispatcher tail. | S |
| exposes the same services through the daemon client facade | V1_WIRE | v2 equivalents: host-rpc.test 'registers an external Agent under the conditions a manager sets', and the actor.agents/spawn tests (around lines 4610-4750). | — |
| drives registration lifecycle… product client face (T30) | COVERED | host-rpc.test external-agent tests cover registration upsert/list/setEnabled, a disabled agent's spawn rejected with agent_unavailable, and actor.tree/get/send/interrupt. The executor dispose on Host close is not covered; move it to an engine test. | S |

### src/sdk-runtime.host-owner.test.ts (6 tests) — Host storage ownership; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| 5 storage-ownership tests | NOT_V1 | Engine. Some pass the `profile` option, which slot removal may affect. | — |
| does not let a passive connection request start or replace a Host | V1_WIRE | connectKodaXRuntime autoStart. In v2 this is a launcher purpose rule (T13). | — |

### src/sdk-runtime.interactions.test.ts (11 tests) — permission request handling; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| 9 handleRuntimePermissionRequest tests | NOT_V1 | Fake runtime. The helper is public and takes a KodaXRuntime that public callers only get from v1 constructors, so it may be orphaned after T15. | — |
| rejects invalid values before embedded or daemon startup | NOT_V1 (+V1 daemon branch) | The embedded branch stays. Delete the daemon branch. Optionally add a createKodaXHost validation test (PRODUCT). | S |
| rejects an invalid value before a direct daemon connection | V1_WIRE | v1 connect options. | — |

### src/sdk-runtime.launcher.test.ts (3 tests) — real launcher reuse/refresh across processes; PRODUCT (T13)
| test or group | class | target / evidence | effort |
|---|---|---|---|
| reuse the canonical Host and cut its slot over | PRODUCT | Target: launchLocalHost (src/host-launcher.ts, now present). The slot cutover and 'inline' owner policy are legacy behaviour tied to T05. The mock intercepts v1 'daemon.management.get'; it must become host.preflight. src/host-launcher.test.ts has no legacy-slot case. | L |
| preserve a live old inline owner | PRODUCT | Not in host-launcher.test.ts. | L |
| concurrent launchers refresh an idle older Host; the peer waits with host_starting; the saved Session survives | PRODUCT | host-launcher.test.ts is single-launcher and mocked; it has no concurrency test and no Session survival test. The stopHost helper uses v1 runtime.shutdown; switch it to host.stop. | L |

### src/sdk-runtime.memory.test.ts (4 tests) — legacy memory plane; V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| closed-Host plane write | NOT_V1 | Engine. | — |
| each('embedded') | NOT_V1 | Engine. | — |
| each('daemon'): remember/listRefs/readRef/forgetRef/rebuild/ensureOpenTarget; forged storageUri ignored | V2_GAP | No v2 methods for the legacy memory plane. v2 note memory (host-rpc.test around line 4780) covers only create/list/get/approve/update/forget. | L |
| rejects stale approvals… over the daemon face (listInbox/showProposal/approveProposal) | V2_GAP | No v2 proposals or inbox. In the new model, the equivalent stale refusal is COVERED by the v2 memory.approve / memory.update ifRevision tests. The REPL /memory command (packages/repl/src/commands/memory-command.ts) uses plane.rebuild/ensureOpenTarget, and Space uses the legacy controller (Issue 411; F309 is blocked). This needs an owner decision. | L |

### src/sdk-runtime.public-boundary.test.ts (4 groups) — public v1 constructors and adapter exports; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| each x5 public constructor shapes | V1_WIRE | Deleted with v1 exports. | — |
| type-only export checks | V1_WIRE | Same. | — |
| each x8 adapter mapping | V1_WIRE | Same. | — |
| migration section "profile removed" message + shutdown | V1_WIRE | The SDK_MIGRATION "profile removed" text and its test go away. The docs need a new v1 -> v2 mapping. | — |

### src/sdk-runtime.shared-daemon.test.ts (7 tests) — shared Host admission and grants; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| each(capability) missing-capability rejection | V1_WIRE | v1 capability keys. | — |
| CAS, partner admission, observe snapshot, inline owner fence (acquireRuntimeDaemonProcessLease), persistent grants | NOT_V1 | Engine or process rules. | — |

### src/sdk-runtime.shell-timeout.test.ts (5 rows, one each) — Shell timeout outcomes; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| direct / managed / managed-retry / stopped | NOT_V1 | Engine. | — |
| product | PRODUCT | v2 input.submit + run.wait. Check outcome.effects 'unknown', and that a successor input is admitted afterwards. | M |

### src/sdk-runtime.skill-invocation.test.ts (1 test) — explicit skill tool, then plan-mode block; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| skill tool completes, then plan mode blocks undo | PRODUCT | v2 run.startTool with tool 'skill'. The host-rpc run.startTool tests (around line 1987) do not cover skill. | S |

### src/sdk-runtime.stop-admission.test.ts (10 tests) — Session Stop admission and frontier; NOT_V1 dominant
| test or group | class | target / evidence | effort |
|---|---|---|---|
| each(shared) Stop under a write lock; unaccepted Stop on a completed Run; natural completion race; queued target terminates during admission; each(hydrated, persisted-only) foreign owner; atomic frontier; partial Stop fenced | NOT_V1 | Engine. | — |
| preserves shared daemon profile and run-control scope checks | V1_WIRE | The profile mismatch and grantedScopes 'session:observe' are v1-only. v2 has roles only (T01 access table). | — |
| transports Session Stop binding failures and receipts through the real shared dispatcher | V1_WIRE | Partly COVERED by host-rpc.test 'stops what a Session is doing only while the named Run is its current one' (stale_run, idempotent repeat). v2 session.cancel returns {} with no receipts. | — |
| accepts locked Session Stop over a real socket and replays its frontier after Runtime restart | ENGINE (+V1 socket) | The socket part is V1_WIRE. The frontier replay after restart is not covered elsewhere; move it to an engine test. | S |

### src/sdk-runtime.tool-invocation.test.ts (2 tests) — explicit tools without a model, owned Shell effects; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| explicit tools without a model over a v1 socket client | PRODUCT | v2 run.startTool. Cover: the read result; an image read surfaced as a view-item attachment (v1 readViewItem part 'attachment' + expectedImageSha256; in v2 check item attachments blobId + blob.read); plan-mode write denial [Blocked]; session.cancel stale_run; tool.finished events; and the durable transcript after restart. The runtime.capabilities equality is V1_WIRE. Open question: does a tool-produced image carry a blobId in the v2 view? | M |
| owned Shell effects; Stop kills the process tree under a foreign write lock; extension command via REPL executeCommand | PRODUCT + ENGINE | The stop/cleanup part is ENGINE. Check it against sdk-runtime.shell-cleanup.test.ts each(automatic, same-request) and child-shell-cleanup; equivalence under a foreign write lock is not confirmed. The REPL extension-command path goes through the v2 REPL plane executeTool -> run.startTool. | M |

### src/sdk-runtime-daemon-upgrade.test.ts (57 tests) — v1 launcher election: start, attach, refresh or refuse an older Host over v1 initialize/daemon.management.get/runtime.shutdown; V1_WIRE + PRODUCT (T13 launcher)
The v2 launcher now exists as src/host-launcher.ts (untracked). Its tests are src/host-launcher.test.ts (12) and src/host-launcher.decisions.test.ts (chooseHost / chooseReplacement tables). The PRODUCT rows below are launcher rules that the v2 launcher has in code but that no v2 test exercises.

| test or group | class | target / evidence | effort |
|---|---|---|---|
| L115 each x4 self-heals an idle v1 productHistory* Host | V1_WIRE | v1 capability keys. | — |
| L136 each bounds waiting for another launcher by timeout/cancel | PRODUCT | launchLocalHost acquireStartupGate + assertActive; untested. | S |
| L150 passive connect readiness without starting a Host | V1_WIRE | connectKodaXRuntime passive mode. | — |
| L166 each x3 Client startup independent of a throwing/rejecting/pending progress observer | PRODUCT | createClientStartupProgressReporter is shared by the v2 launcher and has no test of its own. | S |
| L189 lifecycle changes out of passive connections; L194 conflicting persistent + idle-exit intents | V1_WIRE | v1 option validation. v2 options are exitWhenIdle/persistent, and persistent wins by design. | — |
| L200 new interactive Host gets 30 s idle policy | COVERED | host-launcher.test 'starts a Host when none runs…' (orphanExitMs 30_000). Not replacing the same build: decisions 'the same build'. | — |
| L220 each x2 retained owner refuses idle-exit refresh; L242 orphan-exit requirement over persistent; L264 rebuild same-build Host missing orphan-exit; L289 busy same-build policy blocker | V1_WIRE | Driven by the v1 `daemonOrphanExit` capability. v2 decides by build identity only. | — |
| L304 attach same build from another installation under a legacy slot | PRODUCT | v2 ensureHost prepareRuntimeDaemonOwner for shared.profile != default; no v2 test. | M |
| L335 close stale attachment and revalidate the shared owner; L379 shared fence changed after discovery | PRODUCT | v2 sameHostStillServes with a shared owner; untested (host-launcher.test never sets a shared owner). | M |
| L356 each x2 recover a concurrent shared-storage winner (descriptor pending) | PRODUCT | v2 ensureHost catch -> waitForSessionStorageHost; untested. | M |
| L391 rediscover the canonical replacement of a legacy-slot Host | PRODUCT | Legacy slot path (T05). | M |
| L412 owner change between probe and initialization | COVERED | host-launcher.test 'looks again when the Host it reached is not the one it decided about'. | — |
| L428 deadline not extended across owner changes; L444 expired failure without rediscovering own Host | PRODUCT | v2 single deadline plus ensureHost catch; untested. | S |
| L461 each x2 close attachment when final owner check crosses timeout/cancel; L485 each x2 no attach after discovery crosses boundary; L503 cancel after closing a temporary attachment; L514 each x2 pending replacement initialize bounded | PRODUCT | v2 assertActive + handshakeTimeoutMs remaining + rpc.close in sameHostStillServes. Only 'reports a cancelled startup as cancelled' and the startup_timeout row exist. | M |
| L550 wait for shared owner descriptor (host_starting); L565 bound unpublished waiting, keep retryable cause | PRODUCT | v2 waitForSessionStorageHost; untested. | S |
| L576 refresh idle older Host by normal shutdown, wait for its process | COVERED | host-launcher.test 'stops an idle older Host of this installation, waits for its process…' and 'stops an idle older Host from before v2 over v1…'. The progress stage order is not asserted. | — |
| L596 original missing capability reported when diagnostic sink throws | V1_WIRE | v1 capability-check diagnostic. | — |
| L621 unconfirmed owner exit when shutdown consumes the deadline | PRODUCT | v2 waitForRuntimeDaemonOwnerExit(remaining); untested. | S |
| L643 automatic idle refresh for createKodaXRuntime({mode:'daemon'}) | V1_WIRE | Entry point deleted. | — |
| L655 each x8 preserve Host lifecycle through a rebuild refresh | PRODUCT (partly COVERED) | The 'explicit' rows are COVERED by 'keeps a retained Host retained'. The legacy/orphanVersion rows are v1-only. The 'service retention' row and the plain interactive/persistent rows have no v2 test. | S |
| L697 refresh same version from changed files | COVERED | decisions 'this installation rebuilt at the same version' + launcher stop test. | — |
| L716 transient competing connection; L732 concurrent inspection conflicts; L768 each x2 bounded inspection-conflict retries; L805 each x2 peer closes old transport; L826 corrupt management state not retried; L842 quiet time for slow preflight | V1_WIRE | v1 daemon.management.get read races. v2 host.preflight does not race this way; a v1 Host that other clients use is in decisions. | — |
| L877 same-version Host without build identity | COVERED | decisions 'a v2/v1 Host with no build identity'. | — |
| L893 attach compatible same-version Host from another installation | COVERED | decisions 'a v2 Host of another installation'. The 'runtime.daemon.compatible-host' diagnostic is not asserted in v2. | — |
| L917 each x3 attach compatible busy Host instead of waiting | COVERED | host-launcher.test 'uses a busy older Host as it is'. The Actor settlement row is v1-only. | — |
| L955 client opt-in to Actor settlement v3; L969 passive clients with a different build | V1_WIRE | v1 capability / passive connect. | — |
| L983 leave old Host alive when the installation changes during the shutdown preflight | PRODUCT | v2 reads launcherCurrent once per loop before preflight and does not re-check before host.stop. Either the rule was dropped or it needs a test. | S |
| L997 each x2 initialization conflict retries (ensure/connect) | V1_WIRE | v1 draining initialize conflict. | — |
| L1020 refuse an already loaded launcher after its installation changes | COVERED | decisions rows '…while this process runs an earlier build'. | — |
| L1026 each x5 leave a Host with a blocker alive | COVERED | decisions 'a busy v1 Host' + host-launcher.test 'refuses a busy Host from before v2…'. | — |
| L1041 never start through passive connect; L1046 competing-client retries bounded (v1 connected_clients) | V1_WIRE | Passive connect / v1-only path. | — |
| L1075 cancel contention backoff | PRODUCT | v2 pause() honors the signal; untested. | S |
| L1094 passive connection to an older compatible Host; L1109 incompatible passive connection | V1_WIRE | Passive connect. | — |
| L1116 each x3 never replace an incompatible Host | COVERED | decisions rows 'a newer v1 Host of this installation', '…not SemVer', '…another installation'. | — |
| L1129 each x2 attach compatible newer / 0.0.0 | COVERED | decisions 'a newer version of this installation', 'the same build'. | — |
| L1148 require normal management support before stopping | V1_WIRE | v1 capability. | — |
| L1157 each x2 refuse a missing or changed owner before shutdown | PRODUCT (changed owner COVERED) | 'never stops a Host whose process it cannot confirm' covers a changed owner. Missing lock owner -> retry 'checking' is untested. | S |
| L1168 no restart when the old process has not exited | PRODUCT | v2 replaceHost wait rejection; untested. | S |
| L1178 no restart after shutdown refused at draining | PRODUCT | v2 host.stop conflict -> retry 'checking' (different by design); untested. | S |

### src/sdk-session-commands.test.ts (2 tests) — REPL session commands routed through the Host; PRODUCT/COVERED
| test or group | class | target / evidence | effort |
|---|---|---|---|
| shows Host missing and operation failures through the production tree command binding | PRODUCT | Target: createReplSessionBindings over replHost. The v2 binding maps only conflict/entry_not_found to false and rethrows the rest (src/repl-host/sessions.ts). No v2 test checks that a missing entry prints 'Command failed: …No lineage entry matches', or that conflict / EACCES / connection-closed errors surface as 'Command failed: <message>' and not 'Tree entry not found'. Inject failures with a request wrapper, as sessions.test does around line 61. | M |
| routes session label/rewind/fork/recover/delete/compact through the Host | COVERED | src/repl-host/sessions.test.ts: 'reads the tree, labels an entry and moves between branches', 'takes back the newest turn…', 'forks, recovers and deletes', 'compacts with the leases the CLI lends'. Branch summarize is covered by host-rpc.test 'moves the conversation to another entry, once however often it is asked' (summarize:true -> branch_summary). The 'local FileSessionStorage never writes' check is v1-era single-writer plumbing with no v2 counterpart. | S |


Count = test entries (`it.each` counts once unless stated). host-rpc.test.ts line numbers are cited as `host-rpc:<line>`.

### packages/artifacts/src/client.test.ts (3 tests) — v1 Artifact port over KodaXProductClient; COVERED by the v2 host-port
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each 8 image cases (original/owned/foreign-call/foreign-run/unattached/missing/ambiguous/corrupt) | COVERED | packages/artifacts/src/host-port.test.ts 'reads the image by the blob its tool item names' + it.each foreign-run/two-items/missing/ambiguous/other-hash/corrupt/failed; host-rpc:2018 'serves the Artifact SDK an image by the blob on the tool item of its Run'. The v1 port (client.ts, reads `runs.await().result.messages`) is deleted with v1 | S |
| does not replay busy/disconnected/unknown Runs and stops only its own admitted Run | COVERED | host-port.test 'starts nothing again when the Host refuses the start' + 'stops only its own Run when the caller gives up…' | S |
| joins failed Stop even when the Run wait itself loses the connection | COVERED | host-port.test 'stops only its own Run…, and joins a Stop that failed' | S |

### src/acp-client-view.test.ts (6 tests) — ACP projection; v1 is only scaffolding (`toKodaXProductClient` + spies); PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 6 (mixed pages, continuous identities, interrupted/closed, full text, file a tool changed, no-progress/disappeared) | PRODUCT | Build a fake `AcpClientPlane` directly, or `createReplClientPlane` over `createKodaXHost().connect()` (prod path: acp_server.ts:681) | S |

### src/execution-config.test.ts (1 test) — per-Run capture of maxOutputTokens; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| the one test | ENGINE | Drop `toKodaXProductClient`; drive the fixture without daemon mode (or v2 config.update + input.submit). Not covered: sdk-runtime.config.test and host-rpc:4280 test persistence only | S |

### src/host-protocol/scenario.contract.test.ts (5 scenarios × 4 transports = 20 cases) — v2 contract scenarios; NOT_V1 except one row
| test or group | class | target / evidence | effort |
|---|---|---|---|
| 'v1 over IPC' row (v1Driver, `ipcHost(…,'v1')`), 5 cases | COVERED | Same 5 scenarios on v2 over memory/stdio/IPC. Remove v1Driver and the TRANSPORTS entry | S |
| other 15 cases | NOT_V1 | — | — |

### src/host-protocol-v1-removal.test.ts (3 tests) — v1 removal guard; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 3 | V1_WIRE | Deleted with v1, per the acceptance criteria | S |

### src/kodax_cli.daemon-smoke.test.ts (28 tests) — real-process Host lifecycle through CLI + SDK auto-start; half NOT_V1 (CLI already v2), half PRODUCT over v1 SDK
| test or group | class | target / evidence | effort |
|---|---|---|---|
| keeps child bootstrap output bounded; kills a timed-out node process tree; arbitrary KODAX_HOME; A2A port busy; self-stops an opt-in daemon before any client; win32 'reports cleanup failure rather than safe stop'; force-cleans stale ownership; refuses force stop of unverifiable pid; stop success vs failed final cleanup; persists failed outcome; 2× win32 force-reclaim; replacement takes ownership while old exits; no stale stop to a replacement (14) | NOT_V1 | CLI commands only (src/cli/host.ts already speaks v2: host.get/host.preflight/host.stop) plus lock/state helpers | — |
| does not become ready before initial A2A reconciliation | PRODUCT | `ensureKodaXRuntime({requirements})` + `admin.agentRegistrations.list` → `ensureKodaXHostClient` + `agent.registration.list`; drop the a2aConfigReconciler capability check | M |
| binds foreground daemon A2A config to --home | PRODUCT | `connectKodaXRuntime` + `daemon.inspect` → v2 connect + `host.get` integrations | S |
| hosts A2A serving inside the Host (T21) | PRODUCT | Asserts `ensureKodaXRuntime({daemonOrphanExitMs})` rejects 'retained' on an explicit Host. The v2 launcher instead adopts persistence (host-launcher.ts:197), so the assertion changes | M |
| SDK auto-start owns a daemon process outside the embedding process | PRODUCT | `createKodaXRuntime({mode:'daemon'})` → `ensureKodaXHostClient` + `extension.list` | S |
| retains an idle-exit Host when daemon start makes it persistent; self-stops a Space-managed daemon after its final client (2) | PRODUCT | v2 launcher `exitWhenIdle` uses a fixed IDLE_EXIT_MS=30s (host-launcher.ts:84); the smoke needs 5 s. Needs a test seam or longer tests | L |
| acts on the legacy-slot Host (Issues 406, 407) | PRODUCT | Passive `connectKodaXRuntime` → v2 connect to the legacy-slot Host; check that the v2 launcher finds that slot | M |
| process-distinct concurrent SDK starters elect one owner | PRODUCT | Two processes run `ensureKodaXHostClient` | S |
| counts process-distinct clients and retains one-way ownership across restarts | PRODUCT | `status.preflight().clientCount` / `daemon.shutdown` busy → `host.preflight.clients.length` / `host.stop` refusal (host-rpc:4038) | M |
| removes a killed client and reconnects the same instance without a ghost entry | PRODUCT | v2 `host.preflight.clients` has no instanceId/daemonConnectionId (host.ts:61), so only a count can be asserted | M |
| converges SDK clients and brokers a scoped credential without persistence | PRODUCT | v2 over IPC: `lease.register` credential + host_tool, `view.subscribe` in a 2nd process, one terminal Run, secret not on disk | M |
| resumes client-owned credential and Host Tool leases from a distinct process | PRODUCT | `lease.resume` over IPC from another process (host-rpc:4919 is in-memory, same instance) | M |
| prints JSON for real start/stop commands | PRODUCT | Only the `config.patch` via fixture `mode:'daemon'` is v1 → v2 `config.update`; the rest is CLI | S |
| shuts down a test-owned daemon when its watched parent exits | PRODUCT | `createKodaXRuntime({mode:'daemon'})` → `ensureKodaXHostClient` with the same env marker | S |

### src/kodax_cli.interactive-exit.test.ts (28 tests) — CLI exit/cleanup/setup lifecycle; NOT_V1
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 28 | NOT_V1 | REPL/print already run on v2 (`connectReplHost`, `runOneShotClientTask`). The harness mocks `ensureKodaXRuntime` only to assert it is NOT called (7 asserts): drop them at T15. Its `acquireRuntimeDaemonLease` mock returns `transport: {}` and must follow the lease shape when that changes | S (harness) |

### src/recovering-runtime-client.test.ts (11 tests) — v1 recovering client; V1_WIRE, v2 analogues in host-client.test
| test or group | class | target / evidence | effort |
|---|---|---|---|
| does not apply a stale Session Stop to a later Run (2) | COVERED | host-rpc:874 'stops what a Session is doing only while the named Run is its current one' (stale_run at 888) | — |
| does not resurrect a Host after explicit shutdown/requestExit (2) | COVERED | host-client.test 'does not open the link again after the client exits' | — |
| reopens REPL observations with a complete snapshot… | COVERED | host-client.test 'follows the view on the next connection' + 'following a Session view' group | — |
| automatically resumes the same CLI Run with fresh authorization… | COVERED | host-client.test 'continues the Runs a replaced Host left part-way, once…' + 'lends a continued Run what the caller says it borrows…' | — |
| survives a second Host loss (2); cancels unavailable startup on exit; reattaches live progress; retry/reject/close while reconnecting (3); graceful checkpoint pending; observation disposed/unavailable/authority (3); stop/cancel/missing-checkpoint/missing-authority/invalid-frame/mutation (6) | V1_WIRE | v1 recovery mechanics. v2 analogues: 'holds calls made while it reconnects', 'sends a call that lost its link again… same requestId', 'hands the caller an unknown outcome of a command not sent again' (the mutation case) | — |

### src/recovering-runtime-launcher.test.ts (2 tests) — v1 `ensureKodaXClient` launcher options
| test or group | class | target / evidence | effort |
|---|---|---|---|
| forwards the ordinary-question deadline (userInputTimeoutMs 0 / 300000) to a new Host | V2_GAP | `ensureKodaXHostClient` / host-launcher.ts take no `userInputTimeoutMs`. process.ts, kodax-host.ts and cli/host-serve.ts support it, but a v2 SDK auto-start cannot pass it | L |
| keeps the authenticated identity across Host connections (supplied=false/true) | PRODUCT | local-host-client.ts:44 mints `instanceId` once; assert in local-host-client.test that it is reused on reconnect (host-rpc:4919 covers the Host side) | S |

### src/runtime-daemon/client.resubscribe.test.ts (6 tests) — v1 observation resubscribe; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 6 | V1_WIRE | v2 analogue: host-client.test 'following a Session view' (subscribes again, reset, epoch, says why the first view never came) | — |

### src/runtime-daemon/client.test.ts (54 tests; 'runtime daemon client proxy' 52 + 'session view reconnect' 2) — v1 client proxy; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 54 (capability gating, upgrade_required, mapping, notifications, reverse-call dedupe, null→undefined, interaction skip reasons, view reconnect) | V1_WIRE | v2 analogues: host-client.test (leased key/tool answering, handler errors off the wire, view follow) and host-protocol/client.test (cancel, timeouts). v1 'timeout' skip reason is moot: v2 interaction allows only `skip` / `non_interactive` | — |

### src/runtime-daemon/client-event-cleanup.test.ts (1 test, 2 cases) — V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| reports failed event cleanup when closed before/after registration | V1_WIRE | v1 client only | — |

### src/runtime-daemon/client-subscriptions.test.ts (4 tests) — v1 workflow subscriptions; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 4 | V1_WIRE | v1 subscription lifecycle and old-Host capability; v2 follows workflows through the view | — |

### src/runtime-daemon/host.test.ts (32 tests) — Host process lifecycle; mixed, mostly PRODUCT S swaps
| test or group | class | target / evidence | effort |
|---|---|---|---|
| persists info to daemon.log; temp-file maintenance; win32 transient publication (254); win32 stopping publication failure (306); shares concurrent close attempts; retains ownership while cleanup pending; 4 diagnostics tests (1339/1372/1399/1442) (10) | NOT_V1 | — | — |
| quiesce: closes at the bound; does not quiesce again on retry; reports a failed quiesce (3) | NOT_V1 | Only the `startQuiesceHost` helper builds a v1 client; drop it | S |
| win32 rejects persistent ready publication failure (288); no endpoint when startup handoff cancelled (329) | PRODUCT | The v1 transport only checks that the endpoint is unreachable → `connectHostRpc` | S |
| restores %s summary credentials after A→B→close→A (manual/automatic) | PRODUCT | v1 credential.register/get + resumeScoped → v2 `lease.register`/`lease.resume` with compaction purpose. host-rpc:4919 (same-instance takeover) and host-rpc:1940 (compaction purpose) do not cover the A→B→A sequence | M |
| serves a hosted runtime over the local transport and releases ownership | PRODUCT | v2 token refusal, ping, host.logs | S |
| serves v2 next to v1 on the same endpoint; serves a connection another transport brings | PRODUCT | clientCount via daemon.preflight → `host.preflight.clients` | S |
| logs the v1 deprecation once per client instance | V1_WIRE | — | — |
| serves v2 over the network to JWT subjects | PRODUCT | The local v1 `daemon.integrations.get` part → `host.get` integrations | S |
| quiesces Runs and lets their state reach a client; keeps answering during quiesce (late request gets conflict) (2) | PRODUCT | v1 session.observe → `view.subscribe`; v1 run.start → `input.submit` | S |
| releases ownership on daemon.stop; scheduled daemon.stop cleanup failure; stops with only fenced Actor trees (3) | PRODUCT | → `host.stop` | S |
| counts logical clients instead of sockets and stops on the real idle shutdown | PRODUCT | `host.preflight.clients` has no principalId/daemonConnectionId (count only); probe connections are restricted (connection.test 'limits a probe connection…'); the idle `runtime.shutdown` path needs a v2 trigger (last client exits) | M |
| reports optional integration degradation without making the daemon unhealthy | PRODUCT | `host.get` integrations; host-rpc:3950 covers part | S |
| advances management revision for daemon-owned background changes | PRODUCT | The management revision is v1-only. Assert the blockers/pendingBackgroundWork via `host.preflight` or the `observeHost` document | M |
| retains run results across client reconnects | COVERED | host-rpc 'says what a finished Run answered and used, across a Host restart' + 'tells every reader of a Session how its last Run ended…' | — |
| broadcasts session events to multiple clients | PRODUCT | Two v2 clients on `view.subscribe` (host-rpc:1218 'shows a question to those attached…' is close but not the same) | S |
| lists and answers pending permissions after a client reconnects | PRODUCT | v2 `interaction.list` + `interaction.respond` after reconnect (host-rpc:1218/1322 are close) | S |

### src/runtime-daemon/host-rpc.test.ts (174 tests) — v2 peer over the engine fixture; NOT_V1
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 174 | NOT_V1 | `createKodaXRuntime({sharedDaemonHost:true})` without daemon mode; the `mode:'daemon'` hits are ownerPolicy fields. Describe names 'served by the v1 implementation' (e.g. :168, :3216) are stale; rename them at T15 | S (rename) |

### src/runtime-daemon/lifecycle.test.ts (15 tests) — Host health probe; mostly NOT_V1
| test or group | class | target / evidence | effort |
|---|---|---|---|
| asks the Host over v2 who it is; opens a %s probe with the purpose (2) | NOT_V1 | — | — |
| takes a credential the v2 Host refuses as a reachable mismatch | NOT_V1 | Drop the `createTransport` stub | S |
| claims ownership when no state; reclaims missing-state lock; cleans stale state; does not claim a live pid with unreachable endpoint; maps endpoint paths (5) | NOT_V1 | Throwing or unused createTransport stubs; drop them | S |
| asks a Host from before v2 over v1 | V1_WIRE | probeV1 fallback | — |
| observes the same owner becoming ready during its authenticated probe; does not promote a replacement %s from an unauthenticated descriptor (2) | PRODUCT | Switch to `dial: fakeHost` | S |
| marks endpoint identity mismatch; marks initialize token mismatch (2) | PRODUCT | `resolveRuntimeDaemonOwnership` with fakeHost | S |
| holds temporary client admission before checking startup identity | COVERED | 'asks the Host over v2 who it is while the probe holds the connection open' + 'opens a %s probe with the purpose' | — |
| observes a healthy daemon through initialize handshake identity | COVERED | Same v2 test (identity from the v2 initialize) | — |

### src/runtime-daemon/manager.test.ts (12 tests) — `acquireRuntimeDaemonLease` (kept for `host serve`, but `lease.transport` is v1); PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| starts one shared Host after an abandoned inline owner (ownerPolicy via daemon.management.get → read the policy file); attaches without a 2nd owner; shares attached shutdown, keeps transport for retry (needs v2 host.stop); concurrent starters converge; isolates endpoints by home; claims startup lock after waiter disappears; keeps alive when original client detaches; releases only through explicit shutdown (8) | PRODUCT | Verify through `connectHostRpc` + `host.preflight`/`host.get`/`host.stop`, or on-disk state, once the lease stops returning a v1 transport | S/M |
| starts over a Host left by a previous container, PID namespace off the wire | PRODUCT | Assert `host.preflight.owner` (pid/createdAt/processStartIdentity) has no pidNamespace | S |
| tool limit host.json fixes; shares concurrent owned-host shutdown (2) | NOT_V1 | — | — |
| round-trips failed run Errors through a real daemon socket | V1_WIRE | v1 error serialization; v2 uses outcome.failure (host-rpc:891) | — |

### src/runtime-daemon/process.owner-exit.test.ts (7 tests) — replacing a stopping/unhealthy owner; launcher rules on the v1 lease path
| test or group | class | target / evidence | effort |
|---|---|---|---|
| recovers shared storage while the original PID is a zombie (linux) | NOT_V1 | Drop the throwing createTransport | S |
| waits for actual process exit and never kills a live owner | NOT_V1 | `waitForRuntimeDaemonOwnerExit` only | — |
| waits for a $status owner (reachable=…) to exit before acquiring a replacement (3 cases) | PRODUCT | Uses `acquireRuntimeDaemonProcessLease` (v1-only, sdk-runtime.ts:6788) + `initialize`. host-launcher.test has 'stops an idle older Host… waits for its process', but not the stopping/draining-owner wait with `host_stopping`/`host_starting` stages | M |
| re-observes an unhealthy owner; still refuses a persistently unreachable owner; reports cancellation while re-observing; cancels an in-flight probe after %i failures (4) | PRODUCT | Move to host-launcher(.decisions).test on `ensureRuntimeDaemonProcess`; only the cancellation case is partly covered ('reports a cancelled startup as cancelled') | M |

### src/runtime-daemon/schema.test.ts (24 tests) — v1 schema; V1_WIRE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all 24 | V1_WIRE | v2: methods.test, connection.test (strict params) and methods.contract.json. Check that 'keeps Agent credential authority outside the model-visible spawn input' also holds for the v2 `actor.spawn` schema (leases are a separate field) | — |

### src/runtime-daemon/server.test.ts (76 tests; describe 'runtime daemon dispatcher' + 1 top-level) — the v1 dispatcher; V1_WIRE 38 / COVERED 21 / PRODUCT 17
| test or group | class | target / evidence | effort |
|---|---|---|---|
| Host output schemas at registration; v1 key request; observe-only Skill preparation; preparation cancel; writtenFiles serialization (2 cases); no-role connection; mutations without envelope + operations.get (T25); agent-family mutations (T30); profile mismatch; every declared method routed; every mutation domain (T25); invocation preparations; capability claims vs authorization; server-issued scopes; paged transcript scope; oversized legacy transcript; capability advertisement ×5 (2262, 2280, 2294, 2309, 2332); control frames reuse ids; observation cancel until acked; orphan-exit capability; win32 spoofed Job marker; canonical aliases; retired agentTasks; retired Run input warnings; strips learning owner (v2 input.submit has no such fields); run error JSON shape (v2: host-rpc:891); invalidation notification + delivery failure (v2 views use `sessions.observeView`, which has no invalidation); context diagnostic gating; config/MCP/command/skill/artifact routing; client-minted permission retired (35) | V1_WIRE | — | — |
| after-turn continuation (T25); queues an interrupt (T25); waiting_agent/recovering input (2 cases) (3) | V1_WIRE | v1-only `run.input.submit`. v2 delivery/stale_run: host-rpc:874/888, 938, sdk-client.steer.test | — |
| lends no key/tools to a client that asked to exit | COVERED | host-rpc:4964 'takes no lease from a client that asked to exit…' | — |
| retires the old connection when the same identity takes over | COVERED | host-rpc:4919 | — |
| external Agent registration conflicts; registration ownership + revision-CAS fields (2) | COVERED | host-rpc:4556 'registers an external Agent under the conditions a manager sets' | — |
| initialize required / double initialize; params + results schema (2) | COVERED | connection.test 'refuses every other method until the handshake is done', 'refuses a second handshake', 'rejects params the method does not define…', 'refuses to send a result that does not match the contract' | — |
| configured token required; right-length wrong token (2) | COVERED | host.test v2 wrong-token test + connection.test | — |
| user connection kept to the data plane | COVERED | host-rpc:923, 1530, 4193 | — |
| service cannot answer a person's interaction | COVERED | host-rpc:1218 (service handshake lacks interaction.respond, :1244) | — |
| approval decision as a security event | COVERED | host-rpc:1412 | — |
| reverse-bridge state changes behind the draining fence | COVERED | host-rpc:4964 + 3814 | — |
| settings patch without a revision | COVERED | host-rpc:1475 (ifRevision optional, :1466) | — |
| interrupt fenced to the current Run | COVERED | host-rpc:874 (stale_run) | — |
| manual compaction credential target (T31/T25) | COVERED | host-rpc:1940 (the minted `compact_[hex32]` id is a v1 detail) | — |
| startup admission without business requests or retention | COVERED | host-rpc:4130 'counts a startup connection as a client while it only probes' + connection.test 'limits a probe connection…' | — |
| run.start/run.await; shared retained results (2) | COVERED | host-rpc 'says what a finished Run answered and used…' / 'tells every reader of a Session how its last Run ended…' | — |
| session diagnostics contract | COVERED | host-rpc:4082 'captures a support bundle and the code index state of a Session' | — |
| typed permission decisions | COVERED | host-rpc:1322 + 1412 | — |
| Product catalog probes via a Host-owned operation target (T12, top-level) | COVERED | host-rpc:4372 'asks a provider which efforts a model takes…' (lease target operation `provider.reasoning.probe`, :4394) | — |
| cancels the underlying %s preflight scan (3 cases) | PRODUCT | `request.cancel` on `host.preflight`; connection.test covers cancellation in general only | S |
| Agent revision fences, stale follow-up → conflict | PRODUCT | `actor.followup` with a stale `ifRevision` (actor.ts:309/320). host-rpc:3589 tests idempotency only | S |
| session admission on observation and interaction paths | PRODUCT | `interaction.list` is COVERED by host-rpc:3165 'keeps a side chat to whoever opened it'; `view.subscribe` is missing from that list → add it | S |
| service connection naming no token subject | PRODUCT | No v2 refusal test found (host-rpc:5398 only tests the positive case) | S |
| records who a Run acts for, separate from the client instance | PRODUCT | v2 Run origin {principalId, subject} exists (host-rpc:2082 uses it as a fixture); assert two persons + one service get distinct principals | M |
| after-turn input only for an exact Actor durability-unknown Run | PRODUCT | The rule lives only in server.ts:1954-2000 (v1 `run.input.submit`). Verify v2 `input.submit` after_turn + targetRunId reaches it; otherwise it is a gap | M |
| binds reverse calls to one Run without degrading the MCP snapshot | PRODUCT | v2 `lease.register` host_tool + MCP server, check `mcp_search` output; no v2 test | M |
| OAuth refresh via the scoped broker (T07); cloud credentials (4 cases, T08) (2) | PRODUCT | `bindOAuthCredentials`/`bindCloudCredentials` over `createHostCredentialService(v2 client)` (pattern at host-rpc:5296) | M |
| scoped credential bound to the exact admitted Agent turn | PRODUCT | Partly host-rpc:3567; turn-bound target not asserted | S |
| host tool names that collide with registered tools | PRODUCT | `lease.register` host_tool collision; no v2 test found | S |
| a %s may not retain an idle-exit Host (observer/probe/startup) | PRODUCT | Extend host-rpc:4141 with the probe and startup purposes | S |
| closes a Session observation that resolves after cancellation | PRODUCT | `view.subscribe` cancelled while opening must close the observation; connection.test:241 covers connection close only | S |
| cancels waiters without cancelling Runs | PRODUCT | `request.cancel` on `run.wait`/`actor.wait` leaves the Run going; host-rpc:764 covers the timeout only | S |
| keeps the Runtime failure code %s on the wire (3 cases) | PRODUCT | v2 `input.submit` while the Session is recovering → conflict/not_found codes; view.test:12 covers the recovery code only | S |
| blocked terminal facts through await | PRODUCT | v2 outcome `code:'blocked'`, `effects:'known'`, message; no v2 test | S |
| redacted config and provider/model catalogs | PRODUCT | `config.get` hides apiKey/nested token; partly host-rpc:4280/4344 | S |

### src/session-input-queue.test.ts (21 tests) — queued-input persistence; NOT_V1 except one oracle
| test or group | class | target / evidence | effort |
|---|---|---|---|
| 20 tests | NOT_V1 | — | — |
| reads a stored input by its own schema, accepting what the v1 schema accepted… | ENGINE | Replace the `RUNTIME_DAEMON_METHOD_SCHEMAS['input.submit']` oracle with expected booleans per STORED_INPUTS entry (5 accepted) | S |

### src/session-view.run-failure.test.ts (1 test) — provider failure becomes a retained, redacted error item; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| the one test | PRODUCT | `createKodaXHost().connect()` + `view.subscribe` + `run.wait` outcome.failure; persists across reopen, secret redacted, no "continue" prompt. Near host-rpc:891 (httpStatus) but not the same | M |

## Totals (529 entries)
V1_WIRE 140 · COVERED 36 · PRODUCT 74 · ENGINE 2 · V2_GAP 1 · NOT_V1 276

### src/sdk-runtime.test.ts (354 tests per `vitest list`; 314 `it` declarations, it.each expanded) — engine tests for createKodaXHostRuntime (Sessions, Runs, recovery, actors, queue, permissions, memory, providers, workflows); dominant class NOT_V1 (319). v1 reaches in only through a block of v1 connect/capability tests at the top (lines 355-1500), two capability tests at 3859/3890, and four mixed tests that add a v1 leg to an engine test.

How the file reaches the engine: every test except the ones below calls `createKodaXRuntime` from `../tests/runtime-fixture.js` without `mode: 'daemon'` (that is `createKodaXHostRuntime`). `sharedDaemonHost: true` (9135, 16828-18303, ...) is an engine option and does not touch v1. The nested describe "Stop on a Run whose owner was unconfirmed at startup" (2644-2790, 8 tests) uses a raw TCP liveness socket, not v1. The shared helper `shutdownRuntimeDaemon` (line 20459) sends raw v1 `initialize` + `runtime.shutdown`. It is used only by tests 1026, 1118, 1181 and 1309 and goes when they do.

| test or group | class | target / evidence | effort |
|---|---|---|---|
| All tests not listed below (319 cases, incl. 2644 nested describe, 8 tests) | NOT_V1 | Fixture without daemon mode. Grep hits on `"session.`, `transport`, `method` in 1499, 1636, 1658, 3426, 3509, 3548, 4887, 8123, 8343, 12583, 12894, 12951, 13122, 13848, 14364, 15954, 16111, 16378, 20129 are event types, provider transports or file-tail helpers, so they are false positives. | — |
| v1 capability-requirement fail-closed group, 14 cases: 355 "fails closed when a connected Runtime lacks a required capability", 387 "legacy conversation history contract", 425 "safe management contract", 454 "daemon client inventory only when ... opts in", 488 "resilient integration configuration", 517 "managed Run durability", 546 "authoritative shutdown verification", 575 "fenced external Agent administration", 607 "versioned Actor control plane", 636 it.each v4/v5 "outdated text authority", 670 "Runtime event coalescing", 705 "accepts a newer Runtime Auto guardrail capability", 737 "rejects Runtime Auto guardrail v1 ..." | V1_WIRE | Fake v1 transport answers `initialize` with v1 capability keys. The tests cover `requirements`/capability-floor checks in connectKodaXRuntime / createKodaXRuntime({mode:'daemon'}). v2 negotiates by protocol version in the handshake, so these keys do not exist in v2. | — |
| 1087 "fences an attach-only Windows execution client from a protocol-8 sandbox daemon" (runIf win32) | V1_WIRE | Same mechanism (v1 `sandboxRuntime` capability key) | — |
| 3859 "fails closed when a daemon lacks Actor settlement convergence", 3890 "lets a client require Actor settlement convergence v3" | V1_WIRE | Same mechanism (v1 `actorSettlementConvergence` key). Reached via the fixture's re-exported `connectKodaXRuntime`. | — |
| 769 "exports daemon protocol schema artifacts from the runtime SDK entrypoint" | V1_WIRE | Tests the RUNTIME_DAEMON_METHODS / RUNTIME_DAEMON_PROTOCOL_SCHEMA exports | — |
| 786 "creates a daemon-mode runtime client through the daemon transport", 849 "... through a local endpoint", 907 "connects daemon-mode SDK clients through the home's Host endpoint" | V1_WIRE | Check v1 `initialize` params (token, clientInfo, capabilities, profile/endpoint), the v1 socket server and default-endpoint resolution | — |
| 977 "rejects a home Host endpoint that reports another slot", 1003 "does not check the slot of a Host named by an explicit transport" | V1_WIRE | v1 connect-path profile check on the `initialize` identity. v2 picks the slot in the launcher instead (src/host-launcher.ts, `identity_mismatch`; host-launcher.test.ts "looks again when the Host it reached is not the one it decided about"). | — |
| 1406 "retires client-minted permission requests on the daemon wire (T14)" | V1_WIRE | Checks that v1 `permissions.request` is refused with `client_upgrade_required`. v2 has no client-minted permission method. | — |
| 1460 "rejects trusted owner policy on an ordinary daemon client transport" | V1_WIRE | Rejects execPolicy/autoReview on a v1 attach transport. v2 has no such option, so there is nothing to reject. See the gap at 1118. | — |
| 1026 "auto-starts a local daemon host by default for daemon-mode SDK clients" | COVERED | src/local-host-client.test.ts "starts the Host of a home, and starts it again and follows the Session when that Host dies" covers auto-start, the lock owner and a v2-only log. src/host-launcher.test.ts "starts a Host when none runs and connects the client to it" and "uses a busy older Host as it is" cover attach to a running Host. One leg is not covered by name: the Host outlives its first client (non-exitWhenIdle). Its nearest test is host-launcher.test "asks the Host to keep running for a persistent client". | — |
| 1181 "uses homeDir as the default session storage root when sessionsDir is omitted" | ENGINE (mixed) | The first half is the engine (fixture, `<home>/.kodax/sessions`) and stays. The daemon half only repeats it through a v1 auto-started daemon. Drop that half, or have kodax-host.test assert the sessions dir under `home`. | S |
| 1309 "shares Space-style SDK control-plane access across daemon clients" | PRODUCT | Two clients on one Host. Covered legs: shared session list, settings update/get (host-rpc.test "shows in the Session view what is in effect, and sends a change to those subscribed"), provider/command/skill catalogs (`provider.list`/`command.list`/`skill.list`) and status (`host.get`). Rewrite as two `createKodaXHost().connect()` clients. The `artifacts.create`/`artifacts.get` leg (a shared artifact registry) has no v2 method because v2 attaches by `localAttachments`/`blob.*`, so drop that leg (see note). | M |
| 7017 "searches exact compacted history through the Runtime session service" | PRODUCT (mixed) | The engine half (transcriptSearch / transcriptEntryChunk) stays. The tail uses the v1 product adapter `toKodaXProductClient(runtime)`: `searchHistory` hits summarised-away (pre-compaction) text, a chunked `readHistoryEntry` rebuilds a 150k entry, and after 6 min it returns `resync_required`. v2 has `history.search` (scope 'all') + `item.read`, but host-rpc.test "finds what was said and reads the page around it" only searches active history. No v2 test covers compacted-history search, chunked item.read of a transcript item, or snapshot-expiry resync. Port the tail to the in-memory Host. | M |
| 13451 it.each case `leases` of "handles %s at a dead owner generation checkpoint without replaying admission" (1 of 12) | PRODUCT | Wires the v1 dispatcher, v1 client, reverse bridge and product adapter. Recovery of a Run whose checkpoint `requiresCredential`+`requiresHostTools` is refused without leases, then succeeds with fresh credential + Host Tool leases. The queued input is consumed and the fresh tool is executed. v2 has `run.recover {leases}` and `KodaXHostClientOptions.recoveryLeases`, but host-rpc.test run.recover tests (2095-2160) all use `requiresCredential:false`. Target harness: host-rpc.test describes "v2 credential leases served by the v1 reverse bridge" / "v2 Host Tool leases ..." + `run.recover`. | M |
| 13451 other 11 cases (resume, stop, session-stop, earlier-session-stop, session-stop-repair, session-stop-unverified-owner, concurrent, changed-history, queue-save-failure, claim-save-failure, withdrawn-steer) | NOT_V1 | Engine fixture only | — |
| 13927 it.each x3 "preserves {exact,lower_bound,unknown} capacity rejection facts across daemon await, status, and events" | V2_GAP | Engine + `startRuntimeDaemonHost` + v1 `connectKodaXRuntime` over IPC. Asserts that `failureDetail.contextOverflow` {contextWindow, inputTokens, inputTokensKind} survives the run result, `runs.get` and the `run.failed` event. v2 `RunOutcome.failure` (src/host-protocol/run.ts; host-rpc.ts `runOutcome`) carries kind/stage/code/safeMessage/detail/retryAfterMs/historyRejected/providerRequestId/httpStatus but no contextOverflow, and nothing in src/host-protocol mentions it. The engine side is already tested (13848 and the capacity tests above it). | L |
| 1118 "bootstraps trusted daemon policy only for a new owner and rejects policy on attach" | V2_GAP | A trusted execPolicy (adminRules, trustedProjectRoots) and autoReview (administratorPolicy, modelGuidance) are applied only when this client starts a new Host. An attach with different policy is refused and an attach with empty policy is accepted. v2 has no way to supply this: `ensureKodaXHostClient`/`launchLocalHost` and `CreateKodaXHostOptions` (src/kodax-host.ts) take no policy. Only the v1 launcher's owner bootstrap (`consumeRuntimeDaemonOwnerBootstrap` in src/cli/host-serve.ts, via `KODAX_DAEMON_SERVE`) carries it. ADR text at docs/ADR.md:453 calls this a preserved contract. | L |
| 17239 it.each case `product-ipc` of "resolves live Auto reviewer settings again at a Bash host boundary" | PRODUCT | Changes `autoModeClassifierModel` mid-Run via the v1 `connectKodaXClient` over a real `startRuntimeDaemonHost` endpoint. Swap to `connectHostRpc` + `session.settings.update` (v2 settings.ts has `autoModeClassifierModel`). The engine behaviour is in the `runtime` case. | S |
| 17239 case `runtime` | NOT_V1 | Engine fixture only | — |

Totals (test cases): NOT_V1 319, V1_WIRE 25, PRODUCT 4, V2_GAP 4 (1118 + 13927 x3), ENGINE 1, COVERED 1 = 354.

Notes
- Shared artifact registry: the v1 `artifacts.create/get` used in 1309 has no v2 method. It is probably intentional (v2 uses localAttachments/blob), but no ADR line confirms it.
- `shutdownRuntimeDaemon` (20459) and `wrongSlotIdentity` (20451) at the end of the file are v1-only helpers. They go with the V1_WIRE/COVERED tests.


Notes that apply to the whole group:
- `createCliClientPlane` (src/cli-client-plane.ts) has no production caller any more; the REPL ships `createReplClientPlane` (src/repl-host/plane.ts) over a v2 client. Its only user is `recovering-runtime-client.test.ts`, so it goes at T15. The input-queue recall cases that sat in its test file moved to `packages/repl/src/ui/client-input-queue.recall.test.ts` (2026-12-03).
- v2 `run.get` Run has no `workMode`, `effectiveConfig` or `toolScope`; v2 SessionPolicy `tools` is names-only (src/session-policy.ts builds the ceiling without toolMetadata).
- `tests/sdk-contract-host.fixture.ts` (child engine + `startRuntimeDaemonHost`) already serves v2 on the same IPC endpoint, so it can be reused as the v2-over-IPC harness (`connectHostRpc`).

### tests/ama-product-admission.test.ts (2 tests) — legacy `sa`/`mode:'coding'` callers are admitted as AMA managed_task; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| legacy config/setting `agentMode:'sa'` → Run runs as `managed_task`, agentMode not persisted | ENGINE | engine fixture without daemon: `runs.acceptInput`/`runs.start`, assert managed path + settings file. Partial: src/sdk-runtime.test.ts "tells the caller which retired Run inputs it ignored" (warnings only, not the config.json/admission path). Drop the `view.settings.agentMode==='ama'` assert (v2 retired agentMode from settings/views, RETIRED_SETTINGS in repl-host/plane.ts) | S |
| deprecated `mode:'coding'` routed to AMA | ENGINE | same; partially covered by the same sdk-runtime test (warning) | S |

### tests/first-turn-wire-inventory.test.ts (1 test, 30 cells) — first-turn provider wire inventory across entry points; mostly NOT_V1
| test or group | class | target / evidence | effort |
|---|---|---|---|
| 26 cells driven by `runKodaX` / `runManagedTask` | NOT_V1 | no v1 involved | — |
| 4 runtime-host cells: `createCliClientPlane(toKodaXProductClient(runtime))` | PRODUCT | swap to `createReplClientPlane` over `createKodaXHost().connect()` — that is the plane the REPL actually ships; today the test protects a plane with no production caller | M |

### tests/sdk-client-contract.e2e.test.ts (2 tests) — Partner ceilings / Coder work modes and Actor turn resume across an independent Host process; PRODUCT + V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| Partner ceilings + Coder work modes across an independent Host process: catalog, ceilings, host tool, actor | PRODUCT | v2 over IPC (sdk-contract-host.fixture + `connectHostRpc`): `session.create` policy{agentProfile, verification, tools}, `lease.register` host_tool, `actor.spawn` capabilities.tools; `config.readEffective` → `config.get` | L |
| same test: asserts `runs.read().workMode` and `effectiveConfig.modelToolScope` | V2_GAP | v2 Run has no workMode/effectiveConfig/toolScope. Either assert on the provider wire (tools sent) or move the scope assertion to ENGINE | M |
| "resumes the same dedicated Actor turn after Host process death with fresh scoped authority" | RETIRED (ADR-095): rewritten in T14 to assert the turn and its Run end `interrupted` | `actor.followup` has no `resumeCheckpoint`; a lease on a `current_turn` is refused with `invalid_params`; `recovering` phase + `contextRecovery.checkpoint` read via `connectKodaXRuntime`. Engine path (`followup(...resumeCheckpoint)` → `session.resumeCheckpointTurn`, sdk-runtime.ts ~16775) is reachable only from v1 (server.ts:2667, runtime-daemon/client.ts:1384) | L |

### tests/sdk-history-first-read.e2e.test.ts (1 test) — first history read after cold topology-lock recovery, paging consistency across two clients and Host generations; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| cold topology lock recovery + `history.read` paging identical for two clients + second Host generation | PRODUCT | v2 launcher (`ensureKodaXHostClient`, T13) + `history.read` + `host.stop`; not covered (host-rpc.test.ts has no topology-lock case) | M |

### tests/sdk-host-output-schema.e2e.test.ts (1 test) — a Host tool's outputSchema is disclosed by mcp_describe without executing it; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| host tool with outputSchema → `mcp_describe` disclosure, no execution | PRODUCT | v2 over IPC: `lease.register` host_tool with outputSchema; not covered in host-rpc/host-client tests | M |

### tests/sdk-input-recovery.e2e.test.ts (6 tests) — durable input withdrawal/recovery across Main crash and Host crash; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| durable idempotent withdrawal: full text + attachments returned, peer gets the same, survives Host restart, resubmit after withdraw answers withdrawn | PRODUCT | v2 `input.submit`/`input.withdraw` (localResult carries localAttachments) over IPC. Partly covered by host-rpc.test.ts "queues an input behind a Run and gives it back when withdrawn" (one Host, no restart, no attachments, no peer) — not the same edge cases | M |
| same test: probe of v1 capability `productInputRecovery` | V1_WIRE | delete | — |
| Main crash recovers an unconsumed input without replacing the Host | PRODUCT | needs sdk-input-main.fixture rewritten for v2 (stable instanceId/instanceSecret, leases instead of executionBindings) | L |
| corrupt withdrawal record retained, blocks only its Session | ENGINE | engine fixture, seed corrupt record, assert other Sessions unaffected | M |
| committed withdrawal recovered after the success frame is lost and the Host crashes (incl. recalled image older than paste TTL reaches provider) | PRODUCT | frame-dropping proxy must parse v2 JSON-RPC lines; IPC harness | L |
| rebind only the original pending intent | PRODUCT | v2: resubmit same inputId with different leases instead of v1 executionBindings conflict. Engine rebind covered at unit level src/session-input-queue.test.ts:63 "retains rejected queued intent across restart and reports a cleared error only after original-principal rebind" and :99; product edge not covered | M |
| old array queue through cold recovery + concurrent withdraw | ENGINE | engine fixture (T03 old-format read); unit analogue session-input-queue.test.ts:337 reads stored input, but not cold recovery + concurrent withdraw | M |

### tests/sdk-profile-contract.e2e.test.ts (13 tests: 1 + it.each×3 + it.each×9) — execution profile ceilings at root/Actor and their retention through Host recovery; ENGINE + V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| "uses the Host catalog and enforces root and Actor ceilings…": root + Actor tool ceilings | PRODUCT | `session.create` policy.tools + `actor.spawn` capabilities.tools over v2 | L |
| same: per-Run narrowing (ROOT_DENY → tools ['read'] for one Run) | V2_GAP | `input.submit` and `run.startTool` carry no tools narrowing (host-rpc.test.ts "lets a service narrow one Run…" covers budget/prompt only) | L |
| same: frozen tool metadata (extension re-registered as mutates-fs stays excluded under original authority) | V2_GAP (owner decision) | v2 policy ceiling is names-only; v1 froze toolMetadata via `createExecutionToolPolicy` (src/execution-profile.ts) | L |
| same: `effectiveConfig`/toolScope asserts; effectiveConfig retained across Host restart | V2_GAP → ENGINE | not on v2 Run; move to engine fixture | M |
| same: `capabilities.sessionAdmission` probe | V1_WIRE | delete | — |
| it.each×3 "routes root recovery fixture requests by their intent" | NOT_V1 | fixture self-test via fetch only | — |
| it.each×9 "retains the original root … ceiling after Host recovery with a … profile": recovered Run keeps original tools/agentProfile/verification/metadata, uses fresh lease, ignores fresh profile | ENGINE | engine restart + `runs.recover`; collapse to ~2 ENGINE cases + 1 v2 `run.recover {runId, leases}` case. Related: host-rpc.test.ts "keeps the policy through Runs, a Host restart and a fork" (policy persistence, not recovery of an in-flight Run with fresh lease) | M/L |
| same group: fresh-profile variants (wider/narrow/empty/persona-only/none) | V1_WIRE | mechanics of the per-execution `authorizeExecution` callback; v2 fixes policy per Session, only leases are fresh at `run.recover` | — |

### tests/sdk-repo-intelligence.e2e.test.ts (1 test) — repo intelligence inspect/prewarm across two clients without provider calls; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| inspect/prewarm, disabled status when mode off, concurrent prewarm from two clients equal, zero provider requests | PRODUCT | v2 `repo.intelligence.inspect`/`prewarm` + `stats.requests`; mode set via v2 settings. Partly covered by host-rpc.test.ts "captures a support bundle and the code index state of a Session" (shape + idempotent prewarm), not disabled-mode or concurrent two-client | S/M |

### tests/sdk-script-lifecycle.e2e.test.ts (1 test) — stopping a yielded Script; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| stop a yielded Script → outcome interrupted; two clients read identical history while a view is subscribed | PRODUCT | v2 in-memory or IPC: `run.stop`, `run.get` outcome, `history.read` ×2, view subscription | M |

### tests/sdk-skill-failure.test.ts (1 test) — untrusted Skill and real provider failures are classified before/at the provider; ENGINE
| test or group | class | target / evidence | effort |
|---|---|---|---|
| Skill outside trusted discovery fails skill_load/local_execution before any provider call; real 401/429/network classification | ENGINE | engine fixture `runs.start` with options.context.skillInvocation. Engine coverage is mocked only (sdk-runtime.test.ts "preserves serialized local Skill failure facts (%s) through status, diagnostics and restart") — real trusted-source rejection not covered | M |
| client re-reads of the failure via `connectKodaXClient`/`connectKodaXRuntime` | PRODUCT | v2 `run.get` outcome.failure{kind, stage, code, skillName, httpStatus} (v2 cannot send skillInvocation, but projects the result) | S |

### tests/sdk-workflow-final.e2e.test.ts (9 tests: it.each×5 + it.each×3 + 1) — Workflow final result persistence and worktree cleanup across disconnect/crash; ENGINE + PRODUCT + V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each×5 "persists Workflow %s after disconnect and a cold Host restart": cleanup receipts/worktrees | ENGINE | engine fixture; crash case needs a child process. Partial: packages/coding/src/workflows/cleanup.test.ts (retry, unreferenced-only, partial resume), src/sdk-runtime.generation-actors.test.ts:78 leaf resume | L |
| same group: result read | PRODUCT | v2 `workflow.start` (trusted script{manifest, source}) + `workflow.get` (runDir localResult, result, artifacts) | L |
| same group: `history.items[].taskResult` (source workflow, status, artifactRefs) | V2_GAP | v2 ViewItem has no taskResult | M |
| it.each×3 "preserves another client project worktree…" | ENGINE | not covered: cleanup.test.ts has no peer-project or junction-alias case | L |
| "registers cleanup before the terminal event even if the independent Host crashes inside its listener" | ENGINE | needs crash-on-workflow-terminal child (sdk-contract-host.fixture) | L |
| `RuntimeDaemon(Disconnect|Transport)Error` name checks | V1_WIRE | delete | — |

### tests/sdk-work-mode-authorization.e2e.test.ts (5 tests: it.each×2 + 1 + it.each×2) — a trusted client requires a work mode; admission refuses before model/Skill hooks; V2_GAP
| test or group | class | target / evidence | effort |
|---|---|---|---|
| all tests: `requiredWorkMode` via `createExecutionProfile` + `executionBindings`, error `execution_mode_mismatch`, queued input keeps admissionError | V2_GAP | v2 has no way for a client to require a work mode (no policy.workMode / input requirement). Behaviour itself is ENGINE (admission before model/Skill hooks); v2 Input already has `admissionError` to project it | L |
| workMode lock conflict on settings update | PRODUCT | expressible in v2: settings `workMode` + `workModeLocked` | M |
| `productExecutionModeConstraint` capability probe | V1_WIRE | delete | — |

### tests/sdk-work-mode-recovery.e2e.test.ts (3 tests: it.each×2 + 1) — persisted requiredWorkMode survives cold recovery; V1_WIRE (2026-12-03: `requiredWorkMode` is retired with v1, gap 7; T15 replaces the file with one legacy-read test)
| test or group | class | target / evidence | effort |
|---|---|---|---|
| it.each×2 "retains the original Agent constraint on cold recovery into %s" | ENGINE | engine fixture with seeded status.json / generation-recovery.json / pending inputs | M |
| "keeps a cold mixed pending queue separated…" | ENGINE | unit analogue src/session-input-queue.test.ts:6 "keeps a restored mode floor as a batch boundary after rebinding both inputs to one static authority"; provider-wire + history asserts not covered | M |
| note | — | after T15 requiredWorkMode can only come from old persisted records; owner must decide: add to v2 policy or retire (then these become legacy-read tests) | — |

### tests/sdk-input-main.fixture.ts (helper) — child "Main" submitting inputs over v1 for sdk-input-recovery test 2; PRODUCT
| test or group | class | target / evidence | effort |
|---|---|---|---|
| `connectKodaXClient` + `executionBindings.register`(businessBinding) + submit on IPC message | PRODUCT | rewrite as v2 child: `connectHostRpc`/`ensureKodaXHostClient`, `lease.register`, `input.submit` with leases, stable instanceId/instanceSecret | M |

### tests/fixtures/product-client-types/consumer.ts (helper, type-level compile check run by scripts/build-dts.mjs:243-246) — `@kodax-ai/kodax/client` compiles without Node ambient types
| test or group | class | target / evidence | effort |
|---|---|---|---|
| v1 type asserts (`createExecutionProfile`, `capabilities.supports`, `requirements`, `@ts-expect-error toKodaXProductClient`, …) | V1_WIRE | delete with v1 | — |
| packaging invariant: client entry compiles with `types: []`, lib ES2022+DOM | PRODUCT | keep; rewrite against v2 exports (`createKodaXHostClient`, `connectKodaXHost`, `ensureKodaXHostClient`, `HostProtocolError`); update build-dts.mjs if the path changes | M |

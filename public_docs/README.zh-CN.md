# KodaX 文档

面向 KodaX 用户、产品客户端集成方和受信 Host 开发者的文档。

本预发布开发树（`v0.8.0-alpha.1` / `KodaX-next-dev`）仅运行 Host 协议 v2（`kodax/2`，revision `8`；v1 已于 `FEATURE_314` 移除），采用五个核心工作区包架构（`FEATURE_322` 拆出 `@kodax-ai/host`，要求 Node `>= 22.4.0`），并包含共享本机 Host stdio 桥接（`kodax host connect --stdio`，`FEATURE_341`）、跨进程 `host_tool` 多模态图片返回（`FEATURE_342`）、语言无关 Host 协议契约与一致性夹具（`FEATURE_343`）、纯笔记记忆（`FEATURE_309`）、会话唤醒（`FEATURE_323`）、TUI v2 与 REPL 交互视觉统一（`FEATURE_324`/`333`）、默认两态 `toolMode`（`script` 默认、`direct` 可切回；支持 `--script` / `--no-script`、`/script [on|off]` 与可折叠 `script_exec` 卡片，ADR-101）、延迟工具加载与 `toolCallId` 租约关联（ADR-105）、Auto 审查目标事实（`reviewFacts` / `describeForReview`，ADR-103）、工具驱动的 `endRun` / `handoff` 与 `run.pause`/`run.resume`（ADR-098/102）、`readOnlyRoots` / `writableRoots`（ADR-099）、扩展 `tool:after` / `path:read` 钩子与 `provider.verify`（ADR-100）、跨场景审美提升与内置 `visual-craft` Skill（ADR-106）、子代理身份与长耗时 `host_tool` 取消/预算/私网策略（ADR-107）、多模态原生视频输入（ADR-108）、Script 纯 Guest 截止时间与会话级 `maxBashTimeoutSeconds`（ADR-109）、MCP 实时进度与资源 URI 模板（ADR-110）、一等公民 ACP 会话持久化与控制面（ADR-111）、`session.goal.update` 以及 npm 12 供应链安全与 OIDC 自动发包（`FEATURE_262`）。本树已合入 `v0.7.97` 正式版的全部修复（公开 npm `latest` 仍为 `v0.7.97`）。

`v0.7.97` 在 rc.11 之后回移了三组来自 `KodaX-next-dev` 的修复：Windows Shell 加固（`powershell` 与 `pwsh` 命令以 UTF-16LE Base64 的 `-EncodedCommand` 运行；`cmd.exe` 遇到 heredoc、多行内联脚本或原始换行时直接失败，不再静默截断）；确定性的工具调用循环熔断；压缩保留尾部最多 25,000 token；重复失控的 Provider 流被中止（`RUNAWAY_STREAM`）；新增 `context.allowBackgroundShell` 宿主选项；同一 Session 发给模型的工具列表保持不变，压缩摘要请求复用已缓存的前缀，并新增 `baseProvider` 与 `cacheAffinityKey`；同时修复 CRLF 文件归一化编辑（Issue 444）、未设置推理强度在常开思考模型上的兼容（Issue 445）、无图像输入模型拒绝图片 `read`、Skill 符号链接越界拦截、MCP 凭据目录保护、KodaX 顶层状态目录匹配、`kodax execpolicy check --permission-mode`、Session 视图重试/恢复提示排序与 Host 启动并行重构。`v0.7.97-rc.11` 让 Windows 上的 Host 直接从安装目录运行原生 helper，启动时不再写 `%LOCALAPPDATA%`，原生 helper 失败时给出不可重试的具体错误码（Issues 476-479，ADR-104）；`v0.7.97-rc.10` 把 Full Access 的询问收窄到删除重要文件夹（ADR-092），Full Access 直接写入 `extensions/` 与 `integrations/`（ADR-091 修订），`minimax-coding` 新增 `MiniMax-M4` 并移除 M Plan 不再列出的模型，不再向排除了 `spawn_agent` 的应用声明"无法委派"（Issue 458），工作区外已批准改动的 `undo` 可以执行（Issue 463），Host 从自身配置读取 Auto 审查模型（Issue 469）；`v0.7.97-rc.7` 把 KodaX 状态写入分为三档（ADR-091：记忆与运行中的 Host 状态一律拒绝；凭据、`config.json`、执行策略、`extensions/`、`integrations/` 与项目 `.kodax/` 需要用户逐次批准；其余照旧），Full Access 在无法撤销的 Shell 命令前询问用户（ADR-092），Edits 与 Plan 的权限决定可授权其放行的那一次文本写入，`~` 与临时目录别名在权限检查和文件工具中统一解析，A2A 服务不再阻塞 Host 启动，失败时给出修复方法并自动重试（Issue 457，ADR-093）；Windows 沙箱启动探针改从 Shell 自身目录运行，按用户安装不再误报需要设置（Issue 456）；`v0.7.97-rc.6` 把工作预算改为按模型轮次计（Run 及子代理合计，默认 500 轮，450 轮时询问），图片 token 按实际发送尺寸和模型像素上限估算，Run 结果不再携带已保存的 Session 状态，超过 8 MiB 的 daemon 帧只让该请求失败（`response_too_large`），Script 调用记录用大小和哈希代替内联 base64 图片（Issues 451-454，ADR-088、089、090）；`v0.7.97-rc.5` 处理请求图片尺寸限制，并为被持续拒绝的历史提供恢复入口（Issues 449-450：请求中超过 8000 px 的图片按比例缩小，模型从未接受过的图片在 400/413/422 时先缩小重试再省略，同一会话连续两次同样失败时提示 `/recover`），CLI 包体上限改为回归绊线（ADR-086），许可文本为 KAI-FCL 1.1；`v0.7.97-rc.4` 修复 Windows 沙箱 setup 的 UAC 同意问题（Issue 448：整个 setup 只弹出一次 UAC，同意等待有独立的 10 分钟计时，失败带稳定的错误码，并提供 setup 进度阶段）；`v0.7.97-rc.3` 按需披露 MCP 细节（`mcp_search` 结果带参数签名，`mcp_describe` 一次最多接受 10 个 id，被拒绝的调用返回输入 schema，服务器行可带缓存的用途说明），并按目标工具注解约束 `mcp_call`（Plan 与 Edits 直接执行只读且非破坏性的工具，Edits 对其他 MCP 工具先询问；`enabledTools`/`disabledTools` 隐藏工具；ADR-083），Windows 沙箱 helper 的写入与监督不再经过 PowerShell（Issue 443），多个独立修复按每个修复一条 writer lane 分发（ADR-084），GIF、动画 WebP 与视频按时间戳采样为时序证据（FEATURE_320）；`v0.7.97-rc.2` 落地 RepoIntel 阶段 0（默认工具面只保留 git 能回答的问题：`auto` 模式下提供 `repo_overview`、`changed_scope` 与 `changed_diff`；语义工具与后台索引需要 `repoIntelligenceMode` `full`/`light`；索引迁移至 `<config home>/repo-intelligence/`），修复推理回放缺陷（Issues 441-442：其他模型的推理不再变成回复正文，Gemini/pi-messages 将外来工具调用回放为真实调用而非 `<prior_tool_call>` 文本），并在 `zhipu-coding` 上架 `glm-5.4`；`v0.7.97-rc.1` 刷新模型目录（Claude Fable 5.2、带逐模型 effort 声明的 GPT-6.x 系列，默认模型切换为 `claude-sonnet-5-5` 与 `gpt-6.2-sol`）并修复后期的 Provider、Host 与 REPL 问题（Issues 431-440）：原生 Claude 模型接受强制工具调用，OpenAI 严格工具 schema 自动回退非严格，重试分类只重试真实的瞬时错误形态，扩展内部工具调用不再出现在 Session 视图，Windows 进程树改经原生 sandbox helper 读取（bash 不再阻塞 Host 事件循环约一秒），内存评审扫描只锁定存在过期声明的 Session 且回执在任务完成后才通告，Host 与 CLI 不再被反复的 Git/PowerShell 探测阻塞，REPL 流式回复不再跳动且在 Host 视图显示前即回显已提交输入；`v0.7.97-beta.13` 修复 Space 集成问题并降低 Session 读取成本（Issues 424-430）：旧 Host 退出后清理失败的客户端退出不再阻塞后续启动（仅 `host_shutdown_verified` 证明旧退出，遗留缺口作为 ready/start_or_connect 的 reason 返回），带预备提示词的托管 Run 保存并发送用户的原话，`runs.start` 对退役输入给出 `warnings`，daemon 将 Runtime 错误码映射为协议错误码（原始码保留在 `data.conflict`/`data.reason`），集成健康状态不经 preflight 即可读取（`integrationConfigResilience.healthQuery`），preflight 复用缓存的 Session 列表与 Actor 元数据并重试繁忙 Session，Session 首行读取从 4KB 起步，畸形记录警告每进程按计数只报告一次，Run 进行中的展示历史检查点改为追加有界增量而不再每 500ms 重写整个 Session；`v0.7.97-beta.12` 让每个根 Run 使用托管 Worker 并与 Space、REPL 共享同一套工具文案（FEATURE_311，SA 模式退役），在 `actorSettlementConvergence:3` 下让每个 Stop 得到最终结局，失败的 Run 在 `failure.detail` 中报告真实原因，Provider 请求携带 `X-Session-Id`（UUIDv7 Session id），A2A Task 不再读写宿主所有者的记忆；`v0.7.97-beta.11` 保证 Run 写入期间 Session 历史可读（旧缓存页、条目块与游标在 Run 写入时保持有效，被其他写入者阻塞的读取返回 `writer_active`），并使 Skills 工具中立（`allowed-tools` 不再限制工具、钩子或动态上下文），Session 视图保留失败 Run 的错误条目，`ask_user_question` 在部分回答结果中给出被跳过问题的 `unanswered` 文本；`v0.7.97-beta.10` 新增合并输入确认：`ClientViewItem.inputIds` 在 Host 将多条排队输入合并为一条 canonical 用户消息时逐个点名（头部即 `inputId`），客户端据此退役各输入的 pending 气泡，且 Host 重启不再把已合并的非头输入恢复为 `queued`；`v0.7.97-beta.9` 新增数据根目录迁移（FEATURE_306：`resolveKodaXHome` 与 `copyKodaXDataRoot`），`inputs.withdraw` 可撤回尚未投递的 `steer` 输入，另一客户端仍连接时客户端退出的停止请求会立即被拒绝（Issue 410），相对路径的 `KODAX_HOME` 会被忽略并给出警告；`v0.7.97-beta.8` 修复了 Windows daemon 启动可靠性（Issue 409）：fail-closed 启动路径改用随包的原生 helper 验证并托管 kill-on-close Job，不再通过 PowerShell 编译 C#，失败启动保留清理句柄并串行化同槽位准入，`child_exit` 可重试；`v0.7.97-beta.7` 修复了 Space 集成报告中的图片投影、附件读取与扩展审批归属问题（Issue 408）：用户图片的观测标签离开视图、历史与搜索正文，Host 附件读取覆盖 PNG、JPEG、WebP 和 GIF 并返回实际 mediaType，只读视觉工具解析为 `read` 能力，扩展审批携带逐扩展的结构化归属；`v0.7.97-beta.6` 改为每个 `KODAX_HOME` 一个 Host：SDK 入口与 `kodax host`（当时名为 `daemon`）、`a2a serve` 命令删除了 Host 位置的 `profile`（破坏性变更），Space 与 CLI 跨安装共用一个兼容 Host，独立二进制的 Linux 下限降至 glibc 2.17，Session 设置不再随共享的用户默认值变化；`v0.7.97-beta.5` 合入了 SDK 基础加固（扩展 `tool:before` 覆盖所有分发路径并失败即阻止、模型不能写入 agent home 的扩展与集成目录、`web_fetch` 拒绝云元数据地址与公网到内网的重定向）、代理与私有 CA 支持、扩展请人批准单次调用、持久的视觉观测与 Managed Run Context 复用，并修复 Windows 沙箱、冷启动与 agent home 保留问题；`v0.7.97-beta.4` 修复了 Space SDK 指令与历史记录客户端契约（AGENTS-only 编辑器加载、标签指令加载器、带修订围栏的历史契约 v2（Fork/Rewind/Retry 轮次目标）、双向分页与可取消读取、带类型的能力检查及可选的 Launcher 要求）；`v0.7.97-beta.3` 修复了长上下文恢复（有界读取、自适应 compaction 预算和严格完整摘要解析）、持久化独立 Actor 结算、首次 Run 工作模式锁定和保存的 Session 历史记录（`productHistoryLocation` 与 `productHistoryTurnResolution`），并经过中断退出恢复及 DOCX/LibreOffice 证据验证；`v0.7.97-beta.2` 强化了 Script 执行可靠性（无碰撞 VM 调用路径、带类型的程序数据、原生工具名 wire 保真、可选 sourceContent 和按需 outputSchema、缺失 Node global 的上下文引导）以及共享 Host 恢复和 Workflow 完成修复；`v0.7.97-beta.1` 完成了 Space 侧 Host 执行与 Session 接缝（主 Skills 默认使用消费时执行绑定、Quick Ask Session 提升、重定向边界恢复和原子化核心配置发布）；`v0.7.97-alpha.12` 将公开产品执行收敛到独立共享 Host，并落地了 FEATURE_302 提供商/OAuth 凭据一致性栈及 Claude 5.5 历史记录支持；`v0.7.97-alpha.11` 添加了显式 Agent/Coding/Script 工作模式，并刷新了 Ark、MiMo 和 MiniMax 目录；`v0.7.97-alpha.10` 在 Host 重启后继续检查点 Run，扩展了实时上下文容量恢复，新增 Kimi K3.1 提供商路由和答案感知 AskUser 跳过策略；`v0.7.97-alpha.9` 通过规范元数据准入检查将不可读 Session 记录正文与 Run 列表/Daemon 检查隔离；`v0.7.97-alpha.8` 将 Artifact SDK 内置到主包（`/artifacts*` 子路径，Node floor 20.16，无独立 artifacts npm 包）；`v0.7.97-alpha.7` 跨 Daemon Profile 解决了共享 Session Host 所有权问题，包括可重试的启动/连接超时、空闲 Host 退出和有界 Windows 附加。npm 发布为独立的维护者操作。历史发布说明不覆盖当前客户端契约，也不表明包已发布。

对于 TUI、桌面/IDE 客户端和共享 Session 自动化，从 `@kodax-ai/kodax/client` 开始。Host 负责执行、设置和持久化。独立库和受信 Host API 保持为独立集成层。SDK 和 CLI 启动共享 `onStartupProgress`，包括实际 Host `initializing/phase` 观测值；这些不构成就绪状态，也不添加额外探针。

## 入门指南

会话工作模式（Agent、默认 Coding 和实验性 Script）、一致的问题结果、保存的原始工具读取、结构化任务报告和估算 token 流式进度在 `v0.7.97-alpha.11` 中发布；统一 Host 切换和提供商/OAuth 凭据一致性在 `v0.7.97-alpha.12` 中发布；Space 执行和 Session 接缝在 `v0.7.97-beta.1` 完成；Script 执行可靠性强化和共享 Host 恢复修复在 `v0.7.97-beta.2` 发布；长上下文恢复、持久化 Actor 结算及保存历史记录位置/轮次解析在 `v0.7.97-beta.3` 发布；指令与历史记录契约 v2 修复在 `v0.7.97-beta.4` 发布；扩展策略加固与单次批准、代理/私有 CA 支持及持久视觉观测在 `v0.7.97-beta.5` 发布；每个 `KODAX_HOME` 一个 Host 并删除 Host 位置的 `profile` 在 `v0.7.97-beta.6` 发布；Space SDK 图片投影、附件读取与扩展审批归属修复在 `v0.7.97-beta.7` 发布；Windows daemon 原生 Job 启动修复在 `v0.7.97-beta.8` 发布；数据根目录迁移与 steer 撤回在 `v0.7.97-beta.9` 发布。请阅读 [SDK 概览](sdk/overview.zh-CN.md)、[SDK 迁移指南](../docs/SDK_MIGRATION.md)和[每个 KODAX_HOME 一个 Host](../docs/SDK_MIGRATION.md#one-host-per-kodax_home-profile-removed)以了解兼容性和独立库边界。首次读取延迟历史追踪见 Issue 371。

- [概述](./getting-started/overview.zh-CN.md) — KodaX 是什么，与同类工具的对比
- [安装](./getting-started/installation.zh-CN.md) — npm、单体二进制、从源码构建
- [快速开始](./getting-started/quickstart.zh-CN.md) — 你的第一个会话

## 配置

- [提供商与 API Key](./configuration/providers.zh-CN.md) — 16 个内置提供商别名
- [自定义提供商](./configuration/custom-providers.zh-CN.md) — OpenAI/Anthropic 兼容端点
- [配置文件](./configuration/config-files.zh-CN.md) — config.json、分文件、环境变量
- [权限模式](./configuration/permissions.zh-CN.md) — Plan / Edits / Auto[LLM] / Full Access + Exec Policy
- [沙箱](./configuration/sandbox.zh-CN.md) — 可选的 OS 级隔离（ASRT）
- [记忆](./configuration/memory.zh-CN.md) — 跨会话笔记、后台学习、`/memory`

## SDK

- [SDK 概览](./sdk/overview.zh-CN.md) — 安装、包入口、v2 Host 客户端与进程内使用的区别、数据存放位置。
- [Host 客户端](./sdk/host-client.zh-CN.md) — 连接 Host、跟随会话、提交输入、回答交互。
- [Host 平台](./sdk/host-platform.zh-CN.md) — 角色、Session 策略、租约、子 Agent、A2A 与 ACP。
- [进程内使用](./sdk/in-process.zh-CN.md) — 在你自己的 Node 进程里运行 KodaX。
- [可选模块](./sdk/optional-modules.zh-CN.md) — Artifact SDK、沙箱和媒体输入。
- [Host 协议 v2 参考](./sdk/host-protocol-reference.md) — 全部方法，由代码生成（英文）。
- [SDK 迁移指南](../docs/SDK_MIGRATION.md) — 新旧调用对照、生命周期和迁移验收（中文）。
- [客户端契约](../docs/CLIENT_CONTRACT.md) — 完整产品方法清单、观测、历史记录与错误语义。
- [Artifact SDK](../docs/ARTIFACT_SDK.md) — 可选独立包、共享 Host/Node 配置、九项操作、格式支持、证据与视觉审阅限制。

## 部署

- [运行 KodaX Host](./deployment/host.zh-CN.md) — host.json、Token、生命周期、健康检查、容器与服务、Web UI 安全（`v0.8.0-alpha.1`）。
- [远程访问](./deployment/remote-access.zh-CN.md) — 经隧道和设备配对，从手机访问自己的 Host（`v0.8.0-alpha.1`）。

## 使用指南

*（更多独立指南即将发布：CLI 参考、REPL 命令、会话、多 Agent、技能、扩展、MCP、A2A、仓库智能、记忆、工作流、Compaction、Doctor、工具参考。当前 Skill SDK 语义见嵌入指南。）*

## 参考

*（即将发布：故障排查、FAQ、对比、许可证。）*

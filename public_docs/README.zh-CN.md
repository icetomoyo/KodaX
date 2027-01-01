# KodaX 文档

面向 KodaX 用户、产品客户端集成方和受信 Host 开发者的文档。

## 当前基线（`v0.8.0-beta.1` 预发布）

当前开发树（`v0.8.0-beta.1`；公开 npm `latest` 仍为 `v0.7.97`）仅运行 Host 协议 v2（`kodax/2`，revision `13`；v1 已于 `FEATURE_314` 移除），采用五个核心工作区包（`llm`、`agent`、`coding`、`host`、`repl`）加可选 `artifacts` 工作区，要求 **Node.js `>= 22.4.0`**。

`v0.8.0-beta.1` 支持仅供本次 Run 使用的临时图片（`kodax/2` 修订版 12）。修订版 13 支持通过 `budget.maxProviderAttempts` 限制每轮模型生成的请求次数，并通过 `activity.providerRetry` 查看重试状态。发送新字段前请检查握手协商出的修订版。

`v0.8.0` 系列核心能力：

- **Host v2（`kodax/2` rev 13）与传输层**：共享本机 Host stdio 桥接（`kodax host connect --stdio`）、进程内 Host 库（`createKodaXHost`）与私有 stdio 子进程（`spawnKodaXHostClient`）、跨进程 `host_tool` 多模态图片返回（`blobId` + `.media` 持久化）、语言无关协议契约与一致性夹具、精确 Runtime Skill 解析与条件式受管准入（`skill.resolve` + `input.submit({ skill })`）、按能力门控的 Agent 提示词与请求级 `prompt.ephemeral`（rev 12 新增 Run 级瞬态多模态图片）、泛型 `Promise<Leaf<T>>` / `serialScope` / 温热 QuickJS Worker 复用（rev 11），以及每轮物理尝试次数预算 `budget.maxProviderAttempts` 与 `View.activity.providerRetry` 重试视图（rev 13）。
- **运行时与 REPL**：两态 `toolMode`（默认 `script`，可切回 `direct`）、纯笔记记忆（`FEATURE_309`）、会话唤醒（`FEATURE_323`）、统一 TUI v2（`FEATURE_324`/`333`）、一等公民 ACP 会话持久化（`FEATURE_340`）、MCP 实时进度与资源 URI 模板（`FEATURE_319`）、原生视频输入（`FEATURE_338`），以及 npm 12 `--ignore-scripts` 供应链安全与 OIDC 自动发包（`FEATURE_262`）。
- **版本历史**：`v0.8.0-beta.1`、`v0.8.0-alpha.*` 与 `v0.7.97` 系列的逐版本详情请查阅 [CHANGELOG.md](../CHANGELOG.md)。

对于 TUI、桌面/IDE 客户端和共享 Session 自动化，请从 `@kodax-ai/kodax/client` 开始。若从 `v0.7.x` 跨版本升级，请先阅读[从 v0.7.x 跨版本升级到 v0.8.0](./getting-started/installation.zh-CN.md#从-v07x-跨版本升级到-v080)与 [SDK 迁移指南](../docs/SDK_MIGRATION.md)。

## 入门指南

- [概述](./getting-started/overview.zh-CN.md) — KodaX 是什么，与同类工具的对比
- [安装与升级](./getting-started/installation.zh-CN.md) — npm、单文件二进制、源码构建与 `v0.7.x → v0.8.0` 升级指南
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
- [Host 协议 v2 规范](./sdk/host-protocol-spec.zh-CN.md) — 语言无关行为规范（`kodax/2` revision 13）。
- [Host 协议 v2 参考](./sdk/host-protocol-reference.md) — 全部方法，由代码生成（英文）。
- [SDK 迁移指南](../docs/SDK_MIGRATION.md) — 新旧调用对照、生命周期与 `v0.7.x → v0.8.0` 迁移核对表。
- [客户端契约](../docs/CLIENT_CONTRACT.md) — 完整产品方法清单、观测、历史记录与错误语义。
- [Artifact SDK](../docs/ARTIFACT_SDK.md) — 可选独立包、共享 Host/Node 配置、九项操作、格式支持、证据与视觉审阅限制。

## 部署

- [运行 KodaX Host](./deployment/host.zh-CN.md) — `host.json`、Token、生命周期、健康检查、容器与服务、Web UI 安全（`v0.8.0`）。
- [远程访问](./deployment/remote-access.zh-CN.md) — 经隧道和设备配对，从手机访问自己的 Host（`v0.8.0`）。

## 使用指南

*（更多独立指南即将发布：CLI 参考、REPL 命令、会话、多 Agent、技能、扩展、MCP、A2A、仓库智能、记忆、工作流、Compaction、Doctor、工具参考。当前 Skill SDK 语义见 SDK 指南。）*

## 参考

*（即将发布：故障排查、FAQ、对比、许可证。）*

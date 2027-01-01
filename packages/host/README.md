# @kodax-ai/host

KodaX 的统一 Host 引擎、协议 v2（`kodax/2`）服务端与客户端、传输层、沙箱与会话存储工作区（`FEATURE_322` 拆出）。源码开发时可从 `@kodax-ai/host` 引入；npm SDK 用户安装单包 `@kodax-ai/kodax`，通过 `/client`、`/browser`、`/runtime`、`/session`、`/sandbox` 或 `/a2a` 子路径使用。

## 概述

`packages/host` 依赖 `@kodax-ai/llm`、`@kodax-ai/agent` 与 `@kodax-ai/coding`，**不依赖 `@kodax-ai/repl` 或根 CLI**，为所有产品表面（CLI、REPL、KodaX Space、ACP、A2A 与第三方嵌入方）提供单一执行与持久化权威：

- **Host 引擎与库入口**：`createKodaXHost({ home })`（进程内内存传输）、`kodax host serve --stdio`（私有子进程）与 `kodax host serve`（共享 IPC / WebSocket / HTTP+SSE 监听）共用同一份引擎与 `kodax/2` 契约。
- **Host 协议 v2（`kodax/2`，当前 revision 13）**：`KodaXHostClient`、严格 schema 编解码、幂等 `requestId`、乐观并发 `ifRevision`、视图快照与增量 patch（`view.subscribe` / `view.patch`）、多模态工具图片与瞬态 Blob（rev 8 / rev 12）、精确 Skill 解析与条件式准入（rev 9）、按能力门控的 `prompt.ephemeral`（rev 10）、`serialScope` / 温热 QuickJS Worker（rev 11）以及 `budget.maxProviderAttempts` 与 `View.activity.providerRetry`（rev 13）。
- **无界面服务（`./headless`）**：配置读写、自定义提供商、MCP 集成管理、权限模式、信任边界与本地会话存储（`FileSessionStorage`）。
- **平台安全与隔离**：ASRT OS 级 Shell 沙箱、受信原生文本事务、凭据代理与 A2A 服务/客户端。

## 安装 / 导入

```bash
npm install @kodax-ai/kodax
```

```typescript
import { ensureKodaXHostClient, spawnKodaXHostClient } from '@kodax-ai/kodax/client';
import { createKodaXHost } from '@kodax-ai/kodax/runtime';
```

仓库内部开发可直接使用 workspace 包名与子路径：

```typescript
import { createKodaXHost } from '@kodax-ai/host';
import { createKodaXHostClient } from '@kodax-ai/host/host-client';
```

## 导出子路径（Workspace 内部）

- `.`：进程内 Host 工厂与核心类型（`kodax-host.ts`）
- `./host-protocol`：`kodax/2` 协议编解码、方法 schema 与版本常量
- `./host-client`：通用 `KodaXHostClient` 与传输适配
- `./headless`：面向 REPL / CLI / 工具链的无界面配置、权限与会话服务

## 构建与测试

```bash
npm run build -w @kodax-ai/host
npx vitest run packages/host/src
```

## 相关文档

- [SDK 概览](../../public_docs/sdk/overview.zh-CN.md)
- [Host 客户端指南](../../public_docs/sdk/host-client.zh-CN.md)
- [Host 协议 v2 规范](../../public_docs/sdk/host-protocol-spec.zh-CN.md)
- [客户端契约](../../docs/CLIENT_CONTRACT.md)

## License

[KodaX-AI Fair Core License (KAI-FCL) 1.1](../../LICENSE). KodaX 0.7.70 and later
are source-available / fair-core, not OSI open source. Commercial or managed
use requires KodaX-AI authorization. Earlier released Apache-2.0 copies keep
their existing license.

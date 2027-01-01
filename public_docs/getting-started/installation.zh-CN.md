# 安装与升级

## 快速安装（npm）

```bash
npm i -g @kodax-ai/kodax
# 或安装最新的 v0.8.0 预发布版：
npm i -g @kodax-ai/kodax@beta

# 选择任意一个有 API Key 的提供商（`kodax setup --help` 列出所有提供商）：
export ZHIPU_API_KEY=...        # ANTHROPIC_API_KEY / OPENAI_API_KEY / DEEPSEEK_API_KEY /
                                # KIMI_API_KEY / KIMI_CODE_API_KEY / QWEN_API_KEY /
                                # QWEN_TOKEN_API_KEY / ZHIPU_CODING_API_KEY /
                                # ZAI_CODING_API_KEY / MINIMAX_CODING_API_KEY /
                                # MIMO_API_KEY / MIMO_CODING_API_KEY / ARK_CODING_API_KEY

kodax
```

进入 REPL 后用自然语言提问即可。如果没有支持的 API Key 环境变量，KodaX 仅打印各平台配置说明后退出，不创建配置文件，也不收集 Key。设置变量后，关闭当前终端，重新打开一个，再运行 `kodax`。

如需重新运行配置向导，使用 `kodax setup`；添加自定义提供商使用 `kodax setup --custom`；查看完整帮助使用 `kodax setup --help`。

### 供应链安全

自 `v0.8.0-alpha.1` 起，KodaX 不需要任何依赖安装期生命周期脚本：`npm i -g --ignore-scripts @kodax-ai/kodax` 可干净安装；官方 npm 发行版通过 GitHub Actions OIDC 发布并附带 SLSA 溯源签名（可用 `npm audit signatures` 校验）。

### 首次运行与可选沙箱依赖

交互式设置会检查一次可选的 ASRT 沙箱就绪状态（缺少沙箱依赖不影响常规权限模式）。各平台可选依赖如下：

- **Windows**：无需额外软件，运行一次 `kodax sandbox setup`（弹出一次 UAC）；健康代际升级会保留原有沙箱 SID。
- **macOS（Apple Silicon）**：执行 `brew install ripgrep`（系统自带 Seatbelt `sandbox-exec`）。
- **macOS（Intel `x64`）**：Homebrew 已停止提供 Intel macOS bottle；请从 `ripgrep` 官方 GitHub Release 下载预编译归档并放到 `/usr/local/bin`（或 `PATH` 中其他目录）。
- **Linux**：安装 `bubblewrap`、`socat` 和 `ripgrep`。同时宿主内核/安全策略需允许非特权 user namespaces；KodaX 仅做诊断，不修改系统策略。

## 单文件二进制（无需 Node.js）

从 [GitHub Releases](https://github.com/icetomoyo/KodaX/releases) 页面下载 Bun 编译的独立压缩包，支持 `win-x64`、`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`。请完整解压并保持主程序与随包原生辅助文件（如 `kodax-windows-sandbox.exe`、trusted-text addon）在同一目录中，无需安装 Node.js。

## 从源码构建

```bash
git clone https://github.com/icetomoyo/KodaX.git
cd KodaX
npm install --ignore-scripts
npm run build
npm link
```

## 从 v0.7.x 跨版本升级到 v0.8.0

`v0.8.0` 是一次包含破坏性变更的中型版本升级，移除了 Host 协议 v1、旧版受治理记忆及若干已弃用的 CLI 写法。支持从 **`v0.7.79` 及以上版本**直接就地升级（更早的 `0.7.x` 请先备份 `~/.kodax` 并查阅 [CHANGELOG.md](../../CHANGELOG.md)）。

### 升级步骤

1. **备份数据目录（建议）**：如需保留回退到 `0.7.x` 的可能，请先备份 `~/.kodax`（或 `$KODAX_HOME`）。
2. **升级 Node.js（仅 npm 安装）**：将 Node.js 升级至 **`>= 22.4.0`**（单文件二进制不依赖 Node.js）。
3. **停止所有运行中的 KodaX 实例与 Host**：先关闭共享同一 `KODAX_HOME` 的 REPL、ACP 编辑器会话和 KodaX Space 窗口，再停止后台 Host：
   - 在 `0.8.0-alpha.*` / `0.8.0-beta.*` 上执行 `kodax host stop`；
   - 在 `0.7.x` 上请先停止旧版后台进程后再覆盖安装。
   - **Windows 注意**：运行中的 Host 会在安装目录内占用原生辅助程序，未退出全部 KodaX 进程前覆盖安装会触发 `EPERM`/`EBUSY`。
4. **更新包或二进制（同步升级共用客户端）**：执行 `npm i -g @kodax-ai/kodax`（预发布通道用 `@kodax-ai/kodax@beta`）或替换解压后的独立归档。若同一 `KODAX_HOME` 还接入了 KodaX Space、ACP 编辑器或自研 SDK 客户端，需一并升级，因为 `v0.8.0` 仅使用 `kodax/2` 协议。
5. **升级后健康检查**：
   ```bash
   kodax --version
   kodax doctor
   kodax doctor --native-text
   kodax sandbox doctor
   ```

### 自动迁移项与需人工适配项

| 维度 | `v0.8.0` 变更内容 | 升级处理方式 |
|---|---|---|
| **运行时底线** | Node.js 要求升至 `>= 22.4.0`（原为 `>= 20`） | 升级 Node.js，或改用单文件二进制。 |
| **Host 协议** | 移除 v1 协议与 v1 客户端入口，统一使用 `kodax/2`（revision 13） | 同步升级共用同一 `KODAX_HOME` 的客户端与 SDK；详见 [SDK 迁移指南](../../docs/SDK_MIGRATION.md)。 |
| **CLI 命令与脚本** | 移除旧 `daemon` 子命令、`-s list/delete/delete-all/cleanup-acp`、`-y`/`--auto`、`-n`/`--new`、`--extension`；用法错误退出码改为 `2` | 脚本统一改为 `kodax host …` 与 `kodax sessions …`；需要机器解析输出时显式加 `--json`。 |
| **记忆系统** | 移除旧版受治理记忆及 `/experimental-memory`，全面切换为纯笔记记忆 | 自动完成：旧记忆在首次读取时一次性转换为笔记（原文件保留在磁盘），已批准的 learned Skills 一次性复制到用户 Skills 目录。 |
| **A2A 配置** | `integrations/a2a.json` 升级至 v2 schema | 自动完成：旧 v1 配置免停机在内存中兼容转换，下次成功保存变更时落盘为 v2。 |
| **REPL 与工具模式** | 统一为 TUI v2；会话默认启用 `toolMode: 'script'` | 如需退回直调模式，可传 `--no-script` 或在 REPL 中执行 `/script off`。 |
| **Windows 沙箱** | 原生 helper 直接从安装目录运行 | 健康环境保留现有沙箱 SID；仅当 `kodax sandbox doctor` 提示修复时再运行 `kodax sandbox setup`。 |

## 环境要求

- **Node.js** >= 22.4.0（npm 安装 / 源码构建所需；单文件二进制不需要）
- **TypeScript** >= 5.7.0（仅源码构建所需；根目录使用 5.9.x）
- 任意一个受支持 LLM 提供商的 API Key

## 下一步

- [快速开始](./quickstart.zh-CN.md) — 你的第一次 KodaX 会话
- [提供商与 API Key](../configuration/providers.zh-CN.md) — 全部内置提供商
- [自定义提供商](../configuration/custom-providers.zh-CN.md) — 接入任意 OpenAI/Anthropic 兼容端点
- [沙箱](../configuration/sandbox.zh-CN.md) — 可选的 OS 级隔离
- [SDK 迁移指南](../../docs/SDK_MIGRATION.md) — 完整的 SDK 与协议 v2 升级核对表

# 提供商与 API Key

KodaX 支持 16 个内置 LLM 提供商别名。每个提供商从专用环境变量读取 API Key——Key 不存储在配置文件中。

## 内置提供商别名

| 别名 | 环境变量 | 推理 | 默认模型 |
|---|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | 是 | `claude-sonnet-5-5` |
| `openai` | `OPENAI_API_KEY` | 是 | `gpt-6.2-sol` |
| `deepseek` | `DEEPSEEK_API_KEY` | 是 | `deepseek-flash`（Anthropic 兼容；也支持旧版纯文本 `deepseek-v4-pro`） |
| `kimi` | `KIMI_API_KEY` | 是 | `kimi-k2.7-code` |
| `kimi-code` | `KIMI_CODE_API_KEY` | 是 | `k3-256k` |
| `qwen` | `QWEN_API_KEY` | 是 | `qwen3.5-plus` |
| `qwen-token-plan` | `QWEN_TOKEN_API_KEY` | 是 | `qwen3.8-max` |
| `zhipu` | `ZHIPU_API_KEY` | 是 | `glm-5` |
| `zhipu-coding` | `ZHIPU_CODING_API_KEY` | 是 | `glm-5.3` |
| `zai-coding` | `ZAI_CODING_API_KEY` | 是 | `glm-5.3` |
| `minimax-coding` | `MINIMAX_CODING_API_KEY` | 是 | `MiniMax-M3.1-Flash` |
| `mimo-coding` | `MIMO_CODING_API_KEY` | 是 | `mimo-v2.6-pro` |
| `mimo` | `MIMO_API_KEY` | 是 | `mimo-v2.6-pro` |
| `ark-coding` | `ARK_CODING_API_KEY` | 是 | `glm-5.3` |
| `gemini-cli` | `GEMINI_API_KEY` | 否 | CLI 桥接默认值 |
| `codex-cli` | `OPENAI_API_KEY` | 否 | CLI 桥接默认值 |

> 模型快照日期：2026-12-23。运行 `kodax setup --help` 获取最新列表。

## Codex CLI 会话

`codex-cli` 桥接默认使用 `codex exec --json --sandbox workspace-write`。
恢复会话时，模型、推理强度和沙箱参数都放在 `resume <thread-id>` 之前。
如果自行指定 `CodexCLIExecutor` 的 `baseArgs`，请替换已移除的 `--full-auto`。
仅需只读权限时，可使用 `['exec', '--json', '--sandbox', 'read-only']`，新建和恢复会话都沿用这一设置。

## 2026-12-23 模型目录刷新重点

- **Anthropic**：新增 `claude-opus-5-6` 与 `claude-sonnet-5-6`（1M 上下文、128K 输出上限、默认 `medium` 强度，原生历史路径并支持 `schema_enforcement_failed` 停止原因重试与 strict 工具回退）；默认模型保持 `claude-sonnet-5-5`。
- **OpenAI 与 Codex CLI**：新增 `gpt-6.3-astra`（1.05M 上下文、128K 输出上限、`low`..`max` 常开推理，272K 以上长上下文计费记为未知）；默认模型保持 `gpt-6.2-sol`。
- **Qwen 与预设**：`qwen` 与 `qwen-token-plan` 新增 `qwen4-max`、`qwen4-35b-a3b`，`qwen-token-plan` 另补齐 `glm-5.4`、`kimi-k3.1-pro`、`deepseek-v4.1-flash-1214`；预设新增 `qwen-token-plan-individual-cn`（共 43 个预设）并将 Qwen Token Plan 网关更新为 `token-plan.maas.{qwencloudapi,qianwenaiapi}.com`。
- **MiniMax、MiMo 与 Ark Coding**：`minimax-coding` 新增 `DeepSeek-Flash`（`videoInput: false`）；`mimo` / `mimo-coding` 新增 `mimo-v2.6-pro-ultraspeed`；`ark-coding` 新增 `glm-5.4`、`deepseek-v4.1-flash-1214`、`doubao-seed-2.1-pro`、`doubao-seed-2.1-lite` 与 `doubao-seed-evolving`。

## Kimi K3.2 Flash 与 K3.1 路由

`kimi-code` 使用 `KIMI_CODE_API_KEY` 提供 `k3.2-flash`、`k3.1-pro` 和 `k3.1-pro-highspeed`；公开 `kimi` 使用单独的 `KIMI_API_KEY` 提供 `kimi-k3.2-flash`、`kimi-k3.1-pro` 和 `kimi-k3.1-pro-highspeed`。使用 `--model` 或 `/model` 选择具体模型 ID；现有提供商默认值保持 `k3-256k` 和 `kimi-k2.7-code`。

K3.2 Flash（`k3.2-flash` / `kimi-k3.2-flash`）拥有 1,048,576 token 上下文窗口与 1,048,576 token 服务输出上限，支持图片输入（原生视频待实测后开启），思考始终开启，支持 `low` / `high` / `max` 三档强度且默认为 `high`（显式 `none`/`off` 在本地拒绝）。公开 `kimi` 按官方人民币价（¥2/¥8/¥0.04 及 5m ¥2 / 1h ¥4 写缓存）依固定 0.14 折算；`kimi-code` 按官方美元参考价记名义用量估算。2026-12-23 实测：`kimi-code/k3.2-flash` 的流式思考、`low`/`high`/`max` 三档强度、图片输入以及多轮 thinking + 工具回执回放均通过；公开 `kimi` `/v1/models` 已确认返回 `kimi-k3.2-flash`（该测试账号因余额不足在生成接口返回 HTTP 429）。

K3.1 始终开启思考：支持的强度为 `low`、`high` 和 `max`，默认为 `max`。KodaX 将 `medium` 映射到 `high`，将 `xhigh`/`ultra` 映射到 `max`，将 `minimal`/`minimum`/`light` 映射到 `low`；显式 `none`/`off` 在发送请求前被拒绝。切换到较旧模型时请开启新会话。最大上下文为 1,048,576 tokens。KodaX 对公开 K3.1 默认请求最多 131,072 输出 tokens，除非显式覆盖。

## GLM Coding Plan 路由

`zhipu-coding` 默认使用 `glm-5.3`，保留 `glm-5.2` 作为显式回退路由。海外 `zai-coding` 别名同样默认 `glm-5.3`（2026-08-15 起）。`ark-coding` 同样默认 `glm-5.3`（1M 上下文，128K 输出上限）并保留 `glm-5.2`。

`glm-5.3-flash`（2026-08-26 发布）在 `zhipu`、`zhipu-coding` 和 `zai-coding` 上可用。它是第一个原生多模态 GLM——图像输入（通过 `@路径` 或剪贴板粘贴）与原生视频输入（`@video.mp4` 或 `read("video.mp4")`，2026-12-09 实测通过）均开箱即用；拥有 1M 上下文窗口，无法关闭思考（与 `glm-5.3` 相同的强度映射），定价为 GLM-5.3 的十分之一。

`glm-5.4` 现已在 `zhipu`、`zhipu-coding`、`zai-coding`、`qwen-token-plan` 与 `ark-coding` 上提供（1M 上下文，智谱/Z.AI/Qwen Token Plan 131,072 输出上限、Ark Coding 128,000 输出上限，思考始终开启且沿用 `glm-5.3` 强度映射，支持图像输入；原生视频待实测后开启）。默认模型保持 `glm-5` / `glm-5.3`，可通过 `--model glm-5.4` 或 `/model` 选择。

KodaX 逐字发送两个上游模型 ID：`glm-5.3` 和 `glm-5.2`。不要附加 `[1m]`；上下文窗口属于本地能力元数据，不属于 wire 模型名称。GLM-5.3 无法关闭思考，`off`/`none` 映射到 `low`。

## Ark Coding 目录（2026-10-28 更新）

`ark-coding` 保持 `glm-5.3` 为默认，使用现有 Anthropic 端点 `https://ark.cn-beijing.volces.com/api/coding` 和 `ARK_CODING_API_KEY`。

| 模型 ID（逐字发送） | 上下文 tokens | 最大输出 tokens |
|---|---:|---:|
| `deepseek-v4.1-flash` | 1,024,000 | 384,000 |
| `deepseek-v4.1-flash-economy` | 1,049,000 | 384,000 |
| `glm-5.3-flash` | 1,024,000 | 128,000 |
| `kimi-k3.1-pro` | 1,024,000 | 128,000 |
| `kimi-k3` | 1,024,000 | 128,000 |
| `kimi-k2.8-preview` | 1,024,000 | 1,024,000 |

以上 6 条路由均支持图像输入。DeepSeek V4.1 使用 `thinking.type: adaptive` 加 `output_config.effort`：`low`/`minimal` → low，`medium`/`high`/`xhigh` → high，`max`/`ultra` → max，`auto` → high，`off` → 关闭思考。

## MiMo 与 MiniMax Coding 更新（2026-10-28）

| 提供商 | 默认 / 可选新模型 | 上下文 tokens | 最大输出 tokens |
|---|---|---:|---:|
| `mimo-coding` | `mimo-v2.6-pro` / `mimo-v2.6-flash` | 1,048,576 | 131,072 |
| `mimo` | `mimo-v2.6-pro` / `mimo-v2.6-flash` | 1,048,576 | 131,072 |
| `minimax-coding` | `MiniMax-M3.1-Flash` / `MiniMax-M4`（2026-12-03） | 1,000,000 | 524,288 / 262,144 |

旧的 MiMo V2.5 名称已于 2026-10-21 10:00（UTC+8）全局退役；保存的配置中显式指定 `mimo-v2.5-pro` 或 `mimo-v2.5` 的，需要选择对应的 V2.6 模型。

MiniMax M3.1 Flash 支持原生 `output_config.effort`，思考无法关闭。KodaX `auto` 省略 effort，让服务器应用默认值 max；`off`/`none` 在派发前被本地拒绝。

## MiniMax M Plan 更新（2026-12-03）

M Plan 各付费档（Go、Explore、Build、Scale）现在只列出两个文本模型：`MiniMax-M4` 和 `MiniMax-M3.1-Flash`。`minimax-coding` 仍默认 M3.1 Flash，新增 M4 作为可选模型，并从目录中移除 `MiniMax-M3`、`MiniMax-M2.7` 和 `MiniMax-M2.7-highspeed`。保存的配置中显式指定这些旧模型的，需要改选 M4 或 M3.1 Flash。

M4 为 1,000,000 token 上下文，思考始终开启，推理参数与 M3.1 Flash 相同：原生 `output_config.effort` low/medium/high/xhigh/max，服务器默认 max，`off` 在本地被拒绝。它的输出硬上限是 262,144 token（M3.1 Flash 的一半）；KodaX 默认请求预算仍为 131,072，更大的请求会被截到 262,144。M4 同时支持图片输入与原生视频输入（视频于 2026-12-09 实测通过）。

2026-12-03 用 M Plan 订阅 Key 对 `https://api.minimax.cn/anthropic` 做过实测：M4 的文本、自适应思考和图片请求均成功；`max_tokens` 262,144 可用、262,145 被拒；`thinking.type: disabled` 返回 400（错误码 2013）。

## 原生视频输入路由（2026-12-09）

KodaX 仅为 2026-12-09 实测验证通过的内置路由默认启用原生视频输入（默认单文件上限 20 MiB，支持 REPL `@demo.mp4`、`inputArtifacts` 与 `read("demo.mp4")`）：

| 内置别名 | 已启用视频输入的模型 | 协议与实测说明 |
|---|---|---|
| `kimi-code` | `k3`、`kimi-for-coding`、`kimi-for-coding-highspeed` | Anthropic 兼容（`type: "video"`），2026-12-09 实测通过 |
| `zhipu-coding`、`zai-coding`、`zhipu` | `glm-5.3-flash` | Anthropic 兼容与 OpenAI 兼容 Base64 均于 2026-12-09 实测通过 |
| `minimax-coding` | `MiniMax-M3.1-Flash`、`MiniMax-M4` | Anthropic 兼容（`type: "video"`），2026-12-09 实测通过 |
| `qwen-token-plan` | `qwen3.8-flash` | Anthropic 兼容 `/apps/anthropic` 于 2026-12-09 实测通过（OpenAI 兼容路径返回 404） |

- **未实测 / 默认关闭的路由**：`mimo`、`mimo-coding`、`ark-coding` 与公开 `kimi` 在 2026-12-09 探针时因测试账号余额/订阅不可用未能完成实测，默认保持关闭；内置 `anthropic`（Claude）、`openai`、`deepseek` 严格保持 fail-closed（不发送视频块）。
- **自定义与原生云路由**：自建 OpenAI Chat Completions 端点（如 vLLM / SGLang 托管的 `Qwen/Qwen4-35B-A3B`）、自定义 Anthropic 兼容网关、Google Gemini/Vertex 与 AWS Bedrock Converse 可通过 `"videoInput": true` 开启，详见 [自定义提供商](./custom-providers.zh-CN.md#原生视频输入)。
- **超限或不支持视频的路由**：超过单文件上限（默认 20 MiB）或使用非视频模型时会在读取前直接拦截，并引导改用 `artifact_open` + `artifact_capture`（FFmpeg 抽帧）。

## 设置 API Key

```bash
# macOS / Linux
export ZHIPU_API_KEY=your_api_key

# PowerShell
$env:ZHIPU_API_KEY="your_api_key"
```

设置变量后，关闭当前终端，重新打开，再运行 `kodax`。

## 交互式提供商配置

```bash
# 仅元数据的交互式提供商/模型配置（不收集 Key）
kodax setup

# 引导式添加自定义 OpenAI/Anthropic 兼容提供商
kodax setup --custom

# 完整帮助；不修改文件
kodax setup --help
```

## 在配置中设置默认提供商

```json
{
  "provider": "zhipu-coding",
  "effort": "auto"
}
```

## Qwen Token Plan

Qwen Token Plan 使用独立凭据；`QWEN_API_KEY` 不适用于此路由：

```bash
export QWEN_TOKEN_API_KEY=your_api_key
kodax --provider qwen-token-plan
```

## 另见

- [自定义提供商](./custom-providers.zh-CN.md) — 接入任意兼容端点
- [配置文件](./config-files.zh-CN.md) — 完整 config.json 参考
- [沙箱](./sandbox.zh-CN.md) — 可选 OS 级隔离

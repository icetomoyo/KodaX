# @kodax-ai/llm

KodaX 的独立 LLM 抽象层。源码开发时可从 `@kodax-ai/llm` 引入；npm SDK 用户通常安装单包 `@kodax-ai/kodax`，再从 `@kodax-ai/kodax/llm` 引入同一公开能力。

## 概述

`packages/llm` 负责 provider registry、OpenAI / Anthropic 兼容适配、reasoning 模式、model capability snapshot、credential verification、cost tracking 和 side-query。它不依赖 `agent` / `coding` / `repl`，可独立复用。

## 安装 / 导入

```bash
npm install @kodax-ai/kodax
```

```typescript
import { getProvider, listBuiltinModelCapabilities } from '@kodax-ai/kodax/llm';
```

仓库内部开发可直接使用 workspace 包名：

```typescript
import { getProvider } from '@kodax-ai/llm';
```

## 内置 Provider Alias

Capability 数据的单一来源是 `src/providers/provider-capabilities.json`（当前更新时间：2026-12-23）。

| Alias | Environment variable | Reasoning | Default model |
|---|---|---|---|
| `anthropic` | `ANTHROPIC_API_KEY` | Yes | `claude-sonnet-5-5` |
| `openai` | `OPENAI_API_KEY` | Yes | `gpt-6.2-sol` |
| `deepseek` | `DEEPSEEK_API_KEY` | Yes | `deepseek-flash` |
| `kimi` | `KIMI_API_KEY` | Yes | `kimi-k2.7-code` |
| `kimi-code` | `KIMI_CODE_API_KEY` | Yes | `k3-256k` |
| `qwen` | `QWEN_API_KEY` | Yes | `qwen3.5-plus` |
| `qwen-token-plan` | `QWEN_TOKEN_API_KEY` | Yes | `qwen3.8-max` |
| `zhipu` | `ZHIPU_API_KEY` | Yes | `glm-5` |
| `zhipu-coding` | `ZHIPU_CODING_API_KEY` | Yes | `glm-5.3` |
| `zai-coding` | `ZAI_CODING_API_KEY` | Yes | `glm-5.3` |
| `minimax-coding` | `MINIMAX_CODING_API_KEY` | Yes | `MiniMax-M3.1-Flash` |
| `mimo-coding` | `MIMO_CODING_API_KEY` | Yes | `mimo-v2.5-pro` |
| `mimo` | `MIMO_API_KEY` | Yes | `mimo-v2.5-pro` |
| `ark-coding` | `ARK_CODING_API_KEY` | Yes | `glm-5.3` |
| `gemini-cli` | `GEMINI_API_KEY` | No | CLI bridge default |
| `codex-cli` | `OPENAI_API_KEY` | No | CLI bridge default |

2026-12-23 模型快照重点（对齐 Pi `e11309f658` 并补齐 Kimi K3.2 Flash 与国内/Coding Plan 目录）：

- Anthropic 新增 `claude-opus-5-6` / `claude-sonnet-5-6`（1M context、128K 输出上限，默认 effort 为 `medium`，走与 5.5 相同的原生历史与 preserved thinking 路径，支持 `schema_enforcement_failed` 停止原因重试与 strict tool 回退）；默认模型保持 `claude-sonnet-5-5`。
- OpenAI 新增 `gpt-6.3-astra`（1.05M context、128K 输出上限，effort low–max、不可关闭推理，$8/$40、272K 以上长上下文档未知），Codex CLI 已知模型同步加入 `gpt-6.3-astra`；默认模型保持 `gpt-6.2-sol`。
- Provider presets 补齐 Pi 的 `qwen-token-plan-individual-cn`（共 43 个预设），并更新 Qwen Token Plan 预设网关地址为 `token-plan.maas.{qwencloudapi,qianwenaiapi}.com`。
- Kimi 新增 `kimi-k3.2-flash`（公开 `kimi`，1M 上下文、131K 默认输出 / 1M 服务上限）与 `k3.2-flash`（`kimi-code`，1M 上下文 / 1M 服务上限），思考始终开启，effort `low`/`high`/`max` 默认 `high`。
- Qwen / Qwen Token Plan 新增 `qwen4-max`、`qwen4-35b-a3b`（及 `qwen-token-plan` 上的 `glm-5.4`、`kimi-k3.1-pro`、`deepseek-v4.1-flash-1214`）；Zhipu / Z.AI Coding 补齐 `glm-5.4`；MiniMax Coding 补齐 M Plan 的 `DeepSeek-Flash`（纯文本+图像、`videoInput: false`）；MiMo / MiMo Coding 补齐 `mimo-v2.6-pro-ultraspeed`；Ark Coding 补齐 `glm-5.4`、`deepseek-v4.1-flash-1214` 与 `doubao-seed-2.1-pro` / `doubao-seed-2.1-lite` / `doubao-seed-evolving`。

2026-08-15 模型快照重点：

- OpenAI 默认 `gpt-6.2-sol`（2026-11-22 起，原为 `gpt-5.3-codex`），并提供 `gpt-5.3-codex` / `gpt-5.4` / `gpt-5.3-codex-spark`，以及 GPT-6.2/6.1/6 的 Sol / Astra / Terra / Luna、GPT-5.6 Sol / Terra / Luna、`gpt-5.5`、`gpt-5.4-mini` / `gpt-5.4-nano`（2026-11-22 按 models.dev 补登记）。每个模型声明自己接受的 effort：GPT-6.2/6.1 Sol 与 Astra 不能关闭推理，GPT-5.6 起支持 `max`，GPT-6 与 GPT-5.5 不接受 `minimal`。272K 以上输入按 OpenAI 长上下文档计费，费用记为未知。Codex CLI 回退模型改为 `gpt-6.2-sol`，并移除 ChatGPT 账号不可用的 Spark。
- Anthropic 默认 `claude-sonnet-5-5`（2026-11-22 起，原为 `claude-sonnet-4-6`）。新增 `claude-fable-5-2`（1M context、128K 输出上限，始终开启自适应思考，effort low–max，默认 high），与 Claude 5.5 走同一条原生请求路径：不接受采样参数、assistant prefill 和强制 tool_choice。原生模型上的强制工具调用会直接改走 auto 回退；旧式 `reasoning: false` 只在 Haiku 5.5 上关闭思考，其余原生模型按自适应思考发送。补登记 `claude-opus-5` / `claude-sonnet-5`（1M context、128K 输出上限，effort low–max，默认 high）；Sonnet 5 可关闭思考，Opus 5 只在 high 及以下可关闭，因此不提供关闭档。
- Qwen Token Plan 使用 Anthropic 兼容端点，默认 `qwen3.8-max`，另提供 `qwen3.8-flash` / `qwen3.7-max` / `qwen3.7-plus` / `qwen3.6-flash` / `glm-5.3` / `glm-5.2` / `deepseek-v4.1-flash` / `deepseek-v4-pro`；九个模型均为 1M context。已弃用的 `qwen3.8-max-preview` 不再列出（固定该 ID 仍按 provider 默认能力处理）。两个 Qwen 3.8 模型、`qwen3.7-plus`、`qwen3.6-flash`、`deepseek-v4.1-flash` 支持图片理解，其余为纯文本；Qwen 3.8 与 GLM-5.3 的思考模式不可关闭，Qwen 3.8 最大输出为 131,072 token。GLM-5.3 与 DeepSeek V4.1 Flash 沿用该网关已实测的 `thinking: enabled` + `reasoning_effort` 形态，尚未在 Token Plan 上实测。
- Kimi 默认 `kimi-k2.7-code`（思考始终开启），并提供 `kimi-k3`（1,048,576 token、共享 Kimi Code K3 推理参数）、同模型高速路由 `kimi-k2.7-code-highspeed`，以及可切换思考的 `kimi-k2.6` / `kimi-k2.5`；K2 路由上下文均为 262,144 token。
- Kimi Code 默认使用官方 `k3-256k`（Moderato 及以上，262,144 token），并直接请求同名上游 Model ID；`/model` 仍可选择 `k3`（本地按 Allegretto+ 的 1,048,576 token tier 配置）、`kimi-for-coding`（K2.7 Code）与 `kimi-for-coding-highspeed`。K3 支持 `low` / `high` / `max` 三档思考强度，默认 `high`，也支持显式关闭；`k3-256k` 支持图片但不支持视频输入。
- `kimi` 使用开放平台 `KIMI_API_KEY`；`kimi-code` 是独立的 Kimi For Coding 订阅端点和 `KIMI_CODE_API_KEY`，两类密钥不可互换。
- DeepSeek 走官方 Anthropic 兼容端点 `https://api.deepseek.com/anthropic`（2026-09-10 切换并实测），默认 `deepseek-flash`（DeepSeek-V4.1-Flash，1M context、384K max output、原生图片理解），并保留官方在售的纯文本兼容名 `deepseek-v4-pro`（已下线的 `deepseek-v4-flash` / `deepseek-v4-flash-vision-exp` 不再声明）。effort 经 `output_config.effort` 下发（官方为类型化枚举，已实测），两个 id 共享 `deepseek-v4-anthropic` 档位映射；凭证校验用 `count_tokens`。cost tracker 使用官方空闲时段价（人民币按 ¥1 ≈ $0.14 换算）与 cache-read 价格；OpenAI 兼容网关仍可经自定义 provider 搭配 `deepseek-v4-*-openai` preset 使用。
- Zhipu 开放平台保留可调用的 `glm-5` 默认路由，并预登记 `glm-5.3`（1M context, 131072 max output）；官方仍标注普通 API 即将上线。`zhipu-coding` 默认 `glm-5.3` 并保留 `glm-5.2` 回退；海外 `zai-coding` 也默认 `glm-5.3`（2026-08-15 从 `glm-5.2` 切换）。两个 Zhipu Coding Plan 路由另提供 `glm-5.3-highspeed`（GLM-5.3 的高速版，能力与 GLM-5.3 相同，纯文本，按 GLM-5.3 名义价格记账，未实测）。三个 Coding Plan alias（含 `ark-coding`，同样默认 `glm-5.3`、128K 上限、保留 `glm-5.2` 别名 `glm-latest`）都原样发送 `glm-5.3` / `glm-5.2`，不附加 `[1m]`。GLM-5.3 默认 `max` effort，`none/minimal/light/low → low`、`medium/high → high`、`xhigh/max/ultra → max`；其 thinking 不可关闭，`off` / `none` 会降级为 `low`。（Ark 线上 2026-08-15 live probe：`glm-5.3` 直连 200；`glm-latest` / `glm-5.2` 请求当前也被上游解析为 GLM-5.3。）
- MiniMax Coding 默认 `MiniMax-M3.1-Flash`，可选 `MiniMax-M4`（2026-12-03 起，1M context、输出上限 262,144，思考始终开启）；两者都是 M Plan 当前列出的模型。M3 / M2.7 / M2.7-highspeed 已从该 provider 移除。
- Ark Coding 默认 `glm-5.3`（1M context、128K max output，2026-08-15 live probe 确认直连可用）；保留 `glm-5.2`（wire alias `glm-latest`）。同一 gateway 暴露 Kimi K2.7 Code/K2.6、MiniMax M3/M2.7、DeepSeek V4 Pro/Flash、Doubao Seed 2.0 Code/Pro/Lite 与 Doubao Seed Code。

OpenAI-compatible 自定义 provider 可设置
`maxOutputTokensField: "max_tokens" | "max_completion_tokens"`；默认使用
`max_completion_tokens`，`models[]` 中的对象可按模型覆盖 provider 级值。
DeepSeek Chat Completions 应使用 `max_tokens`，并按模型选择
`deepseek-v4-flash-openai` 或 `deepseek-v4-pro-openai` reasoning preset。

## 使用示例

```typescript
import { getProvider, type KodaXMessage, type KodaXToolDefinition } from '@kodax-ai/kodax/llm';

const provider = getProvider('zhipu-coding');

if (!provider.isConfigured()) {
  throw new Error('Set ZHIPU_CODING_API_KEY before calling zhipu-coding');
}

const messages: KodaXMessage[] = [
  { role: 'user', content: 'Hello, world!' },
];
const tools: KodaXToolDefinition[] = [];

const result = await provider.stream(
  messages,
  tools,
  'You are a concise assistant.',
  { mode: 'auto' },
  {
    onTextDelta: (text) => process.stdout.write(text),
    onThinkingDelta: (text) => process.stderr.write(text),
  },
);

console.log(result.text);
```

## 常用公开能力

- Provider registry: `getProvider`, `getProviderList`, `isProviderConfigured`, `registerCustomProviders`, `resolveProvider`
- Model capability: `listBuiltinModelCapabilities`, `getModelCapabilities`, `listAllModelCapabilities`
- Credential probe: `verifyProviderCredential`, `listProviderModels`, `runVerifyCredential`
- Reasoning helpers: `normalizeReasoningRequest`, `resolveThinkingBudget`, `getReasoningCapability`
- Custom provider base classes: `KodaXBaseProvider`, `KodaXAnthropicCompatProvider`, `KodaXOpenAICompatProvider`
- Cost and retry helpers: `createCostTracker`, `calculateCost`, `parseRetryAfter`
- Independent operations: `generateImages`, `classify`, `submitDeferred`, `fetchDeferred`, `cancelDeferred`, `createProviderOperationConnection`

## 独立操作

The standalone `@kodax-ai/llm` package and root SDK `/llm` subpath expose
`generateImages`, `classify`, `submitDeferred`, `fetchDeferred` and
`cancelDeferred`. These return typed operation results separately from chat.
Existing provider configuration, aliases and environment key names remain valid.

Use `createProviderOperationConnection(providerId, input)` for declared provider
routes. It creates connection metadata and does not register or replace a chat
provider. Account/model endpoints remain explicit where discovery is unavailable.
The factory requires explicit image/Cloudflare dialect selection. Subscription
tokens are not interchangeable with API keys; the factory does not expose
Decisions/background API-key operations under the Codex subscription identity.

```ts
import { createProviderOperationConnection, classify } from '@kodax-ai/llm';

const connection = createProviderOperationConnection('typesafe', {
  name: 'support-routing', api: 'typesafe-system-one', model: selectedModel,
});
const result = await classify(connection, {
  state: ticket,
  questions: { billing: { type: 'bool', instructions: 'Does this concern billing?' } },
}, signal);
```

Outside a scoped Host, API-key connections read their configured environment
variable. `credentialSource:'broker'` requires an explicit credential scope.
Inside an active scope, every operation uses the existing broker allowlist and
purpose (`classifier` or `utility`); revoked or missing authority cannot fall
back to an ambient key. Connection/request data is snapshotted before awaiting
credentials. Physical observations contain identity/usage, never payloads or keys.

Classification supports bool/choice/score. Choices and score results retain the
native distributions; Decisions can return a refusal for an individual question.
Invalid, missing or foreign labels fail the operation. Auto permission uses its
existing independent classifier. llama.cpp requires a server exposing native
tokenization, template application and pre-sampling token log-probabilities;
models whose labels do not tokenize distinctly fail explicitly. These values
are model estimates; application-specific calibration is still required.

Image inputs use canonical base64 bytes plus optional MIME and pass the existing
decoder. TypeSafe assets accept PNG/JPEG; explicit OpenRouter System One input
uses state image parts; Clef applies its own documented media limits. No input
operation silently downloads a URL or reads a new local path.

Image generation requires `api:'openrouter-images'` and explicit
`dialect:'images'|'chat-completions'`. Native parameters carry model-supported
size/quality/provider options; they cannot replace core identity or request
fields. Dedicated SSE supports temporary `onPreview` notifications. Only final
complete images appear in the returned result. SVG bytes may be returned as
explicitly unverified data, never admitted as decoded image artifacts.

（以下 `publishGeneratedImages` 仅适用于 npm SDK 根包的 `/media` 子路径，不属于独立 `@kodax-ai/llm` 包。）

Trusted Main/Host may call `publishGeneratedImages` from the root SDK `/media`
subpath with complete images, its existing artifact service and a preselected
absolute output directory. It verifies bytes again, chooses exclusive filenames
and registers the resulting files. Generated filenames/URLs cannot select disk
paths. Batch failure rolls back new files/registrations; cleanup failures remain
visible. The helper does not authorize a directory or create a tool grant.

Background Responses requires `api:'openai-background-responses'`, an explicit
output budget and a trusted stable `accountScope` supplied by the Host. The
scope identifies the authorized registration/account; it is not an unverified
token claim. `store` defaults to false; current service documentation describes
temporary polling retention. Retain longer only with explicit `store:true`.

Persist only `result.reference` for restore, then call `fetchDeferred` with a
fresh authorized connection of the same scope. Each call performs one status
check. `cancelDeferred` cancels remote computation; aborting local observation
does not. Pending and unsuccessful states expose no executable tools. Completed
results share chat's strict final-output parser. `usageKind:'cumulative'` and
`usageId` let a consumer deduplicate job accounting; polling/cancelling is not
another inference charge. References grant no credential or execution authority.
Failed, cancelled and incomplete terminal snapshots preserve reported cumulative
`partialUsage` with the same deduplication ID; absent usage remains unknown.
`KodaXDeferredOutputError` preserves that reference and cumulative partial usage
when final-output validation rejects a completed response.

Classification uses bounded transient HTTP retry unless `singleAttempt:true`.
Quota errors fail immediately. Image generation and background submission do
not automatically replay ambiguous delivery. Use caller/Host abort signals for
deadlines. All listed service contracts are tested offline; real account access,
model calibration, retention timing and charges are not verified by fixtures.

协议来源与回归证据见 [operations test guide](../../docs/test-guides/FEATURE_302_v0.7.97_TEST_GUIDE.md#t10-native-operations--scoped-acceptance)。

## 构建与测试

```bash
npm run build -w @kodax-ai/llm
npm test -- packages/llm/src
```

## License

[KodaX-AI Fair Core License (KAI-FCL) 1.1](LICENSE). KodaX 0.7.70 and later
are source-available / fair-core, not OSI open source. Commercial or managed
use requires KodaX-AI authorization. Earlier released Apache-2.0 copies keep
their existing license.

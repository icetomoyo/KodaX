# 自定义提供商

将 KodaX 接入任意 OpenAI 兼容或 Anthropic 兼容端点。

## 基本自定义提供商

在 `~/.kodax/config.json` 中定义自定义提供商：

```json
{
  "provider": "my-openai-compatible",
  "customProviders": [
    {
      "name": "my-openai-compatible",
      "protocol": "openai",
      "baseUrl": "https://example.com/v1",
      "apiKeyEnv": "MY_LLM_API_KEY",
      "model": "my-model",
      "userAgentMode": "compat",
      "reasoning": {
        "efforts": ["off", "low", "medium", "high", "max"],
        "default": "high"
      }
    }
  ]
}
```

`"apiKeyEnv": "MY_LLM_API_KEY"` 是对环境变量名称的引用，不是 API Key 本身。将实际 API Key 放到 `MY_LLM_API_KEY` 环境变量中，然后关闭当前终端，重新打开后再运行 `kodax`。

## 原生 Responses API

对于实现了 OpenAI Responses 的端点，在 OpenAI 自定义提供商中添加 `"api": "responses"`。`baseUrl` 保持在 API 根目录，例如 `https://api.openai.com/v1`，选择账号可用的模型。省略 `api`（或设为 `"chat-completions"`）则保持 Chat Completions 行为。内置 `openai` 提供商不受影响。

```json
{
  "provider": "my-responses",
  "customProviders": [{
    "name": "my-responses",
    "protocol": "openai",
    "api": "responses",
    "baseUrl": "https://api.openai.com/v1",
    "apiKeyEnv": "OPENAI_API_KEY",
    "model": "your-responses-model"
  }]
}
```

`stream()` 和 `complete()` 均使用 `store:false` 的原生 Responses。在下一条 assistant 消息中保留 `result.contentBlocks` 以保持原始 text/reasoning/tool 顺序。加密推理只回放给原始提供商/API/端点/wire 模型。

## User-Agent 模式

`userAgentMode` 默认为 `"compat"`，发送 `KodaX` 而非官方 SDK 的 User-Agent。仅在网关期望上游 SDK 头部时才切换为 `"sdk"`。

## 推理配置

对于自定义推理模型，`reasoning: { efforts, default }` 是推荐的配置方式；对无思考能力的模型使用 `"reasoning": "none"`。

SDK 宿主应从 `reasoningProfile.supportedEfforts` / `defaultEffort` 渲染强度选择器，而不是假设固定的五选项梯级。

## OpenAI 兼容推理提供商

某些 OpenAI 兼容推理模型需要 KodaX 在后续请求中回放上一条 assistant 消息的 `reasoning_content`。DeepSeek V4 思考模式是已知的关键场景。内置 DeepSeek 已默认启用；自定义提供商需要显式声明：

```json
{
  "customProviders": [
    {
      "name": "my-deepseek-v4",
      "protocol": "openai",
      "baseUrl": "https://example.com/v1",
      "apiKeyEnv": "MY_DEEPSEEK_API_KEY",
      "model": "deepseek-v4-flash",
      "maxOutputTokensField": "max_tokens",
      "reasoningPreset": "deepseek-v4-flash-openai",
      "replayReasoningContent": true
    }
  ]
}
```

DeepSeek Chat Completions 使用 `max_tokens`；OpenAI 默认使用 `max_completion_tokens`。对于 OpenAI 本身及拒绝未知 assistant 消息字段的网关，保持 `replayReasoningContent` 未设置或为 `false`。

### 按模型覆盖

如果一个网关路由多个混合模型，优先使用按模型覆盖：

```json
{
  "models": [
    {
      "id": "deepseek-v4-flash",
      "maxOutputTokensField": "max_tokens",
      "reasoningPreset": "deepseek-v4-flash-openai",
      "replayReasoningContent": true
    },
    { "id": "gpt-5", "replayReasoningContent": false }
  ]
}
```

## 提示缓存亲和性

如果自定义端点确认支持缓存亲和路由，设置 `"promptCacheAffinity": true`。Anthropic 兼容请求将以 `metadata.user_id` 发送不透明的逻辑上下文 Key；OpenAI 兼容请求使用 `prompt_cache_key`。默认为 `false`，因为某些严格的兼容网关会拒绝未知请求字段。

## 通过中转网关复用内置模型预设

在传给 `createCustomProvider` 或 `provider.custom.upsert` 的配置中填写 `models[].capabilityPreset`。网关模型 ID 可以与内置模型 ID 不同。

```json
{
  "name": "glm-relay",
  "protocol": "openai",
  "baseUrl": "https://gateway.example.com/v1",
  "apiKeyEnv": "GLM_RELAY_KEY",
  "model": "glm-5.3",
  "models": [{
    "id": "glm-5.3",
    "capabilityPreset": { "provider": "zhipu", "model": "glm-5.3" }
  }]
}
```

此配置复用 GLM-5.3 的 1,000,000 token 上下文、131,072 token 输出预算和 `max_tokens` 字段。Run 选择 `effort: "none"` 时会发送 `reasoning_effort: "low"`。即使连接默认设置了 `reasoning: "none"`，模型的推理预设仍然生效。要单独关闭该模型的推理参数控制，请在模型条目上设置 `reasoning: "none"`。旧版连接级开关 `supportsThinking: false` 仍会关闭所有模型的推理控制。

对于 token 上限，模型显式字段优先于连接默认值，连接默认值优先于预设。预设不存在、协议或 API 不匹配时会拒绝配置。网关保留自己的地址、鉴权和请求模型名。官方费率、缓存设置和推理回放需要单独处理。

## 官方端点的第二个 Key

用另一个 API Key 访问官方端点的条目可以继承内置提供商。将 `baseProvider` 设为内置提供商的名称：

```json
{
  "customProviders": [
    {
      "name": "anthropic-work",
      "baseProvider": "anthropic",
      "protocol": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "apiKeyEnv": "WORK_ANTHROPIC_API_KEY",
      "model": "claude-sonnet-5-5"
    }
  ]
}
```

该别名随后使用内置提供商的模型列表、上下文和输出上限、推理设置、成本费率和请求细节；条目上显式设置的字段仍然优先。继承只在 `protocol` 和 `baseUrl` 是官方值时生效；换成其他值时 `baseProvider` 被忽略，该条目就是普通的自定义提供商。

## 会话请求头

发往 Provider HTTP 端点的每个请求都带 `X-Session-Id` 请求头，值为 KodaX 会话 id。子 Agent、Workflow 和压缩发出的请求使用根会话的 id，网关可以据此把同一个会话的请求归到一起。会话 id 采用 UUIDv7，前 12 位十六进制数字是毫秒级创建时间，端点可以由此看出会话的开始时间。如果请求选项已经设置了 `X-Session-Id`，KodaX 保留该值。

## 视觉 / 图像输入

如果自定义提供商的底层模型支持图像输入，设置 `"imageInput": true`：

```json
{
  "customProviders": [
    {
      "name": "my-vllm",
      "protocol": "openai",
      "baseUrl": "http://localhost:8000/v1",
      "apiKeyEnv": "MY_VLLM_API_KEY",
      "model": "Qwen/Qwen3.8-27B-Instruct",
      "imageInput": true
    }
  ]
}
```

这是本地托管多模态模型（由 vLLM 或 SGLang 以 OpenAI 兼容端点提供服务的 Qwen-VL 类模型）的典型配置。图像以标准 `image_url` 块发送。

对于纯文本模型，保持 `imageInput` 未设置——图像 artifact 在请求发送前会以 `MODEL_INPUT_UNSUPPORTED` 被拒绝，本地 `read` 工具也会直接拒绝读取图片文件，避免把模型不支持的图片块送入请求。

如果同一个自定义网关同时路由视觉模型和纯文本模型，可以在 `models[]` 中按模型覆写 `multimodalSupport`：

```json
"models": [
  { "id": "my-vision-model", "multimodalSupport": "image-input" },
  { "id": "my-text-model", "multimodalSupport": "none" }
]
```

单边超过 8000 px 的图像会缩小后发送；文件和对话记录保留原图。如果模型拒绝了一个带有它从未接受过的图像的请求（HTTP 400、413 或 422），KodaX 会把该图像缩到 2000 px 重试，仍被拒绝时就带上 Provider 给出的原因略去它。因此像素上限更低的模型不需要额外配置。

上下文估算按 `ceil(min(宽 × 高, cap) / 750)` 计算图像 token，`cap` 是模型的像素上限。内置 GLM 模型声明 6.1 MP，其他模型按 1.15 MP。如果你的模型视觉编码器保留更多像素，请在它的 `models[]` 条目上设置 `imagePixelCap`，让压缩及时触发：

```json
"models": [{ "id": "glm-5.3", "imagePixelCap": 6100000 }]
```

内置支持视觉的别名（Anthropic、OpenAI、Kimi、Qwen、Zhipu、MiniMax、MiMo、Ark 以及 Gemini-CLI）已默认启用图像输入。在内置 `deepseek` 别名上，默认 `deepseek-flash`（DeepSeek-V4.1-Flash）原生支持图像；旧版 `deepseek-v4-pro` 和 Codex-CLI 为纯文本；自定义提供商需要显式选择启用。

## 原生视频输入

如果自定义提供商的底层模型原生支持视频输入，请显式设置 `"videoInput": true`（默认 `false`）。历史配置中的 `"multimodalSupport": "full"` 不会隐式开启视频输入，以避免向只接受图片的既有网关发送意外的视频块。

```json
{
  "provider": "qwen4-local",
  "customProviders": [
    {
      "name": "qwen4-local",
      "protocol": "openai",
      "baseUrl": "http://localhost:8000/v1",
      "apiKeyEnv": "QWEN4_API_KEY",
      "model": "Qwen/Qwen4-35B-A3B",
      "imageInput": true,
      "videoInput": true,
      "maxVideoBytes": 20971520
    }
  ]
}
```

- **支持的自定义协议**：
  - `protocol: "openai"`（仅限 Chat Completions —— 省略 `api` 或设为 `"chat-completions"`）：发送 `{"type":"video_url","video_url":{"url":"data:<mime>;base64,..."}}`，兼容自建 vLLM、SGLang、llama.cpp 及 OpenAI 兼容网关。
  - `protocol: "anthropic"`（仅限非官方 Anthropic 兼容端点）：发送 `{"type":"video","source":{"type":"base64","media_type":"<mime>","data":"..."}}`。官方 Anthropic 端点（`api.anthropic.com`）不允许启用 `videoInput`（Claude 不支持原生视频块）。
  - `protocol: "google"`（Gemini / Vertex 原生）：发送 `{ inlineData: { mimeType, data } }`。
  - `protocol: "bedrock"`（Amazon Bedrock Converse）：发送 `{ video: { format, source: { bytes } } }`。
- **禁止的组合**：将 `"videoInput": true` 与 `"api": "responses"`（OpenAI Responses / Azure OpenAI Responses）、`protocol: "mistral"`、`protocol: "pi-messages"` 或官方 Anthropic 端点组合时，配置校验会直接报错拦截。
- **单文件大小上限（`maxVideoBytes`）**：正整数字节上限，默认 20 MiB（`20971520` 字节）。针对限制更严的网关（如 DashScope Base64 < 10 MB，原始文件约 7.5 MiB）可调低，局域网 vLLM/SGLang 可按需调高。
- **按模型覆盖**：若同一网关路由混合模型，可在 `models[]` 中按模型覆写 `"videoInput"` 与 `"maxVideoBytes"`（模型级优先于 Provider 级）：

```json
"models": [
  { "id": "Qwen/Qwen4-35B-A3B", "imageInput": true, "videoInput": true, "maxVideoBytes": 15728640 },
  { "id": "Qwen/Qwen4-Text", "videoInput": false }
]
```

- **使用方式与保护机制**：在 REPL 中直接用 `@demo.mp4` 附加本地视频（支持 `.mp4`、`.mpeg`、`.mpg`、`.mov`、`.avi`、`.flv`、`.webm`、`.wmv`、`.3gp`、`.3gpp`；严格排除 `.ts`/`.mts`/`.cts` 源码），或由模型调用 `read("demo.mp4")`。KodaX 会在全量读盘前先校验体积与容器魔数，在多轮请求中按滞回预算自动淘汰旧视频（超过 `30 MiB` 或 `2` 个视频时折叠至 `<= 20 MiB` 且 `<= 1` 个），上游对未确认视频返回 HTTP 400/413/422 时自动省略并重试一次，且会话记录仅保存路径引用而不写入 Base64。超大录屏或非视频模型请改用 `artifact_open` + `artifact_capture`（FFmpeg 抽帧）。

## fast 与 deep 档位模型

自定义 provider 可以指定它是当前 provider 时 `fast` 和 `deep` 请求使用的模型：在条目上设置 `fastModel` 和 `deepModel`。

```json
{
  "name": "my-openai-compatible",
  "protocol": "openai",
  "baseUrl": "https://example.com/v1",
  "apiKeyEnv": "MY_LLM_API_KEY",
  "model": "my-model",
  "fastModel": "my-flash-model",
  "deepModel": "my-strong-model"
}
```

子 Agent 的 `model_hint`、`sideQuery()` 的 `tier` 和会话标题生成会先使用它们，再考虑全局的 `fastProvider` / `fastModel` 与 `deepProvider` / `deepModel`，并且不离开这个 provider。要为内置 provider 映射档位，改为在 `config.json` 中设置 `providerModelTiers`，例如 `{ "openai": { "fast": "gpt-5-mini", "deep": "gpt-6.2-sol" } }`。

## 另见

- [提供商](./providers.zh-CN.md) — 内置提供商别名
- [配置文件](./config-files.zh-CN.md) — 完整 config.json 参考

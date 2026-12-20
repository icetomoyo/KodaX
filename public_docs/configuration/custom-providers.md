# Custom Providers

Point KodaX at any OpenAI-compatible or Anthropic-compatible endpoint.

## Basic custom provider

Define a custom provider in `~/.kodax/config.json`:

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

`"apiKeyEnv": "MY_LLM_API_KEY"` is a reference to an environment-variable name,
not an API key value. Put the custom provider's actual API key in the
`MY_LLM_API_KEY` environment variable, then close the current terminal and open
a new one before running `kodax`.

## Native Responses API

For an endpoint that implements OpenAI Responses, add `"api": "responses"` to
an OpenAI custom provider. Keep `baseUrl` at the API root, such as
`https://api.openai.com/v1`, and select a model available to your account.
Omitting `api` (or setting `"chat-completions"`) preserves Chat Completions.
The built-in `openai` provider remains unchanged.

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

Use the same object with `registerCustomProviders()` or `createCustomProvider()`
from `@kodax-ai/kodax/llm` (or the standalone LLM package). Set `imageInput: true`
only for image-capable models. Declare supported reasoning efforts/defaults when
known; Responses leaves the effort unspecified when neither the caller nor a
declared default selects it. `maxOutputTokens` remains the default request budget;
`outputTokenLimit` is an optional service ceiling. `promptCacheAffinity: true`
enables the existing request `promptCacheKey` option.

Both `stream()` and `complete()` use native Responses with `store:false`.
Preserve `result.contentBlocks` in the next assistant message to retain the
original text/reasoning/tool order. The existing text/thinking/tool arrays remain
available as compatibility projections. Encrypted reasoning is replayed only to
the originating provider/API/endpoint/wire model. Incomplete or malformed tool
arguments never become executable calls. Interrupted streams retain the existing
Host recovery and non-streaming fallback; declared incomplete responses surface
their failure without executing tools.

Each request uses its current tool definitions, including additions, removals and
schema changes. Completed historical calls/results keep their original names and
arguments. A `forcedToolName` absent from the current definitions is rejected
locally. Interrupted imported calls receive an explicit interrupted-result marker;
orphan results are omitted. History projection never re-executes a tool.

When changing models or endpoints, retain the original history. Known foreign
signed/encrypted reasoning is omitted from the native reasoning channel; readable
reasoning is preserved as prior-context text. New Anthropic reasoning records its
source too, so switching back can reuse the original signed history. Legacy
history without provenance retains its prior signature policy.

Responses negotiates declared effort levels after explicit parameter rejection.
Hard-rejection learning is scoped to the endpoint, API, model, declaration and
credential identity. It does not rewrite your configured effort or mark an
accepted level as verified. Old unscoped rejection records do not narrow Responses
choices. Cache affinity and `disablePromptCache` are evaluated on each request.

This slice supports client-defined function tools, text, image input, reasoning
replay and usage. Server-side tools, background tasks, WebSocket, OAuth and broader
cross-protocol history transformations remain later parity work. Validation is
offline contract testing; no live Responses account test is claimed.

## User-Agent mode

`userAgentMode` defaults to `"compat"`, which sends `KodaX` instead of the
official SDK User-Agent. Switch it to `"sdk"` only when your gateway expects the
upstream SDK header.

## Reasoning configuration

For custom reasoning models, `reasoning: { efforts, default }` is the preferred
shape; use `"reasoning": "none"` for models without thinking capability.

SDK hosts should render effort pickers from `reasoningProfile.supportedEfforts`
/ `defaultEffort` rather than assuming a fixed five-option ladder.

## OpenAI-compatible reasoning providers

Some OpenAI-compatible reasoning models require KodaX to replay the previous
assistant turn's `reasoning_content` on later requests. DeepSeek V4 thinking
mode is the known load-bearing case. Built-in DeepSeek already opts in; custom
providers must say so explicitly:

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

DeepSeek Chat Completions uses `max_tokens`; OpenAI proper defaults to
`max_completion_tokens`. Keep `replayReasoningContent` unset or `false` for
OpenAI proper and gateways that reject unknown assistant-message fields.

### Per-model overrides

If one gateway routes mixed models, prefer per-model overrides:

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

## Prompt cache affinity

If a custom endpoint is confirmed to support cache-affinity routing, set
`"promptCacheAffinity": true`. Anthropic-compatible requests then receive the
opaque logical-context key as `metadata.user_id`; OpenAI-compatible requests
receive `prompt_cache_key`. The default is `false` because some strict
compatible gateways reject unknown request fields.

## Use a built-in model behind a gateway

Set `models[].capabilityPreset` in the configuration passed to `createCustomProvider` or
`provider.custom.upsert`. The gateway model ID can differ from the built-in ID.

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

This copies GLM-5.3's 1,000,000-token context, 131,072-token output budget and
`max_tokens` field. A Run with `effort: "none"` sends `reasoning_effort: "low"`.
The preset takes precedence over the connection's reasoning defaults, even
when the connection uses `reasoning: "none"`. To disable controls on this
model, set `reasoning: "none"` on the model itself. The legacy connection
switch `supportsThinking: false` still disables controls across all models.

For token limits, explicit model fields take precedence over connection defaults, then preset defaults.
Unknown presets and mismatched protocols or APIs are rejected. The gateway keeps its URL,
authentication and wire model. Official pricing, cache settings and reasoning replay stay separate.

## A second key for an official endpoint

An entry that reaches an official endpoint with another API key can inherit
the built-in provider. Set `baseProvider` to the built-in name:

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

The alias then uses that provider's model list, context and output limits,
reasoning settings, cost rates and request details. A field set on the entry
still wins. The inheritance applies only while the protocol and `baseUrl`
are the official ones; with any other value `baseProvider` is ignored and the
entry is a plain custom provider.

## Session header

Every request to a provider's HTTP endpoint carries an `X-Session-Id` header
with the KodaX session id. Child agents, workflows and compaction send their
root session's id, so a gateway can group a whole conversation. Session ids
are UUIDv7. Their first 12 hex digits encode the creation time in
milliseconds, so the endpoint can read when the session started. If request
options already set `X-Session-Id`, KodaX keeps that value.

## Vision / image input

If your custom provider's underlying model accepts image input (vision), set
`"imageInput": true` so KodaX's image routing and the provider-policy gate both
let image artifacts through:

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

This is the typical shape for self-hosted multimodal models served by vLLM or
SGLang behind an OpenAI-compatible endpoint (Qwen-VL-style models). Images are
sent as standard `image_url` blocks, which those servers consume directly.

`imageInput: true` forces `capabilityProfile.multimodalSupport: "image-input"`
on every KodaX surface (provider instance, capability queries, policy gates),
overriding an explicit `"none"`. An advanced alternative is writing
`capabilityProfile` by hand with `"multimodalSupport": "image-input"` —
it works too, but `imageInput` is the one-field version:

```json
{
  "name": "my-vision-provider",
  "protocol": "openai",
  "baseUrl": "https://example.com/v1",
  "apiKeyEnv": "MY_LLM_API_KEY",
  "model": "my-vision-model",
  "capabilityProfile": {
    "transport": "native-api",
    "conversationSemantics": "full-history",
    "mcpSupport": "none",
    "multimodalSupport": "image-input"
  }
}
```

Leave `imageInput` unset for text-only models — image artifacts are then
rejected with `MODEL_INPUT_UNSUPPORTED` before the request is sent, and the
local `read` tool refuses image files up front instead of sending unsupported
image blocks.

If a single custom provider gateway serves both vision and text-only models,
override vision capability per model in `models[]` using `"multimodalSupport"`:

```json
"models": [
  { "id": "my-vision-model", "multimodalSupport": "image-input" },
  { "id": "my-text-model", "multimodalSupport": "none" }
]
```

KodaX sends an image over 8000 px on a side scaled down; the file and the
transcript keep the original. If the model rejects a request (HTTP 400, 413
or 422) that carries an image it has not accepted before, KodaX retries that
image at 2000 px, then leaves it out with the provider's reason. A model with
a lower pixel limit therefore needs no extra setting.

Context estimates price an image at `ceil(min(width × height, cap) / 750)`
tokens, where `cap` is the model's pixel cap. Built-in GLM models declare
6.1 MP; other models use 1.15 MP. If your model's vision encoder keeps more
pixels, set `imagePixelCap` on its `models[]` entry so compaction starts in
time:

```json
"models": [{ "id": "glm-5.3", "imagePixelCap": 6100000 }]
```

Built-in vision-capable aliases (Anthropic, OpenAI, Kimi, Qwen, Zhipu, MiniMax,
MiMo, Ark, plus Gemini-CLI) already ship with image input enabled. On the
built-in `deepseek` alias the default `deepseek-flash` (DeepSeek-V4.1-Flash)
takes images natively; the legacy `deepseek-v4-pro` id and Codex-CLI are
text-only; custom providers need to opt in.

## Native video input

If a custom provider's model accepts video input directly, opt in explicitly
with `"videoInput": true` (default `false`). Legacy `"multimodalSupport": "full"`
does not implicitly enable video input so existing image-only gateways are never
sent unexpected video blocks.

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

- **Supported custom protocols**:
  - `protocol: "openai"` (Chat Completions only — omit `api` or set `"chat-completions"`): sends `{"type":"video_url","video_url":{"url":"data:<mime>;base64,..."}}`, compatible with self-hosted vLLM, SGLang, llama.cpp, and OpenAI-compatible gateways.
  - `protocol: "anthropic"` (non-official Anthropic-compatible endpoints only): sends `{"type":"video","source":{"type":"base64","media_type":"<mime>","data":"..."}}`. Official Anthropic endpoints (`api.anthropic.com`) cannot enable `videoInput` because Claude does not accept native video blocks.
  - `protocol: "google"` (Gemini / Vertex native): sends `{ inlineData: { mimeType, data } }`.
  - `protocol: "bedrock"` (Amazon Bedrock Converse): sends `{ video: { format, source: { bytes } } }`.
- **Disallowed combinations**: setting `"videoInput": true` with `"api": "responses"` (OpenAI Responses / Azure OpenAI Responses), `protocol: "mistral"`, `protocol: "pi-messages"`, or official Anthropic endpoints fails config validation up front.
- **Size cap (`maxVideoBytes`)**: positive integer byte cap per video file, defaulting to 20 MiB (`20971520` bytes). Lower it for stricter gateways (for example DashScope's 10 MB Base64 ceiling, roughly 7.5 MiB raw) or raise it for local vLLM/SGLang servers.
- **Per-model overrides**: when one gateway serves mixed models, set `"videoInput"` and `"maxVideoBytes"` per entry in `models[]` (model-level values override provider-level settings):

```json
"models": [
  { "id": "Qwen/Qwen4-35B-A3B", "imageInput": true, "videoInput": true, "maxVideoBytes": 15728640 },
  { "id": "Qwen/Qwen4-Text", "videoInput": false }
]
```

- **Usage and safeguards**: attach local videos in the REPL with `@demo.mp4` (supports `.mp4`, `.mpeg`, `.mpg`, `.mov`, `.avi`, `.flv`, `.webm`, `.wmv`, `.3gp`, `.3gpp`; `.ts`/`.mts`/`.cts` source files are never treated as video) or let the model call `read("demo.mp4")`. KodaX checks file size before reading and sniffs container magic bytes before encoding, folds older videos out of multi-turn requests under a rolling budget (`> 30 MiB` or `> 2` videos folds to `<= 20 MiB` and `<= 1` video), automatically retries with an omission placeholder if a gateway rejects an unaccepted video with HTTP 400/413/422, and keeps canonical session transcripts path-referenced without storing Base64 blobs. For oversized recordings or non-video models, use `artifact_open` + `artifact_capture` (FFmpeg frame sampling).

## Fast and deep tier models

A custom provider can name the models that `fast` and `deep` requests use while
it is the active provider: set `fastModel` and `deepModel` on the entry.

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

They answer a child Agent's `model_hint`, a `sideQuery()` `tier` and Session title
generation before the global `fastProvider` / `fastModel` and `deepProvider` /
`deepModel` settings do, and stay on this provider. To map tiers for a built-in
provider, set `providerModelTiers` in `config.json` instead, for example
`{ "openai": { "fast": "gpt-5-mini", "deep": "gpt-6.2-sol" } }`.

## See also

- [Providers](./providers.md) — Built-in provider aliases
- [Configuration files](./config-files.md) — Full config.json reference

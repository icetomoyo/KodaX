import {
  DEFAULT_MAX_VIDEO_BYTES,
  getCustomProviderCapabilityProfile,
  getCustomProviderVideoCapabilities,
  KODAX_PROVIDER_SNAPSHOTS,
  normalizeCapabilityProfile,
} from '@kodax-ai/llm';
import type {
  KodaXImageMediaType,
  KodaXVideoMediaType,
} from './types.js';

export type KodaXInputCapabilityStatus =
  | 'supported'
  | 'provider-native-unwired'
  | 'unsupported';

export interface KodaXModalityInputCapability<TMediaType extends string> {
  readonly nativeSupported: boolean;
  readonly sdkSupported: boolean;
  readonly status: KodaXInputCapabilityStatus;
  readonly mediaTypes: readonly TMediaType[];
  readonly nativeMediaTypes?: readonly TMediaType[];
  readonly maxBytes?: number;
  readonly maxCount?: number;
  readonly reason?: string;
}

export interface ModelInputCapabilities {
  readonly text: true;
  readonly image: KodaXModalityInputCapability<KodaXImageMediaType>;
  readonly video: KodaXModalityInputCapability<KodaXVideoMediaType>;
  readonly file: KodaXModalityInputCapability<string>;
}

export interface GetModelInputCapabilitiesInput {
  readonly provider: string;
  readonly model?: string;
}

export const KODAX_IMAGE_MEDIA_TYPES: readonly KodaXImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
];

export const KODAX_VIDEO_MEDIA_TYPES: readonly KodaXVideoMediaType[] = [
  'video/mp4',
  'video/mpeg',
  'video/quicktime',
  'video/x-msvideo',
  'video/x-flv',
  'video/webm',
  'video/x-ms-wmv',
  'video/3gpp',
];

export const KODAX_FILE_MEDIA_TYPES: readonly string[] = [];

const OFFICIAL_IMAGE_PROVIDERS = new Set(['anthropic', 'openai']);
const SOURCE_BACKED_IMAGE_ROUTES = new Set([
  // Token Plan explicitly confirms image input; video entitlement is unverified.
  'mimo-coding/mimo-v2.6-pro',
  'mimo-coding/mimo-v2.6-pro-ultraspeed',
  'mimo-coding/mimo-v2.6-flash',
  // MiniMax M Plan hosts DeepSeek-Flash (DeepSeek V4.1 Flash 1214) with text + image.
  'minimax-coding/deepseek-flash',
  // Ark Coding catalog explicitly lists image input.
  'ark-coding/glm-5.4',
  'ark-coding/deepseek-v4.1-flash-1214',
  'ark-coding/deepseek-v4.1-flash',
  'ark-coding/deepseek-v4.1-flash-economy',
  'ark-coding/glm-5.3-flash',
  'ark-coding/kimi-k3.1-pro',
  'ark-coding/kimi-k3',
  'ark-coding/kimi-k2.8-preview',
  'ark-coding/doubao-seed-2.1-pro',
  'ark-coding/doubao-seed-2.1-lite',
  'ark-coding/doubao-seed-evolving',
  'ark-coding/doubao-seed-2.0-code',
  'ark-coding/doubao-seed-2.0-pro',
  'ark-coding/kimi-k2.6',
  'ark-coding/kimi-k2.7-code',
  'ark-coding/minimax-m3',
  // deepseek-flash (DeepSeek-V4.1-Flash, released 2026-09-10) has native
  // image understanding per the official pricing/vision docs. The legacy
  // deepseek-v4-flash / deepseek-v4-pro / deepseek-v4-flash-vision-exp ids
  // stay text-only here.
  'deepseek/deepseek-flash',
  'kimi-code/k3-256k',
  'qwen-token-plan/qwen4-max',
  'qwen-token-plan/qwen4-35b-a3b',
  'qwen-token-plan/qwen3.8-max',
  'qwen-token-plan/qwen3.8-flash',
  'qwen-token-plan/qwen3.7-plus',
  'qwen-token-plan/glm-5.4',
  'qwen-token-plan/kimi-k3.1-pro',
  'qwen-token-plan/deepseek-v4.1-flash-1214',
  'qwen-token-plan/deepseek-v4.1-flash',
  'qwen-token-plan/qwen3.6-flash',
  'qwen/qwen4-max',
  'qwen/qwen4-35b-a3b',
  'qwen/qwen3.8-max',
  'qwen/qwen3.8-flash',
]);
const SOURCE_BACKED_NATIVE_MEDIA_ROUTES = new Set([
  'minimax-coding/minimax-m4',
  'minimax-coding/minimax-m3.1-flash',
  'mimo/mimo-v2.6-pro',
  'mimo/mimo-v2.6-pro-ultraspeed',
  'mimo/mimo-v2.6-flash',
  'kimi-code/k3.2-flash',
  'kimi-code/k3.1-pro',
  'kimi-code/k3.1-pro-highspeed',
  'kimi-code/kimi-for-coding',
  'kimi-code/kimi-for-coding-highspeed',
  'kimi-code/k3',
  'kimi/kimi-k3.2-flash',
  'kimi/kimi-k3.1-pro',
  'kimi/kimi-k3.1-pro-highspeed',
  'kimi/kimi-k3',
  'kimi/kimi-k2.5',
  'kimi/kimi-k2.6',
  'kimi/kimi-k2.7-code',
  'kimi/kimi-k2.7-code-highspeed',
  'minimax/minimax-m3',
  // GLM-5.4 & GLM-5.3 Flash: natively multimodal GLMs (image, video, file
  // input per docs.bigmodel.cn). Same route on public API, CN Coding Plan,
  // and api.z.ai overseas mirror.
  'zai-coding/glm-5.4',
  'zhipu-coding/glm-5.4',
  'zhipu/glm-5.4',
  'zai-coding/glm-5.3-flash',
  'zhipu-coding/glm-5.3-flash',
  'zhipu/glm-5.3-flash',
]);

type ImageCapabilityRoute =
  | 'anthropic-official'
  | 'openai-official'
  | 'source-backed';

function unsupported<TMediaType extends string>(
  reason: string,
): KodaXModalityInputCapability<TMediaType> {
  return {
    nativeSupported: false,
    sdkSupported: false,
    status: 'unsupported',
    mediaTypes: [],
    maxCount: 0,
    reason,
  };
}

function supportedImage(
  reason: string,
): KodaXModalityInputCapability<KodaXImageMediaType> {
  return {
    nativeSupported: true,
    sdkSupported: true,
    status: 'supported',
    mediaTypes: KODAX_IMAGE_MEDIA_TYPES,
    nativeMediaTypes: KODAX_IMAGE_MEDIA_TYPES,
    reason,
  };
}

function supportedVideo(
  reason: string,
  maxBytes?: number,
): KodaXModalityInputCapability<KodaXVideoMediaType> {
  return {
    nativeSupported: true,
    sdkSupported: true,
    status: 'supported',
    mediaTypes: KODAX_VIDEO_MEDIA_TYPES,
    nativeMediaTypes: KODAX_VIDEO_MEDIA_TYPES,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
    reason,
  };
}

function nativeVideoUnwired(
  reason: string,
): KodaXModalityInputCapability<KodaXVideoMediaType> {
  return {
    nativeSupported: true,
    sdkSupported: false,
    status: 'provider-native-unwired',
    mediaTypes: [],
    nativeMediaTypes: KODAX_VIDEO_MEDIA_TYPES,
    maxCount: 0,
    reason,
  };
}

function normalizeProvider(provider: string): string {
  return provider.trim().toLowerCase();
}

function resolveProviderDefaultModel(provider: string): string | undefined {
  const snapshots: Record<string, { readonly model: string }> = KODAX_PROVIDER_SNAPSHOTS;
  return snapshots[provider]?.model;
}

function normalizeModel(provider: string, model: string | undefined): string | undefined {
  if (!model) return undefined;
  const normalized = model.trim().toLowerCase();
  if (provider === 'kimi') {
    if (normalized === 'k3.2-flash') return 'kimi-k3.2-flash';
    if (normalized === 'k2.5') return 'kimi-k2.5';
    if (normalized === 'k2.6') return 'kimi-k2.6';
    if (normalized === 'k2.7-code') return 'kimi-k2.7-code';
    if (normalized === 'k2.7-code-highspeed') return 'kimi-k2.7-code-highspeed';
  }
  if (provider === 'minimax-coding' || provider === 'minimax') {
    if (normalized === 'minimax-m3') return 'minimax-m3';
  }
  return normalized;
}

function hasOfficialImageSupport(provider: string): boolean {
  if (!OFFICIAL_IMAGE_PROVIDERS.has(provider)) return false;
  const snapshot = KODAX_PROVIDER_SNAPSHOTS[provider as keyof typeof KODAX_PROVIDER_SNAPSHOTS];
  if (!snapshot) return false;
  return normalizeCapabilityProfile(snapshot.capabilityProfile).multimodalSupport !== 'none';
}

function hasSourceBackedNativeMedia(provider: string, model: string | undefined): boolean {
  const normalizedModel = normalizeModel(provider, model);
  if (!normalizedModel) return false;
  const route = `${provider}/${normalizedModel}`;
  return SOURCE_BACKED_NATIVE_MEDIA_ROUTES.has(route);
}

function hasSourceBackedImage(provider: string, model: string | undefined): boolean {
  const normalizedModel = normalizeModel(provider, model);
  if (!normalizedModel) return false;
  return SOURCE_BACKED_IMAGE_ROUTES.has(`${provider}/${normalizedModel}`);
}

/**
 * Custom-provider image route: a user-declared `imageInput: true` on a
 * registered custom provider (self-hosted vLLM/SGLang multimodal endpoints).
 * Keyless registry lookup — must not require the provider's API key. Uses the
 * RAW provider name (the registry applies its own case-insensitive fallback).
 */
function hasCustomProviderImageSupport(rawProvider: string, rawModel?: string): boolean {
  const trimmed = rawProvider.trim();
  if (!trimmed) return false;
  const profile = getCustomProviderCapabilityProfile(trimmed, rawModel?.trim() || undefined);
  return profile?.multimodalSupport === 'image-input' || profile?.multimodalSupport === 'full';
}

function resolveBuiltinVideoCapability(
  provider: string,
  model: string | undefined,
): KodaXModalityInputCapability<KodaXVideoMediaType> | undefined {
  if (provider === 'anthropic') return undefined;
  const snapshots: Record<string, {
    readonly model: string;
    readonly models?: ReadonlyArray<{
      readonly id: string;
      readonly wireModel?: string;
      readonly videoInput?: boolean;
      readonly maxVideoBytes?: number;
    }>;
    readonly videoInput?: boolean;
    readonly maxVideoBytes?: number;
  }> = KODAX_PROVIDER_SNAPSHOTS;
  const snapshot = snapshots[provider];
  if (!snapshot) return undefined;

  const targetModel = model?.trim() || snapshot.model;
  const normalizedTarget = targetModel.toLowerCase();
  const findDescriptor = (id: string) =>
    snapshot.models?.find((entry) => entry.id.toLowerCase() === id.toLowerCase());
  const direct = findDescriptor(normalizedTarget);
  const wire = direct?.wireModel ? findDescriptor(direct.wireModel) : undefined;
  const effectiveDescriptor = direct ? (wire ? { ...wire, ...direct } : direct) : undefined;

  const isKnownModel = effectiveDescriptor !== undefined
    || normalizedTarget === snapshot.model.toLowerCase();
  if (!isKnownModel) return undefined;

  const videoInput = effectiveDescriptor?.videoInput ?? (snapshot.videoInput === true);
  if (!videoInput) return undefined;

  return supportedVideo(
    'Built-in model route supports KodaX native video input.',
    effectiveDescriptor?.maxVideoBytes ?? snapshot.maxVideoBytes ?? DEFAULT_MAX_VIDEO_BYTES,
  );
}

function resolveCustomProviderVideoCapability(
  rawProvider: string,
  rawModel?: string,
): KodaXModalityInputCapability<KodaXVideoMediaType> | undefined {
  const trimmed = rawProvider.trim();
  if (!trimmed) return undefined;
  const customVideo = getCustomProviderVideoCapabilities(trimmed, rawModel?.trim() || undefined);
  if (!customVideo || !customVideo.videoInput) return undefined;
  if (customVideo.protocol === 'openai' && customVideo.api !== 'responses') {
    return supportedVideo(
      'Custom OpenAI-compatible model route supports KodaX native video input.',
      customVideo.maxVideoBytes,
    );
  }
  if (customVideo.protocol === 'anthropic' && !customVideo.isOfficialAnthropic) {
    return supportedVideo(
      'Custom Anthropic-compatible model route supports KodaX native video input.',
      customVideo.maxVideoBytes,
    );
  }
  if (customVideo.protocol === 'google') {
    return supportedVideo(
      'Custom Google Gemini/Vertex model route supports KodaX native video input.',
      customVideo.maxVideoBytes,
    );
  }
  if (customVideo.protocol === 'bedrock') {
    return supportedVideo(
      'Custom AWS Bedrock Converse model route supports KodaX native video input.',
      customVideo.maxVideoBytes,
    );
  }
  return nativeVideoUnwired(
    'Custom model route declares videoInput, but KodaX SDK video sending for this protocol is not wired yet. Reject or downgrade before send.',
  );
}

function resolveImageCapabilityRoute(
  provider: string,
  officialImageSupported: boolean,
  sourceBackedImage: boolean,
  customImageSupported: boolean,
): ImageCapabilityRoute | undefined {
  if (sourceBackedImage) return 'source-backed';
  if (customImageSupported) return 'source-backed';
  if (!officialImageSupported) return undefined;
  if (provider === 'openai') return 'openai-official';
  if (provider === 'anthropic') return 'anthropic-official';
  return undefined;
}

function imageCapabilityReason(
  route: ImageCapabilityRoute,
): string {
  switch (route) {
    case 'openai-official':
      return 'Model route supports KodaX image input. Direct-path image/gif is sent as image/gif, but OpenAI requires non-animated GIF semantics.';
    case 'anthropic-official':
      return 'Model route supports KodaX image input. Direct-path image/gif is sent as image/gif, but Anthropic uses only the first frame of animated GIFs.';
    case 'source-backed':
      return 'Model route supports KodaX image input. Direct-path image/gif is sent as image/gif; animated-GIF interpretation is provider-owned.';
  }
}

export function getModelInputCapabilities(
  input: GetModelInputCapabilitiesInput,
): ModelInputCapabilities {
  const provider = normalizeProvider(input.provider);
  const model = input.model?.trim() || resolveProviderDefaultModel(provider);
  const officialImageSupported = hasOfficialImageSupport(provider);
  const sourceBackedNativeMedia = hasSourceBackedNativeMedia(provider, model);
  const sourceBackedImage = sourceBackedNativeMedia || hasSourceBackedImage(provider, model);
  const imageCapabilityRoute = resolveImageCapabilityRoute(
    provider,
    officialImageSupported,
    sourceBackedImage,
    hasCustomProviderImageSupport(input.provider, input.model),
  );
  const imageSupported = imageCapabilityRoute !== undefined;
  const builtinVideoCapability = resolveBuiltinVideoCapability(provider, model);
  const customVideoCapability = resolveCustomProviderVideoCapability(input.provider, input.model);
  const videoNative = sourceBackedNativeMedia;

  return {
    text: true,
    image: imageSupported
      ? supportedImage(imageCapabilityReason(imageCapabilityRoute))
      : unsupported('No verified KodaX image-input route for this provider/model.'),
    video: builtinVideoCapability
      ?? customVideoCapability
      ?? (videoNative
        ? nativeVideoUnwired('Model route is native-video capable, but KodaX SDK video sending is not wired yet. Reject or downgrade before send.')
        : unsupported('No verified native video route for this provider/model.')),
    file: unsupported('File artifact contract is stable, but KodaX SDK file sending/extraction is not wired yet. Reject or downgrade before send.'),
  };
}

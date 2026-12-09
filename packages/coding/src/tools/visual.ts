import { executeVisualTool, getModelInputCapabilities, VISUAL_TOOL_DEFINITIONS } from '@kodax-ai/agent/media';
import { DEFAULT_MAX_VIDEO_BYTES, resolveProvider } from '@kodax-ai/llm';
import type { LocalToolDefinition } from './types.js';
import { getToolResultAdmissionLimits } from './tool-result-policy.js';

export function isVisualImageRouteAvailable(
  model: { readonly provider: string; readonly model?: string },
): boolean {
  try {
    const profile = resolveProvider(model.provider).getCapabilityProfile(model.model);
    if (profile.transport !== 'native-api') return false;
    return profile.multimodalSupport === 'image-input'
      || profile.multimodalSupport === 'full'
      || getModelInputCapabilities(model).image.sdkSupported;
  } catch {
    return getModelInputCapabilities(model).image.sdkSupported;
  }
}

export function getVideoInputRoute(
  model: { readonly provider: string; readonly model?: string },
): { readonly available: boolean; readonly maxBytes: number } {
  const capability = getModelInputCapabilities(model).video;
  if (capability.sdkSupported) {
    return {
      available: true,
      maxBytes: capability.maxBytes ?? DEFAULT_MAX_VIDEO_BYTES,
    };
  }
  try {
    const provider = resolveProvider(model.provider);
    if (provider.getCapabilityProfile(model.model).transport !== 'native-api') {
      return { available: false, maxBytes: DEFAULT_MAX_VIDEO_BYTES };
    }
    if (provider.supportsVideoInput(model.model)) {
      return {
        available: true,
        maxBytes: provider.getMaxVideoBytes(model.model),
      };
    }
  } catch {
    // Keyless/unknown provider — trust getModelInputCapabilities result above.
  }
  return { available: false, maxBytes: DEFAULT_MAX_VIDEO_BYTES };
}

export const VISUAL_CODING_TOOLS: LocalToolDefinition[] = VISUAL_TOOL_DEFINITIONS.map(definition => ({
  ...definition, sideEffect: 'readonly', toClassifierInput: () => '',
  description: definition.name === 'visual_history' ? definition.description
    : `${definition.description} For a local image not yet accepted, use read first in this Runtime to obtain its observationId.`,
  handler: async (input, ctx) => {
    if (!ctx.visualObservationOwner || !ctx.reserveVisualOutput) return '[Tool Error] Visual observation capability unavailable in this owner.';
    const model = ctx.visualModelSelection?.() ?? ctx.parentAgentConfig;
    if (definition.name === 'visual_inspect' && model && !isVisualImageRouteAvailable(model)) {
      return '[Tool Error] Visual image route unavailable for this provider/model; visual verification remains unverified.';
    }
    return (await executeVisualTool(definition.name, input, { owner: ctx.visualObservationOwner,
      reserveOutput: (tokens, textBytes) => {
        const limits = getToolResultAdmissionLimits(definition.name);
        if (textBytes !== undefined && (textBytes > limits.maxBytes || tokens > limits.perEntryTokens)) {
          throw new Error('Pixel output exceeds final result admission; request fewer samples or views.');
        }
        return ctx.reserveVisualOutput!(tokens);
      }, signal: ctx.abortSignal })).content;
  },
}));

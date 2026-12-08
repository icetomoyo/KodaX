import type { CapabilityResult } from '../extensions/types.js';
import type { KodaXToolExecutionContext } from '../types.js';
import { readOptionalString } from './internal.js';
import { renderCapabilityToolResult } from './capability-result.js';
import type { StructuredToolResult, ToolResult } from './types.js';
import { guardedHttpGet } from './_internal/guarded-http-get.js';
import {
  convertCapabilityReadResult,
  extractHtmlTitle,
  finalizeRetrievalResult,
  renderRetrievalResult,
  readResponseTextLimited,
  stripHtmlToText,
} from './retrieval.js';

const FETCH_TIMEOUT_MS = 12_000;
const FETCH_MAX_BYTES = 512 * 1024;

export interface WebFetchToolMetadata extends Readonly<Record<string, unknown>> {
  readonly url?: string;
  readonly statusCode?: number;
}

function createFetchTimeoutSignal(timeoutMs: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), timeoutMs).unref?.();
  return controller.signal;
}

function isSupportedUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

function readCapabilityContent(result: CapabilityResult): string | undefined {
  if (typeof result.content === 'string' && result.content.trim().length > 0) {
    return result.content;
  }
  return undefined;
}

function readStructuredUrl(value: unknown): string | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return undefined;
  }
  const url = (value as { readonly url?: unknown }).url;
  return typeof url === 'string' && url.trim().length > 0 ? url.trim() : undefined;
}

export async function toolWebFetchStructured(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<StructuredToolResult> {
  let resolvedUrl = readOptionalString(input, 'url');
  let statusCode: number | undefined;
  try {
    const providerId = readOptionalString(input, 'provider_id');
    const capabilityId = readOptionalString(input, 'capability_id');

    if (providerId && capabilityId) {
      if (!ctx.extensionRuntime) {
        throw new Error('provider-backed web_fetch requires an active extension runtime.');
      }
      const {
        provider_id: _providerId,
        capability_id: _capabilityId,
        ...providerInput
      } = input;
      const providerResult = await ctx.extensionRuntime.readCapability(
        providerId,
        capabilityId,
        providerInput,
      );
      const rendered = renderCapabilityToolResult(
        { ...providerResult, structuredContent: undefined },
        (content) => renderRetrievalResult(
          convertCapabilityReadResult(
            'web_fetch',
            providerId,
            capabilityId,
            { ...providerResult, content },
            `Fetched provider capability ${capabilityId} from ${providerId}.`,
          ),
        ),
        ctx,
      );
      const capabilityUrl = resolvedUrl ?? readStructuredUrl(providerResult.structuredContent);
      const isError = (providerResult.isError ?? providerResult.metadata?.isError) === true;
      const metadata: WebFetchToolMetadata = {
        ...(capabilityUrl !== undefined ? { url: capabilityUrl } : {}),
      };
      return {
        content: rendered,
        isError,
        metadata,
      };
    }

    const url = resolvedUrl;
    if (!url) {
      throw new Error('url is required unless provider_id + capability_id are supplied.');
    }
    if (!isSupportedUrl(url)) {
      throw new Error('url must use http or https.');
    }

    const response = await guardedHttpGet(url, createFetchTimeoutSignal(FETCH_TIMEOUT_MS), {
      'user-agent': 'KodaX/0.7 retrieval',
      accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.8',
    }, {
      allowPrivateNetwork: ctx.allowPrivateNetwork,
    });
    const finalUrl = response.url;
    resolvedUrl = finalUrl;
    statusCode = response.status;
    const contentType = response.contentType ?? 'unknown';
    const { text: body, truncated, bytesRead } = await readResponseTextLimited(response.body, FETCH_MAX_BYTES);
    const isHtml = contentType.includes('text/html');
    const title = isHtml ? extractHtmlTitle(body) : undefined;
    const content = isHtml ? stripHtmlToText(body) : body;
    const sourceStatus = truncated
      ? `[SOURCE_INCOMPLETE: response exceeded the ${FETCH_MAX_BYTES / 1024} KiB network acquisition safety limit.] `
      : '';

    const rendered = await finalizeRetrievalResult({
      tool: 'web_fetch',
      scope: 'remote',
      trust: 'open-world',
      freshness: 'fresh',
      summary: `${sourceStatus}${response.status >= 200 && response.status < 300
        ? `Fetched ${finalUrl} (${response.status}).`
        : `Fetched ${finalUrl} with non-success status ${response.status}.`}`,
      content: readCapabilityContent({ kind: 'resource', content }) ?? content,
      items: title
        ? [{
          title,
          locator: finalUrl,
          metadata: { status: response.status, contentType },
        }]
        : [],
      artifacts: [{
        kind: 'url',
        label: title ?? finalUrl,
        value: finalUrl,
      }],
      metadata: {
        status: response.status,
        contentType,
        title,
        bytesRead,
        truncated,
      },
    }, ctx);

    // The fetched text the display is built from, kept verbatim for Script
    // guests; it is never parsed or classified here.
    if (ctx.toolCallId) {
      ctx.recordToolResultProjection?.(ctx.toolCallId, { content: rendered, sourceContent: content });
    }

    const metadata: WebFetchToolMetadata = {
      url: finalUrl,
      statusCode: response.status,
    };
    return {
      content: rendered,
      isError: response.status < 200 || response.status >= 400,
      metadata,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const metadata: WebFetchToolMetadata = {
      ...(resolvedUrl !== undefined ? { url: resolvedUrl } : {}),
      ...(statusCode !== undefined ? { statusCode } : {}),
    };
    return {
      content: `[Tool Error] web_fetch: ${message}`,
      isError: true,
      metadata,
    };
  }
}

export async function toolWebFetch(
  input: Record<string, unknown>,
  ctx: KodaXToolExecutionContext,
): Promise<ToolResult> {
  return (await toolWebFetchStructured(input, ctx)).content;
}

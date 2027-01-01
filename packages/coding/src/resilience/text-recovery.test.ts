import { afterEach, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { createCustomProvider, createProviderCredentialLeaseScope, runWithProviderCredentialLeaseScope,
  withProviderRequestCredential, KODAX_INTERRUPTED_TOOL_RESULT_MARKER, KodaXProviderError, type KodaXMessage } from '@kodax-ai/llm';
import * as images from '../../../llm/src/providers/image-serialization.js';
import * as videos from '../../../llm/src/providers/video-serialization.js';
import { recordRejectedImage } from '../../../llm/src/providers/rejected-image.js';
import {
  acceptRequestImages,
  acceptRequestVideos,
  commitSessionOmissions,
  createTextRecoveryState,
  projectTextRecovery,
  restoreSessionOmissions,
  tryTextRecovery,
  type TextRecoveryInput,
} from './text-recovery.js';

afterEach(() => vi.restoreAllMocks());

const orphanHistory = (): KodaXMessage[] => [{ role: 'user', content: [
  { type: 'tool_result', tool_use_id: 'completed-write', content: 'Invoice saved successfully: invoice-42.json' },
] }];

function setup(plan: Record<string, unknown> = { action: 'repair_tool_history' }) {
  const provider = createCustomProvider({ name: 'recovery-test', protocol: 'openai', model: 'test-model',
    baseUrl: 'https://provider.invalid', apiKeyEnv: 'UNUSED_RECOVERY_TEST_KEY' });
  const response: Awaited<ReturnType<typeof provider.complete>> = {
    textBlocks: [{ type: 'text', text: JSON.stringify(plan) }], thinkingBlocks: [], toolBlocks: [], stopReason: 'end_turn',
  };
  const complete = vi.spyOn(provider, 'complete').mockResolvedValue(response);
  const input: TextRecoveryInput = { state: createTextRecoveryState(),
    error: new KodaXProviderError('Invalid tool_call_id in history', provider.name, { httpStatus: 400 }),
    messages: orphanHistory(), provider, system: 'Help with the invoice.', reasoning: { enabled: false },
    attempt: 1, maxAttempts: 4, timeoutMs: 1000, onUsage: vi.fn(), onStart: vi.fn() };
  return { input, complete, response };
}

it('does not diagnose an authentication signature error reported as HTTP 400', async () => {
  const { input, complete } = setup({ action: 'sanitize_thinking' });
  input.error = new KodaXProviderError('API key signature invalid', input.provider.name, { httpStatus: 400 });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it('retains completed orphan tool evidence when repairing the request view', async () => {
  const { input } = setup();
  const original = structuredClone(input.messages);
  await tryTextRecovery(input);
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).toContain('Invoice saved successfully: invoice-42.json');
  expect(input.messages).toEqual(original);
});

it('does not inspect unrelated images for a pure tool-history error', async () => {
  const inspect = vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({
    validation: { status: 'valid', mediaType: 'image/png' }, dataHash: 'valid-image',
  });
  const { input } = setup();
  input.messages.push({ role: 'user', content: [{ type: 'image', path: 'unrelated.png' }] });
  await tryTextRecovery(input);
  expect(inspect).not.toHaveBeenCalled();
});

it.each([
  ['Quota exceeded', 400], ['Insufficient balance', 400], ['Permission denied', 422],
  ['Invalid tool_call_id', 401], ['Invalid tool_call_id', 403], ['Invalid tool_call_id', 500],
])('does not diagnose %s (HTTP %i)', async (message, status) => {
  const { input, complete } = setup();
  input.error = new KodaXProviderError(message, input.provider.name, { httpStatus: status });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it('does not spend a diagnostic when the remaining request budget cannot include the resume', async () => {
  const { input, complete } = setup();
  input.attempt = 3;
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it('does not diagnose while a follow-up is already pending', async () => {
  const { input, complete } = setup();
  input.hasPendingInputs = () => true;
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it.each(['queued input', 'history mutation'])('discards a diagnostic made stale by %s', async (change) => {
  const { input, complete, response } = setup();
  let pending = false;
  input.hasPendingInputs = () => pending;
  complete.mockImplementation(async () => {
    if (change === 'queued input') pending = true;
    else input.messages.push({ role: 'user', content: 'Stop editing the invoice.' });
    return response;
  });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(projectTextRecovery(input.messages, input.state)).toBe(input.messages);
});

it('does not make a request after caller cancellation', async () => {
  const { input, complete } = setup();
  const abort = new AbortController();
  abort.abort();
  input.signal = abort.signal;
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
});

it('propagates caller cancellation to an in-flight diagnostic request', async () => {
  const { input, complete } = setup();
  const abort = new AbortController();
  input.signal = abort.signal;
  complete.mockImplementation(async (_messages, _tools, _system, _reasoning, _options, signal) => {
    if (!signal) throw new Error('Diagnostic request has no abort signal');
    const cancelled = new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    abort.abort(new DOMException('Cancelled by test', 'AbortError'));
    return cancelled;
  });
  await expect(tryTextRecovery(input)).rejects.toMatchObject({ name: 'AbortError' });
  expect(projectTextRecovery(input.messages, input.state)).toBe(input.messages);
});

it('stops a timed-out diagnostic request without applying its plan', async () => {
  const { input, complete } = setup();
  input.timeoutMs = 20;
  complete.mockImplementation(async (_messages, _tools, _system, _reasoning, _options, signal) => {
    if (!signal) throw new Error('Diagnostic request has no deadline signal');
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
  });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(projectTextRecovery(input.messages, input.state)).toBe(input.messages);
});

function imageSetup(attachmentId = 'm0/b0') {
  const fixture = setup({ action: 'omit_attachment', attachmentId });
  fixture.input.error = new KodaXProviderError('Invalid image format', fixture.input.provider.name, { httpStatus: 400 });
  fixture.input.messages = [{ role: 'user', content: [{ type: 'image', path: 'original.png', mediaType: 'image/png' }] }];
  return fixture;
}

it.each(['unknown-id', 'm0/b0'])('does not omit a valid image when diagnosis selects %s without rejection evidence', async (id) => {
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({
    validation: { status: 'valid', mediaType: 'image/png' }, dataHash: 'normal-image',
  });
  const { input } = imageSetup(id);
  const original = structuredClone(input.messages);
  expect(await tryTextRecovery(input)).toBe(false);
  expect(projectTextRecovery(input.messages, input.state)).toEqual(original);
  expect(input.messages).toEqual(original);
});

it('permits only one diagnostic in the recovery scope and preserves canonical image history', async () => {
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({ validation: { status: 'invalid' }, dataHash: 'bad-image' });
  const { input, complete } = imageSetup();
  const original = structuredClone(input.messages);
  expect(await tryTextRecovery(input)).toBe(true);
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).toHaveBeenCalledOnce();
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).not.toContain('original.png');
  expect(input.messages).toEqual(original);
});

it('stops waiting for local inspection at the diagnostic deadline', async () => {
  let finish!: (result: Awaited<ReturnType<typeof images.inspectPreparedImage>>) => void;
  vi.spyOn(images, 'inspectPreparedImage').mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const { input, complete } = imageSetup();
  input.timeoutMs = 20;
  const recovery = tryTextRecovery(input);
  let probeTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([recovery.then(() => 'settled'), new Promise<string>(resolve => {
      probeTimer = setTimeout(() => resolve('still waiting'), 250);
    })]);
    expect(result).toBe('settled');
    expect(complete).not.toHaveBeenCalled();
  } finally {
    if (probeTimer) clearTimeout(probeTimer);
    finish({ validation: { status: 'invalid' }, dataHash: 'bad-image' });
    await recovery;
  }
});

it('retains exact rejected-image evidence across broker credential redaction', async () => {
  const { input } = imageSetup();
  const bytes = Buffer.from('upstream-rejected-original-image');
  const dataHash = createHash('sha256').update(bytes).digest('hex');
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockReturnValue({ dataHash, mediaType: 'image/png' });
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({
    validation: { status: 'valid', mediaType: 'image/png' }, dataHash,
  });
  input.error.message = 'Invalid image format at messages[0].content[0]';
  recordRejectedImage(input.error, { messages: [{ role: 'user', content: [{ type: 'image_url',
    image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } }] }] });
  const scope = createProviderCredentialLeaseScope({ allowedProviders: [input.provider.name],
    acquire: async () => 'synthetic-credential-for-redaction' });
  try {
    const failure = await runWithProviderCredentialLeaseScope(scope, () => withProviderRequestCredential(
      input.provider.name, 'primary', undefined, async () => { throw input.error; },
    ).catch((error: unknown) => error));
    if (!(failure instanceof Error)) throw new Error('Expected a provider failure');
    input.error = failure;
    expect(await tryTextRecovery(input)).toBe(true);
  } finally { scope.close(); }
});

it('omits only the inspected bad image and preserves a valid companion and completed result', async () => {
  const { input } = imageSetup('m0/b0/i1');
  const bad = { type: 'image' as const, path: 'bad.png' };
  const good = { type: 'image' as const, path: 'good.png' };
  input.messages = [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'read-header', content: [
    { type: 'text', text: 'Existing quote file was saved.' }, bad, good,
  ] }] }];
  vi.spyOn(images, 'inspectPreparedImage').mockImplementation(async block => block === bad
    ? { validation: { status: 'invalid' }, dataHash: 'bad' }
    : { validation: { status: 'valid', mediaType: 'image/png' }, dataHash: 'good' });
  const original = structuredClone(input.messages);
  expect(await tryTextRecovery(input)).toBe(true);
  const projected = projectTextRecovery(input.messages, input.state);
  expect(JSON.stringify(projected)).toContain('Existing quote file was saved.');
  expect(JSON.stringify(projected)).toContain('good.png');
  expect(JSON.stringify(projected)).not.toContain('bad.png');
  expect(input.messages).toEqual(original);
});

it('does not erase a write whose execution status is unknown', async () => {
  const { input } = setup();
  input.messages = [{ role: 'user', content: 'Continue the existing task.' },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'unfinished', name: 'write', input: { path: 'invoice' } }] }];
  const original = structuredClone(input.messages);
  expect(await tryTextRecovery(input)).toBe(true);
  const projected = JSON.stringify(projectTextRecovery(input.messages, input.state));
  expect(projected).toContain('unfinished');
  expect(projected).toContain(KODAX_INTERRUPTED_TOOL_RESULT_MARKER);
  expect(input.messages).toEqual(original);
});

it('cleans explicitly rejected opaque reasoning without deleting ordinary text', async () => {
  const { input } = setup({ action: 'sanitize_thinking' });
  input.error.message = 'Invalid thinking signature';
  input.messages = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'private trace', signature: 'old' },
    { type: 'text', text: 'The draft was saved.' }] }];
  expect(await tryTextRecovery(input)).toBe(true);
  const projected = JSON.stringify(projectTextRecovery(input.messages, input.state));
  expect(projected).not.toContain('private trace');
  expect(projected).toContain('The draft was saved.');
});

it.each(['malformed', 'truncated', 'tool-call'])('does not apply a %s diagnostic response', async kind => {
  const { input, response } = imageSetup();
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({ validation: { status: 'invalid' }, dataHash: 'bad' });
  if (kind === 'malformed') response.textBlocks[0]!.text = '{incomplete';
  if (kind === 'truncated') response.stopReason = 'max_tokens';
  if (kind === 'tool-call') response.toolBlocks.push({ type: 'tool_use', id: 'write', name: 'write', input: { path: 'invoice' } });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(projectTextRecovery(input.messages, input.state)).toBe(input.messages);
});

it('does not strip fresh valid reasoning produced after the repaired request', async () => {
  const { input } = setup({ action: 'sanitize_thinking' });
  input.error.message = 'Invalid thinking signature';
  input.messages = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'rejected', signature: 'old' }] }];
  expect(await tryTextRecovery(input)).toBe(true);
  const fresh = { type: 'thinking' as const, thinking: 'fresh valid reasoning', signature: 'new-valid' };
  input.messages.push({ role: 'assistant', content: [fresh, { type: 'text', text: 'Continue.' }] });
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).toContain('fresh valid reasoning');
});

it('does not erase later operations after a tool-history projection was activated', async () => {
  const { input } = setup();
  input.messages = [{ role: 'assistant', content: [] }];
  expect(await tryTextRecovery(input)).toBe(true);
  input.messages.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'later-write', name: 'write', input: { path: 'invoice' } }] });
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).toContain('later-write');
});

// Issue 449: a pixel limit stricter than the default is fixed by smaller request images, not by a diagnosis.
it('retries an image rejection with smaller images before spending the diagnostic', async () => {
  const { input, complete } = imageSetup();
  input.error = new KodaXProviderError('image width and height must each be at most 4096 pixels', input.provider.name, { httpStatus: 400 });
  const reduce = vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(true);
  expect(await tryTextRecovery(input)).toBe(true);
  expect(reduce).toHaveBeenCalledWith(input.messages, 'recovery-test\0test-model', true);
  expect(complete).not.toHaveBeenCalled();
  expect(input.state.used).toBe(false);
  expect(projectTextRecovery(input.messages, input.state)).toBe(input.messages);
});

// The rejection text may not name the cause; images the provider never accepted are still the suspects.
it('retries new images smaller even when the rejection does not mention images', async () => {
  const { input, complete } = setup();
  const reduce = vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(true);
  expect(await tryTextRecovery(input)).toBe(true);
  expect(reduce).toHaveBeenCalledWith(input.messages, 'recovery-test\0test-model', false);
  expect(complete).not.toHaveBeenCalled();
});

it.each([['API key signature invalid', 400], ['Insufficient balance', 400], ['bad image', 401], ['bad image', 500]])(
  'leaves images alone for %s (HTTP %i)', async (message, status) => {
    const { input } = imageSetup();
    input.error = new KodaXProviderError(message, input.provider.name, { httpStatus: status });
    const reduce = vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(true);
    const unaccepted = vi.spyOn(images, 'unacceptedPreparedImages');
    await tryTextRecovery(input);
    expect(reduce).not.toHaveBeenCalled();
    expect(unaccepted).not.toHaveBeenCalled();
  });

it('omits images the provider never accepted when smaller copies are still rejected, before any diagnosis', async () => {
  const { input, complete } = setup({ action: 'stop', reason: 'no evidence' });
  const image = { type: 'image' as const, path: 'new-shot.png', mediaType: 'image/png' };
  input.messages.push({ role: 'user', content: [image] });
  input.error = new KodaXProviderError('400 {"error":{"message":"Request content is not supported","type":"invalid_request_error"}}',
    input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  const unaccepted = vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([image]);
  expect(await tryTextRecovery(input)).toBe(true);
  expect(unaccepted).toHaveBeenCalledWith(input.messages, 'recovery-test\0test-model');
  expect(complete).not.toHaveBeenCalled();
  expect(input.state.used).toBe(false);
  const projected = JSON.stringify(projectTextRecovery(input.messages, input.state));
  expect(projected).not.toContain('new-shot.png');
  expect(projected).toContain('Request content is not supported');
  // Nothing new to omit and no actionable diagnostic candidate: skip diagnosis instead of wasting a model call.
  input.messages = projectTextRecovery(input.messages, input.state);
  unaccepted.mockReturnValue([]);
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
  expect(input.onStart).not.toHaveBeenCalled();
  // Once an actionable error arrives, the diagnostic is still available because tryOmitNewImages left state.used false.
  input.error = new KodaXProviderError('Invalid tool_call_id in history', input.provider.name, { httpStatus: 400 });
  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).toHaveBeenCalledOnce();
});

it('tells the model why a rejected image was omitted', async () => {
  const { input } = imageSetup();
  const bytes = Buffer.from('oversized-screenshot');
  const dataHash = createHash('sha256').update(bytes).digest('hex');
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockReturnValue({ dataHash, mediaType: 'image/png' });
  input.error = new KodaXProviderError('400 {"error":{"message":"image at messages[0].content[0]: width and height must each be at most 4096 pixels","type":"invalid_request_error"}}',
    input.provider.name, { httpStatus: 400 });
  recordRejectedImage(input.error, { messages: [{ role: 'user', content: [{ type: 'image_url',
    image_url: { url: `data:image/png;base64,${bytes.toString('base64')}` } }] }] });
  expect(await tryTextRecovery(input)).toBe(true);
  const projected = JSON.stringify(projectTextRecovery(input.messages, input.state));
  expect(projected).toContain('width and height must each be at most 4096 pixels');
  expect(projected).not.toContain('invalid_request_error');
});

it('tells the model that an omitted image could not be decoded', async () => {
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({ validation: { status: 'invalid' }, dataHash: 'bad-image' });
  const { input } = imageSetup();
  expect(await tryTextRecovery(input)).toBe(true);
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).toContain('cannot be decoded');
});

it.each([400, 413, 422])('omits unaccepted prepared videos on HTTP %i content rejection without spending a diagnostic call and strips nativeHistory', async (status) => {
  const { input, complete } = setup({ action: 'stop', reason: 'no evidence' });
  const topVideo = { type: 'video' as const, path: 'clip-a.mp4', mediaType: 'video/mp4' };
  const toolVideo = { type: 'video' as const, path: 'clip-b.mp4', mediaType: 'video/mp4' };
  input.messages = [
    { role: 'assistant', content: [{ type: 'text', text: 'earlier' }], nativeHistory: { version: 1, model: 'k3', blocks: [] } as never },
    { role: 'user', content: [topVideo] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'read', input: { path: 'clip-b.mp4' } }], nativeHistory: { version: 1, model: 'k3', blocks: [] } as never },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [{ type: 'text', text: 'ok' }, toolVideo] }] },
  ];
  const original = structuredClone(input.messages);
  input.error = new KodaXProviderError(
    `${status} {"error":{"message":"Video payload exceeds gateway limit"}}`,
    input.provider.name,
    { httpStatus: status },
  );
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  const unacceptedVideos = vi.spyOn(videos, 'unacceptedPreparedVideos').mockReturnValue([topVideo, toolVideo]);

  expect(await tryTextRecovery(input)).toBe(true);
  expect(unacceptedVideos).toHaveBeenCalledWith(input.messages, 'recovery-test\0test-model');
  expect(complete).not.toHaveBeenCalled();
  expect(input.state.used).toBe(false);

  const projected = projectTextRecovery(input.messages, input.state);
  const serialized = JSON.stringify(projected);
  expect(serialized).not.toContain('clip-a.mp4');
  expect(serialized).not.toContain('"type":"video"');
  expect(serialized).toContain('Video payload exceeds gateway limit');
  expect(serialized).toContain('artifact_open');
  expect(serialized).toContain('artifact_capture');
  // Earlier assistant message keeps nativeHistory; assistant at index >= earliestModifiedIndex (1) has it stripped
  expect(projected[0]!.nativeHistory).toBeDefined();
  expect(projected[2]!.nativeHistory).toBeUndefined();
  // Canonical input untouched
  expect(input.messages).toEqual(original);
});

it('records video blocks as inspectable video attachments in diagnosticContext rather than Opaque reasoning omitted', async () => {
  const { input, complete } = setup({ action: 'omit_attachment', attachmentId: 'm0/b0' });
  const badVideo = { type: 'video' as const, path: 'corrupt.mp4', mediaType: 'video/mp4' };
  input.messages = [{ role: 'user', content: [badVideo] }];
  input.error = new KodaXProviderError('Invalid video container', input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  vi.spyOn(videos, 'unacceptedPreparedVideos').mockReturnValue([]);
  vi.spyOn(videos, 'inspectPreparedVideo').mockResolvedValue({ placeholder: videos.INVALID_VIDEO_PLACEHOLDER });

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  const diagPrompt = String(complete.mock.calls[0]![0][0]!.content);
  const historyLine = diagPrompt.split('History:\n')[1]!;
  const record = JSON.parse(historyLine) as { role: string; content: string };
  expect(JSON.parse(record.content)).toMatchObject({
    attachmentId: 'm0/b0',
    kind: 'video',
    path: 'corrupt.mp4',
    mediaType: 'video/mp4',
  });
  expect(diagPrompt).not.toContain('[Opaque reasoning omitted]');
  expect(JSON.stringify(projectTextRecovery(input.messages, input.state))).not.toContain('"type":"video"');
});

it('acceptRequestVideos marks prepared videos accepted for the provider/model target', () => {
  const { input } = setup();
  const markSpy = vi.spyOn(videos, 'markPreparedVideosAccepted').mockImplementation(() => undefined);
  acceptRequestVideos(input.messages, input.provider, 'custom-video-model');
  expect(markSpy).toHaveBeenCalledWith(input.messages, 'recovery-test\0custom-video-model');
});

it('deduplicates older identical accepted images on image rejection before any diagnosis (KBot 34->30 deadlock)', async () => {
  const { input, complete } = setup({ action: 'stop', reason: 'no evidence' });
  const olderDup = { type: 'image' as const, path: '/media/dup.png', mediaType: 'image/png', observationId: 'obs_old_dup' };
  const unique = { type: 'image' as const, path: '/media/unique.png', mediaType: 'image/png', observationId: 'obs_unique' };
  const newerDup = { type: 'image' as const, path: '/media/dup.png', mediaType: 'image/png', observationId: 'obs_new_dup' };
  input.messages = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-1', content: [olderDup] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-2', content: [unique] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-3', content: [newerDup] }] },
  ];
  input.error = new KodaXProviderError('400 {"error":{"message":"Request image limit exceeded"}}', input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockImplementation(block => ({
    dataHash: block.path === '/media/dup.png' ? 'hash-dup' : 'hash-unique',
    mediaType: 'image/png',
  }));

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).not.toHaveBeenCalled();
  expect(input.state.used).toBe(false);

  const projected = projectTextRecovery(input.messages, input.state);
  const firstResult = (projected[0]!.content as Array<{ type: string; content: Array<{ type: string; text?: string; path?: string }> }>)[0]!.content[0]!;
  const secondResult = (projected[1]!.content as Array<{ type: string; content: Array<{ type: string; path?: string }> }>)[0]!.content[0]!;
  const thirdResult = (projected[2]!.content as Array<{ type: string; content: Array<{ type: string; path?: string }> }>)[0]!.content[0]!;
  expect(firstResult.type).toBe('text');
  expect(firstResult.text).toContain('Duplicate historical image omitted');
  expect(firstResult.text).toContain('obs_old_dup');
  expect(secondResult).toEqual(unique);
  expect(thirdResult).toEqual(newerDup);
});

it('progressively halves oldest accepted historical images on image-limit 400/413 while preserving newest and observationId recall hints', async () => {
  const { input, complete } = setup({ action: 'stop', reason: 'no evidence' });
  const blocks = Array.from({ length: 6 }, (_, i) => ({
    type: 'image' as const,
    path: `/media/img-${i}.png`,
    mediaType: 'image/png',
    observationId: `obs_${i}`,
  }));
  input.messages = blocks.map((block, i) => ({
    role: 'user' as const,
    content: [{ type: 'tool_result' as const, tool_use_id: `call-${i}`, content: [block] }],
  }));
  input.error = new KodaXProviderError('400 {"error":{"message":"Provider rejected image payload"}}', input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockImplementation(block => ({
    dataHash: `hash-${block.path}`,
    mediaType: 'image/png',
  }));

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).not.toHaveBeenCalled();
  const projected = projectTextRecovery(input.messages, input.state);
  const remaining = projected.flatMap(m => (typeof m.content === 'string' ? [] : m.content))
    .flatMap(b => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : []))
    .filter(item => item.type === 'image');
  expect(remaining).toEqual(blocks.slice(3));
  const serialized = JSON.stringify(projected);
  expect(serialized).toContain('obs_0');
  expect(serialized).toContain('visual_inspect');
});

it('on explicit image-count limit error, trims older accepted images first so a newly attached image stays visible', async () => {
  const { input, complete } = setup({ action: 'stop', reason: 'no evidence' });
  const oldBlocks = Array.from({ length: 4 }, (_, i) => ({
    type: 'image' as const,
    path: `/media/old-${i}.png`,
    mediaType: 'image/png',
    observationId: `obs_old_${i}`,
  }));
  const fresh = { type: 'image' as const, path: '/media/fresh.png', mediaType: 'image/png', observationId: 'obs_fresh' };
  input.messages = [
    ...oldBlocks.map((block, i) => ({
      role: 'user' as const,
      content: [{ type: 'tool_result' as const, tool_use_id: `old-${i}`, content: [block] }],
    })),
    { role: 'user' as const, content: [{ type: 'tool_result' as const, tool_use_id: 'fresh-call', content: [fresh] }] },
  ];
  input.error = new KodaXProviderError('At most 30 image(s) may be provided in one request.', input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([fresh]);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockImplementation(block => ({
    dataHash: `hash-${block.path}`,
    mediaType: 'image/png',
  }));

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).not.toHaveBeenCalled();
  const projected = projectTextRecovery(input.messages, input.state);
  const remaining = projected.flatMap(m => (typeof m.content === 'string' ? [] : m.content))
    .flatMap(b => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : []))
    .filter(item => item.type === 'image');
  expect(remaining).toContainEqual(fresh);
  expect(remaining.length).toBeLessThan(5);
});

it('never trims accepted historical images for tool_call_id or thinking errors', async () => {
  const { input } = setup({ action: 'stop', reason: 'no change' });
  const imgs = [
    { type: 'image' as const, path: '/media/a.png', mediaType: 'image/png' },
    { type: 'image' as const, path: '/media/b.png', mediaType: 'image/png' },
  ];
  input.messages = [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: [imgs[0]!] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: [imgs[1]!] }] },
  ];
  input.error = new KodaXProviderError('Invalid tool_call_id for image tool result', input.provider.name, { httpStatus: 400 });
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockReturnValue({ dataHash: 'same-hash', mediaType: 'image/png' });

  expect(await tryTextRecovery(input)).toBe(false);
  expect(input.state.omitted.size).toBe(0);
});

it('restores committed omissions across reloaded Run messages per (sessionId, provider, model) and isolates model switches', () => {
  const { input } = setup();
  const sessionId = `sess-omission-${Date.now()}`;
  const makeMessages = (): KodaXMessage[] => [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-old', content: [{ type: 'image', path: '/media/dup.png', mediaType: 'image/png' }] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-new', content: [{ type: 'image', path: '/media/dup.png', mediaType: 'image/png' }] }] },
    { role: 'user', content: [{ type: 'text', text: 'check screenshot' }, { type: 'image', path: '/media/user.png', mediaType: 'image/png' }] },
  ];

  // Run 1 omits only call-old and user.png, then succeeds and commits.
  const run1Messages = makeMessages();
  const run1State = createTextRecoveryState(sessionId);
  const oldToolResult = Array.isArray(run1Messages[0]!.content) ? run1Messages[0]!.content[0] : undefined;
  const oldImg = (oldToolResult && oldToolResult.type === 'tool_result' && Array.isArray(oldToolResult.content)
    ? oldToolResult.content[0]
    : undefined) as Extract<KodaXMessage['content'][number], { type: 'image' }>;
  const userImg = (run1Messages[2]!.content as Array<unknown>)[1] as Extract<KodaXMessage['content'][number], { type: 'image' }>;
  run1State.omitted.set(oldImg, '[Omitted old dup]');
  run1State.omitted.set(userImg, '[Omitted user img]');
  acceptRequestImages(projectTextRecovery(run1Messages, run1State), input.provider, 'qwen-vl');
  commitSessionOmissions(run1Messages, run1State, input.provider, 'qwen-vl');

  // Run 2 reloads brand-new message objects on the same (session, provider, model).
  const run2Messages = makeMessages();
  const run2State = createTextRecoveryState(sessionId);
  restoreSessionOmissions(run2Messages, run2State, input.provider, 'qwen-vl');
  const projectedRun2 = projectTextRecovery(run2Messages, run2State);
  expect(JSON.stringify(projectedRun2[0])).toContain('[Omitted old dup]');
  expect(JSON.stringify(projectedRun2[1])).toContain('/media/dup.png');
  expect(JSON.stringify(projectedRun2[2])).toContain('[Omitted user img]');

  // Switching to a different model starts clean with all canonical images intact.
  restoreSessionOmissions(run2Messages, run2State, input.provider, 'claude-sonnet');
  const projectedOtherModel = projectTextRecovery(run2Messages, run2State);
  expect(projectedOtherModel).toBe(run2Messages);
});

it('downgrades reasoning effort and bounds maxOutputTokens during text_diagnosis', async () => {
  const { input, complete } = setup({ action: 'repair_tool_history' });
  input.messages = [{ role: 'assistant', content: [] }];
  input.reasoning = { enabled: true, effort: 'high' };
  input.maxOutputTokens = 32_000;

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  const [, , , passedReasoning, passedOptions] = complete.mock.calls[0]!;
  expect(passedReasoning).toEqual({ enabled: false });
  expect(passedOptions?.maxOutputTokensOverride).toBe(512);
});

it('explicitly disables thinking via effort=none when the reasoning profile supports it', async () => {
  const { input, complete } = setup({ action: 'repair_tool_history' });
  input.messages = [{ role: 'assistant', content: [] }];
  vi.spyOn(input.provider, 'getReasoningProfile').mockReturnValue({
    effortStrategy: 'openai-chat-effort',
    supportsDisabledThinking: true,
    supportedEfforts: [
      { value: 'none', description: 'Off' },
      { value: 'high', description: 'High' },
    ],
  });
  input.reasoning = { enabled: true, effort: 'high' };
  input.maxOutputTokens = 32_000;

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  const [, , , passedReasoning, passedOptions] = complete.mock.calls[0]!;
  expect(passedReasoning).toEqual({ effort: 'none' });
  expect(passedOptions?.maxOutputTokensOverride).toBe(512);
});

it('bounds text_diagnosis maxOutputTokens with thinking headroom for always-thinking models', async () => {
  const { input, complete } = setup({ action: 'repair_tool_history' });
  input.messages = [{ role: 'assistant', content: [] }];
  vi.spyOn(input.provider, 'getReasoningProfile').mockReturnValue({
    effortStrategy: 'openai-chat-effort',
    supportsDisabledThinking: false,
    localRejectEfforts: ['none'],
    supportedEfforts: [
      { value: 'low', description: 'Low' },
      { value: 'high', description: 'High' },
    ],
  });
  input.reasoning = { enabled: true, effort: 'high' };
  input.maxOutputTokens = 32_000;

  expect(await tryTextRecovery(input)).toBe(true);
  expect(complete).toHaveBeenCalledOnce();
  const [, , , passedReasoning, passedOptions] = complete.mock.calls[0]!;
  expect(passedReasoning).toEqual({ effort: 'low' });
  expect(passedOptions?.maxOutputTokensOverride).toBe(1536);
});

it('skips text_diagnosis LLM call and onStart when no applyPlan action is locally eligible', async () => {
  const { input, complete } = imageSetup('m0/b0');
  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'unacceptedPreparedImages').mockReturnValue([]);
  vi.spyOn(images, 'inspectPreparedImage').mockResolvedValue({
    validation: { status: 'valid', mediaType: 'image/png' },
    dataHash: 'valid-image',
  });

  expect(await tryTextRecovery(input)).toBe(false);
  expect(complete).not.toHaveBeenCalled();
  expect(input.onStart).not.toHaveBeenCalled();
  expect(input.state.used).toBe(false);
});

it('breaks the KBot 39-image (34 accepted incl. 4 duplicates + 5 unaccepted, cap 30) cross-run deadlock without diagnosis', async () => {
  const { input, complete } = setup({ action: 'stop', reason: 'cannot fix count' });
  const build39Messages = (): KodaXMessage[] => {
    const msgs: KodaXMessage[] = [];
    // 30 unique accepted images
    for (let i = 0; i < 30; i++) {
      msgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call-acc-${i}`, content: [{ type: 'image', path: `/media/acc-${i}.png`, mediaType: 'image/png', observationId: `obs_acc_${i}` }] }],
      });
    }
    // 4 duplicate images whose SHA-256 already matched acc-0..3
    for (let i = 0; i < 4; i++) {
      msgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call-dup-${i}`, content: [{ type: 'image', path: `/media/acc-${i}.png`, mediaType: 'image/png', observationId: `obs_dup_${i}` }] }],
      });
    }
    // 5 never-accepted new images
    for (let i = 0; i < 5; i++) {
      msgs.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call-new-${i}`, content: [{ type: 'image', path: `/media/new-${i}.png`, mediaType: 'image/png', observationId: `obs_new_${i}` }] }],
      });
    }
    return msgs;
  };
  const countImages = (messages: readonly KodaXMessage[]): number =>
    messages.flatMap(m => (typeof m.content === 'string' ? [] : m.content))
      .flatMap(b => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : []))
      .filter(item => item.type === 'image').length;

  vi.spyOn(images, 'reducePreparedImages').mockResolvedValue(false);
  vi.spyOn(images, 'getPreparedImageDiagnostic').mockImplementation(block => ({
    dataHash: `sha-${block.path}`,
    mediaType: 'image/png',
  }));
  vi.spyOn(images, 'unacceptedPreparedImages').mockImplementation(messages =>
    messages.flatMap(m => (typeof m.content === 'string' ? [] : m.content))
      .flatMap(b => (b.type === 'tool_result' && Array.isArray(b.content) ? b.content : []))
      .filter((item): item is Extract<KodaXMessage['content'][number], { type: 'image' }> =>
        item.type === 'image' && item.path.startsWith('/media/new-')));

  // Simulate post-restart / cold Run 2 with 39 images, cap 30, generic image error (doesn't match count regex).
  const sessionId = `sess-kbot-39-${Date.now()}`;
  const run2Raw = build39Messages();
  const run2State = createTextRecoveryState(sessionId);
  let wire = projectTextRecovery(run2Raw, run2State);
  let rejections = 0;
  while (countImages(wire) > 30) {
    rejections += 1;
    const recovered = await tryTextRecovery({
      ...input,
      state: run2State,
      messages: wire,
      error: new KodaXProviderError('400 {"error":{"message":"Provider rejected image request"}}', input.provider.name, { httpStatus: 400 }),
    });
    expect(recovered).toBe(true);
    wire = projectTextRecovery(run2Raw, run2State);
  }
  expect(countImages(wire)).toBe(30);
  expect(rejections).toBe(2); // step 1: omit 5 unaccepted (34); step 2: dedup 4 older duplicates (30)
  expect(complete).not.toHaveBeenCalled();
  expect(input.onStart).not.toHaveBeenCalled();
  commitSessionOmissions(run2Raw, run2State, input.provider, 'qwen-vl');

  // Run 3 reloads fresh message objects from JSONL: Attempt 1 is immediately <= 30 with 0 rejections!
  const run3Raw = build39Messages();
  const run3State = createTextRecoveryState(sessionId);
  restoreSessionOmissions(run3Raw, run3State, input.provider, 'qwen-vl');
  const run3Wire = projectTextRecovery(run3Raw, run3State);
  expect(countImages(run3Wire)).toBe(30);
  expect(complete).not.toHaveBeenCalled();
});

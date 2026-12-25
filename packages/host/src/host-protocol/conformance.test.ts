import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

import { HOST_CLOSE_CODES, hostLinkEnd } from './close.js';
import { HOST_PROTOCOL, HOST_PROTOCOL_REVISION, hostProtocolErrorFrom, parseHostRpcFrame, requireEphemeralMedia, requireHostToolBlocks, requireHostToolSerialScope, requireProviderAttemptsBudget } from './codec.js';
import { SERVER_NOTIFICATIONS } from './contract.js';
import { requireLeaseAnswer } from './lease-answer.js';
import { HOST_METHODS, type HostMethodRegistry } from './methods.js';
import { applyViewOps, viewPatchStep, type SyncView, type ViewOp, type ViewPosition } from './view-sync.js';

const fixtures: {
  protocol: string;
  revision: number;
  codec: { name: string; frame: string; expected: unknown }[];
  viewSync: ({ name: string; expected: unknown } & (
    | { current: ViewPosition; patch: ViewPosition }
    | { view: SyncView; ops: ViewOp[] }
  ))[];
  closeCodes: { code: number; expected: unknown }[];
  wireSamples: {
    name: string;
    frame: object;
    responseTo?: string;
    revision?: number;
    expected: 'accept' | 'reject' | 'answer_required' | 'host_tool_blocks_unsupported' | 'host_tool_serial_scope_unsupported' | 'ephemeral_media_unsupported' | 'provider_attempts_budget_unsupported';
  }[];
} = JSON.parse(readFileSync(new URL('./host-protocol.conformance.json', import.meta.url), 'utf8'));

it('targets the current protocol revision', () => {
  expect(fixtures.protocol).toBe(HOST_PROTOCOL);
  expect(fixtures.revision).toBe(HOST_PROTOCOL_REVISION);
});

it('rejects a string id of 65 supplementary code points in the shared fixtures', () => {
  const sample = fixtures.codec.find(({ frame }) => frame.includes('😀'.repeat(65)));
  expect(sample?.expected).toEqual({ kind: 'invalid', id: null, code: -32600 });
});

it.each(fixtures.codec)('codec | $name', ({ frame, expected }) => {
  const parsed = parseHostRpcFrame(frame);
  const { kind } = parsed;
  if (kind === 'invalid') {
    expect({ kind, id: parsed.failure.id, code: parsed.failure.error.code }).toStrictEqual(expected);
  } else if (kind === 'failure') {
    const { kodaxCode, retryable, reason } = hostProtocolErrorFrom(parsed.message);
    expect({ kind, id: parsed.message.id, kodaxCode, retryable, reason }).toStrictEqual(expected);
  } else {
    expect({ kind, ...('id' in parsed.message ? { id: parsed.message.id } : {}) }).toStrictEqual(expected);
  }
});

it.each(fixtures.viewSync)('viewSync | $name', sample => {
  if ('current' in sample) {
    expect(viewPatchStep(sample.current, sample.patch)).toBe(sample.expected);
  } else {
    const original = structuredClone(sample.view);
    expect(applyViewOps(sample.view, sample.ops)).toStrictEqual(sample.expected);
    expect(sample.view).toStrictEqual(original);
  }
});

it('covers all Host close codes and a lost connection', () => {
  expect(fixtures.closeCodes.map(entry => entry.code)).toEqual(expect.arrayContaining([...Object.values(HOST_CLOSE_CODES), 1006]));
});

it.each(fixtures.closeCodes)('close | $code', ({ code, expected }) => {
  const { action, error: { kodaxCode, retryable } } = hostLinkEnd({ code, reason: '' });
  expect({ action, kodaxCode, retryable }).toStrictEqual(expected);
});

const methods: HostMethodRegistry = HOST_METHODS;

function verifyLeaseCompleteSample(params: unknown, { revision, expected }: (typeof fixtures.wireSamples)[number]) {
  const result = HOST_METHODS['lease.complete'].params.safeParse(params);
  if (!result.success) {
    expect(expected).toBe('reject');
    return;
  }

  const check = () => {
    requireLeaseAnswer(result.data);
    if (result.data.kind === 'host_tool' && Array.isArray(result.data.result?.content)) {
      requireHostToolBlocks(revision ?? fixtures.revision);
    }
    if (result.data.kind === 'host_tool' && result.data.result?.haltSerialScope !== undefined) {
      requireHostToolSerialScope(revision ?? fixtures.revision);
    }
  };
  if (expected === 'answer_required' || expected === 'host_tool_blocks_unsupported' || expected === 'host_tool_serial_scope_unsupported') {
    expect(check).toThrow(expect.objectContaining({ kodaxCode: 'invalid_params', reason: expected }));
    return;
  }
  check();
  expect(expected).toBe('accept');
}

function verifyLeaseRegisterSample(params: unknown, { revision, expected }: (typeof fixtures.wireSamples)[number]) {
  const result = HOST_METHODS['lease.register'].params.safeParse(params);
  if (!result.success) {
    expect(expected).toBe('reject');
    return;
  }
  const check = () => {
    if (result.data.kind === 'host_tool' && result.data.tools.some((tool) => tool.serialScope !== undefined)) {
      requireHostToolSerialScope(revision ?? fixtures.revision);
    }
  };
  if (expected === 'host_tool_serial_scope_unsupported') {
    expect(check).toThrow(expect.objectContaining({ kodaxCode: 'invalid_params', reason: expected }));
    return;
  }
  check();
  expect(expected).toBe('accept');
}

function verifyBlobBeginSample(params: unknown, { revision, expected }: (typeof fixtures.wireSamples)[number]) {
  const result = HOST_METHODS['blob.begin'].params.safeParse(params);
  if (!result.success) {
    expect(expected).toBe('reject');
    return;
  }
  const check = () => {
    if (result.data.ephemeral === true) {
      requireEphemeralMedia(revision ?? fixtures.revision);
    }
  };
  if (expected === 'ephemeral_media_unsupported') {
    expect(check).toThrow(expect.objectContaining({ kodaxCode: 'invalid_params', reason: expected }));
    return;
  }
  check();
  expect(expected).toBe('accept');
}

function verifyInputSubmitSample(params: unknown, { revision, expected }: (typeof fixtures.wireSamples)[number]) {
  const result = HOST_METHODS['input.submit'].params.safeParse(params);
  if (!result.success) {
    expect(expected).toBe('reject');
    return;
  }
  if (result.data.skill !== undefined && (revision ?? fixtures.revision) < 9) {
    expect(expected).toBe('reject');
    return;
  }
  if (result.data.prompt?.ephemeral !== undefined && (revision ?? fixtures.revision) < 10) {
    expect(expected).toBe('reject');
    return;
  }
  const hasImages = result.data.prompt?.ephemeral?.some((entry) => (entry.images?.length ?? 0) > 0) === true;
  const check = () => {
    if (hasImages) {
      requireEphemeralMedia(revision ?? fixtures.revision);
    }
    if (result.data.budget?.maxProviderAttempts !== undefined) {
      requireProviderAttemptsBudget(revision ?? fixtures.revision);
    }
  };
  if (expected === 'ephemeral_media_unsupported' || expected === 'provider_attempts_budget_unsupported') {
    expect(check).toThrow(expect.objectContaining({ kodaxCode: 'invalid_params', reason: expected }));
    return;
  }
  check();
  expect(expected).toBe('accept');
}

function verifySessionBudgetSample(method: 'session.create' | 'session.policy.update', params: unknown, { revision, expected }: (typeof fixtures.wireSamples)[number]) {
  const result = HOST_METHODS[method].params.safeParse(params);
  if (!result.success) {
    expect(expected).toBe('reject');
    return;
  }
  const check = () => {
    if (result.data.policy?.budget?.maxProviderAttempts !== undefined) {
      requireProviderAttemptsBudget(revision ?? fixtures.revision);
    }
  };
  if (expected === 'provider_attempts_budget_unsupported') {
    expect(check).toThrow(expect.objectContaining({ kodaxCode: 'invalid_params', reason: expected }));
    return;
  }
  check();
  expect(expected).toBe('accept');
}

it.each(fixtures.wireSamples)('wire | $name', sample => {
  const { frame, responseTo, expected } = sample;
  const parsed = parseHostRpcFrame(JSON.stringify(frame));
  let valid: boolean;
  if (parsed.kind === 'success' && responseTo) {
    valid = methods[responseTo]!.result!.safeParse(parsed.message.result).success;
  } else if (parsed.kind === 'notification') {
    const { method, params } = parsed.message;
    valid = SERVER_NOTIFICATIONS[method as keyof typeof SERVER_NOTIFICATIONS].params.safeParse(params).success;
  } else if (parsed.kind === 'request') {
    const { method, params } = parsed.message;
    if (method === 'lease.register') return verifyLeaseRegisterSample(params, sample);
    if (method === 'lease.complete') return verifyLeaseCompleteSample(params, sample);
    if (method === 'blob.begin') return verifyBlobBeginSample(params, sample);
    if (method === 'input.submit') return verifyInputSubmitSample(params, sample);
    if (method === 'session.create' || method === 'session.policy.update') return verifySessionBudgetSample(method, params, sample);
    valid = methods[method]!.params.safeParse(params).success;
  } else {
    throw new Error('Wire samples must have a valid request, notification or success envelope.');
  }
  expect(valid ? 'accept' : 'reject').toBe(expected);
});

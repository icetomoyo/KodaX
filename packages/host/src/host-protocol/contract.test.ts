import { expect, it } from 'vitest';

import { hostProtocolContract } from './contract.js';
import { HOST_METHODS } from './methods.js';

const contract = hostProtocolContract();

it('describes the revision 13 envelope and all client methods, including multimodal tool results, skill.resolve, prompt.ephemeral media, serialScope, and provider attempt budgets', () => {
  expect(contract).toMatchObject({
    $schema: 'https://json-schema.org/draft/2020-12/schema',
    contractFormat: 1, protocol: 'kodax/2', revision: 13,
    limits: {
      unusedEphemeralBlobMs: 15 * 60 * 1000,
      maxEphemeralImagesPerRun: 8,
    },
    envelope: {
      jsonrpc: '2.0', batches: false, positionalParams: false, parseErrorCode: -32700, invalidRequestCode: -32600,
      rpcId: { $comment: expect.stringContaining('UTF-16'), anyOf: [{ type: 'string', minLength: 1, maxLength: 128 }, { type: 'integer' }] },
    },
  });
  const { methods } = contract;
  expect(Object.keys(methods).sort()).toEqual(Object.keys(HOST_METHODS).sort());
  expect(methods['request.cancel']).not.toHaveProperty('result');
  expect(methods.initialize).toMatchObject({
    params: { additionalProperties: false },
    result: { $comment: expect.stringContaining('accept unknown fields') },
  });
  expect(methods['view.subscribe']?.localResult).toHaveProperty('$comment');
  const content = 'anyOf.1.properties.result.properties.content.anyOf';
  expect(methods['lease.complete']?.params).toHaveProperty(`${content}.0.type`, 'string');
  expect(methods['lease.complete']?.params).toHaveProperty(`${content}.1.maxItems`, 32);
  expect(methods['lease.complete']?.params).toHaveProperty(`${content}.1.items.anyOf.1.properties.blobId`);
});

it('separates all six Host notifications and includes shared and local view operations', () => {
  expect(Object.keys(contract.notifications).sort()).toEqual([
    'host.draining', 'lease.cancel', 'lease.request', 'view.closed', 'view.patch', 'view.reset',
  ]);
  for (const [name, notification] of Object.entries(contract.notifications)) {
    expect(notification.direction).toBe('server_to_client');
    expect(notification.params.$comment).toContain('accept unknown fields');
    expect(notification.localParams !== undefined).toBe(name.startsWith('view.'));
  }
  expect(contract.viewSync).toMatchObject({
    resyncReasons: ['unknown_op', 'missing_item'],
    itemTextUnits: 6144, itemTextStep: 3072, itemInputUnits: 2048, actorItemTextUnits: 32768,
  });
  const operations = JSON.stringify(contract.viewSync.opSchema);
  for (const op of ['item.put', 'item.remove', 'item.append', 'set']) {
    expect(operations).toContain(`"const":"${op}"`);
  }
  for (const key of ['sessions', 'actor', 'backgroundShells']) expect(operations).toContain(`"const":"${key}"`);
  expect(operations).toContain('"outputFile"');
});

it('distinguishes the default retryability of errors from close-specific advice', () => {
  expect(Object.keys(contract.errorCodes)).toHaveLength(15);
  expect(contract.errorCodes.unauthorized).toEqual({ rpc: -32001, retryable: false });
  expect(contract.errorDataSchema).toMatchObject({
    required: ['kodaxCode', 'retryable'],
    properties: {
      kodaxCode: { enum: Object.keys(contract.errorCodes) },
      reason: { type: 'string' }, retryable: { type: 'boolean' },
      retryAfterMs: { type: 'number' }, incidentId: { type: 'string' },
    },
  });
  expect(Object.values(contract.closeCodes).map(entry => entry.code).sort()).toEqual([
    4400, 4401, 4403, 4408, 4409, 4429, 4503,
  ]);
  expect(contract.closeCodes.credential).toEqual({ code: 4401, action: 'reconnect', kodaxCode: 'unauthorized', retryable: true });
  expect(contract.closeCodes.revoked).toEqual({ code: 4403, action: 'stop', kodaxCode: 'unauthorized', retryable: false });
});

it('publishes transport defaults, access rules and client lifecycle semantics', () => {
  expect(contract.transports).toEqual({
    websocketPath: '/v2', eventsPath: '/v2/events', messagesPath: '/v2/messages',
    stdio: { delimiter: '\n', encoding: 'utf8', authAllowed: false },
  });
  expect(contract.limits).toMatchObject({
    maxFrameBytes: 8388608, idleTimeoutMs: 60000, initializeTimeoutMs: 10000, preInitializeFrameChars: 16384,
    blobChunkBytes: 524288, maxBlobBytes: 33554432, blobQuotaBytes: 1073741824,
    maxRpcIdUnits: 128, maxHttpMessagesBodyBytes: 8388672,
    defaultHostToolMaxResultBytes: 1048576, defaultReverseCallTimeoutMs: 60000, maxHostToolInvocationStates: 1000,
    maxHostToolContentBlocks: 32, maxHostToolImageBlocks: 8, maxHostToolImageBytes: 10485760,
    maxHostToolReviewFactsLength: 1024, minHostToolTimeoutMs: 1000, maxHostToolTimeoutMs: 3600000,
  });
  expect(contract.access).toMatchObject({
    roles: { owner: ['data', 'settings', 'trusted', 'local'], user: ['data', 'settings'], service: ['data', 'trusted'] },
    roleRefusals: { owner: [], user: expect.arrayContaining(['agent.registration.list']), service: ['interaction.respond'] },
    probeMethods: ['ping', 'host.get', 'host.preflight'],
  });
  const never = Object.entries(contract.methods).filter(([, spec]) => spec.resend === 'never').map(([name]) => name);
  expect(contract.clientSemantics).toEqual({
    outputObjectsOpenForClients: true, textOffsetsEncoding: 'utf16',
    noResendCommands: never.sort(), endsClientCommands: ['client.exit.request', 'host.stop'],
  });
});

it('matches the published language-neutral protocol contract', async () => {
  await expect(`${JSON.stringify(contract, null, 2)}\n`).toMatchFileSnapshot('./host-protocol.contract.json');
});

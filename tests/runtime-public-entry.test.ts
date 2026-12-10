import { describe, expect, it } from 'vitest';
import * as runtime from '@kodax-ai/kodax/runtime';
import * as client from '@kodax-ai/kodax/client';
import * as root from '../src/index.js';

describe('published Runtime ownership boundary', () => {
  it.each([['runtime', runtime], ['root', root]] as const)(
    '%s exposes no engine constructor, mode switches, or removed v1 exports',
    (_name, entry) => {
      for (const name of [
        'createKodaXHostRuntime', 'acquireKodaXInlineOwner',
        'setKodaXRuntimeOwnerMode', 'enableKodaXDaemonOwner',
        'createKodaXRuntime', 'connectKodaXRuntime', 'ensureKodaXRuntime',
        'KODAX_DAEMON_PROTOCOL', 'KODAX_DAEMON_PROTOCOL_VERSION', 'KODAX_RUNTIME_SDK_CAPABILITIES',
        'RUNTIME_DAEMON_METHODS', 'RUNTIME_DAEMON_PROTOCOL_SCHEMA',
        'RuntimeDaemonCapabilityUpgradeError', 'RuntimeDaemonDisconnectError',
        'isRuntimeDaemonDisconnectError', 'supportsRuntimeCapability',
      ]) {
        expect(entry).not.toHaveProperty(name);
      }
    },
  );

  it('client entry exposes v2 Host clients and offline exit recovery without v1 connections', () => {
    for (const name of ['createExecutionProfile', 'ensureKodaXClient', 'connectKodaXClient', 'KODAX_RUNTIME_SDK_CAPABILITIES', 'supportsRuntimeCapability']) {
      expect(client).not.toHaveProperty(name);
    }
    expect(client.ensureKodaXHostClient).toBeTypeOf('function');
    expect(client.spawnKodaXHostClient).toBeTypeOf('function');
    expect(client.connectKodaXHost).toBeTypeOf('function');
    expect(client.readKodaXClientExits).toBeTypeOf('function');
  });

  it('exposes the Host and its trusted embedding tools', () => {
    for (const entry of [
      runtime.createKodaXHost, runtime.createProviderCredentialAuthorizer,
      runtime.bindOAuthCredentials, runtime.bindCloudCredentials, runtime.copyKodaXDataRoot,
      runtime.inspectStorageRepair, runtime.applyStorageRepair,
    ]) expect(entry).toBeTypeOf('function');
  });
});

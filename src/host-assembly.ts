import path from 'node:path';

import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { KodaXExtensionAPI, KodaXExtensionActivationResult } from '@kodax-ai/coding';
import { applyConfigEnvironment } from '@kodax-ai/host/headless';

import { createConfiguredA2ARuntimeIntegration, type ConfiguredA2ARuntimeHandle } from './a2a/runtime-config.js';
import { createHostOwnedExtensionRuntime } from './host-integrations.js';
import { createHostProviderKeys, hostProviderKeyFile, useHostStoredProviderKeys, type HostProviderKeys } from './runtime-daemon/host-provider-keys.js';
import {
  createKodaXHostRuntime,
  readHostRuntimeConfig,
  type CreateKodaXHostRuntimeOptions,
  type KodaXRuntime,
  type RuntimeIntegrationDomainStatus,
} from './sdk-runtime.js';

/** What an extension file exports as its default: it receives the extension API and may return a cleanup. */
export type KodaXHostExtension = (api: KodaXExtensionAPI) => KodaXExtensionActivationResult;

export interface HostAssemblyOptions {
  /** The data root the Host's keys, extensions, MCP servers and A2A Agents come from. */
  readonly configHome: string;
  /** The owner fence the home's lock was taken with. */
  readonly runtimeId: string;
  /** How the engine is made. The parts this assembly owns are set by it. */
  readonly engine: Omit<CreateKodaXHostRuntimeOptions, 'sharedDaemonHost' | 'daemonHostRuntimeId' | 'externalAgents'>;
  /** Where messages for the person running the Host go. Without it they become diagnostics. */
  readonly notice?: (message: string, level: 'info' | 'warn') => void;
  /** Extensions given as functions, activated after the home's own; see `CreateKodaXHostOptions.extensions`. */
  readonly extensions?: readonly KodaXHostExtension[];
}

/** Everything a Host is made of on its home, before any connection reaches it. */
export interface HostAssembly {
  readonly runtime: KodaXRuntime;
  readonly providerKeys: HostProviderKeys;
  /** Extensions, MCP servers and A2A Agents, as status surfaces show them. */
  integrationStatuses(): RuntimeIntegrationDomainStatus[];
  /** Ends what was built around the engine. The engine itself closes with the Host. */
  close(): Promise<void>;
}

/**
 * Builds a Host's engine and what it serves with: the keys saved in its home,
 * its extensions and MCP servers, and its outbound A2A Agents. Both an
 * in-process Host and `kodax host serve` are made by this one function.
 */
export async function assembleHost(options: HostAssemblyOptions): Promise<HostAssembly> {
  const { configHome, engine } = options;
  const notice = options.notice ?? ((message: string, level: 'info' | 'warn') => {
    emitKodaXDiagnostic({ source: 'host-integrations', level, message });
  });
  const undo: Array<() => void | Promise<void>> = [];
  const close = async (): Promise<void> => {
    const errors: unknown[] = [];
    for (const step of undo.splice(0).reverse()) {
      try { await step(); } catch (error: unknown) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, 'Host integrations did not close cleanly.');
  };
  try {
    const config = readHostRuntimeConfig(configHome);
    applyConfigEnvironment(config as Parameters<typeof applyConfigEnvironment>[0]);
    // The Host's Runs use the keys saved in its home, after the environment's.
    const keyFile = hostProviderKeyFile(configHome);
    undo.push(useHostStoredProviderKeys(keyFile));
    const providerKeys = createHostProviderKeys({ configPath: path.join(configHome, 'config.json'), keyFile });

    await engine.onStartupProgress?.({ stage: 'initializing', phase: 'extensions' });
    const extensions = await createHostOwnedExtensionRuntime(
      configHome, config, message => notice(message, 'info'), engine.onStartupProgress,
    );
    undo.push(() => extensions.runtime.dispose());
    undo.push(() => extensions.hotReload.close());
    for (const [index, activate] of (options.extensions ?? []).entries()) {
      await extensions.runtime.activateExtension(`host-${index + 1}`, activate);
    }
    // Active, so the engine serves these instead of loading a second set.
    extensions.runtime.activate();

    const a2a = createConfiguredA2ARuntimeIntegration({ configHome, onEvent: message => notice(message, 'info') });
    const runtime = await createKodaXHostRuntime({
      ...engine,
      sharedDaemonHost: true,
      daemonHostRuntimeId: options.runtimeId,
      externalAgents: a2a.runtimeOptions,
    });
    let a2aHandle: ConfiguredA2ARuntimeHandle | undefined;
    try {
      await engine.onStartupProgress?.({ stage: 'initializing', phase: 'a2a' });
      a2aHandle = await startOutboundAgents(a2a, runtime, options.notice);
    } catch (error: unknown) {
      await runtime.close();
      throw error;
    }
    if (a2aHandle !== undefined) {
      const handle = a2aHandle;
      undo.push(() => handle.close());
    }
    return {
      runtime,
      providerKeys,
      integrationStatuses: () => [...extensions.hotReload.statuses(), ...a2aHandle ? [a2aHandle.status()] : []],
      close,
    };
  } catch (error: unknown) {
    await close().catch((cleanupError: unknown) => {
      emitKodaXDiagnostic({ source: 'host-integrations', level: 'warn',
        message: 'Host integrations did not close after a failed start.', detail: cleanupError });
    });
    throw error;
  }
}

/**
 * Readiness means the outbound Agents were reconciled, so clients see them.
 * Each Agent fails on its own; a failure of the whole reconcile is reported and
 * the Host starts without them.
 */
async function startOutboundAgents(
  a2a: ReturnType<typeof createConfiguredA2ARuntimeIntegration>,
  runtime: KodaXRuntime,
  notice: HostAssemblyOptions['notice'],
): Promise<ConfiguredA2ARuntimeHandle | undefined> {
  try {
    return await a2a.start(runtime);
  } catch (error: unknown) {
    emitKodaXDiagnostic({ source: 'a2a.runtime-config', level: 'warn',
      message: 'Configured A2A outbound Agents could not start.', detail: error });
    notice?.(`A2A outbound Agents could not start: ${error instanceof Error ? error.message : String(error)}. `
      + 'KodaX keeps working; restart KodaX to retry.', 'warn');
    return undefined;
  }
}

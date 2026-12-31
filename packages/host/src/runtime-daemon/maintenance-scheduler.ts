import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import type { HostBlobStore } from './host-blobs.js';
import type { RuntimeDaemonManagementController } from './management.js';
import type { RuntimeDaemonLockOwner, RuntimeDaemonPaths } from './state.js';
import { createRuntimeDaemonMaintenance } from './maintenance.js';
import { createHomeRetention } from './home-retention.js';

/** Kept behind the Host's post-ready dynamic import to preserve the CLI startup budget. */
export function startRuntimeDaemonHostMaintenance(
  paths: RuntimeDaemonPaths,
  owner: RuntimeDaemonLockOwner,
  management: Pick<RuntimeDaemonManagementController, 'preflight'>,
  onError: (error: unknown) => void,
  /** The Host's blobs, whose abandoned uploads and unused blobs go with the other temporary files. */
  blobs?: Pick<HostBlobStore, 'sweep' | 'sweepEphemeral'>,
  /** Sweeps unobserved orphan `temporary: true` Sessions left behind by failed cleanups or crashes. */
  sweepTemporarySessions?: (signal: AbortSignal) => Promise<number>,
): { close(): Promise<void> } {
  const collector = createRuntimeDaemonMaintenance(paths, owner);
  const retention = createHomeRetention(paths.configHome);
  const scheduler = startRuntimeDaemonMaintenanceScheduler({
    canSweep: async (signal) => {
      try {
        const current = await management.preflight(signal);
        return current.runtimeId === owner.runtimeId
          && current.blockers.every(blocker => blocker === 'connected_clients')
          && (current.pendingBackgroundWork ?? 0) === 0;
      } catch (error: unknown) {
        if (error instanceof Error && 'code' in error && error.code === 'conflict') return false;
        throw error;
      }
    },
    alwaysSweep: async (signal) => {
      const removed = await blobs?.sweepEphemeral(signal) ?? 0;
      if (removed > 0) emitKodaXDiagnostic({
        source: 'runtime.daemon.maintenance', level: 'info',
        message: 'Expired unreferenced ephemeral blobs were removed.', detail: { removed },
      });
    },
    sweep: async (signal) => {
      const result = await collector.runOnce(signal);
      if (result.removed > 0) emitKodaXDiagnostic({
        source: 'runtime.daemon.maintenance', level: 'info',
        message: 'Runtime daemon abandoned temporary files removed.', detail: result,
      });
      const retained = await retention.runOnce(signal);
      if (retained.removed > 0 || retained.retained > 0) emitKodaXDiagnostic({
        source: 'runtime.daemon.maintenance', level: 'info',
        message: 'Unused agent-home state past its retention period was removed.', detail: retained,
      });
      const unused = await blobs?.sweep(signal) ?? 0;
      if (unused > 0) emitKodaXDiagnostic({
        source: 'runtime.daemon.maintenance', level: 'info',
        message: 'Blob uploads nobody finished and blobs nobody used for a day were removed.', detail: { removed: unused },
      });
      const orphanTemporarySessions = await sweepTemporarySessions?.(signal) ?? 0;
      if (orphanTemporarySessions > 0) emitKodaXDiagnostic({
        source: 'runtime.daemon.maintenance', level: 'info',
        message: 'Orphan temporary Sessions were removed.', detail: { removed: orphanTemporarySessions },
      });
    },
    onError,
  });
  return { async close() { await scheduler.close(); await collector.close(); } };
}

/** Only the ready Host creates this scheduler; every round checks current work first. */
export function startRuntimeDaemonMaintenanceScheduler(input: {
  readonly canSweep: (signal: AbortSignal) => Promise<boolean>;
  /** Lightweight sweep safe to run on every tick regardless of background work (e.g. unreferenced ephemeral blobs). */
  readonly alwaysSweep?: (signal: AbortSignal) => Promise<unknown>;
  readonly sweep: (signal: AbortSignal) => Promise<unknown>;
  readonly onError: (error: unknown) => void;
}): { close(): Promise<void> } {
  const stopping = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: Promise<void> | undefined;

  const run = async (): Promise<void> => {
    let cancelCheck!: () => void;
    const cancelled = new Promise<boolean>((resolve) => { cancelCheck = () => resolve(false); });
    stopping.signal.addEventListener('abort', cancelCheck, { once: true });
    try {
      if (!stopping.signal.aborted && input.alwaysSweep !== undefined) {
        await input.alwaysSweep(stopping.signal);
      }
      const idle = await Promise.race([input.canSweep(stopping.signal), cancelled]);
      if (idle && !stopping.signal.aborted) {
        await input.sweep(stopping.signal);
      }
    } catch (error: unknown) {
      if (!(stopping.signal.aborted && error instanceof Error && error.name === 'AbortError')) {
        input.onError(error);
      }
    } finally {
      stopping.signal.removeEventListener('abort', cancelCheck);
    }
  };
  const schedule = (delayMs: number): void => {
    if (stopping.signal.aborted) return;
    timer = setTimeout(() => {
      timer = undefined;
      pending = run().finally(() => {
        pending = undefined;
        schedule(300_000);
      });
    }, delayMs);
    timer.unref();
  };
  schedule(0);
  return {
    async close() {
      stopping.abort();
      clearTimeout(timer);
      timer = undefined;
      await pending;
    },
  };
}

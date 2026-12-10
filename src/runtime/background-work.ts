import { normalizeError } from './errors.js';
import { emitKodaXDiagnostic } from '@kodax-ai/agent';
import { type KodaXEvents, recoverWorkflowRunCleanups } from '@kodax-ai/coding';

export function createHostBackgroundWork(deps: {
  readonly closed: boolean;
  readonly configHome: string;
}) {
  const { configHome } = deps;
  const pendingManagedTaskMaintenance = new Set<Promise<void>>();
  const noteWorkAbort = new AbortController();
  const pendingMemoryWork = new Set<Promise<void>>();
  const clientMemoryWork = new Map<string, Set<{ readonly controller: AbortController; readonly settled: Promise<void> }>>();
  const runMemoryWork = (work: Parameters<NonNullable<KodaXEvents['runMemoryWork']>>[0], principalId?: string): Promise<void> => {
    if (deps.closed) return Promise.resolve();
    const controller = new AbortController();
    const signal = AbortSignal.any([noteWorkAbort.signal, controller.signal]);
    const pending = Promise.resolve().then(() => work(signal));
    const entry = { controller, settled: pending };
    const own = principalId === undefined ? undefined : clientMemoryWork.get(principalId) ?? new Set<typeof entry>();
    if (own && principalId !== undefined) { own.add(entry); clientMemoryWork.set(principalId, own); }
    pendingMemoryWork.add(pending);
    void pending.then(
      () => { pendingMemoryWork.delete(pending); own?.delete(entry); },
      (error: unknown) => {
        pendingMemoryWork.delete(pending);
        own?.delete(entry);
        emitKodaXDiagnostic({ source: "runtime.note-memory", level: "error",
          message: "Owned memory work failed.", detail: normalizeError(error) });
      },
    );
    return pending;
  };
  const scheduleManagedTaskMaintenance = (maintenance: () => Promise<void>): void => {
    if (deps.closed) return;
    // Register before the microtask can run, independently of Run settlement.
    const pending = Promise.resolve().then(maintenance);
    pendingManagedTaskMaintenance.add(pending);
    void pending.then(
      () => { pendingManagedTaskMaintenance.delete(pending); },
      (error: unknown) => {
        pendingManagedTaskMaintenance.delete(pending);
        emitKodaXDiagnostic({ source: "runtime.maintenance", level: "error",
          message: "Managed task maintenance failed.", detail: normalizeError(error) });
      },
    );
  };
  scheduleManagedTaskMaintenance(async () => {
    const cleanup = await recoverWorkflowRunCleanups(configHome);
    for (const message of cleanup.warnings) emitKodaXDiagnostic({ source: 'workflow.cleanup', level: 'warn', message });
  });
  return { scheduleManagedTaskMaintenance, runMemoryWork, noteWorkAbort, pendingManagedTaskMaintenance, pendingMemoryWork, clientMemoryWork };
}

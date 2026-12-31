import type { RuntimeRunServiceInternal } from './internal-types.js';
import type { RuntimeRunServiceDeps } from './run-service-deps.js';
import { createRunInputState } from './run-input-state.js';
import { createRunRecordOwnership } from './run-record-ownership.js';
import { createRunSuggestions } from './run-suggestions.js';
import { createRunSettlement } from './run-settlement.js';
import { createRunActorFinalization } from './run-actor-finalization.js';
import { createRunTerminalResult } from './run-terminal-result.js';
import { createRunCancellation } from './run-cancellation.js';
import { createRunLaunch } from './run-launch.js';
import { createRunQueue } from './run-queue.js';
import { createRunSettingsSubscription } from './run-settings-subscription.js';
import { createRunAccess } from './run-access.js';
import { createRunAdmission } from './run-admission.js';
import { createRunProductInput } from './run-product-input.js';
import { createRunSessionWakes } from './run-session-wakes.js';
import { createRunInterruptDelivery } from './run-interrupt-delivery.js';
import { createRunStop } from './run-stop.js';
import { createRunSchedules } from './run-schedules.js';
import { createRunSuspension } from './run-suspension.js';
import { createRunRecoveryCommands } from './run-recovery-commands.js';
import { createRunInputCommands } from './run-input-commands.js';
import { createRunInspection } from './run-inspection.js';
import { createRunControl } from './run-control.js';
import { createRunShutdown } from './run-shutdown.js';

export async function createRuntimeRunService(deps: RuntimeRunServiceDeps): Promise<RuntimeRunServiceInternal> {
  // Wake, settlement and cancellation callbacks refer to each other only after startup.
  // Getters preserve that timing while the queue is restored and subscriptions are installed.
  const inputState = await createRunInputState(deps, { get ownership() { return ownership; }, get wakes() { return wakes; } });
  const ownership = createRunRecordOwnership(deps, { inputState });
  const suggestions = createRunSuggestions(deps, { inputState });
  const settlement = createRunSettlement(deps, {
    get actors() { return actors; },
    get productInputs() { return productInputs; },
    ownership,
    get queue() { return queue; },
    get wakes() { return wakes; },
    suggestions,
  });
  const actors = createRunActorFinalization(deps, {
    get terminal() { return terminal; },
    settlement,
    inputState,
    ownership,
    get cancellation() { return cancellation; },
    get queue() { return queue; },
  });
  const terminal = createRunTerminalResult(deps, { ownership, settlement, actors });
  const cancellation = createRunCancellation(deps, { actors, terminal, inputState, ownership, get queue() { return queue; }, settlement });
  const launch = createRunLaunch(deps, {
    cancellation,
    inputState,
    ownership,
    get queue() { return queue; },
    settlement,
    get wakes() { return wakes; },
    get productInputs() { return productInputs; },
    get stop() { return stop; },
    terminal,
    actors,
  });
  const queue = createRunQueue(deps, { launch, terminal, actors, settlement, inputState });
  const settings = createRunSettingsSubscription(deps, { queue });
  const access = createRunAccess(deps);
  const admission = createRunAdmission(deps, { suggestions, access, inputState, ownership, queue });
  const productInputs = createRunProductInput(deps, { inputState, queue, admission });
  const wakes = createRunSessionWakes(deps, { inputState, admission });
  const interrupts = createRunInterruptDelivery(deps, { inputState, queue, productInputs, get stop() { return stop; } });
  const stop = createRunStop(deps, { access, inputState, ownership, actors, cancellation, settlement, queue });
  const scheduling = createRunSchedules(deps, { inputState });
  const suspension = createRunSuspension(deps, { ownership, inputState, admission });
  const recoveryCommands = createRunRecoveryCommands(deps, { scheduling, suspension, stop, settlement, actors, admission, ownership });
  const inputCommands = createRunInputCommands(deps, { inputState, productInputs, access, suggestions, interrupts, ownership, admission, stop, queue });
  const inspection = createRunInspection(deps, { access, ownership });
  const control = createRunControl(deps, { actors, ownership, stop, inputState, queue, wakes, suggestions });
  const shutdown = createRunShutdown(deps, { settings, wakes, inputState, suggestions, cancellation, productInputs, stop });
  const service: RuntimeRunServiceInternal = {
    ...recoveryCommands,
    ...inputCommands,
    ...inspection,
    ...control,
    ...shutdown,
    drainTemporarySessionCleanups: settlement.drainTemporarySessionCleanups,
    isEphemeralBlobReferenced: inputState.isEphemeralBlobReferenced,
    setEphemeralBlobRemover: inputState.setEphemeralBlobRemover,
  };
  return service;
}

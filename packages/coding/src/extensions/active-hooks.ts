import type { ExtensionEventMap, ExtensionHookMap } from './types.js';

interface HookRuntime {
  emit<TEvent extends keyof ExtensionEventMap>(
    event: TEvent,
    payload: ExtensionEventMap[TEvent],
  ): Promise<void>;
  runHook<THook extends keyof ExtensionHookMap>(
    hook: THook,
    payload: Parameters<ExtensionHookMap[THook]>[0],
  ): Promise<Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined>;
}
let currentRuntime: (() => HookRuntime | null) | undefined;

export function bindActiveHookLookup(lookup: () => HookRuntime | null): void {
  currentRuntime = lookup;
}

export async function emitActiveExtensionEvent<TEvent extends keyof ExtensionEventMap>(
  event: TEvent,
  payload: ExtensionEventMap[TEvent],
): Promise<void> {
  await currentRuntime?.()?.emit(event, payload);
}

export async function runActiveExtensionHook<THook extends keyof ExtensionHookMap>(
  hook: THook,
  payload: Parameters<ExtensionHookMap[THook]>[0],
): Promise<Awaited<ReturnType<ExtensionHookMap[THook]>> | undefined> {
  return currentRuntime?.()?.runHook(hook, payload);
}

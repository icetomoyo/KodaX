import { migrateLegacyWorkMode } from '@kodax-ai/coding';
import type { ClientSessionSettings } from '@kodax-ai/coding/client-contract';
import type { Command, CurrentConfig } from './types.js';

function effectiveToolMode(current: CurrentConfig): NonNullable<ClientSessionSettings['toolMode']> {
  const chosen = migrateLegacyWorkMode(current.workMode, current.toolMode);
  return current.hostSettings?.toolMode ?? chosen.toolMode ?? 'script';
}

function parseScriptToggle(raw: string): NonNullable<ClientSessionSettings['toolMode']> | undefined {
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'on' || normalized === 'script' || normalized === 'true') return 'script';
  if (normalized === 'off' || normalized === 'direct' || normalized === 'false') return 'direct';
  return undefined;
}

/** Orthogonal tool orchestration toggle: switch between Script mode (default) and Direct native calls at any idle turn. */
export const scriptCommand: Command = {
  name: 'script',
  category: 'Settings',
  description: 'Toggle script tool orchestration (on|off) at any idle turn',
  usage: '/script [on|off]',
  handler: async (args, _context, callbacks, current) => {
    if (!args.length) {
      const mode = effectiveToolMode(current);
      const label = mode === 'script' ? 'on (default)' : 'off (direct)';
      return {
        success: true,
        message: `Script mode: ${label}\nUse /script on or /script off at any idle turn. Independent of /work-mode (agent|coding).`,
      };
    }
    const target = args.length === 1 ? parseScriptToggle(args[0]!) : undefined;
    if (!target) {
      return { success: false, message: 'Usage: /script [on|off]' };
    }
    if (!callbacks.setToolMode) {
      return { success: false, message: 'Session script mode control unavailable.' };
    }
    try {
      await callbacks.setToolMode(target);
      const applied = target === 'script' ? 'on' : 'off (direct)';
      return {
        success: true,
        message: `Script mode: ${applied}. Applied to this Session; other Sessions and saved defaults are unchanged.`,
      };
    } catch (error) {
      return { success: false, message: `Script mode was not changed: ${String(error)}` };
    }
  },
};

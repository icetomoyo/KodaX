import { migrateLegacyWorkMode } from '@kodax-ai/coding';
import type { Command, CurrentConfig } from './types.js';

/** What the Session actually runs as: the work surface, and the tool mode when it is not the plain one. */
function describeModes(current: CurrentConfig): string {
  const chosen = migrateLegacyWorkMode(current.workMode, current.toolMode);
  const workMode = current.hostSettings?.workMode ?? chosen.workMode ?? 'coding';
  const toolMode = current.hostSettings?.toolMode ?? chosen.toolMode ?? 'direct';
  return toolMode === 'direct' ? workMode : `${workMode} (tool mode: ${toolMode})`;
}

/** One Session selector; /mode remains the independent permission control. */
export const workModeCommand: Command = {
  name: 'work-mode', category: 'Settings', description: 'Select Agent, Coding or Script before the first Run',
  usage: '/work-mode [agent|coding|script]',
  handler: async (args, _context, callbacks, current) => {
    if (!args.length) return { success: true,
      message: `Work mode: ${describeModes(current)}\nNew Session choices: agent, coding (default), script. `
        + 'Script is the retired name for coding with its script-only tool mode. Fixed after the first Run. '
        + 'Permissions and AMA strategy are unchanged.' };
    const mode = args[0]?.toLowerCase();
    if (args.length !== 1 || (mode !== 'agent' && mode !== 'coding' && mode !== 'script')) {
      return { success: false, message: 'Usage: /work-mode [agent|coding|script]' };
    }
    if (!callbacks.setWorkMode) return { success: false, message: 'Session work mode control unavailable.' };
    try {
      await callbacks.setWorkMode(mode);
      const modes = migrateLegacyWorkMode(mode);
      const applied = modes.toolMode === undefined ? mode : `${modes.workMode} (tool mode: ${modes.toolMode})`;
      return { success: true, message: `Work mode: ${applied}. Applied to this Session; other Sessions and saved defaults are unchanged.` };
    } catch (error) { return { success: false, message: `Work mode was not changed: ${String(error)}` }; }
  },
};

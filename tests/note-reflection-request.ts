/**
 * Recognises the background note reflection in a test's model traffic.
 *
 * After a root Run of two or more user turns, Host note memory reflects on the
 * Session in the background with the Run's own provider and model. That request
 * offers only the `memory_reflect` tool and carries the Session's text, so a test
 * that counts or reads a Run's own requests leaves it out.
 */

/** The only tool a note reflection request offers (packages/coding/src/memory/note-reflection.ts). */
export const NOTE_REFLECTION_TOOL = 'memory_reflect';

/** Whether a model request is note reflection. Takes the raw wire body or the offered tool names. */
export function isNoteReflectionRequest(request: string | readonly string[]): boolean {
  return typeof request === 'string'
    ? request.includes(`"${NOTE_REFLECTION_TOOL}"`)
    : request.includes(NOTE_REFLECTION_TOOL);
}

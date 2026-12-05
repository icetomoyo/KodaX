/**
 * Host-side session assist prompts: session titles and next-step suggestions
 * (FEATURE_324 U14/U16). The text lives in ./text/session-assist.md.
 */
import { staticText } from './static-text.js';

/** System prompt for the one-shot session title request. */
export const SESSION_TITLE_SYSTEM_PROMPT = staticText('session-title.system');

/** Lead line before the framed opening user message. */
export const SESSION_TITLE_FIRST_TURN_LEAD = staticText('session-title.first-turn');

/** Lead line before the framed recent conversation (title regeneration). */
export const SESSION_TITLE_CONVERSATION_LEAD = staticText('session-title.conversation');

/** User message appended after the last completed model turn to reuse its prompt cache. */
export const NEXT_STEP_SUGGESTION_PROMPT = staticText('next-step-suggestion.instruction');

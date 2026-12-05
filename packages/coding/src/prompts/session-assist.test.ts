import { describe, expect, it } from 'vitest';

import {
  NEXT_STEP_SUGGESTION_PROMPT,
  SESSION_TITLE_CONVERSATION_LEAD,
  SESSION_TITLE_FIRST_TURN_LEAD,
  SESSION_TITLE_SYSTEM_PROMPT,
} from './session-assist.js';

describe('session assist prompts', () => {
  const prompts = {
    SESSION_TITLE_SYSTEM_PROMPT,
    SESSION_TITLE_FIRST_TURN_LEAD,
    SESSION_TITLE_CONVERSATION_LEAD,
    NEXT_STEP_SUGGESTION_PROMPT,
  };

  it('loads every prompt from the packaged text store without version metadata', () => {
    for (const [name, text] of Object.entries(prompts)) {
      expect(text.trim(), name).not.toBe('');
      expect(text, name).not.toMatch(/FEATURE_\d+|v0\.\d+/);
    }
  });

  it('keeps the suggestion NONE reply that the Host sanitizer recognizes', () => {
    expect(NEXT_STEP_SUGGESTION_PROMPT).toContain('NONE');
  });
});

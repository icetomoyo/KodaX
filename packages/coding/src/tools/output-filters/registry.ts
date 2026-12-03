import { stripAnsiCodes } from './generic.js';
import { neverWorse } from './never-worse.js';

export interface BashOutputBodies {
  readonly stdout: string;
  readonly stderr: string;
}

function renderBashBody(body: BashOutputBodies): string {
  if (!body.stderr) return body.stdout;
  return `${body.stdout}${body.stdout ? '\n' : ''}[stderr]\n${body.stderr}`;
}

/**
 * Bash returns its output whole. The only rewrite drops terminal styling, and
 * only when that makes the body strictly cheaper (ADR-050, 2026-07-14).
 */
export function filterBashOutputBodies(raw: BashOutputBodies): BashOutputBodies {
  const filtered = { stdout: stripAnsiCodes(raw.stdout), stderr: stripAnsiCodes(raw.stderr) };
  if (filtered.stdout === raw.stdout && filtered.stderr === raw.stderr) return raw;
  const rawBody = renderBashBody(raw);
  return neverWorse(rawBody, renderBashBody(filtered)) === rawBody ? raw : filtered;
}

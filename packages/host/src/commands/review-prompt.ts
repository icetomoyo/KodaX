import type { ReviewPacketMetadata } from '@kodax-ai/coding';

const MAX_DIFF_CHARS = 100_000;

export interface ReviewInvocation {
  readonly workflow: boolean;
  readonly lean: boolean;
  readonly diffArgs: string[];
  readonly prompt?: string;
  readonly error?: string;
}

export function parseReviewInvocation(args: readonly string[]): ReviewInvocation {
  let workflow = false;
  let lean = false;
  let scopeConsumed = false;
  let promptMode = false;
  const diffArgs: string[] = [];
  const promptArgs: string[] = [];

  const applyModeArg = (arg: string): boolean => {
    if (arg === '--workflow' || arg === 'workflow') {
      workflow = true;
      return true;
    }
    if (arg === '--lean' || arg === 'lean') {
      lean = true;
      return true;
    }
    return false;
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === undefined) {
      continue;
    }

    if (promptMode) {
      promptArgs.push(arg);
      continue;
    }

    if (arg === '--') {
      promptMode = true;
      continue;
    }

    if (applyModeArg(arg)) {
      continue;
    }

    if (!scopeConsumed && arg === 'base') {
      diffArgs.push('base');
      scopeConsumed = true;
      continue;
    }

    if (!scopeConsumed && arg === 'sha') {
      diffArgs.push('sha');
      scopeConsumed = true;
      while (i + 1 < args.length) {
        const next = args[i + 1];
        if (next === undefined) {
          break;
        }
        if (next === '--') {
          promptMode = true;
          i += 1;
          break;
        }
        if (applyModeArg(next)) {
          i += 1;
          continue;
        }
        diffArgs.push(next);
        i += 1;
        break;
      }
      continue;
    }

    promptArgs.push(arg);
  }

  const prompt = promptArgs.join(' ').trim();
  const error = diffArgs[0] === 'sha' && !diffArgs[1]
    ? 'missing commit hash for sha scope; use /review sha <hash>'
    : undefined;
  return {
    workflow,
    lean,
    diffArgs,
    prompt: prompt.length > 0 ? prompt : undefined,
    ...(error ? { error } : {}),
  };
}

export interface ReviewWorkflowRequestOptions {
  readonly lean?: boolean;
  readonly customPrompt?: string;
  readonly packets?: readonly ReviewPacketMetadata[];
}

export function buildReviewWorkflowRequest(
  label: string,
  options: ReviewWorkflowRequestOptions = {},
): string {
  const lines = [
    `Review ${label} with KodaX's built-in scoped-review workflow.`,
    'Use the captured immutable review packets as the sole review input.',
    'The built-in gives each ordinary packet one primary with both specVerdict and qualityVerdict, adds a second primary only for routing-high, sends only candidate findings to a fresh independent verifier, and performs capable final synthesis.',
    'Final output must lead with verified findings, cite files or diff hunks, and state when no issues are found.',
  ];

  if (options.lean === true) {
    lines.splice(
      2,
      0,
      'Add one lean/minimal-diff reviewer: find code that can be deleted or replaced by existing repo code, stdlib/native platform features, or already-installed dependencies.',
      'Lean review must not recommend cutting trust-boundary validation, security checks, data-loss protection, accessibility basics, or explicitly requested behavior.',
    );
  }

  if (options.customPrompt) {
    lines.push(`User review focus: ${options.customPrompt}`);
  }

  if (options.packets && options.packets.length > 0) {
    lines.push(
      `Captured packets: ${options.packets.length}.`,
      'Do not call changed_scope or recapture Git: these packets are the sole immutable review input.',
    );
  }

  return lines.join('\n');
}

export interface BuildReviewPromptOptions {
  readonly label: string;
  readonly diff: string;
  readonly lean?: boolean;
  readonly customPrompt?: string;
}

function truncateDiff(diff: string): string {
  if (diff.length <= MAX_DIFF_CHARS) {
    return diff;
  }
  return `${diff.slice(0, MAX_DIFF_CHARS)}\n\n[diff truncated to ${MAX_DIFF_CHARS} chars - review the rest with a narrower scope]`;
}

export function buildReviewPrompt(options: BuildReviewPromptOptions): string {
  const body = truncateDiff(options.diff);
  const lines = [
    `Review the following ${options.label} as a third-party reviewer (not the author).`,
    'Look for bugs (logic errors, null/undefined handling, off-by-one, races),',
    'security (injection, secret exposure, auth bypass), performance hotpaths,',
    'and design (over-engineering vs missing abstraction).',
    'Cite specific diff lines. For each finding, note whether it is verifiable by',
    'tsc / lint / test / build. If the diff is small or risk-free, say so briefly.',
  ];

  if (options.lean === true) {
    lines.push(
      '',
      'Lean pass:',
      '- After correctness/security findings, look for unnecessary code introduced by the diff.',
      '- Prefer deletion or replacement with existing repo code, stdlib/native platform features, or already-installed dependencies when that is verifiably simpler.',
      '- Do not recommend cutting trust-boundary validation, security checks, data-loss protection, accessibility basics, or explicitly requested behavior.',
      '- For each lean suggestion, say what was skipped or can be removed, and when it should be added back.',
    );
  }

  if (options.customPrompt) {
    lines.push('', `User review focus: ${options.customPrompt}`);
  }

  lines.push('', '```diff', body, '```');
  return lines.join('\n');
}

export function buildDisplayName(invocation: ReviewInvocation): string {
  const flags = [
    invocation.workflow ? '--workflow' : undefined,
    invocation.lean ? '--lean' : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  return flags.length > 0 ? `/review ${flags.join(' ')}` : '/review';
}

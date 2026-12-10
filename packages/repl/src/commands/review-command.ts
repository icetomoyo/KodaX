import { BUILTIN_COMMAND_METADATA } from '@kodax-ai/host/internal/commands/builtins';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertNoGitInstallPrompt } from '@kodax-ai/agent';

import chalk from 'chalk';
import { writeReviewPackets } from '@kodax-ai/coding';

import { clientCommandResult, type Command } from './types.js';
import { randomUUID } from 'node:crypto';

import { parseReviewInvocation, buildDisplayName, buildReviewPrompt, buildReviewWorkflowRequest } from '@kodax-ai/host/internal/commands/review-prompt';
export * from '@kodax-ai/host/internal/commands/review-prompt';

const execFileAsync = promisify(execFile);

async function git(args: string[], cwd: string): Promise<string> {
  await assertNoGitInstallPrompt({ cwd });
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

async function detectBaseBranch(cwd: string): Promise<string> {
  for (const branch of ['main', 'master', 'develop']) {
    try {
      await git(['rev-parse', '--verify', branch], cwd);
      return branch;
    } catch {
      // Try the next candidate.
    }
  }
  return 'HEAD';
}

interface CapturedReviewDiff {
  readonly diff: string;
  readonly label: string;
  readonly scope: 'all' | 'compare' | 'commit';
  readonly baseRef?: string;
  readonly headRef?: string;
}

async function resolveRef(ref: string, cwd: string): Promise<string> {
  return (await git(['rev-parse', ref], cwd)).trim();
}

async function tryResolveRef(ref: string, cwd: string): Promise<string | undefined> {
  try {
    return await resolveRef(ref, cwd);
  } catch {
    return undefined;
  }
}

async function getDiff(args: readonly string[], cwd: string): Promise<CapturedReviewDiff> {
  const sub = args[0];
  if (sub === 'base') {
    const base = await detectBaseBranch(cwd);
    return {
      diff: await git(['diff', `${base}...HEAD`], cwd),
      label: `changes against ${base}`,
      scope: 'compare',
      baseRef: await resolveRef(base, cwd),
      headRef: await resolveRef('HEAD', cwd),
    };
  }
  if (sub === 'sha' && args[1]) {
    const baseRef = await tryResolveRef(`${args[1]}^`, cwd);
    return {
      diff: await git(['show', args[1]], cwd),
      label: `commit ${args[1]}`,
      scope: 'commit',
      ...(baseRef ? { baseRef } : {}),
      headRef: await resolveRef(args[1], cwd),
    };
  }
  if (sub === 'sha') {
    throw new Error('missing commit hash for sha scope; use /review sha <hash>');
  }
  return {
    diff: await git(['diff', 'HEAD'], cwd),
    label: 'uncommitted changes',
    scope: 'all',
    headRef: await resolveRef('HEAD', cwd),
  };
}

function printReviewHelp(): void {
  console.log(chalk.bold('\n/review - Review Git Changes\n'));
  console.log('Usage:');
  console.log(chalk.cyan('  /review [--lean] [--workflow] [base | sha <hash>] [prompt...]'));
  console.log();
  console.log('Scopes:');
  console.log(chalk.dim('  default       ') + 'Review uncommitted changes against HEAD');
  console.log(chalk.dim('  base          ') + 'Review changes against the detected base branch');
  console.log(chalk.dim('  sha <hash>    ') + 'Review a specific commit');
  console.log();
  console.log('Options:');
  console.log(chalk.dim('  --lean        ') + 'Add a minimal-diff/YAGNI review pass');
  console.log(chalk.dim('  --workflow    ') + 'Run the deterministic scoped-review workflow');
  console.log();
  console.log('Examples:');
  console.log(chalk.dim('  /review --lean'));
  console.log(chalk.dim('  /review base focus on auth and data loss'));
  console.log(chalk.dim('  /review sha abc123 --lean -- check for native platform replacements'));
}

export const reviewCommand: Command = {
  ...BUILTIN_COMMAND_METADATA['review'],
  detailedHelp: printReviewHelp,
  handler: async (args, context, callbacks) => {
    if (callbacks?.startReview) {
      const result = await callbacks.startReview({ sessionId: context.sessionId, inputId: randomUUID(), args });
      return clientCommandResult(result);
    }
    const cwd = context.gitRoot ?? process.cwd();
    const invocation = parseReviewInvocation(args);
    if (invocation.error) {
      return { success: false, message: `/review: ${invocation.error}` };
    }
    let captured: CapturedReviewDiff;
    try {
      captured = await getDiff(invocation.diffArgs, cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { success: false, message: `/review: git failed - ${message}` };
    }

    if (!captured.diff.trim()) {
      return { success: true, message: 'No changes to review.' };
    }

    if (invocation.workflow) {
      let packets: Awaited<ReturnType<typeof writeReviewPackets>>;
      try {
        packets = await writeReviewPackets({
          cwd,
          sessionId: context.sessionId,
          label: captured.label,
          diff: captured.diff,
          scope: captured.scope,
          ...(captured.baseRef ? { baseRef: captured.baseRef } : {}),
          ...(captured.headRef ? { headRef: captured.headRef } : {}),
          customPrompt: invocation.prompt,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { success: false, message: `/review: could not create review packet - ${message}` };
      }
      return {
        success: true,
        workflow: {
          request: buildReviewWorkflowRequest(captured.label, {
            lean: invocation.lean,
            customPrompt: invocation.prompt,
            packets,
          }),
          source: 'command',
          displayName: buildDisplayName(invocation),
          processSource: 'review',
          builtin: {
            name: 'scoped-review',
            args: {
              packets,
              ...(invocation.lean ? { lean: true } : {}),
              ...(invocation.prompt ? { reviewFocus: invocation.prompt } : {}),
            },
          },
        },
      };
    }

    return {
      success: true,
      invocation: {
        prompt: buildReviewPrompt({
          label: captured.label,
          diff: captured.diff,
          lean: invocation.lean,
          customPrompt: invocation.prompt,
        }),
        source: 'prompt',
        displayName: buildDisplayName(invocation),
      },
    };
  },
};

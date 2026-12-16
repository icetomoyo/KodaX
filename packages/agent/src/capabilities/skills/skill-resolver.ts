/**
 * Skill Resolver - Variable Replacement System
 *
 * Handles variable replacement in skill content:
 * - $ARGUMENTS - All arguments
 * - $0, $1, $2... - Positional arguments
 * - ${VAR_NAME} - Environment variables
 * - !`command` - Dynamic context injection
 */

import { execSync } from 'child_process';
import path from 'path';
import type { SkillContext, IVariableResolver } from './types.js';

const SAFE_DYNAMIC_CONTEXT_COMMANDS = new Set([
  'ls', 'cat', 'pwd', 'echo', 'whoami', 'date', 'which', 'whereis', 'tree',
  'dir', 'type', 'get-childitem', 'get-content', 'select-string', 'get-location',
  'grep', 'find', 'awk', 'sed', 'head', 'tail', 'less', 'more', 'wc',
  'git status', 'git diff', 'git log', 'git show', 'git branch',
  'git remote', 'git ls-files', 'git rev-parse', 'git grep',
  'node', 'npm', 'yarn', 'pnpm', 'tsc', 'python', 'pip', 'go', 'cargo', 'rustc',
]);

function isSingleSafeDynamicContextCommand(command: string): boolean {
  if (!command || !command.trim()) {
    return false;
  }

  const normalizedCommand = command.trim().replace(/\s+/g, ' ').toLowerCase();

  for (const safeCmd of SAFE_DYNAMIC_CONTEXT_COMMANDS) {
    if (normalizedCommand === safeCmd || normalizedCommand.startsWith(`${safeCmd} `)) {
      if (safeCmd === 'sed') {
        const parts = normalizedCommand.split(/\s+/);
        if (parts.some(part => part.startsWith('-i') || part === '--in-place')) {
          return false;
        }
      }

      if (safeCmd === 'awk') {
        const parts = normalizedCommand.split(/\s+/);
        if (parts.includes('-f') || parts.includes('--file')) {
          return false;
        }
      }

      const languageTools = ['node', 'npm', 'yarn', 'pnpm', 'tsc', 'python', 'pip', 'go', 'cargo', 'rustc'];
      if (languageTools.includes(safeCmd)) {
        const parts = normalizedCommand.split(/\s+/).slice(1);
        if (parts.length > 0 && !parts.every(part => /^(-v|--version|-h|--help)$/.test(part))) {
          return false;
        }
      }

      return true;
    }
  }

  return false;
}

function isSafeDynamicContextCommand(command: string): boolean {
  if (!command || !command.trim()) {
    return false;
  }

  let normalizedCommand = command.trim().replace(/\\\r?\n/g, ' ');

  const baseIllegalSyntax = /[<>|;`]|\$\(|(?<!&)&(?!&)/;
  if (baseIllegalSyntax.test(normalizedCommand)) {
    return false;
  }

  if (normalizedCommand.includes('\\')) {
    if (path.sep !== '\\') {
      const withoutEscapedSpaces = normalizedCommand.replace(/\\ /g, '');
      if (withoutEscapedSpaces.includes('\\')) {
        return false;
      }
    }
  }

  const subCommands = normalizedCommand.split(/\s*&&\s*/);
  if (subCommands.length === 1) {
    return isSingleSafeDynamicContextCommand(subCommands[0]!);
  }

  for (const subCommand of subCommands) {
    const trimmed = subCommand?.trim();
    if (!trimmed) {
      continue;
    }

    if (/^cd\s+/.test(trimmed.toLowerCase())) {
      continue;
    }

    if (!isSingleSafeDynamicContextCommand(trimmed)) {
      return false;
    }
  }

  return true;
}

/**
 * Split arguments string into positional arguments
 * Handles quoted strings correctly
 */
export function parseArguments(args: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  let quoteChar = '';

  for (let i = 0; i < args.length; i++) {
    const char = args[i]!;

    if (inQuotes) {
      if (char === quoteChar) {
        inQuotes = false;
      } else {
        current += char;
      }
    } else if (char === '"' || char === "'") {
      inQuotes = true;
      quoteChar = char;
    } else if (char === ' ') {
      if (current) {
        result.push(current);
        current = '';
      }
    } else {
      current += char;
    }
  }

  if (current) {
    result.push(current);
  }

  return result;
}

const TEMPLATE_VARIABLE_PATTERN = /\$ARGUMENTS|\$(\d+)(?![a-zA-Z0-9_])|\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

/**
 * Variable resolver implementation
 */
export class VariableResolver implements IVariableResolver {
  private context: SkillContext;

  constructor(context: SkillContext) {
    this.context = context;
  }

  /**
   * Resolve all variables in a single pass over original template spans:
   * - Template-authored `!`cmd`` spans substitute variables inside the command
   *   with literal callbacks, execute via the active tier, and inline output
   *   verbatim without re-scanning.
   * - Non-dynamic template spans substitute `$ARGUMENTS`, `$N`, and `${VAR}`
   *   in a single pass with function callbacks so user arguments are strictly
   *   literal data and never re-scanned or re-interpreted.
   */
  async resolve(content: string, args: string): Promise<string> {
    const positionalArgs = parseArguments(args);
    const env = this.buildEnvironment();
    const parts: string[] = [];
    const dynamicPattern = /!`([^`]+)`/g;
    let cursor = 0;

    let match: RegExpExecArray | null;
    while ((match = dynamicPattern.exec(content)) !== null) {
      if (match.index > cursor) {
        parts.push(
          this.substituteTemplateVariables(content.slice(cursor, match.index), args, positionalArgs, env),
        );
      }
      const commandTemplate = match[1]!;
      const command = this.substituteTemplateVariables(commandTemplate, args, positionalArgs, env);
      try {
        parts.push(await this.executeDynamicCommand(command));
      } catch (error) {
        const errorMsg = error instanceof Error ? error.message : String(error);
        parts.push(`[Error: ${errorMsg}]`);
      }
      cursor = match.index + match[0].length;
    }

    if (cursor < content.length) {
      parts.push(this.substituteTemplateVariables(content.slice(cursor), args, positionalArgs, env));
    }

    return parts.join('');
  }

  private buildEnvironment(): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
      ...this.context.environment,
      CLAUDE_SESSION_ID: this.context.sessionId ?? '',
      KODAX_SESSION_ID: this.context.sessionId ?? '',
      KODAX_WORKING_DIR: this.context.workingDirectory,
    };
    if (this.context.skillDir) {
      const skillDir = this.context.skillDir.replace(/\\/g, '/');
      env.CLAUDE_SKILL_DIR = skillDir;
      env.KODAX_SKILL_DIR = skillDir;
    }
    return env;
  }

  /**
   * Single-pass substitution of `$ARGUMENTS`, `$0/$1...`, and `${VAR}` over
   * template text using callback returns so replacement values stay literal.
   */
  private substituteTemplateVariables(
    template: string,
    args: string,
    positionalArgs: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
  ): string {
    return template.replace(
      TEMPLATE_VARIABLE_PATTERN,
      (match: string, indexStr: string | undefined, varName: string | undefined): string => {
        if (match === '$ARGUMENTS') {
          return args;
        }
        if (indexStr !== undefined) {
          const index = parseInt(indexStr, 10);
          return positionalArgs[index] ?? '';
        }
        if (varName !== undefined) {
          return Object.hasOwn(env, varName) && env[varName] !== undefined ? env[varName] : match;
        }
        return match;
      },
    );
  }

  /**
   * Execute a dynamic context command via the appropriate dispatch tier.
   *
   * Three-tier dispatch (v0.7.42):
   *   1. `context.disableDynamicContext === true` → throw immediately,
   *      surfaced to the LLM as `[Error: …]`. Host-level kill switch.
   *   2. `context.executeDynamicContext` provided → route there. Embedder
   *      mediates shell execution (broker, audit, deny).
   *   3. else → legacy built-in path (`isSafeDynamicContextCommand`
   *      whitelist + `execSync` with 5s timeout).
   */
  private async executeDynamicCommand(command: string): Promise<string> {
    // Tier 1: hard kill switch — embedder fully opts out of `!`cmd``.
    if (this.context.disableDynamicContext) {
      throw new Error(
        'Dynamic context disabled by host. Skill `!`cmd`` blocks are not allowed in this environment.',
      );
    }

    this.context.assertDynamicContextAllowed?.(command);

    // Tier 2: embedder-provided hook — host mediates shell execution
    // (permission broker / audit / policy). The hook owns the entire
    // execution policy; KodaX's built-in whitelist does NOT run in front
    // of it, because the host is presumed to have its own (typically
    // stricter or interactive) policy. The hook may throw to deny.
    if (this.context.executeDynamicContext) {
      const output = await this.context.executeDynamicContext(
        command,
        this.context.workingDirectory,
      );
      return typeof output === 'string' ? output.trim() : '';
    }

    // Tier 3: legacy built-in path — read-only whitelist + execSync.
    if (!isSafeDynamicContextCommand(command)) {
      throw new Error(
        'Unsafe dynamic context command blocked. Only simple read-only commands are allowed in !`...` blocks.',
      );
    }

    try {
      const output = execSync(command, {
        cwd: this.context.workingDirectory,
        encoding: 'utf-8',
        timeout: 5000, // 5 second timeout
        maxBuffer: 1024 * 1024, // 1MB max output
        windowsHide: true,
      });
      return output.trim();
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`Command failed: ${error.message}`);
      }
      throw error;
    }
  }
}

/**
 * Create a variable resolver for a given context
 */
export function createResolver(context: SkillContext): IVariableResolver {
  return new VariableResolver(context);
}

/**
 * Resolve skill content with arguments and context
 */
export async function resolveSkillContent(
  content: string,
  args: string,
  context: SkillContext
): Promise<string> {
  const resolver = new VariableResolver(context);
  return resolver.resolve(content, args);
}

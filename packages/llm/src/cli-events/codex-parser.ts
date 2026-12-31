import { CLIExecutor } from './executor.js';
import { checkCliCommandInstalled } from './command-utils.js';
import type { CLIEvent, CLIExecutorConfig, CLIExecutionOptions } from './types.js';

/**
 * Raw event shape emitted by Codex CLI JSON mode.
 */
interface CodexRawEvent {
    type: string;
    thread_id?: string;
    item?: {
        id: string;
        type: string;
        text?: string;
        command?: string;
        status?: string;
        name?: string;
        arguments?: string;
    };
    usage?: {
        input_tokens?: number;
        cached_input_tokens?: number;
        cache_write_input_tokens?: number;
        output_tokens?: number;
    };
    message?: string;
    response?: unknown;
}

function finiteNonNegative(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function normalizeCodexUsage(
    usage: CodexRawEvent['usage'],
): Extract<CLIEvent, { type: 'complete' }>['usage'] {
    if (!usage
        || !finiteNonNegative(usage.input_tokens)
        || !finiteNonNegative(usage.output_tokens)) {
        return undefined;
    }

    return {
        inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens,
        totalTokens: usage.input_tokens + usage.output_tokens,
        ...(finiteNonNegative(usage.cached_input_tokens)
            ? { cachedReadTokens: usage.cached_input_tokens }
            : {}),
        ...(finiteNonNegative(usage.cache_write_input_tokens)
            ? { cachedWriteTokens: usage.cache_write_input_tokens }
            : {}),
    };
}

function buildReasoningEffortArgs(effort: string | undefined): string[] {
    if (!effort || effort === 'auto') {
        return [];
    }
    return ['--config', `model_reasoning_effort=${JSON.stringify(effort)}`];
}

export class CodexCLIExecutor extends CLIExecutor {
    private model: string;

    constructor(config?: Partial<CLIExecutorConfig> & { model?: string }) {
        super({
            command: 'codex',
            baseArgs: ['exec', '--json', '--sandbox', 'workspace-write'],
            timeout: 300000,
            ...config,
        });
        this.model = config?.model ?? 'gpt-5.4';
    }

    protected async checkInstalled(): Promise<boolean> {
        return checkCliCommandInstalled('codex');
    }

    protected buildArgs(options: CLIExecutionOptions): string[] {
        this.model = options.model ?? this.model;
        const modelArgs = options.model ? ['-m', options.model] : [];
        const effortArgs = buildReasoningEffortArgs(options.reasoningEffort);

        // Exec options must precede the resume subcommand.
        const args = [...this.config.baseArgs, ...modelArgs, ...effortArgs];
        if (options.sessionId) {
            args.push('resume', options.sessionId);
        }
        return [...args, options.prompt];
    }

    protected parseLine(line: string): CLIEvent | null {
        if (!line.startsWith('{')) return null;

        try {
            const raw = JSON.parse(line) as CodexRawEvent;
            return this.convertEvent(raw);
        } catch {
            return null;
        }
    }

    private convertEvent(raw: CodexRawEvent): CLIEvent | null {
        const timestamp = Date.now();

        switch (raw.type) {
            case 'thread.started':
                return {
                    type: 'session_start',
                    timestamp,
                    sessionId: raw.thread_id ?? '',
                    model: this.model,
                    raw,
                };

            case 'item.completed':
                if (raw.item?.type === 'agent_message') {
                    return {
                        type: 'message',
                        timestamp,
                        role: 'assistant',
                        content: raw.item.text ?? '',
                        raw,
                    };
                }
                if (raw.item?.type === 'command_execution') {
                    return {
                        type: 'tool_use',
                        timestamp,
                        toolId: raw.item.id,
                        toolName: 'Bash',
                        parameters: { command: raw.item.command },
                        raw,
                    };
                }
                return null;

            case 'turn.completed':
                return {
                    type: 'complete',
                    timestamp,
                    status: 'success',
                    usage: normalizeCodexUsage(raw.usage),
                    raw,
                };

            case 'error':
            case 'turn.failed':
                return {
                    type: 'error',
                    timestamp,
                    errorType: raw.type,
                    message: raw.message ?? 'Unknown error',
                    raw,
                };

            default:
                return null;
        }
    }
}

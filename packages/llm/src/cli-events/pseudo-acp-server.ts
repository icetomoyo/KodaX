import { TransformStream } from 'node:stream/web';
import { randomUUID } from 'node:crypto';
import type { CLIExecutor } from './executor.js';
import type { CLIEvent } from './types.js';

export interface PseudoAcpServerTransport {
    inputStream: ReadableStream<Uint8Array>;
    outputStream: WritableStream<Uint8Array>;
    abort: () => void;
    releaseSession: (sessionId: string) => void;
    recreate: () => PseudoAcpServerTransport;
    executor: CLIExecutor;
}

/**
 * Create an in-memory pseudo ACP server backed by a CLI executor.
 * It accepts ACP JSON-RPC requests, forwards prompts into the executor, and
 * converts emitted CLI events back into ACP session updates.
 */
export function createPseudoAcpServer(executor: CLIExecutor): PseudoAcpServerTransport {
    type PromptCompletion = Promise<{
        stopReason: 'end_turn' | 'cancelled';
        usage?: Extract<CLIEvent, { type: 'complete' }>['usage'];
    }>;

    // Client writes to reqStream.writable; server reads from reqStream.readable.
    const reqStream = new TransformStream<Uint8Array, Uint8Array>();

    // Server writes to resStream.writable; client reads from resStream.readable.
    const resStream = new TransformStream<Uint8Array, Uint8Array>();

    const serverReader = reqStream.readable.getReader();
    const serverWriter = resStream.writable.getWriter();

    const decoder = new TextDecoder();
    const encoder = new TextEncoder();

    let buffer = '';
    let currentSessionId: string = randomUUID();
    const abortController = new AbortController();
    const activePrompts = new Map<string, AbortController>();
    const nativeSessionIds = new Map<string, string>();

    // Background loop that reads JSON-RPC requests from the client side.
    (async () => {
        try {
            while (true) {
                const { done, value } = await serverReader.read();
                if (done) break;

                buffer += decoder.decode(value, { stream: true });
                const lines = buffer.split('\n');
                buffer = lines.pop() ?? '';

                for (const line of lines) {
                    if (!line.trim()) continue;
                    try {
                        const message = JSON.parse(line);
                        void handleRequest(message).catch((error) => {
                            console.error('[PseudoAcpServer] Failed to handle request:', error);
                        });
                    } catch {
                        console.error('[PseudoAcpServer] Failed to parse message:', line);
                    }
                }
            }
        } catch (err) {
            console.error('[PseudoAcpServer] Stream read error:', err);
        }
    })();

    interface PseudoAcpPromptBlock {
        type?: string;
        text?: string;
    }

    interface PseudoAcpRequest {
        id?: string | number | null;
        method?: string;
        params?: {
            protocolVersion?: unknown;
            sessionId?: string;
            prompt?: PseudoAcpPromptBlock[];
            model?: unknown;
            effort?: unknown;
        };
    }

    // Send a JSON-RPC message back to the client.
    const sendMsg = async (msg: Record<string, unknown>) => {
        const payload = JSON.stringify(msg) + '\n';
        await serverWriter.write(encoder.encode(payload));
    };

    // Dispatch incoming ACP requests.
    async function handleRequest(req: PseudoAcpRequest) {
        if (req.method === 'initialize') {
            await sendMsg({
                jsonrpc: '2.0',
                id: req.id,
                result: {
                    protocolVersion: req.params?.protocolVersion,
                    serverInfo: { name: 'pseudo-acp-server', version: '1.0.0' },
                    serverCapabilities: {}
                }
            });
        } else if (req.method === 'session/new' || req.method === 'sessions/new') {
            currentSessionId = req.params?.sessionId ?? randomUUID();
            await sendMsg({
                jsonrpc: '2.0',
                id: req.id,
                result: { sessionId: currentSessionId }
            });
        } else if (req.method === 'session/prompt' || req.method === 'chat/prompt') {
            const controller = new AbortController();
            const sessionId = req.params?.sessionId ?? '';
            activePrompts.set(sessionId, controller);

            // Mirror global aborts into the per-prompt controller.
            const onGlobalAbort = () => controller.abort();
            abortController.signal.addEventListener('abort', onGlobalAbort);

            // Kick off the backing CLI execution and only resolve the ACP prompt
            // request once the backing turn has actually completed.
            const promptCompletion: PromptCompletion = executePrompt(
                sessionId,
                req.params?.prompt ?? [],
                typeof req.params?.model === 'string' ? req.params.model : undefined,
                typeof req.params?.effort === 'string' ? req.params.effort : undefined,
                controller.signal,
            ).finally(() => {
                activePrompts.delete(sessionId);
                abortController.signal.removeEventListener('abort', onGlobalAbort);
            });

            try {
                const promptResult = await promptCompletion;
                await sendMsg({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: promptResult.usage
                        ? { stopReason: promptResult.stopReason, usage: promptResult.usage }
                        : { stopReason: promptResult.stopReason },
                });
            } catch (error) {
                await sendMsg({
                    jsonrpc: '2.0',
                    id: req.id,
                    error: {
                        code: -32000,
                        message: error instanceof Error ? error.message : String(error),
                    },
                });
            }
        } else if (req.method === 'session/cancel' || req.method === 'chat/cancel') {
            const controller = req.params?.sessionId ? activePrompts.get(req.params.sessionId) : undefined;
            if (controller) {
                controller.abort();
            }
            if (req.id !== undefined) {
                await sendMsg({ jsonrpc: '2.0', id: req.id, result: {} });
            }
        } else {
            // Silently succeed for unsupported methods so the pseudo server stays
            // permissive enough for our bridge tests and adapters.
            if (req.id !== undefined) {
                await sendMsg({
                    jsonrpc: '2.0',
                    id: req.id,
                    result: {}
                });
            }
        }
    }

    // Translate executor events into ACP notifications.
    const executePrompt = async (
        sessionId: string,
        promptBlocks: readonly PseudoAcpPromptBlock[],
        model: string | undefined,
        reasoningEffort: string | undefined,
        signal: AbortSignal,
    ): Promise<{ stopReason: 'end_turn' | 'cancelled'; usage?: Extract<CLIEvent, { type: 'complete' }>['usage'] }> => {
        const text = promptBlocks.find((b) => b.type === 'text')?.text ?? '';
        let completionUsage: Extract<CLIEvent, { type: 'complete' }>['usage'];
        let sawComplete = false;

        try {
            const events = executor.execute({
                prompt: text,
                model,
                reasoningEffort,
                sessionId: nativeSessionIds.get(sessionId),
                signal
            });

            for await (const cliEvent of events) {
                if (cliEvent.type === 'error') {
                    throw new Error(cliEvent.message);
                }
                if (cliEvent.type === 'complete' && cliEvent.status === 'failed') {
                    throw new Error('Provider CLI reported a failed completion');
                }
                if (cliEvent.type === 'session_start' && cliEvent.sessionId) {
                    nativeSessionIds.set(sessionId, cliEvent.sessionId);
                }
                const acpUpdate = mapToAcpNotification(cliEvent);
                if (acpUpdate) {
                    await sendMsg({
                        jsonrpc: '2.0',
                        method: 'session/update',
                        params: {
                            sessionId,
                            update: acpUpdate
                        }
                    });
                }

                if (cliEvent.type === 'complete') {
                    sawComplete = true;
                    completionUsage = cliEvent.usage;
                }
            }

            if (!signal.aborted && !sawComplete) {
                throw new Error('Provider CLI ended without a completion event');
            }
            return {
                stopReason: signal.aborted ? 'cancelled' : 'end_turn',
                ...(completionUsage !== undefined ? { usage: completionUsage } : {}),
            };
        } catch (err) {
            if (signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
                return { stopReason: 'cancelled' };
            }

            throw err;
        }
    };

    const mapToAcpNotification = (event: CLIEvent): Record<string, unknown> | null => {
        switch (event.type) {
            case 'message':
                if (event.role === 'assistant' && event.content) {
                    return {
                        sessionUpdate: 'agent_message_chunk',
                        content: { type: 'text', text: event.content }
                    };
                }
                break;
            case 'tool_use':
                return {
                    sessionUpdate: 'tool_call',
                    title: event.toolName,
                    arguments: event.parameters,
                    status: 'running',
                    toolCallId: event.toolId || randomUUID()
                };
            case 'tool_result':
                return {
                    sessionUpdate: 'tool_call_update',
                    toolCallId: event.toolId,
                    status: event.status
                };
            case 'error':
                return {
                    sessionUpdate: 'agent_message_chunk',
                    content: { type: 'text', text: `\n[Error: ${event.message}]\n` }
                };
            case 'complete':
                // We currently rely on stream completion instead of emitting a
                // dedicated ACP completion update.
                break;
        }
        return null;
    };

    return {
        inputStream: resStream.readable,
        outputStream: reqStream.writable,
        abort: () => {
            abortController.abort();
            activePrompts.clear();
            nativeSessionIds.clear();
            void serverReader.cancel().catch(() => { });
            void serverWriter.abort().catch(() => { });
        },
        releaseSession: (sessionId: string) => {
            nativeSessionIds.delete(sessionId);
        },
        recreate: () => createPseudoAcpServer(executor),
        executor
    };
}

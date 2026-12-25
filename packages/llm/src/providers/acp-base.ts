import { KodaXBaseProvider } from './base.js';
import {
    AcpClient,
    AcpTransportClosedError,
    type AcpClientOptions,
} from '../cli-events/acp-client.js';
import {
    CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE,
    cloneCapabilityProfile,
} from './capability-profile.js';
import { stripCacheBoundaries } from '../cache-control.js';
import { UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER } from './video-serialization.js';
import type {
    KodaXImageBlock,
    KodaXMessage,
    KodaXNormalizedReasoningRequest,
    KodaXProviderCapabilityProfile,
    KodaXReasoningRequest,
    KodaXStreamResult,
    KodaXProviderStreamOptions,
    KodaXToolDefinition,
    KodaXTextBlock,
    KodaXTokenUsage,
    KodaXToolUseBlock,
    KodaXVerifyCredentialResult
} from '../types.js';

interface ActiveStreamContext {
    streamOptions?: KodaXProviderStreamOptions;
    output: { text: string };
}

function normalizeAcpUsage(usage: unknown): KodaXTokenUsage | undefined {
  if (!usage || typeof usage !== 'object') {
    return undefined;
  }

  const usageRecord = usage as Record<string, unknown>;

  const inputTokens = usageRecord.inputTokens;
  const outputTokens = usageRecord.outputTokens;
  const totalTokens = usageRecord.totalTokens;

    if ([inputTokens, outputTokens, totalTokens].some(
        (value) => typeof value !== 'number' || !Number.isFinite(value) || value < 0,
    )) {
        return undefined;
    }

    // The guard above narrows values at runtime; keep the strongly typed
    // projection explicit because usage arrived from an untrusted ACP peer.
    const normalizedInput = inputTokens as number;
    const normalizedOutput = outputTokens as number;
    const normalizedTotal = totalTokens as number;

    if (normalizedTotal < normalizedInput || normalizedTotal < normalizedOutput) {
        return undefined;
    }

    const optionalToken = (value: unknown): number | undefined =>
        typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? value
            : undefined;
    const cachedReadTokens = optionalToken(usageRecord.cachedReadTokens);
    const cachedWriteTokens = optionalToken(usageRecord.cachedWriteTokens);
    const thoughtTokens = optionalToken(usageRecord.thoughtTokens);

    return {
        inputTokens: normalizedInput,
        outputTokens: normalizedOutput,
        totalTokens: normalizedTotal,
        ...(cachedReadTokens !== undefined ? { cachedReadTokens } : {}),
        ...(cachedWriteTokens !== undefined ? { cachedWriteTokens } : {}),
        ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    };
}

function selectAcpReasoningEffort(
    reasoning: KodaXNormalizedReasoningRequest,
): string | undefined {
    if (reasoning.effort === 'none') {
        return 'none';
    }
    if (!reasoning.enabled || reasoning.effort === 'auto') {
        return undefined;
    }
    return reasoning.effort;
}

function nonCancellationAbortReason(signal: AbortSignal | undefined): unknown {
    if (!signal?.aborted) {
        return undefined;
    }
    const reason = signal.reason;
    if (reason === undefined || (reason instanceof Error && reason.name === 'AbortError')) {
        return undefined;
    }
    return reason;
}

/**
 * Shared base class for ACP-backed providers.
 * It can connect either to a native ACP server process or to our in-memory
 * pseudo ACP bridge that adapts CLI executors into ACP session updates.
 */
export abstract class KodaXAcpProvider extends KodaXBaseProvider {
    protected abstract readonly acpClientOptions: AcpClientOptions;
    private _client: AcpClient | null = null;
    private _clientConnectPromise: Promise<AcpClient> | null = null;
    private _connectingClient: AcpClient | null = null;
    private _clientGeneration = 0;
    private _sessionMap = new Map<string, string>();
    private _activeStreams = new Map<string, ActiveStreamContext>();
    private _activeConversationIds = new Set<string>();

    private async ensureClient(
        onSessionUpdate: NonNullable<AcpClientOptions['onSessionUpdate']>,
    ): Promise<AcpClient> {
        if (this._client?.isConnectionOpen()) return this._client;
        if (this._client) {
            this.invalidateClient(this._client);
        }
        if (!this._clientConnectPromise) {
            const baseOptions = this._clientGeneration === 0
                ? this.acpClientOptions
                : this.acpClientOptions.recreate?.() ?? this.acpClientOptions;
            this._clientGeneration += 1;
            const options: AcpClientOptions = {
                ...baseOptions,
                onSessionUpdate,
            };
            const client = new AcpClient(options);
            this._connectingClient = client;
            let connection: Promise<AcpClient>;
            connection = client.connect()
                .then(() => {
                    if (
                        this._clientConnectPromise !== connection
                        || this._connectingClient !== client
                    ) {
                        throw new Error('ACP client initialization was cancelled');
                    }
                    this._connectingClient = null;
                    this._client = client;
                    return client;
                })
                .catch((error: unknown) => {
                    if (this._connectingClient === client) {
                        this._connectingClient = null;
                        client.disconnect();
                    }
                    throw error;
                })
                .finally(() => {
                    if (this._clientConnectPromise === connection) {
                        this._clientConnectPromise = null;
                    }
                });
            this._clientConnectPromise = connection;
        }
        return await this._clientConnectPromise;
    }

    private invalidateClient(client: AcpClient): void {
        if (this._client !== client) return;
        this._client = null;
        this._sessionMap.clear();
        client.disconnect();
    }

    override supportsEphemeralSuffix(): boolean {
        return true;
    }

    override supportsEphemeralMedia(): boolean {
        return false;
    }

    // CLI-backed ACP adapters do not require a real API key.
    override isConfigured(): boolean {
        return true;
    }

    override getProtocol(): string {
        return 'cli-bridge';
    }

    /**
     * FEATURE_216 v0.7.45 — CLI-bridge providers manage credentials in
     * the CLI binary's own token store (gemini CLI / codex CLI OAuth
     * tokens, etc.), which lives outside SDK reach. There is no HTTP
     * primitive to probe. Always returns `unsupported` regardless of
     * `verifyStrategy` (which provider-capabilities.json validates as
     * 'unsupported' for cliBridge entries).
     */
    override async verifyCredential(): Promise<KodaXVerifyCredentialResult> {
        return {
            ok: false,
            error: 'unsupported',
            strategy: 'unsupported',
            durationMs: 0,
            approxTokensSpent: 0,
            message: `CLI-bridge provider "${this.name}" manages credentials in its CLI binary's token store; not verifiable from the KodaX SDK`,
        };
    }

    /**
     * Exact prompt text handed to ACP. Exposed only so diagnostics can hash the
     * real CLI-visible request instead of incorrectly hashing full history.
     */
    public getDiagnosticPromptText(
        messages: readonly KodaXMessage[],
        ephemeralSuffix?: string,
    ): string {
        const strippedMessages = messages.map((message) => {
            if (!Array.isArray(message.content)) return message;
            return { ...message, content: stripCacheBoundaries(message.content) };
        });
        const latestMessage = strippedMessages[strippedMessages.length - 1];
        let promptText = '';
        if (latestMessage && typeof latestMessage.content === 'string') {
            promptText = latestMessage.content;
        } else if (latestMessage && Array.isArray(latestMessage.content)) {
            const parts: string[] = [];
            for (const block of latestMessage.content) {
                if (block.type === 'text') {
                    parts.push(block.text);
                } else if (block.type === 'image') {
                    const token = this.serializeImageBlockToPromptToken(block);
                    if (token) parts.push(token);
                } else if (block.type === 'video') {
                    parts.push(UNSUPPORTED_MODEL_VIDEO_PLACEHOLDER);
                }
            }
            promptText = parts.join('\n');
        }
        if (!ephemeralSuffix) return promptText;
        return promptText.length > 0
            ? `${promptText}\n\n${ephemeralSuffix}`
            : ephemeralSuffix;
    }

    override getCapabilityProfile(): KodaXProviderCapabilityProfile {
        return cloneCapabilityProfile(CLI_BRIDGE_PROVIDER_CAPABILITY_PROFILE);
    }

    /**
     * FEATURE_134 (v0.7.40) — extension point for CLI bridges that have a
     * file-include syntax in their prompt grammar. Default implementation
     * returns `null`, which makes the prompt flatten path drop image blocks
     * silently (preserving the pre-FEATURE_134 behavior for CLIs that do
     * not accept image input — Codex CLI's `codex exec --json --full-auto`
     * mode currently has no image attachment surface).
     *
     * Subclasses that DO accept image input should override and return a
     * single-token string the CLI will resolve to file content — for
     * Gemini CLI 2.x that is `@<absolutePath>` (the `@file` reference
     * syntax inlines arbitrary file content, including images).
     *
     * Callers must pass a `block.path` that already exists on disk;
     * KodaX does not stat-check at this point because the image blocks
     * come from `KodaXImageBlock` instances that the REPL or SDK has
     * already validated (`preparePromptInputArtifacts` rewrites missing
     * images to placeholders before they ever reach this layer).
     */
    protected serializeImageBlockToPromptToken(_block: KodaXImageBlock): string | null {
        return null;
    }

    /**
     * FEATURE_116 (v0.7.37) — Strip any `cache-boundary` markers from
     * KodaXMessage content arrays before they reach the ACP CLI bridge.
     * The CLI subprocess does not understand KodaX-internal cache markers;
     * stripping at the entry point keeps the marker abstraction purely
     * client-side.
     *
     * Idempotent: messages with no boundary content return the same
     * reference.
     */
    protected stripCacheBoundariesFromMessages(
        messages: KodaXMessage[],
    ): KodaXMessage[] {
        return messages.map((m) => {
            if (typeof m.content === 'string') return m;
            const stripped = stripCacheBoundaries(m.content);
            return stripped.length === m.content.length
                ? m
                : { ...m, content: stripped };
        });
    }

    async stream(
        messages: KodaXMessage[],
        tools: KodaXToolDefinition[],
        system: string,
        reasoning?: boolean | KodaXReasoningRequest,
        streamOptions?: KodaXProviderStreamOptions,
        signal?: AbortSignal
    ): Promise<KodaXStreamResult> {
        const normalizedReasoning = this.normalizeReasoning(reasoning);
        const reasoningEffort = selectAcpReasoningEffort(normalizedReasoning);

        // FEATURE_116 (v0.7.37): strip boundary markers up front so the
        // CLI bridge never sees them.
        messages = this.stripCacheBoundariesFromMessages(messages);

        void tools;
        void system;

        // Pseudo-server adapters expose their executor so we can fail closed when
        // the required local CLI is missing.
        if (this.acpClientOptions.executor && typeof this.acpClientOptions.executor.isInstalled === 'function') {
            if (!await this.acpClientOptions.executor.isInstalled()) {
                throw new Error(
                    `${this.name} requires a local CLI environment, but the CLI was not found or is not configured correctly.`,
                );
            }
        }

        const textBlocks: KodaXTextBlock[] = [];
        const toolBlocks: KodaXToolUseBlock[] = [];

        // Flatten the latest KodaX message into a string because ACP prompt()
        // primarily accepts prompt blocks rather than full KodaX messages.
        // FEATURE_134 v0.7.40: image blocks are routed through the
        // `serializeImageBlockToPromptToken` extension point — subclasses with
        // an underlying CLI that understands a file-include syntax (Gemini
        // CLI's `@<path>`) override it to inject a token; the default returns
        // null which preserves the prior silent-drop behavior for CLIs that
        // have no image-input path.
        const ephemeralSuffix = streamOptions?.ephemeralSuffix?.content;
        const promptText = this.getDiagnosticPromptText(messages, ephemeralSuffix);

        // Build client event hooks once and route updates into the active stream.
        const onSessionUpdate: NonNullable<AcpClientOptions['onSessionUpdate']> = (notification) => {
                const update = notification.update;
                const sessionId = notification.sessionId;
                if (!('sessionUpdate' in update)) return;

                const activeCtx = sessionId ? this._activeStreams.get(sessionId) : undefined;
                if (!activeCtx) return;

                switch (update.sessionUpdate) {
                    case 'agent_message_chunk':
                        if (update.content?.type === 'text') {
                            const chunk = update.content.text;
                            activeCtx.output.text += chunk;
                            activeCtx.streamOptions?.onTextDelta?.(chunk);
                        }
                        break;

                    case 'tool_call': {
                        let toolArgs = '{}';
                        const updateRecord = update as unknown as Record<string, unknown>;
                        const rawArgs =
                            updateRecord.arguments ??
                            updateRecord.parameters;
                        if (rawArgs) {
                            toolArgs = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs);
                        }

                        activeCtx.streamOptions?.onToolInputDelta?.(update.title, toolArgs);
                        const logEntry = `\n> [Tool Use] ${update.title}: ${toolArgs}\n`;
                        activeCtx.output.text += logEntry;
                        activeCtx.streamOptions?.onTextDelta?.(logEntry);
                        break;
                    }

                    case 'tool_call_update':
                        if (update.status) {
                            const resEntry = `> [Tool Result] ${update.status}\n\n`;
                            activeCtx.output.text += resEntry;
                            activeCtx.streamOptions?.onTextDelta?.(resEntry);
                        }
                        break;
                }
            };

        const kodaxSessionId = streamOptions?.sessionId;

        const client = await this.ensureClient(onSessionUpdate);
        if (kodaxSessionId && this._activeConversationIds.has(kodaxSessionId)) {
            throw new Error(`ACP conversation "${kodaxSessionId}" already has an active prompt`);
        }
        if (kodaxSessionId) {
            this._activeConversationIds.add(kodaxSessionId);
        }

        try {
            let acpSessionId = kodaxSessionId
                ? this._sessionMap.get(kodaxSessionId)
                : undefined;
            if (!acpSessionId) {
                acpSessionId = await client.createNewSession();
                if (kodaxSessionId) {
                    this._sessionMap.set(kodaxSessionId, acpSessionId);
                }
            }

            const localOutput = { text: '' };
            this._activeStreams.set(acpSessionId, {
                streamOptions,
                output: localOutput
            });

            let promptResponse: Awaited<ReturnType<AcpClient['prompt']>> | undefined;

            try {
                promptResponse = await client.prompt(
                    promptText,
                    acpSessionId,
                    signal,
                    {
                        model: streamOptions?.modelOverride,
                        reasoningEffort,
                    },
                );
            } catch (err) {
                if (err instanceof AcpTransportClosedError) {
                    this.invalidateClient(client);
                }
                const abortReason = nonCancellationAbortReason(signal);
                if (abortReason !== undefined) {
                    throw abortReason;
                }
                if (signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
                    // User cancellation is expected.
                } else {
                    throw err;
                }
            } finally {
                this._activeStreams.delete(acpSessionId);
                if (!kodaxSessionId) {
                    client.releaseSession(acpSessionId);
                }
            }

            if (promptResponse?.stopReason === 'cancelled') {
                const abortReason = nonCancellationAbortReason(signal);
                if (abortReason !== undefined) {
                    throw abortReason;
                }
            }

            if (localOutput.text) {
                textBlocks.push({ type: 'text', text: localOutput.text });
            }

            return {
                textBlocks,
                toolBlocks,
                thinkingBlocks: [],
                usage: normalizeAcpUsage(promptResponse?.usage),
            };
        } catch (error) {
            if (error instanceof AcpTransportClosedError) {
                this.invalidateClient(client);
            }
            throw error;
        } finally {
            if (kodaxSessionId) {
                this._activeConversationIds.delete(kodaxSessionId);
            }
        }
    }

    /**
     * Manually close and clear the ACP connection maintained by this provider.
     */
    disconnect(): void {
        this._clientConnectPromise = null;
        const connectingClient = this._connectingClient;
        this._connectingClient = null;
        connectingClient?.disconnect();
        if (this._client) {
            this._client.disconnect();
            this._client = null;
        }
        this._activeStreams.clear();
        this._activeConversationIds.clear();
        this._sessionMap.clear();
    }
}

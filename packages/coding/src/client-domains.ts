/** Existing product domain operations. This module has no Host or UI dependencies. */
import type { CompactionReport, KodaXCompactMemorySeed, KodaXMessage } from '@kodax-ai/agent';

export interface ClientCompactSessionResult {
  readonly compacted: boolean;
  readonly tokensBefore: number;
  readonly tokensAfter: number;
  /** Host-committed context, or the unchanged context for a no-op. */
  readonly messages: KodaXMessage[];
  readonly report?: CompactionReport;
  readonly memorySeed?: KodaXCompactMemorySeed;
  /** A no-op or failure explanation; a lost reply never implies success. */
  readonly reason?: string;
}

export interface ClientCommandInput {
  readonly sessionId: string;
  readonly inputId: string;
  readonly name: string;
  readonly args?: readonly string[];
}

export type ClientCommandResult =
  | { readonly kind: 'completed'; readonly success: boolean; readonly message?: string }
  | { readonly kind: 'started'; readonly runId: string; readonly message?: string };

export interface ClientReviewInput {
  readonly sessionId: string;
  readonly inputId: string;
  readonly args?: readonly string[];
}

export interface ClientReviewService {
  start(input: ClientReviewInput): Promise<ClientCommandResult>;
}

export interface ClientCommandService {
  /** Plain editable text only. Reading or cancelling a draft has no execution effects. */
  readPrompt(input: Omit<ClientCommandInput, 'inputId'>): Promise<{ readonly title: string; readonly text: string } | null>;
  /**
   * Execute an existing registered command. Sent again under the same
   * `inputId`, it is answered with the Run it started. A command the Host
   * finished itself is answered again only while that Host process lives, so
   * a lost reply is not replayed automatically.
   */
  execute(input: ClientCommandInput): Promise<ClientCommandResult>;
}

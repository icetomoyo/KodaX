import type { Agent } from '@kodax-ai/agent';

export interface ConstructedAgentToolPolicy {
  readonly declaredTools: boolean;
  readonly effectiveToolNames: readonly string[];
}

export type ConstructedAgentSource =
  | 'built-in'
  | 'extension'
  | 'markdown:user'
  | 'markdown:project'
  | 'constructed:cli'
  | 'constructed:llm';

export interface ConstructedAgentEntry {
  readonly agent: Agent;
  readonly source: ConstructedAgentSource | undefined;
  readonly toolPolicy?: ConstructedAgentToolPolicy;
}

export interface KodaXAgentScope {
  readonly kind: 'constructed-agent-scope';
  readonly id: string;
  readonly disposed: boolean;
  resolve(name: string): ConstructedAgentEntry | undefined;
  list(): readonly ConstructedAgentEntry[];
  dispose(): void;
}

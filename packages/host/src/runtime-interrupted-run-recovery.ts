import type { KodaXMessage, KodaXSessionData } from '@kodax-ai/agent';
import { getSessionLineagePath } from '@kodax-ai/agent';
import type { KodaXInterruptedRunEvidence, KodaXInterruptedRunOperation } from '@kodax-ai/coding';
import type { ClientToolExecutionFact } from '@kodax-ai/coding/client-contract';
import { withoutInternalToolRecords } from './client-canonical-tools.js';

export interface InterruptedRunCandidate {
  readonly runId: string;
  readonly sessionId: string;
  readonly turnId?: string;
  readonly productInput?: { readonly inputId: string };
  readonly sessionOrder?: number;
  readonly terminal?: { readonly kind: string; readonly code: string };
}

export function selectInterruptedRunCandidates<T extends InterruptedRunCandidate>(
  runs: Iterable<T>, current: { readonly runId: string; readonly sessionId: string },
): Array<T & { readonly terminal: NonNullable<T['terminal']> }> {
  return [...runs].filter((run): run is T & { readonly terminal: NonNullable<T['terminal']> } =>
    run.sessionId === current.sessionId && run.runId !== current.runId
    && run.terminal !== undefined && run.terminal.kind !== 'completed')
    .sort((left, right) => (left.sessionOrder ?? 0) - (right.sessionOrder ?? 0)).slice(-5);
}

function bound(text: string): string {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? '';
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`;
}

function target(preview: string | undefined): string | undefined {
  if (!preview) return undefined;
  try {
    const input: unknown = JSON.parse(preview);
    if (typeof input === 'object' && input !== null && !Array.isArray(input)) {
      const fields = input as Record<string, unknown>;
      for (const key of ['path', 'file_path', 'command', 'url', 'query', 'pattern']) {
        if (typeof fields[key] === 'string') return bound(fields[key]);
      }
      if (Object.keys(fields).length === 0) return undefined;
    }
  } catch {
    // Legacy previews are display strings rather than serialized tool inputs.
  }
  return bound(preview);
}

function factBelongsToRun(fact: ClientToolExecutionFact, runId: string): boolean {
  if (fact.target.kind === 'run') return fact.target.runId === runId;
  if (fact.target.kind === 'actor_turn') return fact.target.parentRunId === runId;
  return false;
}

function collectToolInputTargets(messages: readonly KodaXMessage[]): Map<string, string> {
  const targets = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block.type !== 'tool_use' || !block.id) continue;
      const resolved = target(JSON.stringify(block.input));
      if (resolved !== undefined) targets.set(block.id, resolved);
    }
  }
  return targets;
}

/** Read only saved Session facts (checkpoint + synchronous execution-facts WAL). Telemetry and Stop receipts cannot prove tool effects. */
export function deriveInterruptedRunEvidence(
  data: KodaXSessionData,
  run: InterruptedRunCandidate & { readonly terminal: NonNullable<InterruptedRunCandidate['terminal']> },
  toolFacts?: readonly ClientToolExecutionFact[],
): KodaXInterruptedRunEvidence | undefined {
  const messages = data.lineage ? getSessionLineagePath(data.lineage).flatMap(entry =>
    entry.type === 'message' ? [entry.message] : []) : data.messages;
  const inputId = run.productInput?.inputId;
  const active = inputId ? messages.some(message => message._synthetic !== true && message.inputId === inputId)
    : run.turnId !== undefined && messages.some(message => message._synthetic !== true && message.turnId === run.turnId);
  if (!active) return undefined;
  const committed = new Set(messages.flatMap(message => message.outputId ? [message.outputId] : []));
  const operations: KodaXInterruptedRunOperation[] = [];
  const replies: NonNullable<KodaXInterruptedRunEvidence['replies']>[number][] = [];
  for (const item of withoutInternalToolRecords(data.uiHistory ?? [], messages)) {
    if (item.sourceRunId !== run.runId) continue;
    if (item.afterInputId && !messages.some(message => message.inputId === item.afterInputId && message._synthetic !== true)) continue;
    const turnId = item.sourceTurnId ?? run.turnId;
    if (item.type === 'tool_group') {
      for (const tool of item.tools) {
        if (!tool.executionBegan && !tool.resultRecorded) continue;
        operations.push({ toolUseId: tool.id, turnId, assistantOutputId: tool.assistantOutputId, name: tool.name, target: target(tool.preview),
          ...(tool.resultRecorded ? { result: bound(tool.output ?? tool.error ?? '') || '(empty result)' } : {}) });
      }
    } else if (item.type === 'assistant' && item.outputId && !committed.has(item.outputId) && item.text.trim()) {
      const text = item.text.trim();
      replies.push({ turnId, outputId: item.outputId, text: text.slice(-1_200), truncated: text.length > 1_200 });
    }
  }
  if (toolFacts && toolFacts.length > 0) {
    const seenToolIds = new Set(operations.map(operation => operation.toolUseId));
    const eligibleFacts = toolFacts.filter((fact) => {
      if (!factBelongsToRun(fact, run.runId)) return false;
      if (fact.state === 'prepared' || fact.state === 'not_executed') return false;
      if (seenToolIds.has(fact.toolId)) return false;
      seenToolIds.add(fact.toolId);
      return true;
    });
    if (eligibleFacts.length > 0) {
      const turnTargetByCallId = run.turnId !== undefined
        ? collectToolInputTargets(messages.filter(message => message.turnId === run.turnId))
        : new Map<string, string>();
      const inputTargetByCallId = collectToolInputTargets(messages);
      for (const fact of eligibleFacts) {
        const factTurnId = fact.target.kind === 'actor_turn' ? fact.target.turnId : run.turnId;
        const resolvedTarget = turnTargetByCallId.get(fact.toolId) ?? inputTargetByCallId.get(fact.toolId);
        operations.push({
          toolUseId: fact.toolId,
          ...(factTurnId !== undefined ? { turnId: factTurnId } : {}),
          name: fact.name,
          ...(resolvedTarget !== undefined ? { target: resolvedTarget } : {}),
        });
      }
    }
  }
  if (!operations.length && !replies.length) return undefined;
  return { runId: run.runId, inputId, turnId: run.turnId, terminalCode: run.terminal.code, operations, replies: replies.slice(-6) };
}

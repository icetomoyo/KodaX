import type { KodaXToolExecutionContext } from '../types.js';

class Slots {
  private readonly waiting = new Set<() => void>();
  constructor(private available: number) {}

  async use<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    if (this.available) this.available--;
    else await new Promise<void>((resolve, reject) => {
      const enter = () => {
        signal.removeEventListener('abort', cancel);
        this.waiting.delete(enter);
        resolve();
      };
      const cancel = () => { this.waiting.delete(enter); reject(signal.reason); };
      this.waiting.add(enter);
      signal.addEventListener('abort', cancel, { once: true });
    });
    try { signal.throwIfAborted(); return await work(); }
    finally {
      const next = this.waiting.values().next().value;
      if (next) next();
      else this.available++;
    }
  }
}

const heavy = new Slots(2);
const sessions = new Map<string | object, { slots: Slots; references: number }>();
const filesystem = new Set(['grep', 'glob', 'code_search', 'changed_diff', 'changed_diff_bundle', 'read', 'edit', 'multi_edit']);

export async function withToolBudget<T>(
  ctx: KodaXToolExecutionContext, name: string, signal: AbortSignal, nested: boolean, work: () => Promise<T>,
): Promise<T> {
  // A container cannot hold the last slot while awaiting its own children.
  if (name === 'script_exec') return work();
  if (nested) return filesystem.has(name) ? heavy.use(signal, work) : work();
  const key = ctx.contextIdentitySessionId ?? ctx.sessionId ?? ctx.backups;
  const session = sessions.get(key) ?? { slots: new Slots(8), references: 0 };
  sessions.set(key, session);
  session.references++;
  try {
    return await session.slots.use(signal, () => filesystem.has(name) ? heavy.use(signal, work) : work());
  } finally {
    if (--session.references === 0) sessions.delete(key);
  }
}

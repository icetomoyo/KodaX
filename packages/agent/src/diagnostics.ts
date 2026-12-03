import { redactScopedProviderCredential } from '@kodax-ai/llm';

export type KodaXDiagnosticLevel = 'debug' | 'info' | 'warn' | 'error';

export interface KodaXDiagnostic {
  readonly source: string;
  readonly level: KodaXDiagnosticLevel;
  readonly message: string;
  readonly detail?: unknown;
}

export type KodaXDiagnosticSink = (diagnostic: KodaXDiagnostic) => void;

interface DiagnosticSinkRegistration {
  readonly id: symbol;
  readonly sink: KodaXDiagnosticSink | undefined;
  /** Also delivers to the sink beneath, instead of taking its place. */
  readonly passesOn: boolean;
}

const diagnosticSinks: DiagnosticSinkRegistration[] = [];

/** Routes diagnostics to `sink` in place of the sink active before, until the returned function is called. */
export function setKodaXDiagnosticSink(sink: KodaXDiagnosticSink | undefined): () => void {
  return registerSink(sink, false);
}

/**
 * Adds a sink on top of the active one; each diagnostic reaches both. For a
 * component, such as an in-process Host, whose embedder keeps its own sink.
 */
export function addKodaXDiagnosticSink(sink: KodaXDiagnosticSink): () => void {
  return registerSink(sink, true);
}

function registerSink(sink: KodaXDiagnosticSink | undefined, passesOn: boolean): () => void {
  const registration: DiagnosticSinkRegistration = {
    id: Symbol('kodax-diagnostic-sink'),
    sink,
    passesOn,
  };
  diagnosticSinks.push(registration);
  let restored = false;
  return () => {
    if (restored) return;
    restored = true;
    const index = diagnosticSinks.findIndex((item) => item.id === registration.id);
    if (index >= 0) {
      diagnosticSinks.splice(index, 1);
    }
  };
}

export function emitKodaXDiagnostic(diagnostic: KodaXDiagnostic): void {
  const safeDiagnostic = redactScopedProviderCredential(diagnostic);
  let delivered = false;
  for (let index = diagnosticSinks.length - 1; index >= 0; index -= 1) {
    const { sink, passesOn } = diagnosticSinks[index]!;
    if (sink) {
      delivered = true;
      try {
        sink(safeDiagnostic);
      } catch {
        // Diagnostics must never affect the primary runtime path.
      }
    }
    if (!passesOn) break;
  }
  if (delivered) return;

  if (process.env.KODAX_DIAGNOSTICS_STDERR !== '1') {
    return;
  }

  try {
    process.stderr.write(`${formatKodaXDiagnostic(safeDiagnostic)}\n`);
  } catch {
    // No fallback diagnostic sink is available here.
  }
}

export function formatKodaXDiagnostic(diagnostic: KodaXDiagnostic): string {
  const safeDiagnostic = redactScopedProviderCredential(diagnostic);
  const detail = formatDiagnosticDetail(safeDiagnostic.detail);
  return `[${safeDiagnostic.source}] ${safeDiagnostic.level}: ${safeDiagnostic.message}${detail ? ` ${detail}` : ''}`;
}

function formatDiagnosticDetail(detail: unknown): string {
  if (detail === undefined) {
    return '';
  }
  if (detail instanceof Error) {
    return detail.stack ?? detail.message;
  }
  if (typeof detail === 'string') {
    return detail;
  }
  try {
    return JSON.stringify(detail);
  } catch {
    return String(detail);
  }
}

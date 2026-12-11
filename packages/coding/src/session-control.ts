import type {
  KodaXOptions,
  KodaXReasoningMode,
  KodaXSessionControl,
  KodaXSessionMutators,
} from './types.js';

export class SessionControlImpl implements KodaXSessionControl, KodaXSessionMutators {
  private mutators: KodaXSessionMutators | null = null;

  private providerValue: string | undefined;
  private modelValue: string | undefined;
  private reasoningValue: KodaXReasoningMode | undefined;
  private reasoningOptions: Pick<KodaXOptions, 'effort' | 'thinking'> | undefined;

  // Set-vs-not-yet-set flags — needed so an explicit `setModel(undefined)`
  // (clear override) can be distinguished from a never-touched field.
  private hasPendingProvider = false;
  private hasPendingModel = false;
  private hasPendingReasoning = false;

  /**
   * Initialise the requested-value mirror from the constructor options.
   * Does NOT push these into the substrate — the substrate already has
   * them via the regular options pipeline. Used to populate the
   * `currentProvider` / `currentModel` / `currentReasoning` getters.
   */
  seed(input: {
    provider?: string;
    model?: string;
    reasoning?: KodaXReasoningMode;
  }): void {
    this.providerValue = input.provider;
    this.modelValue = input.model;
    this.reasoningValue = input.reasoning;
  }

  setProvider(name: string): void {
    this.providerValue = name;
    if (this.mutators) {
      this.mutators.setProvider(name);
    } else {
      this.hasPendingProvider = true;
    }
  }

  setModel(model: string | undefined): void {
    this.modelValue = model;
    if (this.mutators) {
      this.mutators.setModel(model);
    } else {
      this.hasPendingModel = true;
    }
  }

  setReasoning(
    mode: KodaXReasoningMode | undefined,
    options?: Pick<KodaXOptions, 'effort' | 'thinking'>,
  ): void {
    this.reasoningValue = mode;
    this.reasoningOptions = options === undefined ? undefined : { ...options };
    if (this.mutators) {
      this.mutators.setReasoning(mode, this.reasoningOptions);
    } else {
      this.hasPendingReasoning = true;
    }
  }

  getProvider(): string {
    return this.providerValue ?? '';
  }

  getModel(): string | undefined {
    return this.modelValue;
  }

  getReasoning(): KodaXReasoningMode | undefined {
    return this.reasoningValue;
  }

  isAttached(): boolean {
    return this.mutators !== null;
  }

  _attach(mutators: KodaXSessionMutators): void {
    if (this.mutators) {
      // Substrate called us twice — shouldn't happen, but be defensive.
      // Replace silently; the last mutators win.
    }
    this.mutators = mutators;
    if (this.hasPendingProvider && this.providerValue !== undefined) {
      mutators.setProvider(this.providerValue);
    }
    if (this.hasPendingModel) {
      mutators.setModel(this.modelValue);
    }
    if (this.hasPendingReasoning) {
      mutators.setReasoning(this.reasoningValue, this.reasoningOptions);
    }
    this.hasPendingProvider = false;
    this.hasPendingModel = false;
    this.hasPendingReasoning = false;
  }
}

/**
 * Public-friendly factory for {@link KodaXSessionControl}. Callers that
 * want the mid-run mutation surface WITHOUT the `startKodaX` wrapper
 * (e.g. building their own abort + lifecycle) can instantiate this and
 * pass it as `KodaXOptions.sessionControl`.
 */
export function createSessionControl(): KodaXSessionControl & KodaXSessionMutators {
  return new SessionControlImpl();
}

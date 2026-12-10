/** Internal core fixture. Product/packaging tests must import the public SDK instead. */
export * from '@kodax-ai/host/internal/embedded-runtime';
import {
  createKodaXHostRuntime,
  type CreateKodaXHostRuntimeOptions,
  type KodaXRuntime,
} from '@kodax-ai/host/internal/embedded-runtime';

export function createKodaXRuntime(options: CreateKodaXHostRuntimeOptions = {}): Promise<KodaXRuntime> {
  return createKodaXHostRuntime(options);
}

/** Internal core fixture. Product/packaging tests must import the public SDK instead. */
export * from '../src/sdk-runtime.js';
import {
  createKodaXHostRuntime,
  type CreateKodaXHostRuntimeOptions,
  type KodaXRuntime,
} from '../src/sdk-runtime.js';

export function createKodaXRuntime(options: CreateKodaXHostRuntimeOptions = {}): Promise<KodaXRuntime> {
  return createKodaXHostRuntime(options);
}

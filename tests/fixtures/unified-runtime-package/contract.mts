import { ensureKodaXHostClient } from '@kodax-ai/kodax/client';
import { createKodaXHost } from '@kodax-ai/kodax/runtime';
import { getKodaXRuntimeOwnerState } from '@kodax-ai/kodax';

void ensureKodaXHostClient;
void createKodaXHost;
void getKodaXRuntimeOwnerState;

// @ts-expect-error v1 createKodaXRuntime was removed in FEATURE_314 T15.
import { createKodaXRuntime } from '@kodax-ai/kodax/runtime';
// @ts-expect-error v1 ensureKodaXRuntime was removed in FEATURE_314 T15.
import { ensureKodaXRuntime } from '@kodax-ai/kodax/runtime';
// @ts-expect-error v1 connectKodaXRuntime was removed in FEATURE_314 T15.
import { connectKodaXRuntime } from '@kodax-ai/kodax/runtime';
// @ts-expect-error v1 createKodaXRuntime was removed from root entry in FEATURE_314 T15.
import { createKodaXRuntime as createFromRoot } from '@kodax-ai/kodax';
// @ts-expect-error The engine catalog service is internal.
import type { RuntimeCatalogService } from '@kodax-ai/kodax/runtime';
// @ts-expect-error The engine's binding resolver is internal.
import type { RuntimeExecutionBindingResolver } from '@kodax-ai/kodax/runtime';
// @ts-expect-error The internal owner constructor is not publicly exported.
import { createKodaXHostRuntime } from '@kodax-ai/kodax/runtime';
// @ts-expect-error Inline rollback is not publicly exported.
import { acquireKodaXInlineOwner } from '@kodax-ai/kodax';
void [createKodaXRuntime, ensureKodaXRuntime, connectKodaXRuntime, createFromRoot, createKodaXHostRuntime, acquireKodaXInlineOwner];

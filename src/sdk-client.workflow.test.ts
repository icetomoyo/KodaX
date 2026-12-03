import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { createKodaXRuntime } from "../tests/runtime-fixture.js";

const MANIFEST = {
  name: 'invalid-script-wf',
  description: 'A workflow whose script does not parse',
  phases: ['investigate'],
  readOnly: true,
  maxAgents: 2,
  maxConcurrency: 1,
  patterns: ['fan-out-and-synthesize'],
};

// Two clients sharing workflow facts and control (start/list/get/pause/resume/stop,
// Session scoping, an unknown name) are covered over v2 by host-rpc.test.ts
// "v2 workflows served by the v1 implementation". What stays here is engine
// admission that no client path reaches on its own.
it('names a workflow start by input id only within a Session and settles a Run whose script fails validation', async () => {
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'kodax-product-workflow-'));
  const runtime = await createKodaXRuntime({ homeDir });
  try {
    await expect(runtime.workflows.start({
      projectRoot: homeDir, inputId: 'start-1', source: { kind: 'name', name: 'definitely-not-a-workflow' },
    })).rejects.toThrow('only within a Session');

    // Validation settles the admitted Run even when no Workflow manager starts.
    await expect(runtime.workflows.start({
      projectRoot: homeDir,
      provider: 'unavailable-workflow-fixture-provider',
      source: { kind: 'inline', manifest: MANIFEST, source: 'not valid JavaScript !!!' },
      settingsDefaults: 'product',
    })).rejects.toThrow();
    const runs = await runtime.runs.list();
    expect(runs.length).toBeGreaterThan(0);
    expect(runs.every(run => run.terminal !== undefined)).toBe(true);
    expect(await runtime.workflows.list({ activeOnly: true })).toEqual([]);
  } finally {
    await runtime.close();
    await rm(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}, 90_000);

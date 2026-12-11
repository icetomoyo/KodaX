import path from 'path';
import { availableParallelism } from 'node:os';
import { defineConfig, type Plugin } from 'vitest/config';

import { DEFAULT_TEST_FILES, INTEGRATION_TEST_FILES } from './tests/config/vitest.test-tiers.js';

const resolveFromRoot = (...segments: string[]): string =>
  path.resolve(__dirname, ...segments);

const isCoverageRun = process.argv.some((arg) => arg === '--coverage' || arg.startsWith('--coverage='));

function stripShebang(): Plugin {
  return {
    name: 'strip-shebang',
    transform(code, id) {
      if (id.endsWith('.js') && code.startsWith('#!')) {
        return { code: code.replace(/^#![^\n]*\n/, ''), map: null };
      }
    },
  };
}

interface TestSuiteOptions {
  include?: string[];
  exclude?: string[];
}

export function createVitestConfig(options: TestSuiteOptions = {}) {
  return defineConfig({
    plugins: [stripShebang()],
    resolve: {
      // Every workspace package gets a src-level alias so test runs are
      // build-independent (see packages/repl/vitest.config.ts for the
      // full rationale). Subpath aliases must come before package-root
      // aliases (Vite prefix-match order).
      alias: {
        '@kodax-ai/host/internal': resolveFromRoot('packages', 'host', 'src'),
        '@kodax-ai/host/host-protocol': resolveFromRoot('packages', 'host', 'src', 'host-protocol', 'codec.ts'),
        '@kodax-ai/host/host-client': resolveFromRoot('packages', 'host', 'src', 'host-protocol', 'host-client.ts'),
        '@kodax-ai/host/headless': resolveFromRoot('packages', 'host', 'src', 'headless.ts'),
        '@kodax-ai/host': resolveFromRoot('packages', 'host', 'src', 'kodax-host.ts'),
        '@kodax-ai/kodax/media': resolveFromRoot('src', 'sdk-media.ts'),
        '@kodax-ai/kodax/session': resolveFromRoot('src', 'sdk-session.ts'),
        '@kodax-ai/kodax/runtime': resolveFromRoot('src', 'sdk-runtime-public.ts'),
        '@kodax-ai/kodax/client': resolveFromRoot('src', 'sdk-client.ts'),
        '@kodax-ai/coding/client-contract': resolveFromRoot('packages', 'coding', 'src', 'client-contract.ts'),
        '@kodax-ai/agent/media': resolveFromRoot('packages', 'agent', 'src', 'media', 'index.ts'),
        '@kodax-ai/coding/media': resolveFromRoot('packages', 'coding', 'src', 'media', 'index.ts'),
        '@kodax-ai/coding/visual-environment': resolveFromRoot('packages', 'coding', 'src', 'media', 'visual-environment.ts'),
        '@kodax-ai/agent/capabilities/skills/shared/yaml': resolveFromRoot('packages', 'agent', 'src', 'capabilities', 'skills', 'shared', 'yaml.ts'),
        '@kodax-ai/agent/messaging/queue': resolveFromRoot('packages', 'agent', 'src', 'messaging', 'queue.ts'),
        '@kodax-ai/agent/runtime/macos-git': resolveFromRoot('packages', 'agent', 'src', 'runtime', 'macos-git.ts'),
        '@kodax-ai/agent/runtime/agent-home': resolveFromRoot('packages', 'agent', 'src', 'runtime', 'agent-home.ts'),
        // FEATURE_217: value-imported subpath — MUST precede the root alias
        // so the prefix-ordered matcher does not shadow it (unlike the
        // type-only subpaths below, which are erased at runtime).
        '@kodax-ai/agent/workflow': resolveFromRoot('packages', 'agent', 'src', 'workflow', 'index.ts'),
        '@kodax-ai/agent/session-lineage': resolveFromRoot('packages', 'agent', 'src', 'session-lineage', 'index.ts'),
        '@kodax-ai/agent/capabilities/skills': resolveFromRoot('packages', 'agent', 'src', 'capabilities', 'skills', 'index.ts'),
        '@kodax-ai/agent/tracing': resolveFromRoot('packages', 'agent', 'src', 'tracing', 'index.ts'),
        '@kodax-ai/agent': resolveFromRoot('packages', 'agent', 'src', 'index.ts'),
        '@kodax-ai/llm/errors': resolveFromRoot('packages', 'llm', 'src', 'errors.ts'),
        '@kodax-ai/llm/process-tree-core': resolveFromRoot('packages', 'llm', 'src', 'process-tree-core.ts'),
        '@kodax-ai/llm': resolveFromRoot('packages', 'llm', 'src', 'index.ts'),
        '@kodax-ai/coding': resolveFromRoot('packages', 'coding', 'src', 'index.ts'),
        '@kodax-ai/repl/cli-resume': resolveFromRoot('packages', 'repl', 'src', 'cli-resume.ts'),
        '@kodax-ai/repl/headless': resolveFromRoot('packages', 'repl', 'src', 'headless.ts'),
        '@kodax-ai/repl': resolveFromRoot('packages', 'repl', 'src', 'index.ts'),
      },
    },
    test: {
      globals: true,
      environment: 'node',
      // Raised from vitest's 5s default: many fs-heavy tests already
      // set local 15_000/30_000 timeouts, i.e. 5s stopped fitting this suite's
      // scale (>800 files run in parallel). Under that contention an otherwise-
      // fast fs test can occasionally cross the ceiling and false-fail — which
      // file gets squeezed varies run-to-run. 15s still let the session-storage /
      // selection fs suites flake on a busy Windows box (they pass in isolation
      // in <3s but were squeezed past 15s under full-suite load), so the ceiling
      // is 30s. Passing tests don't get slower; a real deadlock still fails.
      testTimeout: 30_000,
      hookTimeout: 30_000,
      // vitest's 1s expect.poll default is far below how late cross-process
      // Host/UI projections settle on slow serial Windows runners; 110 polls
      // had already been hand-raised to 4-20s. Unbounded ones still flaked
      // (Issues 387/388). A poll returns as soon as it matches, so passing
      // tests don't get slower; explicit per-poll timeouts still win.
      expect: { poll: { timeout: 10_000 } },
      // The suite mixes worker RPC with filesystem-heavy tests and real child
      // processes. On high-core Windows hosts, even eight workers can starve
      // daemon startup/shutdown long enough to create false failures; four keeps
      // the process-level smoke tests inside their real production deadlines.
      // Linux CI retains eight workers, while coverage remains capped at four.
      maxWorkers: Math.min(isCoverageRun || process.platform === 'win32' ? 4 : 8, availableParallelism()),
      // FEATURE_159 (v0.7.40) — global MessageQueue singleton reset before
      // each test. See `tests/config/vitest.setup.queue.ts` for the rationale.
      setupFiles: [resolveFromRoot('tests', 'config', 'vitest.setup.queue.ts')],
      include: options.include ?? DEFAULT_TEST_FILES,
      exclude: options.exclude ?? INTEGRATION_TEST_FILES,
    },
  });
}

export default createVitestConfig();

import path from 'path';
import { defineConfig, type Plugin } from 'vitest/config';

const resolveFromRoot = (...segments: string[]): string =>
  path.resolve(__dirname, '..', '..', ...segments);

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

/**
 * Eval-only vitest config.
 *
 * `.eval.ts` files opt INTO manual runs — they may call real LLM APIs,
 * cost money, or be slow. They are NOT included in the default `npm test`
 * runner (see the root `vitest.config.ts`).
 *
 * Run all evals:           npm run test:eval
 * Run one eval file:       npx vitest run -c tests/config/vitest.eval.config.ts tests/identity-roundtrip.eval.ts
 */
export default defineConfig({
  plugins: [stripShebang()],
  resolve: {
    // Subpath aliases must precede their package-root aliases (prefix match).
    alias: {
      '@kodax-ai/host/internal': resolveFromRoot('packages', 'host', 'src'),
      '@kodax-ai/host/headless': resolveFromRoot('packages', 'host', 'src', 'headless.ts'),
      '@kodax-ai/kodax/media': resolveFromRoot('src', 'sdk-media.ts'),
      '@kodax-ai/kodax/session': resolveFromRoot('src', 'sdk-session.ts'),
      '@kodax-ai/kodax/runtime': resolveFromRoot('src', 'sdk-runtime.ts'),
      '@kodax-ai/kodax/client': resolveFromRoot('src', 'sdk-client.ts'),
      '@kodax-ai/coding/client-contract': resolveFromRoot('packages', 'coding', 'src', 'client-contract.ts'),
      '@kodax-ai/coding/media': resolveFromRoot('packages', 'coding', 'src', 'media', 'index.ts'),
      '@kodax-ai/coding/visual-environment': resolveFromRoot('packages', 'coding', 'src', 'media', 'visual-environment.ts'),
      '@kodax-ai/agent/capabilities/skills/shared/yaml': resolveFromRoot('packages', 'agent', 'src', 'capabilities', 'skills', 'shared', 'yaml.ts'),
      '@kodax-ai/agent/messaging/queue': resolveFromRoot('packages', 'agent', 'src', 'messaging', 'queue.ts'),
      '@kodax-ai/agent/runtime/macos-git': resolveFromRoot('packages', 'agent', 'src', 'runtime', 'macos-git.ts'),
      '@kodax-ai/agent/runtime/agent-home': resolveFromRoot('packages', 'agent', 'src', 'runtime', 'agent-home.ts'),
      '@kodax-ai/agent/workflow': resolveFromRoot('packages', 'agent', 'src', 'workflow', 'index.ts'),
      '@kodax-ai/repl/cli-resume': resolveFromRoot('packages', 'repl', 'src', 'cli-resume.ts'),
      '@kodax-ai/repl/headless': resolveFromRoot('packages', 'repl', 'src', 'headless.ts'),
      '@kodax-ai/llm/errors': resolveFromRoot('packages', 'llm', 'src', 'errors.ts'),
      '@kodax-ai/llm/process-tree-core': resolveFromRoot('packages', 'llm', 'src', 'process-tree-core.ts'),
      '@kodax-ai/llm': resolveFromRoot('packages', 'llm', 'src', 'index.ts'),
      '@kodax-ai/agent/session-lineage': resolveFromRoot('packages', 'agent', 'src', 'session-lineage', 'index.ts'),
      '@kodax-ai/agent/capabilities/skills': resolveFromRoot('packages', 'agent', 'src', 'capabilities', 'skills', 'index.ts'),
      '@kodax-ai/agent/tracing': resolveFromRoot('packages', 'agent', 'src', 'tracing', 'index.ts'),
      '@kodax-ai/agent/media': resolveFromRoot('packages', 'agent', 'src', 'media', 'index.ts'),
      '@kodax-ai/agent': resolveFromRoot('packages', 'agent', 'src', 'index.ts'),
      '@kodax-ai/coding': resolveFromRoot('packages', 'coding', 'src', 'index.ts'),
      '@kodax-ai/repl': resolveFromRoot('packages', 'repl', 'src', 'index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    include: ['tests/**/*.eval.ts'],
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 60_000,
  },
});

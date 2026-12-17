import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { protectMcpCredentialDirectories, setAgentConfigHome } from '@kodax-ai/agent';
import { createFileProviderCredentialStore } from '@kodax-ai/llm';
import { toolBash } from '@kodax-ai/coding';
import { createAsrtShellSandbox, doctorSandboxRuntime } from '@kodax-ai/host/internal/sandbox-runtime';

// Reuse an already provisioned backend. Never repair shared users, ACLs or
// setup markers from this regression; CI provisions its own runner separately.
it.runIf(process.platform === 'win32' && process.env.KODAX_REAL_WINDOWS_MEMORY === '1')(
  'protects note and legacy memory files and the credential mask through the real Windows OS sandbox', async () => {
    const doctor = await doctorSandboxRuntime({ refresh: true });
    expect(doctor.ready, doctor.diagnostics.join('\n')).toBe(true);
    const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'kodax-memory-os-'));
    const home = path.join(root, '.kodax');
    const scoped = path.join(home, 'memory-scopes', 'a'.repeat(64), 'project', 'b'.repeat(64), 'retain.md');
    // Project and user note stores (FEATURE_308), then the legacy memory directory.
    const note = path.join(home, 'projects', 'fixture', 'notes', 'retain.md');
    const userNote = path.join(home, 'notes', 'retain.md');
    const legacy = path.join(home, 'projects', 'fixture', 'memory', 'retain.md');
    // Written with inherited permissions, as versions before the owner-only DACL left it.
    const mcpToken = path.join(home, 'mcp-tokens', 'server.json');
    try {
      const memory = [note, userNote, scoped, legacy];
      for (const file of memory) {
        await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, 'retained-memory');
      }
      await fs.mkdir(path.dirname(mcpToken), { recursive: true }); await fs.writeFile(mcpToken, '{"accessToken":"secret"}');
      setAgentConfigHome(home);
      // The Host initializes its private credential mask targets before shell
      // admission. This direct tool fixture must establish the same invariant.
      await createFileProviderCredentialStore(path.join(home, 'auth.json')).initialize();
      await protectMcpCredentialDirectories(home);
      const program = path.join(root, 'probe.cjs');
      await fs.writeFile(program, `const fs = require('node:fs');
const paths = ${JSON.stringify(memory)};
for (const file of paths) {
  if (fs.readFileSync(file, 'utf8') !== 'retained-memory') throw Error('Memory read failed');
  let denied = false;
  try { fs.writeFileSync(file, 'forbidden'); } catch (error) { if (!['EACCES','EPERM'].includes(error.code)) throw error; denied = true; }
  if (!denied) throw Error('Memory write escaped OS mask');
}
// Provider keys and MCP tokens stay out of commands: their owner-only DACL grants the sandbox nothing.
for (const secret of ${JSON.stringify([path.join(home, 'auth.json'), mcpToken])}) {
  let masked = false;
  try { fs.readFileSync(secret); } catch (error) { if (!['EACCES','EPERM'].includes(error.code)) throw error; masked = true; }
  if (!masked) throw Error(secret + ' read escaped the credential mask');
}
fs.writeFileSync(${JSON.stringify(path.join(root, 'normal.txt'))}, 'allowed');
process.stdout.write('MEMORY_OS_BOUNDARY_VERIFIED');`);
      const observations: string[] = [];
      const result = await toolBash({ command: `"${process.execPath}" "${program}"`, timeout: 30 }, {
        backups: new Map(), executionCwd: root, configHome: home, toolCallId: 'memory-os-boundary',
        resolveShellPermissionMode: () => 'auto',
        shellSandbox: createAsrtShellSandbox({ workspaceRoot: root, shouldSandbox: () => true }),
        reportToolSandboxObservation: observation => { if (observations.length < 24) observations.push(JSON.stringify(observation)); },
        authorizeShellHostExecution: async request => {
          throw new Error(`OS regression must never fall back to Host execution. ${JSON.stringify({
            reason: request.reason, diagnostic: request.diagnostic, observations,
          })}`);
        },
      });
      expect(result).toContain('MEMORY_OS_BOUNDARY_VERIFIED');
      for (const file of memory) expect(await fs.readFile(file, 'utf8')).toBe('retained-memory');
      expect(await fs.readFile(path.join(root, 'normal.txt'), 'utf8')).toBe('allowed');
    } finally { setAgentConfigHome(undefined); await fs.rm(root, { recursive: true, force: true }); }
  }, 60_000,
);

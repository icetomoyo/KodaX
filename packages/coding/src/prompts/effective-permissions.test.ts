import { describe, expect, it } from 'vitest';
import { withEffectivePermissionContext } from './effective-permissions.js';

describe('effective task permission context', () => {
  it('shows the read-only task ceiling instead of unrestricted host mutation teaching', () => {
    const text = withEffectivePermissionContext('Specialist review instructions', {
      resolveShellPermissionMode: () => 'full-access',
      permissionIntent: { readOnly: true },
    });
    expect(text).toContain('Specialist review instructions');
    expect(text).toContain('Current permission mode: full-access');
    expect(text).toContain('Current task scope: read-only');
    expect(text).toContain('does not authorize mutation or writable delegation');
    expect(text).not.toContain('Ordinary local text targets may be outside the workspace');
    expect(text).not.toContain('Shell runs on the host without a sandbox');
  });

  it('does not require a host-mode resolver to disclose a known read-only scope', () => {
    const text = withEffectivePermissionContext('SDK instructions', { permissionIntent: { readOnly: true } });
    expect(text).toContain('Current task scope: read-only');
    expect(text).not.toContain('Current permission mode:');
  });

  it('retains normal host guidance and refreshes task scope on the next request', () => {
    const permissionIntent = { readOnly: true };
    const context = { resolveShellPermissionMode: () => 'full-access' as const, permissionIntent };
    expect(withEffectivePermissionContext('Base', context)).toContain('Current task scope: read-only');
    permissionIntent.readOnly = false;
    const text = withEffectivePermissionContext('Base', context);
    expect(text).not.toContain('Current task scope: read-only');
    expect(text).toContain('Shell runs on the host without a sandbox');
    expect(text).toContain('first waits for the user to approve it');
    expect(withEffectivePermissionContext('Base', undefined)).toBe('Base');
  });

  it('keeps full local FS/shell permission wording when FS-write or shell tools are present (Branch A)', () => {
    const context = { resolveShellPermissionMode: () => 'full-access' as const };
    for (const tools of [
      [{ name: 'write', sideEffect: 'mutates-fs' as const }],
      [{ name: 'edit', sideEffect: 'mutates-fs' as const }],
      [{ name: 'bash', sideEffect: 'mutates-shell' as const }],
    ]) {
      const text = withEffectivePermissionContext('Base', context, tools);
      expect(text).toContain('## Effective permissions (host authority)');
      expect(text).toContain('Shell runs on the host without a sandbox');
      expect(text).toContain('Deleting the project');
      expect(text).toContain('config.json contains defaults');
      expect(text).toContain('respect tool refusals');
    }

    const acceptEdits = withEffectivePermissionContext(
      'Base',
      { resolveShellPermissionMode: () => 'accept-edits' as const },
      [{ name: 'edit', sideEffect: 'mutates-fs' as const }],
    );
    expect(acceptEdits).toContain('Text edits use host write roots');
  });

  it('emits compact host authority without local FS/shell wording when non-readonly custom tools or readOnly scope are present (Branch B)', () => {
    const modes = ['plan', 'accept-edits', 'auto', 'full-access'] as const;
    for (const mode of modes) {
      for (const tools of [
        [{ name: 'billing_refund', sideEffect: 'mutates-network' as const }],
        [{ name: 'update_ticket', sideEffect: 'mutates-state' as const }],
        [{ name: 'fetch_status', sideEffect: 'reads-network' as const }],
        // Missing sideEffect (or bare script_exec without host shell/FS-write leaves)
        // is treated conservatively as non-readonly (fail-closed) without claiming host shell.
        [{ name: 'unknown_custom_tool' }],
        [{ name: 'script_exec' }],
      ]) {
        const text = withEffectivePermissionContext(
          'Base',
          { resolveShellPermissionMode: () => mode },
          tools,
        );
        expect(text).toContain('## Effective permissions (host authority)');
        expect(text).toContain(`Current permission mode: ${mode}`);
        expect(text).toContain('This live host context is authoritative for this request.');
        expect(text).toContain('This description does not itself authorize an operation; respect tool refusals.');
        expect(text).not.toContain('config.json contains defaults');
        expect(text).not.toContain('Text edits use host write roots');
        expect(text).not.toContain('Ordinary local text targets may be outside the workspace');
        expect(text).not.toContain('Shell runs on the host without a sandbox');
        expect(text).not.toContain('Deleting the project');
        expect(text).not.toContain('directory-wide grant');
      }
    }

    // Read-only task scope with only readonly tools (or empty tools) still keeps compact host authority.
    const readOnlyScoped = withEffectivePermissionContext(
      'Base',
      { resolveShellPermissionMode: () => 'full-access', permissionIntent: { readOnly: true } },
      [{ name: 'lookup_active_tab', sideEffect: 'readonly' }],
    );
    expect(readOnlyScoped).toContain('## Effective permissions (host authority)');
    expect(readOnlyScoped).toContain('Current task scope: read-only');
    expect(readOnlyScoped).toContain('respect tool refusals');
    expect(readOnlyScoped).not.toContain('Shell runs on the host without a sandbox');
  });

  it('omits the entire permission block when all available tools are readonly and task scope is not readOnly (Branch C)', () => {
    const context = { resolveShellPermissionMode: () => 'full-access' as const };
    expect(withEffectivePermissionContext('Base', context, [])).toBe('Base');
    expect(withEffectivePermissionContext(
      'Base',
      context,
      [
        { name: 'lookup_active_tab', sideEffect: 'readonly' },
        { name: 'read', sideEffect: 'readonly' },
      ],
    )).toBe('Base');
  });
});

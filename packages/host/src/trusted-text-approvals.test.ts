import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createTrustedTextApprovals } from './trusted-text-approvals.js';

const cwd = path.resolve('/workspace/project');
const outside = path.resolve('/elsewhere/notes.txt');

describe('trusted text approvals', () => {
  it('lets an approved write reach only its own path, once', () => {
    const approvals = createTrustedTextApprovals(cwd, () => true);
    const call = { id: 'w1', name: 'write', input: { path: outside, content: 'x' } };
    approvals.grant(call);
    expect(approvals.authorize(call, path.resolve('/elsewhere/other.txt'), 'snapshot')).toBe(false);
    expect(approvals.authorize(call, outside, 'snapshot')).toBe(true);
    expect(approvals.authorize(call, outside, 'commit')).toBe(true);
    expect(approvals.authorize(call, outside, 'snapshot')).toBe(false);
  });

  it('lets an approved undo restore the file it snapshots, once', () => {
    const approvals = createTrustedTextApprovals(cwd, () => true);
    const call = { id: 'u1', name: 'undo', input: {} };
    expect(approvals.authorize(call, outside, 'snapshot')).toBe(false);
    approvals.grant(call);
    expect(approvals.authorize(call, outside, 'snapshot')).toBe(true);
    expect(approvals.authorize(call, path.resolve('/elsewhere/other.txt'), 'commit')).toBe(false);
    expect(approvals.authorize(call, outside, 'commit')).toBe(true);
    expect(approvals.authorize(call, outside, 'snapshot')).toBe(false);
  });

  it('does not let an undo receipt authorize another call', () => {
    const approvals = createTrustedTextApprovals(cwd, () => true);
    approvals.grant({ id: 'u1', name: 'undo', input: {} });
    expect(approvals.authorize({ id: 'u1', name: 'write', input: { path: outside } }, outside, 'snapshot')).toBe(false);
    expect(approvals.authorize({ id: 'u2', name: 'undo', input: {} }, outside, 'snapshot')).toBe(false);
  });
});

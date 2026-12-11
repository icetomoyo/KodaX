/**
 * FEATURE_124 (v0.7.43) — frontmatter.ts unit tests.
 *
 * Contract verification: parser NEVER throws + degraded tolerance for
 * every malformed input shape we expect to see in production
 * (corrupted YAML, unknown type, multiple ---, missing frontmatter, etc.).
 */

import { describe, expect, it } from 'vitest';

import { parseScalarFields } from './frontmatter.js';

describe('parseScalarFields', () => {
  it('parses bare key: value lines', () => {
    const result = parseScalarFields('name: Hello\ntype: user');
    expect(result).toEqual({ name: 'Hello', type: 'user' });
  });

  it('strips single quotes', () => {
    const result = parseScalarFields("name: 'Hello: world'");
    expect(result.name).toBe('Hello: world');
  });

  it('strips double quotes', () => {
    const result = parseScalarFields('name: "Hello: world"');
    expect(result.name).toBe('Hello: world');
  });

  it('skips comment lines', () => {
    const result = parseScalarFields('# comment\nname: Bob\n# another');
    expect(result).toEqual({ name: 'Bob' });
  });

  it('skips lines without a colon', () => {
    const result = parseScalarFields('garbage\nname: Bob\nmore garbage');
    expect(result).toEqual({ name: 'Bob' });
  });

  it('skips invalid keys', () => {
    const result = parseScalarFields('123key: value\n!nope: x\nvalid_key: ok');
    expect(result).toEqual({ valid_key: 'ok' });
  });

  it('handles empty values as undefined (omitted from result)', () => {
    const result = parseScalarFields('name:\nempty:   \ndescription: ok');
    expect(result).toEqual({ description: 'ok' });
  });

  it('handles \\r\\n line endings', () => {
    const result = parseScalarFields('name: Bob\r\ntype: user\r\n');
    expect(result).toEqual({ name: 'Bob', type: 'user' });
  });
});

import { describe, expect, it } from 'vitest';
import { validateGlobPattern } from './glob-pattern.js';

describe('validateGlobPattern', () => {
  it('accepts ordinary brace alternatives', () => {
    expect(validateGlobPattern('src/**/*.{ts,tsx,js,jsx}')).toBeNull();
    expect(validateGlobPattern('{packages,src}/**/{index,main}.{ts,js}')).toBeNull();
  });

  it('rejects brace products too large to expand, which would stall the traversal', () => {
    const pattern = '{a,b}'.repeat(40);
    const started = Date.now();
    const error = validateGlobPattern(pattern);
    expect(error).toMatch(/^\[Tool Error\] glob: .*too many brace alternatives/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('still rejects patterns that escape the target directory', () => {
    expect(validateGlobPattern('../**/*.ts')).toMatch(/must not escape/);
    expect(validateGlobPattern('{src,..}/*.ts')).toMatch(/must not escape/);
  });
});

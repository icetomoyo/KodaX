/**
 * Orders two Semantic Versions: -1 when `left` is older, 1 when newer, 0 when
 * equal. Build metadata is ignored. `undefined` when either is not SemVer.
 */
export function compareSemanticVersions(left: string, right: string): -1 | 0 | 1 | undefined {
  const a = parseSemanticVersion(left);
  const b = parseSemanticVersion(right);
  if (a === undefined || b === undefined) return undefined;
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index]! < b.core[index]! ? -1 : 1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) {
    return a.prerelease.length === b.prerelease.length ? 0 : a.prerelease.length === 0 ? 1 : -1;
  }
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const leftPart = a.prerelease[index];
    const rightPart = b.prerelease[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (typeof leftPart === 'bigint' && typeof rightPart === 'string') return -1;
    if (typeof leftPart === 'string' && typeof rightPart === 'bigint') return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function parseSemanticVersion(value: string): {
  readonly core: readonly bigint[];
  readonly prerelease: readonly (bigint | string)[];
} | undefined {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  if (match === null) return undefined;
  const prerelease: (bigint | string)[] = [];
  for (const part of (match[4] ?? '').split('.').filter(Boolean)) {
    if (/^\d+$/.test(part)) {
      if (!/^(0|[1-9]\d*)$/.test(part)) return undefined;
      prerelease.push(BigInt(part));
    } else {
      prerelease.push(part);
    }
  }
  return { core: [BigInt(match[1]!), BigInt(match[2]!), BigInt(match[3]!)], prerelease };
}

/**
 * Checks for JSON a Host stored itself (wake inboxes, schedules, pending inputs).
 * These modules load at CLI startup, where zod must not (only a process that
 * serves v2 loads it; see `scripts/build-bundle.mjs`), so the checks are plain.
 */
export type Check = (value: unknown) => boolean;

export const isString: Check = value => typeof value === 'string';
export const isNumber: Check = value => typeof value === 'number' && Number.isFinite(value);
export const isCount: Check = value => Number.isInteger(value) && (value as number) >= 0;
export const optional = (check: Check): Check => value => value === undefined || check(value);
export const arrayOf = (check: Check): Check => value => Array.isArray(value) && value.every(check);
export const oneOf = (...values: readonly string[]): Check => value => typeof value === 'string' && values.includes(value);

/** An object with exactly these fields; an unknown field fails, as a newer Host's state should not be half-read. */
export const shape = (fields: Readonly<Record<string, Check>>): Check => value => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).every(key => Object.hasOwn(fields, key))
    && Object.entries(fields).every(([key, check]) => check(record[key]));
};

/** Any plain object, whatever its fields. */
export const isObject: Check = value => typeof value === 'object' && value !== null && !Array.isArray(value);

export const isRequester = shape({ principalId: optional(isString), subject: optional(isString) });

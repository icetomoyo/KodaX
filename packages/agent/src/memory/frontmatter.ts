const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

/**
 * Split a file into its raw scalar frontmatter fields and body. NEVER throws.
 * No frontmatter block → no fields, body = full input. Used by readers that
 * read notes and archived memory files.
 */
export function parseFrontmatterFields(raw: string): {
  readonly fields: Record<string, string>;
  readonly body: string;
} {
  const match = FRONTMATTER_RE.exec(raw);
  if (!match) return { fields: {}, body: raw };
  return {
    fields: parseScalarFields(match[1]),
    body: raw.slice(match[0].length).replace(/^\r?\n+/, ''),
  };
}

/**
 * Parse `key: value` scalar lines from a YAML block. Supports:
 *   - bare strings: `name: Hello world`
 *   - single-quoted strings: `name: 'Hello: world'`
 *   - double-quoted strings: `name: "Hello: world"`
 *
 * Does NOT support: nested objects, sequences (lists), multiline scalars,
 * YAML anchors / aliases / tags. Lines that don't match the simple
 * scalar shape are silently skipped (degraded tolerance).
 *
 * Used by the note frontmatter reader.
 */
export function parseScalarFields(yamlBlock: string): Record<string, string> {
  const out: Record<string, string> = {};
  const lines = yamlBlock.split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const key = line.slice(0, colonIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) continue;
    const rawValue = line.slice(colonIdx + 1).trim();
    const value = unquote(rawValue);
    if (value !== undefined) {
      out[key] = value;
    }
  }
  return out;
}

/**
 * Strip matching surrounding single or double quotes from a YAML scalar.
 * Returns the raw string if not quoted. Returns `undefined` for empty /
 * whitespace-only inputs (treated as "no value provided").
 */
function unquote(raw: string): string | undefined {
  if (raw.length === 0) return undefined;
  if (raw.length >= 2) {
    const first = raw.charAt(0);
    const last = raw.charAt(raw.length - 1);
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return raw.slice(1, -1);
    }
  }
  return raw;
}

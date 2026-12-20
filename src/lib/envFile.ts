export interface EnvEntryRow {
  key: string;
  value: string;
}

const ENV_KEY_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isValidEnvKey(key: string): boolean {
  return ENV_KEY_REGEX.test(key.trim());
}

/**
 * Formats a single .env value so export -> edit -> re-import round-trips cleanly.
 * Quotes only when value has leading/trailing whitespace or contains quotes.
 */
export function formatEnvValue(rawValue: string): string {
  const cleaned = String(rawValue ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, '');
  if (cleaned === '') return '';
  const needsQuotes =
    /^\s|\s$/.test(cleaned) || cleaned.includes('"') || cleaned.includes("'") || cleaned.includes('\n');
  if (!needsQuotes) return cleaned;
  const escaped = cleaned
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n');
  return `"${escaped}"`;
}

/**
 * Parses standard .env file text:
 * - Ignores blank lines and # comments
 * - Supports optional leading `export `
 * - Preserves `=` characters inside values (URLs, base64, JWTs)
 * - Unwraps matching single or double quotes
 * - Deduplicates keys (last occurrence wins)
 */
export function parseEnvText(raw: string): EnvEntryRow[] {
  const ordered = new Map<string, string>();
  const normalized = raw.replace(/^\uFEFF/, '');

  for (const line of normalized.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const withoutExport = trimmed.replace(/^export\s+/, '');
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!ENV_KEY_REGEX.test(key)) continue;

    let value = withoutExport.slice(eqIdx + 1).trim();
    if (value.length >= 2) {
      if (value.startsWith('"') && value.endsWith('"')) {
        value = value
          .slice(1, -1)
          .replace(/\\([\\"n])/g, (_m, ch: string) => (ch === 'n' ? '\n' : ch));
      } else if (value.startsWith("'") && value.endsWith("'")) {
        value = value.slice(1, -1);
      }
    }

    ordered.set(key, value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, ''));
  }

  return Array.from(ordered.entries()).map(([key, value]) => ({ key, value }));
}

export function serializeEnvRows(rows: EnvEntryRow[]): string {
  return rows
    .filter((r) => ENV_KEY_REGEX.test(r.key.trim()))
    .map((r) => `${r.key.trim()}=${formatEnvValue(r.value)}`)
    .join('\n');
}

export function rowsToEnvRecord(rows: EnvEntryRow[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const row of rows) {
    const k = row.key.trim();
    if (!ENV_KEY_REGEX.test(k)) continue;
    out[k] = String(row.value ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\0/g, '');
  }
  return out;
}

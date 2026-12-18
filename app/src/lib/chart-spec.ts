/**
 * Single source of truth for the local Vega-Lite v6 chart-spec contract.
 *
 * Imported by the browser renderer (`app/src/lib/charts.ts`) and by the
 * server-side `publish_chart` workspace extension
 * (`workspace/extensions/health-charts.ts`). Full Ajv schema validation stays
 * lazy and client-side in charts.ts.
 */
const VEGA_LITE_V6_SCHEMA_RE =
  /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v6(?:\.\d+)?\.json$/;
const BLOCKED_KEYS = new Set(['url', 'href', 'usermeta', 'loader']);
const MAX_SPEC_BYTES = 250_000;

export type ChartSpec = Record<string, unknown>;

export type ChartShapeValidation =
  | { valid: true; spec: ChartSpec }
  | { valid: false; error: string };

export function isRecord(value: unknown): value is ChartSpec {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function findBlockedKey(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const found = findBlockedKey(value[i], `${path}[${i}]`);
      if (found) return found;
    }
    return undefined;
  }
  if (!isRecord(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (BLOCKED_KEYS.has(key.toLowerCase())) return `${path}.${key}`;
    const found = findBlockedKey(child, `${path}.${key}`);
    if (found) return found;
  }
  return undefined;
}

/** Cheap synchronous contract checks shared by tool publishing and browser rendering. */
export function validateVegaLiteShape(spec: unknown): ChartShapeValidation {
  if (!isRecord(spec)) {
    return { valid: false, error: 'The chart spec must be a JSON object.' };
  }
  const schema = spec.$schema;
  if (typeof schema !== 'string' || !VEGA_LITE_V6_SCHEMA_RE.test(schema)) {
    return {
      valid: false,
      error: '`$schema` must be "https://vega.github.io/schema/vega-lite/v6.json" (Vega-Lite version 6).'
    };
  }
  const data = spec.data;
  if (!isRecord(data) || !Array.isArray(data.values) || data.values.length === 0) {
    return { valid: false, error: '`data.values` must be a non-empty inline array.' };
  }
  if (data.url !== undefined) {
    return { valid: false, error: 'External `data.url` is not supported; charts must use inline `data.values`.' };
  }
  const mark = spec.mark;
  if (
    !(typeof mark === 'string' && mark.trim().length > 0) &&
    !(isRecord(mark) && typeof mark.type === 'string')
  ) {
    return { valid: false, error: '`mark` must be a non-empty string or a mark object with `type`.' };
  }
  if (!isRecord(spec.encoding) || Object.keys(spec.encoding).length === 0) {
    return { valid: false, error: '`encoding` must be a non-empty object.' };
  }
  const blocked = findBlockedKey(spec, 'spec');
  if (blocked) {
    return {
      valid: false,
      error: `Disallowed key ${blocked}; chart specs must be self-contained (no url/href/usermeta/loader).`
    };
  }
  let bytes: number;
  try {
    bytes = new TextEncoder().encode(JSON.stringify(spec)).byteLength;
  } catch {
    return { valid: false, error: 'The chart spec is not JSON-serializable.' };
  }
  if (bytes > MAX_SPEC_BYTES) {
    return { valid: false, error: `Chart spec is too large (${bytes} bytes; max ${MAX_SPEC_BYTES}).` };
  }
  return { valid: true, spec };
}

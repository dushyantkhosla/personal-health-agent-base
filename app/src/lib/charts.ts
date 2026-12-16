import type { ErrorObject, ValidateFunction } from 'ajv';

// Local shape checks mirror workspace/extensions/health-charts.ts (`publish_chart`);
// keep the two in sync. Full Ajv schema validation is client-side and lazy below.
const VEGA_LITE_V6_SCHEMA_RE =
  /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v6(?:\.\d+)?\.json$/;
const BLOCKED_KEYS = new Set(['url', 'href', 'usermeta', 'loader']);
const MAX_SPEC_BYTES = 250_000;

export type ChartSpec = Record<string, unknown>;

export type ChartValidation =
  | { valid: true; spec: ChartSpec; warnings: string[] }
  | { valid: false; error: string };

export type ChartCandidate = {
  valid: boolean;
  spec?: ChartSpec;
  error?: string;
  title?: string;
  path?: string;
};

let validatorPromise: Promise<ValidateFunction> | undefined;

function getValidator(): Promise<ValidateFunction> {
  if (!validatorPromise) {
    validatorPromise = (async () => {
      const [{ default: Ajv }, { default: vegaLiteSchema }] = await Promise.all([
        import('ajv'),
        import('vega-lite/vega-lite-schema.json')
      ]);
      const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });
      return ajv.compile(vegaLiteSchema as object);
    })().catch((error) => {
      validatorPromise = undefined;
      throw error;
    });
  }
  return validatorPromise;
}

function isRecord(value: unknown): value is ChartSpec {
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

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  const list = (errors ?? []).slice(0, 5).map((error) => {
    const path = error.instancePath || '/';
    return `${path} ${error.message ?? 'is invalid'}`;
  });
  return list.join('; ') || 'unknown schema violation';
}

/** Cheap synchronous contract checks. Full Vega-Lite schema validation is lazy (see validateVegaLiteSchema). */
export function validateVegaLiteShape(spec: unknown): ChartValidation {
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
  return { valid: true, spec, warnings: [] };
}

/** Full Vega-Lite schema validation. Loads Ajv and the schema lazily on the first chart. */
export async function validateVegaLiteSchema(spec: ChartSpec): Promise<ChartValidation> {
  let validate: ValidateFunction;
  try {
    validate = await getValidator();
  } catch (error) {
    return {
      valid: false,
      error: `Vega-Lite schema validator failed to load: ${error instanceof Error ? error.message : String(error)}`
    };
  }
  if (!validate(spec)) {
    return {
      valid: false,
      error: `Vega-Lite v6 schema validation failed: ${formatAjvErrors(validate.errors)}`
    };
  }
  return { valid: true, spec, warnings: [] };
}

function looksLikeVegaLiteV6(value: unknown): value is ChartSpec {
  if (!isRecord(value)) return false;
  const schema = value.$schema;
  return typeof schema === 'string' && schema.includes('vega-lite/v6');
}

function titleFromSpec(spec: ChartSpec | undefined): string | undefined {
  if (!spec) return undefined;
  if (typeof spec.title === 'string' && spec.title.trim()) return spec.title.trim();
  if (isRecord(spec.title) && typeof spec.title.text === 'string' && spec.title.text.trim()) {
    return spec.title.text.trim();
  }
  return undefined;
}

export function chartTitle(spec: unknown): string {
  return titleFromSpec(isRecord(spec) ? spec : undefined) ?? 'Chart';
}

function toCandidate(spec: unknown, extra?: { title?: string; path?: string }): ChartCandidate {
  const checked = validateVegaLiteShape(spec);
  if (!checked.valid) {
    return { valid: false, error: checked.error, title: extra?.title, path: extra?.path };
  }
  return {
    valid: true,
    spec: checked.spec,
    title: extra?.title ?? titleFromSpec(checked.spec),
    path: extra?.path
  };
}

/** Extract Vega-Lite v6 JSON specs from fenced JSON/code blocks in assistant text. */
export function extractVegaLiteSpecs(text: string): ChartCandidate[] {
  if (!text || !text.includes('vega-lite/v6')) return [];
  const candidates: ChartCandidate[] = [];
  const fencePattern = /```([^\n`]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null;
  while ((match = fencePattern.exec(text))) {
    const body = match[2].trim();
    if (!body.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    if (!looksLikeVegaLiteV6(parsed)) continue;
    candidates.push(toCandidate(parsed));
  }
  // Also allow a whole message that is just a JSON spec (no fence).
  if (!candidates.length) {
    const trimmed = text.trim();
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (looksLikeVegaLiteV6(parsed)) candidates.push(toCandidate(parsed));
      } catch {
        // Not JSON; ignore.
      }
    }
  }
  return candidates;
}

/** Extract the validated chart spec returned in a publish_chart tool result's `details`. */
export function chartFromDetails(details: unknown): ChartCandidate | null {
  if (!isRecord(details)) return null;
  const chart = details.chart;
  if (!isRecord(chart) || !isRecord(chart.spec)) return null;
  return toCandidate(chart.spec, {
    title: typeof chart.title === 'string' ? chart.title : undefined,
    path: typeof chart.path === 'string' ? chart.path : undefined
  });
}

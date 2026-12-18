import type { ErrorObject, ValidateFunction } from 'ajv';
import { validateVegaLiteShape, type ChartSpec } from './chart-spec';

// Shape checks live in one shared definition used by the tool and the browser.
// Full Ajv schema validation is client-side and lazy below.
export { validateVegaLiteShape, type ChartSpec, type ChartShapeValidation } from './chart-spec';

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

function formatAjvErrors(errors: ErrorObject[] | null | undefined): string {
  const list = (errors ?? []).slice(0, 5).map((error) => {
    const path = error.instancePath || '/';
    return `${path} ${error.message ?? 'is invalid'}`;
  });
  return list.join('; ') || 'unknown schema violation';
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

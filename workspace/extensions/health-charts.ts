import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, opt, str, unknown as anyValue } from '@earendil-works/pi-schema';

/**
 * Declarative Vega-Lite v6 chart publishing for the Data Science specialist.
 *
 * The specialist writes plain JSON Vega-Lite v6 specs (with inline data.values)
 * and this tool validates the local contract, stores the spec under
 * /workspace/artifacts/charts/<slug>.vl.json, and returns the spec in `details`
 * so the PWA chat UI can validate it against the official Vega-Lite schema and
 * draw the chart inline.
 */

// Keep the local shape checks below in sync with app/src/lib/charts.ts (workspace
// extensions cannot import `$lib`, and the runtime image does not ship app/src).
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/workspace';
const CHARTS_DIR = join(WORKSPACE_DIR, 'artifacts', 'charts');
const MAX_SPEC_BYTES = 250_000;
const VEGA_LITE_V6_SCHEMA_RE = /^https:\/\/vega\.github\.io\/schema\/vega-lite\/v6(?:\.\d+)?\.json$/;
const BLOCKED_KEYS = new Set(['url', 'href', 'usermeta', 'loader']);

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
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
  if (!isPlainObject(value)) return undefined;
  for (const [key, child] of Object.entries(value)) {
    if (BLOCKED_KEYS.has(key.toLowerCase())) return `${path}.${key}`;
    const found = findBlockedKey(child, `${path}.${key}`);
    if (found) return found;
  }
  return undefined;
}

function validateSpecShape(spec: unknown): asserts spec is JsonObject {
  if (!isPlainObject(spec)) throw new Error('`spec` must be a Vega-Lite v6 JSON object.');
  const schema = spec.$schema;
  if (typeof schema !== 'string' || !VEGA_LITE_V6_SCHEMA_RE.test(schema)) {
    throw new Error(
      '`spec.$schema` must be "https://vega.github.io/schema/vega-lite/v6.json" (Vega-Lite version 6).'
    );
  }
  const data = spec.data;
  if (!isPlainObject(data)) {
    throw new Error('`spec.data` must be an object with inline `values`.');
  }
  if (data.url !== undefined) throw new Error('External `data.url` is not allowed; use inline `data.values`.');
  if (!Array.isArray(data.values) || data.values.length === 0) {
    throw new Error('`spec.data.values` must be a non-empty array of inline data objects.');
  }
  const mark = spec.mark;
  const validMark =
    (typeof mark === 'string' && mark.trim().length > 0) || (isPlainObject(mark) && typeof mark.type === 'string');
  if (!validMark) throw new Error('`spec.mark` must be a non-empty string or a mark object with `type`.');
  if (!isPlainObject(spec.encoding) || Object.keys(spec.encoding).length === 0) {
    throw new Error('`spec.encoding` must be a non-empty object describing the visual channels.');
  }
  const blocked = findBlockedKey(spec, 'spec');
  if (blocked) {
    throw new Error(
      `Disallowed key ${blocked}: chart specs must be self-contained with inline data.values (no url/href/usermeta/loader).`
    );
  }
  let bytes: number;
  try {
    bytes = Buffer.byteLength(JSON.stringify(spec), 'utf8');
  } catch {
    throw new Error('`spec` is not JSON-serializable.');
  }
  if (bytes > MAX_SPEC_BYTES) {
    throw new Error(`Chart spec is too large (${bytes} bytes; max ${MAX_SPEC_BYTES}). Reduce data points.`);
  }
}

function slugify(value: string): string {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return slug || 'chart';
}

function describeEncoding(encoding: JsonObject): string {
  const channels = Object.entries(encoding)
    .filter(([, value]) => isPlainObject(value))
    .map(([channel, value]) => {
      const def = value as JsonObject;
      const field = typeof def.field === 'string' ? def.field : undefined;
      const type = typeof def.type === 'string' ? def.type : undefined;
      return `${channel}${field ? `=${field}` : ''}${type ? ` (${type})` : ''}`;
    });
  return channels.length ? channels.join(', ') : 'custom encoding';
}

const publish_chart = defineTool({
  name: 'publish_chart',
  description:
    'Publish a declarative Vega-Lite version 6 chart spec as plain JSON for inline rendering in the chat UI and storage under /workspace/artifacts/charts/. Provide a complete spec object with "$schema": "https://vega.github.io/schema/vega-lite/v6.json", inline "data": { "values": [...] }, "mark", and "encoding". No external data.url or url/href/usermeta/loader keys are allowed. Values must be computed from the analysis, never fabricated.',
  parameters: obj({
    name: str({
      description: 'Short filename slug/title for the chart, e.g. "sleep-duration-baseline-vs-last-week".'
    }),
    title: opt(
      str({
        description: 'Optional chart title; if the spec has no title, this is added to it.'
      })
    ),
    spec: anyValue({
      description:
        'Complete Vega-Lite v6 JSON specification object: { "$schema": "https://vega.github.io/schema/vega-lite/v6.json", "data": { "values": [...] }, "mark": "...", "encoding": {...} }.'
    })
  }),
  // Deterministic file write (same path + content on rerun): idempotent.
  replay: 'safe',
  async execute(args) {
    const raw = args as { name?: string; title?: unknown; spec?: unknown };
    const name = raw.name?.trim() ?? '';
    if (!name) throw new Error('Chart `name` must not be empty.');
    validateSpecShape(raw.spec);

    const spec: JsonObject = { ...raw.spec };
    const title =
      (typeof raw.title === 'string' && raw.title.trim()) ||
      (typeof spec.title === 'string' && spec.title.trim()) ||
      name;
    if (spec.title === undefined && typeof raw.title === 'string' && raw.title.trim()) {
      spec.title = raw.title.trim();
    } else if (spec.title === undefined) {
      spec.title = title;
    }

    const slug = slugify(name);
    const filename = `${slug}.vl.json`;
    const relativePath = `charts/${filename}`;
    const fullPath = join(CHARTS_DIR, filename);

    await mkdir(CHARTS_DIR, { recursive: true });
    await writeFile(fullPath, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');

    const mark =
      typeof spec.mark === 'string'
        ? spec.mark
        : isPlainObject(spec.mark) && typeof spec.mark.type === 'string'
          ? spec.mark.type
          : 'mark';
    const encoding = isPlainObject(spec.encoding) ? describeEncoding(spec.encoding) : '';
    const dataValues = Array.isArray((spec.data as JsonObject).values)
      ? ((spec.data as JsonObject).values as unknown[]).length
      : 0;

    const chart = {
      path: relativePath,
      absolutePath: fullPath,
      filename,
      title,
      rows: dataValues,
      mark,
      encoding
    };

    return {
      output: [
        {
          type: 'text',
          text: [
            `Published Vega-Lite v6 chart "${title}" (${mark}; ${dataValues} inline rows).`,
            `Artifact: /workspace/artifacts/${relativePath}`,
            `Encoding: ${encoding}`,
            'The PWA chat renders the validated Vega-Lite spec inline; mention the chart/artifact path in your findings.'
          ].join('\n')
        }
      ],
      details: {
        tool: 'publish_chart',
        chart: { ...chart, spec },
        path: relativePath
      }
    };
  }
});

export default defineExtension({
  name: 'health-charts',
  tools: [publish_chart]
});

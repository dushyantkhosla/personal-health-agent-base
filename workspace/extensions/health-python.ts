import { join } from 'node:path';
import {
  CollectString,
  Monty,
  MontyError,
  MontyRuntimeError,
  MontySyntaxError,
  MontyTypingError
} from '@pydantic/monty';
import { MountDir } from '@pydantic/monty/node';
import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';

/**
 * Sandboxed Python execution for the Data Science specialist.
 *
 * Uses @pydantic/monty: a language-level Python sandbox running in a
 * crash-isolated subprocess worker. The sandbox has no ambient filesystem,
 * network, env, or process access. The only capability granted here is a
 * read-only mount of /workspace/health-data (mapped to the same virtual path).
 * Scripts return printed output/trailing expression to the model; writes to
 * /workspace/artifacts must go through the write/publish_chart tools.
 *
 * Python is the pure Monty subset (stdlib modules such as csv, json, math,
 * statistics, re, dataclasses; no third-party packages such as numpy/pandas).
 */

const WORKSPACE_DIR = process.env.WORKSPACE_DIR || '/workspace';
const HEALTH_DATA_DIR = join(WORKSPACE_DIR, 'health-data');
const VIRTUAL_DATA_DIR = '/workspace/health-data';
const MAX_PRINT_BYTES = 64 * 1024;
const MAX_OUTPUT_CHARS = 100_000;

const LIMITS = {
  maxMemory: 128 * 1024 * 1024,
  maxFeedDurationSecs: 10,
  maxTurnDurationSecs: 5,
  maxRecursionDepth: 200,
  maxSuspensions: 100
} as const;

/** Reuse one Monty worker pool for the life of the process; each call still gets a fresh session. */
let poolPromise: Promise<Monty> | undefined;

function getPool(): Promise<Monty> {
  if (!poolPromise) {
    poolPromise = Monty.create({ maxProcesses: 1, requestTimeout: 15 }).catch((error) => {
      poolPromise = undefined;
      throw error;
    });
  }
  return poolPromise;
}

function truncate(text: string, max = MAX_OUTPUT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n… [output truncated at ${max} chars]`, truncated: true };
}

/** Convert Monty's JS values into JSON-safe values for result display/details. */
function toJsonSafe(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'bigint') return value.toString();
  if (depth > 6) return '[nested value omitted]';
  if (Buffer.isBuffer(value)) {
    return value.length <= 256
      ? { type: 'bytes', hex: value.toString('hex') }
      : { type: 'bytes', length: value.length };
  }
  if (Array.isArray(value)) {
    const items = value.slice(0, 200).map((item) => toJsonSafe(item, depth + 1));
    return value.length > 200 ? [...items, `[${value.length - 200} more items]`] : items;
  }
  if (value instanceof Map) {
    const entries = [...value.entries()].slice(0, 200).map(([key, item]) => [
      String(key),
      toJsonSafe(item, depth + 1)
    ]);
    return Object.fromEntries(entries);
  }
  if (value instanceof Set) {
    return [...value].slice(0, 200).map((item) => toJsonSafe(item, depth + 1));
  }
  if (typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>).slice(0, 200)) {
      result[key] = toJsonSafe(child, depth + 1);
    }
    return result;
  }
  return String(value);
}

function formatResult(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(toJsonSafe(value), null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function formatError(error: unknown): { type: string; text: string } {
  if (error instanceof MontySyntaxError) {
    return { type: error.exception.typeName, text: error.display('traceback') };
  }
  if (error instanceof MontyRuntimeError) {
    return { type: error.exception.typeName, text: error.display('traceback') };
  }
  if (error instanceof MontyTypingError) {
    return { type: 'TypingError', text: error.display() };
  }
  if (error instanceof MontyError) {
    return { type: error.exception.typeName, text: error.display('type-msg') };
  }
  if (error instanceof Error) {
    return { type: error.name, text: error.stack ?? error.message };
  }
  return { type: 'Error', text: String(error) };
}

const run_python = defineTool({
  name: 'run_python',
  description:
    'Run Python code in the Monty sandbox. Pure Python subset (standard library modules such as csv, json, math, statistics, re, dataclasses); no third-party packages (no numpy/pandas/uv), no network, no env/process access, and no filesystem writes. /workspace/health-data is mounted read-only at the same path. Returns printed output and the value of the final expression. Write files/charts with write/publish_chart tools, not from Python.',
  parameters: obj({
    code: str({ description: 'Python source to execute in the sandbox.' })
  }),
  // Read-only mount, no host side effects: rerunning after a crash is idempotent.
  replay: 'safe',
  async execute(args) {
    const code = (args as { code?: string }).code ?? '';
    if (!code.trim()) throw new Error('Python `code` must not be empty.');

    let session: Awaited<ReturnType<Monty['checkout']>> | undefined;
    let mount: MountDir | undefined;
    const collector = new CollectString(MAX_PRINT_BYTES);

    try {
      const pool = await getPool();
      mount = new MountDir({
        hostPath: HEALTH_DATA_DIR,
        virtualPath: VIRTUAL_DATA_DIR,
        mode: 'read-only'
      });
      session = await pool.checkout({
        scriptName: 'health_analysis.py',
        limits: { ...LIMITS }
      });
      const result = await session.feedRun(code, { mount, printCallback: collector });

      const printed = collector.output.trimEnd();
      const resultText = formatResult(result).trimEnd();
      const sections: string[] = [];
      if (printed) sections.push(printed);
      if (resultText && resultText !== printed) sections.push(`Result:\n${resultText}`);
      const combined = sections.join('\n\n') || '(no output)';
      const { text, truncated } = truncate(combined);

      return {
        output: [{ type: 'text', text }],
        details: {
          sandbox: 'pydantic-monty',
          mount: `${VIRTUAL_DATA_DIR} (read-only)`,
          limits: {
            maxMemoryBytes: LIMITS.maxMemory,
            maxFeedDurationSecs: LIMITS.maxFeedDurationSecs,
            maxRecursionDepth: LIMITS.maxRecursionDepth
          },
          truncated
        }
      };
    } catch (error) {
      const formatted = formatError(error);
      const printed = collector.output.trimEnd();
      const body = [
        `Python sandbox error (${formatted.type}):`,
        formatted.text,
        printed ? `Printed before error:\n${printed}` : ''
      ]
        .filter(Boolean)
        .join('\n');
      const { text, truncated } = truncate(body);
      return {
        output: [{ type: 'text', text }],
        details: {
          sandbox: 'pydantic-monty',
          mount: `${VIRTUAL_DATA_DIR} (read-only)`,
          error: formatted.type,
          truncated
        },
        isError: true
      };
    } finally {
      try {
        await session?.close();
      } catch {
        // Worker already gone.
      }
      mount?.close();
    }
  }
});

export default defineExtension({
  name: 'health-python',
  tools: [run_python]
});

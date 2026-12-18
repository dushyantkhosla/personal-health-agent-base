import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';

/**
 * Optional real-CPython data-science runner tool for the Data Science child.
 *
 * Calls the separately built/run data-science-runner service (pandas, numpy,
 * scipy, statsmodels, scikit-learn) over the private Compose network. The
 * runner gets only the generated code plus a read-only mount of
 * /workspace/health-data; this tool returns bounded stdout/stderr/exit status.
 * Enabled only for the data-science specialist; the orchestrator, expert, and
 * coach conversations remove the `health-runner` extension.
 */

const RUNNER_URL = (process.env.DATA_SCIENCE_RUNNER_URL || '').trim().replace(/\/+$/, '');
const RUNNER_TOKEN = (process.env.DATA_SCIENCE_RUNNER_TOKEN || '').trim();

const MAX_CODE_CHARS = 200_000;
const MAX_OUTPUT_CHARS = 100_000;
const MIN_TIMEOUT_SECS = 1;
const MAX_TIMEOUT_SECS = 60;
const DEFAULT_TIMEOUT_SECS = 30;

function truncate(text: string, max = MAX_OUTPUT_CHARS): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  return { text: `${text.slice(0, max)}\n… [output truncated at ${max} chars]`, truncated: true };
}

function errorResult(message: string, details: Record<string, unknown> = {}) {
  return {
    output: [{ type: 'text', text: message }],
    details: { tool: 'run_data_python', ...details },
    isError: true
  };
}

type RunnerResponse = {
  ok?: boolean;
  exit_code?: number | null;
  timed_out?: boolean;
  duration_ms?: number;
  stdout?: string;
  stderr?: string;
  truncated?: { stdout?: boolean; stderr?: boolean };
  error?: string;
};

const run_data_python = defineTool({
  name: 'run_data_python',
  description:
    'Run Python code in the isolated data-science runner service with pandas, numpy, scipy, statsmodels, and scikit-learn available. Use this for dataframe analysis, statistical tests, regressions, or ML-style computations. `/workspace/health-data` is mounted read-only at the same path; there is no outbound network. Print results (DataFrame output, JSON, statistics) to stdout; the runner returns bounded stdout/stderr/traceback. Write files/charts only with write/publish_chart tools, not from Python.',
  parameters: obj({
    code: str({ description: 'Python source to execute in the data-science runner.' }),
    timeout_secs: opt(
      num({
        description: `Execution timeout in seconds (${MIN_TIMEOUT_SECS}-${MAX_TIMEOUT_SECS}, default ${DEFAULT_TIMEOUT_SECS}).`
      })
    )
  }),
  // Runner executes in a fresh temp directory; health-data is read-only and network is disabled.
  replay: 'safe',
  async execute(args) {
    const raw = args as { code?: string; timeout_secs?: number };
    const code = raw.code ?? '';
    if (!code.trim()) {
      return errorResult('`code` must not be empty.');
    }
    if (code.length > MAX_CODE_CHARS) {
      return errorResult(`\`code\` is too large (${code.length} chars; max ${MAX_CODE_CHARS}).`);
    }
    if (!RUNNER_URL) {
      return errorResult(
        'Data-science runner is not configured (DATA_SCIENCE_RUNNER_URL is unset). Use the Monty `run_python` tool for stdlib Python, or start the data-science-runner service and set DATA_SCIENCE_RUNNER_URL/DATA_SCIENCE_RUNNER_TOKEN.',
        { error: 'runner_not_configured' }
      );
    }
    if (!RUNNER_TOKEN) {
      return errorResult(
        'Data-science runner token is missing (DATA_SCIENCE_RUNNER_TOKEN must match the runner service).',
        { error: 'runner_token_missing' }
      );
    }

    const requested = raw.timeout_secs;
    const timeoutSecs =
      typeof requested === 'number' && Number.isFinite(requested)
        ? Math.min(Math.max(requested, MIN_TIMEOUT_SECS), MAX_TIMEOUT_SECS)
        : DEFAULT_TIMEOUT_SECS;

    const controller = new AbortController();
    const clientTimeout = setTimeout(() => controller.abort(), (timeoutSecs + 10) * 1000);
    const timedOutResult = () =>
      errorResult(`Data-science runner request failed: request timed out after ${timeoutSecs + 10}s`, {
        error: 'runner_unreachable',
        runner_url: RUNNER_URL
      });
    const isAbort = (error: unknown) =>
      controller.signal.aborted || (error instanceof Error && error.name === 'AbortError');

    let payload: RunnerResponse;
    try {
      let response: Response;
      try {
        response = await fetch(`${RUNNER_URL}/run`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-runner-token': RUNNER_TOKEN
          },
          body: JSON.stringify({ code, timeout_secs: timeoutSecs }),
          signal: controller.signal
        });
      } catch (error) {
        if (isAbort(error)) return timedOutResult();
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(`Data-science runner request failed: ${message}`, {
          error: 'runner_unreachable',
          runner_url: RUNNER_URL
        });
      }

      try {
        const text = await response.text();
        try {
          payload = JSON.parse(text) as RunnerResponse;
        } catch {
          return errorResult(
            `Data-science runner returned non-JSON response (HTTP ${response.status}): ${truncate(text, 2000).text}`,
            { error: 'runner_bad_response', status: response.status }
          );
        }
      } catch (error) {
        if (isAbort(error)) return timedOutResult();
        const message = error instanceof Error ? error.message : String(error);
        return errorResult(`Failed to read data-science runner response: ${message}`, {
          error: 'runner_read_error'
        });
      }

      if (!response.ok) {
        const message =
          typeof payload.error === 'string' && payload.error
            ? payload.error
            : `HTTP ${response.status}`;
        return errorResult(`Data-science runner rejected request: ${message}`, {
          error: 'runner_http_error',
          status: response.status
        });
      }
    } finally {
      clearTimeout(clientTimeout);
    }

    const ok = payload.ok === true;
    const timedOut = payload.timed_out === true;
    const stdout = typeof payload.stdout === 'string' ? payload.stdout.trimEnd() : '';
    const stderr = typeof payload.stderr === 'string' ? payload.stderr.trimEnd() : '';
    const exitCode = typeof payload.exit_code === 'number' ? payload.exit_code : null;
    const durationMs = typeof payload.duration_ms === 'number' ? payload.duration_ms : null;

    const sections: string[] = [];
    if (timedOut) {
      sections.push(`Data-science runner timed out after ${timeoutSecs}s and terminated the process.`);
    }
    if (stdout) sections.push(stdout);
    if (stderr) sections.push(`stderr:\n${stderr}`);
    if (!timedOut && !ok && exitCode !== null) {
      sections.push(`Python exited with code ${exitCode}.`);
    }
    const combined = sections.join('\n\n') || '(no output)';
    const { text, truncated } = truncate(combined);

    const details = {
      tool: 'run_data_python',
      runner: 'data-science-runner',
      ok,
      exit_code: exitCode,
      timed_out: timedOut,
      duration_ms: durationMs,
      truncated,
      mount: '/workspace/health-data (read-only)'
    };

    if (!ok) {
      return {
        output: [{ type: 'text', text }],
        details: { ...details, error: timedOut ? 'timeout' : 'python_error' },
        isError: true
      };
    }

    return {
      output: [{ type: 'text', text }],
      details
    };
  }
});

export default defineExtension({
  name: 'health-runner',
  tools: [run_data_python]
});

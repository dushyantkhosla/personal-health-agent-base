import { CodemodeSandbox } from '@earendil-works/pi-codemode';
import { createCodemodeExtension } from '@earendil-works/pi-durable/codemode';

/**
 * Code-mode sandbox for the Data Science specialist.
 *
 * The QuickJS VM executes model-written JavaScript only (no Python, no host
 * modules, no timers/fetch/process). Its only capability is calling the
 * conversation's callable tools as `tools.<name>(args)` (read/bash/write/edit,
 * publish_chart, etc.), so analysis scripts can orchestrate local tools while
 * only their returned output/text reaches the model context.
 *
 * Enabled only for the data-science task-owned child conversation; the
 * orchestrator and expert/coach children remove this `codemode` extension.
 */
const sandbox = new CodemodeSandbox({
  timeoutMs: 60_000,
  memoryLimitBytes: 256 * 1024 * 1024
});

export default createCodemodeExtension({
  sandbox,
  models: false,
  inlineBudget: 1200
});

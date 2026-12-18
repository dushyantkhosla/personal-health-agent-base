import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, copyFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

type ShapeResult = { valid: true; spec: unknown } | { valid: false; error: string };
type Validator = (spec: unknown) => ShapeResult;
type CorpusCase = { name: string; expected: 'accept' | 'reject'; spec: unknown };
type Tool = { name: string; execute(args: Record<string, unknown>): Promise<unknown> };
type ExtensionLike = { name: string; tools?: Tool[] };
type LoaderModule = {
  loadWorkspaceExtensions(
    registry: { install(extension: ExtensionLike): void },
    workspaceDir: string
  ): Promise<{ loaded: string[]; errors: string[] }>;
};

const jiti = createJiti(import.meta.url, { moduleCache: false });
const { validateVegaLiteShape: browserValidate } = await jiti.import<{ validateVegaLiteShape: Validator }>(
  '../src/lib/charts.ts'
);
const { chartSpecCorpus } = await jiti.import<{ chartSpecCorpus: CorpusCase[] }>(
  './chart-spec-corpus.ts'
);
const { loadWorkspaceExtensions } = await jiti.import<LoaderModule>(
  '../src/lib/server/agent/loader.ts'
);

// Mirror the production layout: /workspace/extensions/health-charts.ts imports the
// shared validator from /app/src/lib/chart-spec.ts (here <tmp>/app/src/lib).
const testRoot = await mkdtemp(join(tmpdir(), 'chart-spec-shared-'));
const workspaceDir = join(testRoot, 'workspace');
await mkdir(join(workspaceDir, 'extensions'), { recursive: true });
await mkdir(join(testRoot, 'app', 'src', 'lib'), { recursive: true });
await copyFile(
  fileURLToPath(new URL('../../workspace/extensions/health-charts.ts', import.meta.url)),
  join(workspaceDir, 'extensions', 'health-charts.ts')
);
await copyFile(
  fileURLToPath(new URL('../src/lib/chart-spec.ts', import.meta.url)),
  join(testRoot, 'app', 'src', 'lib', 'chart-spec.ts')
);
process.env.WORKSPACE_DIR = workspaceDir;

let publishTool: Tool | undefined;
const load = await loadWorkspaceExtensions(
  {
    install(extension) {
      if (extension.name === 'health-charts') {
        publishTool = extension.tools?.find((tool) => tool.name === 'publish_chart');
      }
    }
  },
  workspaceDir
);
assert.deepEqual(load.errors, [], 'health-charts extension loads without errors');
assert.ok(publishTool, 'publish_chart tool is registered');

async function publishDecision(spec: unknown): Promise<{ accepted: boolean; error?: string }> {
  if (!publishTool) throw new Error('publish_chart tool not loaded');
  try {
    await publishTool.execute({ name: 'shared-corpus', spec });
    return { accepted: true };
  } catch (error) {
    return { accepted: false, error: error instanceof Error ? error.message : String(error) };
  }
}

for (const specimen of chartSpecCorpus) {
  test(`both chart validator sides ${specimen.expected} ${specimen.name}`, async () => {
    const expected = specimen.expected === 'accept';
    const browser = browserValidate(specimen.spec);
    const server = await publishDecision(specimen.spec);
    assert.equal(browser.valid, expected, `${specimen.name}: browser decision`);
    assert.equal(server.accepted, expected, `${specimen.name}: server decision`);
    assert.equal(server.accepted, browser.valid, `${specimen.name}: decisions match`);
    if (!browser.valid) {
      assert.equal(server.error, browser.error, `${specimen.name}: rejection message`);
    }
  });
}

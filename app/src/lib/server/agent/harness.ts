import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import {
  createRegistry,
  defineExtension,
  defineTool,
  Harness,
  section,
  type Registry
} from '@earendil-works/pi-durable';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { CodingTools, createReadTool } from '@earendil-works/pi-durable/tools';
import { obj } from '@earendil-works/pi-schema';
import { listArtifacts, WORKSPACE_DIR } from '../artifacts';
import { discoverWorkspace, renderDiscovery } from './discovery';
import { loadWorkspaceExtensions } from './loader';
import { createMemoryTools, MemoryDoc, renderMemory } from './memory';

const DATA_DIR = process.env.DATA_DIR || '/data';
const AGENT_NAME = process.env.AGENT_NAME || 'Assistant';
const MODEL_PROVIDER = process.env.MODEL_PROVIDER || process.env.PI_PROVIDER || inferProvider();

function inferProvider(): string {
  if (process.env.OPENAI_API_KEY) return 'openai';
  if (process.env.ANTHROPIC_API_KEY) return 'anthropic';
  if (process.env.OPENCODE_API_KEY) return 'opencode-go';
  if (process.env.OPENROUTER_API_KEY) return 'openrouter';
  if (process.env.DEEPSEEK_API_KEY) return 'deepseek';
  return 'openai';
}

export type AgentRuntime = {
  harness: Harness;
  registry: Registry;
  workspaceDir: string;
  dataDir: string;
  agentName: string;
  modelProvider: string;
  modelId: string;
  extensionErrors: string[];
};

let harnessRef: Harness | undefined;
let runtimePromise: Promise<AgentRuntime> | undefined;
let shutdownPromise: Promise<void> | undefined;

/** Share one workspace scan across the soul/discovery sections of a single prompt preparation. */
const turnDiscovery = new WeakMap<object, ReturnType<typeof discoverWorkspace>>();

function discoverWorkspaceForTurn(input: object) {
  let discovery = turnDiscovery.get(input);
  if (!discovery) {
    discovery = discoverWorkspace(WORKSPACE_DIR);
    turnDiscovery.set(input, discovery);
  }
  return discovery;
}

function ensureBinOnPath(workspaceDir: string): string {
  const binDir = join(workspaceDir, 'bin');
  const current = process.env.PATH ?? '';
  if (!current.split(':').includes(binDir)) process.env.PATH = `${binDir}:${current}`;
  return process.env.PATH!;
}

/**
 * Singleton Harness: Pi Durable SQLite is single-owner, so this one Node
 * process (SvelteKit adapter-node) is the only opener of /data/agent.sqlite.
 */
export function getRuntime(): Promise<AgentRuntime> {
  runtimePromise ??= initializeRuntime();
  return runtimePromise;
}

async function initializeRuntime(): Promise<AgentRuntime> {
  mkdirSync(DATA_DIR, { recursive: true });
  mkdirSync(join(WORKSPACE_DIR, 'artifacts'), { recursive: true });
  const pathWithBin = ensureBinOnPath(WORKSPACE_DIR);
  const models = builtinModels();
  // Fall back to the provider's first catalog model when MODEL_ID is omitted.
  const modelId = process.env.MODEL_ID || process.env.PI_MODEL || models.getModels(MODEL_PROVIDER)[0]?.id || 'gpt-4o-mini';
  if (!models.getModel(MODEL_PROVIDER, modelId)) {
    console.warn(`[agent] model ${MODEL_PROVIDER}/${modelId} is not in the catalog; check MODEL_PROVIDER/MODEL_ID.`);
  }

  const registry = createRegistry();
  const list_artifacts = defineTool({
    name: 'list_artifacts',
    description: 'List files in /workspace/artifacts (generated PDFs, reports) with sizes and timestamps.',
    parameters: obj({}),
    replay: 'safe', // Read-only inspection helper.
    execute: async () => {
      const items = await listArtifacts();
      const text = items.length
        ? items.map((i) => `- ${i.path} (${i.size} bytes, ${new Date(i.modifiedAt).toISOString()})`).join('\n')
        : 'No artifacts yet.';
      return { output: [{ type: 'text', text }] };
    }
  });

  const reload_harness = defineTool({
    name: 'reload_harness',
    description:
      'Flush and restart the harness so new /workspace/extensions/*.ts modules load. Durable runs resume from their checkpoint after Docker restarts the container.',
    parameters: obj({}),
    // Side-effecting lifecycle tool: default unsafe replay avoids restart loops.
    execute: async () => {
      setTimeout(() => void shutdownAndExit(0), 1_000); // Let the result commit first.
      return { output: [{ type: 'text', text: 'Harness reload scheduled; the process will flush, close storage, and exit 0.' }] };
    }
  });

  // Keep the orchestrator-only soul section separate so specialist children can remove
  // just this extension without losing discovery, current_state, or core tools.
  const soulExtension = defineExtension({
    name: 'agent-soul',
    sections: [
      // Re-rendered before every request, so edits/new skills survive compaction and new conversations.
      section('soul', async (input) => (await discoverWorkspaceForTurn(input)).soul.trim() || undefined)
    ]
  });

  const memoryTools = createMemoryTools(() => harnessRef, DATA_DIR);

  // Orchestrator-only capability set: specialists remove this extension so
  // profile-memory writes and harness reload physically stay with the user-facing conversation.
  const orchestratorExtension = defineExtension({
    name: 'agent-orchestrator',
    tools: [...memoryTools.write, reload_harness]
  });

  const coreExtension = defineExtension({
    name: 'agent-core',
    sections: [
      section('available_tools_and_skills', async (input) =>
        renderDiscovery(await discoverWorkspaceForTurn(input))
      ),
      section('current_state', async (input, context) =>
        renderMemory(await input.read.snapshot(MemoryDoc, context))
      )
    ],
    tools: [
      ...memoryTools.read,
      // Read-only file inspection helper marked replay-safe; bash/write/edit stay unsafe.
      { ...createReadTool(), replay: 'safe' as const },
      list_artifacts
    ]
  });

  registry.install(CodingTools);
  registry.install(soulExtension);
  registry.install(coreExtension);
  registry.install(orchestratorExtension);
  const loadedExtensions = await loadWorkspaceExtensions(registry, WORKSPACE_DIR);
  for (const error of loadedExtensions.errors) console.error(`[agent] workspace extension failed: ${error}`);

  const storage = await openNodeSqliteStorage(join(DATA_DIR, 'agent.sqlite'));
  const harness = await Harness.open(
    storage,
    {
      models,
      registry,
      // All coding tools are scoped to /workspace via NodeExecutionEnv.
      env: ({ cwd }) =>
        new NodeExecutionEnv({ cwd: cwd ?? WORKSPACE_DIR, shellEnv: { ...process.env, PATH: pathWithBin } }),
      settings: { toolExecution: 'parallel', retry: { maxRetries: 3 } },
      onReport: (report) => {
        const message = report.error instanceof Error ? report.error.message : String(report.error);
        console.error(`[pi-durable] ${report.kind}: ${message}`);
      }
    },
    BACKGROUND_CONTEXT
  );
  harnessRef = harness;
  harness.resume();
  void harness.closed.then((end) => {
    if (end.kind === 'failed') console.error('[agent] harness failed and closed:', end.error);
  });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => void shutdownAndExit(0));
  }

  console.log(`[agent] ${AGENT_NAME} ready — model ${MODEL_PROVIDER}/${modelId}`);
  if (loadedExtensions.loaded.length) console.log(`[agent] workspace extensions: ${loadedExtensions.loaded.join(', ')}`);
  console.log(`[agent] open ${process.env.PUBLIC_URL ?? `http://localhost:${process.env.PORT ?? 3000}`}`);

  return {
    harness, registry, workspaceDir: WORKSPACE_DIR, dataDir: DATA_DIR,
    agentName: AGENT_NAME, modelProvider: MODEL_PROVIDER, modelId,
    extensionErrors: loadedExtensions.errors
  };
}

/** Close the single Harness cleanly and exit; Docker's restart policy revives it. */
export function shutdownAndExit(code = 0): Promise<void> {
  shutdownPromise ??= (async () => {
    const harness = harnessRef;
    harnessRef = undefined;
    try {
      await harness?.close(BACKGROUND_CONTEXT);
    } catch (error) {
      console.error('[agent] error while closing harness:', error);
    }
    process.exit(code);
  })();
  return shutdownPromise;
}

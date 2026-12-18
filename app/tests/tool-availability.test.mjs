import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createJiti } from 'jiti';

const WORKSPACE_DIR = fileURLToPath(new URL('../../workspace', import.meta.url));
const SPECIALIST_TOOLS = [
  'invoke_data_science',
  'invoke_health_expert',
  'invoke_health_coach'
];

// A live, unregistered conversation-owned task stands in for the specialist
// tool invocation's task so the real child-conversation ownership check runs.
const OWNER_TASK = {
  definition: {
    name: 'test-owner-task',
    version: 1,
    initial: () => ({ phase: 'idle' }),
    phases: {
      idle: async () => ({
        status: 'sleeping',
        until: Date.now() + 3_600_000,
        checkpoint: { phase: 'idle' }
      })
    },
    abort: async () => {}
  }
};

let runtime;
let BACKGROUND_CONTEXT;
let createAgentConversation;
let dataDir;

before(async () => {
  dataDir = mkdtempSync(join(tmpdir(), 'pha-tool-availability-'));
  process.env.DATA_DIR = dataDir;
  process.env.WORKSPACE_DIR = WORKSPACE_DIR;
  process.env.MODEL_PROVIDER = 'openai';
  process.env.MODEL_ID = 'gpt-4o-mini';

  const jiti = createJiti(import.meta.url, { moduleCache: false });
  ({ BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context'));
  const harnessModule = await jiti.import('../src/lib/server/agent/harness.ts');
  runtime = await harnessModule.getRuntime();
  ({ createAgentConversation } = await jiti.import('../src/lib/server/conversations.ts'));
});

after(async () => {
  await runtime?.harness.close(BACKGROUND_CONTEXT);
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
});

async function toolNames(conversation) {
  const agent = await conversation.agent(BACKGROUND_CONTEXT);
  return new Set(agent.tools.map((tool) => tool.name));
}

async function createChildByInvokingSpecialist(toolName) {
  const orchestrator = await createAgentConversation(runtime);
  const taskId = await runtime.harness.commit(
    (tx) =>
      tx.createTask(OWNER_TASK, null, {
        ownership: { kind: 'conversation' },
        conversationId: orchestrator.id,
        background: true
      }),
    BACKGROUND_CONTEXT
  );
  const tool = runtime.registry
    .snapshot()
    .tools()
    .find((entry) => entry.tool.name === toolName)?.tool;
  assert.ok(tool, `specialist tool ${toolName} is registered`);

  let childId;
  const api = {
    taskId,
    output() {},
    async details() {},
    async commit(change) {
      return runtime.harness.commit((tx) => change(tx), BACKGROUND_CONTEXT);
    },
    async conversation(id) {
      childId = id;
      return undefined; // Stop after the child is durably configured, before any model run.
    }
  };

  await assert.rejects(
    () => tool.execute({ request: 'Summarize the synthetic health data.' }, api, BACKGROUND_CONTEXT),
    /Child conversation \d+ was not found\./
  );
  assert.ok(childId, `${toolName} created a child conversation`);

  const child = await runtime.harness.conversation(childId, BACKGROUND_CONTEXT);
  assert.ok(child, `${toolName} child conversation exists`);
  return { orchestrator, child };
}

test('orchestrator keeps memory-writing tools while specialist children lack them', async () => {
  const orchestrator = await createAgentConversation(runtime);
  const orchestratorTools = await toolNames(orchestrator);
  assert.ok(orchestratorTools.has('remember'), 'orchestrator exposes remember');
  assert.ok(orchestratorTools.has('forget'), 'orchestrator exposes forget');

  for (const specialist of SPECIALIST_TOOLS) {
    const { child } = await createChildByInvokingSpecialist(specialist);
    const childTools = await toolNames(child);
    assert.equal(childTools.has('remember'), false, `${specialist} child lacks remember`);
    assert.equal(childTools.has('forget'), false, `${specialist} child lacks forget`);
  }
});

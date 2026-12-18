import { json } from '@sveltejs/kit';
import { builtinModels } from '@earendil-works/pi-ai/providers/all';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

export const GET: RequestHandler = async () => {
  try {
    const runtime = await getRuntime();
    const problems: string[] = [];
    if (runtime.extensionErrors.length > 0) {
      problems.push(`Workspace extension failed to load: ${runtime.extensionErrors.join('; ')}`);
    }
    if (!builtinModels().getModel(runtime.modelProvider, runtime.modelId)) {
      problems.push(`Model ${runtime.modelProvider}/${runtime.modelId} is not in the catalog`);
    }
    if (problems.length > 0) {
      return json(
        {
          status: 'error',
          ready: false,
          error: problems.join('; '),
          extensionErrors: runtime.extensionErrors
        },
        { status: 503 }
      );
    }
    return json({
      status: 'ok',
      ready: true,
      agent: runtime.agentName,
      model: `${runtime.modelProvider}/${runtime.modelId}`,
      workspace: runtime.workspaceDir
    });
  } catch (error) {
    return json(
      { status: 'error', ready: false, error: error instanceof Error ? error.message : String(error) },
      { status: 503 }
    );
  }
};

import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { getRuntime } from '$lib/server/agent/harness';

export const GET: RequestHandler = async () => {
  try {
    const runtime = await getRuntime();
    if (runtime.extensionErrors.length > 0) {
      return json(
        {
          status: 'error',
          ready: false,
          error: `Workspace extension failed to load: ${runtime.extensionErrors.join('; ')}`,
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

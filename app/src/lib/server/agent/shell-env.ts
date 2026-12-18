import { homedir } from 'node:os';
import { join } from 'node:path';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';

/**
 * Build the only environment shell commands are allowed to see.
 * The server process keeps its own env for model providers and extensions;
 * subprocesses receive PATH (with the workspace bin), HOME, locale and temp-dir settings.
 */
export function createShellEnv(
  workspaceDir: string,
  sourceEnv: NodeJS.ProcessEnv = process.env
): Record<string, string> {
  const binDir = join(workspaceDir, 'bin');
  const currentPath = sourceEnv.PATH ?? '';
  const pathEntries = currentPath ? currentPath.split(':') : [];
  if (!pathEntries.includes(binDir)) pathEntries.unshift(binDir);

  const env: Record<string, string> = {
    PATH: pathEntries.join(':'),
    HOME: sourceEnv.HOME || homedir()
  };

  for (const key of ['LANG', 'LANGUAGE', 'TMPDIR', 'TMP', 'TEMP']) {
    const value = sourceEnv[key];
    if (value !== undefined) env[key] = value;
  }
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (key.startsWith('LC_') && value !== undefined) env[key] = value;
  }
  return env;
}

class WhitelistedShellEnv extends NodeExecutionEnv {
  private readonly shellWhitelist: Record<string, string>;

  constructor(options: { cwd: string; shellWhitelist: Record<string, string> }) {
    // NodeExecutionEnv merges process.env when inheritEnv is true (the bash tool's
    // default), so exec() below overrides that with inheritEnv:false and passes
    // the whitelist itself.
    super({ cwd: options.cwd, shellEnv: options.shellWhitelist });
    this.shellWhitelist = options.shellWhitelist;
  }

  override async exec(
    command: Parameters<NodeExecutionEnv['exec']>[0],
    options: Parameters<NodeExecutionEnv['exec']>[1],
    context: Parameters<NodeExecutionEnv['exec']>[2]
  ): ReturnType<NodeExecutionEnv['exec']> {
    // Enforce the whitelist by construction: caller-supplied env is ignored so
    // it can neither add secrets nor override PATH/HOME. The bash tool passes
    // an empty env; NodeExecutionEnv adds its internal command variable itself.
    return super.exec(
      command,
      {
        ...options,
        env: { ...this.shellWhitelist },
        inheritEnv: false
      },
      context
    );
  }
}

export function createAgentExecutionEnv(options: {
  cwd: string;
  workspaceDir: string;
}): NodeExecutionEnv {
  return new WhitelistedShellEnv({
    cwd: options.cwd,
    shellWhitelist: createShellEnv(options.workspaceDir)
  });
}

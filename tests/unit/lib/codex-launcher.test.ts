import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockHome = vi.hoisted(() => ({ value: '' }));
const state = vi.hoisted(() => ({ skipPermissions: false, hookArgs: [] as string[] }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => mockHome.value },
    homedir: () => mockHome.value,
  };
});

vi.mock('@/lib/config-store', () => ({
  getDangerouslySkipPermissions: async () => state.skipPermissions,
}));

vi.mock('@/lib/providers/codex/hook-config', () => ({
  buildCodexHookFlags: async () => ({ args: [...state.hookArgs] }),
}));

const importProvider = async () => {
  vi.resetModules();
  return import('@/lib/providers/codex');
};

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-codex-launch-'));
  state.skipPermissions = false;
  state.hookArgs = [];
});

interface ILauncherResult {
  requestBody: unknown;
  requests: Array<{ url: string; body: unknown; workspaceToken: string | null }>;
  exitCode: number | null;
  stderr: string;
  codexArgs: string[] | null;
  /** The `x-pmux-token-source` header of each request, or null. */
  tokenSources: Array<string | null>;
}

const executeLauncher = async (
  launcherContent: string,
  wrapperArgs: string[],
  response: { status: number; args?: string[] },
  tokenEnv: Record<string, string> = { PMUX_TOKEN: 'workspace-token' },
): Promise<ILauncherResult> => {
  const baseDir = path.join(mockHome.value, '.purplemux');
  const binDir = path.join(mockHome.value, 'bin');
  const launcherPath = path.join(baseDir, 'codex-launcher.js');
  const capturePath = path.join(mockHome.value, 'codex-args.json');
  const fakeCodexPath = path.join(binDir, 'codex');
  await fs.mkdir(baseDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(launcherPath, launcherContent, { mode: 0o700 });
  await fs.writeFile(
    fakeCodexPath,
    `#!${process.execPath}\nrequire('fs').writeFileSync(process.env.CODEX_ARGS_CAPTURE, JSON.stringify(process.argv.slice(2)));\n`,
    { mode: 0o700 },
  );

  let requestBody: unknown;
  const requests: Array<{ url: string; body: unknown; workspaceToken: string | null }> = [];
  const tokenSources: Array<string | null> = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => {
      requestBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      tokenSources.push(typeof req.headers['x-pmux-token-source'] === 'string' ? req.headers['x-pmux-token-source'] : null);
      requests.push({
        url: req.url ?? '',
        body: requestBody,
        workspaceToken: typeof req.headers['x-pmux-token'] === 'string'
          ? req.headers['x-pmux-token']
          : null,
      });
      if (req.url === '/api/cli/codex/launch-confirm') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ state: 'confirmed' }));
        return;
      }
      res.writeHead(response.status, { 'content-type': 'application/json' });
      res.end(response.status === 200
        ? JSON.stringify({ args: response.args ?? [] })
        : JSON.stringify({ error: 'Invalid model' }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a TCP port');
  await fs.writeFile(path.join(baseDir, 'port'), String(address.port));

  let stderr = '';
  let exitCode: number | null = null;
  try {
    exitCode = await new Promise<number | null>((resolve, reject) => {
      // The runner's own pane tokens never reach the launcher: each case names the tokens it gives.
      const { PMUX_TAB_TOKEN: _tab, PMUX_TOKEN: _workspace, ...inherited } = process.env;
      const child = spawn(process.execPath, [launcherPath, ...wrapperArgs], {
        env: {
          ...inherited,
          HOME: mockHome.value,
          PATH: `${binDir}:${process.env.PATH ?? ''}`,
          CODEX_ARGS_CAPTURE: capturePath,
          ...tokenEnv,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', reject);
      child.on('exit', resolve);
    });
  } finally {
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
  }

  const captured = await fs.readFile(capturePath, 'utf8').catch(() => null);
  return {
    requestBody,
    requests,
    exitCode,
    stderr,
    codexArgs: captured ? JSON.parse(captured) as string[] : null,
    tokenSources,
  };
};

describe('codex launch command', () => {
  const pinned = ['--generation', 'g-1', '--workspace-id', 'ws-pins', '--tab-id', 'tab-pins', '--session-name', 'pt-ws-pins-pane-one-tab-pins'];

  it('sends the tab\'s own PMUX_TAB_TOKEN before the workspace token, unmarked (token scoping)', async () => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();
    await fs.mkdir(path.join(mockHome.value, '.purplemux'), { recursive: true });
    await fs.writeFile(path.join(mockHome.value, '.purplemux', 'cli-token'), 'host-file-token');
    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, pinned, { status: 200, args: [] },
      { PMUX_TAB_TOKEN: 'tab-own-token', PMUX_TOKEN: 'workspace-token' });
    expect(result.exitCode).toBe(0);
    expect(result.requests.map((r) => r.workspaceToken)).toEqual(['tab-own-token', 'tab-own-token']);
    expect(result.tokenSources).toEqual([null, null]);
  });

  it('never reads the host token file: a pane with no token of its own stops before any request (token scoping)', async () => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();
    await fs.mkdir(path.join(mockHome.value, '.purplemux'), { recursive: true });
    await fs.writeFile(path.join(mockHome.value, '.purplemux', 'cli-token'), 'host-file-token');
    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, pinned, { status: 200, args: [] }, {});
    expect(result.exitCode).not.toBe(0);
    expect(result.requests).toEqual([]);
    expect(result.codexArgs).toBeNull();
    expect(result.stderr).toContain('this pane has no PMUX_TAB_TOKEN or PMUX_TOKEN');
    expect(result.stderr).not.toContain('host-file-token');
    expect(CODEX_LAUNCHER_SCRIPT_CONTENT).not.toContain('cli-token');
  });

  it('sends the workspace token when the pane has no tab token, unmarked', async () => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();
    await fs.mkdir(path.join(mockHome.value, '.purplemux'), { recursive: true });
    await fs.writeFile(path.join(mockHome.value, '.purplemux', 'cli-token'), 'host-file-token');
    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, pinned, { status: 200, args: [] });
    expect(result.exitCode).toBe(0);
    expect(result.requests.map((r) => r.workspaceToken)).toEqual(['workspace-token', 'workspace-token']);
    expect(result.tokenSources).toEqual([null, null]);
  });

  it('uses a server generation for runtime args and reports the spawned process identities', async () => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT, buildManagedCodexLaunchCommand } = await importProvider();
    const identity = {
      generation: 'codex-generation',
      workspaceId: 'ws-pins',
      tabId: 'tab-pins',
      sessionName: 'pt-ws-pins-pane-one-tab-pins',
    };
    expect(await buildManagedCodexLaunchCommand(identity)).toContain(
      "--generation 'codex-generation' --workspace-id 'ws-pins' --tab-id 'tab-pins'",
    );

    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, [
      '--generation', identity.generation,
      '--workspace-id', identity.workspaceId,
      '--tab-id', identity.tabId,
      '--session-name', identity.sessionName,
    ], { status: 200, args: ['--model', 'gpt-5.6-sol'] });

    expect(result.exitCode).toBe(0);
    expect(result.requests[0]).toEqual({
      url: '/api/cli/codex/launch-args',
      workspaceToken: 'workspace-token',
      body: {
        workspaceId: identity.workspaceId,
        resumeSessionId: null,
        tabId: identity.tabId,
        sessionName: identity.sessionName,
        generation: identity.generation,
      },
    });
    expect(result.requests[1]).toMatchObject({
      url: '/api/cli/codex/launch-confirm',
      workspaceToken: 'workspace-token',
      body: {
      workspaceId: identity.workspaceId,
      tabId: identity.tabId,
      sessionName: identity.sessionName,
      generation: identity.generation,
      launcherPid: expect.any(Number),
      childPid: expect.any(Number),
      },
    });
  });

  it('keeps an unpinned launch on the wrapper defaults', async () => {
    const { codexProvider } = await importProvider();

    const command = await codexProvider.buildLaunchCommand({ workspaceId: 'ws-1' });

    expect(command).toBe(`node '${mockHome.value}/.purplemux/codex-launcher.js' --workspace-id 'ws-1'`);
  });

  it.each([
    ['gpt-6-astra', 'medium'],
    ['gpt-5.6-sol', 'high'],
  ])('passes %s with %s through the wrapper to the spawned Codex args', async (model, effort) => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT, buildCodexRuntimeArgs, codexProvider } = await importProvider();
    const expectedArgs = await buildCodexRuntimeArgs(undefined, undefined, { model, effort });
    expect(expectedArgs).toEqual(['--model', model, '-c', `model_reasoning_effort=${effort}`]);

    const command = await codexProvider.buildLaunchCommand({ workspaceId: 'ws-pins', model, effort });
    expect(command).toContain(`--model '${model}' --effort '${effort}'`);

    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, [
      '--workspace-id',
      'ws-pins',
      '--model',
      model,
      '--effort',
      effort,
    ], { status: 200, args: expectedArgs });

    expect(result.exitCode).toBe(0);
    expect(result.requestBody).toEqual({
      workspaceId: 'ws-pins',
      resumeSessionId: null,
      model,
      effort,
    });
    expect(result.codexArgs).toEqual(expectedArgs);
  });

  it('preserves pins, hooks, developer instructions, and permissions when resuming', async () => {
    state.skipPermissions = true;
    state.hookArgs = ['-c', 'hooks.SessionStart=[{hooks=[]}]'];
    const { CODEX_LAUNCHER_SCRIPT_CONTENT, buildCodexRuntimeArgs, codexProvider } = await importProvider();
    const sessionId = '01a008c1-bb96-71d1-9769-b63ff478fd9f';
    const promptPath = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-1', 'codex-prompt.md');
    await fs.mkdir(path.dirname(promptPath), { recursive: true });
    await fs.writeFile(promptPath, 'worker instructions');

    const command = await codexProvider.buildResumeCommand(sessionId, {
      workspaceId: 'ws-1',
      model: 'gpt-5.6-sol',
      effort: 'high',
    });

    expect(command).toContain(`--resume-session-id '${sessionId}'`);
    expect(command).toContain("--model 'gpt-5.6-sol' --effort 'high'");

    const expectedArgs = await buildCodexRuntimeArgs('ws-1', sessionId, {
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    expect(expectedArgs).toEqual([
      'resume',
      sessionId,
      '--model',
      'gpt-5.6-sol',
      '-c',
      'model_reasoning_effort=high',
      '-c',
      'hooks.SessionStart=[{hooks=[]}]',
      '-c',
      'developer_instructions="worker instructions"',
      '--yolo',
    ]);

    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, [
      '--workspace-id',
      'ws-1',
      '--resume-session-id',
      sessionId,
      '--model',
      'gpt-5.6-sol',
      '--effort',
      'high',
    ], { status: 200, args: expectedArgs });
    expect(result.exitCode).toBe(0);
    expect(result.requestBody).toEqual({
      workspaceId: 'ws-1',
      resumeSessionId: sessionId,
      model: 'gpt-5.6-sol',
      effort: 'high',
    });
    expect(result.codexArgs).toEqual(expectedArgs);
  });

  it('rejects invalid model and effort values at both wrapper and runtime boundaries', async () => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT, buildCodexRuntimeArgs, codexProvider } = await importProvider();

    await expect(codexProvider.buildLaunchCommand({ model: '' })).rejects.toThrow('Invalid Codex model');
    await expect(buildCodexRuntimeArgs(undefined, undefined, { model: '' })).rejects.toThrow('Invalid Codex model');
    await expect(codexProvider.buildLaunchCommand({ effort: 'ultra' })).rejects.toThrow('Invalid Codex reasoning effort');
    await expect(buildCodexRuntimeArgs(undefined, undefined, { effort: 'ultra' }))
      .rejects.toThrow('Invalid Codex reasoning effort');

    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, [
      '--model',
      'bad model; exit 1',
      '--effort',
      'medium',
    ], { status: 400 });
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('failed to get Codex launch args: HTTP 400');
    expect(result.codexArgs).toBeNull();
  });

  it.each([
    [['--model'], '--model requires a value'],
    [['--effort'], '--effort requires a value'],
    [['--model', '--effort', 'high'], '--model requires a value'],
  ])('rejects wrapper pins with missing values: %j', async (wrapperArgs, error) => {
    const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();

    const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, wrapperArgs, {
      status: 200,
      args: [],
    });

    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain(error);
    expect(result.requestBody).toBeUndefined();
    expect(result.codexArgs).toBeNull();
  });
});

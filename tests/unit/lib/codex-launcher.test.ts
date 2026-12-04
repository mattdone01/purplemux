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

/**
 * How the server answers the receipt: `statuses` in order, the last one again for any later receipt. The fake codex runs
 * until the receipts are settled: a final answer (not 503), or `settleAfter` 503 answers and then 1.5 s with no other.
 */
interface IReceiptAnswers {
  statuses: number[];
  settleAfter?: number;
}

const executeLauncher = async (
  launcherContent: string,
  wrapperArgs: string[],
  response: { status: number; args?: string[] },
  tokenEnv: Record<string, string> = { PMUX_TOKEN: 'workspace-token' },
  receipts?: IReceiptAnswers,
): Promise<ILauncherResult> => {
  const baseDir = path.join(mockHome.value, '.purplemux');
  const binDir = path.join(mockHome.value, 'bin');
  const launcherPath = path.join(baseDir, 'codex-launcher.js');
  const capturePath = path.join(mockHome.value, 'codex-args.json');
  const fakeCodexPath = path.join(binDir, 'codex');
  await fs.mkdir(baseDir, { recursive: true });
  await fs.mkdir(binDir, { recursive: true });
  await fs.writeFile(launcherPath, launcherContent, { mode: 0o700 });
  const settledPath = path.join(mockHome.value, 'receipts-settled');
  await fs.writeFile(
    fakeCodexPath,
    `#!${process.execPath}\nconst fs = require('fs');\nfs.writeFileSync(process.env.CODEX_ARGS_CAPTURE, JSON.stringify(process.argv.slice(2)));\n`
      + (receipts ? `const wait = setInterval(() => { if (fs.existsSync(${JSON.stringify(settledPath)})) clearInterval(wait); }, 20);\n` : ''),
    { mode: 0o700 },
  );
  let receiptCount = 0;
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const settle = () => { void fs.writeFile(settledPath, ''); };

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
        const statuses = receipts?.statuses ?? [200];
        const status = statuses[Math.min(receiptCount, statuses.length - 1)];
        receiptCount += 1;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(status === 200 ? { state: 'confirmed' } : { error: 'Codex launch confirmation rejected', state: status === 503 ? 'unread' : 'held' }));
        if (receipts && status !== 503) settle();
        if (receipts && status === 503 && receiptCount === receipts.settleAfter) settleTimer = setTimeout(settle, 1_500);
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
    clearTimeout(settleTimer);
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

  describe('the receipt is sent again while the server cannot read the proof (later_codex_unread_proof)', () => {
    const launch = ['--generation', 'g-1', '--workspace-id', 'ws-pins', '--tab-id', 'tab-pins', '--session-name', 'pt-ws-pins-pane-one-tab-pins'];
    const receiptsOf = (result: ILauncherResult) => result.requests.filter((r) => r.url === '/api/cli/codex/launch-confirm');

    it('after a 503 it sends the same receipt again, until it is confirmed', async () => {
      const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();
      const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, launch, { status: 200, args: [] }, undefined, { statuses: [503, 503, 200] });
      const sent = receiptsOf(result);
      expect(sent).toHaveLength(3);
      expect(new Set(sent.map((r) => JSON.stringify(r.body))).size).toBe(1);
      expect(result.stderr).toBe('');
      expect(result.exitCode).toBe(0);
    }, 30_000);

    it('stops at any other answer and says why', async () => {
      const { CODEX_LAUNCHER_SCRIPT_CONTENT } = await importProvider();
      const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, launch, { status: 200, args: [] }, undefined, { statuses: [503, 409] });
      expect(receiptsOf(result)).toHaveLength(2);
      expect(result.stderr).toContain('failed to confirm Codex launch: HTTP 409');
    }, 30_000);

    it('stops after 30 receipts, 500 ms apart', async () => {
      const { CODEX_LAUNCHER_SCRIPT_CONTENT, CODEX_LAUNCH_CONFIRM_ATTEMPTS, CODEX_LAUNCH_CONFIRM_RETRY_MS } = await importProvider();
      expect([CODEX_LAUNCH_CONFIRM_ATTEMPTS, CODEX_LAUNCH_CONFIRM_RETRY_MS]).toEqual([30, 500]);
      const from = performance.now();
      const result = await executeLauncher(CODEX_LAUNCHER_SCRIPT_CONTENT, launch, { status: 200, args: [] }, undefined, { statuses: [503], settleAfter: 30 });
      expect(receiptsOf(result)).toHaveLength(30);
      expect(performance.now() - from).toBeGreaterThan(29 * 500);
      expect(result.stderr).toContain('failed to confirm Codex launch: HTTP 503');
    }, 60_000);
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

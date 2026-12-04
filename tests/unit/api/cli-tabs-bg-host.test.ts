import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { IBackgroundJob } from '@/types/liveness';
import type { ITab } from '@/types/terminal';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';

const cli = vi.hoisted(() => ({
  authorizeWorkspace: vi.fn(),
  authorizeWorkspaceInput: vi.fn(),
  findTab: vi.fn(),
}));
const liveness = vi.hoisted(() => ({ registerJob: vi.fn(async (_job: IBackgroundJob) => {}) }));

vi.mock('@/lib/cli-utils', () => cli);
vi.mock('@/lib/liveness-manager', () => ({ getLivenessManager: () => liveness }));

const fakeResponse = () => {
  const state = { statusCode: 0, body: undefined as unknown };
  const res = {
    status(code: number) { state.statusCode = code; return this; },
    json(payload: unknown) { state.body = payload; return this; },
    setHeader() { return this; },
  } as unknown as NextApiResponse;
  return { state, res };
};

const hosts: Record<string, string | undefined> = { 'tab-remote': 'host-b-lan', 'tab-local': undefined, 'tab-other-remote': 'gpu-1' };
const tab = (id: string): ITab => ({
  id, name: id, order: 0, sessionName: `pt-ws-1-pane-a-${id}`, panelType: 'claude-code', ...(hosts[id] ? { host: hosts[id] } : {}),
});

const register = async (target: string, scope: Record<string, unknown>) => {
  cli.authorizeWorkspaceInput.mockResolvedValue({ type: 'workspace', workspaceId: 'ws-1', ...scope });
  const { state, res } = fakeResponse();
  const { default: handler } = await import('@/pages/api/cli/tabs/[tabId]/bg');
  await handler({ method: 'POST', query: { workspaceId: 'ws-1', tabId: target }, body: { pid: 157985 } } as unknown as NextApiRequest, res);
  return { state, job: liveness.registerJob.mock.calls.at(-1)?.[0] };
};

describe('tab bg add names the host the pid lives on (D63)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    cli.findTab.mockImplementation(async (ws: string, id: string) => (ws === 'ws-1' && id in hosts ? { workspaceId: ws, paneId: 'pane-a', tab: tab(id) } : null));
  });

  it('a remote tab registering its own pid names its host; a local tab marks itself local with host null', async () => {
    expect((await register('tab-remote', { tabId: 'tab-remote', tabVerified: true })).job).toMatchObject({ pid: 157985, host: 'host-b-lan' });
    const local = await register('tab-local', { tabId: 'tab-local', tabVerified: true });
    expect(local.state.statusCode).toBe(200);
    expect(local.job).toHaveProperty('host', null);
  });

  it('takes the verified caller tab\'s host over the target\'s: the pid was taken where the caller runs', async () => {
    expect((await register('tab-remote', { tabId: 'tab-local', tabVerified: true })).job).toHaveProperty('host', null);
    expect((await register('tab-local', { tabId: 'tab-remote', tabVerified: true })).job).toMatchObject({ host: 'host-b-lan' });
    expect((await register('tab-remote', { tabId: 'tab-other-remote', tabVerified: true })).job).toMatchObject({ host: 'gpu-1' });
  });

  it('uses the target tab\'s host when the token is not a verified tab', async () => {
    expect((await register('tab-remote', {})).job).toMatchObject({ host: 'host-b-lan' });
    expect((await register('tab-remote', { tabId: 'tab-local' })).job).toMatchObject({ host: 'host-b-lan' });
    expect((await register('tab-local', { type: 'admin' })).job).toHaveProperty('host', null);
  });

  it('refuses a registration from a verified caller tab that no longer exists, saying why', async () => {
    const { state } = await register('tab-remote', { tabId: 'tab-closed', tabVerified: true });
    expect(state.statusCode).toBe(409);
    expect(state.body).toMatchObject({ code: 'caller-tab-gone', error: expect.stringContaining('tab-closed no longer exists') });
    expect(liveness.registerJob).not.toHaveBeenCalled();
  });
});

describe('tab bg add: stderrFile and exitCodeFile are never in the server state directory (S10)', () => {
  let scratch = '';
  const state = path.join(os.homedir(), '.purplemux');
  const add = async (body: Record<string, unknown>) => {
    cli.authorizeWorkspaceInput.mockResolvedValue({ type: 'workspace', workspaceId: 'ws-1', tabId: 'tab-local', tabVerified: true });
    const { state: out, res } = fakeResponse();
    const { default: handler } = await import('@/pages/api/cli/tabs/[tabId]/bg');
    await handler({ method: 'POST', query: { workspaceId: 'ws-1', tabId: 'tab-local' }, body: { pid: 157985, ...body } } as unknown as NextApiRequest, res);
    return out as { statusCode: number; body: { code?: string; error?: string } };
  };

  beforeEach(() => {
    vi.clearAllMocks();
    cli.findTab.mockImplementation(async (ws: string, id: string) => (ws === 'ws-1' && id in hosts ? { workspaceId: ws, paneId: 'pane-a', tab: tab(id) } : null));
    scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-s10-bg-')));
    fs.mkdirSync(state, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(scratch, { recursive: true, force: true });
  });

  it('registers files in a scratch folder', async () => {
    const out = await add({ stderrFile: path.join(scratch, 'job.err'), exitCodeFile: path.join(scratch, 'job.exit') });
    expect(out.statusCode).toBe(200);
    expect(liveness.registerJob).toHaveBeenCalledWith(expect.objectContaining({ stderrFile: path.join(scratch, 'job.err') }));
  });

  it.each([
    ['a file in the state directory', () => path.join(state, 'cli-token')],
    // Up from the scratch folder to / by its own depth (a run folder adds one), then down: the '..' segments stay.
    ['a parent segment into it', () => [scratch, path.relative(scratch, '/'), path.relative('/', state), 'config.json'].join(path.sep)],
    ['a link to it', () => { fs.symlinkSync(state, path.join(scratch, 'st')); return path.join(scratch, 'st', 'cli-token'); }],
    ['NUL', () => path.join(scratch, 'job\0.err')],
  ])('refuses %s with path-not-allowed and registers nothing', async (_name, file) => {
    for (const field of ['stderrFile', 'exitCodeFile']) {
      const out = await add({ [field]: file() });
      expect(out.statusCode).toBe(400);
      expect(out.body).toMatchObject({ code: 'path-not-allowed', error: expect.stringContaining(field) });
      fs.rmSync(path.join(scratch, 'st'), { force: true });
    }
    expect(liveness.registerJob).not.toHaveBeenCalled();
  });

  it('keeps the absolute-path rule for a relative file', async () => {
    const out = await add({ stderrFile: 'job.err' });
    expect(out.statusCode).toBe(400);
    expect(out.body.error).toBe('stderrFile must be an absolute path');
  });

  describe('the files are judged where the job runs (S5b2-2d part 7c-4, T15)', () => {
    afterEach(() => {
      setAgentSide(LOCAL_AGENT_SIDE);
    });

    it('a local job whose file the agent side cannot resolve is not registered: 503 read-failed with the side\'s code', async () => {
      setAgentSide(null);
      const file = path.join(scratch, 'job.err');
      const out = await add({ stderrFile: file });
      expect(out.statusCode).toBe(503);
      expect(out.body).toEqual({ error: 'read-failed', code: 'ENOAGENTSIDE', stderrFile: file });
      expect(liveness.registerJob).not.toHaveBeenCalled();
    });

    it('#217 r1 (5): a refusal that is no could-not-run (EACCES, ELOOP, ENOTDIR) is a 400 with its own reason, never 503', async () => {
      const file = path.join(scratch, 'job.err');
      const failing = (code: string) =>
        setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, realpath: async () => { throw Object.assign(new Error(code), { code }); } } });
      try {
        for (const code of ['EACCES', 'ELOOP', 'ENOTDIR']) {
          failing(code);
          const out = await add({ stderrFile: file });
          expect(out.statusCode, code).toBe(400);
          expect(out.body, code).toEqual({
            error: `stderrFile is not allowed: the agents' user cannot resolve its real path (${code}); got ${JSON.stringify(file)}`,
            code: 'path-not-allowed',
          });
        }
        for (const code of ['ERUNNERLOST', 'ETIMEDOUT', 'EAGAIN']) {
          failing(code);
          const out = await add({ stderrFile: file });
          expect(out.statusCode, code).toBe(503);
          expect(out.body, code).toMatchObject({ error: 'read-failed', code });
        }
      } finally {
        setAgentSide(LOCAL_AGENT_SIDE);
      }
      expect(liveness.registerJob).not.toHaveBeenCalled();
    });

    it('a remote job\'s files are judged on their normalized text, with no call to this host\'s agent side', async () => {
      setAgentSide(null);
      const remote = async (body: Record<string, unknown>) => {
        cli.authorizeWorkspaceInput.mockResolvedValue({ type: 'workspace', workspaceId: 'ws-1', tabId: 'tab-remote', tabVerified: true });
        const { state: out, res } = fakeResponse();
        const { default: handler } = await import('@/pages/api/cli/tabs/[tabId]/bg');
        await handler({ method: 'POST', query: { workspaceId: 'ws-1', tabId: 'tab-remote' }, body: { pid: 157985, ...body } } as unknown as NextApiRequest, res);
        return out as { statusCode: number; body: { code?: string; error?: string } };
      };
      expect((await remote({ stderrFile: '/srv/jobs/j.err', exitCodeFile: '/srv/jobs/j.exit' })).statusCode).toBe(200);
      expect(liveness.registerJob).toHaveBeenCalledWith(expect.objectContaining({ host: 'host-b-lan', stderrFile: '/srv/jobs/j.err' }));
      for (const file of ['/proc/self/environ', '/srv/../proc/1/environ', path.join(state, 'cli-token')]) {
        const out = await remote({ exitCodeFile: file });
        expect(out.statusCode, file).toBe(400);
        expect(out.body, file).toMatchObject({ code: 'path-not-allowed' });
      }
    });
  });
});

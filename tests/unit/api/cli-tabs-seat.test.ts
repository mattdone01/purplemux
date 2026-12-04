import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { callRoute, drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';
import type { ILayoutData, ITab } from '@/types/terminal';

// ADR-0036 §1 (AC 1): `tab create --handoff <path> --rotate-at <N|off>` through the real create route, layout store
// and token checks in a scratch HOME.

const mockHome = vi.hoisted(() => ({ value: '' }));
const status = vi.hoisted(() => ({ registerTab: vi.fn(), registerSeat: vi.fn(), markAgentLaunch: vi.fn(), getAllForClient: () => ({}) }));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
vi.mock('@/lib/tmux', () => ({
  createSession: vi.fn(async () => {}),
  hasSession: vi.fn(async () => true),
  killSession: vi.fn(async () => {}),
  listSessions: vi.fn(async () => []),
  sendKeys: vi.fn(async () => {}),
  resolveExistingDir: vi.fn(async (cwd?: string) => cwd),
  workspaceSessionName: (wsId: string, paneId: string, tabId: string) => `pt-${wsId}-${paneId}-${tabId}`,
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => status }));
vi.mock('@/lib/agent-availability', () => ({ checkAgentAvailabilityForPanelType: vi.fn(async () => ({ ok: true })), toAgentAvailabilityError: vi.fn() }));
vi.mock('@/lib/agent-dispatch-policy', () => ({ checkAgentDispatchPolicy: vi.fn(async () => ({ ok: true })) }));
vi.mock('@/lib/agent-launch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/agent-launch')>()),
  buildFreshLaunchCommand: vi.fn(async () => undefined),
}));

type THandler = (req: NextApiRequest, res: NextApiResponse) => unknown;

const layoutFile = () => path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'layout.json');

const readTabs = async (): Promise<ITab[]> => {
  const { collectAllTabs } = await import('@/lib/layout-tree');
  return collectAllTabs((JSON.parse(await fs.readFile(layoutFile(), 'utf-8')) as ILayoutData).root);
};

describe('POST /api/cli/tabs: a seat (ADR-0036 §1)', () => {
  let create: THandler;
  let token: string;
  const post = (body: Record<string, unknown>) =>
    callRoute(create, { method: 'POST', headers: { 'x-pmux-token': token }, body: { workspaceId: 'ws-a', panelType: 'claude-code', launch: false, ...body } });

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    status.registerSeat.mockClear();
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-tab-seat-'));
    await writeFixture(mockHome.value, [{ id: 'ws-a', name: 'alpha', tabs: [{ id: 'tab-o', name: 'orchestrator' }], orchestratorTabId: 'tab-o' }]);
    const { ensureTabToken } = await import('@/lib/tab-token');
    token = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-o' }, 'pt-ws-a-pane-1-tab-o');
    create = (await import('@/pages/api/cli/tabs')).default;
  });

  afterEach(async () => {
    await drainRouteLocks();
    resetRouteGlobals();
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  it('stores the handoff path and the tab\'s threshold, answers them and opens the seat item', async () => {
    // ADR-0036 §7: the workspace's seats folder (S10: a handoff stays inside the seat's roots)
    const seats = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'seats');
    const r = await post({ name: 'v2-kit', handoff: `${seats}/kit/../kit/handoff.md`, rotateAt: '200000' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body).toMatchObject({ handoffPath: `${seats}/kit/handoff.md`, rotateAt: 200_000 });
    const stored = (await readTabs()).find((tab) => tab.id === r.body.tabId)!;
    expect(stored).toMatchObject({ handoffPath: `${seats}/kit/handoff.md`, rotateAt: 200_000 });
    expect(status.registerSeat).toHaveBeenCalledWith(r.body.tabId);
    const off = await post({ handoff: `${seats}/h.md`, rotateAt: 'off' });
    expect(off.body).toMatchObject({ rotateAt: 'off' });
  });

  it('S10: refuses a handoff outside the seat roots with 400 path-not-allowed, and creates nothing', async () => {
    const before = (await readTabs()).length;
    const seats = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'seats');
    for (const handoff of ['/etc/passwd', `${seats}/../../../cli-token`, path.join(mockHome.value, '.purplemux', 'cli-token')]) {
      const r = await post({ handoff });
      expect(r.status, handoff).toBe(400);
      expect(r.body).toMatchObject({ code: 'path-not-allowed', error: expect.stringContaining('handoff must be inside') });
    }
    expect((await readTabs()).length).toBe(before);
  });

  it('a handoff whose real path the agent side cannot give is 503 read-failed with the side\'s code, and creates nothing (7c-4)', async () => {
    const before = (await readTabs()).length;
    const { setAgentSide } = await import('@/lib/agent-side');
    const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
    const lost = Object.assign(new Error('runner lost'), { code: 'ERUNNERLOST' });
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, realpath: async () => { throw lost; } } });
    try {
      const handoff = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'seats', 'kit', 'handoff.md');
      const r = await post({ handoff });
      expect(r.status, JSON.stringify(r.body)).toBe(503);
      expect(r.body).toEqual({ error: 'read-failed', code: 'ERUNNERLOST', handoff });
    } finally {
      setAgentSide(LOCAL_AGENT_SIDE);
    }
    expect((await readTabs()).length).toBe(before);
    expect(status.registerSeat).not.toHaveBeenCalled();
  });

  it('#217 r1 (4): a PMUX_AGENT_USER that names no user is a 400 with its reason before any agent-side call, and creates nothing', async () => {
    const before = (await readTabs()).length;
    const { setAgentSide } = await import('@/lib/agent-side');
    const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
    const calls: string[] = [];
    const files = Object.fromEntries(Object.entries(LOCAL_AGENT_SIDE.files).map(([name, call]) => [name, (...args: unknown[]) => {
      calls.push(name);
      return (call as (...a: unknown[]) => unknown)(...args);
    }]));
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: files as unknown as typeof LOCAL_AGENT_SIDE.files });
    vi.stubEnv('PMUX_AGENT_USER', 'no-such-user-217');
    try {
      const handoff = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'seats', 'kit', 'handoff.md');
      const r = await post({ handoff });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body).toEqual({
        error: `handoff is not allowed: PMUX_AGENT_USER=no-such-user-217 names no user on this host; got ${JSON.stringify(handoff)}`,
        code: 'path-not-allowed',
      });
      expect(calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      setAgentSide(LOCAL_AGENT_SIDE);
    }
    expect((await readTabs()).length).toBe(before);
    expect(status.registerSeat).not.toHaveBeenCalled();
  });

  it('#217 r1 (5): a handoff the agents\' user cannot resolve (EACCES) is a 400 with that reason, never 503', async () => {
    const before = (await readTabs()).length;
    const { setAgentSide } = await import('@/lib/agent-side');
    const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
    setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...LOCAL_AGENT_SIDE.files, realpath: async () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } } });
    try {
      const handoff = path.join(mockHome.value, '.purplemux', 'workspaces', 'ws-a', 'seats', 'kit', 'handoff.md');
      const r = await post({ handoff });
      expect(r.status, JSON.stringify(r.body)).toBe(400);
      expect(r.body).toEqual({
        error: `handoff is not allowed: the agents' user cannot resolve its real path (EACCES); got ${JSON.stringify(handoff)}`,
        code: 'path-not-allowed',
      });
    } finally {
      setAgentSide(LOCAL_AGENT_SIDE);
    }
    expect((await readTabs()).length).toBe(before);
  });

  it('a tab without --handoff is no seat', async () => {
    const r = await post({ name: 'lane' });
    expect(r.status).toBe(201);
    expect(r.body.handoffPath).toBeUndefined();
    expect((await readTabs()).find((tab) => tab.id === r.body.tabId)?.handoffPath).toBeUndefined();
    expect(status.registerSeat).not.toHaveBeenCalled();
  });

  it.each([
    ['a relative path', { handoff: 'seats/kit/handoff.md' }, 'handoff must be an absolute path'],
    ['a path with a control character', { handoff: '/srv/h\u0007.md' }, 'one printable path'],
    ['--rotate-at without --handoff', { rotateAt: '200000' }, 'rotateAt needs handoff'],
    ['a threshold under 50,000', { handoff: '/srv/h.md', rotateAt: '49999' }, 'from 50000 to 900000'],
    ['a threshold over 900,000', { handoff: '/srv/h.md', rotateAt: 900_001 }, 'from 50000 to 900000'],
  ])('refuses %s with 400 and nothing created', async (_label, body, error) => {
    const before = (await readTabs()).length;
    const r = await post(body);
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ code: 'invalid-request', error: expect.stringContaining(error) });
    expect((await readTabs()).length).toBe(before);
  });
});

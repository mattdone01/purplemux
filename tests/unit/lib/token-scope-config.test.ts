import { beforeEach, describe, expect, it, vi } from 'vitest';

const logs = vi.hoisted(() => ({ warn: [] as string[], info: [] as string[] }));
const config = vi.hoisted(() => ({ values: {} as Record<string, string>, fail: false }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: (m: string) => logs.warn.push(m), info: (m: string) => logs.info.push(m), error: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/fleet-config-store', () => ({
  readFleetConfig: async () => {
    if (config.fail) throw new Error('EACCES');
    return config.values;
  },
  valueOf: (state: Record<string, string>, key: string) => (key in state ? { value: state[key] } : null),
}));

const load = async () => {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  delete g.__ptTokenFileMode;
  delete g.__ptTokenScopeLogged;
  delete g.__ptTokenFileUses;
  return import('@/lib/token-scope-config');
};

const settle = () => new Promise((r) => setTimeout(r, 0));

describe('token scoping fleet keys', () => {
  beforeEach(() => {
    logs.warn = [];
    logs.info = [];
    config.values = {};
    config.fail = false;
  });

  it('parses the token-file mode: unset and invalid read as warn', async () => {
    const t = await load();
    expect(t.parseTokenFileMode(null)).toEqual({ mode: 'warn', problem: null });
    expect(t.parseTokenFileMode(' block ')).toEqual({ mode: 'block', problem: null });
    expect(t.parseTokenFileMode('strict')).toMatchObject({ mode: 'warn', problem: expect.stringContaining('not off, warn, block') });
  });

  it.each([
    ['auth.token-file.mode', 'block', null],
    ['auth.token-file.mode', 'on', 'auth.token-file.mode must be off, warn, block, got "on"'],
    ['auth.other', 'off', 'auth.other is not a key: auth.token-file.mode'],
    ['deploy.deployer', 'ws-a/tab-b', null],
    ['deploy.deployer', 'tab-b', 'deploy.deployer must be <workspaceId>/<tabId> (ws-.../tab-...), got "tab-b"'],
    ['deploy.other', 'x', 'deploy.other is not a key: deploy.deployer'],
    ['mission.receipt.mode', 'x', null],
  ])('the write check of %s = %s', async (key, value, refusal) => {
    expect((await load()).tokenScopeValueRefusal(key, value)).toBe(refusal);
  });

  it('reads warn before the first read completes, then the stored mode', async () => {
    config.values = { 'auth.token-file.mode': 'block' };
    const t = await load();
    expect(t.tokenFileModeNow(1_000)).toBe('warn');
    await settle();
    expect(t.tokenFileModeNow(1_001)).toBe('block');
  });

  it('reads warn when the fleet config cannot be read, and says so once', async () => {
    config.fail = true;
    const t = await load();
    expect(await t.readTokenFileMode()).toBe('warn');
    expect(await t.readTokenFileMode()).toBe('warn');
    expect(logs.warn.filter((l) => l.includes('could not be read'))).toHaveLength(1);
  });

  it('logs the first use of a route, then one line a minute with the count; off logs nothing', async () => {
    const t = await load();
    expect(t.noteTokenFileUse('admin', 'GET /api/cli/tabs', 0)).toBe('warn');
    t.noteTokenFileUse('admin', 'GET /api/cli/tabs', 10_000);
    t.noteTokenFileUse('admin', 'GET /api/cli/tabs', 20_000);
    expect(logs.warn).toHaveLength(1);
    expect(logs.warn[0]).toContain('token file used: admin token for GET /api/cli/tabs (auth.token-file.mode warn; expected: PMUX_TAB_TOKEN in a tab, or a service token outside one)');
    t.noteTokenFileUse('admin', 'GET /api/cli/tabs', 60_000);
    expect(logs.warn[1]).toContain('admin token for GET /api/cli/tabs, 3 more in 60 s');
    await settle();
    config.values = { 'auth.token-file.mode': 'off' };
    const off = await load();
    off.tokenFileModeNow(0);
    await settle();
    logs.warn = [];
    expect(off.noteTokenFileUse('workspace', 'GET /api/cli/x', 1)).toBe('off');
    expect(logs.warn).toEqual([]);
  });

  it('keeps at most USE_COUNTERS_MAX counters: past it the oldest goes first, so a route id cannot grow the map', async () => {
    const t = await load();
    for (let i = 0; i <= t.USE_COUNTERS_MAX; i++) t.noteTokenFileUse('workspace', `GET /api/cli/tabs/tab-${i}/status`, i);
    const uses = (globalThis as { __ptTokenFileUses?: Map<string, unknown> }).__ptTokenFileUses!;
    expect(uses.size).toBe(t.USE_COUNTERS_MAX);
    expect(uses.has('workspace GET /api/cli/tabs/tab-0/status')).toBe(false);
    expect(uses.has(`workspace GET /api/cli/tabs/tab-${t.USE_COUNTERS_MAX}/status`)).toBe(true);
    logs.warn = [];
    t.noteTokenFileUse('workspace', 'GET /api/cli/tabs/tab-0/status', 600);
    expect(logs.warn).toHaveLength(1);
  });

  it('counts each admin-token use per route on its own counter, one line a minute; off logs nothing', async () => {
    const t = await load();
    t.noteAdminTokenUse('GET /api/cli/tabs', 0);
    t.noteAdminTokenUse('GET /api/cli/tabs', 30_000);
    t.noteTokenFileUse('admin', 'GET /api/cli/tabs', 30_000);
    t.noteAdminTokenUse('GET /api/cli/leases', 30_000);
    t.noteAdminTokenUse('GET /api/cli/tabs', 61_000);
    expect(logs.info).toEqual([
      'admin token used: GET /api/cli/tabs (expected a tab or a service token)',
      'admin token used: GET /api/cli/leases (expected a tab or a service token)',
      'admin token used: GET /api/cli/tabs, 2 more in 61 s',
    ]);
    expect(logs.warn).toHaveLength(1);
    await settle();
    config.values = { 'auth.token-file.mode': 'off' };
    const off = await load();
    off.tokenFileModeNow(0);
    await settle();
    logs.info = [];
    off.noteAdminTokenUse('GET /api/cli/tabs', 1);
    expect(logs.info).toEqual([]);
  });

  it('names the deployer tab from deploy.deployer, and nobody when it is unset or invalid', async () => {
    const t = await load();
    expect(await t.isDeployerTab('ws-a', 'tab-b')).toBe(false);
    config.values = { 'deploy.deployer': 'ws-a/tab-b' };
    expect(await t.isDeployerTab('ws-a', 'tab-b')).toBe(true);
    expect(await t.isDeployerTab('ws-a', 'tab-c')).toBe(false);
    config.values = { 'deploy.deployer': 'nonsense' };
    expect(await t.readDeployer()).toBeNull();
    expect(logs.warn.join('\n')).toContain('no tab holds the deployer role');
  });
});

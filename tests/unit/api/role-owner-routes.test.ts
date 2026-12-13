import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortfolioStore } from '@/lib/portfolio-store';
import { ROLES, type TRole } from '@/lib/role-holders';
import { ADVISOR_ROLE_KEY } from '@/lib/mission-owner-gate';
import { GRANTABLE_KEYS } from '@/lib/role-grant';
import { callRoute, drainRouteLocks, resetRouteGlobals, writeFixture } from './leases-harness';

// Token scoping: a role granted to one tab works for every agent on the host, so no tab role
// carries an owner-level power. For every role, a launch-verified tab that really holds it (each role read from its
// own source) calls the owner-level routes with its own tab token, and each call is refused and writes nothing.

const mockHome = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  hasSession: vi.fn(async () => true),
  listSessions: vi.fn(async () => []),
}));
vi.mock('@/lib/sync-server', () => ({ broadcastSync: vi.fn() }));

const HOLDER = { workspaceId: 'ws-a', tabId: 'tab-h' };
const HOLDER_VALUE = `${HOLDER.workspaceId}/${HOLDER.tabId}`;

/** Make the holder tab hold `role`, from the source the role is read from, and no other role. */
const grantRole = async (role: TRole): Promise<void> => {
  const coordinates = role === 'orchestrator' || role === 'scrum-master';
  await writeFixture(mockHome.value, [
    { id: 'ws-a', name: 'Alpha', tabs: [{ id: 'tab-h', name: 'holder' }, { id: 'tab-o', name: 'orch' }, { id: 'tab-w', name: 'worker' }],
      orchestratorTabId: coordinates ? 'tab-h' : 'tab-o' },
  ]);
  const store = new PortfolioStore(':memory:');
  (globalThis as { __ptPortfolioStore?: PortfolioStore }).__ptPortfolioStore = store;
  if (role === 'scrum-master') store.select('human-a', { managerWorkspaceId: 'ws-a', managerTabId: 'tab-h', workspaceIds: ['ws-a'] });
  const key = ({ 'owner-chat': GRANTABLE_KEYS[0], deployer: GRANTABLE_KEYS[1], advisor: ADVISOR_ROLE_KEY } as Partial<Record<TRole, string>>)[role];
  if (key) {
    // The state an owner's R7 answer leaves: the server wrote the key as itself.
    const { mutateFleetConfig, setValue } = await import('@/lib/fleet-config-store');
    await mutateFleetConfig((state) => setValue(state, { key, value: HOLDER_VALUE },
      { workspaceId: null, tabId: null, admin: false, role: 'owner-answer', answerId: 'ans-f8' }, Date.now()));
  }
};

const routes = async () => ({
  serviceTokens: (await import('@/pages/api/cli/service-tokens')).default,
  grantIssue: (await import('@/pages/api/grants/index')).default,
  configSet: (await import('@/pages/api/cli/fleet-config/[key]')).default,
  ownerAnswer: (await import('@/pages/api/mission-control/items/[itemId]/answers')).default,
  leaseBreak: (await import('@/pages/api/cli/leases/break')).default,
  leaseAcquire: (await import('@/pages/api/cli/leases/acquire')).default,
});

describe('no tab role reaches an owner-level route', () => {
  let token: string;
  let workerToken: string;

  beforeEach(async () => {
    vi.resetModules();
    resetRouteGlobals();
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-role-owner-'));
  });

  afterEach(async () => {
    await drainRouteLocks();
    resetRouteGlobals();
    delete (globalThis as { __ptPortfolioStore?: PortfolioStore }).__ptPortfolioStore;
    await fs.rm(mockHome.value, { recursive: true, force: true });
  });

  const setUp = async (role: TRole) => {
    await grantRole(role);
    const { ensureTabToken } = await import('@/lib/tab-token');
    token = await ensureTabToken(HOLDER, 'pt-ws-a-pane-1-tab-h');
    workerToken = await ensureTabToken({ workspaceId: 'ws-a', tabId: 'tab-w' }, 'pt-ws-a-pane-1-tab-w');
    const { defaultRoleHolderDeps, resolveRole } = await import('@/lib/role-holders');
    const held = await resolveRole(await defaultRoleHolderDeps(), role, 'ws-a');
    // The fixture is real: the role's own source names the holder tab.
    expect(held).toMatchObject({ status: 'held', holder: { workspaceId: 'ws-a', tabId: 'tab-h' } });
    return routes();
  };

  it.each(ROLES)('the %s holder is refused service-token issue, grant issue, an owner answer and a config set of every grantable key', async (role) => {
    const r = await setUp(role);
    const headers = { 'x-pmux-token': token };

    const issue = await callRoute(r.serviceTokens, { method: 'POST', headers, body: { name: 'f8-probe', routes: ['tabs'] } });
    expect(issue.status).toBe(403);
    const { listServiceTokens } = await import('@/lib/service-token');
    expect(listServiceTokens()).toEqual([]);

    const grant = await callRoute(r.grantIssue, { method: 'POST', headers, body: { granteeWorkspaceId: 'ws-a', granteeTabId: 'tab-h', targetWorkspaceId: 'ws-a' } });
    expect(grant.status).toBe(401);
    await expect(fs.access(path.join(mockHome.value, '.purplemux', 'grants.json'))).rejects.toThrow();

    const answer = await callRoute(r.ownerAnswer, { method: 'POST', headers, query: { itemId: 'role-grant-f8' }, body: { choice: 'yes' } });
    expect(answer.status).toBe(401);

    const { readFleetConfig, valueOf } = await import('@/lib/fleet-config-store');
    for (const key of GRANTABLE_KEYS) {
      const before = valueOf(await readFleetConfig(), key)?.value ?? null;
      const set = await callRoute(r.configSet, { method: 'PUT', headers, query: { key }, body: { value: 'ws-a/tab-w' } });
      expect({ key, status: set.status, code: set.body.code }).toEqual({ key, status: 403, code: 'forbidden' });
      const unset = await callRoute(r.configSet, { method: 'DELETE', headers, query: { key }, body: {} });
      expect({ key, status: unset.status }).toEqual({ key, status: 403 });
      expect(valueOf(await readFleetConfig(), key)?.value ?? null).toBe(before);
    }
  });

  // Lease break: the admin token's, and since ADR-0047 (an owner order) the Portfolio Scrum Master's, with a reason
  // and an audit line. Every other role is refused, and so is the deployer for any lease but its own deploy lease.
  it.each(ROLES)('the %s holder breaks another tab\'s lease only when it is the Portfolio Scrum Master (ADR-0047)', async (role) => {
    const r = await setUp(role);
    const taken = await callRoute(r.leaseAcquire, { method: 'POST', headers: { 'x-pmux-token': workerToken }, body: { name: 'merge:acme/f8' } });
    expect(taken.status).toBe(200);
    const broken = await callRoute(r.leaseBreak, { method: 'POST', headers: { 'x-pmux-token': token }, body: { name: 'merge:acme/f8', reason: 'f8 probe' } });
    const { readLeaseState } = await import('@/lib/lease-store');
    const stillHeld = (await readLeaseState()).leases.some((l) => l.name === 'merge:acme/f8');
    if (role === 'scrum-master') {
      expect({ status: broken.status, stillHeld }).toEqual({ status: 200, stillHeld: false });
    } else {
      expect({ status: broken.status, stillHeld }).toEqual({ status: 403, stillHeld: true });
    }
  });
});

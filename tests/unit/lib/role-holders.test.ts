import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ROLE_NAME_MODE, ROLE_NAME_MODE_KEY, holderWords, isRole, parseRoleNameMode, resolveRole, roleNameMismatch,
  roleNameModeRefusal, rolesNamedBy, type IRoleHolderDeps,
} from '@/lib/role-holders';

// mc-receipts R2 (design §2, M11): one resolver for the three roles. The live fleet of 3 Dec is the fixture: the
// workspace named "Scrum Master" (ws-lfWyYT) is the owner's chat, tab-BVyJY2; the selected Scrum Master is ws-SpQPPj
// "Flow", tab-dBMEnw.

class Fleet {
  ownerChat: string | null = null;
  seat: { workspaceId: string; tabId: string } | null = { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' };
  workspaces = new Map<string, { name: string; orchestrator: string | null }>([
    ['ws-lfWyYT', { name: 'Scrum Master', orchestrator: 'tab-BVyJY2' }],
    ['ws-SpQPPj', { name: 'Flow', orchestrator: 'tab-dBMEnw' }],
    ['ws-L-ii_b', { name: 'PurpleMux Fixes', orchestrator: 'tab-nQ-J-V' }],
    ['ws-idle01', { name: 'Orchestrator sandbox', orchestrator: null }],
  ]);
  tabs = new Map<string, string>([['tab-BVyJY2', 'owner chat'], ['tab-dBMEnw', 'scrum'], ['tab-nQ-J-V', 'lead']]);
  live = new Set(['ws-lfWyYT/tab-BVyJY2', 'ws-SpQPPj/tab-dBMEnw', 'ws-L-ii_b/tab-nQ-J-V']);
  uncertain = new Set<string>();
  broken: Partial<Record<keyof IRoleHolderDeps, boolean>> = {};

  deps(): IRoleHolderDeps {
    const guard = (k: keyof IRoleHolderDeps) => { if (this.broken[k]) throw new Error(`${k} down`); };
    return {
      ownerChatValue: async () => { guard('ownerChatValue'); return this.ownerChat; },
      scrumMasterSeat: async () => { guard('scrumMasterSeat'); return this.seat; },
      orchestration: async (ws) => {
        guard('orchestration');
        const w = this.workspaces.get(ws);
        return { exists: !!w, tabId: w?.orchestrator ?? null };
      },
      workspaceName: async (ws) => { guard('workspaceName'); return this.workspaces.get(ws)?.name ?? null; },
      tabName: async (_ws, tab) => { guard('tabName'); return this.tabs.get(tab) ?? null; },
      tabState: async (ws, tab) => {
        guard('tabState');
        if (this.live.has(`${ws}/${tab}`)) return 'live';
        return this.uncertain.has(ws) ? 'unknown' : 'closed';
      },
    };
  }
}

describe('resolveRole (design §2)', () => {
  it('reads the Scrum Master from the portfolio selection, never from a workspace name (M11)', async () => {
    const f = new Fleet();
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toEqual({
      role: 'scrum-master', status: 'held', source: 'portfolio-selection',
      holder: { workspaceId: 'ws-SpQPPj', workspaceName: 'Flow', tabId: 'tab-dBMEnw', tabName: 'scrum', live: true },
    });
    f.seat = null;
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({
      status: 'unheld', reason: 'no-portfolio-selection', source: 'portfolio-selection',
    });
  });

  it('reads the owner chat from mission.opener.owner-chat: unset and malformed are unheld', async () => {
    const f = new Fleet();
    await expect(resolveRole(f.deps(), 'owner-chat')).resolves.toMatchObject({
      status: 'unheld', reason: 'owner-chat-unset', source: 'fleet-config:mission.opener.owner-chat',
      detail: 'the fleet key mission.opener.owner-chat is not set',
    });
    f.ownerChat = 'Scrum Master';
    await expect(resolveRole(f.deps(), 'owner-chat')).resolves.toMatchObject({
      status: 'unheld', reason: 'owner-chat-invalid', detail: expect.stringContaining('"Scrum Master"'),
    });
    f.ownerChat = 'ws-lfWyYT/tab-BVyJY2';
    await expect(resolveRole(f.deps(), 'owner-chat')).resolves.toMatchObject({
      status: 'held', holder: { workspaceId: 'ws-lfWyYT', tabId: 'tab-BVyJY2', workspaceName: 'Scrum Master', live: true },
    });
  });

  it('reads an orchestrator from one workspace id: required, missing workspace and orchestration off are unheld', async () => {
    const f = new Fleet();
    await expect(resolveRole(f.deps(), 'orchestrator', 'ws-L-ii_b')).resolves.toMatchObject({
      status: 'held', source: 'workspace-orchestration', holder: { workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' },
    });
    await expect(resolveRole(f.deps(), 'orchestrator')).resolves.toMatchObject({ status: 'unheld', reason: 'workspace-required' });
    await expect(resolveRole(f.deps(), 'orchestrator', 'ws-nope')).resolves.toMatchObject({ status: 'unheld', reason: 'workspace-not-found', workspaceId: 'ws-nope' });
    await expect(resolveRole(f.deps(), 'orchestrator', 'ws-idle01')).resolves.toMatchObject({ status: 'unheld', reason: 'orchestration-off' });
  });

  it('names a holder that is not live (false) or whose layout is unreadable (null): the role stays held', async () => {
    const f = new Fleet();
    f.live.delete('ws-SpQPPj/tab-dBMEnw');
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({ status: 'held', holder: { tabId: 'tab-dBMEnw', live: false } });
    f.uncertain.add('ws-SpQPPj');
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({ status: 'held', holder: { live: null } });
  });

  it('never throws: an unreadable source is unheld source-unreadable; an unreadable name or liveness reads null', async () => {
    const f = new Fleet();
    f.broken.ownerChatValue = true;
    await expect(resolveRole(f.deps(), 'owner-chat')).resolves.toMatchObject({
      status: 'unheld', reason: 'source-unreadable', detail: expect.stringContaining('ownerChatValue down'),
    });
    f.broken = { workspaceName: true, tabName: true, tabState: true };
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({
      status: 'held', holder: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw', workspaceName: null, tabName: null, live: null },
    });
  });

  it('a new selection moves the role at the next read', async () => {
    const f = new Fleet();
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({ holder: { tabId: 'tab-dBMEnw' } });
    f.seat = { workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' };
    await expect(resolveRole(f.deps(), 'scrum-master')).resolves.toMatchObject({ holder: { workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' } });
  });
});

describe('the name trap (design §2, M11)', () => {
  it('folds case, spaces, hyphens and underscores into the role words', () => {
    expect(rolesNamedBy('Scrum Master')).toEqual(['scrum-master']);
    expect(rolesNamedBy('SCRUM_master desk')).toEqual(['scrum-master']);
    expect(rolesNamedBy('Owner desk')).toEqual(['owner-chat']);
    expect(rolesNamedBy('Orchestrator sandbox')).toEqual(['orchestrator']);
    expect(rolesNamedBy('Flow')).toEqual([]);
  });

  it('names the workspace, the role, the real holder and the address to use', async () => {
    const f = new Fleet();
    const m = await roleNameMismatch(f.deps(), 'ws-lfWyYT', 'Scrum Master');
    expect(m?.message).toBe('workspace "Scrum Master" (ws-lfWyYT) does not hold scrum-master; holder ws-SpQPPj/tab-dBMEnw (Flow): use --to-role scrum-master');
    expect(await roleNameMismatch(f.deps(), 'ws-SpQPPj', 'Scrum Master')).toBeNull();
    expect(await roleNameMismatch(f.deps(), 'ws-SpQPPj', 'Flow')).toBeNull();
    expect(await roleNameMismatch(f.deps(), 'ws-SpQPPj', null)).toBeNull();
  });

  it('says nobody holds an unheld role, and holds an orchestrator name only with an enabled orchestrator', async () => {
    const f = new Fleet();
    expect((await roleNameMismatch(f.deps(), 'ws-lfWyYT', 'Owner desk'))?.message)
      .toBe('workspace "Owner desk" (ws-lfWyYT) does not hold owner-chat; holder nobody (owner-chat-unset): use --to-role owner-chat');
    f.ownerChat = 'ws-lfWyYT/tab-BVyJY2';
    expect(await roleNameMismatch(f.deps(), 'ws-lfWyYT', 'Owner desk')).toBeNull();
    expect((await roleNameMismatch(f.deps(), 'ws-idle01', 'Orchestrator sandbox'))?.message)
      .toBe('workspace "Orchestrator sandbox" (ws-idle01) does not hold orchestrator; holder nobody (orchestration-off): use --to-role orchestrator -w ws-idle01');
  });

  it('reads the mode off | warn | block, unset or unknown as warn, and refuses a bad write', () => {
    expect(DEFAULT_ROLE_NAME_MODE).toBe('warn');
    expect(parseRoleNameMode(null)).toBe('warn');
    expect(parseRoleNameMode('block')).toBe('block');
    expect(parseRoleNameMode(' off ')).toBe('off');
    expect(parseRoleNameMode('loud')).toBe('warn');
    expect(roleNameModeRefusal(ROLE_NAME_MODE_KEY, 'block')).toBeNull();
    expect(roleNameModeRefusal(ROLE_NAME_MODE_KEY, 'loud')).toBe('note.role-name.mode must be off, warn, block, got "loud"');
    expect(roleNameModeRefusal('other.key', 'loud')).toBeNull();
  });

  it('isRole and holderWords', () => {
    expect(isRole('scrum-master')).toBe(true);
    expect(isRole('Scrum Master')).toBe(false);
    expect(isRole('constructor')).toBe(false);
    expect(holderWords({ role: 'scrum-master', status: 'unheld', reason: 'no-portfolio-selection', detail: '', source: '', workspaceId: null }))
      .toBe('nobody (no-portfolio-selection)');
  });
});

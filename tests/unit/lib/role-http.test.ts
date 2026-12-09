import { describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';
import type { IAddressLookupDeps } from '@/lib/address-lookup';
import { answerRoleAddress, answerRoleAddressLookup, answerRoleShow } from '@/lib/role-http';
import type { IRoleHolderDeps } from '@/lib/role-holders';

// mc-receipts R2: `role show` and `tab address --role` over the M11 fleet (design §2).

const caller = { scope: { type: 'workspace', workspaceId: 'ws-L-ii_b' }, workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V', tabName: 'lead',
  verified: true, identity: 'launch', admin: false } as unknown as ICaller;
const admin = { scope: { type: 'admin' }, workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true } as unknown as ICaller;

const deps = (over: Partial<IRoleHolderDeps> = {}): IRoleHolderDeps => ({
  ownerChatValue: async () => null,
  scrumMasterSeat: async () => ({ workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }),
  orchestration: async (ws) => ({ exists: ws !== 'ws-nope', tabId: ws === 'ws-L-ii_b' ? 'tab-nQ-J-V' : null }),
  workspaceName: async (ws) => ({ 'ws-SpQPPj': 'Flow', 'ws-L-ii_b': 'PurpleMux Fixes' } as Record<string, string>)[ws] ?? null,
  tabName: async () => null,
  tabState: async () => 'live',
  ...over,
});

describe('role show', () => {
  it('answers every role, the orchestrator of the caller\'s own workspace, held or unheld with its source', async () => {
    const answer = await answerRoleShow(deps(), caller, {});
    expect(answer.status).toBe(200);
    expect(answer.body.roles).toEqual([
      expect.objectContaining({ role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', source: 'fleet-config:mission.opener.owner-chat' }),
      expect.objectContaining({ role: 'scrum-master', status: 'held', source: 'portfolio-selection',
        holder: expect.objectContaining({ workspaceId: 'ws-SpQPPj', workspaceName: 'Flow', tabId: 'tab-dBMEnw' }) }),
      expect.objectContaining({ role: 'orchestrator', status: 'held', holder: expect.objectContaining({ workspaceId: 'ws-L-ii_b', tabId: 'tab-nQ-J-V' }) }),
      expect.objectContaining({ role: 'advisor', status: 'unheld', reason: 'advisor-unset', source: 'fleet-config:mission.role.advisor' }),
      expect.objectContaining({ role: 'deployer', status: 'unheld', reason: 'deployer-unset', source: 'fleet-config:deploy.deployer' }),
    ]);
  });

  it('answers one role, in a named workspace, and the admin token names its workspace', async () => {
    expect((await answerRoleShow(deps(), caller, { role: 'orchestrator', workspaceId: 'ws-SpQPPj' })).body.roles)
      .toEqual([expect.objectContaining({ role: 'orchestrator', status: 'unheld', reason: 'orchestration-off' })]);
    expect((await answerRoleShow(deps(), admin, { role: 'orchestrator' })).body.roles)
      .toEqual([expect.objectContaining({ status: 'unheld', reason: 'workspace-required' })]);
  });

  it('refuses an unknown role or a malformed workspace id: 400 role-invalid', async () => {
    expect(await answerRoleShow(deps(), caller, { role: 'Scrum Master' })).toEqual({
      status: 400, body: { code: 'role-invalid', error: 'role must be one of owner-chat, scrum-master, orchestrator, advisor, deployer, got "Scrum Master"' },
    });
    expect((await answerRoleShow(deps(), caller, { role: 'orchestrator', workspaceId: 'Flow' })).body.code).toBe('role-invalid');
  });
});

describe('tab address --role', () => {
  it('looks up the holder\'s address through the tab address lookup and names the role and source', async () => {
    const lookup = vi.fn(async () => ({ status: 200, body: { tabId: 'tab-dBMEnw', workspaceId: 'ws-SpQPPj', address: 'uds:/tmp/x' } }));
    const answer = await answerRoleAddress(deps(), lookup, caller, { role: 'scrum-master' });
    expect(lookup).toHaveBeenCalledWith({ workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' });
    expect(answer).toMatchObject({ status: 200, body: { address: 'uds:/tmp/x', role: 'scrum-master', source: 'portfolio-selection',
      holder: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' } } });
  });

  it('keeps the lookup\'s refusal and adds the role to it', async () => {
    const lookup = vi.fn(async () => ({ status: 403, body: { code: 'address-not-lead-pair', error: 'no' } }));
    expect(await answerRoleAddress(deps(), lookup, caller, { role: 'scrum-master' }))
      .toMatchObject({ status: 403, body: { code: 'address-not-lead-pair', role: 'scrum-master' } });
  });

  it('refuses 409 role-unheld with the reason and the note route, and looks nothing up', async () => {
    const lookup = vi.fn();
    const answer = await answerRoleAddress(deps(), lookup, caller, { role: 'owner-chat' });
    expect(answer).toEqual({ status: 409, body: {
      error: 'nobody holds owner-chat: the fleet key mission.opener.owner-chat is not set', code: 'role-unheld', role: 'owner-chat',
      reason: 'owner-chat-unset', source: 'fleet-config:mission.opener.owner-chat',
      hint: 'use `purplemux note send --to-role owner-chat`; a note waits for a holder',
    } });
    expect((await answerRoleAddress(deps(), lookup, caller, { role: 'orchestrator', workspaceId: 'ws-SpQPPj' })).body.hint)
      .toBe('use `purplemux note send --to-role orchestrator -w ws-SpQPPj`; a note waits for a holder');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('needs a role', async () => {
    expect((await answerRoleAddress(deps(), vi.fn(), caller, {})).body).toMatchObject({ code: 'role-invalid' });
  });
});

describe('the roles/address route answer through the real lookupAddress (review R2a r1, 4)', () => {
  const lookupDeps = (mode: 'warn' | 'block'): IAddressLookupDeps => ({
    addressOn: async () => true,
    leadPairOn: async () => true,
    findTab: async (_ws, tabId) => ({ id: tabId, sessionName: `s-${tabId}`, name: tabId, order: 0, panelType: 'claude-code' }),
    hasSession: async () => true,
    isWorkspaceOrchestrator: async () => true,
    scrumMasterMayMutate: async () => false,
    liveStatus: () => null,
    socketExists: async () => true,
    pidAlive: () => true,
    audit: vi.fn(async () => true),
    allowGateOf: async () => ({ mode, raw: 'owner=*', entries: [{ sender: 'owner', line: '*' }] as never }),
  });

  it('a holder with a block-mode allow-list answers 403 allow-list-refused, with the role beside it', async () => {
    const answer = await answerRoleAddressLookup(deps(), lookupDeps('block'), caller, { role: 'scrum-master' });
    expect(answer).toMatchObject({ status: 403, body: { code: 'allow-list-refused', tabId: 'tab-dBMEnw', mode: 'block', allowed: 'owner=*',
      role: 'scrum-master', source: 'portfolio-selection' } });
  });

  it('the same holder in warn mode passes the allow-list wall (the next wall answers)', async () => {
    const answer = await answerRoleAddressLookup(deps(), lookupDeps('warn'), caller, { role: 'scrum-master' });
    expect(answer.body.code).not.toBe('allow-list-refused');
    expect(answer.body.role).toBe('scrum-master');
  });
});

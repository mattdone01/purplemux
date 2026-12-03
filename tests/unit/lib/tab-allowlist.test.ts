import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';
import {
  DEFAULT_ALLOW_MODE,
  allowStatusOf,
  firstLineKind,
  gateSend,
  judgeAllowed,
  parseAllowList,
  readAllowGate,
  rolesOf,
  senderOfCaller,
  senderOfNote,
  type IAllowGateState,
  type IAllowSender,
} from '@/lib/tab-allowlist';

// G2: an allow-list on a tab. The owner's chat takes `STOP:` from the Payment 1 lead and nothing else from a seat.

const lead: IAllowSender = { workspaceId: 'ws-pay1', tabId: 'tab-lead', roles: ['orchestrator'], identity: 'launch' };
const seat: IAllowSender = { workspaceId: 'ws-pay1', tabId: 'tab-seat', roles: [], identity: 'launch' };
const list = 'ws-pay1/tab-lead=STOP:';

const gate = (mode: IAllowGateState['mode'], raw: string | null = list): IAllowGateState => {
  if (raw === null) return { mode, raw: null, entries: null };
  const parsed = parseAllowList(raw);
  if (!parsed.ok) throw new Error(parsed.reason);
  return { mode, raw, entries: parsed.entries };
};

const judge = (g: IAllowGateState, sender: IAllowSender, text: string, cls: 'tab-send' | 'note' = 'tab-send') =>
  judgeAllowed(g, { cls, tabId: 'tab-owner', sender, text });

describe('parseAllowList', () => {
  it('reads tab, workspace and role senders, a prefix and *', () => {
    const parsed = parseAllowList('ws-a/tab-b=STOP:, ws-c/*=*, orchestrator=DIGEST:,owner=*');
    expect(parsed).toEqual({ ok: true, entries: [
      { sender: { kind: 'tab', workspaceId: 'ws-a', tabId: 'tab-b' }, line: 'STOP:' },
      { sender: { kind: 'workspace', workspaceId: 'ws-c' }, line: '*' },
      { sender: { kind: 'role', role: 'orchestrator' }, line: 'DIGEST:' },
      { sender: { kind: 'role', role: 'owner' }, line: '*' },
    ] });
  });

  it('reads none as a list with no entry', () => {
    expect(parseAllowList('none')).toEqual({ ok: true, entries: [] });
  });

  it.each([
    ['ws-a/tab-b', 'is not SENDER=LINE'],
    ['nobody=STOP:', 'is not WORKSPACE/TAB'],
    ['ws a/tab-b=STOP:', 'names no workspace id'],
    ['ws-a/=STOP:', 'names no tab id'],
    ['ws-a/tab-b=', 'needs a LINE'],
    [`ws-a/tab-b=${'x'.repeat(41)}`, 'needs a LINE'],
  ])('refuses %j: %s', (raw, reason) => {
    expect(parseAllowList(raw)).toEqual({ ok: false, reason: expect.stringContaining(reason) });
  });
});

describe('firstLineKind', () => {
  it.each([
    ['STOP: pause the payment run', 'STOP:'],
    ['\n\n  DONE: merged #12\nmore', 'DONE:'],
    ['', '(empty)'],
    [`${'x'.repeat(50)} y`, `${'x'.repeat(40)}…`],
  ])('%j reads %j', (text, kind) => {
    expect(firstLineKind(text)).toBe(kind);
  });
});

describe('judgeAllowed, block mode', () => {
  it('passes an allowed sender with an allowed line', () => {
    expect(judge(gate('block'), lead, 'STOP: hold payment 1')).toEqual({ outcome: 'pass' });
  });

  it('refuses an allowed sender with another line, and names what it measured and what is allowed', () => {
    expect(judge(gate('block'), lead, 'status: all green')).toEqual({
      outcome: 'refuse',
      refusal: {
        error: 'tab-owner takes only its allow-list: sender ws-pay1/tab-lead (orchestrator) (identity launch), first line "status:"; allowed: ws-pay1/tab-lead=STOP:',
        code: 'allow-list-refused',
        class: 'tab-send',
        tabId: 'tab-owner',
        mode: 'block',
        measured: { sender: 'ws-pay1/tab-lead (orchestrator)', identity: 'launch', lineKind: 'status:' },
        allowed: list,
      },
    });
  });

  it('refuses another sender with the allowed line', () => {
    const verdict = judge(gate('block'), seat, 'STOP: me too');
    expect(verdict).toMatchObject({ outcome: 'refuse', refusal: { measured: { sender: 'ws-pay1/tab-seat', identity: 'launch', lineKind: 'STOP:' } } });
  });

  it('refuses a note by its subject, as the class note', () => {
    expect(judge(gate('block'), seat, 'review my PR', 'note')).toMatchObject({ outcome: 'refuse', refusal: { class: 'note', measured: { lineKind: 'review' } } });
  });

  it('passes a sender by its role and by its workspace', () => {
    expect(judge(gate('block', 'orchestrator=STOP:'), lead, 'STOP: now')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', 'ws-pay1/*=*'), seat, 'anything')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', 'admin=*'), { workspaceId: null, tabId: null, roles: ['admin'], identity: 'admin' }, 'x')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', 'owner=*'), { workspaceId: null, tabId: null, roles: ['owner'], identity: 'owner' }, 'x')).toEqual({ outcome: 'pass' });
  });

  it('refuses everything under none, naming none as the list', () => {
    expect(judge(gate('block', 'none'), lead, 'STOP:')).toMatchObject({ outcome: 'refuse', refusal: { allowed: 'none' } });
  });
});

// Review r1, item 2: the fleet's `FROM -> TO:` header (wake-class parseSendHeader) is skipped before the prefix.
describe('a fleet header before the first line', () => {
  it.each([
    ['pay1-lead -> owner: STOP: hold payment 1'],
    ['pay1-lead -> owner (cc SM, kit): STOP: hold payment 1'],
    ['[pay1-lead -> owner]: STOP: hold payment 1'],
    ['[pay1-lead -> owner] STOP: hold payment 1'],
    ['\n  pay1-lead -> owner: STOP: hold payment 1\nmore'],
  ])('%j passes the listed lead and measures STOP:', (text) => {
    expect(judge(gate('block'), lead, text)).toEqual({ outcome: 'pass' });
    expect(firstLineKind(text)).toBe('STOP:');
  });

  it('measures the line after the header in a refusal, never the header name', () => {
    expect(judge(gate('block'), lead, 'pay1-lead -> owner: status: green')).toMatchObject({
      outcome: 'refuse', refusal: { measured: { lineKind: 'status:' }, error: expect.stringContaining('first line "status:"') },
    });
    expect(judge(gate('block'), seat, '[seat -> owner (cc lead)]: STOP: me too')).toMatchObject({ outcome: 'refuse', refusal: { measured: { lineKind: 'STOP:' } } });
  });

  it('leaves a line with no header as it is: a colon before any arrow is not a header', () => {
    expect(firstLineKind('STOP: a -> b: c')).toBe('STOP:');
    expect(judge(gate('block', 'ws-pay1/tab-lead=a'), lead, 'a -> b')).toEqual({ outcome: 'pass' });
  });
});

// Review r1, item 3: a tab or role entry matches only a proven sender; an unproven one matches only `WS/*`.
describe('the sender identity', () => {
  const as = (identity: IAllowSender['identity'], roles: IAllowSender['roles'] = []): IAllowSender =>
    ({ workspaceId: 'ws-pay1', tabId: 'tab-lead', roles, identity });

  it.each(['session', 'hook', 'none'] as const)('a %s identity that names the listed tab is refused, and the refusal names it', (identity) => {
    expect(judge(gate('block'), as(identity), 'STOP: hold')).toMatchObject({
      outcome: 'refuse',
      refusal: { measured: { identity }, error: expect.stringContaining(`(identity ${identity})`) },
    });
    expect(judge(gate('block', 'orchestrator=STOP:'), as(identity, ['orchestrator']), 'STOP: hold')).toMatchObject({ outcome: 'refuse' });
  });

  it('an unproven identity matches a WS/* entry; a launch identity matches all three kinds', () => {
    expect(judge(gate('block', 'ws-pay1/*=STOP:'), as('session'), 'STOP: hold')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', 'ws-pay1/*=STOP:'), as('hook'), 'STOP: hold')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block'), as('launch'), 'STOP: hold')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', 'orchestrator=STOP:'), as('launch', ['orchestrator']), 'STOP: hold')).toEqual({ outcome: 'pass' });
  });

  const roleDeps = { isOrchestrator: vi.fn(async () => true), isScrumMaster: vi.fn(async () => false) };

  it('senderOfCaller reads the roles of a launch identity only, and keeps the identity it saw', async () => {
    expect(await senderOfCaller(roleDeps, { admin: false, workspaceId: 'ws-pay1', tabId: 'tab-lead', identity: 'launch' }))
      .toEqual({ workspaceId: 'ws-pay1', tabId: 'tab-lead', roles: ['orchestrator'], identity: 'launch' });
    roleDeps.isOrchestrator.mockClear();
    for (const identity of ['session', 'hook'] as const) {
      expect(await senderOfCaller(roleDeps, { admin: false, workspaceId: 'ws-pay1', tabId: 'tab-lead', identity }))
        .toEqual({ workspaceId: 'ws-pay1', tabId: 'tab-lead', roles: [], identity });
    }
    expect(roleDeps.isOrchestrator).not.toHaveBeenCalled();
    expect(await senderOfCaller(roleDeps, { admin: true, workspaceId: null, tabId: null, identity: 'none' })).toMatchObject({ roles: ['admin'], identity: 'admin' });
    expect(await senderOfCaller(roleDeps, null)).toEqual({ workspaceId: null, tabId: null, roles: [], identity: 'none' });
  });

  it('senderOfNote reads the identity recorded on the note', async () => {
    expect(await senderOfNote(roleDeps, { workspaceId: 'ws-pay1', tabId: 'tab-lead', verified: true, identity: 'launch' })).toMatchObject({ identity: 'launch', roles: ['orchestrator'] });
    expect(await senderOfNote(roleDeps, { workspaceId: 'ws-pay1', tabId: 'tab-lead', verified: false, identity: 'session' })).toMatchObject({ identity: 'session', roles: [] });
    // A note from before story 36 carries no identity: verified reads launch, else none.
    expect(await senderOfNote(roleDeps, { workspaceId: 'ws-pay1', tabId: 'tab-lead', verified: true })).toMatchObject({ identity: 'launch' });
    expect(await senderOfNote(roleDeps, { workspaceId: 'ws-pay1', tabId: 'tab-lead', verified: false })).toMatchObject({ identity: 'none' });
    expect(await senderOfNote(roleDeps, { workspaceId: null, tabId: null, humanActor: 'owner' })).toMatchObject({ identity: 'owner', roles: ['owner'] });
  });
});

describe('judgeAllowed, warn and off modes', () => {
  it('warn reports the refusal it would make and does not refuse', () => {
    expect(judge(gate('warn'), seat, 'hello')).toMatchObject({ outcome: 'warn', refusal: { mode: 'warn', code: 'allow-list-refused' } });
  });

  it('warn passes an allowed send with no report', () => {
    expect(judge(gate('warn'), lead, 'STOP:')).toEqual({ outcome: 'pass' });
  });

  it('off passes everything, and a tab with no list passes everything in every mode', () => {
    expect(judge(gate('off'), seat, 'hello')).toEqual({ outcome: 'pass' });
    expect(judge(gate('block', null), seat, 'hello')).toEqual({ outcome: 'pass' });
  });
});

describe('readAllowGate', () => {
  const reader = (values: Record<string, string>) => async (key: string) => values[key] ?? null;

  it('reads the default mode warn when the mode is unset', async () => {
    const g = await readAllowGate(reader({ 'tab-send.allow.tab-owner': list }), 'tab-owner');
    expect(g).toMatchObject({ mode: DEFAULT_ALLOW_MODE, raw: list });
    expect(DEFAULT_ALLOW_MODE).toBe('warn');
    expect(allowStatusOf(g)).toEqual({ mode: 'warn', list, entries: 1 });
  });

  it('reads the set mode and no list', async () => {
    const g = await readAllowGate(reader({ 'tab-send.allow-mode': 'block' }), 'tab-owner');
    expect(allowStatusOf(g)).toEqual({ mode: 'block', list: null, entries: null });
  });

  it('an unreadable store passes and says why', async () => {
    const g = await readAllowGate(async () => { throw new Error('bad json'); }, 'tab-owner');
    expect(g).toMatchObject({ entries: null, unreadable: expect.stringContaining('bad json') });
    expect(judge(g, seat, 'x')).toEqual({ outcome: 'pass' });
  });

  it('a list that no longer parses passes and says why', async () => {
    const g = await readAllowGate(reader({ 'tab-send.allow-mode': 'block', 'tab-send.allow.tab-owner': 'garbage' }), 'tab-owner');
    expect(g).toMatchObject({ entries: null, unreadable: expect.stringContaining('is not SENDER=LINE') });
  });

  it('gateSend reads, judges and answers refuse in block mode', async () => {
    const read = reader({ 'tab-send.allow-mode': 'block', 'tab-send.allow.tab-owner': list });
    expect(await gateSend({ read }, { cls: 'tab-send', tabId: 'tab-owner', sender: seat, text: 'hi' })).toMatchObject({ outcome: 'refuse' });
    expect(await gateSend({ read }, { cls: 'tab-send', tabId: 'tab-owner', sender: lead, text: 'STOP: now' })).toEqual({ outcome: 'pass' });
  });
});

describe('rolesOf', () => {
  it('names the orchestrator and Scrum Master roles, and none for a sender with no tab', async () => {
    const deps = { isOrchestrator: async (_ws: string, tab: string) => tab === 'tab-o', isScrumMaster: async (_ws: string, tab: string) => tab === 'tab-o' };
    expect(await rolesOf(deps, 'ws-a', 'tab-o')).toEqual(['orchestrator', 'scrum-master']);
    expect(await rolesOf(deps, 'ws-a', 'tab-x')).toEqual([]);
    expect(await rolesOf(deps, 'ws-a', null)).toEqual([]);
  });

  it('a failed role read is no role', async () => {
    const deps = { isOrchestrator: async () => { throw new Error('x'); }, isScrumMaster: async () => { throw new Error('y'); } };
    expect(await rolesOf(deps, 'ws-a', 'tab-o')).toEqual([]);
  });
});

// The keys are fleet config (ADR-0019): the admin token writes any list and the mode; a tab writes its own list.
describe('the allow-list keys', () => {
  let directory = '';
  let home: ReturnType<typeof vi.spyOn>;
  const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
  const tab = (tabId: string, verified = true): ICaller => ({
    scope: { type: 'workspace', workspaceId: 'ws-a' } as ICaller['scope'], workspaceId: 'ws-a', tabId, tabName: null, verified, identity: verified ? 'launch' : 'hook', admin: false,
  });
  const authority = { isWorkspaceOrchestrator: vi.fn(async () => true), now: () => 1 };

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-allow-keys-'));
    home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
    delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
  });

  afterEach(() => {
    home.mockRestore();
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('the admin token sets the mode and a list; both read back through the gate', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    const { defaultAllowGateDeps } = await import('@/lib/tab-allowlist');
    await putValue(admin, 'tab-send.allow-mode', { value: 'block' }, authority);
    await putValue(admin, 'tab-send.allow.tab-owner', { value: list }, authority);
    expect(allowStatusOf(await readAllowGate(defaultAllowGateDeps().read, 'tab-owner'))).toEqual({ mode: 'block', list, entries: 1 });
  });

  it('a tab sets and unsets its own list with its own verified token', async () => {
    const { putValue, deleteValue } = await import('@/lib/fleet-config-http');
    await putValue(tab('tab-owner'), 'tab-send.allow.tab-owner', { value: list }, authority);
    await deleteValue(tab('tab-owner'), 'tab-send.allow.tab-owner', {}, authority);
  });

  it("a tab cannot set another tab's list, an unverified tab not its own, and no tab the mode", async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(tab('tab-seat'), 'tab-send.allow.tab-owner', { value: list }, authority)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(putValue(tab('tab-owner', false), 'tab-send.allow.tab-owner', { value: list }, authority)).rejects.toMatchObject({ code: 'forbidden' });
    await expect(putValue(tab('tab-owner'), 'tab-send.allow-mode', { value: 'off' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it.each([
    ['tab-send.allow-mode', 'strict', 'must be off, warn, block'],
    ['tab-send.allow.tab-owner', 'everyone', 'is not SENDER=LINE'],
  ])('%s = %j is refused: %s', async (key, value, message) => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(admin, key, { value }, authority)).rejects.toMatchObject({ code: 'config-invalid', message: expect.stringContaining(message) });
  });
});

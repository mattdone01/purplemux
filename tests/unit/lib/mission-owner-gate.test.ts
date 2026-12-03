import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});
import type { ICaller } from '@/lib/caller';
import {
  OWNER_CHAT_KEY, OWNER_GATE_MODE_KEY, ownerItemFindings, ownerItemParty, parseOwnerChat, parseOwnerGateMode, partyFinding, partyKey,
  readOwnerGateConfig, readPartyRecord, recordEndsNeedsOwner, recordFinding, senderFinding,
} from '@/lib/mission-owner-gate';

// Rule 5 of the changeover plan (3 Dec): Mission Control takes an item for the owner only from the owner's chat, as an
// act (its kind and its proof) or a question (a party record that ends "needs the owner"), one open item per party.

const CHAT = { workspaceId: 'ws-own', tabId: 'tab-chat' };

describe('the two fleet config values', () => {
  it('mode: unset reads warn; off, warn and block read as set; anything else reads warn with the reason', () => {
    expect(parseOwnerGateMode(null)).toEqual({ mode: 'warn', problem: null });
    for (const mode of ['off', 'warn', 'block'] as const) expect(parseOwnerGateMode(` ${mode} `)).toEqual({ mode, problem: null });
    expect(parseOwnerGateMode('strict')).toEqual({ mode: 'warn', problem: expect.stringContaining('"strict", not off, warn, block') });
  });

  it('owner chat: <workspaceId>/<tabId>; unset or malformed binds no chat', () => {
    expect(parseOwnerChat('ws-own/tab-chat')).toEqual({ ownerChat: CHAT, problem: null });
    expect(parseOwnerChat(null)).toEqual({ ownerChat: null, problem: null });
    expect(parseOwnerChat('tab-chat')).toEqual({ ownerChat: null, problem: expect.stringContaining('not <workspaceId>/<tabId>') });
  });

  describe('in the fleet config file', () => {
    let directory = '';
    let home: ReturnType<typeof vi.spyOn>;
    const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
    const orchestrator: ICaller = {
      scope: { type: 'workspace', workspaceId: 'ws-a' } as ICaller['scope'], workspaceId: 'ws-a', tabId: 'tab-o', tabName: 'o', verified: true, identity: 'launch', admin: false,
    };
    const authority = { isWorkspaceOrchestrator: vi.fn(async () => true), now: () => 1 };

    beforeEach(() => {
      directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-owner-gate-'));
      home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
      delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
    });
    afterEach(() => {
      home.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it('unset: warn with no owner chat; set by the admin token: read back at call time', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      expect(await readOwnerGateConfig()).toEqual({ mode: 'warn', ownerChat: null, problems: [] });
      await putValue(admin, OWNER_GATE_MODE_KEY, { value: 'block' }, authority);
      await putValue(admin, OWNER_CHAT_KEY, { value: 'ws-own/tab-chat' }, authority);
      expect(await readOwnerGateConfig()).toEqual({ mode: 'block', ownerChat: CHAT, problems: [] });
    });

    it('an unreadable fleet config reads warn with no owner chat, and says why', async () => {
      fs.mkdirSync(path.join(directory, '.purplemux'), { recursive: true });
      fs.writeFileSync(path.join(directory, '.purplemux', 'fleet-config.json'), '{not json');
      expect(await readOwnerGateConfig()).toMatchObject({ mode: 'warn', ownerChat: null, problems: [expect.stringContaining('could not be read')] });
    });

    it.each([
      [OWNER_GATE_MODE_KEY, 'strict', 'must be off, warn, block'],
      [OWNER_CHAT_KEY, 'tab-chat', 'must be <workspaceId>/<tabId>'],
    ])('%s = %j is refused: %s', async (key, value, message) => {
      const { putValue } = await import('@/lib/fleet-config-http');
      await expect(putValue(admin, key, { value }, authority)).rejects.toMatchObject({ code: 'config-invalid', message: expect.stringContaining(message) });
    });

    it('a workspace orchestrator cannot bind itself as the owner chat or switch the gate', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      await expect(putValue(orchestrator, OWNER_CHAT_KEY, { value: 'ws-a/tab-o' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(putValue(orchestrator, OWNER_GATE_MODE_KEY, { value: 'off' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
    });
  });
});

describe('rule: the sender is the owner chat', () => {
  it('passes the bound chat only; names the sender beside the chat it expected', () => {
    expect(senderFinding({ ownerChat: CHAT }, { ...CHAT, identity: 'launch' }, 'item-1')).toBeNull();
    expect(senderFinding({ ownerChat: CHAT }, { workspaceId: 'ws-own', tabId: 'tab-seat', identity: 'launch' }, 'item-1')).toEqual({
      rule: 'sender', itemId: 'item-1',
      measured: 'sender tab-seat in ws-own (launch identity)',
      expected: `the owner's chat tab-chat in ws-own (${OWNER_CHAT_KEY})`,
      message: `REFUSED item item-1: sender is not the owner's chat (sender tab-seat in ws-own (launch identity); expected the owner's chat tab-chat in ws-own (${OWNER_CHAT_KEY}))`,
    });
  });

  it('the same tab id in another workspace is not the chat', () => {
    expect(senderFinding({ ownerChat: CHAT }, { workspaceId: 'ws-other', tabId: 'tab-chat' }, 'i')?.measured).toBe('sender tab-chat in ws-other');
  });

  it('no tab credential, or no chat bound: refused, saying which', () => {
    expect(senderFinding({ ownerChat: CHAT }, { workspaceId: 'ws-own', tabId: null, identity: 'admin' }, 'i')?.measured)
      .toBe('sender no tab (the request carried no tab credential) in ws-own');
    expect(senderFinding({ ownerChat: null }, { ...CHAT }, 'i')?.expected).toBe(`the owner's chat, and none is bound: set ${OWNER_CHAT_KEY} to <workspaceId>/<tabId>`);
  });
});

describe('rule: an act or a question', () => {
  it('an act with its kind and its proof passes; the party rides along', () => {
    expect(ownerItemFindings({ kind: 'act', act: 'sign-in', proof: 'ticket #4112 step 3' }, 'i'))
      .toEqual({ ownerItem: { kind: 'act', act: 'sign-in', proof: 'ticket #4112 step 3' }, findings: [] });
    expect(ownerItemFindings({ kind: 'act', act: 'send-to-party', proof: 'the bank reply in #4112', party: ' Banking Circle ' }, 'i').ownerItem)
      .toEqual({ kind: 'act', act: 'send-to-party', proof: 'the bank reply in #4112', party: 'Banking Circle' });
  });

  it('a question with a record passes', () => {
    expect(ownerItemFindings({ kind: 'question', record: '/srv/party-1.md' }, 'i')).toEqual({ ownerItem: { kind: 'question', record: '/srv/party-1.md' }, findings: [] });
  });

  it.each([
    ['no ownerItem', undefined, 'kind', 'no ownerItem'],
    ['a string', 'act', 'kind', 'ownerItem string'],
    ['an unknown kind', { kind: 'decision' }, 'kind', 'kind "decision"'],
    ['an act of no kind', { kind: 'act', proof: 'p' }, 'act', 'no act'],
    ['an act of an unknown kind', { kind: 'act', act: 'approve', proof: 'p' }, 'act', 'act "approve"'],
    ['an act with no proof', { kind: 'act', act: 'press' }, 'proof', 'no proof'],
    ['an act with a proof too long', { kind: 'act', act: 'press', proof: 'x'.repeat(501) }, 'proof', 'proof of 501 characters'],
    ['a send to no party', { kind: 'act', act: 'send-to-party', proof: 'p' }, 'party', 'no party'],
    ['a blank party', { kind: 'act', act: 'press', proof: 'p', party: ' ' }, 'party', 'party " "'],
    ['a question with no record', { kind: 'question' }, 'record', 'no record'],
  ])('refuses %s: measured beside expected', (_name, raw, rule, measured) => {
    const { ownerItem, findings } = ownerItemFindings(raw, 'item-9');
    expect(ownerItem).toBeNull();
    expect(findings).toEqual([expect.objectContaining({ rule, itemId: 'item-9', measured, expected: expect.any(String), message: expect.stringMatching(/^REFUSED item item-9: /) })]);
  });

  it('an item with no kind says "not classed" and names both kinds', () => {
    expect(ownerItemFindings(undefined, 'i').findings[0].message).toBe('REFUSED item i: the item is not classed (no ownerItem; expected ownerItem.kind act or question)');
  });

  it('the party is read even when another field is refused, so it still counts', () => {
    expect(ownerItemParty({ kind: 'act', act: 'nope', party: 'Bank' })).toBe('Bank');
    expect(ownerItemParty({ party: 'x'.repeat(121) })).toBeNull();
    expect(ownerItemParty('Bank')).toBeNull();
  });
});

describe('rule: the party record ends "needs the owner"', () => {
  let directory = '';
  beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-party-record-')); });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, text: string): string => {
    const file = path.join(directory, name);
    fs.writeFileSync(file, text);
    return file;
  };

  it.each([
    ['ends "needs the owner"', '# Party\n\nDecision: none\nneeds the owner\n\n', true],
    ['ends "needs the owner: yes or no?"', 'Q\n**Needs the owner: may we send the file to the bank, yes or no?**', true],
    ['ends "Decision"', 'Q\nDecision: send it on Monday', false],
    ['names the phrase on an earlier line only', 'needs the owner\nDecision: we decided', false],
    ['is empty', '\n\n', false],
  ])('a record that %s: %s', (_name, text, ok) => {
    expect(recordEndsNeedsOwner(text).ok).toBe(ok);
  });

  it('reads a real file and shows the last line it measured', async () => {
    expect(await readPartyRecord(write('p.md', 'x\nneeds the owner'))).toEqual({ ok: true, measured: 'last line "needs the owner"' });
    expect(await readPartyRecord(write('q.md', 'x\nDecision: done'))).toEqual({ ok: false, measured: 'last line "Decision: done"' });
  });

  it('refuses unread: a relative path, a path with .., a file that is not .md, a directory, a missing file, a file over 1 MiB', async () => {
    expect(await readPartyRecord('party.md')).toEqual({ ok: false, measured: 'not an absolute, normalized path' });
    expect(await readPartyRecord(`${directory}/../x.md`)).toEqual({ ok: false, measured: 'not an absolute, normalized path' });
    expect(await readPartyRecord(write('p.txt', 'needs the owner'))).toEqual({ ok: false, measured: 'not a .md file' });
    fs.mkdirSync(path.join(directory, 'd.md'));
    expect(await readPartyRecord(path.join(directory, 'd.md'))).toEqual({ ok: false, measured: 'not a regular file' });
    expect(await readPartyRecord(path.join(directory, 'gone.md'))).toEqual({ ok: false, measured: 'cannot be read (ENOENT)' });
    const big = write('big.md', `${'x'.repeat(1024 * 1024)}\nneeds the owner`);
    expect((await readPartyRecord(big)).measured).toMatch(/^\d+ bytes, over 1048576$/);
  });

  it('the finding names the record and what was read', () => {
    expect(recordFinding('i', '/r.md', { ok: true, measured: 'last line "needs the owner"' })).toBeNull();
    expect(recordFinding('i', '/r.md', { ok: false, measured: 'last line "Decision: x"' })).toMatchObject({
      rule: 'record', measured: 'record /r.md: last line "Decision: x"', expected: 'a readable party record whose last line ends "needs the owner"',
    });
    expect(recordFinding('i', '/r.md', undefined)?.measured).toBe('record /r.md: not read');
  });
});

describe('rule: one open item per outside party', () => {
  it('names the open item of the party; the key folds case and spaces', () => {
    expect(partyFinding('i2', 'Bank', null)).toBeNull();
    expect(partyFinding('i2', 'Bank', { itemId: 'i1', state: 'open' })).toEqual({
      rule: 'party', itemId: 'i2', openItemId: 'i1',
      measured: 'item i1 (open) is open for party Bank', expected: 'no other open item for party Bank',
      message: 'REFUSED item i2: an item for this outside party is already open: i1 (item i1 (open) is open for party Bank; expected no other open item for party Bank)',
    });
    expect(partyKey('  Banking   Circle ')).toBe(partyKey('banking circle'));
  });
});

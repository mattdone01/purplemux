import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';

const logged = vi.hoisted(() => ({ warn: [] as string[] }));
vi.mock('@/lib/logger', () => {
  const logger = {
    trace: () => {}, debug: () => {}, info: () => {}, warn: (line: unknown) => { logged.warn.push(String(line)); }, error: () => {}, fatal: () => {},
    child: () => logger,
  };
  return { createLogger: () => logger };
});
import type { ICaller } from '@/lib/caller';
import {
  OWNER_CHAT_KEY, OWNER_GATE_MODE_KEY, RECORDS_ROOT_KEY, ownerItemFindings, ownerItemParty, parseOwnerChat, parseOwnerGateMode,
  parseRecordsRoot, partyFinding, partyKey, readOwnerGateConfig, readPartyRecord, recordEndsNeedsOwner, recordFinding, senderFinding,
  withFallback,
} from '@/lib/mission-owner-gate';
import { CURATOR_SPOT_CHECK_ITEM_PREFIX } from '@/lib/mission-control-validation';
import { SPOT_CHECK_ITEM_PREFIX } from '@/lib/curator-spot-check';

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

  it('records root: an absolute, normalized directory other than /; anything else accepts no record', () => {
    expect(parseRecordsRoot('/srv/party')).toEqual({ recordsRoot: '/srv/party', problem: null });
    expect(parseRecordsRoot(null)).toEqual({ recordsRoot: null, problem: null });
    for (const raw of ['party', '/srv/../etc', '/', '/srv/party/']) {
      expect(parseRecordsRoot(raw)).toEqual({ recordsRoot: null, problem: expect.stringContaining('no party record is accepted') });
    }
  });

  it('the spot check item prefix the validator reserves is the curator\'s own', () => {
    expect(CURATOR_SPOT_CHECK_ITEM_PREFIX).toBe(SPOT_CHECK_ITEM_PREFIX);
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
      delete (globalThis as Record<string, unknown>).__ptOwnerGateLastRead;
      delete (globalThis as Record<string, unknown>).__ptOwnerGateFallbackLogged;
      logged.warn = [];
    });
    const breakConfig = () => {
      fs.mkdirSync(path.join(directory, '.purplemux'), { recursive: true });
      fs.writeFileSync(path.join(directory, '.purplemux', 'fleet-config.json'), '{not json');
    };
    afterEach(() => {
      home.mockRestore();
      fs.rmSync(directory, { recursive: true, force: true });
    });

    it('unset: warn with no owner chat; set by the admin token: read back at call time', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      expect(await readOwnerGateConfig()).toEqual({ mode: 'warn', ownerChat: null, recordsRoot: null, problems: [], fallback: null });
      await putValue(admin, OWNER_GATE_MODE_KEY, { value: 'block' }, authority);
      await putValue(admin, OWNER_CHAT_KEY, { value: 'ws-own/tab-chat' }, authority);
      await putValue(admin, RECORDS_ROOT_KEY, { value: '/srv/party' }, authority);
      expect(await readOwnerGateConfig()).toEqual({ mode: 'block', ownerChat: CHAT, recordsRoot: '/srv/party', problems: [], fallback: null });
    });

    it('an unreadable fleet config with no earlier read: warn with no owner chat, and the fallback says so', async () => {
      breakConfig();
      const config = await readOwnerGateConfig();
      expect(config).toEqual({
        mode: 'warn', ownerChat: null, recordsRoot: null, problems: [config.fallback],
        fallback: expect.stringMatching(/could not be read .* and was never read since the server started; the owner gate runs at warn with no owner chat bound$/),
      });
    });

    it('a config that stays unreadable logs its fallback once per episode; a good read ends the episode', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      breakConfig();
      for (let i = 0; i < 5; i += 1) await readOwnerGateConfig();
      expect(logged.warn.filter((line) => line.includes('could not be read'))).toHaveLength(1);
      fs.rmSync(path.join(directory, '.purplemux', 'fleet-config.json'));
      await putValue(admin, OWNER_GATE_MODE_KEY, { value: 'block' }, authority);
      expect((await readOwnerGateConfig()).fallback).toBeNull();
      breakConfig();
      for (let i = 0; i < 3; i += 1) expect((await readOwnerGateConfig()).fallback).toContain('mode block');
      expect(logged.warn.filter((line) => line.includes('could not be read'))).toHaveLength(2);
    });

    it('an unreadable fleet config after a block read keeps block, the chat and the root, and the fallback says so', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      await putValue(admin, OWNER_GATE_MODE_KEY, { value: 'block' }, authority);
      await putValue(admin, OWNER_CHAT_KEY, { value: 'ws-own/tab-chat' }, authority);
      await putValue(admin, RECORDS_ROOT_KEY, { value: '/srv/party' }, authority);
      expect((await readOwnerGateConfig()).mode).toBe('block');
      breakConfig();
      expect(await readOwnerGateConfig()).toEqual({
        mode: 'block', ownerChat: CHAT, recordsRoot: '/srv/party', problems: [expect.any(String)],
        fallback: expect.stringMatching(/could not be read .*; the owner gate keeps its last read values: mode block$/),
      });
    });

    it.each([
      [OWNER_GATE_MODE_KEY, 'strict', 'must be off, warn, block'],
      [OWNER_CHAT_KEY, 'tab-chat', 'must be <workspaceId>/<tabId>'],
      [RECORDS_ROOT_KEY, 'party', 'must be an absolute, normalized directory other than /'],
      [RECORDS_ROOT_KEY, '/', 'must be an absolute, normalized directory other than /'],
    ])('%s = %j is refused: %s', async (key, value, message) => {
      const { putValue } = await import('@/lib/fleet-config-http');
      await expect(putValue(admin, key, { value }, authority)).rejects.toMatchObject({ code: 'config-invalid', message: expect.stringContaining(message) });
    });

    it('a workspace orchestrator cannot bind itself as the owner chat or switch the gate', async () => {
      const { putValue } = await import('@/lib/fleet-config-http');
      await expect(putValue(orchestrator, OWNER_CHAT_KEY, { value: 'ws-a/tab-o' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(putValue(orchestrator, OWNER_GATE_MODE_KEY, { value: 'off' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
      await expect(putValue(orchestrator, RECORDS_ROOT_KEY, { value: '/tmp' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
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

  it('the chat tab with an identity other than launch is not proved: the finding names the type seen and the type expected', () => {
    for (const identity of ['session', 'hook', 'none'] as const) {
      expect(senderFinding({ ownerChat: CHAT }, { ...CHAT, identity }, 'item-1')).toEqual({
        rule: 'identity', itemId: 'item-1',
        measured: `sender tab-chat in ws-own with a ${identity} identity`,
        expected: "a launch identity (only a launch credential proves the owner's chat)",
        message: `REFUSED item item-1: the owner's chat is not proved (sender tab-chat in ws-own with a ${identity} identity; expected a launch identity (only a launch credential proves the owner's chat))`,
      });
    }
    expect(senderFinding({ ownerChat: CHAT }, { ...CHAT }, 'i')?.measured).toBe('sender tab-chat in ws-own with a missing identity');
  });

  it('the end-line route accepts the transcript identity and nothing else', () => {
    expect(senderFinding({ ownerChat: CHAT }, { ...CHAT, identity: 'transcript' }, 'i', 'transcript')).toBeNull();
    expect(senderFinding({ ownerChat: CHAT }, { ...CHAT, identity: 'launch' }, 'i', 'transcript')?.rule).toBe('identity');
    expect(senderFinding({ ownerChat: CHAT }, { ...CHAT, identity: 'transcript' }, 'i')?.rule).toBe('identity');
  });

  it('a finding made under a fallback config says so in its message', () => {
    const [finding] = [senderFinding({ ownerChat: null }, { ...CHAT }, 'i')!];
    expect(withFallback([finding], null)).toEqual([finding]);
    expect(withFallback([finding], 'the fleet config could not be read (x)')[0].message).toBe(`${finding.message} [the fleet config could not be read (x)]`);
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

describe('rule: the party record ends on the marker, under the records root', () => {
  let directory = '';
  let root = '';
  beforeEach(() => {
    directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-party-record-')));
    root = path.join(directory, 'records');
    fs.mkdirSync(root);
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  const write = (name: string, text: string, base = root): string => {
    const file = path.join(base, name);
    fs.writeFileSync(file, text);
    return file;
  };

  it.each([
    ['ends "Status: needs the owner"', '# Party\n\nDecision: none\nStatus: needs the owner\n\n', true],
    ['ends "Outcome: needs the owner."', 'Q\nOutcome: needs the owner.', true],
    ['ends "status:needs the owner" in another case', 'Q\nSTATUS:needs THE owner', true],
    ['ends a sentence that negates it', 'Q\nIt no longer needs the owner.', false],
    ['ends a sentence that contains the words', 'Q\nStatus: needs the owner? No, decided on Monday', false],
    ['ends a bare "needs the owner"', 'Q\nneeds the owner', false],
    ['ends "Decision"', 'Q\nDecision: send it on Monday', false],
    ['has the marker on an earlier line only', 'Status: needs the owner\nDecision: we decided', false],
    ['is empty', '\n\n', false],
  ])('a record that %s: %s', (_name, text, ok) => {
    expect(recordEndsNeedsOwner(text).ok).toBe(ok);
  });

  it('reads a real file under the root and shows the last line it measured', async () => {
    expect(await readPartyRecord(write('p.md', 'x\nStatus: needs the owner'), root)).toEqual({ ok: true, measured: 'last line "Status: needs the owner"' });
    expect(await readPartyRecord(write('q.md', 'x\nIt no longer needs the owner.'), root))
      .toEqual({ ok: false, measured: 'last line "It no longer needs the owner." is not the marker' });
    expect(await readPartyRecord(write('e.md', '\n \n'), root)).toEqual({ ok: false, measured: 'the record is empty' });
  });

  it('no root set: nothing is read', async () => {
    expect(await readPartyRecord(write('p.md', 'Status: needs the owner'), null)).toEqual({ ok: false, measured: `no records root is set (${RECORDS_ROOT_KEY})` });
  });

  it('a path outside the root is refused before any read, and shows no file content', async () => {
    const outside = write('secret.md', 'TOKEN=abc\nStatus: needs the owner', directory);
    const io = { stat: vi.fn(), tail: vi.fn() };
    const verdict = await readPartyRecord(outside, root, io);
    expect(verdict).toEqual({ ok: false, measured: `outside the records root ${root}` });
    expect(JSON.stringify(verdict)).not.toContain('TOKEN');
    expect(io.stat).not.toHaveBeenCalled();
    expect(io.tail).not.toHaveBeenCalled();
    // A sibling directory that shares the root's name as a prefix is outside too.
    fs.mkdirSync(`${root}-other`);
    expect(await readPartyRecord(write('p.md', 'Status: needs the owner', `${root}-other`), root)).toEqual({ ok: false, measured: `outside the records root ${root}` });
  });

  it('a symbolic link is refused, even to a record inside the root', async () => {
    const real = write('real.md', 'Status: needs the owner');
    fs.symlinkSync(real, path.join(root, 'link.md'));
    expect(await readPartyRecord(path.join(root, 'link.md'), root)).toEqual({ ok: false, measured: 'a symbolic link, not a record' });
  });

  it('a linked directory that leads outside the root is refused once the links are resolved, with no content', async () => {
    fs.mkdirSync(path.join(directory, 'elsewhere'));
    write('x.md', 'TOKEN=abc\nStatus: needs the owner', path.join(directory, 'elsewhere'));
    fs.symlinkSync(path.join(directory, 'elsewhere'), path.join(root, 'dir'));
    const verdict = await readPartyRecord(path.join(root, 'dir', 'x.md'), root);
    expect(verdict).toEqual({ ok: false, measured: `outside the records root ${root} once its links are resolved` });
    expect(JSON.stringify(verdict)).not.toContain('TOKEN');
  });

  it('refuses unread: a relative path, a path with .., a file that is not .md, a directory, a missing file, a file over 1 MiB', async () => {
    expect(await readPartyRecord('party.md', root)).toEqual({ ok: false, measured: 'not an absolute, normalized path' });
    expect(await readPartyRecord(`${root}/../x.md`, root)).toEqual({ ok: false, measured: 'not an absolute, normalized path' });
    expect(await readPartyRecord(write('p.txt', 'Status: needs the owner'), root)).toEqual({ ok: false, measured: 'not a .md file' });
    fs.mkdirSync(path.join(root, 'd.md'));
    expect(await readPartyRecord(path.join(root, 'd.md'), root)).toEqual({ ok: false, measured: 'not a regular file' });
    expect(await readPartyRecord(path.join(root, 'gone.md'), root)).toEqual({ ok: false, measured: 'cannot be read (ENOENT)' });
    const big = write('big.md', `${'x'.repeat(1024 * 1024)}\nStatus: needs the owner`);
    expect((await readPartyRecord(big, root)).measured).toMatch(/^\d+ bytes, over 1048576$/);
  });

  describe('through the agent side (S5b2-2d)', () => {
    const files = LOCAL_AGENT_FILES;

    it('reads a record past one tail (512 KiB) whole: the marker at its end is seen', async () => {
      const record = write('long.md', `${'line of a long record\n'.repeat(40_000)}Status: needs the owner\n`);
      expect(fs.statSync(record).size).toBeGreaterThan(512 * 1024);
      expect(await readPartyRecord(record, root, files)).toEqual({ ok: true, measured: 'last line "Status: needs the owner"' });
    });

    it('a stat the side cannot make is a read failure with its code, never a record', async () => {
      const record = write('p.md', 'Status: needs the owner');
      const io = { stat: vi.fn(async () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); }), tail: vi.fn() };
      expect(await readPartyRecord(record, root, io)).toEqual({ ok: false, measured: 'cannot be read (EACCES)' });
      expect(io.tail).not.toHaveBeenCalled();
    });

    it('a record swapped for a link after the stat is refused by the tail\'s rule, with no content', async () => {
      fs.mkdirSync(path.join(directory, 'elsewhere'));
      const target = write('x.md', 'TOKEN=abc\nStatus: needs the owner', path.join(directory, 'elsewhere'));
      fs.symlinkSync(target, path.join(root, 'swapped.md'));
      // the stat saw a file; the open finds the link
      const io = { stat: async () => ({ kind: 'file' as const, size: 10, mode: 0o644, mtimeMs: 0 }), tail: files.tail };
      const verdict = await readPartyRecord(path.join(root, 'swapped.md'), root, io);
      expect(verdict).toEqual({ ok: false, measured: `outside the records root ${root} once its links are resolved` });
      expect(JSON.stringify(verdict)).not.toContain('TOKEN');
    });

    it('a record that grew past 1 MiB after the stat is refused once read', async () => {
      const record = write('grown.md', `${'x'.repeat(1024 * 1024 + 10)}\nStatus: needs the owner`);
      const tail = vi.fn(files.tail);
      const io = { stat: async () => ({ kind: 'file' as const, size: 10, mode: 0o644, mtimeMs: 0 }), tail };
      expect(await readPartyRecord(record, root, io)).toEqual({ ok: false, measured: 'over 1048576 bytes once read' });
      // The first tail's size says it: no further tail is read.
      expect(tail).toHaveBeenCalledTimes(1);
    });

    it('a record truncated and written in place between tails is changed while read, never judged on a part (#185 r1 (1))', async () => {
      const record = write('cut.md', `${'a'.repeat(600 * 1024)}\nStatus: needs the owner`);
      const tail = vi.fn(async (file: string, request: Parameters<typeof files.tail>[1]) => {
        const answer = await files.tail(file, request);
        // The same file (same inode, so the pin holds), now 23 bytes that end with the marker.
        if (tail.mock.calls.length === 1) fs.writeFileSync(record, 'Status: needs the owner');
        return answer;
      });
      expect(await readPartyRecord(record, root, { stat: files.stat, tail })).toEqual({ ok: false, measured: 'changed while read' });
      expect(tail).toHaveBeenCalledTimes(2);
    });

    it('a later tail with another size or mtime, or empty before the first size, is changed while read', async () => {
      const record = write('moved.md', `${'a'.repeat(600 * 1024)}\nStatus: needs the owner`);
      const later = [
        // An append inside the same mtime tick: only the size moves.
        (next: Awaited<ReturnType<typeof files.tail>>) => ({ ...next, size: next.size + 1 }),
        (next: Awaited<ReturnType<typeof files.tail>>) => ({ ...next, mtimeMs: next.mtimeMs + 1 }),
        (next: Awaited<ReturnType<typeof files.tail>>) => ({ ...next, data: Buffer.alloc(0), end: next.offset }),
      ];
      for (const change of later) {
        let calls = 0;
        const io = {
          stat: files.stat,
          tail: async (file: string, request: Parameters<typeof files.tail>[1]) => {
            calls += 1;
            const answer = await files.tail(file, request);
            return calls === 1 ? answer : change(answer);
          },
        };
        expect(await readPartyRecord(record, root, io)).toEqual({ ok: false, measured: 'changed while read' });
      }
    });

    it('every later tail expects the first tail\'s pin; another file there is a read failure, never a mix of two files', async () => {
      const record = write('mixed.md', `${'a'.repeat(600 * 1024)}\nStatus: needs the owner`);
      const requests: Array<Parameters<typeof files.tail>[1]> = [];
      let first: Awaited<ReturnType<typeof files.tail>> | null = null;
      const io = {
        stat: files.stat,
        tail: async (file: string, request: Parameters<typeof files.tail>[1]) => {
          requests.push(request);
          if (first) throw Object.assign(new Error('another file'), { code: 'agent-file-replaced' });
          first = await files.tail(file, request);
          return first;
        },
      };
      expect(await readPartyRecord(record, root, io)).toEqual({ ok: false, measured: 'cannot be read (agent-file-replaced)' });
      expect(requests).toHaveLength(2);
      expect(requests[0].expect).toBeUndefined();
      expect(requests[1]).toMatchObject({ offset: 512 * 1024, expect: first!.pin, rule: requests[0].rule });
      expect(requests[0].rule).toMatchObject({ root });
    });

    it('admits a party-records subdirectory strictly inside ~/.purplemux in single-user mode, while refusing links and state-root escapes', async () => {
      const fakeHome = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-party-home-')));
      const prevHome = process.env.HOME;
      const prevAgentUser = process.env.PMUX_AGENT_USER;
      process.env.HOME = fakeHome;
      delete process.env.PMUX_AGENT_USER;
      try {
        const stateDir = path.join(fakeHome, '.purplemux');
        const recordsDir = path.join(stateDir, 'party-records');
        fs.mkdirSync(recordsDir, { recursive: true });
        fs.writeFileSync(path.join(stateDir, 'standing-orders.md'), 'SECRET\nStatus: needs the owner\n');

        // 1. Real record strictly inside ~/.purplemux/party-records succeeds.
        const good = write('qa-multicurrency-phase-1211.md', '# Decision\n\nStatus: needs the owner\n', recordsDir);
        expect(await readPartyRecord(good, recordsDir, files)).toEqual({
          ok: true,
          measured: 'last line "Status: needs the owner"',
        });

        // 2. A linked directory inside party-records pointing to ~/.purplemux is still refused.
        fs.symlinkSync(stateDir, path.join(recordsDir, 'escape'));
        const escaped = await readPartyRecord(path.join(recordsDir, 'escape', 'standing-orders.md'), recordsDir, files);
        expect(escaped).toEqual({ ok: false, measured: `outside the records root ${recordsDir} once its links are resolved` });
        expect(JSON.stringify(escaped)).not.toContain('SECRET');

        // 3. Setting recordsRoot to ~/.purplemux itself gets no exemption.
        const stateRootRead = await readPartyRecord(path.join(stateDir, 'standing-orders.md'), stateDir, files);
        expect(stateRootRead).toEqual({ ok: false, measured: `outside the records root ${stateDir} once its links are resolved` });

        // 4. A symlinked party-records dir pointing to ~/.purplemux gets no exemption.
        const linkedRoot = path.join(stateDir, 'linked-records');
        fs.symlinkSync(stateDir, linkedRoot);
        const linkedRead = await readPartyRecord(path.join(linkedRoot, 'standing-orders.md'), linkedRoot, files);
        expect(linkedRead).toEqual({ ok: false, measured: `outside the records root ${linkedRoot} once its links are resolved` });

        // 5. In service-user mode (PMUX_AGENT_USER set), a root inside server state gets no exemption.
        process.env.PMUX_AGENT_USER = 'root';
        const svcRead = await readPartyRecord(good, recordsDir, files);
        expect(svcRead).toEqual({ ok: false, measured: `outside the records root ${recordsDir} once its links are resolved` });
      } finally {
        if (prevHome === undefined) delete process.env.HOME;
        else process.env.HOME = prevHome;
        if (prevAgentUser === undefined) delete process.env.PMUX_AGENT_USER;
        else process.env.PMUX_AGENT_USER = prevAgentUser;
        fs.rmSync(fakeHome, { recursive: true, force: true });
      }
    });
  });

  it('the finding names the record, what was read and the marker it expected', () => {
    expect(recordFinding('i', '/r.md', { ok: true, measured: 'last line "Status: needs the owner"' })).toBeNull();
    expect(recordFinding('i', '/r.md', { ok: false, measured: 'last line "Decision: x" is not the marker' })).toMatchObject({
      rule: 'record', measured: 'record /r.md: last line "Decision: x" is not the marker',
      expected: `a party record under ${RECORDS_ROOT_KEY} whose last non-empty line is "Status: needs the owner" (or "Outcome: needs the owner")`,
    });
    expect(recordFinding('i', '/r.md', undefined)?.measured).toBe('record /r.md: not read');
  });
});

describe('rule: one open item per outside party', () => {
  it('names the open item of the party and its workspace; the key folds case and spaces', () => {
    expect(partyFinding('i2', 'Bank', null)).toBeNull();
    expect(partyFinding('i2', 'Bank', { itemId: 'i1', state: 'open', workspaceId: 'ws-b' })).toEqual({
      rule: 'party', itemId: 'i2', openItemId: 'i1', openWorkspaceId: 'ws-b',
      measured: 'item i1 in ws-b (open) is open for party Bank', expected: 'no other open item for party Bank',
      message: 'REFUSED item i2: an item for this outside party is already open: i1 in ws-b (item i1 in ws-b (open) is open for party Bank; expected no other open item for party Bank)',
    });
    expect(partyKey('  Banking   Circle ')).toBe(partyKey('banking circle'));
  });
});

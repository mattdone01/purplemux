import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { readRuleJudge } from '@/lib/agent-side/local-files';
import { AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentReadRule } from '@/lib/agent-side/types';

// S5b2-2a: the agent side's `tail`, a bounded read from an offset (the consult ruling on the ticket). It judges the
// OPENED descriptor's real path against the rule and the pin before it reads a byte, and every byte comes from that
// one descriptor.

const files = LOCAL_AGENT_SIDE.files;
let dir: string;
let root: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'agent-tail-')));
  root = path.join(dir, 'root');
  await fs.mkdir(root);
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const put = async (file: string, data: string | Buffer): Promise<string> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, data);
  return file;
};

const rule = (extra: Partial<IAgentReadRule> = {}): IAgentReadRule => ({ root, ...extra });

describe('LocalAgentSide.files.tail: what it reads', () => {
  it('reads from an offset, at most maxBytes, and states the size, the end and the pin of the file it read', async () => {
    const file = await put(path.join(root, 'a.jsonl'), '0123456789');
    const st = await fs.stat(file, { bigint: true });
    const tail = await files.tail(file, { offset: 2, maxBytes: 5, rule: rule() });
    expect(tail.data.toString()).toBe('23456');
    expect(tail).toMatchObject({ offset: 2, end: 7, size: 10, pin: { dev: st.dev.toString(), ino: st.ino.toString() } });
    expect(tail.mtimeMs).toBe(Number(st.mtimeMs));
  });

  it("'end' reads the last maxBytes bytes, or the whole of a shorter file", async () => {
    const file = await put(path.join(root, 'a.jsonl'), '0123456789');
    expect(await files.tail(file, { offset: 'end', maxBytes: 4, rule: rule() })).toMatchObject({ offset: 6, end: 10 });
    const all = await files.tail(file, { offset: 'end', maxBytes: 64, rule: rule() });
    expect(all).toMatchObject({ offset: 0, end: 10 });
    expect(all.data.toString()).toBe('0123456789');
  });

  it('an offset at or past the size gives no data and the true size, never an error (consult ruling 2)', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'abc');
    expect(await files.tail(file, { offset: 3, maxBytes: 8, rule: rule() })).toMatchObject({ data: Buffer.alloc(0), offset: 3, end: 3, size: 3 });
    expect(await files.tail(file, { offset: 50, maxBytes: 8, rule: rule() })).toMatchObject({ data: Buffer.alloc(0), offset: 50, end: 50, size: 3 });
  });

  it('a maxBytes of 0 is a stat: no data, the size and the pin', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'abc');
    const tail = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
    expect(tail).toMatchObject({ end: 0, size: 3 });
    expect(tail.data).toHaveLength(0);
  });

  it('reads bytes exactly, a multi-byte character cut at the bound included', async () => {
    const bytes = Buffer.from('a😀b', 'utf-8');
    const file = await put(path.join(root, 'a.jsonl'), bytes);
    expect((await files.tail(file, { offset: 0, maxBytes: 3, rule: rule() })).data.equals(bytes.subarray(0, 3))).toBe(true);
  });

  it(`reads AGENT_TAIL_MAX_BYTES (${AGENT_TAIL_MAX_BYTES}) and refuses a larger request, or a bad offset, before it opens`, async () => {
    const file = await put(path.join(root, 'a.jsonl'), Buffer.alloc(AGENT_TAIL_MAX_BYTES + 10, 0x61));
    expect((await files.tail(file, { offset: 0, maxBytes: AGENT_TAIL_MAX_BYTES, rule: rule() })).data).toHaveLength(AGENT_TAIL_MAX_BYTES);
    for (const maxBytes of [AGENT_TAIL_MAX_BYTES + 1, -1, 1.5, Number.NaN]) {
      await expect(files.tail(file, { offset: 0, maxBytes, rule: rule() }), String(maxBytes)).rejects.toThrow(RangeError);
    }
    for (const offset of [-1, 0.5, Number.POSITIVE_INFINITY]) {
      await expect(files.tail(file, { offset, maxBytes: 1, rule: rule() }), String(offset)).rejects.toThrow(RangeError);
    }
    // no path rule is passed: the path checks run before the request checks
    await expect(files.tail('relative.jsonl', { offset: 0, maxBytes: 1, rule: rule() })).rejects.toThrow(/agent-side path/);
  });

  it('rejects a missing file with ENOENT, as fs does', async () => {
    await expect(files.tail(path.join(root, 'none.jsonl'), { offset: 0, maxBytes: 1, rule: rule() })).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('LocalAgentSide.files.tail: the pin (consult ruling 4)', () => {
  it('reads when expect names the opened file, and refuses another file with AGENT_FILE_REPLACED before it reads', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'first file');
    const { pin } = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
    expect((await files.tail(file, { offset: 0, maxBytes: 5, rule: rule(), expect: pin })).data.toString()).toBe('first');
    await fs.rename(file, `${file}.old`);
    await put(file, 'second file');
    await expect(files.tail(file, { offset: 0, maxBytes: 64, rule: rule(), expect: pin })).rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
    // a pin is compared as written: both parts must match
    await expect(files.tail(`${file}.old`, { offset: 0, maxBytes: 1, rule: rule(), expect: { ...pin, dev: `${pin.dev}0` } }))
      .rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
  });
});

describe('LocalAgentSide.files.tail: the rule, judged on the opened descriptor', () => {
  it('refuses a file outside the root, the root itself, a link in the last part, a folder and a FIFO', async () => {
    const outside = await put(path.join(dir, 'outside.jsonl'), 'secret');
    await expect(files.tail(outside, { offset: 0, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ name: 'PathConfinementError' });
    await fs.symlink(outside, path.join(root, 'link.jsonl'));
    await expect(files.tail(path.join(root, 'link.jsonl'), { offset: 0, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ name: 'PathConfinementError' });
    await fs.mkdir(path.join(root, 'folder.jsonl'));
    await expect(files.tail(path.join(root, 'folder.jsonl'), { offset: 0, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ name: 'PathConfinementError' });
    execFileSync('mkfifo', [path.join(root, 'fifo.jsonl')]);
    await expect(files.tail(path.join(root, 'fifo.jsonl'), { offset: 0, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ name: 'PathConfinementError' });
  });

  it('refuses a file reached through a folder linked out of the root', async () => {
    await put(path.join(dir, 'elsewhere', 's.jsonl'), 'secret');
    await fs.symlink(path.join(dir, 'elsewhere'), path.join(root, 'p'));
    await expect(files.tail(path.join(root, 'p', 's.jsonl'), { offset: 0, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ name: 'PathConfinementError' });
  });

  it('a root given through a link still holds its files (real paths on both sides)', async () => {
    const file = await put(path.join(root, 'p', 's.jsonl'), 'ok');
    await fs.symlink(root, path.join(dir, 'root-link'));
    expect((await files.tail(path.join(dir, 'root-link', 'p', 's.jsonl'), { offset: 0, maxBytes: 8, rule: { root: path.join(dir, 'root-link') } })).data.toString()).toBe('ok');
    expect(file).toBe(path.join(root, 'p', 's.jsonl'));
  });
});

describe('readRuleJudge: the one judge of a read rule', () => {
  it('rel: only the exact real path of root joined with rel passes', async () => {
    const judge = await readRuleJudge(rule({ rel: ['ws-a', 's.jsonl'] }));
    expect(judge(path.join(root, 'ws-a', 's.jsonl'))).toBe(true);
    expect(judge(path.join(root, 'ws-a', 'x', 's.jsonl'))).toBe(false);
    expect(judge(path.join(root, 's.jsonl'))).toBe(false);
  });

  it('a rel part that is not one safe name admits nothing', async () => {
    for (const rel of [['..', 's.jsonl'], ['a/b', 's.jsonl'], ['', 's.jsonl'], ['.', 's.jsonl']]) {
      const judge = await readRuleJudge(rule({ rel }));
      expect(judge(path.join(root, ...rel)), rel.join('|')).toBe(false);
    }
  });

  it('home: a root whose real path is outside the real home admits nothing; inside it, the rule holds', async () => {
    const home = path.join(dir, 'home');
    await fs.mkdir(path.join(home, 'r'), { recursive: true });
    expect((await readRuleJudge({ root, home }))(path.join(root, 's.jsonl'))).toBe(false);
    await fs.symlink(root, path.join(home, 'linked'));
    expect((await readRuleJudge({ root: path.join(home, 'linked'), home }))(path.join(root, 's.jsonl'))).toBe(false);
    expect((await readRuleJudge({ root: path.join(home, 'r'), home }))(path.join(home, 'r', 's.jsonl'))).toBe(true);
  });

  it('denied refuses a real path in (or equal to) a denied folder, unless it is in an allowed one', async () => {
    const judge = await readRuleJudge(rule({ denied: [path.join(root, 'state')], allowed: [path.join(root, 'state', 'copies')] }));
    expect(judge(path.join(root, 'state', 'tokens.jsonl'))).toBe(false);
    expect(judge(path.join(root, 'state'))).toBe(false);
    expect(judge(path.join(root, 'state', 'copies', 'c.jsonl'))).toBe(true);
    expect(judge(path.join(root, 'other', 's.jsonl'))).toBe(true);
  });

  it('a root that cannot be resolved admits nothing, and the root itself is never inside', async () => {
    expect((await readRuleJudge({ root: path.join(dir, 'missing') }))(path.join(dir, 'missing', 's.jsonl'))).toBe(false);
    expect((await readRuleJudge(rule()))(root)).toBe(false);
  });
});

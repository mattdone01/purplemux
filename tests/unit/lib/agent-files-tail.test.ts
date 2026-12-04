import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { filePinOf, readRuleJudge } from '@/lib/agent-side/local-files';
import { samePin } from '@/lib/agent-side/tail-grammar';
import { withBigintStat } from './bigint-stat-stub';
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
    // a file written in the tick of its birth has a ctime equal to its birth on a coarse clock: it pins '0' (#172 r2)
    const birth = st.birthtimeNs === st.ctimeNs ? '0' : st.birthtimeNs.toString();
    expect(tail).toMatchObject({ offset: 2, end: 7, size: 10, pin: { dev: st.dev.toString(), ino: st.ino.toString(), birth } });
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

  const ns = (value: number | string) => BigInt(value);

  it('the pin is unsigned: a dev or ino at 2^63 or more, which a bigint stat reads negative, pins and reads again (#172 F2)', async () => {
    expect(filePinOf({ dev: ns(-1), ino: ns(-5), birthtimeNs: ns(0), ctimeNs: ns(7) }))
      .toEqual({ dev: '18446744073709551615', ino: '18446744073709551611', birth: '0' });
    expect(filePinOf({ dev: ns(1), ino: ns(2), birthtimeNs: ns(-2), ctimeNs: ns(7) }).birth).toBe('18446744073709551614');
    expect(filePinOf({ dev: ns(2049), ino: ns('9223372036854775807'), birthtimeNs: ns('1796397180088473554'), ctimeNs: ns('1796397180088473555') }))
      .toEqual({ dev: '2049', ino: '9223372036854775807', birth: '1796397180088473554' });
    const file = await put(path.join(root, 'a.jsonl'), 'high inode');
    const high = BigInt.asIntN(64, BigInt('0xc000000000000000'));
    await withBigintStat(() => ({ ino: high }), async () => {
      const { pin } = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
      expect(pin.ino).toBe('13835058055282163712');
      // the pin the side made is one the side takes back: no EINVAL on the next tail
      expect((await files.tail(file, { offset: 0, maxBytes: 4, rule: rule(), expect: pin })).data.toString()).toBe('high');
    });
  });

  it("a birth time equal to the ctime, which Node gives when statx is refused, pins '0' (#172 r2 R2-1)", () => {
    expect(filePinOf({ dev: ns(1), ino: ns(2), birthtimeNs: ns(500), ctimeNs: ns(500) }).birth).toBe('0');
    expect(filePinOf({ dev: ns(1), ino: ns(2), birthtimeNs: ns(500), ctimeNs: ns(501) }).birth).toBe('500');
    expect(filePinOf({ dev: ns(1), ino: ns(2), birthtimeNs: ns(0), ctimeNs: ns(0) }).birth).toBe('0');
  });

  it('samePin: dev and ino always; the birth time when the earlier pin holds one (#172 r3 (b): one-sided)', () => {
    const pin = { dev: '1', ino: '2', birth: '300' };
    expect(samePin(pin, { ...pin })).toBe(true);
    expect(samePin(pin, { ...pin, birth: '301' })).toBe(false);
    // an earlier real birth and a current '0': a replacement read in the tick of its birth, so another file
    expect(samePin(pin, { ...pin, birth: '0' })).toBe(false);
    expect(samePin({ ...pin, birth: '0' }, pin)).toBe(true);
    expect(samePin({ ...pin, birth: '0' }, { ...pin, birth: '0' })).toBe(true);
    expect(samePin(pin, { ...pin, ino: '3' })).toBe(false);
    expect(samePin({ ...pin, birth: '0' }, { ...pin, birth: '0', dev: '9' })).toBe(false);
  });

  it('the pin holds the birth time: a new file under the same dev and ino is another file (#172 F6)', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'first file');
    // ext4 gives a removed file's inode to the next file at once; the stub makes that sure here, and keeps each ctime
    // past its birth (a file written after its birth), so the real birth times are compared
    await withBigintStat((st) => ({ dev: ns(7), ino: ns(9), ctimeNs: st.birthtimeNs + ns(1_000) }), async () => {
      const before = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
      expect(before.pin.birth).toBe((await fs.stat(file, { bigint: true })).birthtimeNs.toString());
      await fs.unlink(file);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await put(file, 'second file');
      const after = await fs.stat(file, { bigint: true });
      if (after.birthtimeNs === ns(0)) return; // a file system with no birth time: the next test covers it
      expect(after.birthtimeNs).not.toBe(ns(before.pin.birth));
      await expect(files.tail(file, { offset: 0, maxBytes: 64, rule: rule(), expect: before.pin }))
        .rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
    });
  });

  it('where the file system keeps no birth time, the pin is dev and ino: birth 0 on both sides (#172 F6)', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'no birth');
    await withBigintStat(() => ({ birthtimeNs: ns(0) }), async () => {
      const { pin } = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
      expect(pin.birth).toBe('0');
      expect((await files.tail(file, { offset: 0, maxBytes: 2, rule: rule(), expect: pin })).data.toString()).toBe('no');
      await expect(files.tail(file, { offset: 0, maxBytes: 2, rule: rule(), expect: { ...pin, ino: `${pin.ino}1` } }))
        .rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
    });
  });

  it('statx refused: the birth follows the ctime across an append, and the read goes on (#172 r2 R2-1)', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'one\n');
    await withBigintStat((st) => ({ birthtimeNs: st.ctimeNs }), async () => {
      const first = await files.tail(file, { offset: 0, maxBytes: 64, rule: rule() });
      expect(first.pin.birth).toBe('0');
      await new Promise((resolve) => setTimeout(resolve, 20));
      await fs.appendFile(file, 'two\n');
      const next = await files.tail(file, { offset: first.end, maxBytes: 64, rule: rule(), expect: first.pin });
      expect(next.data.toString()).toBe('two\n');
    });
  });

  it('a mixed pin: one taken with a birth time against a stat that has none now is refused (#172 r3 (b)); an earlier \'0\' reads on; a real differing birth is refused', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'mixed');
    const real = await withBigintStat((st) => ({ ctimeNs: st.birthtimeNs + ns(1_000) }), () => files.tail(file, { offset: 0, maxBytes: 0, rule: rule() }));
    expect(real.pin.birth).not.toBe('0');
    // the fallback switches on midway: this stat gives the ctime as the birth. The earlier pin fails closed (the cost of
    // the one-sided check), and a pin taken now reads on
    await withBigintStat((st) => ({ birthtimeNs: st.ctimeNs }), async () => {
      await expect(files.tail(file, { offset: 0, maxBytes: 5, rule: rule(), expect: real.pin }))
        .rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
      const again = await files.tail(file, { offset: 0, maxBytes: 0, rule: rule() });
      expect((await files.tail(file, { offset: 0, maxBytes: 5, rule: rule(), expect: again.pin })).data.toString()).toBe('mixed');
    });
    // a pin taken with a birth of '0' reads a file that has one now
    await withBigintStat((st) => ({ ctimeNs: st.birthtimeNs + ns(1_000) }), async () => {
      expect((await files.tail(file, { offset: 0, maxBytes: 5, rule: rule(), expect: { ...real.pin, birth: '0' } })).data.toString()).toBe('mixed');
      await expect(files.tail(file, { offset: 0, maxBytes: 5, rule: rule(), expect: { ...real.pin, birth: String(ns(real.pin.birth) + ns(1)) } }))
        .rejects.toMatchObject({ code: AGENT_FILE_REPLACED });
    });
  });
});

describe('LocalAgentSide.files.tail: a size past Number.MAX_SAFE_INTEGER (#172 F1)', () => {
  it('a sparse file of 10 PiB is refused with EOVERFLOW before a byte is read; MAX_SAFE_INTEGER itself is read', async () => {
    const file = await put(path.join(root, 'a.jsonl'), 'sparse');
    await withBigintStat(() => ({ size: BigInt(10) * BigInt(2) ** BigInt(50) }), async () => {
      for (const offset of [0, 'end'] as const) {
        await expect(files.tail(file, { offset, maxBytes: 0, rule: rule() })).rejects.toMatchObject({ code: 'EOVERFLOW' });
        await expect(files.tail(file, { offset, maxBytes: 8, rule: rule() })).rejects.toMatchObject({ code: 'EOVERFLOW' });
      }
    });
    await withBigintStat(() => ({ size: BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1) }), async () => {
      await expect(files.tail(file, { offset: 'end', maxBytes: 0, rule: rule() })).rejects.toMatchObject({ code: 'EOVERFLOW' });
    });
    await withBigintStat(() => ({ size: BigInt(Number.MAX_SAFE_INTEGER) }), async () => {
      expect(await files.tail(file, { offset: 'end', maxBytes: 0, rule: rule() }))
        .toMatchObject({ offset: Number.MAX_SAFE_INTEGER, end: Number.MAX_SAFE_INTEGER, size: Number.MAX_SAFE_INTEGER });
    });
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

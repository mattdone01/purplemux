import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
  filterEnviron, HEAD_CHUNK_BYTES, isForeignCgroup, limiter, localProcOn, NODE_PROC_IO, parseCgroupV2, parseProcStat, readHeadFrom, type IHeadReader, type ILocalProcIo,
} from '@/lib/agent-side/local-proc';
import {
  AGENT_PROC_ARGV_BYTES,
  AGENT_PROC_ENV_VALUE_BYTES,
  AGENT_PROC_ENVIRON_BYTES,
  AGENT_PROC_FIND_ENVIRON_AT_ONCE,
  AGENT_PROC_FIND_MAX,
  AGENT_PROC_MAX_CHILDREN,
  assertAgentProc,
  procOrUnreadable,
  unreadableProc,
} from '@/lib/agent-side/proc';
import { RunnerAgentSide } from '@/lib/agent-side/runner-side';
import type { IAgentProcFindRequest, IAgentProcRequest } from '@/lib/agent-side/types';

// S5b2-2b: every read of another process's /proc goes through the agent side, as one closed record (`proc`) or one
// owner-filtered scan (`procFind`). The rule (proc.ts) refuses a bad request before any read; the local reads
// (local-proc.ts) are tested here on a fake /proc, and once on the real one.

const errno = (code: string) => Object.assign(new Error(code), { code });

/** One fake process: its stat fields and files. A missing file reads ENOENT; an Error value is thrown. */
interface IFake {
  state?: string;
  ppid?: number;
  pgid?: number;
  start?: string;
  /** Start times the stat reads return in turn (a pid reused during a read); the last one repeats. */
  starts?: string[];
  uid?: number;
  comm?: string | Error;
  cmdline?: Buffer | Error;
  environ?: Buffer | Error;
  cwd?: string | Error;
  cgroup?: string | Error;
  /** tid to its children file content; a function runs at the read (a thread that exits while it is read). */
  tasks?: Record<string, string | Error | (() => string | Error)>;
  stat?: Error;
}

const statLine = (pid: number, p: IFake, start: string) =>
  `${pid} (${typeof p.comm === 'string' ? p.comm : 'x'}) ${p.state ?? 'S'} ${p.ppid ?? 1} ${p.pgid ?? pid} ${Array.from({ length: 16 }, () => '0').join(' ')} ${start} 0 0\n`;

const fakeIo = (procs: Record<number, IFake>, extra: Partial<ILocalProcIo> = {}) => {
  const reads: string[] = [];
  const statReads = new Map<number, number>();
  const of = (file: string): [number, IFake, string] => {
    const m = /^\/proc\/(\d+)(?:\/(.*))?$/.exec(file);
    if (!m || !procs[Number(m[1])]) throw errno('ENOENT');
    return [Number(m[1]), procs[Number(m[1])], m[2] ?? ''];
  };
  const value = <T>(v: T | Error | undefined): T => {
    if (v instanceof Error) throw v;
    if (v === undefined) throw errno('ENOENT');
    return v;
  };
  const io: ILocalProcIo = {
    platform: 'linux',
    euid: () => 1000,
    selfPid: 7,
    readFile: async (file) => {
      reads.push(file);
      const [pid, p, rest] = of(file);
      if (rest === 'stat') {
        if (p.stat) throw p.stat;
        const n = statReads.get(pid) ?? 0;
        statReads.set(pid, n + 1);
        const start = p.starts ? p.starts[Math.min(n, p.starts.length - 1)] : p.start ?? `9${pid}`;
        return Buffer.from(statLine(pid, p, start));
      }
      if (rest === 'comm') return Buffer.from(`${value(p.comm)}\n`);
      if (rest === 'cgroup') return Buffer.from(`${value(p.cgroup)}\n`);
      const task = /^task\/(\d+)\/children$/.exec(rest);
      if (task) {
        const file = p.tasks?.[task[1]];
        return Buffer.from(value(typeof file === 'function' ? file() : file));
      }
      throw errno('ENOENT');
    },
    readHead: async (file, max) => {
      reads.push(file);
      const [, p, rest] = of(file);
      const data = value(rest === 'cmdline' ? p.cmdline : rest === 'environ' ? p.environ : undefined);
      return { data: data.subarray(0, max), more: data.length > max };
    },
    readlink: async (file) => {
      reads.push(file);
      const [, p] = of(file);
      return value(p.cwd);
    },
    readdir: async (dir) => {
      reads.push(dir);
      if (dir === '/proc') return [...Object.keys(procs), 'self', 'sys', 'uptime'];
      const [, p] = of(dir);
      return Object.keys(value(p.tasks));
    },
    ownerUid: async (file) => {
      reads.push(file);
      const [, p] = of(file);
      return p.uid ?? 1000;
    },
    ...extra,
  };
  return { io, reads, ...localProcOn(io) };
};

const nul = (...entries: string[]) => Buffer.from(entries.join('\0') + '\0');

describe('the proc rule (assertAgentProc, assertAgentProcFind): EINVAL before any read', () => {
  const BAD_PIDS: unknown[] = [0, 1, -1, 1.5, NaN, '42', 2 ** 53, Infinity, null, undefined];

  it.each(BAD_PIDS.map((pid) => [String(pid), pid]))('refuses pid %s with no read', async (_name, pid) => {
    const fake = fakeIo({ 42: {} });
    await expect(fake.proc({ pid: pid as number, fields: ['state'] })).rejects.toMatchObject({ code: 'EINVAL' });
    expect(fake.reads).toEqual([]);
  });

  it.each([
    ['no field', { fields: [] }],
    ['a repeated field', { fields: ['state', 'state'] }],
    ['an unknown field', { fields: ['environ'] }],
    ['names without the env field', { fields: ['state'], env: ['PMUX_TAB_ID'] }],
    ['the env field without names', { fields: ['env'] }],
    ['an empty name list', { fields: ['env'], env: [] }],
    ['a repeated name', { fields: ['env'], env: ['TMUX', 'TMUX'] }],
    ['a name outside the set', { fields: ['env'], env: ['PMUX_TOKEN'] }],
    ['a name that only starts like one', { fields: ['env'], env: ['PMUX_TAB_ID_OLD'] }],
    ['fields that are no list', { fields: 'state' }],
    ['a start time that is no number', { fields: ['state'], expectStart: '12 x' }],
  ])('refuses %s with no read', async (_name, partial) => {
    const fake = fakeIo({ 42: {} });
    await expect(fake.proc({ pid: 42, ...partial } as unknown as IAgentProcRequest)).rejects.toMatchObject({ code: 'EINVAL' });
    expect(fake.reads).toEqual([]);
  });

  it.each([
    ['another name', { env: { name: 'PMUX_URL', value: 'x' } }],
    ['an empty value', { env: { name: 'PMUX_TAB_ID', value: '' } }],
    ['a value with =', { env: { name: 'PMUX_TAB_ID', value: 'tab=a' } }],
    ['a value with a NUL', { env: { name: 'PMUX_TAB_ID', value: 'tab\0PMUX_TOKEN' } }],
    ['a value with a space', { env: { name: 'PMUX_TAB_ID', value: 'tab a' } }],
    ['a value of 129 characters', { env: { name: 'PMUX_TAB_ID', value: 'a'.repeat(129) } }],
    ['a value that is no string', { env: { name: 'PMUX_TAB_ID', value: 42 } }],
    ['no request', null],
    ['a list', []],
    ['a start bound with no marker', { startedAfter: '12' }],
    ['a start bound that is a number', { env: { name: 'PMUX_TAB_ID', value: 'tab-a' }, startedAfter: 12 }],
    ['a start bound with an exponent', { env: { name: 'PMUX_TAB_ID', value: 'tab-a' }, startedAfter: '1e3' }],
    ['a start bound with a sign', { env: { name: 'PMUX_TAB_ID', value: 'tab-a' }, startedAfter: '-1' }],
    ['an empty start bound', { env: { name: 'PMUX_TAB_ID', value: 'tab-a' }, startedAfter: '' }],
    ['a start bound past 20 digits', { env: { name: 'PMUX_TAB_ID', value: 'tab-a' }, startedAfter: '1'.repeat(21) }],
  ])('procFind refuses %s with no read', async (_name, request) => {
    const fake = fakeIo({ 42: {} });
    await expect(fake.procFind(request as unknown as IAgentProcFindRequest)).rejects.toMatchObject({ code: 'EINVAL' });
    expect(fake.reads).toEqual([]);
  });

  // #155 review r1 (4): a request from the wire may be anything; it is checked before it is unpacked.
  it.each([['null', null], ['undefined', undefined], ['a string', 'pid 42'], ['a number', 42], ['a list', [42, ['state']]]])(
    'proc refuses %s as the request with EINVAL, never a TypeError, and no read', async (_name, request) => {
      expect(() => assertAgentProc(request as unknown as IAgentProcRequest)).toThrow(expect.objectContaining({ code: 'EINVAL' }));
      const fake = fakeIo({ 42: {} });
      await expect(fake.proc(request as unknown as IAgentProcRequest)).rejects.toMatchObject({ code: 'EINVAL' });
      expect(fake.reads).toEqual([]);
    },
  );

  it('a refusal names no planted value past 20 characters', () => {
    try {
      assertAgentProc({ pid: 42, fields: ['env'], env: ['PMUX_TOKEN_s3cret_s3cret_s3cret' as 'TMUX'] });
    } catch (error) {
      expect((error as Error).message).not.toContain('s3cret_s3cret');
    }
  });
});

// HARDEST INPUT 2: the environ forgery. Each entry tries to pass as the marker, or to carry a secret out.
const FORGED = Buffer.concat([
  nul('PMUX_TAB_ID=tab-x', 'PMUX_TAB_ID=tab-ab', 'XPMUX_TAB_ID=tab-ab', 'PMUX_TAB_ID_OLD=tab-ab', 'PMUX_TOKEN=s3cret', 'noequals'),
  Buffer.from([0x4c, 0x41, 0x4e, 0x47, 0x3d, 0xff, 0xfe, 0x00]), // LANG=<two bytes that are not UTF-8>
  nul('TMUX=a=b,1,0'),
]);

describe('the environ filter (HARDEST INPUT 2)', () => {
  it('procFind finds the exact entry for tab-ab, and nothing for tab-a', async () => {
    const fake = fakeIo({ 42: { environ: FORGED, start: '500' } });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [{ pid: 42, startTime: '500' }], unread: 0 });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-a' } })).toEqual({ matches: [], unread: 0 });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-x' } })).toEqual({ matches: [{ pid: 42, startTime: '500' }], unread: 0 });
  });

  it('proc returns both tab values in order and TMUX whole; the secret is in no result', async () => {
    const fake = fakeIo({ 42: { environ: FORGED } });
    const read = await fake.proc({ pid: 42, fields: ['env'], env: ['PMUX_TAB_ID', 'TMUX', 'PMUX_URL'] });
    expect(read).toEqual({ pid: 42, gone: false, env: { PMUX_TAB_ID: ['tab-x', 'tab-ab'], TMUX: ['a=b,1,0'], PMUX_URL: [] } });
    expect(JSON.stringify(read)).not.toContain('s3cret');
    expect(JSON.stringify(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } }))).not.toContain('s3cret');
  });

  it('no error carries the secret either', async () => {
    const fake = fakeIo({ 42: { environ: FORGED } });
    const error = await fake.proc({ pid: 42, fields: ['env'], env: ['PMUX_TOKEN' as 'TMUX'] }).catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'EINVAL' });
    expect(JSON.stringify({ message: (error as Error).message, ...(error as object) })).not.toContain('s3cret');
    expect(fake.reads).toEqual([]);
  });

  it('the filter splits on NUL bytes, so a byte that is not UTF-8 moves no boundary', () => {
    const raw = Buffer.concat([Buffer.from('A=\xff', 'latin1'), Buffer.from([0]), Buffer.from('TMUX=s,1,0\0', 'latin1')]);
    expect(filterEnviron(raw, ['TMUX'])).toEqual({ TMUX: ['s,1,0'] });
    // An environ with no final NUL still has its last entry.
    expect(filterEnviron(Buffer.from('PMUX_URL=http://a:1'), ['PMUX_URL'])).toEqual({ PMUX_URL: ['http://a:1'] });
  });

  it('keeps at most 16 values of a name, and drops a value over 4 KiB', () => {
    const many = nul(...Array.from({ length: 20 }, (_, i) => `TMUX=v${i}`));
    expect(filterEnviron(many, ['TMUX']).TMUX).toEqual(Array.from({ length: 16 }, (_, i) => `v${i}`));
    const long = nul(`PMUX_URL=${'u'.repeat(AGENT_PROC_ENV_VALUE_BYTES + 1)}`, `PMUX_URL=${'u'.repeat(AGENT_PROC_ENV_VALUE_BYTES)}`);
    expect(filterEnviron(long, ['PMUX_URL']).PMUX_URL).toEqual(['u'.repeat(AGENT_PROC_ENV_VALUE_BYTES)]);
  });

  it('an environ over 4 MiB reads as null, and procFind counts it as not read (#223 r1 (2))', async () => {
    const big = Buffer.concat([nul('PMUX_TAB_ID=tab-ab'), Buffer.alloc(AGENT_PROC_ENVIRON_BYTES, 0x41)]);
    const fake = fakeIo({ 42: { environ: big } });
    expect((await fake.proc({ pid: 42, fields: ['env'], env: ['PMUX_TAB_ID'] })).env).toBeNull();
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [], unread: 1 });
  });
});

describe('proc: the record', () => {
  it('returns exactly the fields asked for', async () => {
    const fake = fakeIo({
      42: { state: 'R', ppid: 9, pgid: 40, start: '777', comm: 'claude (x) y', cmdline: nul('node', '', '/opt/claude.js'), cwd: '/w', tasks: { 42: '50 51 ', 43: '49' } },
    });
    expect(await fake.proc({ pid: 42, fields: ['state', 'ppid', 'pgid', 'startTime', 'comm', 'argv', 'cwd', 'children'] })).toEqual({
      pid: 42, gone: false, state: 'R', ppid: 9, pgid: 40, startTime: '777', comm: 'claude (x) y', argv: ['node', '/opt/claude.js'], cwd: '/w', children: [49, 50, 51],
    });
    expect(Object.keys(await fake.proc({ pid: 42, fields: ['cwd'] })).sort()).toEqual(['cwd', 'gone', 'pid']);
  });

  it('a field it cannot read is null; the others stay', async () => {
    const fake = fakeIo({ 42: { comm: 'sh', cwd: errno('EACCES'), environ: errno('EACCES') } });
    expect(await fake.proc({ pid: 42, fields: ['comm', 'cwd', 'env'], env: ['TMUX'] })).toEqual({ pid: 42, gone: false, comm: 'sh', cwd: null, env: null });
  });

  it('argv comes from the first 64 KiB of cmdline only', async () => {
    const fake = fakeIo({ 42: { cmdline: nul('a'.repeat(AGENT_PROC_ARGV_BYTES - 2), 'b'.repeat(40_000)) } });
    const { argv } = await fake.proc({ pid: 42, fields: ['argv'] });
    expect(argv).toEqual(['a'.repeat(AGENT_PROC_ARGV_BYTES - 2), 'b']);
  });

  it('children: null with no children list read (the caller falls back), null past 16384', async () => {
    expect((await fakeIo({ 42: { tasks: { 42: errno('ENOENT') } } }).proc({ pid: 42, fields: ['children'] })).children).toBeNull();
    expect((await fakeIo({ 42: { tasks: undefined } }).proc({ pid: 42, fields: ['children'] })).children).toBeNull();
    const many = Array.from({ length: AGENT_PROC_MAX_CHILDREN + 1 }, (_, i) => i + 100).join(' ');
    expect((await fakeIo({ 42: { tasks: { 42: many } } }).proc({ pid: 42, fields: ['children'] })).children).toBeNull();
    const most = Array.from({ length: AGENT_PROC_MAX_CHILDREN }, (_, i) => i + 100).join(' ');
    expect((await fakeIo({ 42: { tasks: { 42: most } } }).proc({ pid: 42, fields: ['children'] })).children).toHaveLength(AGENT_PROC_MAX_CHILDREN);
  });

  // later_children_partial_read: a list is full only when, in one pass, every thread under task/ gave its children file.
  describe('children: a thread whose children file was not read', () => {
    const tasksRead = (reads: string[]) => reads.filter((file) => file === '/proc/42/task').length;

    it.each([
      ['EACCES on one of two threads', errno('EACCES')],
      ['EIO on one of two threads', errno('EIO')],
      ['ENOENT on one of two threads, still listed', errno('ENOENT')],
    ])('%s: unknown (null), never the other thread\'s list', async (_name, failure) => {
      const fake = fakeIo({ 42: { tasks: { 42: '50', 43: failure } } });
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toBeNull();
      // One pass: the listing and the second look that finds the thread still there; no pass again.
      expect(tasksRead(fake.reads)).toBe(2);
    });

    it('a thread that exits while it is read: its child moved to a thread read before, so the pass starts again', async () => {
      const proc: IFake = { tasks: {} };
      proc.tasks = {
        42: '50',
        43: () => {
          // The kernel moves an exiting thread's children to a live thread of the same process.
          delete proc.tasks![43];
          proc.tasks![42] = '50 51';
          return errno('ENOENT');
        },
      };
      const fake = fakeIo({ 42: proc });
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toEqual([50, 51]);
      // The first listing, the second look after the failed read, and the second pass's listing and its end check.
      expect(tasksRead(fake.reads)).toBe(4);
    });

    // #220 r1 (1), measured on the real kernel: an exiting thread's file can open and read empty, its children already
    // moved; the listing at the end of the pass no longer has the thread, so the pass starts again.
    it('a thread that reads empty as it exits: gone from the listing at the end of the pass, so the pass starts again', async () => {
      const proc: IFake = { tasks: {} };
      proc.tasks = {
        42: '50',
        43: () => {
          delete proc.tasks![43];
          proc.tasks![42] = '50 51';
          return '';
        },
      };
      const fake = fakeIo({ 42: proc });
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toEqual([50, 51]);
      // Each pass lists the threads at its start and at its end.
      expect(tasksRead(fake.reads)).toBe(4);
    });

    it('a listing that cannot be read at the end of the pass: unknown (null), never the pass\'s list', async () => {
      // The process stays; only its thread listing fails after the last thread is read.
      const proc: IFake = { tasks: {} };
      proc.tasks = { 42: '50', 43: () => { proc.tasks = errno('EACCES') as unknown as IFake['tasks']; return '51'; } };
      const fake = fakeIo({ 42: proc });
      const read = await fake.proc({ pid: 42, fields: ['state', 'children'] });
      expect(read).toMatchObject({ gone: false, state: 'S', children: null });
      expect(tasksRead(fake.reads)).toBe(2);
    });

    it('a thread exits in every pass: unknown (null) after 3 passes', async () => {
      const proc: IFake = { tasks: {} };
      const exiting = (tid: number) => () => {
        delete proc.tasks![tid];
        proc.tasks![tid + 1] = exiting(tid + 1);
        return errno('ENOENT');
      };
      proc.tasks = { 42: '50', 43: exiting(43) };
      const fake = fakeIo({ 42: proc });
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toBeNull();
      expect(fake.reads.filter((file) => /^\/proc\/42\/task\/\d+\/children$/.test(file) && !file.endsWith('/42/children'))).toHaveLength(3);
    });

    it('the process ends between the failed read and the second look: unknown (null)', async () => {
      const procs: Record<number, IFake> = {};
      procs[42] = { tasks: { 42: '50', 43: () => { delete procs[42]; return errno('ENOENT'); } } };
      const fake = fakeIo(procs);
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toBeNull();
      expect(tasksRead(fake.reads)).toBe(2);
    });

    it('every thread read: the union in one pass, two listings', async () => {
      const fake = fakeIo({ 42: { tasks: { 42: '50 52', 43: '', 44: '51' } } });
      expect((await fake.proc({ pid: 42, fields: ['children'] })).children).toEqual([50, 51, 52]);
      // The listing at the start of the pass and the one at its end.
      expect(tasksRead(fake.reads)).toBe(2);
    });
  });

  // #223 r1 (6): the size rule through the local side's own read. 3 names of 16 values of 4,096 control bytes: each
  // byte is 6 bytes of JSON (\u0001), so the record is about 1.2 MB, past AGENT_PROC_ANSWER_BYTES (768 KiB).
  it('a record past AGENT_PROC_ANSWER_BYTES reads as unreadable (every field null), never as gone; one name stays under it', async () => {
    const value = '\u0001'.repeat(AGENT_PROC_ENV_VALUE_BYTES);
    const names = ['PMUX_TAB_ID', 'PMUX_URL', 'TMUX'] as const;
    const environ = nul(...names.flatMap((name) => Array.from({ length: 16 }, () => `${name}=${value}`)));
    const fake = fakeIo({ 42: { environ, cwd: '/w' } });
    expect(await fake.proc({ pid: 42, fields: ['cwd', 'env'], env: [...names] })).toEqual({ pid: 42, gone: false, cwd: null, env: null });
    const one = await fake.proc({ pid: 42, fields: ['env'], env: ['TMUX'] });
    expect(one.env?.TMUX).toHaveLength(16);
  });

  it('a pid with no process reads as gone, every field null', async () => {
    const fake = fakeIo({});
    expect(await fake.proc({ pid: 42, fields: ['state', 'comm'] })).toEqual({ pid: 42, gone: true, state: null, comm: null });
  });

  it('a start time other than expectStart reads as gone (a reused pid), and reads nothing more', async () => {
    const fake = fakeIo({ 42: { start: '900', comm: 'sleep' } });
    expect(await fake.proc({ pid: 42, fields: ['comm'], expectStart: '800' })).toEqual({ pid: 42, gone: true, comm: null });
    expect(fake.reads).toEqual(['/proc/42/stat']);
    expect(await fake.proc({ pid: 42, fields: ['comm'], expectStart: '900' })).toEqual({ pid: 42, gone: false, comm: 'sleep' });
  });

  it('a start time that changes between the first and the last stat read reads as gone', async () => {
    const fake = fakeIo({ 42: { starts: ['100', '200'], comm: 'sleep' } });
    expect(await fake.proc({ pid: 42, fields: ['comm'] })).toEqual({ pid: 42, gone: true, comm: null });
  });

  it('a stat it cannot read is unreadable, never gone', async () => {
    const fake = fakeIo({ 42: { stat: errno('EACCES'), comm: 'sleep' } });
    expect(await fake.proc({ pid: 42, fields: ['state', 'comm'] })).toEqual({ pid: 42, gone: false, state: null, comm: null });
  });

  it('parses a stat line whose comm holds spaces and parentheses', () => {
    expect(parseProcStat(statLine(42, { comm: 'a) b (c', state: 'Z', ppid: 3, pgid: 4 }, '55'))).toEqual({ state: 'Z', ppid: 3, pgid: 4, startTime: '55' });
    expect(parseProcStat('42 (x) S')).toBeNull();
    expect(parseProcStat('garbage')).toBeNull();
  });
});

describe('procFind: the owner filter and the bounds', () => {
  it('returns only processes of the side\'s own euid, never its own pid or a pid below 2, in ascending order', async () => {
    const fake = fakeIo({
      1: {}, 7: {}, 300: {}, 20: {}, 21: { uid: 0 }, 22: { uid: 1001 }, 23: { stat: errno('EACCES') }, 24: { uid: 0, stat: errno('EACCES') },
    });
    const scan = await fake.procFind({});
    expect(scan.matches.map((m) => m.pid)).toEqual([20, 300]);
    // 23 is the side's own and its stat could not be read: counted; 24 is another user's: never counted
    expect(scan.unread).toBe(1);
  });

  it('a marked process of another uid is never found, even with the marker (a root or ptrace-capable side)', async () => {
    const fake = fakeIo({ 21: { uid: 0, environ: nul('PMUX_TAB_ID=tab-ab') }, 22: { environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [{ pid: 22, startTime: '922' }], unread: 0 });
    expect(fake.reads).not.toContain('/proc/21/environ');
  });

  // #155 review r2 (3): the owner check comes before the stat reads, so another user's process costs no stat read.
  it('another user\'s process costs one owner check and no stat read', async () => {
    const fake = fakeIo({ 20: {}, 21: { uid: 0 }, 22: { uid: 1001, environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect((await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } }))).toEqual({ matches: [], unread: 0 });
    for (const pid of [21, 22]) expect(fake.reads.filter((file) => file.startsWith(`/proc/${pid}`))).toEqual([`/proc/${pid}`]);
    expect(fake.reads.filter((file) => file === '/proc/20/stat')).toHaveLength(1);
  });

  it('a pid that turns to another owner between the owner check and the first stat read is not found', async () => {
    let checks = 0;
    const fake = fakeIo({ 22: { environ: nul('PMUX_TAB_ID=tab-ab') } }, { ownerUid: async () => ((checks += 1) === 1 ? 1000 : 0) });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [], unread: 0 });
    expect(fake.reads).not.toContain('/proc/22/environ');
  });

  it('a pid reused during the scan is not found', async () => {
    const fake = fakeIo({ 22: { starts: ['1', '2'], environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [], unread: 0 });
  });

  // #223 r1 (2): a process of the side's euid that the scan could not read may hold the marker: it is counted, so the
  // reaper never reads the scan as every match. A gone process is no match and is not counted.
  it.each([
    ['an environ it may not read (not dumpable)', { environ: errno('EACCES') }, 1],
    ['an environ over the cap', { environ: Buffer.alloc(AGENT_PROC_ENVIRON_BYTES + 1, 0x41) }, 1],
    ['an environ of a process that exited (ENOENT)', { environ: errno('ENOENT') }, 0],
    ['an environ of a process that exited (ESRCH)', { environ: errno('ESRCH') }, 0],
    ['an environ without the marker', { environ: nul('HOME=/h') }, 0],
    ['a first stat it may not read', { stat: errno('EACCES'), environ: nul('PMUX_TAB_ID=tab-ab') }, 1],
    ['another user\'s environ it may not read', { uid: 0, environ: errno('EACCES') }, 0],
  ] as Array<[string, IFake, number]>)('%s: unread %d', async (_name, proc, unread) => {
    const fake = fakeIo({ 30: { environ: nul('PMUX_TAB_ID=tab-ab') }, 31: proc });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [{ pid: 30, startTime: '930' }], unread });
  });

  it('a last stat it may not read is counted; a last stat of a process that exited is not', async () => {
    let lastStat = errno('EACCES');
    const procs: Record<number, IFake> = { 31: { environ: nul('PMUX_TAB_ID=tab-ab') } };
    const fake = fakeIo(procs, {
      readFile: async (file) => {
        // the first stat answers; the stat after the environ read fails
        if (file === '/proc/31/stat' && fake.reads.includes('/proc/31/environ')) throw lastStat;
        return base.io.readFile(file);
      },
    });
    const base = fakeIo(procs);
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [], unread: 1 });
    lastStat = errno('ENOENT');
    fake.reads.length = 0;
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual({ matches: [], unread: 0 });
  });

  it(`rejects E2BIG past ${AGENT_PROC_FIND_MAX} matches`, async () => {
    const procs: Record<number, IFake> = {};
    for (let pid = 10; pid < 10 + AGENT_PROC_FIND_MAX + 1; pid += 1) procs[pid] = {};
    await expect(fakeIo(procs).procFind({})).rejects.toMatchObject({ code: 'E2BIG' });
    delete procs[10];
    expect((await fakeIo(procs).procFind({})).matches).toHaveLength(AGENT_PROC_FIND_MAX);
  }, 60_000);

  it('a process table it cannot list rejects', async () => {
    const fake = fakeIo({}, { readdir: async () => { throw errno('EACCES'); } });
    await expect(fake.procFind({})).rejects.toMatchObject({ code: 'EACCES' });
  });
});

// #223 r1 (2), ruling (F): an unread process of the side's euid counts only when it could hold this tab's marker: it
// started at or after the pane shell (`startedAfter`; no bound without one), and the walk up its parents, over what the
// scan read, meets this marker, or meets only unread processes up to pid 1, another user's process or a pid the scan
// did not list. A readable parent without the marker ends the walk. The walk stops at FIND_WALK_MAX (64) and at a
// cycle, and then it counts. The kinds are the ones measured on mdserver1 (5 Dec).
describe('procFind: which unread processes count (ruling F)', () => {
  const MARK = 'PMUX_TAB_ID=tab-ab';
  const scan = { env: { name: 'PMUX_TAB_ID' as const, value: 'tab-ab' } };
  const PANE = '1000';
  const bounded = { ...scan, startedAfter: PANE };
  const DENIED = errno('EACCES');
  /** The pane shell (50, marked) and the host's old unread daemons: systemd --user (60), (sd-pam) (61), ssh-agent (62). */
  const host = (): Record<number, IFake> => ({
    50: { ppid: 40, start: PANE, environ: nul(MARK) },
    40: { ppid: 1, start: '900', environ: nul('HOME=/h') },
    60: { ppid: 1, start: '10', environ: DENIED },
    61: { ppid: 60, start: '11', environ: DENIED },
    62: { ppid: 1, start: '12', environ: DENIED },
  });
  const unreadOf = async (procs: Record<number, IFake>, request: IAgentProcFindRequest = bounded) => {
    const found = await fakeIo(procs).procFind(request);
    expect(found.matches.map(({ pid }) => pid)).toContain(50);
    return found.unread;
  };

  it('the measured kinds give 0: old init-parented daemons, and another tab\'s sandboxed command under a readable parent', async () => {
    expect(await unreadOf({
      ...host(),
      // another tab's sandboxed command: seconds old, not dumpable, under its readable python parent with another marker
      70: { ppid: 1, start: '1500', environ: nul('PMUX_TAB_ID=tab-other') },
      71: { ppid: 70, start: '1600', environ: DENIED },
      // and under a readable parent with no marker at all
      72: { ppid: 40, start: '1700', environ: DENIED },
    })).toBe(0);
  });

  it('with no start bound, the old daemons count: the walk from each meets only unread processes up to pid 1', async () => {
    expect(await unreadOf(host(), scan)).toBe(3);
  });

  it.each([
    ['this tab\'s sandboxed command under the pane shell', { 80: { ppid: 50, start: '1100', environ: DENIED } }, 1],
    ['this tab\'s sandboxed command under a marked child of the pane shell', {
      81: { ppid: 50, start: '1100', environ: nul(MARK) }, 82: { ppid: 81, start: '1200', environ: DENIED },
    }, 1],
    ['an unread process under this tab\'s unread command', {
      80: { ppid: 50, start: '1100', environ: DENIED }, 83: { ppid: 80, start: '1150', environ: DENIED },
    }, 2],
    ['an orphan of this tab under systemd --user', { 90: { ppid: 60, start: '1200', environ: DENIED } }, 1],
    ['an orphan of this tab under pid 1', { 91: { ppid: 1, start: '1200', environ: DENIED } }, 1],
    ['an orphan that started with the pane shell (the bound holds at equal)', { 91: { ppid: 1, start: PANE, environ: DENIED } }, 1],
    // the parent whose stat it could not read counts too: its start is unknown, so no bound
    ['an unreadable stat in the chain', { 92: { ppid: 93, start: '1300', environ: DENIED }, 93: { stat: DENIED } }, 2],
    ['a parent of another user', { 95: { ppid: 96, start: '1300', environ: DENIED }, 96: { uid: 0 } }, 1],
    ['a parent the scan did not list (gone)', { 97: { ppid: 555, start: '1300', environ: DENIED } }, 1],
    ['a parent that is the side itself (never listed)', { 98: { ppid: 7, start: '1300', environ: DENIED } }, 1],
    ['a cycle of two unread processes', {
      100: { ppid: 101, start: '1300', environ: DENIED }, 101: { ppid: 100, start: '1300', environ: DENIED },
    }, 2],
    ['an environ over the cap under the pane shell', { 84: { ppid: 50, start: '1100', environ: Buffer.alloc(AGENT_PROC_ENVIRON_BYTES + 1, 0x41) } }, 1],
  ] as Array<[string, Record<number, IFake>, number]>)('%s counts', async (_name, extra, unread) => {
    expect(await unreadOf({ ...host(), ...extra })).toBe(unread);
  });

  it('an unread process that started before the pane shell does not count, even under the pane shell', async () => {
    expect(await unreadOf({ ...host(), 85: { ppid: 50, start: '999', environ: DENIED } })).toBe(0);
  });

  it('a chain longer than the walk bound counts: only the 64 nearest a clean parent are read as clean', async () => {
    // 70 unread processes c0..c69 (pid 200 + i, parent 201 + i), and a readable clean parent (270) at the top: c_i
    // reaches it in 70 - 1 - i steps, so c0..c5 pass the bound of 64 and count, and c6..c69 do not.
    const procs = host();
    for (let i = 0; i < 70; i += 1) procs[200 + i] = { ppid: 201 + i, start: '1300', environ: DENIED };
    procs[270] = { ppid: 1, start: '1250', environ: nul('HOME=/h') };
    expect(await unreadOf(procs)).toBe(6);
  });

  it('a process with the marker whose last stat it could not read counts with no walk', async () => {
    const procs: Record<number, IFake> = { ...host(), 86: { ppid: 40, start: '1100', environ: nul(MARK) } };
    const base = fakeIo(procs);
    const fake = fakeIo(procs, {
      readFile: async (file) => {
        if (file === '/proc/86/stat' && fake.reads.includes('/proc/86/environ')) throw errno('EACCES');
        return base.io.readFile(file);
      },
    });
    expect(await fake.procFind(bounded)).toEqual({ matches: [{ pid: 50, startTime: PANE }], unread: 1 });
  });

  describe('other-user ancestors and cgroup v2 isolation (sshd, smbd, docker vs sudo)', () => {
    const SELF_USER_MGR = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/purplemux.service';
    const TAB_SCOPE = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/tmux-spawn-1111.scope';
    const hostWithCgroup = (selfCgroup = SELF_USER_MGR): Record<number, IFake> => ({
      ...host(),
      7: { cgroup: selfCgroup },
    });

    it('parses cgroup v2 unified paths and rejects v1/malformed inputs', () => {
      expect(parseCgroupV2('0::/system.slice/smbd.service\n')).toBe('/system.slice/smbd.service');
      expect(parseCgroupV2('12:pids:/user.slice\n0::/user.slice/user-1000.slice/session-1.scope\n')).toBe('/user.slice/user-1000.slice/session-1.scope');
      expect(parseCgroupV2('1:name=systemd:/system.slice/smbd.service\n')).toBeNull();
      expect(parseCgroupV2('')).toBeNull();
    });

    it('isForeignCgroup distinguishes foreign system/session units and fails closed on shared or ambiguous paths', () => {
      const selfUser = '/user.slice/user-1000.slice/user@1000.service/app.slice/purplemux.service';
      expect(isForeignCgroup('/system.slice/smbd.service', selfUser, 1000, true)).toBe(true);
      expect(isForeignCgroup('/system.slice/docker-abc.scope', selfUser, 1000, false)).toBe(true);
      expect(isForeignCgroup('/machine.slice/vm-1.scope', selfUser, 1000, false)).toBe(true);
      expect(isForeignCgroup('/system.slice/purplemux.service', '/system.slice/purplemux.service', 1000, true)).toBe(false);
      expect(isForeignCgroup('/system.slice', selfUser, 1000, true)).toBe(false);
      expect(isForeignCgroup('/', selfUser, 1000, true)).toBe(false);
      expect(isForeignCgroup('/user.slice/user-1000.slice/session-42.scope', selfUser, 1000, true)).toBe(true);
      expect(isForeignCgroup('/user.slice/user-1000.slice/session-42.scope', selfUser, 1000, false)).toBe(false);
      expect(isForeignCgroup('/user.slice/user-1000.slice/session-42.scope', '/user.slice/user-1000.slice/session-99.scope', 1000, true)).toBe(true);
      expect(isForeignCgroup('/user.slice/user-1000.slice/session-42.scope', '/user.slice/user-1000.slice/session-42.scope', 1000, true)).toBe(false);
      expect(isForeignCgroup('/user.slice/user-1000.slice/user@1000.service/app.slice/tmux-spawn-1.scope', selfUser, 1000, true)).toBe(false);
      expect(isForeignCgroup('/user.slice/user-1001.slice/user@1001.service', selfUser, 1000, true)).toBe(true);
    });

    it('excludes post-tab sshd-session/sftp-server, smbd, and docker container processes in foreign systemd units', async () => {
      expect(await unreadOf({
        ...hostWithCgroup(),
        // sshd-session + sftp-server spawned after the tab, under root sshd-session -> root sshd (/system.slice/ssh.service)
        300: { uid: 0, ppid: 1, start: '900', cgroup: '0::/system.slice/ssh.service' },
        301: { uid: 0, ppid: 300, start: '1200', cgroup: '0::/user.slice/user-1000.slice/session-99.scope' },
        302: { ppid: 301, start: '1201', environ: DENIED, cgroup: '0::/user.slice/user-1000.slice/session-99.scope' },
        303: { ppid: 302, start: '1202', environ: DENIED, cgroup: '0::/user.slice/user-1000.slice/session-99.scope' },
        // orphaned sshd-session whose root sshd reloaded (ppid=1 in a login session scope, side is in user@1000.service)
        310: { uid: 0, ppid: 1, start: '1250', cgroup: '0::/user.slice/user-1000.slice/session-100.scope' },
        311: { ppid: 310, start: '1251', environ: DENIED, cgroup: '0::/user.slice/user-1000.slice/session-100.scope' },
        // smbd master + worker both started AFTER the tab in /system.slice/smbd.service
        320: { uid: 0, ppid: 1, start: '1300', cgroup: '0::/system.slice/smbd.service' },
        321: { ppid: 320, start: '1350', environ: DENIED, cgroup: '0::/system.slice/smbd.service' },
        // docker container (java -> kc.sh -> containerd-shim) started AFTER the tab
        330: { uid: 0, ppid: 1, start: '1400', cgroup: '0::/system.slice/containerd.service' },
        331: { ppid: 330, start: '1401', environ: DENIED, cgroup: '0::/system.slice/docker-abc.scope' },
        332: { ppid: 331, start: '1402', environ: DENIED, cgroup: '0::/system.slice/docker-abc.scope' },
        // direct init-parented container process in /system.slice/docker-*.scope
        333: { ppid: 1, start: '1410', environ: DENIED, cgroup: '0::/system.slice/docker-def.scope' },
        // unrelated clean shell running sudo -> unread euid child
        340: { ppid: 1, start: '1100', environ: nul('PMUX_TAB_ID=tab-other') },
        341: { uid: 0, ppid: 340, start: '1450', cgroup: TAB_SCOPE },
        342: { ppid: 341, start: '1451', environ: DENIED, cgroup: TAB_SCOPE },
      })).toBe(0);
    });

    it.each([
      ['sudo launched under this tab\'s marked shell', {
        400: { uid: 0, ppid: 50, start: '1100', cgroup: TAB_SCOPE },
        401: { ppid: 400, start: '1101', environ: DENIED, cgroup: TAB_SCOPE },
      }, SELF_USER_MGR, 1],
      ['orphaned sudo in user@1000.service tmux scope', {
        402: { uid: 0, ppid: 1, start: '1100', cgroup: TAB_SCOPE },
        403: { ppid: 402, start: '1101', environ: DENIED, cgroup: TAB_SCOPE },
      }, SELF_USER_MGR, 1],
      ['orphaned root parent in the same login session scope as the side', {
        404: { uid: 0, ppid: 1, start: '1100', cgroup: '0::/user.slice/user-1000.slice/session-42.scope' },
        405: { ppid: 404, start: '1101', environ: DENIED, cgroup: '0::/user.slice/user-1000.slice/session-42.scope' },
      }, '0::/user.slice/user-1000.slice/session-42.scope', 1],
      ['process in the same /system.slice unit as the side', {
        406: { uid: 0, ppid: 1, start: '1100', cgroup: '0::/system.slice/purplemux.service' },
        407: { ppid: 406, start: '1101', environ: DENIED, cgroup: '0::/system.slice/purplemux.service' },
      }, '0::/system.slice/purplemux.service', 1],
      ['recycled other-user parent (startTime after child startTime)', {
        408: { uid: 0, ppid: 1, start: '1500', cgroup: '0::/system.slice/smbd.service' },
        409: { ppid: 408, start: '1101', environ: DENIED, cgroup: '0::/system.slice/smbd.service' },
      }, SELF_USER_MGR, 1],
      ['other-user parent whose stat cannot be read', {
        410: { uid: 0, stat: DENIED, cgroup: '0::/system.slice/smbd.service' },
        411: { ppid: 410, start: '1101', environ: DENIED, cgroup: '0::/system.slice/smbd.service' },
      }, SELF_USER_MGR, 1],
      ['other-user parent whose cgroup is v1 only', {
        412: { uid: 0, ppid: 1, start: '1100', cgroup: '1:name=systemd:/system.slice/smbd.service' },
        413: { ppid: 412, start: '1101', environ: DENIED },
      }, SELF_USER_MGR, 1],
      ['other-user parent whose pid is reused during lazy lookup', {
        414: { uid: 0, ppid: 1, starts: ['1100', '1600'], cgroup: '0::/system.slice/smbd.service' },
        415: { ppid: 414, start: '1101', environ: DENIED },
      }, SELF_USER_MGR, 1],
    ] as Array<[string, Record<number, IFake>, string, number]>)('fails closed: %s counts', async (_name, extra, selfCgroup, unread) => {
      expect(await unreadOf({ ...hostWithCgroup(selfCgroup), ...extra })).toBe(unread);
    });
  });
});

// #223 r1 (1): each environ read takes the target's memory lock, so a process in D state holds a pool thread. A marker
// scan runs at most AGENT_PROC_FIND_ENVIRON_AT_ONCE of them at one time (the runner passes less on a small row); its
// stat reads still run in batches.
describe('procFind: the environ reads at one time', () => {
  /** Every queued promise job runs before this settles. */
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));

  const stuckIo = (count: number) => {
    const procs: Record<number, IFake> = {};
    for (let pid = 100; pid < 100 + count; pid += 1) procs[pid] = { environ: nul('PMUX_TAB_ID=tab-ab') };
    const base = fakeIo(procs);
    let inFlight = 0;
    let most = 0;
    let statsAtOnce = 0;
    let mostStats = 0;
    const held: Array<() => void> = [];
    const fake = fakeIo(procs, {
      readHead: async (file, max) => {
        inFlight += 1;
        most = Math.max(most, inFlight);
        // a process in D state: the read answers only when the test lets it
        await new Promise<void>((resolve) => held.push(resolve));
        inFlight -= 1;
        return base.io.readHead(file, max);
      },
      readFile: async (file) => {
        statsAtOnce += 1;
        mostStats = Math.max(mostStats, statsAtOnce);
        await Promise.resolve();
        statsAtOnce -= 1;
        return base.io.readFile(file);
      },
    });
    const release = async (): Promise<void> => {
      await turn();
      held.splice(0).forEach((resolve) => resolve());
      await turn();
    };
    return { fake, release, most: () => most, inFlight: () => inFlight, mostStats: () => mostStats };
  };

  it.each([
    ['the default', undefined, AGENT_PROC_FIND_ENVIRON_AT_ONCE],
    ['a row of one', 1, 1],
  ])('%s: 40 marked processes whose environ reads hang hold at most %s threads', async (_name, environAtOnce, most) => {
    const h = stuckIo(40);
    const scan = h.fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } }, environAtOnce === undefined ? {} : { environAtOnce });
    await turn();
    expect(h.inFlight()).toBe(most);
    // the hang ends a few reads at a time: never more than the bound in flight, and every match is found
    for (let round = 0; round < 60 && h.inFlight() > 0; round += 1) await h.release();
    const found = await scan;
    expect(h.most()).toBe(most);
    expect(found.matches).toHaveLength(40);
    expect(found.unread).toBe(0);
    // the stat reads are not bound by it
    expect(h.mostStats()).toBeGreaterThan(most);
  });

  it('a scan with no marker reads no environ', async () => {
    const h = stuckIo(5);
    expect((await h.fake.procFind({})).matches).toHaveLength(5);
    expect(h.most()).toBe(0);
  });

  // The race: the first call ends and wakes the second, and a third call comes after the slot is freed and before the
  // second runs. Where that window falls in microtask hops depends on the code, so the third call comes at each depth.
  it.each(Array.from({ length: 13 }, (_, depth) => [depth]))(
    'the limiter hands a freed slot to the first waiter: a third call %i hops after the release never makes it two',
    async (depth) => {
      const run = limiter(1);
      let running = 0;
      let most = 0;
      const gates: Array<() => void> = [];
      const call = () => run(async () => {
        running += 1;
        most = Math.max(most, running);
        await new Promise<void>((resolve) => gates.push(resolve));
        running -= 1;
      });
      const calls = [call(), call()];
      await Promise.resolve();
      gates.shift()!();
      for (let i = 0; i < depth; i += 1) await Promise.resolve();
      calls.push(call());
      let ended = 0;
      for (const done of calls) void done.then(() => { ended += 1; });
      for (let round = 0; round < 50 && ended < calls.length; round += 1) {
        gates.shift()?.();
        for (let i = 0; i < 10; i += 1) await Promise.resolve();
      }
      await Promise.all(calls);
      expect(most).toBe(1);
    },
  );
});

describe('the sides', () => {
  it('off Linux the local reads reject ENOSYS, after the rule', async () => {
    const fake = fakeIo({ 42: {} }, { platform: 'darwin' });
    await expect(fake.proc({ pid: 42, fields: ['state'] })).rejects.toMatchObject({ code: 'ENOSYS' });
    await expect(fake.procFind({})).rejects.toMatchObject({ code: 'ENOSYS' });
    await expect(fake.proc({ pid: 1, fields: ['state'] })).rejects.toMatchObject({ code: 'EINVAL' });
    expect(fake.reads).toEqual([]);
  });

  it('the runner side applies the rule first (EINVAL), then with no runner rejects ERUNNERDOWN (later_runner_proc)', async () => {
    const side = new RunnerAgentSide();
    await expect(side.proc({ pid: 1, fields: ['state'] })).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(side.procFind({ env: { name: 'PMUX_TAB_ID', value: 'a b' } })).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(side.proc({ pid: 42, fields: ['state'] })).rejects.toMatchObject({ code: 'ERUNNERDOWN', message: 'no runner is connected' });
    await expect(side.procFind({})).rejects.toMatchObject({ code: 'ERUNNERDOWN' });
  });

  it('the refusing side rejects ENOAGENTSIDE', async () => {
    await expect(REFUSING_AGENT_SIDE.proc({ pid: 42, fields: ['state'] })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    await expect(REFUSING_AGENT_SIDE.procFind({})).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });

  it('procOrUnreadable reads any rejection as unreadable, never gone', async () => {
    const request: IAgentProcRequest = { pid: 42, fields: ['state', 'cwd'] };
    expect(await procOrUnreadable(() => new RunnerAgentSide().proc(request), request)).toEqual({ pid: 42, gone: false, state: null, cwd: null });
    expect(unreadableProc(request)).toEqual({ pid: 42, gone: false, state: null, cwd: null });
  });
});

describe('readHead (the bounded read)', () => {
  it('reads at most max bytes and says whether the file holds more', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-proc-'));
    try {
      const file = path.join(dir, 'f');
      fs.writeFileSync(file, 'abcdef');
      expect(await NODE_PROC_IO.readHead(file, 4)).toEqual({ data: Buffer.from('abcd'), more: true });
      expect(await NODE_PROC_IO.readHead(file, 6)).toEqual({ data: Buffer.from('abcdef'), more: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // #155 review r1 (1): the 4 MiB environ cap is a limit, never an allocation. Each read asks for at most one chunk,
  // and a short file costs one chunk, not the cap.
  const fakeReader = (content: Buffer, step = Infinity) => {
    let at = 0;
    const asked: number[] = [];
    const reader: IHeadReader = {
      read: async (buffer, offset, length) => {
        asked.push(length);
        const n = Math.min(length, step, content.length - at);
        content.copy(buffer, offset, at, at + n);
        at += n;
        return { bytesRead: n };
      },
    };
    return { reader, asked };
  };
  const MIB4 = 4 * 1024 * 1024;

  it('a short environ under the 4 MiB cap asks for one chunk, then sees the end', async () => {
    const { reader, asked } = fakeReader(Buffer.from('PMUX_TAB_ID=tab-a\0'));
    expect(await readHeadFrom(reader, MIB4)).toEqual({ data: Buffer.from('PMUX_TAB_ID=tab-a\0'), more: false });
    expect(asked).toEqual([HEAD_CHUNK_BYTES, HEAD_CHUNK_BYTES]);
  });

  it('a file over the cap is read in chunks up to max + 1 bytes, and no read asks past them', async () => {
    const content = Buffer.alloc(MIB4 + 3 * HEAD_CHUNK_BYTES, 0x61);
    const { reader, asked } = fakeReader(content);
    const read = await readHeadFrom(reader, MIB4);
    expect(read.more).toBe(true);
    expect(read.data.length).toBe(MIB4);
    expect(Math.max(...asked)).toBe(HEAD_CHUNK_BYTES);
    expect(asked.reduce((a, b) => a + b, 0)).toBe(MIB4 + 1);
    expect(asked.at(-1)).toBe(1);
  });

  it('a file of exactly max bytes is whole, and short reads join in order', async () => {
    const content = Buffer.from(Array.from({ length: 200 }, (_, i) => i));
    const { reader, asked } = fakeReader(content, 7);
    expect(await readHeadFrom(reader, 200)).toEqual({ data: content, more: false });
    expect(asked.every((n) => n <= 201)).toBe(true);
    const { reader: one } = fakeReader(content, 7);
    expect(await readHeadFrom(one, 199)).toEqual({ data: content.subarray(0, 199), more: true });
    const { reader: none } = fakeReader(content);
    expect(await readHeadFrom(none, 0)).toEqual({ data: Buffer.alloc(0), more: true });
  });
});

describe.runIf(process.platform === 'linux')('the local side on the real /proc', () => {
  const children: ChildProcess[] = [];
  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  it('reads a marked child and finds it by its marker; never returns its own pid', async () => {
    const tab = `tab-proc${Math.random().toString(36).slice(2, 10)}`;
    const child = spawn('sleep', ['30'], { stdio: 'ignore', cwd: os.tmpdir(), env: { ...process.env, PMUX_TAB_ID: tab, PMUX_SECRET_PLANT: 's3cret' } });
    children.push(child);
    const pid = child.pid!;
    let read = await LOCAL_AGENT_SIDE.proc({ pid, fields: ['ppid', 'comm', 'argv', 'cwd', 'startTime', 'env'], env: ['PMUX_TAB_ID'] });
    for (let i = 0; i < 100 && read.comm !== 'sleep'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      read = await LOCAL_AGENT_SIDE.proc({ pid, fields: ['ppid', 'comm', 'argv', 'cwd', 'startTime', 'env'], env: ['PMUX_TAB_ID'] });
    }
    expect(read).toMatchObject({ pid, gone: false, ppid: process.pid, comm: 'sleep', argv: ['sleep', '30'], cwd: fs.realpathSync(os.tmpdir()), env: { PMUX_TAB_ID: [tab] } });
    expect(JSON.stringify(read)).not.toContain('s3cret');
    // unread is the host's own count (a process of this user that is not dumpable, say): only the matches are fixed here
    expect((await LOCAL_AGENT_SIDE.procFind({ env: { name: 'PMUX_TAB_ID', value: tab } })).matches).toEqual([{ pid, startTime: read.startTime }]);
    expect((await LOCAL_AGENT_SIDE.procFind({})).matches.map((m) => m.pid)).not.toContain(process.pid);
    expect((await LOCAL_AGENT_SIDE.proc({ pid, fields: ['state'], expectStart: `${read.startTime}1` })).gone).toBe(true);
  }, 15_000);
});

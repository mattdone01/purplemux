import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import {
  filterEnviron, HEAD_CHUNK_BYTES, localProcOn, NODE_PROC_IO, parseProcStat, readHeadFrom, type IHeadReader, type ILocalProcIo,
} from '@/lib/agent-side/local-proc';
import {
  AGENT_PROC_ARGV_BYTES,
  AGENT_PROC_ENV_VALUE_BYTES,
  AGENT_PROC_ENVIRON_BYTES,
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
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual([{ pid: 42, startTime: '500' }]);
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-a' } })).toEqual([]);
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-x' } })).toEqual([{ pid: 42, startTime: '500' }]);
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

  it('an environ over 4 MiB reads as null, and procFind skips it', async () => {
    const big = Buffer.concat([nul('PMUX_TAB_ID=tab-ab'), Buffer.alloc(AGENT_PROC_ENVIRON_BYTES, 0x41)]);
    const fake = fakeIo({ 42: { environ: big } });
    expect((await fake.proc({ pid: 42, fields: ['env'], env: ['PMUX_TAB_ID'] })).env).toBeNull();
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual([]);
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
      1: {}, 7: {}, 300: {}, 20: {}, 21: { uid: 0 }, 22: { uid: 1001 }, 23: { stat: errno('EACCES') },
    });
    expect((await fake.procFind({})).map((m) => m.pid)).toEqual([20, 300]);
  });

  it('a marked process of another uid is never found, even with the marker (a root or ptrace-capable side)', async () => {
    const fake = fakeIo({ 21: { uid: 0, environ: nul('PMUX_TAB_ID=tab-ab') }, 22: { environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual([{ pid: 22, startTime: '922' }]);
    expect(fake.reads).not.toContain('/proc/21/environ');
  });

  // #155 review r2 (3): the owner check comes before the stat reads, so another user's process costs no stat read.
  it('another user\'s process costs one owner check and no stat read', async () => {
    const fake = fakeIo({ 20: {}, 21: { uid: 0 }, 22: { uid: 1001, environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect((await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } }))).toEqual([]);
    for (const pid of [21, 22]) expect(fake.reads.filter((file) => file.startsWith(`/proc/${pid}`))).toEqual([`/proc/${pid}`]);
    expect(fake.reads.filter((file) => file === '/proc/20/stat')).toHaveLength(1);
  });

  it('a pid that turns to another owner between the owner check and the first stat read is not found', async () => {
    let checks = 0;
    const fake = fakeIo({ 22: { environ: nul('PMUX_TAB_ID=tab-ab') } }, { ownerUid: async () => ((checks += 1) === 1 ? 1000 : 0) });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual([]);
    expect(fake.reads).not.toContain('/proc/22/environ');
  });

  it('a pid reused during the scan is not found', async () => {
    const fake = fakeIo({ 22: { starts: ['1', '2'], environ: nul('PMUX_TAB_ID=tab-ab') } });
    expect(await fake.procFind({ env: { name: 'PMUX_TAB_ID', value: 'tab-ab' } })).toEqual([]);
  });

  it(`rejects E2BIG past ${AGENT_PROC_FIND_MAX} matches`, async () => {
    const procs: Record<number, IFake> = {};
    for (let pid = 10; pid < 10 + AGENT_PROC_FIND_MAX + 1; pid += 1) procs[pid] = {};
    await expect(fakeIo(procs).procFind({})).rejects.toMatchObject({ code: 'E2BIG' });
    delete procs[10];
    expect(await fakeIo(procs).procFind({})).toHaveLength(AGENT_PROC_FIND_MAX);
  }, 60_000);

  it('a process table it cannot list rejects', async () => {
    const fake = fakeIo({}, { readdir: async () => { throw errno('EACCES'); } });
    await expect(fake.procFind({})).rejects.toMatchObject({ code: 'EACCES' });
  });
});

describe('the sides', () => {
  it('off Linux the local reads reject ENOSYS, after the rule', async () => {
    const fake = fakeIo({ 42: {} }, { platform: 'darwin' });
    await expect(fake.proc({ pid: 42, fields: ['state'] })).rejects.toMatchObject({ code: 'ENOSYS' });
    await expect(fake.procFind({})).rejects.toMatchObject({ code: 'ENOSYS' });
    await expect(fake.proc({ pid: 1, fields: ['state'] })).rejects.toMatchObject({ code: 'EINVAL' });
    expect(fake.reads).toEqual([]);
  });

  it('the runner side rejects ERUNNERUNSUPPORTED until its process calls land, connected or not', async () => {
    const side = new RunnerAgentSide();
    await expect(side.proc({ pid: 42, fields: ['state'] })).rejects.toMatchObject({ code: 'ERUNNERUNSUPPORTED', message: 'agent proc reads through the runner come in a later part' });
    await expect(side.procFind({})).rejects.toMatchObject({ code: 'ERUNNERUNSUPPORTED' });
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
    expect(await LOCAL_AGENT_SIDE.procFind({ env: { name: 'PMUX_TAB_ID', value: tab } })).toEqual([{ pid, startTime: read.startTime }]);
    expect((await LOCAL_AGENT_SIDE.procFind({})).map((m) => m.pid)).not.toContain(process.pid);
    expect((await LOCAL_AGENT_SIDE.proc({ pid, fields: ['state'], expectStart: `${read.startTime}1` })).gone).toBe(true);
  }, 15_000);
});

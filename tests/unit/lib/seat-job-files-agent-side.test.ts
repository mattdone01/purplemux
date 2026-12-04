import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setAgentSide, type IAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { readRuleError } from '@/lib/agent-side/tail-grammar';
import { AGENT_TAIL_MAX_BYTES, type IAgentTailRequest } from '@/lib/agent-side/types';
import { RunnerAgentSide, RunnerConnection, RUNNER_TIMINGS, MAX_QUEUED } from '@/lib/agent-side/runner-side';
import { HandoffRefused, SeatHostUnreachable } from '@/lib/context-lifecycle';
import { AgentHomeError } from '@/lib/homes';
import { handoffCreateRule, handoffReadRule, handoffRefusal, handoffRoots, seatsDir } from '@/lib/handoff-path';
import { deniedJobFolders, jobFileReadRule, jobFileRefusal } from '@/lib/job-file-policy';
import { readTailReal } from '@/lib/liveness-manager';
import { createSeatHostIo, HandoffTooLarge, seatHandoffRoots, type ISeatHostIoDeps } from '@/lib/seat-host-io';
import { buildCheckpoint } from '@/lib/rotation-checkpoint';

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

// S5b2-2d part 7c-4: a seat's handoff file and a job's stderr and exit-code files are read by the agent side, as the
// agents' user. Ruling (b): no owner rule on such a read; the denied folders stay, each by its name and by the server's
// real path; a PMUX_AGENT_USER that names no user refuses before the side is asked; a side that cannot answer is
// unknown, never absent.

const SECRET = 'server-only\n';
let scratch = '';

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-7c4-')));
});

afterEach(() => {
  setAgentSide(LOCAL_AGENT_SIDE);
  vi.unstubAllEnvs();
  fs.rmSync(scratch, { recursive: true, force: true });
});

const write = (file: string, text: string | Buffer): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return file;
};

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/** The local side with every file call recorded, and some calls replaced. */
const recordSide = (over: Partial<IAgentSide['files']> = {}): string[] => {
  const calls: string[] = [];
  const merged = { ...LOCAL_AGENT_SIDE.files, ...over } as Record<string, (...args: unknown[]) => unknown>;
  const files = Object.fromEntries(Object.entries(merged).map(([name, call]) => [name, (...args: unknown[]) => {
    calls.push(name);
    return call(...args);
  }]));
  setAgentSide({ ...LOCAL_AGENT_SIDE, files } as unknown as IAgentSide);
  return calls;
};

const noSsh: ISeatHostIoDeps = {
  runSsh: vi.fn(async () => { throw new Error('no ssh in this test'); }),
  runSshBuffer: vi.fn(async () => { throw new Error('no ssh in this test'); }),
  runLocal: vi.fn(async () => ''),
};

/**
 * The server's home in `scratch/home`, its state folder a link to `scratch/real-state` (so a name and a real path differ),
 * and a workspace folder `scratch/repo` with the links an agent can make: to the state by name, by real path, and a
 * final link to the log.
 */
const serverFixture = () => {
  const home = path.join(scratch, 'home');
  const realState = path.join(scratch, 'real-state');
  write(path.join(realState, 'logs', 'purplemux.log'), SECRET);
  write(path.join(realState, 'state-file'), SECRET);
  fs.mkdirSync(home, { recursive: true });
  fs.symlinkSync(realState, path.join(home, '.purplemux'));
  vi.stubEnv('HOME', home);
  const repo = path.join(scratch, 'repo');
  fs.mkdirSync(repo);
  fs.symlinkSync(path.join(home, '.purplemux'), path.join(repo, 'state'));
  fs.symlinkSync(realState, path.join(repo, 'real'));
  fs.symlinkSync(path.join(realState, 'logs', 'purplemux.log'), path.join(repo, 'log.md'));
  const state = path.join(home, '.purplemux');
  const forms: Array<[string, string]> = [
    ['its log by name', path.join(state, 'logs', 'purplemux.log')],
    ['its log by real path', path.join(realState, 'logs', 'purplemux.log')],
    ['a state file by name', path.join(state, 'state-file')],
    ['a state file by real path', path.join(realState, 'state-file')],
    ['its log through an agent link to the state by name', path.join(repo, 'state', 'logs', 'purplemux.log')],
    ['its log through an agent link to the state by real path', path.join(repo, 'real', 'logs', 'purplemux.log')],
  ];
  return { home, state, realState, repo, forms, finalLink: path.join(repo, 'log.md') };
};

const unchanged = (realState: string): void => {
  expect(fs.readFileSync(path.join(realState, 'logs', 'purplemux.log'), 'utf-8')).toBe(SECRET);
  expect(fs.readFileSync(path.join(realState, 'state-file'), 'utf-8')).toBe(SECRET);
  expect(fs.readdirSync(path.join(realState, 'logs'))).toEqual(['purplemux.log']);
};

describe('the server\'s own files: refused by the denied list, by name and by real path, also through an agent link (lead)', () => {
  it('a job file: refused at registration, and its tail reads nothing', async () => {
    const { forms, finalLink, realState } = serverFixture();
    for (const [name, file] of forms) {
      expect(await jobFileRefusal(file), name).toMatch(/which a file a seat names may not be in/);
      expect(await readTailReal(file, 4096), name).toBeNull();
    }
    expect(await jobFileRefusal(finalLink)).toMatch(/which a file a seat names may not be in/);
    expect(await readTailReal(finalLink, 4096)).toBeNull();
    unchanged(realState);
  });

  it('a handoff: refused at the seat\'s creation, its read refused, and its write lands nowhere in the state', async () => {
    const { forms, finalLink, realState } = serverFixture();
    // A workspace folder that holds the server's home: only the denied list stands between a seat and the state.
    const roots = await handoffRoots('ws-h', null, [scratch]);
    const io = createSeatHostIo(noSsh);
    for (const [name, file] of forms) {
      expect(await handoffRefusal(file, roots, false), name).toMatch(/which a file a seat names may not be in/);
      await expect(io.readFile(null, file, roots), name).rejects.toThrow(/path refused/);
      await expect(io.writeFile(null, file, 'x', roots), name).rejects.toThrow(/path refused/);
      await expect(io.writeFile(null, path.join(path.dirname(file), 'new.md'), 'x', roots), name).rejects.toThrow(/path refused/);
    }
    expect(await handoffRefusal(finalLink, roots, false)).toMatch(/which a file a seat names may not be in/);
    await expect(io.readFile(null, finalLink, roots)).rejects.toThrow(/path refused/);
    // A write replaces a link in the last part with a file of its own, and never follows it.
    await io.writeFile(null, finalLink, 'mine', roots);
    expect(fs.lstatSync(finalLink).isFile()).toBe(true);
    unchanged(realState);
  });

  it('each rule the agent side takes names the state folder by its name and by its real path', async () => {
    const { state, realState, repo } = serverFixture();
    const denied = await deniedJobFolders();
    expect(denied).toEqual(expect.arrayContaining([state, realState]));
    expect((await jobFileReadRule()).denied).toEqual(denied);
    const roots = await handoffRoots('ws-h', null, [repo]);
    expect((await handoffReadRule(path.join(repo, 'h.md'), roots))?.denied).toEqual(denied);
    expect((await handoffCreateRule(roots)).denied).toEqual(denied);
  });
});

describe('the job tail on the agent side', () => {
  it('T1: one tail from the end, the rule / with the denied folders, the path in normal form', async () => {
    const { state, realState } = serverFixture();
    const seen: Array<[string, IAgentTailRequest]> = [];
    recordSide({ tail: async (file, request) => { seen.push([file, request]); return LOCAL_AGENT_SIDE.files.tail(file, request); } });
    const err = write(path.join(scratch, 'jobs', 'job.err'), 'line 1\nline 2\n');
    expect(await readTailReal(`${scratch}//jobs/./job.err`, 7)).toBe('line 2\n');
    expect(seen).toHaveLength(1);
    const [file, request] = seen[0];
    expect(file).toBe(err);
    expect(request).toMatchObject({ offset: 'end', maxBytes: 7, rule: { root: '/' } });
    expect(Object.keys(request.rule).sort()).toEqual(['denied', 'root']);
    expect(request.rule.denied).toEqual(expect.arrayContaining([state, realState, '/proc', '/sys', '/dev', '/run/credentials']));
  });

  it('T2, T11: a folder swapped for a link into the state between the check and the read reads nothing', async () => {
    const { state } = serverFixture();
    const jobs = path.join(scratch, 'jobs');
    const file = write(path.join(jobs, 'job.err'), 'boom');
    expect(await jobFileRefusal(file)).toBeNull();
    recordSide({
      tail: async (target, request) => {
        fs.renameSync(jobs, path.join(scratch, 'jobs-old'));
        fs.symlinkSync(path.join(state, 'logs'), jobs);
        fs.renameSync(path.join(state, 'logs', 'purplemux.log'), path.join(state, 'logs', 'job.err'));
        return LOCAL_AGENT_SIDE.files.tail(target, request);
      },
    });
    expect(await readTailReal(file, 4096)).toBeNull();
  });

  it('T3: a final link, a FIFO and a missing file read nothing, and a FIFO is never waited on', async () => {
    const err = write(path.join(scratch, 'job.err'), 'x');
    fs.symlinkSync(err, path.join(scratch, 'link.err'));
    const fifo = path.join(scratch, 'job.fifo');
    execFileSync('mkfifo', [fifo]);
    expect(await readTailReal(path.join(scratch, 'link.err'), 64)).toBeNull();
    expect(await readTailReal(fifo, 64)).toBeNull();
    expect(await readTailReal(path.join(scratch, 'missing.err'), 64)).toBeNull();
  });

  it('T4: a read that could not run rejects (unknown, never absent); a refusal or a missing file is null', async () => {
    const file = write(path.join(scratch, 'job.err'), 'x');
    setAgentSide(null);
    await expect(readTailReal(file, 64)).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    for (const code of ['ERUNNERDOWN', 'ERUNNERLOST', 'ETIMEDOUT']) {
      recordSide({ tail: async () => { throw errno(code); } });
      await expect(readTailReal(file, 64), code).rejects.toMatchObject({ code });
    }
    // #217 r1 (2): EAGAIN that the side answers (a lease on the agent's own file) is that file's answer, as before.
    for (const code of ['ENOENT', 'EACCES', 'EISDIR', 'EAGAIN']) {
      recordSide({ tail: async () => { throw errno(code); } });
      expect(await readTailReal(file, 64), code).toBeNull();
    }
  });

  it('#217 r1 (2): an EAGAIN that this server makes (the runner queue is full) is a read that could not run', async () => {
    const file = write(path.join(scratch, 'job.err'), 'x');
    const socket = { write: () => true, destroy: () => {}, on: () => undefined };
    // No hello: every call waits in the queue, and the one past MAX_QUEUED is refused here, never sent.
    const connection = new RunnerConnection(socket, 4242, () => {}, RUNNER_TIMINGS);
    const side = new RunnerAgentSide();
    side.attach(connection);
    setAgentSide(side);
    const queued = Array.from({ length: MAX_QUEUED }, () => side.files.tail(file, { offset: 0, maxBytes: 1, rule: { root: '/' } }).catch(() => null));
    try {
      await expect(readTailReal(file, 64)).rejects.toMatchObject({ code: 'EAGAIN' });
    } finally {
      connection.close('test end');
      await Promise.all(queued);
    }
  });

  it('T5: a PMUX_AGENT_USER that names no user reads nothing and asks the agent side nothing', async () => {
    const file = write(path.join(scratch, 'job.err'), 'x');
    vi.stubEnv('PMUX_AGENT_USER', 'no-such-user-7c4');
    const calls = recordSide();
    expect(await readTailReal(file, 64)).toBeNull();
    expect(await jobFileRefusal(file)).toMatch(/PMUX_AGENT_USER=no-such-user-7c4 names no user on this host/);
    await expect(createSeatHostIo(noSsh).readFile(null, file, [scratch])).rejects.toThrow(/path refused/);
    expect(calls).toEqual([]);
  });

  it('T6: single-user mode reads as before: the home is not denied, the state folder is', async () => {
    const { home, state } = serverFixture();
    const inHome = write(path.join(home, 'scratch', 'job.err'), 'mine');
    expect(await readTailReal(inHome, 64)).toBe('mine');
    expect(await jobFileRefusal(inHome)).toBeNull();
    expect(await deniedJobFolders()).not.toContain(home);
    vi.stubEnv('PMUX_AGENT_USER', String(process.getuid?.() ?? 0));
    expect(await deniedJobFolders()).toEqual(expect.arrayContaining([home, state]));
    expect(await readTailReal(inHome, 64)).toBeNull();
  });

  it('T7: no rule key for an owner: a rule with an owner is refused (this part adds no protocol op or key)', () => {
    expect(readRuleError({ root: '/', owner: 1000 })).toMatch(/^rule: /);
    expect(readRuleError({ root: '/', denied: ['/proc'] })).toBeNull();
  });
});

describe('the handoff read and write on the agent side', () => {
  it('T8: the rule\'s root is the root that holds the file, the denied list goes with it, and a BOM is kept', async () => {
    const a = path.join(scratch, 'a');
    const b = path.join(scratch, 'b');
    fs.mkdirSync(a);
    const file = write(path.join(b, 'kit', 'handoff.md'), '﻿# Handoff\n');
    const roots = await handoffRoots('ws-h', null, [a, `${b}/.`]);
    const rule = await handoffReadRule(file, roots);
    // The seats folder of the test home is in its state folder, so it is the one allowed folder (T9).
    expect(rule).toEqual({ root: b, denied: await deniedJobFolders(), allowed: [path.join(fs.realpathSync(os.homedir()), '.purplemux', 'workspaces', 'ws-h', 'seats')] });
    expect(await createSeatHostIo(noSsh).readFile(null, file, roots)).toBe('﻿# Handoff\n');
    expect(await handoffReadRule(path.join(scratch, 'c', 'h.md'), roots)).toBeNull();
  });

  it('T9: the seats folder in the state is the one allowed folder there, in single-user mode', async () => {
    const { realState } = serverFixture();
    const roots = await handoffRoots('ws-h', null, [path.join(scratch, 'repo')]);
    const io = createSeatHostIo(noSsh);
    const handoff = path.join(seatsDir('ws-h'), 'kit', 'handoff.md');
    await io.writeFile(null, handoff, 'h', roots);
    const realSeats = path.join(realState, 'workspaces', 'ws-h', 'seats');
    expect(await handoffReadRule(path.join(realSeats, 'kit', 'handoff.md'), roots)).toMatchObject({ allowed: [realSeats] });
    expect(await io.readFile(null, handoff, roots)).toBe('h');
    // Another workspace's seats folder is in the state, and not allowed.
    await expect(io.readFile(null, path.join(seatsDir('ws-other'), 'kit', 'handoff.md'), roots)).rejects.toThrow(/path refused/);
  });

  it('T10: one tail of 512 KiB: a longer file is HandoffTooLarge, and 12 KB + 1 is read whole for the checker', async () => {
    const io = createSeatHostIo(noSsh);
    const big = write(path.join(scratch, 'big.md'), Buffer.alloc(AGENT_TAIL_MAX_BYTES + 1, 0x61));
    const refused = await io.readFile(null, big, [scratch]).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(HandoffTooLarge);
    expect((refused as Error).message).toBe('size over 524288 bytes (expected at most 12288, 12 KB)');
    const exact = write(path.join(scratch, 'exact.md'), Buffer.alloc(AGENT_TAIL_MAX_BYTES, 0x61));
    expect((await io.readFile(null, exact, [scratch])).length).toBe(AGENT_TAIL_MAX_BYTES);
    const over = write(path.join(scratch, 'over.md'), Buffer.alloc(12 * 1024 + 1, 0x61));
    expect((await io.readFile(null, over, [scratch])).length).toBe(12 * 1024 + 1);
  });

  it('#217 r1 (3): a handoff that gets shorter during the read is read once more; short twice, it changed during the read', async () => {
    const io = createSeatHostIo(noSsh);
    const file = write(path.join(scratch, 'h.md'), 'abcdef');
    const short = { data: Buffer.from('ab'), offset: 0, end: 2, size: 6, mtimeMs: 1, pin: { dev: '1', ino: '2', birth: '0' } };
    let reads = 0;
    recordSide({ tail: async (target, request) => { reads += 1; return reads === 1 ? short : LOCAL_AGENT_SIDE.files.tail(target, request); } });
    expect(await io.readFile(null, file, [scratch])).toBe('abcdef');
    expect(reads).toBe(2);
    reads = 0;
    recordSide({ tail: async () => { reads += 1; return short; } });
    const changed = await io.readFile(null, file, [scratch]).catch((err: unknown) => err);
    expect(changed).toBeInstanceOf(HandoffRefused);
    expect(changed).not.toBeInstanceOf(HandoffTooLarge);
    expect((changed as Error).message).toBe('the file changed during the read');
    expect(reads).toBe(2);
    // A size over the cap is too large at once: no second read.
    reads = 0;
    const big = { ...short, data: Buffer.alloc(AGENT_TAIL_MAX_BYTES, 0x61), end: AGENT_TAIL_MAX_BYTES, size: AGENT_TAIL_MAX_BYTES + 1 };
    recordSide({ tail: async () => { reads += 1; return big; } });
    await expect(io.readFile(null, file, [scratch])).rejects.toBeInstanceOf(HandoffTooLarge);
    expect(reads).toBe(1);
  });

  it('#217 r1 (4): a PMUX_AGENT_USER that names no user refuses the roots step with its reason, before any side call', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'no-such-user-7c4');
    const calls = recordSide();
    const refused = await seatHandoffRoots('ws-h', scratch, [scratch], false).catch((err: unknown) => err);
    expect(refused).toBeInstanceOf(AgentHomeError);
    expect((refused as Error).message).toBe('PMUX_AGENT_USER=no-such-user-7c4 names no user on this host');
    expect(calls).toEqual([]);
  });

  it('T11: a final link and a folder swapped after the check read nothing', async () => {
    const outside = write(path.join(scratch, 'outside', 'secret.md'), SECRET);
    const repo = path.join(scratch, 'repo');
    const seats = path.join(repo, 'seats');
    const file = write(path.join(seats, 'handoff.md'), 'h');
    fs.symlinkSync(outside, path.join(repo, 'link.md'));
    const io = createSeatHostIo(noSsh);
    await expect(io.readFile(null, path.join(repo, 'link.md'), [repo])).rejects.toThrow(/path refused/);
    recordSide({
      tail: async (target, request) => {
        fs.renameSync(seats, path.join(repo, 'seats-old'));
        fs.symlinkSync(path.dirname(outside), seats);
        fs.renameSync(outside, path.join(path.dirname(outside), 'handoff.md'));
        return LOCAL_AGENT_SIDE.files.tail(target, request);
      },
    });
    await expect(io.readFile(null, file, [repo])).rejects.toThrow(/path refused/);
  });

  it('T12: a side that cannot answer is SeatHostUnreachable in the roots, the read and the write, and nothing is rewritten', async () => {
    const repo = path.join(scratch, 'repo');
    const file = write(path.join(repo, 'handoff.md'), 'edited by the seat\n');
    const roots = await handoffRoots('ws-h', repo, [repo]);
    const io = createSeatHostIo(noSsh);
    setAgentSide(null);
    await expect(seatHandoffRoots('ws-h', repo, [repo], false)).rejects.toBeInstanceOf(SeatHostUnreachable);
    // A remote seat's roots are text: no call here, so no wait.
    expect(await seatHandoffRoots('ws-h', '/srv/wt', ['/srv'], true)).toEqual(['/srv/wt', '/srv', seatsDir('ws-h')]);
    await expect(io.readFile(null, file, roots)).rejects.toBeInstanceOf(SeatHostUnreachable);
    await expect(io.writeFile(null, file, 'x', roots)).rejects.toBeInstanceOf(SeatHostUnreachable);
    const checkpoint = buildCheckpoint({
      taskId: 'seat:ws-h:kit', attempt: 1, workspaceId: 'ws-h', tabId: 'tab-kit', tabName: 'kit', host: null, createdAt: 1,
      handoffPath: file, handoffText: '# the checkpoint\n',
      facts: { kind: 'no-cwd', cwd: null, worktree: null, branch: null, head: null, baseRef: null, base: null, dirty: null },
      sessionBefore: 'sess-1',
    });
    await expect(io.placeCheckpoint(null, checkpoint, true, roots)).rejects.toBeInstanceOf(SeatHostUnreachable);
    // A runner that is late or busy is the same; a refusal or a missing file is not a wait.
    for (const code of ['ERUNNERLOST', 'ETIMEDOUT']) {
      recordSide({ tail: async () => { throw errno(code); } });
      const err = await io.readFile(null, file, roots).catch((error: unknown) => error);
      expect(err, code).toBeInstanceOf(SeatHostUnreachable);
      expect((err as Error).message, code).toBe(`the agent side on this host did not answer for ${file} (${code})`);
    }
    setAgentSide(LOCAL_AGENT_SIDE);
    await expect(io.readFile(null, path.join(repo, 'missing.md'), roots)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(fs.readFileSync(file, 'utf-8')).toBe('edited by the seat\n');
    expect(fs.readdirSync(repo)).toEqual(['handoff.md']);
  });

  it('#217 r2 (2): an EAGAIN that the side answers goes to the caller; only an EAGAIN this server makes is SeatHostUnreachable', async () => {
    const repo = path.join(scratch, 'repo');
    const file = write(path.join(repo, 'handoff.md'), 'edited by the seat\n');
    const roots = await handoffRoots('ws-h', repo, [repo]);
    const io = createSeatHostIo(noSsh);
    // The side's answer for this one file (a lease on it): the file's answer, never the host not answering.
    recordSide({ tail: async () => { throw errno('EAGAIN'); } });
    const answered = await io.readFile(null, file, roots).catch((error: unknown) => error);
    expect(answered).not.toBeInstanceOf(SeatHostUnreachable);
    expect(answered).toMatchObject({ code: 'EAGAIN' });
    // A full runner queue: the side was never asked, so the host did not answer.
    const socket = { write: () => true, destroy: () => {}, on: () => undefined };
    const connection = new RunnerConnection(socket, 4242, () => {}, RUNNER_TIMINGS);
    const side = new RunnerAgentSide();
    side.attach(connection);
    setAgentSide(side);
    const queued = Array.from({ length: MAX_QUEUED }, () => side.files.tail(file, { offset: 0, maxBytes: 1, rule: { root: '/' } }).catch(() => null));
    try {
      const full = await io.readFile(null, file, roots).catch((error: unknown) => error);
      expect(full).toBeInstanceOf(SeatHostUnreachable);
      expect((full as Error).message).toBe(`the agent side on this host did not answer for ${file} (EAGAIN)`);
    } finally {
      connection.close('test end');
      await Promise.all(queued);
    }
    expect(fs.readFileSync(file, 'utf-8')).toBe('edited by the seat\n');
  });

  it('T13: the write walks up to the deepest folder there, and a folder link into the state writes nothing', async () => {
    const { realState, repo } = serverFixture();
    const io = createSeatHostIo(noSsh);
    const roots = [repo];
    await io.writeFile(null, path.join(repo, 'new', 'deeper', 'h.md'), 'ok', roots);
    expect(fs.readFileSync(path.join(repo, 'new', 'deeper', 'h.md'), 'utf-8')).toBe('ok');
    await expect(io.writeFile(null, path.join(repo, 'state', 'new', 'h.md'), 'x', roots)).rejects.toThrow(/path refused/);
    await expect(io.writeFile(null, path.join(repo, 'real', 'h.md'), 'x', roots)).rejects.toThrow(/path refused/);
    expect(fs.existsSync(path.join(realState, 'new'))).toBe(false);
    expect(fs.existsSync(path.join(realState, 'h.md'))).toBe(false);
  });
});

describe('#217 r1 (1): the seats folder is exempt only where the server state names it and resolves it', () => {
  it('single-user mode: a seats folder that an agent links to the state\'s logs is no exemption: creation and read refused, no write', async () => {
    const { realState, repo } = serverFixture();
    fs.mkdirSync(path.join(realState, 'workspaces', 'ws-l'), { recursive: true });
    fs.symlinkSync(path.join(realState, 'logs'), path.join(realState, 'workspaces', 'ws-l', 'seats'));
    const roots = await handoffRoots('ws-l', null, [repo]);
    const io = createSeatHostIo(noSsh);
    const log = path.join(seatsDir('ws-l'), 'purplemux.log');
    expect(await handoffRefusal(log, roots, false)).toMatch(/which a file a seat names may not be in/);
    expect(await handoffReadRule(path.join(realState, 'logs', 'purplemux.log'), roots)).toBeNull();
    expect((await handoffCreateRule(roots)).exempt).toBeUndefined();
    await expect(io.readFile(null, log, roots)).rejects.toThrow(/path refused/);
    await expect(io.writeFile(null, log, 'x', roots)).rejects.toThrow(/path refused/);
    await expect(io.writeFile(null, path.join(seatsDir('ws-l'), 'new.md'), 'x', roots)).rejects.toThrow(/path refused/);
    unchanged(realState);
  });

  it('single-user mode: a workspaces folder linked to another state folder gives no exemption there either', async () => {
    const { realState, repo } = serverFixture();
    fs.mkdirSync(path.join(realState, 'workspaces'), { recursive: true });
    // workspaces/ws-n -> the state root: the seats folder resolves to <state>/seats, not <state>/workspaces/ws-n/seats
    fs.symlinkSync(realState, path.join(realState, 'workspaces', 'ws-n'));
    fs.mkdirSync(path.join(realState, 'seats'));
    write(path.join(realState, 'seats', 'other.md'), SECRET);
    const roots = await handoffRoots('ws-n', null, [repo]);
    expect((await handoffCreateRule(roots)).exempt).toBeUndefined();
    await expect(createSeatHostIo(noSsh).readFile(null, path.join(seatsDir('ws-n'), 'other.md'), roots)).rejects.toThrow(/path refused/);
  });

  it('single-user mode: the seats folder that the state names and resolves stays the one exemption', async () => {
    const { realState, repo } = serverFixture();
    const roots = await handoffRoots('ws-k', null, [repo]);
    const realSeats = path.join(realState, 'workspaces', 'ws-k', 'seats');
    expect((await handoffCreateRule(roots)).exempt).toBe(realSeats);
    await createSeatHostIo(noSsh).writeFile(null, path.join(seatsDir('ws-k'), 'kit', 'h.md'), 'h', roots);
    expect(await createSeatHostIo(noSsh).readFile(null, path.join(seatsDir('ws-k'), 'kit', 'h.md'), roots)).toBe('h');
  });

  it('service-user mode: never an exemption, also for a seats folder in the server state, and through an agent link to its logs', async () => {
    const { state, realState, repo } = serverFixture();
    const seats = path.join(state, 'workspaces', 'ws-s', 'seats');
    const handoff = write(path.join(realState, 'workspaces', 'ws-s', 'seats', 'kit', 'handoff.md'), 'h');
    const linked = path.join(scratch, 'agent-seats');
    fs.symlinkSync(path.join(realState, 'logs'), linked);
    vi.stubEnv('PMUX_AGENT_USER', String(process.getuid?.() ?? 0));
    // Built by hand: in service-user mode handoffRoots names the agents' own home, which this test does not touch.
    const roots = [repo, seats];
    expect((await handoffCreateRule(roots)).exempt).toBeUndefined();
    expect(await handoffReadRule(handoff, roots)).toBeNull();
    const io = createSeatHostIo(noSsh);
    await expect(io.readFile(null, path.join(seats, 'kit', 'handoff.md'), roots)).rejects.toThrow(/path refused/);
    const linkedRoots = [repo, linked];
    expect(await handoffRefusal(path.join(linked, 'purplemux.log'), linkedRoots, false)).toMatch(/which a file a seat names may not be in/);
    await expect(io.readFile(null, path.join(linked, 'purplemux.log'), linkedRoots)).rejects.toThrow(/path refused/);
    await expect(io.writeFile(null, path.join(linked, 'new.md'), 'x', linkedRoots)).rejects.toThrow(/path refused/);
    unchanged(realState);
  });
});

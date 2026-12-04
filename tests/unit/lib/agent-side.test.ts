import fs from 'fs';
import { promisify } from 'util';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { AGENT_HOME_CWD, agentSide, setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { buildShellEnv } from '@/lib/shell-env';
import type { IAgentExecRequest, IAgentSide, TAgentSignal } from '@/lib/agent-side/types';
import { DEFAULT_MAX_BUFFER, execFile, type IExecFileOptions } from '@/lib/child-process';

const MB = 1024 * 1024;
/** The bound of a test exec. */
const T = 10_000;

// S5a: every command the server runs as the agents' user goes through one AgentSide. Today it is the local one (the
// same calls the server made before); service-user mode adds a runner behind the same interface (S5c).

describe('LocalAgentSide.exec', () => {
  it('returns stdout and stderr', async () => {
    const { stdout, stderr } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'sh', args: ['-c', 'printf out; printf err >&2'] });
    expect(stdout).toBe('out');
    expect(stderr).toBe('err');
  });

  it('writes the input to stdin and closes it', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'cat', args: [], input: 'from stdin' });
    expect(stdout).toBe('from stdin');
  });

  it('closes stdin when no input is given, so a reader of stdin ends', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: 5_000, file: 'cat', args: [] });
    expect(stdout).toBe('');
  });

  it('returns bytes when asked for a buffer', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'printf', args: ['\\303\\251'], encoding: 'buffer' });
    expect(Buffer.isBuffer(stdout)).toBe(true);
    expect((stdout as Buffer).toString('utf-8')).toBe('é');
  });

  it('rejects a non-zero exit with the code, stdout and stderr, as execFile does', async () => {
    const run = LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'sh', args: ['-c', 'printf partial; printf why >&2; exit 3'] });
    await expect(run).rejects.toMatchObject({ code: 3, stdout: 'partial', stderr: 'why' });
  });

  it('kills a child past its timeout and says so', async () => {
    const run = LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: 100, file: 'sleep', args: ['5'] });
    await expect(run).rejects.toMatchObject({ killed: true, signal: 'SIGTERM' });
    await expect(run).rejects.not.toHaveProperty('exitedZeroAfterTimeout');
  });

  it('a child that exits 0 on the timeout\'s SIGTERM, as a tmux client does, timed out: its output is no answer', async () => {
    const script = "process.on('SIGTERM', () => process.exit(0)); process.stdout.write('partial'); setInterval(() => {}, 1000);";
    const run = LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: 1_000, file: process.execPath, args: ['-e', script] });
    await expect(run).rejects.toMatchObject({ code: 'ETIMEDOUT', killed: true, signal: 'SIGTERM', stdout: 'partial', stderr: '', exitedZeroAfterTimeout: true });
  });

  it('gives the child an environment without a credential (S2)', async () => {
    const env = { PMUX_TOKEN: 'secret-value', KEEP: 'kept' };
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'sh', args: ['-c', 'printf "%s|%s" "$PMUX_TOKEN" "$KEEP"'], env });
    expect(stdout).toBe('|kept');
  });

  it('runs in the given cwd', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'pwd', args: [], cwd: '/' });
    expect(stdout.toString().trim()).toBe('/');
  });

  it('AGENT_HOME_CWD runs in the side\'s own home, not a path the caller built (S5 brief 09:03Z)', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'pwd', args: [], cwd: AGENT_HOME_CWD });
    expect(stdout.toString().trim()).toBe(fs.realpathSync(PRISTINE_ENV.HOME || '/'));
  });
});

describe('the environment is a set of changes on the side\'s own (S5a r1 F3)', () => {
  afterEach(() => vi.unstubAllEnvs());

  const envOf = async (request: Partial<IAgentExecRequest>): Promise<Record<string, string>> => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, timeoutMs: T, file: 'env', args: ['-0'], ...request });
    return Object.fromEntries(String(stdout).split('\0').filter(Boolean).map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
  };

  it('own: the side\'s environment, with a name set and a name removed', async () => {
    vi.stubEnv('S5C_KEEP', 'kept');
    vi.stubEnv('S5C_DROP', 'dropped');
    const env = await envOf({ env: { S5C_SET: 'set', S5C_DROP: null } });
    expect(env).toMatchObject({ S5C_KEEP: 'kept', S5C_SET: 'set' });
    expect(env).not.toHaveProperty('S5C_DROP');
  });

  it('shell: the login-shell subset, TERM forced, a server name left out', async () => {
    vi.stubEnv('S5C_SERVER_ONLY', 'x');
    const env = await envOf({ envBase: 'shell', env: { SHELL: '/bin/sh' } });
    expect(env).toMatchObject({ TERM: 'xterm-256color', SHELL: '/bin/sh' });
    expect(env).not.toHaveProperty('S5C_SERVER_ONLY');
    expect(Object.keys(env).sort()).toEqual(Object.keys({ ...buildShellEnv(), SHELL: '' }).sort());
  });

  it('only: just the named entries of the side\'s own, then the changes', async () => {
    vi.stubEnv('S5C_A', 'a');
    vi.stubEnv('S5C_B', 'b');
    const env = await envOf({ envBase: { only: ['S5C_A', 'S5C_MISSING'] }, env: { LANG: 'C.UTF-8' } });
    expect(Object.keys(env).sort()).toEqual(['LANG', 'S5C_A']);
  });

  it('a credential set as a change is still dropped (S2)', async () => {
    const env = await envOf({ env: { PMUX_TOKEN: 'secret', NEXTAUTH_SECRET: 'secret' } });
    expect(env).not.toHaveProperty('PMUX_TOKEN');
    expect(env).not.toHaveProperty('NEXTAUTH_SECRET');
  });
});

describe('LocalAgentSide.signal', () => {
  it('signals a process and its group, and refuses a pid of 0, 1 or below and an unknown signal', async () => {
    const child = LOCAL_AGENT_SIDE.process({ file: 'sleep', args: ['30'], detached: true });
    const exited = new Promise<NodeJS.Signals | null>((resolve) => child.onExit((_code, signal) => resolve(signal)));
    await LOCAL_AGENT_SIDE.signal({ pid: child.pid!, signal: 'SIGTERM', group: true });
    expect(await exited).toBe('SIGTERM');
    for (const pid of [0, 1, -1, -5, 1.5, Number.NaN]) {
      await expect(LOCAL_AGENT_SIDE.signal({ pid, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'EINVAL' });
    }
    await expect(LOCAL_AGENT_SIDE.signal({ pid: process.pid, signal: 'SIGNOPE' as unknown as TAgentSignal })).rejects.toMatchObject({ code: 'EINVAL' });
    // The closed set (#140/#141 ruling): a signal the kernel knows but the agent side does not send is EINVAL, and nothing is sent.
    await expect(LOCAL_AGENT_SIDE.signal({ pid: process.pid, signal: 'SIGUSR2' as unknown as TAgentSignal })).rejects.toMatchObject({ code: 'EINVAL' });
    await expect(LOCAL_AGENT_SIDE.signal({ pid: child.pid!, signal: 'SIGTERM' })).rejects.toMatchObject({ code: 'ESRCH' });
  });
});

describe('LocalAgentSide.process', () => {
  it('streams stdout and stderr and reports the exit', async () => {
    const child = LOCAL_AGENT_SIDE.process({ file: 'sh', args: ['-c', 'read x; echo "got:$x"; echo e >&2'] });
    const out: string[] = [];
    const err: string[] = [];
    child.onStdout((chunk) => out.push(chunk.toString()));
    child.onStderr((chunk) => err.push(chunk.toString()));
    const exit = new Promise<[number | null, string | null]>((resolve) => child.onExit((code, signal) => resolve([code, signal])));
    child.write('hi\n');
    child.end();
    expect(await exit).toEqual([0, null]);
    expect(out.join('')).toBe('got:hi\n');
    expect(err.join('')).toBe('e\n');
    expect(child.pid).toBeGreaterThan(0);
  });

  it('signals the whole group of a detached child', async () => {
    const child = LOCAL_AGENT_SIDE.process({ file: 'sh', args: ['-c', 'sleep 30 & wait'], detached: true, stdin: 'ignore' });
    const exit = new Promise<string | null>((resolve) => child.onExit((_code, signal) => resolve(signal)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    child.signal('SIGTERM');
    expect(await exit).toBe('SIGTERM');
  });

  it('reports a start failure as an error, not a throw', async () => {
    const child = LOCAL_AGENT_SIDE.process({ file: '/nonexistent/command', args: [] });
    const error = await new Promise<Error>((resolve) => child.onError(resolve));
    expect(error.message).toMatch(/ENOENT/);
  });
});

describe('LocalAgentSide.pty', () => {
  it('opens the terminal at the given size and TERM (S5a r1 F5)', async () => {
    const term = LOCAL_AGENT_SIDE.pty({ file: 'sh', args: ['-c', 'stty size; printf "TERM=%s\\n" "$TERM"'], cols: 101, rows: 37, cwd: '/', name: 'vt220' });
    let out = '';
    term.onData((data) => { out += data; });
    await new Promise((resolve) => term.onExit(resolve));
    expect(out).toContain('37 101');
    expect(out).toContain('TERM=vt220');
  });

  it('runs a command on a terminal and reports its output and exit', async () => {
    const term = LOCAL_AGENT_SIDE.pty({ file: 'sh', args: ['-c', 'test -t 1 && echo on-a-tty'], cols: 80, rows: 24, cwd: '/' });
    let out = '';
    term.onData((data) => { out += data; });
    const code = await new Promise<number>((resolve) => term.onExit(({ exitCode }) => resolve(exitCode)));
    expect(code).toBe(0);
    expect(out).toContain('on-a-tty');
  });

  it('passes the environment through childEnv', async () => {
    const env = { PMUX_TAB_TOKEN: 'secret-value', KEEP: 'kept' };
    const term = LOCAL_AGENT_SIDE.pty({ file: 'sh', args: ['-c', 'printf "[%s|%s]" "$PMUX_TAB_TOKEN" "$KEEP"'], cols: 80, rows: 24, cwd: '/', env });
    let out = '';
    term.onData((data) => { out += data; });
    await new Promise((resolve) => term.onExit(resolve));
    expect(out).toContain('[|kept]');
  });
});

describe('agentSide() and the child-process facade', () => {
  afterEach(() => setAgentSide(LOCAL_AGENT_SIDE));

  it("the facade returns void: a caller cannot reach a child's stdin or kill it (S5a r1 F4)", () => {
    expectTypeOf<ReturnType<typeof execFile>>().toBeVoid();
  });

  // S5a r2 N2, pinned as a type equality rather than a ts-expect-error line (no suppression comment in committed code):
  // a wider encoding such as 'latin1' would change this type and fail tsc here.
  it("the facade's text mode takes 'utf8' or 'utf-8' only (S5a r2 N2)", () => {
    expectTypeOf<NonNullable<IExecFileOptions['encoding']>>().toEqualTypeOf<'utf8' | 'utf-8' | 'buffer'>();
  });

  it('a facade call that names no maxBuffer keeps the 1 MiB bound (S5a r1 F1)', async () => {
    expect(DEFAULT_MAX_BUFFER).toBe(1_048_576);
    await expect(promisify(execFile)('head', ['-c', '1100000', '/dev/zero'], { timeout: T })).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const { stdout } = await promisify(execFile)('head', ['-c', '1000000', '/dev/zero'], { timeout: T });
    expect(stdout.length).toBe(1_000_000);
  });

  it('with no side in place, every call refuses ENOAGENTSIDE, and nothing runs (S5d ruling (A))', async () => {
    setAgentSide(null);
    expect(agentSide().kind).toBe('none');
    await expect(promisify(execFile)('true', [], { timeout: T })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    await expect(agentSide().signal({ pid: process.pid, signal: 'SIGCONT' })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    await expect(agentSide().files.read('/etc/hostname')).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
    expect(() => agentSide().pty({ file: 'sh', args: [], cols: 80, rows: 24 })).toThrow(expect.objectContaining({ code: 'ENOAGENTSIDE' }));
    expect(() => agentSide().process({ file: 'sh', args: [] })).toThrow(expect.objectContaining({ code: 'ENOAGENTSIDE' }));
  });

  const recording = (): { side: IAgentSide; calls: IAgentExecRequest[] } => {
    const calls: IAgentExecRequest[] = [];
    const side: IAgentSide = {
      ...LOCAL_AGENT_SIDE,
      exec: async (request) => {
        calls.push(request);
        return { stdout: 'from the side', stderr: '' };
      },
    };
    return { side, calls };
  };

  it("the facade's promisified execFile runs through the agent side", async () => {
    const { side, calls } = recording();
    setAgentSide(side);
    const result = await promisify(execFile)('git', ['status'], { cwd: '/tmp', timeout: 1_000, maxBuffer: 10 });
    expect(result).toEqual({ stdout: 'from the side', stderr: '' });
    expect(calls).toEqual([{ file: 'git', args: ['status'], cwd: '/tmp', envBase: undefined, env: undefined, timeoutMs: 1_000, maxBuffer: 10, encoding: 'utf-8' }]);
  });

  it("the facade's callback execFile runs through the agent side, with env changes and a base", async () => {
    const { side, calls } = recording();
    setAgentSide(side);
    const withOptions = await new Promise<string>((resolve, reject) => {
      execFile('gh', ['api', 'x'], { env: { A: '1' }, timeout: T, encoding: 'buffer' }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
    const shell = await new Promise<string>((resolve, reject) => {
      execFile('ps', ['-ef'], { envBase: 'shell', timeout: T }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
    expect([withOptions, shell]).toEqual(['from the side', 'from the side']);
    expect(calls.map((c) => [c.file, c.args, c.envBase, c.env, c.timeoutMs, c.encoding])).toEqual([
      ['gh', ['api', 'x'], undefined, { A: '1' }, T, 'buffer'],
      ['ps', ['-ef'], 'shell', undefined, T, 'utf-8'],
    ]);
  });

  it('a facade call with no timeout, or a zero one, is refused before anything runs (S5a r1 F3)', () => {
    const { side, calls } = recording();
    setAgentSide(side);
    const untyped = execFile as unknown as (...args: unknown[]) => void;
    expect(() => untyped('ps', ['-ef'], () => {})).toThrow(/a timeout in ms is required/);
    expect(() => untyped('ps', ['-ef'], { timeout: 0 }, () => {})).toThrow(/a timeout in ms is required/);
    expect(() => untyped('ps', ['-ef'], { timeout: Number.NaN }, () => {})).toThrow(/a timeout in ms is required/);
    expect(calls).toEqual([]);
  });

  it("the facade's callback gets the side's error with its stdout and stderr", async () => {
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      exec: async () => {
        throw Object.assign(new Error('Command failed'), { code: 2, stdout: 'o', stderr: 'e' });
      },
    });
    const seen = await new Promise<unknown[]>((resolve) => execFile('x', [], { timeout: T }, (err, stdout, stderr) => resolve([err?.message, stdout, stderr])));
    expect(seen).toEqual(['Command failed', 'o', 'e']);
  });
});

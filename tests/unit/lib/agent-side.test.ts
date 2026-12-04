import { promisify } from 'util';
import { afterEach, describe, expect, expectTypeOf, it } from 'vitest';
import { agentSide, LOCAL_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import type { IAgentExecRequest, IAgentSide } from '@/lib/agent-side/types';
import { DEFAULT_MAX_BUFFER, execFile, type IExecFileOptions } from '@/lib/child-process';

const MB = 1024 * 1024;

// S5a: every command the server runs as the agents' user goes through one AgentSide. Today it is the local one (the
// same calls the server made before); service-user mode adds a runner behind the same interface (S5c).

describe('LocalAgentSide.exec', () => {
  it('returns stdout and stderr', async () => {
    const { stdout, stderr } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'sh', args: ['-c', 'printf out; printf err >&2'] });
    expect(stdout).toBe('out');
    expect(stderr).toBe('err');
  });

  it('writes the input to stdin and closes it', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'cat', args: [], input: 'from stdin' });
    expect(stdout).toBe('from stdin');
  });

  it('closes stdin when no input is given, so a reader of stdin ends', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'cat', args: [], timeoutMs: 5_000 });
    expect(stdout).toBe('');
  });

  it('returns bytes when asked for a buffer', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'printf', args: ['\\303\\251'], encoding: 'buffer' });
    expect(Buffer.isBuffer(stdout)).toBe(true);
    expect((stdout as Buffer).toString('utf-8')).toBe('é');
  });

  it('rejects a non-zero exit with the code, stdout and stderr, as execFile does', async () => {
    const run = LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'sh', args: ['-c', 'printf partial; printf why >&2; exit 3'] });
    await expect(run).rejects.toMatchObject({ code: 3, stdout: 'partial', stderr: 'why' });
  });

  it('kills a child past its timeout and says so', async () => {
    const run = LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'sleep', args: ['5'], timeoutMs: 100 });
    await expect(run).rejects.toMatchObject({ killed: true, signal: 'SIGTERM' });
  });

  it('gives the child an environment without a credential (S2)', async () => {
    const env = { PATH: process.env.PATH, PMUX_TOKEN: 'secret-value', KEEP: 'kept' };
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'sh', args: ['-c', 'printf "%s|%s" "$PMUX_TOKEN" "$KEEP"'], env });
    expect(stdout).toBe('|kept');
  });

  it('runs in the given cwd', async () => {
    const { stdout } = await LOCAL_AGENT_SIDE.exec({ maxBuffer: MB, file: 'pwd', args: [], cwd: '/' });
    expect(stdout.toString().trim()).toBe('/');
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
    const env = { PATH: process.env.PATH, PMUX_TAB_TOKEN: 'secret-value', KEEP: 'kept' };
    const term = LOCAL_AGENT_SIDE.pty({ file: 'sh', args: ['-c', 'printf "[%s|%s]" "$PMUX_TAB_TOKEN" "$KEEP"'], cols: 80, rows: 24, cwd: '/', env });
    let out = '';
    term.onData((data) => { out += data; });
    await new Promise((resolve) => term.onExit(resolve));
    expect(out).toContain('[|kept]');
  });
});

describe('agentSide() and the child-process facade', () => {
  afterEach(() => setAgentSide(null));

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
    await expect(promisify(execFile)('head', ['-c', '1100000', '/dev/zero'])).rejects.toMatchObject({ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    const { stdout } = await promisify(execFile)('head', ['-c', '1000000', '/dev/zero']);
    expect(stdout.length).toBe(1_000_000);
  });

  it('is the local side by default', () => {
    expect(agentSide()).toBe(LOCAL_AGENT_SIDE);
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
    expect(calls).toEqual([{ file: 'git', args: ['status'], cwd: '/tmp', env: undefined, timeoutMs: 1_000, maxBuffer: 10, encoding: 'utf-8' }]);
  });

  it("the facade's callback execFile runs through the agent side, with or without options", async () => {
    const { side, calls } = recording();
    setAgentSide(side);
    const withOptions = await new Promise<string>((resolve, reject) => {
      execFile('gh', ['api', 'x'], { env: { ...process.env, A: '1' }, encoding: 'buffer' }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
    const bare = await new Promise<string>((resolve, reject) => {
      execFile('ps', ['-ef'], (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
    });
    expect([withOptions, bare]).toEqual(['from the side', 'from the side']);
    expect(calls.map((c) => [c.file, c.args, c.env?.A, c.encoding])).toEqual([
      ['gh', ['api', 'x'], '1', 'buffer'],
      ['ps', ['-ef'], undefined, 'utf-8'],
    ]);
  });

  it("the facade's callback gets the side's error with its stdout and stderr", async () => {
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      exec: async () => {
        throw Object.assign(new Error('Command failed'), { code: 2, stdout: 'o', stderr: 'e' });
      },
    });
    const seen = await new Promise<unknown[]>((resolve) => execFile('x', [], (err, stdout, stderr) => resolve([err?.message, stdout, stderr])));
    expect(seen).toEqual(['Command failed', 'o', 'e']);
  });
});

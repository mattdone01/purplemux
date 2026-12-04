import { afterEach, describe, expect, it } from 'vitest';
import { promisify } from 'util';
import { clearAuthCredentials, setAuthCredentials } from '@/lib/auth-secret-holder';
import { CREDENTIAL_ENV_NAMES, childEnv, scrubProcessEnv } from '@/lib/child-env';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { execFile, execRequestOf } from '@/lib/child-process';

// S2 hardening: no credential reaches a child process's environment, by name or by value.

const execFileAsync = promisify(execFile);
const saved = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
  Object.assign(process.env, saved);
  clearAuthCredentials();
  delete (globalThis as { __ptCliToken?: string }).__ptCliToken;
});

describe('childEnv', () => {
  it('drops every credential name and keeps the rest', () => {
    const env = Object.fromEntries([...CREDENTIAL_ENV_NAMES.map((k) => [k, `invented-${k}`]), ['PATH', '/usr/bin'], ['LANG', 'C']]);
    expect(childEnv(env)).toEqual({ PATH: '/usr/bin', LANG: 'C' });
  });

  it('drops a variable that carries a held credential value, whatever its name', () => {
    setAuthCredentials({ passwordHash: 'scrypt:invented-hash', secret: 'invented-session-key-0123456789abcdef' });
    (globalThis as { __ptCliToken?: string }).__ptCliToken = 'invented-admin-token';
    expect(childEnv({ A: 'invented-session-key-0123456789abcdef', B: 'scrypt:invented-hash', C: 'invented-admin-token', D: 'kept' })).toEqual({ D: 'kept' });
  });

  it('drops a variable whose value holds a held credential inside it (an inherited environment copy as text)', () => {
    setAuthCredentials({ passwordHash: 'scrypt:invented-hash-2', secret: 'invented-session-key-fedcba9876543210' });
    const blob = JSON.stringify({ HOME: '/home/invented', NEXTAUTH_SECRET: 'invented-session-key-fedcba9876543210' });
    expect(childEnv({ __PMUX_PRISTINE_ENV: blob, X: 'prefix-scrypt:invented-hash-2-suffix', KEEP: 'invented' })).toEqual({ KEEP: 'invented' });
  });

  it('reads this process\'s environment by default', () => {
    process.env.NEXTAUTH_SECRET = 'invented';
    process.env.S2_INVENTED_KEEP = 'yes';
    const env = childEnv();
    expect(env).not.toHaveProperty('NEXTAUTH_SECRET');
    expect(env.S2_INVENTED_KEEP).toBe('yes');
  });

  it('scrubProcessEnv removes the names from this process and says which', () => {
    for (const name of CREDENTIAL_ENV_NAMES) delete process.env[name];
    process.env.AUTH_PASSWORD = 'invented';
    process.env.PMUX_TOKEN = 'invented';
    expect(scrubProcessEnv().sort()).toEqual(['AUTH_PASSWORD', 'PMUX_TOKEN']);
    expect(process.env).not.toHaveProperty('AUTH_PASSWORD');
    expect(process.env).not.toHaveProperty('PMUX_TOKEN');
    expect(scrubProcessEnv()).toEqual([]);
  });
});

describe('execRequestOf reads every execFile call form', () => {
  const cb = () => {};
  it.each([
    ['(file, args, options, callback)', ['tmux', ['ls'], { timeout: 5 }, cb], ['ls'], true],
    ['(file, args, options)', ['tmux', ['ls'], { timeout: 5 }], ['ls'], false],
    ['(file, null, options)', ['tmux', null, { timeout: 5 }], [], false],
    ['(file, options, callback)', ['tmux', { timeout: 5 }, cb], [], true],
  ])('%s', (_form, args, argv, hasCallback) => {
    const { request, callback } = execRequestOf(args as unknown[]);
    expect(request.file).toBe('tmux');
    expect(request.args).toEqual(argv);
    expect(callback === cb).toBe(hasCallback);
    expect(request.timeoutMs).toBe(5);
  });

  it.each([
    ['(file)', ['tmux']],
    ['(file, args)', ['tmux', ['ls']]],
    ['(file, callback)', ['tmux', cb]],
    ['(file, args, callback)', ['tmux', ['ls'], cb]],
    ['(file, args, undefined, callback)', ['tmux', ['ls'], undefined, cb]],
    ['(file, args, options without a timeout)', ['tmux', ['ls'], { maxBuffer: 5 }]],
  ])('%s: no timeout, so it is refused (S5a r1 F3)', (_form, args) => {
    expect(() => execRequestOf(args as unknown[])).toThrow(/a timeout in ms is required/);
  });

  it('keeps the options and maps the encoding', () => {
    const env = { KEEP: '1' };
    const { request } = execRequestOf(['sh', ['-c', 'true'], { cwd: '/', env, timeout: 5, maxBuffer: 9, encoding: 'buffer' }]);
    expect(request).toEqual({ file: 'sh', args: ['-c', 'true'], cwd: '/', envBase: undefined, env, timeoutMs: 5, maxBuffer: 9, encoding: 'buffer' });
    expect(execRequestOf(['sh', [], { encoding: null, timeout: 5 }]).request.encoding).toBe('buffer');
    expect(execRequestOf(['sh', [], { timeout: 5 }]).request.maxBuffer).toBe(1_048_576);
    expect(execRequestOf(['sh', [], { encoding: 'utf8', timeout: 5 }]).request.encoding).toBe('utf-8');
    expect(execRequestOf(['sh', [], { envBase: 'shell', timeout: 5 }]).request.envBase).toBe('shell');
  });
});

describe('a real child sees no credential', () => {
  it('execFile, promisified, answers { stdout, stderr } and the child has no credential name', async () => {
    process.env.NEXTAUTH_SECRET = 'invented-a';
    process.env.PMUX_TOKEN = 'invented-b';
    process.env.S2_INVENTED_KEEP = 'kept';
    const { stdout, stderr } = await execFileAsync('sh', ['-c', 'env'], { timeout: 10_000 });
    expect(stderr).toBe('');
    expect(stdout).toContain('S2_INVENTED_KEEP=kept');
    for (const name of CREDENTIAL_ENV_NAMES) expect(stdout).not.toContain(`${name}=`);
  });

  it('the agent side\'s process with an explicit env drops the credential in it', async () => {
    const child = LOCAL_AGENT_SIDE.process({ file: 'sh', args: ['-c', 'env'], env: { PMUX_TAB_TOKEN: 'invented-c', KEEP: '1' } });
    let out = '';
    child.onStdout((d) => { out += d.toString(); });
    await new Promise((r) => child.onExit(r));
    expect(out).toContain('KEEP=1');
    expect(out).not.toContain('PMUX_TAB_TOKEN');
  });

  it('execFile with a credential among its env changes drops it', async () => {
    const { stdout } = await execFileAsync('sh', ['-c', 'env'], { env: { PMUX_TOKEN: 'invented-d', KEEP: '2' }, timeout: 10_000 });
    expect(stdout).toContain('KEEP=2');
    expect(stdout).not.toContain('PMUX_TOKEN');
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { promisify } from 'util';
import { clearAuthCredentials, setAuthCredentials } from '@/lib/auth-secret-holder';
import { CREDENTIAL_ENV_NAMES, childEnv, scrubProcessEnv } from '@/lib/child-env';
import { execFile, injectChildEnv, spawn } from '@/lib/child-process';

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

describe('injectChildEnv puts the options in their place for every call form', () => {
  const cb = () => {};
  const envOf = (args: unknown[], i: number) => (args[i] as { env?: unknown }).env;
  it.each([
    ['(file)', ['tmux'], 1],
    ['(file, args)', ['tmux', ['ls']], 2],
    ['(file, callback)', ['tmux', cb], 1],
    ['(file, args, callback)', ['tmux', ['ls'], cb], 2],
    ['(file, args, options, callback)', ['tmux', ['ls'], { timeout: 5 }, cb], 2],
    ['(file, args, undefined, callback)', ['tmux', ['ls'], undefined, cb], 2],
    ['(file, null, options)', ['tmux', null, { timeout: 5 }], 2],
  ])('%s', (_form, args, at) => {
    const out = injectChildEnv(args as unknown[]);
    expect(envOf(out, at as number)).toBeTypeOf('object');
    expect(out.filter((a) => typeof a === 'function')).toHaveLength((args as unknown[]).filter((a) => typeof a === 'function').length);
    if ((args as unknown[]).some((a) => typeof a === 'function')) expect(typeof out.at(-1)).toBe('function');
  });

  it('keeps the given options and scrubs a given env', () => {
    const out = injectChildEnv(['sh', ['-c', 'true'], { timeout: 5, env: { PMUX_TAB_TOKEN: 'invented', KEEP: '1' } }]);
    expect(out[2]).toEqual({ timeout: 5, env: { KEEP: '1' } });
  });
});

describe('a real child sees no credential', () => {
  it('execFile, promisified, answers { stdout, stderr } and the child has no credential name', async () => {
    process.env.NEXTAUTH_SECRET = 'invented-a';
    process.env.PMUX_TOKEN = 'invented-b';
    process.env.S2_INVENTED_KEEP = 'kept';
    const { stdout, stderr } = await execFileAsync('sh', ['-c', 'env']);
    expect(stderr).toBe('');
    expect(stdout).toContain('S2_INVENTED_KEEP=kept');
    for (const name of CREDENTIAL_ENV_NAMES) expect(stdout).not.toContain(`${name}=`);
  });

  it('spawn with an explicit env drops the credential in it', async () => {
    const child = spawn('sh', ['-c', 'env'], { env: { PATH: process.env.PATH, PMUX_TAB_TOKEN: 'invented-c', KEEP: '1' } as unknown as NodeJS.ProcessEnv });
    let out = '';
    child.stdout!.on('data', (d: Buffer) => { out += d.toString(); });
    await new Promise((r) => child.on('close', r));
    expect(out).toContain('KEEP=1');
    expect(out).not.toContain('PMUX_TAB_TOKEN');
  });
});

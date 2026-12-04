import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S2: the one-time env file of a local pane. Every value is invented.

const fixedId = vi.hoisted(() => ({ value: null as string | null }));
vi.mock('nanoid', async (importOriginal) => {
  const actual = await importOriginal<typeof import('nanoid')>();
  return { ...actual, nanoid: (size?: number) => fixedId.value ?? actual.nanoid(size) };
});

const { LOCAL_TAB_ENV_MAX_AGE_MS, startLocalTabEnvSweep, sweepLocalTabEnvFiles, writeLocalTabEnvFile } = await import('@/lib/local-tab-env');
const { LOCAL_ENV_FILE_MISSING_LINE, buildShellLaunchCommand } = await import('@/lib/shell-env');

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-tab-env-')); fixedId.value = null; });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('sweepLocalTabEnvFiles (S2 r1 F6)', () => {
  it('removes .env files at or past the age limit, keeps a fresh one and any other file', async () => {
    const now = Date.now();
    const write = (name: string, ageMs: number) => {
      const file = path.join(dir, name);
      fs.writeFileSync(file, 'X=1\n');
      const t = (now - ageMs) / 1000;
      fs.utimesSync(file, t, t);
      return file;
    };
    const old = write('old.env', LOCAL_TAB_ENV_MAX_AGE_MS);
    write('fresh.env', LOCAL_TAB_ENV_MAX_AGE_MS - 60_000);
    write('old.txt', LOCAL_TAB_ENV_MAX_AGE_MS * 2);
    expect(await sweepLocalTabEnvFiles(dir, now)).toEqual([old]);
    expect(fs.readdirSync(dir).sort()).toEqual(['fresh.env', 'old.txt']);
  });

  it('a directory that does not exist sweeps nothing', async () => {
    expect(await sweepLocalTabEnvFiles(path.join(dir, 'absent'))).toEqual([]);
  });
});

describe('writeLocalTabEnvFile never writes through an existing path (S2 r1 F6, the wx flag)', () => {
  it('a file already at the name is refused and kept as it was', async () => {
    fixedId.value = 'invented-fixed-id';
    const target = path.join(dir, 'pt-ws-a-pane-p1-tab-t1-invented-fixed-id.env');
    fs.writeFileSync(target, 'EXISTING=1\n');
    await expect(writeLocalTabEnvFile('pt-ws-a-pane-p1-tab-t1', { PMUX_TAB_TOKEN: 'invented' }, dir)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(target, 'utf-8')).toBe('EXISTING=1\n');
  });

  it('a symlink planted at the name is refused, and its target is not written', async () => {
    fixedId.value = 'invented-fixed-id';
    const victim = path.join(dir, 'victim');
    fs.writeFileSync(victim, 'VICTIM\n');
    fs.symlinkSync(victim, path.join(dir, 'pt-ws-a-pane-p1-tab-t1-invented-fixed-id.env'));
    await expect(writeLocalTabEnvFile('pt-ws-a-pane-p1-tab-t1', { PMUX_TAB_TOKEN: 'invented' }, dir)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(fs.readFileSync(victim, 'utf-8')).toBe('VICTIM\n');
  });
});

describe('the pane loader (S2 r1 F5)', () => {
  const run = (envFile: string) => {
    const command = buildShellLaunchCommand({ PMUX_TAB_ID: 'tab-t1' }, envFile).replace('exec "$2" -l', 'exec /usr/bin/env');
    try {
      return { stdout: execFileSync('/bin/sh', ['-c', `${command} 2>"${dir}/stderr"`], { encoding: 'utf8', env: {} as NodeJS.ProcessEnv }), stderr: fs.readFileSync(`${dir}/stderr`, 'utf-8') };
    } finally {
      fs.rmSync(`${dir}/stderr`, { force: true });
    }
  };

  it('with its file: sources it, removes it, says nothing', async () => {
    const file = await writeLocalTabEnvFile('pt-ws-a-pane-p1-tab-t1', { PMUX_TAB_TOKEN: 'invented-token' }, dir);
    const { stdout, stderr } = run(file);
    expect(stdout).toContain('PMUX_TAB_TOKEN=invented-token');
    expect(stderr).toBe('');
    expect(fs.existsSync(file)).toBe(false);
  });

  it('without its file: one line to the pane, and the shell starts with no tab token', () => {
    const { stdout, stderr } = run(path.join(dir, 'missing.env'));
    expect(stderr).toBe(`${LOCAL_ENV_FILE_MISSING_LINE}\n`);
    expect(stdout).toContain('PMUX_TAB_ID=tab-t1');
    expect(stdout).not.toContain('PMUX_TAB_TOKEN');
  });
});

describe('startLocalTabEnvSweep (#202 r1 (4))', () => {
  afterEach(() => {
    const g = globalThis as { __ptLocalTabEnvSweep?: ReturnType<typeof setInterval> };
    clearInterval(g.__ptLocalTabEnvSweep);
    delete g.__ptLocalTabEnvSweep;
    vi.useRealTimers();
  });

  it('sweeps once each age limit with no create, one timer per process, and a failed sweep stops none after it', async () => {
    vi.useFakeTimers();
    let sweeps = 0;
    const sweep = async () => {
      sweeps += 1;
      if (sweeps === 1) throw new Error('refused');
    };
    startLocalTabEnvSweep(sweep);
    startLocalTabEnvSweep(sweep);
    await vi.advanceTimersByTimeAsync(LOCAL_TAB_ENV_MAX_AGE_MS - 1);
    expect(sweeps).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(sweeps).toBe(1);
    await vi.advanceTimersByTimeAsync(LOCAL_TAB_ENV_MAX_AGE_MS * 2);
    expect(sweeps).toBe(3);
  });

  it('the server starts it after the tab tokens', () => {
    const server = fs.readFileSync(path.resolve(__dirname, '../../../server.ts'), 'utf8');
    expect(server).toContain('  await initTabTokens();\n  startLocalTabEnvSweep();\n');
  });
});

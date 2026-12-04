import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

// S8a-4 ruling: the runner's user unit ships in the repo, and its key set is exact. Every key that could give the
// runner another /tmp, another view of /tmp or a TMUX_TMPDIR is absent; a new key changes this test first.

const ROOT = path.resolve(__dirname, '../../..');
const UNIT = path.join(ROOT, 'scripts/service-user/purplemux-agent.service');
const RELEASE = '/opt/purplemux/current/';
const NODE = '/opt/purplemux/node/bin/node';

interface IEntry {
  section: string;
  key: string;
  value: string;
}

/** The unit's assignments in file order. A continued line or any other shape throws: it could hide a key. */
const parseUnit = (text: string): IEntry[] => {
  const out: IEntry[] = [];
  let section = '';
  for (const [index, raw] of text.split('\n').entries()) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    if (line.endsWith(String.fromCharCode(92))) throw new Error(`line ${index + 1} is continued`);
    const header = /^\[([A-Za-z]+)\]$/.exec(line);
    if (header) {
      section = header[1];
      continue;
    }
    const at = line.indexOf('=');
    if (at < 1 || section === '') throw new Error(`line ${index + 1} is not a key in a section: ${line}`);
    out.push({ section, key: line.slice(0, at).trim(), value: line.slice(at + 1).trim() });
  }
  return out;
};

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's8a4-unit-'));
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

describe('the runner unit (S8a-4)', () => {
  const entries = parseUnit(fs.readFileSync(UNIT, 'utf-8'));

  it('holds exactly the keys and values the rulings name, each once (RestartSec and the start limit: lead, 13:44Z)', () => {
    expect(entries).toEqual([
      { section: 'Unit', key: 'StartLimitIntervalSec', value: '0' },
      {
        section: 'Service',
        key: 'ExecStart',
        value: `${NODE} ${RELEASE}node_modules/.bin/tsx --tsconfig ${RELEASE}tsconfig.json ${RELEASE}runner.ts`,
      },
      { section: 'Service', key: 'Restart', value: 'always' },
      { section: 'Service', key: 'RestartSec', value: '2s' },
      { section: 'Service', key: 'RestartPreventExitStatus', value: '3' },
      { section: 'Service', key: 'KillMode', value: 'process' },
      { section: 'Service', key: 'UnsetEnvironment', value: 'TMUX_TMPDIR' },
      { section: 'Install', key: 'WantedBy', value: 'default.target' },
    ]);
  });

  it('the parser refuses a continued line and a key outside a section', () => {
    expect(() => parseUnit(`[Service]\nExecStart=/bin/true ${String.fromCharCode(92)}\n  PrivateTmp=yes\n`)).toThrow('line 2 is continued');
    expect(() => parseUnit('PrivateTmp=yes\n')).toThrow('line 1 is not a key in a section');
  });

  it('its ExecStart starts runner.ts from a folder with no tsconfig, as a user unit in the home does, up to the guard', () => {
    const argv = entries.find((entry) => entry.key === 'ExecStart')!.value.split(' ');
    const local = argv.map((word) => (word === NODE ? process.execPath : word.startsWith(RELEASE) ? path.join(ROOT, word.slice(RELEASE.length)) : word));
    expect(local.filter((word) => word.startsWith('/')).every((word) => fs.existsSync(word))).toBe(true);
    const done = spawnSync(local[0], local.slice(1), {
      cwd: scratch,
      env: { NODE_ENV: 'test', PATH: '/usr/bin:/bin', HOME: scratch, TMUX_TMPDIR: '/var/tmp', PMUX_RUNNER_SOCKET: path.join(scratch, 'none.sock') },
      encoding: 'utf-8',
      timeout: 60_000,
    });
    // Exit 3 with the guard's line proves that every import resolved from this folder; the dial never starts.
    expect(done.status, done.stderr).toBe(3);
    expect(done.stderr).toContain('"event":"runner-tmux-view-refused"');
    expect(entries.find((entry) => entry.key === 'RestartPreventExitStatus')!.value).toBe(String(done.status));
  });
});

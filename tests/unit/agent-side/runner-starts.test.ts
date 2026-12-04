import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUNNER_POOL_ENV, RUNNER_THREADPOOL_SIZE } from '@/lib/agent-side/runner-budgets';
import { parseUnit } from '../scripts/systemd-unit';

// Every start of a runner gives it its threadpool (later_runner_hung_fs, lead ruling 8 amended): under tsx the pool is
// up before runner.ts's first import, so only the child's environment sizes it. This test lists each file in the repo
// that names the runner's entry, as a start (with how it passes UV_THREADPOOL_SIZE) or as a file that only names it
// (with why). A new file that names the entry fails here until it is listed.

const ROOT = path.resolve(__dirname, '../../..');

/**
 * A name of the runner's entry: runner.ts (never the module src/lib/agent-side/runner.ts), the built dist/runner.js, or
 * the bin.
 */
const NAMES_ENTRY = /(?<![\w-]|agent-side\/)runner\.ts\b|dist\/runner\.js|purplemux-runner\b/;

const KEY = `UV_THREADPOOL_SIZE=${RUNNER_THREADPOOL_SIZE}`;

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf-8');

/** The starts, each with the check that it passes the key. */
const STARTS: Record<string, { how: string; passes: (text: string) => boolean }> = {
  'scripts/service-user/purplemux-agent.service': {
    how: 'the unit, the one production start: its Environment line',
    passes: (text) => parseUnit(text).some((entry) => entry.key === 'Environment' && entry.value === KEY),
  },
  'bin/purplemux-runner.js': {
    how: 'the bin, plain node: sets the key, when unset, before its first require',
    passes: (text) => {
      const set = text.indexOf(`process.env.UV_THREADPOOL_SIZE = '${RUNNER_THREADPOOL_SIZE}'`);
      const first = text.indexOf('require(');
      return set >= 0 && first > set;
    },
  },
  'tests/unit/agent-side/runner-restart-budget.test.ts': {
    how: 'a test start of runner.ts: its spawn env spreads RUNNER_POOL_ENV',
    passes: (text) => /env: \{[^}]*\.\.\.RUNNER_POOL_ENV/.test(text),
  },
  'tests/unit/agent-side/runner-tmux-view.test.ts': {
    how: 'test starts of runner.ts: each takes unitEnv, which spreads RUNNER_POOL_ENV',
    passes: (text) => /const unitEnv = [^;]*\.\.\.RUNNER_POOL_ENV/.test(text) && !/spawn(?:Sync)?\(TSX, \[[^\]]*\], \{ env: (?!unitEnv)/.test(text),
  },
  'tests/unit/agent-side/runner-hung-mount.test.ts': {
    how: 'a test start of runner.ts beside a mount that hangs: its spawn env spreads RUNNER_POOL_ENV',
    passes: (text) => /env: \{[^}]*\.\.\.RUNNER_POOL_ENV/.test(text),
  },
  'tests/unit/scripts/runner-unit.test.ts': {
    how: "a test start of the unit's ExecStart: its env takes the unit's Environment lines",
    passes: (text) => text.includes("entries.filter((entry) => entry.key === 'Environment')"),
  },
};

/** The files that name the entry and start no runner. */
const NAMES_ONLY: Record<string, string> = {
  'tsup.config.ts': 'the build entry list: it builds dist/runner.js and starts nothing',
  'src/lib/agent-side/types.ts': "a comment on the runner's home",
  'src/lib/agent-side/runner-budgets.ts': 'the comment that points here',
  'tests/unit/build/no-spawn.test.ts': 'reads the entry file as text',
  'tests/unit/lib/agent-env-sites.test.ts': 'reads the entry file as text',
  'tests/unit/agent-side/runner-starts.test.ts': 'this list',
};

const tracked = (): string[] =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter((file) => file !== '' && !file.startsWith('docs/') && !file.endsWith('.md') && fs.existsSync(path.join(ROOT, file)))
    .filter((file) => fs.statSync(path.join(ROOT, file)).isFile());

describe('every start of a runner passes its threadpool size (later_runner_hung_fs)', () => {
  it('each file that names the runner entry is listed as a start or as a file that only names it', () => {
    // The entry itself and its built copy are what is started, not starts.
    const naming = tracked().filter((file) => file !== 'runner.ts' && NAMES_ENTRY.test(read(file)));
    const listed = [...Object.keys(STARTS), ...Object.keys(NAMES_ONLY)];
    expect({ unlisted: naming.filter((file) => !listed.includes(file)) }).toEqual({ unlisted: [] });
    expect({ stale: listed.filter((file) => !naming.includes(file)) }).toEqual({ stale: [] });
  });

  it.each(Object.entries(STARTS))('%s passes UV_THREADPOOL_SIZE (%#)', (file, start) => {
    expect(start.passes(read(file)), start.how).toBe(true);
  });

  it('the key the starts pass is the budgets module\'s', () => {
    expect(RUNNER_POOL_ENV).toEqual({ UV_THREADPOOL_SIZE: String(RUNNER_THREADPOOL_SIZE) });
  });

  it('the server spawns no runner: the install starts it (no-spawn.test.ts holds the server side)', () => {
    const spawnsEntry = tracked()
      .filter((file) => file.startsWith('src/') || file === 'server.ts')
      .filter((file) => /spawn|execFile|fork\(/.test(read(file)) && /['"`]runner\.ts['"`]|dist\/runner\.js|purplemux-runner/.test(read(file)));
    expect(spawnsEntry).toEqual([]);
  });
});

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { SERVER_THREADPOOL_SIZE } from '@/lib/agent-side/thread-budgets';

// Every start of the server gives it its threadpool (later_local_hung_fs, lead ruling (c)): in single-user mode the local
// side's file calls run on the server's own pool, and under tsx the pool is up before server.ts's first import, so only
// the environment the process starts with sizes it. This test lists each file in the repo that starts the server (a
// `tsx server.ts` or a load of dist/server.js), as a start (with how it passes UV_THREADPOOL_SIZE) or as a file that only
// names the entry (with why). A new file that starts it fails here until it is listed.

const ROOT = path.resolve(__dirname, '../..');

/** A start shape of the server: tsx on server.ts, or a load of the built dist/server.js. */
const STARTS_SERVER = /\btsx['"]?(?: watch)? server\.ts\b|['"]dist['"], ['"]server\.js['"]|dist\/server\.js/;

const KEY = `UV_THREADPOOL_SIZE=${SERVER_THREADPOOL_SIZE}`;

const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf-8');

/** The starts, each with the check that it passes the key. */
const STARTS: Record<string, { how: string; passes: (text: string) => boolean }> = {
  'package.json': {
    how: 'the dev and start scripts: an env prefix before tsx',
    passes: (text) => {
      const scripts = (JSON.parse(text) as { scripts: Record<string, string> }).scripts;
      return scripts.dev.startsWith(`${KEY} tsx watch server.ts`) && scripts.start === `NODE_ENV=production ${KEY} tsx server.ts`;
    },
  },
  'bin/purplemux.js': {
    how: 'the bin, plain node: sets the key for a start of the server, when unset, before its first require',
    passes: (text) => {
      const set = text.indexOf(`process.env.UV_THREADPOOL_SIZE = '${SERVER_THREADPOOL_SIZE}'`);
      const first = text.indexOf('require(');
      return set >= 0 && first > set;
    },
  },
  'scripts/acceptance/isolated-instance.sh': {
    how: 'the isolated instance: its `env -i` list',
    passes: (text) => new RegExp(`NODE_ENV=production ${KEY} \\\\\\n[^\\n]*\\n\\s*"\\$tsx" server\\.ts`).test(text),
  },
  'electron/main.ts': {
    how: 'the LaunchAgent plist (EnvironmentVariables) for the launcher; the in-app start loads dist/server.js into the '
      + "app's own process, whose pool is up before it: there the server scales its rows down and logs it",
    passes: (text) => /<key>UV_THREADPOOL_SIZE<\/key>\s*<string>64<\/string>/.test(text),
  },
  'electron/server-launcher.ts': {
    how: "the LaunchAgent's process: its environment is the plist's (electron/main.ts)",
    passes: (text) => text.includes("require(path.join(appDir, 'dist', 'server.js'))"),
  },
  'scripts/acceptance/busy-restart/fake-systemctl.sh': {
    how: "busy-restart's stand-in for systemctl: a start passes the loaded unit's Environment= values to the server, as "
      + 'systemd does, so the key is the one deploy-live.sh writes into the scratch drop-in',
    passes: (text) => [
      'unit_text() { cat "$PROOF_UNIT" "$PROOF_DROPIN"', // the load reads the drop-in, where deploy-live.sh writes the key
      "loaded_env() { sed -n 's/^Environment=//p' \"$LOADED\"",
      'for kv in $(loaded_env); do [[ "$kv" =~ ^[A-Z_][A-Z0-9_]*= && ! "$kv" =~ ^(HOME|PATH|PORT|TMUX_TMPDIR|TMPDIR)= ]]',
      '"${extra[@]}" "$dir/node_modules/.bin/tsx" server.ts',
    ].every((piece) => text.includes(piece)),
  },
};

/** The files that name the entry and start no server. */
const NAMES_ONLY: Record<string, string> = {
  'scripts/acceptance/busy-restart.sh': "writes the scratch unit and drop-in text; deploy-live.sh adds the key, and the "
    + 'fake systemctl starts the server. The FROM start runs the pre-deploy unit, which has no key by design, so '
    + 'deploy-live.sh takes its add path',
  'scripts/no-spawn-scan.cjs': 'scans the built dist/server.js as text',
  'scripts/standalone-trace-check.cjs': 'a comment on the standalone trace',
  'tests/unit/build/no-spawn.test.ts': 'writes and reads a fake dist/server.js',
  'tests/unit/scripts/deploy-live.test.ts': "a fake unit's ExecStart text",
  'tests/unit/scripts/standalone-trace-check.test.ts': 'a fake dist/server.js',
};

const tracked = (): string[] =>
  execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: ROOT, encoding: 'utf-8' })
    .split('\0')
    .filter((file) => file !== '' && !file.startsWith('docs/') && !file.endsWith('.md') && fs.existsSync(path.join(ROOT, file)))
    .filter((file) => fs.statSync(path.join(ROOT, file)).isFile());

describe('every start of the server passes its threadpool size (later_local_hung_fs)', () => {
  it('each file that starts the server is listed as a start or as a file that only names it', () => {
    const naming = tracked().filter((file) => file !== 'tests/unit/server-starts.test.ts' && STARTS_SERVER.test(read(file)));
    const listed = [...Object.keys(STARTS), ...Object.keys(NAMES_ONLY)];
    expect({ unlisted: naming.filter((file) => !listed.includes(file)) }).toEqual({ unlisted: [] });
    expect({ stale: listed.filter((file) => !naming.includes(file)) }).toEqual({ stale: [] });
  });

  it.each(Object.entries(STARTS))('%s passes the key (%s)', (file, start) => {
    expect(start.passes(read(file))).toBe(true);
  });

  it('the live unit: deploy-live.sh writes the key into the drop-in it runs the server from', () => {
    expect(read('scripts/deploy-live.sh')).toContain(`POOL_LINE='Environment=${KEY}'`);
  });

  it('the server names a small pool at its start, after its agent side is in place (the boot itself logs nothing)', () => {
    const text = read('server.ts');
    const report = text.indexOf('  reportServerThreadpool();');
    expect(report).toBeGreaterThan(text.indexOf('  startServiceUserAgentSide(runnerLog);'));
    expect(report).toBeGreaterThan(text.indexOf('export const start = async'));
  });

  it('the bin leaves a CLI command on the default pool, and a value the caller set', () => {
    const text = read('bin/purplemux.js');
    expect(text).toContain("(!process.argv[2] || process.argv[2] === 'start') && process.env.UV_THREADPOOL_SIZE === undefined");
  });
});

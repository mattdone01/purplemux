import fs from 'fs';
import os from 'os';
import path from 'path';
import { agentUser, homeInPasswd } from '../../src/lib/homes';

// Every test process runs with HOME pointed at a temporary root, so nothing a
// test does — the pino file logger above all, which resolves ~/.purplemux/logs
// at load — can reach the real ~/.purplemux the LIVE server writes. Workers are
// forked after this runs and inherit the environment; each then moves to its own
// directory under the root (tests/setup/record-pid.ts).
//
// The guard: each worker records its pid. At the end of the run, any line that
// one of those pids APPENDED to the real ~/.purplemux/logs during the run fails
// it. Measured 2026-09-26: test runs had been writing `status` lines (and error
// lines with fake-clock stamps) into the live log.
//
// Scope: the guard reads only the real `logs/*.log` files and only the worker
// pids. It is meant for `vitest run` (the gate): in a watch session left open for
// hours the pid counter can wrap between the start snapshot and the exit scan.
// Store files under ~/.purplemux and processes that tests spawn are kept
// out by HOME itself (every spawning test passes or inherits a temporary HOME),
// not by this check.

export const REAL_HOME_ENV = 'PMUX_TEST_REAL_HOME';
/** Every real home the run started with, joined by path.delimiter: what the worker's home guard refuses (realHomesAt). */
export const REAL_HOMES_ENV = 'PMUX_TEST_REAL_HOMES';
export const HOME_ROOT_ENV = 'PMUX_TEST_HOME_ROOT';
/** The real TMUX_TMPDIR (default /tmp): the acceptance e2e names the LIVE socket directory with it. */
export const REAL_TMUX_TMPDIR_ENV = 'PMUX_TEST_REAL_TMUX_TMPDIR';
/** The temp directory the run started with (os.tmpdir() before the run moved it): what the temp guard watches. */
export const REAL_TMPDIR_ENV = 'PMUX_TEST_REAL_TMPDIR';
/** This run's own folder in the real temp directory: TMPDIR of every test process, removed at the end of the run. */
export const RUN_TMPDIR_ENV = 'PMUX_TEST_RUN_TMPDIR';
/** The prefix of a run folder: short, because a unix socket path under it has a limit of about 107 bytes. */
export const RUN_TMPDIR_PREFIX = 'pmt-';

/**
 * Makes this run's folder in `realTmp` (later_test_tmp_leak). Every test process gets it as TMPDIR, so os.tmpdir() and
 * mktemp in a child put what a test makes there, and the run removes it all at its end. Measured 4 Dec 2026: the unit
 * tests left about 51k folders a day in mdserver1's /tmp, and the engineering gates refuse below 15% free inodes.
 */
export const makeRunTmpdir = (realTmp: string): string => fs.mkdtempSync(path.join(realTmp, RUN_TMPDIR_PREFIX));

/**
 * Variables a test process must not inherit (later_test_home_isolation). Each names a home other than HOME (the agent
 * user, an agent CLI's config home, an XDG base), or the live server and tab this run was started from (its token,
 * tab, workspace, port and tmux client). A test that needs one sets its own value.
 */
export const SCRUBBED_ENV = [
  'PMUX_AGENT_USER', 'PMUX_AGENT_UID', 'CLAUDE_CONFIG_DIR', 'GROK_HOME', 'CODEX_HOME',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
  'PMUX_TOKEN', 'PMUX_TAB_TOKEN', 'PMUX_TAB_ID', 'PMUX_WORKSPACE_ID', 'PMUX_PORT', 'PMUX_URL', 'PORT', 'TMUX', 'TMUX_PANE',
  '__PMUX_APP_DIR', '__PMUX_APP_DIR_UNPACKED',
] as const;

/** Removes `names` from `env`; the answer puts back each one that was set. */
export const scrubEnv = (env: Record<string, string | undefined>, names: readonly string[]): (() => void) => {
  const saved = new Map(names.map((name) => [name, env[name]] as const));
  for (const name of names) delete env[name];
  return () => { for (const [name, value] of saved) if (value !== undefined) env[name] = value; };
};

/**
 * The real homes of a run, each once: the HOME it started with, the user's passwd home (it differs when HOME was set to
 * another folder), and, when PMUX_AGENT_USER is set, the agent user's home in passwd. `readPasswd` gives null when
 * passwd cannot be read; an agent user passwd does not name adds nothing.
 */
export const realHomesAt = (env: Readonly<Record<string, string | undefined>>, home: string, userHome: string, readPasswd: () => string | null): string[] => {
  const homes = [home, userHome];
  const user = agentUser(env);
  const passwd = user ? readPasswd() : null;
  const agent = user && passwd !== null ? homeInPasswd(user, passwd) : null;
  if (agent) homes.push(agent);
  return [...new Set(homes.filter((h) => h !== '').map((h) => path.resolve(h)))];
};

const OFFSETS_FILE = '.log-offsets.json';
const PIDS_DIR = '.pids';

export interface ILeak {
  file: string;
  pid: number;
  line: string;
}

export interface ILeakScan {
  leaks: ILeak[];
  /** Files the guard could not read: a guard that cannot look must not pass. */
  unreadable: string[];
}

const logDirOf = (realHome: string): string => path.join(realHome, '.purplemux', 'logs');

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException)?.code === 'ENOENT';

/** The size of every real log file now: the scan later reads only what was appended after it. */
export const snapshotLogSizes = (realHome: string): Record<string, number> => {
  const dir = logDirOf(realHome);
  const sizes: Record<string, number> = {};
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    if (isMissing(err)) return sizes;
    throw err;
  }
  for (const name of names.filter((n) => n.endsWith('.log'))) {
    try {
      sizes[name] = fs.statSync(path.join(dir, name)).size;
    } catch (err) {
      if (!isMissing(err)) throw err;
    }
  }
  return sizes;
};

const readAppended = (file: string, from: number): string => {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    // A file rotated and recreated smaller than before is read from its start.
    const start = size < from ? 0 : from;
    const length = size - start;
    if (length <= 0) return '';
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, start);
    return buffer.toString('utf-8');
  } finally {
    fs.closeSync(fd);
  }
};

/**
 * Lines appended to the real log files since `before` (a size snapshot) by any
 * of `pids`. Only a missing file or directory is skipped; any other read error
 * is reported, because a guard that cannot read must not pass.
 */
export const findLeakedLogLines = (realHome: string, pids: ReadonlySet<number>, before: Record<string, number>): ILeakScan => {
  const dir = logDirOf(realHome);
  const scan: ILeakScan = { leaks: [], unreadable: [] };
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.log'));
  } catch (err) {
    if (!isMissing(err)) scan.unreadable.push(`${dir}: ${(err as Error).message}`);
    return scan;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    let appended: string;
    try {
      appended = readAppended(file, before[name] ?? 0);
    } catch (err) {
      if (!isMissing(err)) scan.unreadable.push(`${file}: ${(err as Error).message}`);
      continue;
    }
    for (const line of appended.split('\n')) {
      if (!line) continue;
      let entry: { pid?: unknown };
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof entry.pid === 'number' && pids.has(entry.pid)) scan.leaks.push({ file, pid: entry.pid, line: line.slice(0, 200) });
    }
  }
  return scan;
};

/** The recorded worker pids, or null when none could be read (the guard cannot look). */
const readPids = (root: string): Set<number> | null => {
  try {
    const pids = new Set(fs.readdirSync(path.join(root, PIDS_DIR)).map(Number).filter(Number.isInteger));
    return pids.size > 0 ? pids : null;
  } catch {
    return null;
  }
};

/**
 * The end-of-run verdict. Sets `process.exitCode = 1` and throws on a leak or an
 * unreadable log: vitest prints a thrown teardown error but still exits 0, and
 * the exit code is what a gate reads.
 */
export const verifyNoLeaks = (realHome: string, root: string): void => {
  let before: Record<string, number> = {};
  try {
    before = JSON.parse(fs.readFileSync(path.join(root, OFFSETS_FILE), 'utf-8'));
  } catch {
    // no snapshot: every line of every file is in scope, which can only over-report
  }
  const pids = readPids(root);
  const { leaks, unreadable } = pids
    ? findLeakedLogLines(realHome, pids, before)
    : { leaks: [], unreadable: [`${path.join(root, PIDS_DIR)}: no worker pid was recorded`] };
  if (leaks.length === 0 && unreadable.length === 0) return;
  process.exitCode = 1;
  const parts: string[] = [];
  if (leaks.length > 0) {
    parts.push(`test processes wrote ${leaks.length} line(s) into the real ${logDirOf(realHome)}; isolate them (HOME, os mock or logger mock). First: `
      + leaks.slice(0, 3).map((l) => `pid ${l.pid} ${path.basename(l.file)}: ${l.line}`).join(' | '));
  }
  if (unreadable.length > 0) parts.push(`the leak guard could not read: ${unreadable.join('; ')}`);
  throw new Error(parts.join(' — '));
};

export default function setup(): () => void {
  const realHome = os.homedir();
  // First the run folder: the home root and the tmux folder below are made in it, with short names (socket paths).
  const realTmp = os.tmpdir();
  const runTmp = makeRunTmpdir(realTmp);
  const saved = { TMPDIR: process.env.TMPDIR, TMP: process.env.TMP, TEMP: process.env.TEMP };
  process.env[REAL_TMPDIR_ENV] = realTmp;
  process.env[RUN_TMPDIR_ENV] = runTmp;
  process.env.TMPDIR = runTmp;
  process.env.TMP = runTmp;
  process.env.TEMP = runTmp;
  const root = fs.mkdtempSync(path.join(runTmp, 'h'));
  fs.writeFileSync(path.join(root, OFFSETS_FILE), JSON.stringify(snapshotLogSizes(realHome)));
  const readPasswd = () => { try { return fs.readFileSync('/etc/passwd', 'utf-8'); } catch { return null; } };
  process.env[REAL_HOMES_ENV] = realHomesAt(process.env, realHome, os.userInfo().homedir, readPasswd).join(path.delimiter);
  process.env[REAL_HOME_ENV] = realHome;
  process.env[HOME_ROOT_ENV] = root;
  process.env.HOME = root;
  const restoreScrubbed = scrubEnv(process.env, SCRUBBED_ENV);
  // tmux sockets too: a test that reaches `tmux -L purple` must never reach the
  // LIVE server's sessions (story 16 review r2: a prefix `-t` match could kill one).
  const realTmuxTmpdir = process.env.TMUX_TMPDIR;
  process.env[REAL_TMUX_TMPDIR_ENV] = realTmuxTmpdir ?? '/tmp';
  process.env.TMUX_TMPDIR = fs.mkdtempSync(path.join(runTmp, 't'));
  const tmuxDir = process.env.TMUX_TMPDIR;

  return () => {
    try {
      verifyNoLeaks(realHome, root);
    } finally {
      process.env.HOME = realHome;
      restoreScrubbed();
      if (realTmuxTmpdir === undefined) delete process.env.TMUX_TMPDIR;
      else process.env.TMUX_TMPDIR = realTmuxTmpdir;
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(tmuxDir, { recursive: true, force: true });
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      // Everything the test processes made in os.tmpdir() goes with it.
      fs.rmSync(runTmp, { recursive: true, force: true });
    }
  };
}

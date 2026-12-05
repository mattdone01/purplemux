import { spawn, spawnSync, type ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// scripts/acceptance/busy-restart.sh (c_deploy_busy_fleet): its guards, which keep the proof off the live service and
// off a tmpfs, and its report, which counts every hook event by sequence. The run itself needs two built releases and
// runs on a host (its result goes in the PR); these tests run its checks and its report on made-up ledgers.

const ROOT = path.resolve(__dirname, '..', '..', '..');
const SCRIPT = path.join(ROOT, 'scripts/acceptance/busy-restart.sh');
const REPORT = path.join(ROOT, 'scripts/acceptance/busy-restart/report.cjs');

let dir = '';
let bin = '';
let home = '';
let proofRoot = '';
let tmuxParent = '';
let store = '';
/** A process whose argv names `claude`, as the report checks an agent pane's process. */
let agent: ChildProcess | null = null;

const fake = (name: string, body: string): string => {
  const file = path.join(bin, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
};

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'busy-restart-')));
  bin = path.join(dir, 'bin');
  home = path.join(dir, 'home');
  proofRoot = path.join(dir, 'root');
  tmuxParent = path.join(dir, 't');
  store = path.join(dir, 'store');
  for (const d of [bin, path.join(home, '.purplemux'), proofRoot, tmuxParent, store]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(home, '.purplemux', 'port'), '8022\n');
  fs.writeFileSync(path.join(home, '.purplemux', 'cli-token'), 'live-token-never-printed\n');
  // Any systemctl the script ran would leave a mark; the script runs none.
  fake('systemctl', `echo "$@" >> ${path.join(dir, 'systemctl-calls')}`);
  fake('pnpm', 'exit 0');
  fake('fstype-ext4', 'echo ext4');
});

afterEach(() => {
  agent?.kill('SIGKILL');
  agent = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

const run = (args: string[], extra: Record<string, string> = {}) =>
  spawnSync('bash', [SCRIPT, '--from', 'a', '--to', 'b', ...args], {
    encoding: 'utf-8',
    timeout: 30_000,
    env: {
      PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: home,
      PROOF_ROOT: proofRoot,
      PROOF_TMUX_PARENT: tmuxParent,
      PROOF_STORE_DIR: store,
      PROOF_FSTYPE_OF: path.join(bin, 'fstype-ext4'),
      PROOF_MIN_FREE_GIB: '0',
      NODE_ENV: 'test',
      ...extra,
    },
  });

describe('busy-restart.sh: never live, never on a tmpfs', () => {
  it('--check-only prints each checked path inside its scratch, the port not the live one, no token, and runs no systemctl', () => {
    const r = run(['--check-only']);
    expect(r.status, r.stderr).toBe(0);
    const checks = r.stdout.split('\n').filter((line) => line.startsWith('CHECK '));
    const scratch = (r.stdout.match(/^CHECK SCRATCH\s+(\S+)$/m) ?? [])[1];
    expect(scratch).toMatch(new RegExp(`^${proofRoot}/pmxr\\.`));
    for (const name of ['HOME', 'PMUX_HOME', 'RELEASES', 'DEPLOY_REPO', 'DEPLOY_DROPIN', 'DEPLOY_UNIT', 'DEPLOY_CLI', 'SYSTEMCTL', 'JOURNALCTL', 'TMPDIR']) {
      const line = checks.find((c) => c.startsWith(`CHECK ${name} `));
      expect(line, name).toContain(`${scratch}/`);
      expect(line, name).toContain('(inside the scratch)');
    }
    expect(r.stdout).toMatch(/^CHECK SYSTEMCTL-FAKE yes/m);
    expect(r.stdout).toMatch(new RegExp(`^CHECK TMUX_TMPDIR\\s+${tmuxParent}/pmxt\\.`, 'm'));
    expect(r.stdout).toMatch(/^CHECK PORT\s+18\d\d\d \(live: 8022\)$/m);
    expect(r.stdout).toMatch(new RegExp(`^ROOT ${proofRoot} \\(fs ext4, \\d+% inodes free`, 'm'));
    expect(r.stdout + r.stderr).not.toContain('live-token-never-printed');
    expect(fs.existsSync(path.join(dir, 'systemctl-calls'))).toBe(false);
    // The scratch and its socket folder are gone.
    expect(fs.readdirSync(proofRoot)).toEqual([]);
    expect(fs.readdirSync(tmuxParent)).toEqual([]);
  });

  it('--keep keeps the scratch and says where', () => {
    const r = run(['--check-only', '--keep']);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^KEPT scratch=/m);
    expect(fs.readdirSync(proofRoot)).toHaveLength(1);
  });

  it('refuses a scratch root on a tmpfs before it creates anything', () => {
    fake('fstype-tmpfs', 'echo tmpfs');
    const r = run(['--check-only'], { PROOF_FSTYPE_OF: path.join(bin, 'fstype-tmpfs') });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REFUSED ROOT-ON-TMPFS');
    expect(r.stderr).toContain(`measured: ${proofRoot} is on tmpfs`);
    expect(fs.readdirSync(proofRoot)).toEqual([]);
    expect(fs.readdirSync(tmuxParent)).toEqual([]);
  });

  it('refuses a pnpm store on a tmpfs', () => {
    fake('fstype-store', `case "$1" in ${store}*) echo tmpfs ;; *) echo ext4 ;; esac`);
    const r = run(['--check-only'], { PROOF_FSTYPE_OF: path.join(bin, 'fstype-store') });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REFUSED STORE-ON-TMPFS');
    expect(fs.readdirSync(proofRoot)).toEqual([]);
  });

  it('refuses a root below its free inode floor, and prints what it measured', () => {
    const r = run(['--check-only'], { PROOF_MIN_FREE_INODES_PCT: '101' });
    expect(r.status).toBe(2);
    expect(r.stderr).toContain('REFUSED ROOT-INODES');
    expect(r.stderr).toMatch(/measured: \d+% inodes free on /);
    expect(fs.readdirSync(proofRoot)).toEqual([]);
  });

  it('refuses a run with no --from or --to, or a busy count past the cap', () => {
    expect(spawnSync('bash', [SCRIPT, '--to', 'b'], { encoding: 'utf-8' }).status).toBe(2);
    expect(run(['--busy', '9', '--check-only']).status).toBe(2);
  });
});

describe('busy-restart report.cjs', () => {
  const tabsJson = (tabs: unknown[]) => {
    const file = path.join(dir, 'tabs.json');
    fs.writeFileSync(file, JSON.stringify({ tabs }));
    return file;
  };

  it('midturn counts by deploy-live\'s rule: busy with a last event other than stop is mid-turn, busy after a stop WAITING', () => {
    const file = tabsJson([
      { cliState: 'busy', lastEvent: { name: 'prompt-submit' } },
      { cliState: 'busy', lastEvent: { name: 'stop' } },
      { cliState: 'busy' },
      { cliState: 'idle', lastEvent: { name: 'stop' } },
    ]);
    expect(spawnSync('node', [REPORT, 'midturn', file], { encoding: 'utf-8' }).stdout).toBe('2 1\n');
  });

  /** A made-up scratch: two busy tabs, the cut tab, its orchestrator, the waiting tab. */
  const ledger = (opts: { forwards: number; wakes: number; twice?: boolean; lost?: boolean; refused?: boolean }) => {
    const s = path.join(dir, 'scratch');
    const l = path.join(s, 'ledger');
    fs.mkdirSync(path.join(l, 'spool'), { recursive: true });
    fs.mkdirSync(path.join(s, 'ctl'), { recursive: true });
    fs.mkdirSync(path.join(s, 'home', '.purplemux', 'hook-spool'), { recursive: true });
    // The drain's own floor file sits in the spool folder; it is no event left.
    fs.writeFileSync(path.join(s, 'home', '.purplemux', 'hook-spool', '.floors.json'), '{}');
    const tabs = [['busy-1', 'tab-b1', 'busy'], ['busy-2', 'tab-b2', 'busy'], ['cut', 'tab-c', 'cut'], ['orch', 'tab-o', 'recorder'], ['waiting', 'tab-w', 'waiting']];
    fs.writeFileSync(path.join(l, 'tabs.txt'), tabs.map((t) => t.join(' ')).join('\n') + '\n');
    fs.writeFileSync(path.join(l, 'deploy.out'), 'VERDICT=deployed\nQUIET=forced after timeout (3 mid-turn, 1 WAITING)\nSESSIONS=5/5\nHEALTH=pass\n');
    fs.writeFileSync(path.join(l, 'deploy.rc'), '0\n');
    fs.writeFileSync(path.join(l, 'tmux-before.txt'), 'a\nb\n');
    fs.writeFileSync(path.join(l, 'tmux-after.txt'), 'a\nb\n');
    agent ??= spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)', 'claude'], { stdio: 'ignore' });
    for (const [, id] of tabs) fs.writeFileSync(path.join(l, `stub-${id}.pid`), `${agent.pid}\n`);
    // busy-1: seq 1 live, seq 2 spooled, seq 3 cut; busy-2: seq 1 live (and, for `twice`, spooled too).
    fs.writeFileSync(path.join(l, 'stub-tab-b1.log'), '1 hook post-tool seq 1\n2 hook post-tool seq 2\n3 hook post-tool seq 3\n' + (opts.lost ? '4 hook post-tool seq 4\n' : ''));
    fs.writeFileSync(path.join(l, 'stub-tab-b2.log'), '1 hook post-tool seq 1\n' + (opts.refused ? '2 hook post-tool seq 2\n' : ''));
    fs.writeFileSync(path.join(l, 'tap.log'), [
      '10 tab-b1 pmux-seq tab-b1 1 rc=0 out=200 0.001',
      '20 tab-b1 pmux-seq tab-b1 2 rc=7 out=000 0.000',
      '30 tab-b1 pmux-seq tab-b1 3 rc=52 out=000 0.001',
      '40 tab-b2 pmux-seq tab-b2 1 rc=0 out=204 0.001',
      '50 tab-c stop rc=52 out=simulated-cut',
      ...(opts.refused ? ['60 tab-b2 pmux-seq tab-b2 2 rc=0 out=403 0.001'] : []),
      '',
    ].join('\n'));
    fs.writeFileSync(path.join(l, 'spool', '1-a.json'), JSON.stringify({ body: JSON.stringify({ tool_input: { command: 'pmux-seq tab-b1 2' } }) }));
    if (opts.refused) fs.writeFileSync(path.join(l, 'spool', '3-c.json'), JSON.stringify({ why: '0:403', body: JSON.stringify({ tool_input: { command: 'pmux-seq tab-b2 2' } }) }));
    if (opts.twice) fs.writeFileSync(path.join(l, 'spool', '2-b.json'), JSON.stringify({ body: JSON.stringify({ tool_input: { command: 'pmux-seq tab-b2 1' } }) }));
    fs.writeFileSync(path.join(s, 'ctl', 'turns-ended'), '100\n');
    fs.writeFileSync(path.join(s, 'ctl', 'job-ended'), '100\n');
    fs.writeFileSync(path.join(l, 'typed-tab-b1.log'), '200 proof-msg busy-1 1\n201 proof-msg busy-1 2\n');
    fs.writeFileSync(path.join(l, 'typed-tab-b2.log'), '200 proof-msg busy-2 1\n201 proof-msg busy-2 2\n');
    fs.writeFileSync(path.join(l, 'typed-tab-o.log'), Array.from({ length: opts.forwards }, (_, i) => `${300 + i} DONE: proof cut turn end tab-c`).join('\n') + '\n');
    // Each wake is followed by the inbox's extra Enter, an empty line: it is not a second wake.
    fs.writeFileSync(path.join(l, 'typed-tab-w.log'), Array.from({ length: opts.wakes }, (_, i) => `${300 + i} job proof-job COMPLETED\n${301 + i} `).join('\n') + '\n');
    fs.writeFileSync(path.join(l, 'tabs-after.json'), JSON.stringify({ tabs: [{ tabId: 'tab-b1', cliState: 'idle' }, { tabId: 'tab-b2', cliState: 'idle' }] }));
    fs.writeFileSync(path.join(l, 'inode-peak'), '1234\n');
    fs.writeFileSync(path.join(l, 'inode-end'), '1100\n');
    return s;
  };
  const report = (s: string) => spawnSync('node', [REPORT, 'report', s, '2', '1000'], { encoding: 'utf-8' });

  it('counts each post-tool event once, by where it went, and passes a clean run with both desk cases held', () => {
    const r = report(ledger({ forwards: 1, wakes: 1 }));
    expect(r.stdout).toContain('RESULT PASS  post-tool events by sequence: 4 sent: 2 delivered live, 1 spooled and replayed, 1 cut at the stop, 0 answered 401/403 and so never replayed, 0 timed out after the connect (outcome unknown, not spooled by design), 0 lost otherwise, 0 both live and spooled');
    expect(r.stdout).toContain('RESULT PASS  spool drained: 1 files spooled in the gap; 0 left, 0 in bad/');
    expect(r.stdout).toContain('RESULT PASS  queued messages: 4/4 typed exactly once');
    expect(r.stdout).toContain('RESULT PASS  cut turn end forwarded: the cut tab\'s DONE stop was cut by the tap 1x (curl exit 52, never sent); its end line reached the orchestrator 1x (want 1)');
    expect(r.stdout).toContain('RESULT PASS  waiting tab woken');
    expect(r.stdout).toContain('RESULT INFO  peak inode use: 1234 inodes over the start on the scratch root');
    expect(r.stdout).toMatch(/^VERDICT PASS \(0 failed, 0 known limits\)$/m);
    expect(r.status).toBe(0);
  });

  it('an end line forwarded 0 or 2 times, and a waiting tab never woken, are known limits with their counts, not failures', () => {
    for (const forwards of [0, 2]) {
      const r = report(ledger({ forwards, wakes: 0 }));
      expect(r.stdout).toContain(`its end line reached the orchestrator ${forwards}x (want 1)`);
      expect(r.stdout).toContain('RESULT LIMIT waiting tab woken: the job ended after the restart; the tab was woken 0x (want 1)');
      expect(r.stdout).toMatch(/^VERDICT PASS \(0 failed, 2 known limits\)$/m);
      fs.rmSync(path.join(dir, 'scratch'), { recursive: true });
    }
  });

  it('a curl 28 after the connect is counted as outcome unknown, neither lost nor delivered', () => {
    const s = ledger({ forwards: 1, wakes: 1, lost: true });
    fs.appendFileSync(path.join(s, 'ledger', 'tap.log'), '70 tab-b1 pmux-seq tab-b1 4 rc=28 out=000 0.000343\n');
    const r = report(s);
    expect(r.stdout).toContain('1 timed out after the connect (outcome unknown, not spooled by design), 0 lost otherwise');
    expect(r.status).toBe(0);
  });

  it('an event answered 403 and spooled is lost, not replayed: the drain never replays a 401 or 403', () => {
    const r = report(ledger({ forwards: 1, wakes: 1, refused: true }));
    expect(r.stdout).toContain('1 spooled and replayed, 1 cut at the stop, 1 answered 401/403 and so never replayed (busy-2#2 at 60)');
    expect(r.status).toBe(1);
  });

  it('an event both delivered and spooled, or sent and found nowhere, fails the run', () => {
    const twice = report(ledger({ forwards: 1, wakes: 1, twice: true }));
    expect(twice.stdout).toContain('1 both live and spooled');
    expect(twice.status).toBe(1);
    fs.rmSync(path.join(dir, 'scratch'), { recursive: true });
    const lost = report(ledger({ forwards: 1, wakes: 1, lost: true }));
    expect(lost.stdout).toContain('1 lost otherwise (busy-1#4)');
    expect(lost.status).toBe(1);
  });
});

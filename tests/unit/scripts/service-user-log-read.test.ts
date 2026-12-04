import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

// The named log reads (scripts/service-user/log_read.py). Root runs it with python3 -I -S. A test never reaches the
// host's systemd: install and undo write under a scratch root and log their commands; the probes run against fake
// socket units served by this process, which behave as systemd's Accept=yes socket with a trigger limit.

const SCRIPT = path.resolve(__dirname, '../../../scripts/service-user/log_read.py');
const PYTHON = fs.existsSync('/usr/bin/python3') ? '/usr/bin/python3' : 'python3';
const GROUP = spawnSync('id', ['-gn'], { encoding: 'utf8' }).stdout.trim();
const DEFAULT_NAMES = ['kernel', 'oom', 'docker'];

interface Run {
  code: number;
  out: string;
  err: string;
}

const scratch: string[] = [];
const servers: net.Server[] = [];

function tmp(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-log-read-'));
  scratch.push(dir);
  return dir;
}

function py(args: string[], umask?: string): Run {
  const done = umask
    ? spawnSync('/bin/sh', ['-c', `umask ${umask} && exec "$0" "$@"`, PYTHON, '-I', '-S', SCRIPT, ...args], {
        encoding: 'utf8',
      })
    : spawnSync(PYTHON, ['-I', '-S', SCRIPT, ...args], { encoding: 'utf8' });
  return { code: done.status ?? -1, out: done.stdout, err: done.stderr };
}

// The probes connect to sockets this process serves, so they must not block its event loop.
function pyAsync(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(PYTHON, ['-I', '-S', SCRIPT, ...args]);
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    child.on('close', (code) => resolve({ code: code ?? -1, out, err }));
  });
}

// systemd's trigger limit (ratelimit_below): a window opens at the first read and lasts the interval; the read after
// `burst` reads in one window stops the socket. The window lives in PID 1, not in the socket: reset-failed, start and
// daemon-reload keep it (v259). A test shares one Limit between a socket and its restart, and moves its clock.
class Limit {
  begin = -1;
  count = 0;
  now = 0;
  constructor(
    readonly burst: number,
    readonly intervalS = 60,
  ) {}
  allow(): boolean {
    if (this.begin < 0 || this.now - this.begin > this.intervalS) {
      this.begin = this.now;
      this.count = 0;
    }
    if (this.count < this.burst) {
      this.count += 1;
      return true;
    }
    return false;
  }
}

interface FakeOptions {
  echo?: boolean;
  header?: boolean;
  body?: boolean;
  burst?: number;
  limit?: Limit;
}

// One fake socket unit: each connection is one read (the header, then lines), its input is drained and never used,
// and when the limit refuses a read the socket stops and its file goes (TriggerLimitBurst with RemoveOnStop=yes).
function fakeUnit(dir: string, name: string, options: FakeOptions = {}): Promise<net.Server> {
  const file = path.join(dir, `${name}.sock`);
  const limit = options.limit ?? (options.burst !== undefined ? new Limit(options.burst) : undefined);
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    if (limit && !limit.allow()) {
      conn.destroy();
      server.close();
      fs.rmSync(file, { force: true });
      return;
    }
    let input = '';
    conn.on('data', (chunk) => (input += chunk));
    conn.on('error', () => undefined);
    if (options.header !== false) conn.write(`# pmux-log ${name}\n`);
    if (options.body !== false) conn.write(`2026-12-04T10:00:00+0000 host kernel: line one of ${name}\n`);
    setTimeout(() => {
      if (options.echo) conn.write(input);
      conn.end();
    }, 20);
  });
  servers.push(server);
  return new Promise((resolve) => server.listen(file, () => resolve(server)));
}

async function fakeHost(names: string[], options: FakeOptions = {}): Promise<string> {
  const dir = tmp();
  for (const name of names) await fakeUnit(dir, name, options);
  return dir;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(() => resolve(null)))));
  for (const dir of scratch.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function render(extra: string[] = []): Record<string, string> {
  const out = tmp();
  const run = py(['render', '--agent-group', GROUP, '--out', out, ...extra.flatMap((name) => ['--extra', name])]);
  expect(run.code, run.err).toBe(0);
  return Object.fromEntries(fs.readdirSync(out).map((file) => [file, fs.readFileSync(path.join(out, file), 'utf8')]));
}

function lines(text: string): string[] {
  return text.split('\n');
}

describe('the units', () => {
  it('renders one socket and one per-connection service per default name, and nothing else', () => {
    const files = render();
    expect(Object.keys(files).sort()).toEqual(
      DEFAULT_NAMES.flatMap((name) => [`pmux-log-${name}.socket`, `pmux-log-${name}@.service`]).sort(),
    );
  });

  it('adds a name that is not installed by default only when it is asked for, and refuses an unknown name', () => {
    expect(Object.keys(render(['board-collect-v2']))).toContain('pmux-log-board-collect-v2.socket');
    const out = tmp();
    const run = py(['render', '--agent-group', GROUP, '--out', out, '--extra', 'auth']);
    expect(run.code).toBe(2);
    expect(run.err).toContain("unknown name 'auth'");
    expect(fs.readdirSync(out)).toEqual([]);
  });

  // The whole text of each unit, pinned: a line added, removed or changed anywhere fails (review r1, F1).
  const EXEC: Record<string, string> = {
    kernel: '/usr/bin/journalctl -k -b --no-pager -o short-iso -n 500',
    oom: '/usr/bin/journalctl -k --since -24h -g "Out of memory|oom-kill|oom_reaper" --no-pager -o short-iso -n 200',
    docker: '/usr/bin/journalctl -u docker.service --since -24h --no-pager -o short-iso -n 300',
    'board-collect-v2': '/usr/bin/journalctl -u board-collect-v2.service --since -24h --no-pager -o short-iso -n 100',
  };

  function socketText(name: string): string {
    return [
      `# pmux-log-${name}.socket: the named log read '${name}' (purplemux scripts/service-user/log_read.py).`,
      '[Unit]',
      `Description=purplemux named log read: ${name}`,
      '',
      '[Socket]',
      `ListenStream=/run/pmux-log/${name}.sock`,
      'SocketUser=root',
      `SocketGroup=${GROUP}`,
      'SocketMode=0660',
      'DirectoryMode=0755',
      'RemoveOnStop=yes',
      'Accept=yes',
      'MaxConnections=2',
      'TriggerLimitIntervalSec=60',
      'TriggerLimitBurst=20',
      '',
      '[Install]',
      'WantedBy=sockets.target',
      '',
    ].join('\n');
  }

  function serviceText(name: string): string {
    return [
      `# pmux-log-${name}@.service: one read of '${name}' per connection. Its argv is fixed; its input is /dev/null.`,
      '[Unit]',
      `Description=purplemux named log read: ${name}`,
      'CollectMode=inactive-or-failed',
      '',
      '[Service]',
      'Type=exec',
      'DynamicUser=yes',
      'SupplementaryGroups=systemd-journal',
      `ExecStartPre=-/usr/bin/echo "# pmux-log ${name}"`,
      `ExecStart=-${EXEC[name]}`,
      'StandardInput=null',
      'StandardOutput=socket',
      'StandardError=journal',
      'RuntimeMaxSec=20',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateTmp=yes',
      'PrivateNetwork=yes',
      'PrivateDevices=yes',
      'NoNewPrivileges=yes',
      'CapabilityBoundingSet=',
      'RestrictAddressFamilies=AF_UNIX',
      'MemoryMax=128M',
      '',
    ].join('\n');
  }

  it.each([...DEFAULT_NAMES, 'board-collect-v2'])('%s: each unit is exactly the reviewed text', (name) => {
    const files = render(['board-collect-v2']);
    expect(files[`pmux-log-${name}.socket`]).toBe(socketText(name));
    expect(files[`pmux-log-${name}@.service`]).toBe(serviceText(name));
  });

  it('the pinned service has one fixed ExecStart, no specifier and no shell', () => {
    for (const name of Object.keys(EXEC)) {
      const service = serviceText(name);
      expect(service.split('\n').filter((line) => line.startsWith('ExecStart'))).toHaveLength(2);
      // No specifier: nothing of the connection (%i, the instance) reaches the argv.
      expect(service.replace(/%%/g, '')).not.toContain('%');
      expect(service).not.toMatch(/^(User|Group|ExecStart(Pre|Post)?)=.*\bsh\b/m);
    }
  });

  it('names the exact reads of the reviewed list', () => {
    const exec = (name: string) =>
      lines(render(['board-collect-v2'])[`pmux-log-${name}@.service`]).find((line) => line.startsWith('ExecStart='));
    expect(exec('kernel')).toBe('ExecStart=-/usr/bin/journalctl -k -b --no-pager -o short-iso -n 500');
    expect(exec('oom')).toBe(
      'ExecStart=-/usr/bin/journalctl -k --since -24h -g "Out of memory|oom-kill|oom_reaper" --no-pager -o short-iso -n 200',
    );
    expect(exec('docker')).toBe(
      'ExecStart=-/usr/bin/journalctl -u docker.service --since -24h --no-pager -o short-iso -n 300',
    );
    expect(exec('board-collect-v2')).toBe(
      'ExecStart=-/usr/bin/journalctl -u board-collect-v2.service --since -24h --no-pager -o short-iso -n 100',
    );
  });

  it.each(['root;x', 'agents\n', 'Agents'])('refuses an agent group that is not a group name: %j', (group) => {
    const run = py(['render', '--agent-group', group, '--out', tmp()]);
    expect(run.code).toBe(2);
    expect(run.err).toContain('is not a group name');
  });

  it.each(['$HOME', "it's", 'a\\b', 'a;b', 'a\tb', 'a"b', 'a\nb'])(
    'refuses an argv word that systemd would read as more than text: %j',
    (word) => {
      const code = [
        'import sys',
        `sys.path.insert(0, ${JSON.stringify(path.dirname(SCRIPT))})`,
        'import log_read',
        'try:',
        `    log_read.unit_quote(${JSON.stringify(word)})`,
        'except log_read.Refusal as refusal:',
        '    print("REFUSED", refusal)',
      ].join('\n');
      const done = spawnSync(PYTHON, ['-I', '-S', '-B', '-c', code], {
        encoding: 'utf8',
      }); // -B: no .pyc beside the script
      expect(done.stdout, done.stderr).toContain('REFUSED');
    },
  );

  const analyze = ['/usr/bin/systemd-analyze', '/bin/systemd-analyze'].find((p) => fs.existsSync(p));
  it.skipIf(!analyze)('systemd-analyze verify finds nothing to say about any rendered unit', () => {
    const out = tmp();
    expect(py(['render', '--agent-group', GROUP, '--out', out, '--extra', 'board-collect-v2']).code).toBe(0);
    const units = fs.readdirSync(out).map((file) => path.join(out, file));
    const done = spawnSync(analyze as string, ['verify', '--man=no', ...units], { encoding: 'utf8', cwd: out });
    const said = `${done.stdout}\n${done.stderr}`.split('\n').filter((line) => line.includes(out));
    expect(said).toEqual([]);
    expect(done.status).toBe(0);
  });
});

describe('install, undo and reset (a scratch root; the commands are logged, never run)', () => {
  function applied(root: string): string[] {
    const log = path.join(root, 'commands.log');
    return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [];
  }

  it('plans each step with its reach and changes nothing', () => {
    const run = py(['plan', 'install', '--agent-group', GROUP]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain('write  /etc/systemd/system/pmux-log-kernel.socket');
    expect(run.out).toContain('reach: a new root-owned unit file (0644); nothing runs yet');
    expect(run.out).toContain(`/run/pmux-log/oom.sock listens (root:${GROUP} 0660)`);
    expect(run.out).toContain('run    /usr/bin/systemctl enable --now pmux-log-docker.socket');
  });

  it('install refuses without a group, with an unknown group, and with a name', () => {
    expect(py(['plan', 'install']).err).toContain('install needs --agent-group');
    expect(py(['plan', 'install', '--agent-group', 'no-such-group-x9']).err).toContain(
      "group 'no-such-group-x9' does not exist",
    );
    expect(py(['plan', 'install', 'kernel', '--agent-group', GROUP]).err).toContain('install takes no name');
  });

  it('install writes the unit files at 0644 under any umask, then reloads and starts each socket', () => {
    const root = tmp();
    const run = py(['apply', 'install', '--agent-group', GROUP, '--root', root], '077');
    expect(run.code, run.err).toBe(0);
    const dir = path.join(root, 'etc/systemd/system');
    for (const name of DEFAULT_NAMES) {
      for (const unit of [`pmux-log-${name}.socket`, `pmux-log-${name}@.service`]) {
        expect((fs.statSync(path.join(dir, unit)).mode & 0o777).toString(8)).toBe('644');
      }
    }
    expect(fs.readdirSync(dir).sort()).toEqual(
      DEFAULT_NAMES.flatMap((name) => [`pmux-log-${name}.socket`, `pmux-log-${name}@.service`]).sort(),
    );
    expect(applied(root)).toEqual([
      '/usr/bin/systemctl daemon-reload',
      ...DEFAULT_NAMES.map((name) => `/usr/bin/systemctl enable --now pmux-log-${name}.socket`),
    ]);
  });

  it('a second install keeps the same text; a unit file with other text refuses before any command', () => {
    const root = tmp();
    expect(py(['apply', 'install', '--agent-group', GROUP, '--root', root]).code).toBe(0);
    const again = py(['apply', 'install', '--agent-group', GROUP, '--root', root]);
    expect(again.code).toBe(0);
    expect(again.out).toContain('pmux-log-kernel.socket: same text, kept');

    const other = tmp();
    const unit = path.join(other, 'etc/systemd/system/pmux-log-docker@.service');
    fs.mkdirSync(path.dirname(unit), { recursive: true });
    fs.writeFileSync(unit, '[Service]\nExecStart=/bin/cat /var/log/auth.log\n');
    const refused = py(['apply', 'install', '--agent-group', GROUP, '--root', other]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('pmux-log-docker@.service exists with other text');
    expect(fs.readFileSync(unit, 'utf8')).toContain('auth.log');
    // Checked before any step: the files that come before it in the plan are not written either.
    expect(fs.readdirSync(path.dirname(unit))).toEqual(['pmux-log-docker@.service']);
    expect(applied(other)).toEqual([]);
  });

  it('undo clears and stops each installed socket, removes the files, reloads and removes the empty directory', () => {
    const root = tmp();
    expect(py(['apply', 'install', '--agent-group', GROUP, '--root', root]).code).toBe(0);
    fs.mkdirSync(path.join(root, 'run/pmux-log'), { recursive: true });
    fs.rmSync(path.join(root, 'commands.log'));
    const run = py(['apply', 'undo', '--root', root]);
    expect(run.code, run.err).toBe(0);
    expect(fs.readdirSync(path.join(root, 'etc/systemd/system'))).toEqual([]);
    expect(fs.existsSync(path.join(root, 'run/pmux-log'))).toBe(false);
    expect(applied(root)).toEqual([
      ...DEFAULT_NAMES.flatMap((name) => [
        `/usr/bin/systemctl reset-failed pmux-log-${name}.socket`,
        `/usr/bin/systemctl disable --now pmux-log-${name}.socket`,
        `/usr/bin/systemctl reset-failed pmux-log-${name}@*.service`,
      ]),
      '/usr/bin/systemctl daemon-reload',
    ]);
    expect(run.out).toContain('reset-failed pmux-log-board-collect-v2.socket: skipped: the unit file is absent');
    expect(run.out).toContain('reset-failed pmux-log-board-collect-v2@*.service: skipped: the unit file is absent');
  });

  it('undo also removes a name installed with --extra, and runs again with nothing left to do', () => {
    const root = tmp();
    expect(py(['apply', 'install', '--agent-group', GROUP, '--extra', 'board-collect-v2', '--root', root]).code).toBe(
      0,
    );
    fs.rmSync(path.join(root, 'commands.log'));
    expect(py(['apply', 'undo', '--root', root]).code).toBe(0);
    expect(applied(root)).toContain('/usr/bin/systemctl disable --now pmux-log-board-collect-v2.socket');
    expect(fs.readdirSync(path.join(root, 'etc/systemd/system'))).toEqual([]);

    fs.rmSync(path.join(root, 'commands.log'));
    const again = py(['apply', 'undo', '--root', root]);
    expect(again.code, again.err).toBe(0);
    expect(applied(root)).toEqual(['/usr/bin/systemctl daemon-reload']);
    expect(py(['plan', 'undo', '--extra', 'board-collect-v2']).err).toContain('undo covers every name');
  });

  it('install refuses a unit path that is a directory or a link, with nothing changed', () => {
    const root = tmp();
    const dir = path.join(root, 'etc/systemd/system');
    fs.mkdirSync(path.join(dir, 'pmux-log-oom.socket'), { recursive: true });
    fs.symlinkSync('/etc/passwd', path.join(dir, 'pmux-log-docker.socket'));
    const run = py(['apply', 'install', '--agent-group', GROUP, '--root', root]);
    expect(run.code).toBe(2);
    expect(run.err).toContain('pmux-log-oom.socket is not a regular file');
    expect(fs.readdirSync(dir).sort()).toEqual(['pmux-log-docker.socket', 'pmux-log-oom.socket']);
    expect(applied(root)).toEqual([]);
  });

  it('undo refuses, with nothing changed, a unit file this tool did not write', () => {
    const root = tmp();
    expect(py(['apply', 'install', '--agent-group', GROUP, '--root', root]).code).toBe(0);
    fs.rmSync(path.join(root, 'commands.log'));
    const unit = path.join(root, 'etc/systemd/system/pmux-log-oom@.service');
    fs.writeFileSync(unit, '[Service]\nExecStart=/usr/bin/true\n');
    const run = py(['apply', 'undo', '--root', root]);
    expect(run.code).toBe(2);
    expect(run.err).toContain('pmux-log-oom@.service was not written by this tool');
    expect(fs.readdirSync(path.dirname(unit))).toHaveLength(6);
    expect(applied(root)).toEqual([]);
  });

  it('undo keeps a socket directory that is not empty, and names what is in it', () => {
    const root = tmp();
    fs.mkdirSync(path.join(root, 'run/pmux-log'), { recursive: true });
    fs.writeFileSync(path.join(root, 'run/pmux-log/stray.sock'), '');
    const run = py(['apply', 'undo', '--root', root]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain('rmdir  /run/pmux-log: kept: not empty (stray.sock)');
  });

  it('reset reads the state first, then clears the failed state and starts the socket, for a listed name only', () => {
    const plan = py(['plan', 'reset', 'oom']);
    expect(plan.out).toContain('wait   pmux-log-oom.socket');
    expect(plan.out).toContain('reach: reads only: refuses, with the seconds to wait, if pmux-log-oom.socket failed');
    const root = tmp();
    const run = py(['apply', 'reset', 'oom', '--root', root]);
    expect(run.code, run.err).toBe(0);
    expect(run.out).toContain('wait   pmux-log-oom.socket: not failed, or failed long enough ago');
    expect(applied(root)).toEqual([
      '/usr/bin/systemctl reset-failed pmux-log-oom.socket',
      '/usr/bin/systemctl start pmux-log-oom.socket',
    ]);
    expect(py(['plan', 'reset', 'auth']).err).toContain("unknown name 'auth'");
    expect(py(['plan', 'reset']).err).toContain('reset takes one name and nothing else');
  });

  function showFile(root: string, unit: string, text: string): void {
    fs.mkdirSync(path.join(root, 'show'), { recursive: true });
    fs.writeFileSync(path.join(root, 'show', unit), text);
  }

  it('reset refuses, with the wait and nothing changed, inside the trigger window; it runs after the window', () => {
    // A failure time after "now" can only be read as "just failed": it waits the whole interval.
    const soon = tmp();
    showFile(
      soon,
      'pmux-log-kernel.socket',
      `ActiveState=failed\nInactiveEnterTimestampMonotonic=${Number.MAX_SAFE_INTEGER}\n`,
    );
    const refused = py(['apply', 'reset', 'kernel', '--root', soon]);
    expect(refused.code).toBe(2);
    expect(refused.err).toContain('pmux-log-kernel.socket failed or stopped less than 60 s ago');
    expect(refused.err).toContain('Wait 60 s, then run the reset again. Nothing changed.');
    expect(applied(soon)).toEqual([]);

    const late = tmp();
    showFile(late, 'pmux-log-kernel.socket', 'ActiveState=failed\nInactiveEnterTimestampMonotonic=1\n');
    expect(py(['apply', 'reset', 'kernel', '--root', late]).code).toBe(0);
    expect(applied(late)).toEqual([
      '/usr/bin/systemctl reset-failed pmux-log-kernel.socket',
      '/usr/bin/systemctl start pmux-log-kernel.socket',
    ]);
  });

  it.each([
    ['ActiveState=active\nInactiveEnterTimestampMonotonic=99000000\n', 0],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=99000000\n', 59],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=40000001\n', 1],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=40000000\n', 0],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=70000000\n', 30],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=0\n', 60],
    ['ActiveState=failed\nInactiveEnterTimestampMonotonic=\n', 60],
    ['ActiveState=failed\n', 60],
    ['ActiveState=inactive\nInactiveEnterTimestampMonotonic=70000000\n', 30],
    ['ActiveState=inactive\nInactiveEnterTimestampMonotonic=40000000\n', 0],
    ['ActiveState=inactive\nInactiveEnterTimestampMonotonic=0\n', 0],
  ])('the wait at now=100 s for %j is %i s', (show, wait) => {
    const code = [
      'import sys',
      `sys.path.insert(0, ${JSON.stringify(path.dirname(SCRIPT))})`,
      'import log_read',
      `print(log_read.reset_wait(${JSON.stringify(show)}, 100_000_000))`,
    ].join('\n');
    const done = spawnSync(PYTHON, ['-I', '-S', '-B', '-c', code], {
      encoding: 'utf8',
    });
    expect(done.stdout.trim(), done.stderr).toBe(String(wait));
  });

  it('render and a scratch apply refuse to run as root; apply on this host is the only root step', () => {
    for (const args of [
      ['render', '--agent-group', GROUP, '--out', tmp()],
      ['apply', 'reset', 'oom', '--root', tmp()],
    ]) {
      const code = [
        'import os, sys',
        `sys.path.insert(0, ${JSON.stringify(path.dirname(SCRIPT))})`,
        'import log_read',
        'os.geteuid = lambda: 0',
        `sys.exit(log_read.main(${JSON.stringify(args)}))`,
      ].join('\n');
      const done = spawnSync(PYTHON, ['-I', '-S', '-B', '-c', code], {
        encoding: 'utf8',
      });
      expect(done.status, done.stderr).toBe(2);
      expect(done.stderr).toMatch(/REFUSED: (render|a scratch apply \(--root other than \/\)) does not run as root/);
      expect(fs.readdirSync(args[args.length - 1])).toEqual([]);
    }
  });

  it.skipIf(process.getuid?.() === 0).each(['/', '//', '/etc/..'])(
    'apply on this host (--root %s) refuses unless it runs as root',
    (root) => {
      const run = py(['apply', 'install', '--agent-group', GROUP, '--root', root]);
      expect(run.code).toBe(2);
      expect(run.err).toContain('apply --root / acts on this host and must run as root');
    },
  );

  it('apply refuses a root that is not a directory', () => {
    const run = py(['apply', 'reset', 'oom', '--root', path.join(tmp(), 'absent')]);
    expect(run.code).toBe(2);
    expect(run.err).toContain('is not a directory');
  });
});

describe('the probes (fake socket units in this process)', () => {
  it('passes when each name returns its header and lines, ignores its input, and only listed sockets exist', async () => {
    const dir = await fakeHost(DEFAULT_NAMES);
    const run = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(run.code, run.out + run.err).toBe(0);
    for (const name of DEFAULT_NAMES) expect(run.out).toContain(`ok   ${name}: 2 lines; input ignored`);
    expect(run.out).toContain('only the listed sockets (3); an unlisted name has no socket');
    expect(run.out).toContain('RESULT PASS names=3 failures=0');
  });

  it('fails a read that sends its input back', async () => {
    const dir = await fakeHost(DEFAULT_NAMES, { echo: true });
    const run = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(run.code).toBe(1);
    expect(run.out).toContain('FAIL kernel: the bytes sent came back: the read takes input');
  });

  it('fails a read with no header, a missing socket and a socket that is not listed', async () => {
    const dir = await fakeHost(['kernel', 'oom'], { header: false });
    await fakeUnit(dir, 'auth');
    const run = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(run.code).toBe(1);
    expect(run.out).toContain('FAIL kernel: expected the header "# pmux-log kernel" first');
    expect(run.out).toMatch(/FAIL docker: no read \(No such file or directory\)/);
    expect(run.out).toContain("sockets differ: missing=['docker.sock'] extra=['auth.sock']");
  });

  it('fails kernel when its read returns only the header (the read itself did not work)', async () => {
    const dir = await fakeHost(DEFAULT_NAMES, { body: false });
    const run = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(run.code).toBe(1);
    expect(run.out).toContain('FAIL kernel: only the header');
    expect(run.out).toContain('ok   oom: 1 lines; input ignored');
  });

  it('a flood meets the trigger limit at read 21; a start inside the window fails at once, a start after it reads', async () => {
    const limit = new Limit(20);
    const dir = tmp();
    await fakeUnit(dir, 'kernel', { limit });
    const flood = await pyAsync(['flood', 'kernel', '--sock-dir', dir, '--timeout', '5']);
    expect(flood.code, flood.out).toBe(0);
    expect(flood.out).toContain('RESULT PASS refused_at=21; then, 60 s after this refusal at the earliest');
    expect(flood.out).toContain('root runs: log_read.py apply reset kernel');
    expect(flood.out).toContain('confirm: systemctl show -p Result pmux-log-kernel.socket');
    expect(fs.existsSync(path.join(dir, 'kernel.sock'))).toBe(false);

    // reset-failed and start inside the window: systemd kept the window, so the first read stops the socket again.
    limit.now = 30;
    await fakeUnit(dir, 'kernel', { limit });
    const inside = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(inside.code).toBe(1);
    expect(inside.out).toMatch(/FAIL kernel: (no read|expected the header)/);

    // 60 s after the refusal the window is over: the reset works and the name reads again.
    limit.now = 61;
    await fakeUnit(dir, 'kernel', { limit });
    const after = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(after.out).toContain('ok   kernel: 2 lines; input ignored');
  });

  it.each([
    [15, 'PASS refused_at=16'],
    [14, 'FAIL refused_at=15'],
  ])('a flood whose window held %i earlier reads: %s', async (burst, result) => {
    const dir = await fakeHost(['kernel'], { burst });
    const run = await pyAsync(['flood', 'kernel', '--sock-dir', dir, '--timeout', '5']);
    expect(run.out).toContain(`RESULT ${result}`);
    expect(run.code).toBe(result.startsWith('PASS') ? 0 : 1);
  });

  it('fails a flood that no limit stops, and a refusal too early to be the trigger limit', async () => {
    const open = await fakeHost(['kernel']);
    const none = await pyAsync(['flood', 'kernel', '--sock-dir', open, '--timeout', '5']);
    expect(none.code).toBe(1);
    expect(none.out).toContain('RESULT FAIL refused_at=none');

    const early = await fakeHost(['kernel'], { burst: 3 });
    const at4 = await pyAsync(['flood', 'kernel', '--sock-dir', early, '--timeout', '5']);
    expect(at4.code).toBe(1);
    expect(at4.out).toContain('RESULT FAIL refused_at=4');
  });

  it('a flood on a name that is already refused says to reset it first', async () => {
    const dir = tmp();
    const run = await pyAsync(['flood', 'kernel', '--sock-dir', dir, '--timeout', '5']);
    expect(run.code).toBe(1);
    expect(run.out).toContain('the first read was refused (No such file or directory): reset kernel before the flood');
  });
});

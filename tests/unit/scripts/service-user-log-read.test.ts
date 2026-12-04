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

interface FakeOptions {
  echo?: boolean;
  header?: boolean;
  body?: boolean;
  burst?: number;
}

// One fake socket unit: each connection is one read (the header, then lines), its input is drained and never used,
// and after `burst` reads the socket stops and its file goes (TriggerLimitBurst with RemoveOnStop=yes).
function fakeUnit(dir: string, name: string, options: FakeOptions = {}): Promise<net.Server> {
  const file = path.join(dir, `${name}.sock`);
  let reads = 0;
  const server = net.createServer({ allowHalfOpen: true }, (conn) => {
    reads += 1;
    if (options.burst !== undefined && reads > options.burst) {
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

  it.each(DEFAULT_NAMES)('%s: the socket is the agent group only, one read per connection, with a trigger limit', (name) => {
    const socket = lines(render()[`pmux-log-${name}.socket`]);
    for (const line of [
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
      'WantedBy=sockets.target',
    ]) {
      expect(socket).toContain(line);
    }
  });

  it.each(DEFAULT_NAMES)('%s: the read is a fixed argv with no input, run by a dynamic user with no home or network', (name) => {
    const service = lines(render()[`pmux-log-${name}@.service`]);
    for (const line of [
      'DynamicUser=yes',
      'Type=exec',
      'SupplementaryGroups=systemd-journal',
      `ExecStartPre=/usr/bin/echo "# pmux-log ${name}"`,
      'StandardInput=null',
      'StandardOutput=socket',
      'StandardError=journal',
      'PrivateTmp=yes',
      'RuntimeMaxSec=20',
      'ProtectSystem=strict',
      'ProtectHome=yes',
      'PrivateNetwork=yes',
      'PrivateDevices=yes',
      'NoNewPrivileges=yes',
      'CapabilityBoundingSet=',
      'RestrictAddressFamilies=AF_UNIX',
      'MemoryMax=128M',
    ]) {
      expect(service).toContain(line);
    }
    const exec = service.filter((line) => line.startsWith('ExecStart='));
    expect(exec).toHaveLength(1);
    expect(exec[0]).toMatch(/^ExecStart=-\/usr\/bin\/journalctl /);
    // No specifier: nothing of the connection (%i, the instance) reaches the argv.
    expect(service.join('\n').replace(/%%/g, '')).not.toContain('%');
    expect(service.join('\n')).not.toMatch(/^(User|Group|ExecStart(Post)?)=.*\bsh\b/m);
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
      const done = spawnSync(PYTHON, ['-I', '-S', '-B', '-c', code], { encoding: 'utf8' }); // -B: no .pyc beside the script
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
      ]),
      '/usr/bin/systemctl daemon-reload',
    ]);
    expect(run.out).toContain('reset-failed pmux-log-board-collect-v2.socket: skipped: the unit file is absent');
  });

  it('undo also removes a name installed with --extra, and runs again with nothing left to do', () => {
    const root = tmp();
    expect(py(['apply', 'install', '--agent-group', GROUP, '--extra', 'board-collect-v2', '--root', root]).code).toBe(0);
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

  it('reset clears the trigger limit failed state and starts the socket again, for a listed name only', () => {
    const root = tmp();
    expect(py(['apply', 'reset', 'oom', '--root', root]).code).toBe(0);
    expect(applied(root)).toEqual([
      '/usr/bin/systemctl reset-failed pmux-log-oom.socket',
      '/usr/bin/systemctl start pmux-log-oom.socket',
    ]);
    expect(py(['plan', 'reset', 'auth']).err).toContain("unknown name 'auth'");
    expect(py(['plan', 'reset']).err).toContain('reset takes one name and nothing else');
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

  it('a flood meets the trigger limit at read 21, and after the reset step the name reads again', async () => {
    const dir = await fakeHost(['kernel'], { burst: 20 });
    const flood = await pyAsync(['flood', 'kernel', '--sock-dir', dir, '--timeout', '5']);
    expect(flood.code, flood.out).toBe(0);
    expect(flood.out).toContain('RESULT PASS refused_at=21');
    expect(flood.out).toContain('confirm: systemctl show -p Result pmux-log-kernel.socket');
    expect(fs.existsSync(path.join(dir, 'kernel.sock'))).toBe(false);

    // The reset step (`apply reset kernel`: reset-failed, then start) makes the socket listen again.
    await fakeUnit(dir, 'kernel', { burst: 20 });
    const read = await pyAsync(['probe', '--sock-dir', dir, '--timeout', '5']);
    expect(read.out).toContain('ok   kernel: 2 lines; input ignored');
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

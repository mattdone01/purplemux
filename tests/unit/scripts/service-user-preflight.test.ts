import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The service-user preflight reads a described host (--fixture): a test runner cannot give files to root, so each
// path carries its owner, group, mode and ACL in a manifest. The checker runs as root does it: python3 -I -S.

const SCRIPT = path.resolve(__dirname, '../../../scripts/service-user/preflight.py');
const AGENT = 1000;

interface Entry {
  kind?: 'dir' | 'file' | 'link' | 'socket';
  uid?: number;
  gid?: number;
  mode?: string;
  acl?: [string, number, number][];
  target?: string;
  content?: string;
}
interface Reply {
  rc?: number;
  out?: string;
  timeout?: boolean;
}

class FakeHost {
  paths: Record<string, Entry> = {};
  commands: Record<string, Reply> = {};
  self: string[] = [];

  constructor() {
    this.paths['/'] = { kind: 'dir', uid: 0, gid: 0, mode: '0755' };
  }

  private put(p: string, entry: Entry): this {
    const parts = p.split('/').filter(Boolean);
    for (let i = 1; i < parts.length; i += 1) {
      const parent = `/${parts.slice(0, i).join('/')}`;
      if (!this.paths[parent]) this.paths[parent] = { kind: 'dir', uid: 0, gid: 0, mode: '0755' };
    }
    this.paths[p] = entry;
    return this;
  }

  dir(p: string, o: Entry = {}): this {
    return this.put(p, { kind: 'dir', uid: 0, gid: 0, mode: '0755', ...o });
  }

  file(p: string, content = '', o: Entry = {}): this {
    return this.put(p, { kind: 'file', uid: 0, gid: 0, mode: '0644', content, ...o });
  }

  link(p: string, target: string): this {
    return this.put(p, { kind: 'link', uid: 0, gid: 0, mode: '0777', target });
  }

  socket(p: string, o: Entry = {}): this {
    return this.put(p, { kind: 'socket', uid: 0, gid: 0, mode: '0600', ...o });
  }

  cmd(key: string, out: string, rc = 0): this {
    this.commands[key] = { rc, out };
    return this;
  }
}

/** A host where nothing is open: root owns every system path, the agent owns its home. */
function baseHost(): FakeHost {
  const h = new FakeHost();
  h.dir('/tmp', { mode: '1777' });
  h.dir('/home/mdone', { uid: AGENT, gid: AGENT, mode: '0750' });
  for (const bin of ['getent', 'systemctl', 'docker', 'ss', 'python3']) h.file(`/usr/bin/${bin}`, '', { mode: '0755' });
  h.file('/opt/preflight/preflight.py');
  h.self = ['/usr/bin/python3', '/opt/preflight/preflight.py'];
  h.cmd('getent passwd mdone', 'mdone:x:1000:1000::/home/mdone:/bin/bash\n');
  h.cmd('getent group', 'root:x:0:\nadm:x:4:syslog\nmdone:x:1000:\nops:x:1500:mdone\nprev:x:990:\n');
  h.dir('/proc', { mode: '0555' });
  h.file('/proc/1/status', 'Name:\tinit\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n');
  // A live agent process holds gid 1600, which /etc/group does not give it.
  h.file('/proc/2001/status', 'Name:\tbash\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t1000 1500 1600\n');
  h.file('/proc/self/mountinfo', '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n');
  h.file('/proc/net/unix', UNIX_HEADER);
  h.file('/etc/hostname', 'host\n');
  h.file('/etc/shadow', '', { mode: '0640', gid: 42 });
  h.cmd('systemctl is-active docker.service', 'inactive\n', 3);
  h.cmd('systemctl is-enabled docker.socket', 'masked\n', 1);
  h.cmd('ss -xlp', 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n');
  return h;
}

const UNIX_HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path\n';

function unixLine(o: { flags?: string; type?: string; st?: string; inode: number; path?: string }): string {
  const { flags = '00010000', type = '0001', st = '01', inode, path: p = '' } = o;
  return `0000000000000000: 00000002 00000000 ${flags} ${type} ${st} ${inode}${p ? ` ${p}` : ''}\n`;
}

let tmp = '';
let seq = 0;
beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'preflight-'));
});
afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

interface Run {
  code: number | null;
  out: string;
  line: (check: string) => string;
  details: (check: string) => string[];
  result: string;
}

function run(h: FakeHost, ...args: string[]): Run {
  seq += 1;
  const manifest = path.join(tmp, `host-${seq}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ paths: h.paths, commands: h.commands, self: h.self }));
  const done = spawnSync('python3', ['-I', '-S', SCRIPT, '--fixture', manifest, '--agent-user', 'mdone', ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
  });
  const out = `${done.stdout}${done.stderr}`;
  const lines = out.split('\n');
  return {
    code: done.status,
    out,
    line: (check) => lines.find((l) => l.startsWith(`${check} `)) ?? '',
    details: (check) => lines.filter((l) => l.startsWith(`  ${check} `)),
    result: lines.find((l) => l.startsWith('RESULT ')) ?? '',
  };
}

describe('frame', () => {
  it('prints the header, one line per check and a RESULT line that names the fixture mode', () => {
    const r = run(baseHost(), '--only', 'PF5');
    expect(r.out.split('\n')[0]).toBe(
      'service-user preflight v1 mode=fixture agent=mdone uid=1000 ' +
        'gids=1000(mdone:live+primary),1500(ops:live+member),1600(?:live) gate=only:PF5',
    );
    expect(r.line('PF5')).toMatch(/^PF5 PASS root paths: expected .*; measured \d+ path\(s\) checked; 0 the agent controls/);
    expect(r.result).toBe('RESULT PASS gate=only:PF5 refused=- reported=- mode=fixture');
    expect(r.code).toBe(0);
  });

  it('refuses the default gate while a check of it is not built', () => {
    const r = run(baseHost());
    expect(r.line('PF3')).toBe('PF3 REFUSE not built: expected this check runs; measured not built in this version');
    expect(r.line('PF11')).toBe('');
    expect(r.result).toBe('RESULT REFUSE gate=PF1-PF10 refused=PF3,PF4,PF6,PF7,PF8,PF9,PF10 reported=- mode=fixture');
    expect(r.code).toBe(1);
  });

  it('runs only PF11 for the pf11 gate', () => {
    const r = run(baseHost(), '--gate', 'pf11');
    expect(r.line('PF11')).toMatch(/^PF11 REFUSE not built/);
    expect(r.result).toBe('RESULT REFUSE gate=PF11 refused=PF11 reported=- mode=fixture');
  });

  it('stops with exit 2 when its interpreter is not root\'s alone', () => {
    const h = baseHost();
    h.file('/usr/bin/python3', '', { mode: '0775', gid: 1500 });
    const r = run(h, '--only', 'PF5');
    expect(r.out).toContain('  SELF /usr/bin/python3: /usr/bin/python3 (0775 0:1500) gives the agent write');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF5 reason="the checker\'s own files are not root\'s alone" mode=fixture');
    expect(r.code).toBe(2);
  });

  it('tests the binaries it ran before it knew the gids again, with the live gids', () => {
    const h = baseHost();
    h.dir('/usr/bin', { mode: '0775', gid: 1600 });
    const r = run(h, '--only', 'PF5');
    expect(r.out).toContain('  SELF /usr/bin/getent: /usr/bin (0775 0:1600) gives the agent write, so the agent can replace getent');
    expect(r.code).toBe(2);
  });

  it('stops with exit 2 when the agent user is unknown', () => {
    const h = baseHost();
    h.cmd('getent passwd mdone', '', 2);
    const r = run(h, '--only', 'PF5');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF5 reason="the agent user could not be read: getent passwd mdone: no such user" mode=fixture');
    expect(r.code).toBe(2);
  });

  it('will not run a command binary the agent can change, and refuses that check', () => {
    const h = baseHost();
    h.file('/usr/bin/systemctl', '', { mode: '0755', uid: AGENT });
    const r = run(h, '--only', 'PF1');
    expect(r.line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured will not run /usr/bin/systemctl: ' +
        '/usr/bin/systemctl (0755 1000:0) is owned by the agent',
    );
    expect(r.code).toBe(1);
  });

  it('refuses a check whose command gives no answer in time', () => {
    const h = baseHost();
    h.commands['systemctl is-active docker.service'] = { timeout: true };
    const r = run(h, '--only', 'PF1');
    expect(r.line('PF1')).toContain('could not measure');
    expect(r.line('PF1')).toContain('systemctl is-active docker.service: no answer in 60 s');
  });

  it('refuses an unknown check name in --only', () => {
    const r = run(baseHost(), '--only', 'PF99');
    expect(r.code).toBe(2);
    expect(r.out).toContain('unknown checks: PF99');
  });
});

describe('PF5: paths that root acts on', () => {
  function pf5(h: FakeHost): Run {
    return run(h, '--only', 'PF5');
  }

  it('passes a host with every source present and closed', () => {
    const h = baseHost();
    h.file('/etc/systemd/system/app.service', '[Service]\nExecStart=/usr/bin/app --conf /etc/app.conf\n');
    h.file('/etc/cron.d/rotate', 'SHELL=/bin/sh\n0 3 * * * root /usr/sbin/rotate\n');
    h.file('/etc/udev/rules.d/90-x.rules', 'ACTION=="add", RUN+="/usr/bin/app"\n');
    h.file('/etc/pam.d/sshd', 'session optional pam_exec.so /usr/bin/app\n');
    h.file('/etc/ld.so.conf.d/x.conf', '/usr/local/lib\n');
    h.file('/etc/apt/apt.conf.d/99x', 'DPkg::Post-Invoke {"/usr/bin/app";};\n');
    h.file('/etc/ssh/sshd_config', 'AuthorizedKeysCommand /usr/bin/app %u\n');
    h.file('/usr/bin/app', '', { mode: '0755' });
    h.dir('/usr/sbin').file('/usr/sbin/rotate', '', { mode: '0755' });
    h.dir('/usr/local/lib');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([]);
    expect(r.line('PF5')).toMatch(/^PF5 PASS/);
  });

  it('refuses a file under /etc that the agent can write by its mode', () => {
    const h = baseHost();
    h.file('/etc/profile.d/x.sh', '', { mode: '0666' });
    const r = pf5(h);
    expect(r.details('PF5')).toEqual(['  PF5 /etc/profile.d/x.sh (/etc): /etc/profile.d/x.sh (0666 0:0) gives the agent write']);
    expect(r.line('PF5')).toMatch(/^PF5 REFUSE root paths: .*; measured \d+ path\(s\) checked; 1 the agent controls/);
    expect(r.code).toBe(1);
  });

  it('refuses a directory under /etc writable by a gid only a live agent process holds', () => {
    const h = baseHost();
    h.dir('/etc/app', { mode: '0775', gid: 1600 });
    const r = pf5(h);
    expect(r.details('PF5')).toContain('  PF5 /etc/app (/etc): /etc/app (0775 0:1600) gives the agent write');
  });

  it('refuses a path under /etc that the agent owns', () => {
    const h = baseHost();
    h.dir('/etc/app', { mode: '0755', uid: AGENT });
    h.file('/etc/app/app.conf');
    const r = pf5(h);
    expect(r.details('PF5')).toContain('  PF5 /etc/app/app.conf (/etc): /etc/app (0755 1000:0) is owned by the agent');
  });

  it('reads POSIX ACLs: a named entry that writes refuses; the mask and a matching group entry take it away', () => {
    const h = baseHost();
    h.file('/etc/a.conf', '', { mode: '0664', acl: [['user_obj', 0, 6], ['user', AGENT, 6], ['group_obj', 0, 4], ['mask', 0, 6], ['other', 0, 4]] });
    h.file('/etc/b.conf', '', { mode: '0644', acl: [['user_obj', 0, 6], ['user', AGENT, 6], ['group_obj', 0, 4], ['mask', 0, 4], ['other', 0, 4]] });
    h.file('/etc/c.conf', '', { mode: '0664', acl: [['user_obj', 0, 6], ['group_obj', 0, 4], ['group', 1500, 6], ['mask', 0, 6], ['other', 0, 4]] });
    // A group entry that matches the agent and does not grant write denies it: `other` is not read.
    h.file('/etc/d.conf', '', { mode: '0666', acl: [['user_obj', 0, 6], ['group_obj', 0, 4], ['group', 1500, 4], ['mask', 0, 6], ['other', 0, 6]] });
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /etc/a.conf (/etc): /etc/a.conf (0664 0:0 with an ACL) gives the agent write',
      '  PF5 /etc/c.conf (/etc): /etc/c.conf (0664 0:0 with an ACL) gives the agent write',
    ]);
  });

  it('refuses a link under /etc that leads to a path the agent controls', () => {
    const h = baseHost();
    h.link('/etc/app.conf', '/home/mdone/app.conf');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /etc/app.conf (/etc): /etc/app.conf links to /home/mdone/app.conf: /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses a root unit line that names an agent path, and skips it for a service that runs as another user', () => {
    const asRoot = baseHost();
    asRoot.file('/etc/systemd/system/sync.service', '[Service]\nExecStart=/usr/bin/chown -R mdone /home/mdone/cache\n');
    expect(pf5(asRoot).details('PF5')).toEqual([
      '  PF5 /home/mdone/cache (ExecStart in /etc/systemd/system/sync.service): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);

    const asUser = baseHost();
    asUser.file('/etc/systemd/system/sync.service', '[Service]\nUser=svc\nExecStart=/usr/bin/tool /home/mdone/cache\n');
    const r = pf5(asUser);
    expect(r.details('PF5')).toEqual([]);
    expect(r.line('PF5')).toContain('skipped as not root: 1 unit line(s), 0 cron line(s)');

    const plus = baseHost();
    plus.file('/etc/systemd/system/sync.service', '[Service]\nUser=svc\nExecStartPre=+/home/mdone/prep\n');
    expect(pf5(plus).details('PF5')).toEqual([
      '  PF5 /home/mdone/prep (ExecStartPre in /etc/systemd/system/sync.service): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('takes the user from the loaded unit file and its drop-ins: an empty User= resets to root', () => {
    const h = baseHost();
    h.file('/lib/systemd/system/job.service', '[Service]\nUser=svc\nExecStart=/home/mdone/job\n');
    h.file('/etc/systemd/system/job.service.d/override.conf', '[Service]\nUser=\n');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/job (ExecStart in /lib/systemd/system/job.service): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);

    const shadow = baseHost();
    shadow.file('/lib/systemd/system/job.service', '[Service]\nUser=svc\nExecStart=/usr/bin/true\n');
    shadow.file('/etc/systemd/system/job.service', '[Service]\nExecStart=/home/mdone/job\n');
    expect(pf5(shadow).details('PF5')).toEqual([
      '  PF5 /home/mdone/job (ExecStart in /etc/systemd/system/job.service): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses a path unit and an environment file on agent paths', () => {
    const h = baseHost();
    h.file('/etc/systemd/system/watch.path', '[Path]\nPathChanged=/home/mdone/cache\n');
    h.file('/etc/systemd/system/app.service', '[Service]\nEnvironmentFile=-/home/mdone/app.env\nExecStart=/usr/bin/true\n');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/app.env (EnvironmentFile in /etc/systemd/system/app.service): /home/mdone (0750 1000:1000) is owned by the agent',
      '  PF5 /home/mdone/cache (PathChanged in /etc/systemd/system/watch.path): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('checks the directory before a run-time expansion, and the target of a redirection', () => {
    const h = baseHost();
    h.dir('/srv/jobs', { mode: '0775', gid: 1500 });
    h.file(
      '/etc/systemd/system/job@.service',
      '[Service]\nExecStart=/bin/sh -c "/usr/bin/true >>/srv/out.log 2>/srv/err.log"\nExecStartPost=/srv/jobs/%i/run $ARG\n',
    );
    h.file('/srv/out.log', '', { uid: AGENT });
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /srv/out.log (ExecStart in /etc/systemd/system/job@.service): /srv/out.log (0644 1000:0) is owned by the agent',
      '  PF5 /srv/jobs (ExecStartPost in /etc/systemd/system/job@.service): /srv/jobs (0775 0:1500) gives the agent write',
    ]);
  });

  it('resolves .. against the real directory after a link, not the text', () => {
    const h = baseHost();
    h.dir('/srv/real/bin');
    h.file('/srv/real/tool', '', { mode: '0755', uid: AGENT });
    h.link('/opt/app/bin', '/srv/real/bin');
    h.file('/opt/app/tool', '', { mode: '0755' });
    h.file('/etc/systemd/system/app.service', '[Service]\nExecStart=/opt/app/bin/../tool\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /opt/app/bin/../tool (ExecStart in /etc/systemd/system/app.service): /opt/app/bin links to /srv/real/bin: ' +
        '/srv/real/tool (0755 1000:0) is owned by the agent',
    ]);
  });

  it('honours the sticky bit, and refuses a path the agent can create', () => {
    const h = baseHost();
    h.dir('/srv/shared', { mode: '1777' });
    h.file('/srv/shared/root-tool', '', { mode: '0755' });
    h.file('/srv/shared/agent-tool', '', { mode: '0755', uid: AGENT });
    h.file(
      '/etc/systemd/system/app.service',
      '[Service]\nExecStart=/srv/shared/root-tool\nExecStartPost=/srv/shared/agent-tool\nExecStopPost=/srv/shared/missing\n',
    );
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /srv/shared/agent-tool (ExecStartPost in /etc/systemd/system/app.service): /srv/shared (1777 0:0) gives the agent write, so the agent can replace agent-tool',
      '  PF5 /srv/shared/missing (ExecStopPost in /etc/systemd/system/app.service): /srv/shared/missing is absent, and /srv/shared (1777 0:0) gives the agent write, so the agent can create it',
    ]);
  });

  it('stops at a directory the agent cannot search', () => {
    const h = baseHost();
    h.dir('/srv/locked', { mode: '0700' });
    h.dir('/srv/locked/open', { mode: '0777' });
    h.file('/etc/systemd/system/app.service', '[Service]\nExecStart=/srv/locked/open/tool\n');
    expect(pf5(h).details('PF5')).toEqual([]);
  });

  it('refuses a root cron line on an agent path, and skips a line for another user', () => {
    const h = baseHost();
    h.file('/etc/cron.d/jobs', '*/5 * * * * root /home/mdone/run.sh\n@daily svc /home/mdone/svc.sh\n');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/run.sh (a root cron line in /etc/cron.d/jobs): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    expect(r.line('PF5')).toContain('skipped as not root: 0 unit line(s), 1 cron line(s)');
  });

  it('refuses a udev program on an agent path', () => {
    const h = baseHost();
    h.file('/etc/udev/rules.d/99-usb.rules', 'ACTION=="add", RUN+="/home/mdone/hook.sh $kernel"\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/hook.sh (a udev program in /etc/udev/rules.d/99-usb.rules): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses a pam_exec program on an agent path', () => {
    const h = baseHost();
    h.file('/etc/pam.d/common-session', 'session optional pam_exec.so seteuid quiet /home/mdone/pam.sh\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/pam.sh (pam_exec in /etc/pam.d/common-session): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses a library directory in ld.so.conf.d that the agent controls', () => {
    const h = baseHost();
    h.file('/etc/ld.so.conf.d/app.conf', '# app libraries\n/opt/applib\n');
    h.dir('/opt/applib', { mode: '0775', gid: 1500 });
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /opt/applib (library directory in /etc/ld.so.conf.d/app.conf): /opt/applib (0775 0:1500) gives the agent write',
    ]);
  });

  it('refuses an apt hook command on an agent path', () => {
    const h = baseHost();
    h.file(
      '/etc/apt/apt.conf.d/50hooks',
      '// hooks\nAPT::Update::Pre-Invoke { "if [ -x /home/mdone/pre ]; then /home/mdone/pre; fi"; };\n' +
        'DPkg::Post-Invoke {"/usr/bin/true";};\n',
    );
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/pre (APT::Update::Pre-Invoke in /etc/apt/apt.conf.d/50hooks): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses an sshd AuthorizedKeysCommand on an agent path', () => {
    const h = baseHost();
    h.file('/etc/ssh/sshd_config.d/keys.conf', 'AuthorizedKeysCommand /home/mdone/keys %u\nAuthorizedKeysCommandUser nobody\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/keys (AuthorizedKeysCommand in /etc/ssh/sshd_config.d/keys.conf): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('passes the review tree as the design lays it out, and refuses a path in it that the agent can write', () => {
    const h = baseHost();
    h.dir('/var/lib/purplemux-review');
    h.file('/var/lib/purplemux-review/ledger', '', { mode: '0600' });
    h.dir('/var/lib/purplemux-review/jobs');
    h.dir('/var/lib/purplemux-review/jobs/7', { uid: 990, gid: 990, mode: '0700' });
    h.file('/var/lib/purplemux-review/jobs/7/verdict', '', { uid: 990, gid: 990, mode: '0666' });
    expect(pf5(h).details('PF5')).toEqual([]);

    h.file('/var/lib/purplemux-review/ledger', '', { mode: '0660', gid: 1500 });
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /var/lib/purplemux-review/ledger (/var/lib/purplemux-review): /var/lib/purplemux-review/ledger (0660 0:1500) gives the agent write',
    ]);
  });
});

describe('PF1: the root Docker daemon', () => {
  const ID_A = 'a'.repeat(64);
  const ID_B = 'b'.repeat(64);
  const IMAGE = `sha256:${'c'.repeat(64)}`;

  function pf1(h: FakeHost): Run {
    return run(h, '--only', 'PF1');
  }

  function stored(h: FakeHost, id: string, o: { name: string; running?: boolean; restart?: string; binds?: string[] }): void {
    const folder = `/srv/docker/engine/containers/${id}`;
    h.dir(folder, { mode: '0710' });
    h.file(`${folder}/config.v2.json`, JSON.stringify({
      Name: `/${o.name}`, Image: IMAGE, Config: { Image: 'app:1' }, State: { Running: o.running ?? false }, MountPoints: {},
    }), { mode: '0600' });
    h.file(`${folder}/hostconfig.json`, JSON.stringify({
      RestartPolicy: { Name: o.restart ?? 'no' }, Binds: o.binds ?? [],
    }), { mode: '0600' });
  }

  /** State M: the store is stopped, docker.socket is masked, the data root comes from daemon.json. */
  function stateM(): FakeHost {
    const h = baseHost();
    h.file('/etc/docker/daemon.json', '{"data-root": "/srv/docker/engine"}\n');
    h.dir('/srv/docker/engine', { mode: '0710' });
    h.dir('/srv/docker/engine/containers', { mode: '0710' });
    stored(h, ID_A, { name: 'old' });
    return h;
  }

  function live(h: FakeHost, items: object[]): FakeHost {
    h.cmd('systemctl is-active docker.service', 'active\n');
    const ids = items.map((_, i) => (i === 0 ? ID_A : ID_B));
    h.cmd('docker ps --all --quiet --no-trunc', ids.map((i) => `${i}\n`).join(''));
    h.cmd(`docker inspect ${ids.join(' ')}`, JSON.stringify(items));
    return h;
  }

  function item(o: { name: string; running?: boolean; restart?: string; host?: object; mounts?: object[] }): object {
    return {
      Name: `/${o.name}`, Image: IMAGE, Config: { Image: 'app:1' }, State: { Running: o.running ?? true },
      HostConfig: { RestartPolicy: { Name: o.restart ?? 'always' }, ...(o.host ?? {}) }, Mounts: o.mounts ?? [],
    };
  }

  it('passes state M: the store is read from its files, and docker.socket is masked', () => {
    const r = pf1(stateM());
    expect(r.line('PF1')).toMatch(
      /^PF1 PASS docker: expected .*; measured docker.service inactive; 1 container\(s\) read from \/srv\/docker\/engine\/containers; docker.socket masked; 0 finding\(s\)$/,
    );
    expect(r.out).not.toContain('docker ps');
  });

  it('refuses a stopped store whose docker.socket is not masked', () => {
    const h = stateM();
    h.cmd('systemctl is-enabled docker.socket', 'enabled\n');
    expect(pf1(h).details('PF1')).toEqual([
      '  PF1 the store /srv/docker/engine is stopped and docker.socket is enabled, not masked',
    ]);
  });

  it('refuses a stopped container with a restart policy that is not on the owner\'s list, and passes it once listed', () => {
    const h = stateM();
    stored(h, ID_B, { name: 'web', restart: 'unless-stopped' });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 web (app:1, ${IMAGE.slice(0, 19)}): restart policy unless-stopped, and not on the owner's list`,
    ]);

    h.file('/etc/purplemux/root-containers.allow', `# owner's list\nweb ${IMAGE}\n`, { mode: '0644' });
    expect(pf1(h).details('PF1')).toEqual([]);
  });

  it('counts an owner\'s list that the agent can change as empty', () => {
    const h = stateM();
    stored(h, ID_B, { name: 'web', restart: 'always' });
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE}\n`, { uid: AGENT });
    const found = pf1(h).details('PF1');
    expect(found[0]).toBe(
      '  PF1 /etc/purplemux/root-containers.allow is not root\'s alone (0644 1000:0; /etc/purplemux/root-containers.allow ' +
        '(0644 1000:0) is owned by the agent); it counts as empty',
    );
    expect(found[1]).toContain('web (app:1');
  });

  it('reads a running daemon with docker inspect and passes a listed, closed container', () => {
    const h = live(baseHost(), [item({ name: 'web' })]);
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE.slice(7)}\n`);
    const r = pf1(h);
    expect(r.line('PF1')).toMatch(/^PF1 PASS docker: .*; measured docker.service active; 1 container\(s\) read by docker inspect; 0 finding\(s\)$/);
  });

  it('refuses each unsafe setting of a running container', () => {
    const h = live(baseHost(), [
      item({
        name: 'bad',
        host: {
          Privileged: true, PidMode: 'host', UsernsMode: 'host', CapAdd: ['SYS_ADMIN', 'CAP_NET_RAW'],
          Devices: [{ PathOnHost: '/dev/kvm' }],
        },
        mounts: [
          { Type: 'bind', Source: '/run/docker.sock', Destination: '/run/docker.sock', RW: true },
          { Type: 'bind', Source: '/', Destination: '/host', RW: false },
          { Type: 'bind', Source: '/etc', Destination: '/x', RW: false },
          { Type: 'bind', Source: '/etc/app', Destination: '/y', RW: true },
          { Type: 'bind', Source: '/var/lib/purplemux/data', Destination: '/z', RW: false },
          { Type: 'bind', Source: '/etc/localtime', Destination: '/etc/localtime', RW: false },
        ],
      }),
    ]);
    h.dir('/etc/app');
    h.file('/etc/localtime');
    h.dir('/var/lib/purplemux/data', { mode: '0700' });
    const label = `bad (app:1, ${IMAGE.slice(0, 19)})`;
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: running, and not on the owner's list`,
      `  PF1 ${label}: privileged`,
      `  PF1 ${label}: PidMode=host`,
      `  PF1 ${label}: UsernsMode=host`,
      `  PF1 ${label}: adds capabilities SYS_ADMIN`,
      `  PF1 ${label}: maps 1 device(s)`,
      `  PF1 ${label}: mount /run/docker.sock -> /run/docker.sock (rw): a socket`,
      `  PF1 ${label}: mount / -> /host (ro): opens /etc, /root, /var/lib/purplemux`,
      `  PF1 ${label}: mount /etc -> /x (ro): opens /etc`,
      `  PF1 ${label}: mount /etc/app -> /y (rw): opens /etc/app`,
      `  PF1 ${label}: mount /var/lib/purplemux/data -> /z (ro): opens /var/lib/purplemux`,
    ]);
  });

  it('refuses a mount source the agent can write', () => {
    const h = live(baseHost(), [item({ name: 'web', mounts: [{ Type: 'bind', Source: '/home/mdone/data', Destination: '/data', RW: true }] })]);
    h.dir('/home/mdone/data', { uid: AGENT });
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE}\n`);
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 web (app:1, ${IMAGE.slice(0, 19)}): mount /home/mdone/data -> /data (rw): the agent can write it: ` +
        '/home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('refuses a mount the agent can reach and run files from without nosuid; nosuid passes it', () => {
    const h = stateM();
    h.dir('/srv/data');
    stored(h, ID_B, { name: 'job', binds: ['/srv/data:/data:rw'] });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 job (app:1, ${IMAGE.slice(0, 19)}): mount /srv/data -> /data (rw): the agent can reach and run files from it ` +
        'on a mount without nosuid (a setuid file there runs as root)',
    ]);

    h.file(
      '/proc/self/mountinfo',
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n30 22 8:2 / /srv rw,nosuid,nodev,relatime shared:2 - ext4 /dev/sda2 rw\n',
    );
    expect(pf1(h).details('PF1')).toEqual([]);
  });

  it('passes a volume under a data root the agent cannot search', () => {
    const h = stateM();
    h.dir('/srv/docker/engine/volumes/v/_data');
    const folder = `/srv/docker/engine/containers/${ID_B}`;
    h.dir(folder, { mode: '0710' });
    h.file(`${folder}/config.v2.json`, JSON.stringify({
      Name: '/db', Image: IMAGE, Config: { Image: 'db:1' }, State: { Running: false },
      MountPoints: { '/data': { Type: 'volume', Source: '/srv/docker/engine/volumes/v/_data', Destination: '/data', RW: true } },
    }));
    h.file(`${folder}/hostconfig.json`, JSON.stringify({ RestartPolicy: { Name: 'no' } }));
    expect(pf1(h).details('PF1')).toEqual([]);
  });

  it('refuses while docker.service changes state, and refuses a store it cannot read', () => {
    const moving = baseHost();
    moving.cmd('systemctl is-active docker.service', 'activating\n', 3);
    expect(pf1(moving).line('PF1')).toBe(
      'PF1 REFUSE docker: expected ' + pf1(moving).line('PF1').split('expected ')[1].split('; measured')[0] +
        '; measured docker.service is activating: run again when it settles',
    );

    const broken = stateM();
    broken.file(`/srv/docker/engine/containers/${ID_A}/hostconfig.json`, '{not json', { mode: '0600' });
    expect(pf1(broken).line('PF1')).toContain(`could not measure: expected every read answers; measured /srv/docker/engine/containers/${ID_A}: a file that is not JSON`);
  });
});

describe('PF2: unix sockets', () => {
  function pf2(h: FakeHost): Run {
    return run(h, '--only', 'PF2');
  }

  function sockets(h: FakeHost, lines: string[], ss = ''): FakeHost {
    h.file('/proc/net/unix', UNIX_HEADER + lines.join(''));
    h.cmd('ss -xlp', `Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n${ss}`);
    return h;
  }

  it('passes listed sockets and a socket the agent cannot connect to', () => {
    const h = sockets(baseHost(), [
      unixLine({ inode: 11, path: '/run/dbus/system_bus_socket' }),
      unixLine({ inode: 12, path: '/run/user/1000/bus' }),
      unixLine({ inode: 13, path: '/run/root-only.sock' }),
      unixLine({ flags: '00000000', st: '03', inode: 14 }),
      unixLine({ flags: '00000000', st: '03', inode: 15, path: '/run/client-bound.sock' }),
    ]);
    h.socket('/run/dbus/system_bus_socket', { mode: '0666' });
    h.socket('/run/root-only.sock', { mode: '0600' });
    h.socket('/run/client-bound.sock', { mode: '0666' });
    const r = pf2(h);
    expect(r.details('PF2')).toEqual([]);
    expect(r.line('PF2')).toMatch(/^PF2 PASS sockets: .*; measured 3 socket\(s\) that accept; 0 the agent can reach off the list$/);
  });

  it('refuses a socket off the list that the agent can connect to, and names its process', () => {
    const h = sockets(
      baseHost(),
      [unixLine({ inode: 21, path: '/run/app.sock' })],
      'u_str LISTEN 0 4096 /run/app.sock 21 * 0 users:(("appd",pid=77,fd=3))\n',
    );
    h.socket('/run/app.sock', { mode: '0660', gid: 1600 });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/app.sock [appd]: the agent can connect: /run/app.sock (0660 0:1600) gives the agent write',
    ]);
  });

  it('refuses through an ACL entry for a gid the agent holds', () => {
    const h = sockets(baseHost(), [unixLine({ type: '0005', inode: 22, path: '/run/seq.sock' })]);
    h.socket('/run/seq.sock', { mode: '0660', acl: [['user_obj', 0, 6], ['group_obj', 0, 0], ['group', 1500, 6], ['mask', 0, 6], ['other', 0, 0]] });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/seq.sock: the agent can connect: /run/seq.sock (0660 0:0 with an ACL) gives the agent write',
    ]);
  });

  it('reads a socket path that holds a space', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 27, path: '/run/my app/app.sock' })]);
    h.dir('/run/my app');
    h.socket('/run/my app/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/my app/app.sock: the agent can connect: /run/my app/app.sock (0666 0:0) gives the agent write',
    ]);
  });

  it('refuses every abstract socket while the reviewed list is empty', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 23, path: '@/tmp/.X11-unix/X0' })]);
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 @/tmp/.X11-unix/X0: an abstract socket that is not reviewed (any process can connect)',
    ]);
  });

  it('counts a named datagram socket in either state column as one that receives', () => {
    const h = sockets(baseHost(), [
      unixLine({ flags: '00000000', type: '0002', st: '03', inode: 24, path: '/run/log.sock' }),
      unixLine({ flags: '00000000', type: '0002', st: '01', inode: 25, path: '/run/systemd/journal/syslog' }),
    ]);
    h.socket('/run/log.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/log.sock: the agent can connect: /run/log.sock (0666 0:0) gives the agent write',
    ]);
  });

  it('passes an open socket in a directory the agent cannot search', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 26, path: '/run/private/app.sock' })]);
    h.dir('/run/private', { mode: '0700' });
    h.socket('/run/private/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([]);
  });

  it('refuses when the socket table cannot be read', () => {
    const h = baseHost();
    delete h.paths['/proc/net/unix'];
    expect(pf2(h).line('PF2')).toBe(
      'PF2 REFUSE could not measure: expected every read answers; measured /proc/net/unix is not there',
    );
  });
});

describe('the real host reader, on files this test makes (never a host check)', () => {
  // A driver imports the checker and calls the reader on a temporary tree; it runs no check.
  const DRIVER = String.raw`
import json, os, struct, sys
sys.dont_write_bytecode = True  # no __pycache__ in the repository tree
sys.path.insert(0, sys.argv[1])
import preflight as pf
base = sys.argv[2]
host = pf.RealHost()
os.makedirs(f'{base}/d')
with open(f'{base}/d/f', 'w') as fh:
    fh.write('text')
os.symlink('d/f', f'{base}/l')
os.mkfifo(f'{base}/fifo')
with open(f'{base}/big', 'w') as fh:
    fh.write('x' * 64)
out = {
    'kinds': [host.lstat(f'{base}/{n}').kind for n in ('d', 'd/f', 'l', 'fifo')],
    'absent': host.lstat(f'{base}/none'),
    'under_file': host.lstat(f'{base}/d/f/x'),
    'read': host.read(f'{base}/d/f'),
    'read_link': host.read(f'{base}/l'),
    'read_fifo': host.read(f'{base}/fifo'),
    'list': host.listdir(f'{base}/d'),
    'acl_none': host.acl(f'{base}/d/f'),
    'env': host.run('/bin/sh', 'sh', ['-c', 'echo "$PATH|$LC_ALL|$HOME"']).out.strip(),
    'rc': host.run('/bin/sh', 'sh', ['-c', 'exit 3']).rc,
    'self': any(p.endswith('preflight.py') for p in host.self_paths()),
}
pf.READ_LIMIT = 16
try:
    host.read(f'{base}/big')
    out['cap'] = 'read'
except pf.HostError as err:
    out['cap'] = str(err).replace(base, '<base>')
raw = struct.pack('<I', 2) + b''.join(struct.pack('<HHI', t, p, i) for t, p, i in
                                      [(1, 6, 0), (2, 6, 1000), (4, 4, 0), (0x10, 4, 0), (0x20, 4, 0)])
out['acl'] = list(pf.parse_acl_xattr(raw))
try:
    pf.parse_acl_xattr(struct.pack('<I', 1))
    out['bad_acl'] = 'parsed'
except pf.HostError as err:
    out['bad_acl'] = str(err)
print(json.dumps(out))
`;

  it('reads kinds, links and lists; never opens a fifo; caps a read; parses an ACL; runs with a clean environment', () => {
    const base = fs.mkdtempSync(path.join(tmp, 'real-'));
    const driver = path.join(tmp, 'driver.py');
    fs.writeFileSync(driver, DRIVER);
    const done = spawnSync('python3', ['-I', '-S', driver, path.dirname(SCRIPT), base], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nowhere', LC_ALL: 'en_US.UTF-8' },
      timeout: 20_000,
    });
    expect(done.stderr).toBe('');
    const out = JSON.parse(done.stdout);
    expect(out.kinds).toEqual(['dir', 'file', 'link', 'fifo']);
    expect(out.absent).toBeNull();
    expect(out.under_file).toBeNull();
    expect(out.read).toBe('text');
    expect(out.read_link).toBe('text');
    expect(out.read_fifo).toBeNull();
    expect(out.list).toEqual(['f']);
    expect(out.acl_none).toBeNull();
    expect(out.env).toBe('/usr/sbin:/usr/bin:/sbin:/bin|C|');
    expect(out.rc).toBe(3);
    expect(out.self).toBe(true);
    expect(out.cap).toBe('<base>/big is larger than 16 bytes');
    expect(out.acl).toEqual([6, [[1000, 6]], 4, [], 4, 4]);
    expect(out.bad_acl).toBe('an ACL that is not version 2');
  });
});

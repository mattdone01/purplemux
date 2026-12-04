import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// The service-user preflight reads a described host (--fixture): a test runner cannot give files to root, so each
// path carries its owner, group, mode and ACL in a manifest. The checker runs as root does it: python3 -I -S -B.

const SCRIPT = path.resolve(__dirname, '../../../scripts/service-user/preflight.py');
const AGENT = 1000;
const FLAGS = ['-I', '-S', '-B'];

interface Elf {
  interp?: string;
  needed?: string[];
  rpath?: string[];
  runpath?: string[];
}
interface Entry {
  kind?: 'dir' | 'file' | 'link' | 'socket' | 'char';
  uid?: number;
  gid?: number;
  mode?: string;
  acl?: [string, number, number][];
  target?: string;
  content?: string;
  dev?: number;
  error?: string;
  elf?: Elf;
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

  proc(pid: number, status: string, ns: { net?: string; user?: string } = {}): this {
    this.file(`/proc/${pid}/status`, status, { mode: '0444' });
    this.link(`/proc/${pid}/ns/net`, ns.net ?? HOST_NET);
    this.link(`/proc/${pid}/ns/user`, ns.user ?? HOST_USER);
    return this;
  }
}

const HOST_NET = 'net:[4026531840]';
const HOST_USER = 'user:[4026531837]';
const ROOT_STATUS = 'Name:\tinit\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\nCapEff:\t000001ffffffffff\n';

/** A host where nothing is open: root owns every system path, the agent owns its home. */
function baseHost(): FakeHost {
  const h = new FakeHost();
  h.dir('/tmp', { mode: '1777' });
  h.dir('/home/mdone', { uid: AGENT, gid: AGENT, mode: '0750' });
  for (const bin of ['getent', 'systemctl', 'ss', 'python3']) h.file(`/usr/bin/${bin}`, '', { mode: '0755' });
  h.file('/opt/preflight/preflight.py');
  h.self = ['/usr/bin/python3', '/opt/preflight/preflight.py'];
  h.cmd('getent passwd mdone', 'mdone:x:1000:1000::/home/mdone:/bin/bash\n');
  h.cmd('getent group', 'root:x:0:\nadm:x:4:syslog\nstaff:x:50:\nmdone:x:1000:\nops:x:1500:mdone\nprev:x:990:\n');
  h.dir('/proc', { mode: '0555' });
  h.proc(1, ROOT_STATUS);
  // A live agent process holds gid 1600, which the group database does not give it.
  h.proc(2001, 'Name:\tbash\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t1000 1500 1600\nCapEff:\t0000000000000000\n');
  h.file('/proc/self/mountinfo', '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n');
  h.file('/proc/sys/fs/protected_hardlinks', '1\n');
  h.file('/proc/net/unix', UNIX_HEADER);
  h.file('/etc/hostname', 'host\n');
  h.file('/etc/shadow', '', { mode: '0640', gid: 42 });
  h.cmd('systemctl is-active docker.service', 'inactive\n', 3);
  h.cmd('systemctl is-enabled docker.socket', 'masked\n', 1);
  h.cmd('ss -xlp', 'Netid State Recv-Q Send-Q Local Address:Port Peer Address:Port Process\n');
  return h;
}

const UNIX_HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path\n';

const KEY_BLOB = Buffer.from('a test key blob').toString('base64');
const KEY_SHA = crypto.createHash('sha256').update(Buffer.from(KEY_BLOB, 'base64')).digest('base64').replace(/=+$/, '');
const HELPER_RULE = '    (root) NOPASSWD: /usr/local/sbin/purplemux-deploy\n';

/** A host where every check holds: the base, plus what PF3, PF4 and PF6 to PF11 read. */
function fullHost(): FakeHost {
  const h = baseHost();
  for (const bin of ['tailscale', 'snap', 'id', 'node', 'git']) h.file(`/usr/bin/${bin}`, '', { mode: '0755' });
  h.file('/usr/bin/passwd', '', { mode: '4755' });
  h.file('/usr/bin/sudo', '', { mode: '4755' });
  h.file('/usr/bin/su', '', { mode: '4755' });
  // A second live process holds gid 4 (adm), which reads logs only.
  h.file('/proc/2002/status', 'Name:\tless\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t4\n');
  h.dir('/dev').file('/dev/null', '', { mode: '0666' });
  h.dir('/run/user/1000', { uid: AGENT, gid: AGENT, mode: '0700' });
  h.file('/var/log/syslog', '', { mode: '0640', gid: 4 });
  h.cmd('tailscale debug prefs', JSON.stringify({ ControlURL: 'https://control', OperatorUser: '', RunSSH: false }, null, 2));
  h.cmd('systemctl is-enabled lxd-installer.socket', 'not-found\n', 1);
  h.cmd('systemctl is-active snapd.service', 'active\n');
  h.cmd('snap list lxd', 'error: no matching snaps installed\n', 1);
  h.cmd('passwd -S mdone', 'mdone L 12/04/2026 0 99999 7 -1\n');
  h.cmd('passwd -S root', 'root P 12/04/2026 0 99999 7 -1\n');
  h.cmd(
    'sudo -l -U mdone',
    'Matching Defaults entries for mdone on host:\n    env_reset\n\nUser mdone may run the following commands on host:\n' + HELPER_RULE,
  );
  h.cmd('getent passwd root', 'root:x:0:0:root:/root:/bin/bash\n');
  h.cmd('getent passwd previewer', 'previewer:x:990:990::/var/lib/purplemux-review/home:/usr/sbin/nologin\n');
  h.cmd('id -G previewer', '990\n');
  h.cmd('sudo -l -U previewer', 'User previewer is not allowed to run sudo on host.\n');
  h.file('/usr/share/polkit-1/actions/org.example.policy', POLICY('org.example.manage', 'auth_admin', 'auth_admin', 'auth_admin_keep'));
  h.file(
    '/usr/share/polkit-1/rules.d/50-default.rules',
    '// root only\npolkit.addRule(function(action, subject) {\n  if (subject.user == "root") { return polkit.Result.YES; }\n});\n' +
      'polkit.addAdminRule(function(action, subject) { return ["unix-group:sudo"]; });\n',
  );
  h.file('/var/lib/dpkg/info/passwd.list', '/.\n/usr/bin/passwd\n/bin/su\n');
  h.file('/var/lib/dpkg/info/sudo.list', '/usr/bin/sudo\n');
  h.file('/var/lib/dpkg/diversions', '');
  h.dir('/root', { mode: '0700' });
  h.file('/root/.ssh/authorized_keys', `ssh-ed25519 ${KEY_BLOB} owner@device\n`, { mode: '0600' });
  h.file('/etc/sudoers.d/README', '# a comment\n#includedir /etc/sudoers.d\n', { mode: '0440' });
  h.file('/etc/sudoers.d/20-deploy', 'mdone ALL=(root) NOPASSWD: /usr/local/sbin/purplemux-deploy\n', { mode: '0440' });
  h.file('/boot/grub/grub.cfg', GRUB_CFG, { mode: '0600' });
  h.file('/etc/purplemux/previewer.paths', '# the review job\n/usr/bin/node\n/usr/bin/git\n');
  h.file('/etc/environment', 'PATH="/usr/local/bin:/usr/bin:/bin"\n');
  return h;
}

function POLICY(id: string, any: string, inactive: string, active: string): string {
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE policyconfig PUBLIC "-//freedesktop//DTD PolicyKit Policy Configuration 1.0//EN" ' +
    '"http://www.freedesktop.org/standards/PolicyKit/1/policyconfig.dtd">\n<policyconfig>\n' +
    `  <action id="${id}"><description>x</description><defaults><allow_any>${any}</allow_any>` +
    `<allow_inactive>${inactive}</allow_inactive><allow_active>${active}</allow_active></defaults></action>\n</policyconfig>\n`
  );
}

const GRUB_CFG = [
  'set superusers="admin"',
  'password_pbkdf2 admin grub.pbkdf2.sha512.10000.HASHVALUE',
  "menuentry 'Ubuntu' --class ubuntu --class gnu-linux --class gnu --class os --unrestricted $menuentry_id_option 'gnulinux-simple' {",
  '}',
  "submenu 'Advanced options for Ubuntu' $menuentry_id_option 'gnulinux-advanced' {",
  "\tmenuentry 'Ubuntu, with Linux 7.0.0' --class ubuntu --class gnu-linux --class gnu --class os --unrestricted $menuentry_id_option 'x' {",
  '\t}',
  '}',
  "menuentry 'UEFI Firmware Settings' $menuentry_id_option 'uefi-firmware' {",
  '}',
  '',
].join('\n');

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
  notes: (check: string) => string[];
  result: string;
}

function runWith(flags: string[], h: FakeHost, ...args: string[]): Run {
  seq += 1;
  const manifest = path.join(tmp, `host-${seq}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ paths: h.paths, commands: h.commands, self: h.self }));
  const done = spawnSync('python3', [...flags, SCRIPT, '--fixture', manifest, '--agent-user', 'mdone', ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
  });
  const out = `${done.stdout}${done.stderr}`;
  const lines = out.split('\n');
  return {
    code: done.status,
    out,
    line: (check) => lines.find((l) => l.startsWith(`${check} `)) ?? '',
    details: (check) => lines.filter((l) => l.startsWith(`  ${check} `) && !l.startsWith(`  ${check} (info) `)),
    notes: (check) => lines.filter((l) => l.startsWith(`  ${check} (info) `)),
    result: lines.find((l) => l.startsWith('RESULT ')) ?? '',
  };
}

function run(h: FakeHost, ...args: string[]): Run {
  return runWith(FLAGS, h, ...args);
}

describe('frame', () => {
  it('prints the header, the identity line, one line per check and a RESULT line that names the fixture mode', () => {
    const r = run(baseHost(), '--only', 'PF2');
    expect(r.out.split('\n')[0]).toBe(
      'service-user preflight v1 mode=fixture agent=mdone uid=1000 ' +
        'gids=1000(mdone:live+primary),1500(ops:live+member),1600(?:live) gate=only:PF2',
    );
    expect(r.line('ID')).toBe(
      'ID PASS identity: expected the agent is a user other than root, and no live agent process in the host user ' +
        'namespace holds a capability (CapEff, CapPrm or CapAmb); measured uid 1000; 1 live process(es); ' +
        'subordinate uids none; subordinate gids none; 0 process(es) with a capability',
    );
    expect(r.line('PF2')).toMatch(/^PF2 PASS sockets: expected .*; measured 0 socket\(s\) that accept; 0 finding\(s\)$/);
    expect(r.result).toBe('RESULT PASS gate=only:PF2 refused=- reported=- mode=fixture');
    expect(r.code).toBe(0);
  });

  it('refuses the default gate only for PF5, which is not built; every other check holds, and PF9 reports', () => {
    const r = run(fullHost());
    for (const check of ['PF1', 'PF2', 'PF3', 'PF4', 'PF6', 'PF7', 'PF8', 'PF10']) {
      expect(r.line(check), r.out).toMatch(new RegExp(`^${check} PASS `));
    }
    expect(r.line('PF5')).toMatch(/^PF5 REFUSE not built: expected .*; measured a partial scan, not a verdict \(review r1 findings 7 to 9 /);
    expect(r.line('PF9')).toMatch(/^PF9 REPORT /);
    expect(r.line('PF11')).toBe('');
    expect(r.result).toBe('RESULT REFUSE gate=PF1-PF10 refused=PF5 reported=PF9 mode=fixture');
    expect(r.code).toBe(1);
  });

  it('runs only PF11 for the pf11 gate', () => {
    const r = run(fullHost(), '--gate', 'pf11');
    expect(r.line('PF11')).toMatch(/^PF11 PASS previewer: /);
    expect(r.line('PF1')).toBe('');
    expect(r.result).toBe('RESULT PASS gate=PF11 refused=- reported=- mode=fixture');
  });

  it('refuses each check of the default gate that cannot measure', () => {
    const r = run(baseHost());
    expect(r.line('PF3')).toBe('PF3 PASS tailscale: expected no Tailscale operator user, and Tailscale SSH off; measured Tailscale is not installed');
    expect(r.line('PF7')).toBe(
      'PF7 REFUSE could not measure: expected every read answers; measured passwd is not at /usr/bin/passwd, /bin/passwd',
    );
    expect(r.result).toBe('RESULT REFUSE gate=PF1-PF10 refused=PF4,PF5,PF7,PF9,PF10 reported=- mode=fixture');
  });

  it('documents the invocation with -I -S -B, and stops with exit 2 without -B', () => {
    const header = fs.readFileSync(SCRIPT, 'utf8').split('"""')[1];
    expect(header).toContain('/usr/bin/python3 -I -S -B preflight.py --agent-user <name>');
    const r = runWith(['-I', '-S'], baseHost(), '--only', 'PF2');
    expect(r.result).toBe(
      'RESULT REFUSE gate=only:PF2 reason="run it as /usr/bin/python3 -I -S -B preflight.py ...: -B missing" mode=fixture',
    );
    expect(r.code).toBe(2);
  });

  it('stops with exit 2 before any command when its interpreter is not root\'s alone', () => {
    const h = baseHost();
    h.file('/usr/bin/python3', '', { mode: '0775', gid: 1500 });
    delete h.commands['getent passwd mdone'];
    const r = run(h, '--only', 'PF2');
    expect(r.out).toContain('  SELF /usr/bin/python3 (0775 0:1500) gives group write');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF2 reason="the checker\'s own files are not root\'s alone" mode=fixture');
    expect(r.code).toBe(2);
  });

  it('checks every mapped file, and refuses one that is gone', () => {
    const h = baseHost();
    h.file(
      '/proc/self/maps',
      '7f00-7f01 r-xp 00000000 08:01 123 /usr/lib/libpy.so\n7f02-7f03 r--p 00000000 08:01 124 /usr/lib/gone.so (deleted)\n' +
        '7f04-7f05 rw-p 00000000 00:00 0 [heap]\n',
    );
    h.file('/usr/lib/libpy.so', '', { mode: '0664', gid: 1500 });
    const r = run(h, '--only', 'PF2');
    expect(r.out.split('\n').filter((l) => l.startsWith('  SELF '))).toEqual([
      '  SELF /usr/lib/gone.so (deleted): mapped from a file that is gone',
      '  SELF /usr/lib/libpy.so (0664 0:1500) gives group write',
    ]);
    expect(r.code).toBe(2);
  });

  it('refuses a command binary on a path with group write before it runs it', () => {
    const h = baseHost();
    delete h.paths['/usr/bin/getent'];
    h.dir('/bin', { mode: '0775', gid: 1600 }).file('/bin/getent', '', { mode: '0755' });
    const r = run(h, '--only', 'PF2');
    expect(r.result).toBe(
      'RESULT REFUSE gate=only:PF2 reason="the agent user could not be read: will not run /bin/getent: ' +
        '/bin (0775 0:1600) gives group write" mode=fixture',
    );
    expect(r.code).toBe(2);
  });

  it('refuses a command whose loader route another user can change: preload, cache, ld.so.conf and NSS modules', () => {
    const cases: [string, (h: FakeHost) => void, string][] = [
      [
        'preload',
        (h) => h.file('/etc/ld.so.preload', '/home/mdone/hook.so\n').file('/home/mdone/hook.so', '', { uid: AGENT }),
        '/home/mdone/hook.so, which /etc/ld.so.preload names: /home/mdone (0750 1000:1000) is owned by uid 1000, not root',
      ],
      [
        'cache',
        (h) => h.file('/etc/ld.so.cache', 'glibc-ld.so.cache1.1\u0000libz.so.1\u0000/opt/lib/libz.so.1\u0000').dir('/opt/lib', { mode: '0775', gid: 1500 }),
        '/opt/lib/libz.so.1: /opt/lib (0775 0:1500) gives group write',
      ],
      [
        'conf',
        (h) => h.file('/etc/ld.so.conf', 'include /etc/ld.so.conf.d/*.conf\n').file('/etc/ld.so.conf.d/app.conf', '# app\n/opt/applib\n').dir('/opt/applib', { mode: '0757' }),
        '/opt/applib (0757 0:0) gives other write',
      ],
      [
        'nss',
        (h) => h.file('/etc/nsswitch.conf', 'passwd: files sss\ngroup: files [NOTFOUND=return] sss\nhosts: dns\n').file('/usr/lib/libnss_sss.so.2', '', { mode: '0666' }),
        '/usr/lib/libnss_sss.so.2, an NSS module: /usr/lib/libnss_sss.so.2 (0666 0:0) gives group write',
      ],
    ];
    for (const [name, change, why] of cases) {
      const h = baseHost();
      change(h);
      const r = run(h, '--only', 'PF2');
      expect(r.result, name).toBe(
        `RESULT REFUSE gate=only:PF2 reason="the agent user could not be read: will not run /usr/bin/getent: ${why}" mode=fixture`,
      );
      expect(r.code, name).toBe(2);
    }
  });

  it('refuses a command whose ELF objects another user can change: through RUNPATH and $ORIGIN, or a library that is not there', () => {
    const h = baseHost();
    h.file('/usr/bin/systemctl', '', { mode: '0755', elf: { interp: '/lib64/ld.so', needed: ['libshared.so', 'libc.so.6'], runpath: ['$ORIGIN/../lib/sd'] } });
    h.file('/lib64/ld.so', '', { mode: '0755' });
    h.file('/usr/lib/libc.so.6', '', { mode: '0755' });
    h.file('/usr/lib/sd/libshared.so', '', { mode: '0664', gid: 1500 });
    h.file('/usr/bin/ss', '', { mode: '0755', elf: { needed: ['libgone.so'] } });
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 9, path: '/run/root-only.sock' }));
    h.socket('/run/root-only.sock');
    const r = run(h, '--only', 'PF1,PF2');
    expect(r.line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured will not run /usr/bin/systemctl: ' +
        '/usr/lib/sd/libshared.so, which /usr/bin/systemctl loads: /usr/lib/sd/libshared.so (0664 0:1500) gives group write',
    );
    // ss only names the processes in the report: PF2 still decides from /proc/net/unix.
    expect(r.line('PF2')).toMatch(/^PF2 PASS/);
  });

  it('refuses a command whose RPATH or RUNPATH directory another user can change, with no library found there', () => {
    const h = baseHost();
    h.file('/usr/bin/systemctl', '', { mode: '0755', elf: { needed: ['libc.so.6'], rpath: ['/opt/rp'], runpath: ['$ORIGIN/../lib/rn'] } });
    h.file('/usr/lib/libc.so.6', '', { mode: '0755' });
    h.dir('/opt/rp', { mode: '0775', gid: 1500 });
    h.dir('/usr/lib/rn', { mode: '0755', uid: AGENT });
    const r = run(h, '--only', 'PF1');
    expect(r.line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured will not run /usr/bin/systemctl: /opt/rp, a ' +
        'library directory of /usr/bin/systemctl: /opt/rp (0775 0:1500) gives group write (and 1 more below)',
    );
    expect(r.details('PF1')).toEqual([
      '  PF1 /usr/lib/rn, a library directory of /usr/bin/systemctl: /usr/lib/rn (0755 1000:0) is owned by uid 1000, not root',
    ]);
  });

  it('stops with exit 2 when the agent user is unknown or is root', () => {
    const h = baseHost();
    h.cmd('getent passwd mdone', '', 2);
    const r = run(h, '--only', 'PF2');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF2 reason="the agent user could not be read: getent passwd mdone: no such user" mode=fixture');
    expect(r.code).toBe(2);

    const root = baseHost();
    root.cmd('getent passwd mdone', 'mdone:x:0:0::/root:/bin/bash\n');
    expect(run(root, '--only', 'PF2').result).toBe(
      'RESULT REFUSE gate=only:PF2 reason="the agent user could not be read: mdone has uid 0: the checks are about a user ' +
        'other than root" mode=fixture',
    );
  });

  it('will not run a command binary the agent owns, and refuses that check', () => {
    const h = baseHost();
    h.file('/usr/bin/systemctl', '', { mode: '0755', uid: AGENT });
    const r = run(h, '--only', 'PF1');
    expect(r.line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured will not run /usr/bin/systemctl: ' +
        '/usr/bin/systemctl (0755 1000:0) is owned by uid 1000, not root',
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

  it('refuses an unknown check name, and stops with exit 2 on an empty check list', () => {
    const r = run(baseHost(), '--only', 'PF99');
    expect(r.code).toBe(2);
    expect(r.out).toContain('unknown checks: PF99');

    const empty = run(baseHost(), '--only', ',');
    expect(empty.result).toBe('RESULT REFUSE gate=only: reason="no checks to run" mode=fixture');
    expect(empty.code).toBe(2);
  });

  it('refuses a check that hits a defect, and never prints a traceback', () => {
    const h = baseHost();
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 9, path: '/run/odd.sock' }));
    h.socket('/run/odd.sock', { mode: 'zz' });
    const r = run(h, '--only', 'PF2');
    expect(r.line('PF2')).toMatch(/^PF2 REFUSE could not measure: expected every read answers; measured internal error: ValueError: /);
    expect(r.out).not.toContain('Traceback');
    expect(r.code).toBe(1);
  });

  it('prints a control or bidi character in a path escaped', () => {
    const h = baseHost();
    const p = '/run/a\u202eb\u0007\\.sock';
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 9, path: p }));
    h.socket(p, { mode: '0666' });
    const r = run(h, '--only', 'PF2');
    expect(r.details('PF2')).toEqual([
      '  PF2 /run/a\\u202eb\\x07\\\\.sock: the agent can connect: /run/a\\u202eb\\x07\\\\.sock (0666 0:0) gives the agent write',
    ]);
    expect(r.out).not.toContain('\u202e');
    expect(r.out).not.toContain('\u0007');
  });

  it('refuses a path at or under an automount point, and does not enter it', () => {
    const h = baseHost();
    h.file(
      '/proc/self/mountinfo',
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n40 22 0:40 / /srv/auto rw,relatime shared:3 - autofs systemd-1 rw,fd=1\n',
    );
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 9, path: '/srv/auto/x.sock' }));
    h.socket('/srv/auto/x.sock', { mode: '0666' });
    expect(run(h, '--only', 'PF2').line('PF2')).toBe(
      'PF2 REFUSE could not measure: expected every read answers; measured /srv/auto is at or under the automount point ' +
        '/srv/auto, which the checker never enters',
    );
  });
});

describe('ID: the agent model', () => {
  it('refuses a live agent process with a capability in the host user namespace, not in a namespace of its own', () => {
    const h = baseHost();
    h.proc(2002, 'Name:\tping\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\nCapEff:\t0000000000002000\nCapPrm:\t0000000000002000\n');
    h.proc(2003, 'Name:\tsandbox\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\nCapEff:\t000001ffffffffff\n', {
      user: 'user:[4026532777]',
    });
    const r = run(h, '--only', 'PF2');
    expect(r.line('ID')).toMatch(/^ID REFUSE identity: .*; measured uid 1000; 3 live process\(es\); .*; 1 process\(es\) with a capability$/);
    expect(r.details('ID')).toEqual(['  ID pid 2002 (ping): CapEff=0000000000002000 CapPrm=0000000000002000']);
    expect(r.result).toBe('RESULT REFUSE gate=only:PF2 refused=ID reported=- mode=fixture');
    expect(r.code).toBe(1);
  });

  it('adds the groups gshadow lets the agent join, and its subordinate uid and gid ranges', () => {
    const h = baseHost();
    h.file('/etc/gshadow', 'root:*::\nstaff:$6$salt$hash::\nprev:!:mdone:\nadm:!::syslog\n', { mode: '0640', gid: 42 });
    h.file('/etc/subuid', 'svc:200000:65536\nmdone:100000:65536\n');
    h.file('/etc/subgid', '1000:300000:10\n');
    h.file('/etc/sub.conf', '', { uid: 100005 });
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 9, path: '/run/sub.sock' }));
    h.socket('/run/sub.sock', { mode: '0660', gid: 300004 });
    const r = run(h, '--only', 'PF2,PF5');
    expect(r.out.split('\n')[0]).toContain('gids=50(staff:gshadow),990(prev:gshadow),1000(mdone:live+primary)');
    expect(r.line('ID')).toContain('subordinate uids 100000-165535; subordinate gids 300000-300009;');
    expect(r.details('PF2')).toEqual(['  PF2 /run/sub.sock: the agent can connect: /run/sub.sock (0660 0:300004) gives the agent write']);
    expect(r.details('PF5')).toContain('  PF5 /etc/sub.conf (/etc): /etc/sub.conf (0644 100005:0) is owned by the agent');
  });
});

describe('PF5: paths that root acts on (a partial scan; not built)', () => {
  function pf5(h: FakeHost): Run {
    return run(h, '--only', 'PF5');
  }

  it('lists nothing on a host with every source present and closed, and still refuses as not built', () => {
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
    expect(r.line('PF5')).toMatch(/^PF5 REFUSE not built: .*; measured a partial scan, not a verdict \(.*\): \d+ path\(s\) checked; 0 the agent controls/);
    expect(r.code).toBe(1);
  });

  it('lists a file under /etc that the agent can write by its mode', () => {
    const h = baseHost();
    h.file('/etc/profile.d/x.sh', '', { mode: '0666' });
    const r = pf5(h);
    expect(r.details('PF5')).toEqual(['  PF5 /etc/profile.d/x.sh (/etc): /etc/profile.d/x.sh (0666 0:0) gives the agent write']);
    expect(r.line('PF5')).toMatch(/; 1 the agent controls/);
  });

  it('lists a directory under /etc writable by a gid only a live agent process holds', () => {
    const h = baseHost();
    h.dir('/etc/app', { mode: '0775', gid: 1600 });
    const r = pf5(h);
    expect(r.details('PF5')).toContain('  PF5 /etc/app (/etc): /etc/app (0775 0:1600) gives the agent write');
  });

  it('lists a path under /etc that the agent owns', () => {
    const h = baseHost();
    h.dir('/etc/app', { mode: '0755', uid: AGENT });
    h.file('/etc/app/app.conf');
    const r = pf5(h);
    expect(r.details('PF5')).toContain('  PF5 /etc/app/app.conf (/etc): /etc/app (0755 1000:0) is owned by the agent');
  });

  it('reads POSIX ACLs: a named entry that writes counts; the mask and a matching group entry take it away', () => {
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

  it('lists a link under /etc that leads to a path the agent controls', () => {
    const h = baseHost();
    h.link('/etc/app.conf', '/home/mdone/app.conf');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /etc/app.conf (/etc): /etc/app.conf links to /home/mdone/app.conf: /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('lists a root unit line that names an agent path, and skips it for a service that runs as another user', () => {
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

  it('lists a path unit and an environment file on agent paths', () => {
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
    // A `..` before the link must not fold the `..` after it: each one applies to the directory the walk is in.
    h.dir('/opt/sub');
    h.file('/etc/systemd/system/app2.service', '[Service]\nExecStart=/opt/sub/../app/bin/../tool\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /opt/app/bin/../tool (ExecStart in /etc/systemd/system/app.service): /opt/app/bin links to /srv/real/bin: ' +
        '/srv/real/tool (0755 1000:0) is owned by the agent',
      '  PF5 /opt/sub/../app/bin/../tool (ExecStart in /etc/systemd/system/app2.service): /opt/app/bin links to ' +
        '/srv/real/bin: /srv/real/tool (0755 1000:0) is owned by the agent',
    ]);
  });

  it('honours the sticky bit, and lists a path the agent can create', () => {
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

  it('keeps walking behind a directory the agent cannot search: an owned or writable path there still counts', () => {
    const h = baseHost();
    h.dir('/srv/locked', { mode: '0700' });
    h.dir('/srv/locked/open', { mode: '0777' });
    h.file('/srv/locked/mine', '', { uid: AGENT });
    h.file('/srv/locked/closed', '', { mode: '0644' });
    h.file('/etc/systemd/system/app.service', '[Service]\nExecStart=/srv/locked/open/tool\nExecStartPost=/srv/locked/mine\nExecStopPost=/srv/locked/closed\n');
    const behind = '(behind /srv/locked, which the agent cannot search: a bind mount, a hard link or an open descriptor still reaches it)';
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /srv/locked/open/tool (ExecStart in /etc/systemd/system/app.service): /srv/locked/open/tool is absent, and ' +
        `/srv/locked/open (0777 0:0) gives the agent write, so the agent can create it ${behind}`,
      `  PF5 /srv/locked/mine (ExecStartPost in /etc/systemd/system/app.service): /srv/locked/mine (0644 1000:0) is owned by the agent ${behind}`,
    ]);
  });

  it('lists a root cron line on an agent path, and skips a line for another user', () => {
    const h = baseHost();
    h.file('/etc/cron.d/jobs', '*/5 * * * * root /home/mdone/run.sh\n@daily svc /home/mdone/svc.sh\n');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/run.sh (a root cron line in /etc/cron.d/jobs): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    expect(r.line('PF5')).toContain('skipped as not root: 0 unit line(s), 1 cron line(s)');
  });

  it('lists a udev program on an agent path', () => {
    const h = baseHost();
    h.file('/etc/udev/rules.d/99-usb.rules', 'ACTION=="add", RUN+="/home/mdone/hook.sh $kernel"\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/hook.sh (a udev program in /etc/udev/rules.d/99-usb.rules): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('lists a pam_exec program on an agent path', () => {
    const h = baseHost();
    h.file('/etc/pam.d/common-session', 'session optional pam_exec.so seteuid quiet /home/mdone/pam.sh\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/pam.sh (pam_exec in /etc/pam.d/common-session): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('lists a library directory in ld.so.conf.d that the agent controls; once ld.so.conf includes it, no command runs', () => {
    const h = baseHost();
    h.file('/etc/ld.so.conf.d/app.conf', '# app libraries\n/opt/applib\n');
    h.dir('/opt/applib', { mode: '0775', gid: 1500 });
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /opt/applib (library directory in /etc/ld.so.conf.d/app.conf): /opt/applib (0775 0:1500) gives the agent write',
    ]);
    h.file('/etc/ld.so.conf', 'include /etc/ld.so.conf.d/*.conf\n');
    expect(pf5(h).result).toContain('will not run /usr/bin/getent: /opt/applib (0775 0:1500) gives group write');
  });

  it('lists an apt hook command on an agent path', () => {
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

  it('lists an sshd AuthorizedKeysCommand on an agent path', () => {
    const h = baseHost();
    h.file('/etc/ssh/sshd_config.d/keys.conf', 'AuthorizedKeysCommand /home/mdone/keys %u\nAuthorizedKeysCommandUser nobody\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/keys (AuthorizedKeysCommand in /etc/ssh/sshd_config.d/keys.conf): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
  });

  it('lists nothing in the review tree as the design lays it out, and a path in it that the agent can write', () => {
    const h = baseHost();
    h.dir('/var/lib/purplemux-review');
    h.file('/var/lib/purplemux-review/ledger', '', { mode: '0600' });
    h.dir('/var/lib/purplemux-review/jobs');
    h.dir('/var/lib/purplemux-review/jobs/7', { uid: 990, gid: 990, mode: '0700' });
    h.file('/var/lib/purplemux-review/jobs/7/verdict', '', { uid: 990, gid: 990, mode: '0644' });
    expect(pf5(h).details('PF5')).toEqual([]);

    h.file('/var/lib/purplemux-review/ledger', '', { mode: '0660', gid: 1500 });
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /var/lib/purplemux-review/ledger (/var/lib/purplemux-review): /var/lib/purplemux-review/ledger (0660 0:1500) gives the agent write',
    ]);
  });
});

describe('PF1: the root Docker daemon, from its files only', () => {
  const ID_A = 'a'.repeat(64);
  const ID_B = 'b'.repeat(64);
  const IMAGE = `sha256:${'c'.repeat(64)}`;
  const ROOT = '/srv/docker/engine';

  function pf1(h: FakeHost): Run {
    return run(h, '--only', 'PF1');
  }

  interface Stored {
    name: string;
    running?: boolean;
    restart?: string;
    binds?: string[];
    points?: Record<string, object>;
    host?: object;
    root?: string;
  }

  function stored(h: FakeHost, id: string, o: Stored): void {
    const folder = `${o.root ?? ROOT}/containers/${id}`;
    h.dir(folder, { mode: '0710' });
    h.file(`${folder}/config.v2.json`, JSON.stringify({
      Name: `/${o.name}`, Image: IMAGE, Config: { Image: 'app:1' }, State: { Running: o.running ?? false }, MountPoints: o.points ?? {},
    }), { mode: '0600' });
    h.file(`${folder}/hostconfig.json`, JSON.stringify({
      Privileged: false, PidMode: '', IpcMode: 'private', UTSMode: '', UsernsMode: '', CapAdd: null, Devices: [],
      RestartPolicy: { Name: o.restart ?? 'no' }, Binds: o.binds ?? null, ...(o.host ?? {}),
    }), { mode: '0600' });
  }

  /** State M: the store is stopped, docker.socket is masked, the data root comes from daemon.json. */
  function stateM(): FakeHost {
    const h = baseHost();
    h.file('/etc/docker/daemon.json', `{"data-root": "${ROOT}"}\n`);
    h.dir(ROOT, { mode: '0710' });
    h.dir(`${ROOT}/containers`, { mode: '0710' });
    stored(h, ID_A, { name: 'old' });
    return h;
  }

  function active(h: FakeHost): FakeHost {
    h.cmd('systemctl is-active docker.service', 'active\n');
    delete h.commands['systemctl is-enabled docker.socket'];
    return h;
  }

  const label = `web (app:1, ${IMAGE.slice(0, 19)})`;

  it('passes state M: the store is read from its files, docker.socket is masked, and no docker client runs', () => {
    const r = pf1(stateM());
    expect(r.line('PF1')).toMatch(
      /^PF1 PASS docker: expected .*; measured docker.service inactive; docker.socket masked; 0 API endpoint\(s\) named in 0 command line\(s\), 1 config file\(s\) and docker.socket; 1 container\(s\) read from disk under \/srv\/docker\/engine \(\/etc\/docker\/daemon.json data-root\) \(the files dockerd wrote; no docker client runs\); 0 finding\(s\)$/,
    );
  });

  it('refuses a daemon that is not active unless docker.socket is masked or not found, with or without a store', () => {
    const answers: [string, number, string | null][] = [
      ['enabled\n', 0, 'docker.service is inactive and docker.socket is enabled, not masked: a client call would start the daemon'],
      ['', 1, 'docker.service is inactive and docker.socket is (no answer), not masked: a client call would start the daemon'],
      ['not-found\n', 4, null],
      ['Failed to get unit file state for docker.socket: No such file or directory\n', 1, null],
    ];
    for (const [out, rc, finding] of answers) {
      const h = baseHost();
      h.cmd('systemctl is-enabled docker.socket', out, rc);
      expect(pf1(h).details('PF1'), out).toEqual(finding ? [`  PF1 ${finding}`] : []);
    }
  });

  it('refuses a dockerd process while docker.service is not active', () => {
    const h = stateM();
    h.proc(3001, 'Name:\tdockerd\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n');
    expect(pf1(h).details('PF1')).toEqual(['  PF1 pid 3001 (uid 0,0,0,0): a dockerd runs while docker.service is inactive']);
  });

  it('refuses a stopped container with a restart policy that is not on the owner\'s list, and passes it once its name and image ID are', () => {
    const h = stateM();
    stored(h, ID_B, { name: 'web', restart: 'unless-stopped' });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: restart policy unless-stopped, and its name and image ID are not on the owner's list`,
    ]);

    h.file('/etc/purplemux/root-containers.allow', `# owner's list\nweb ${IMAGE}\n`, { mode: '0644' });
    expect(pf1(h).details('PF1')).toEqual([]);
  });

  it('counts an owner\'s list that the agent can change, or that is a link, as empty', () => {
    const h = stateM();
    stored(h, ID_B, { name: 'web', restart: 'always' });
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE}\n`, { uid: AGENT });
    const found = pf1(h).details('PF1');
    expect(found[0]).toBe(
      '  PF1 /etc/purplemux/root-containers.allow is not a file of root\'s alone (file, 0644 1000:0; ' +
        '/etc/purplemux/root-containers.allow (0644 1000:0) is owned by the agent); it counts as empty',
    );
    expect(found[1]).toContain(`${label}: restart policy always`);

    h.file('/etc/purplemux/list', `web ${IMAGE}\n`);
    h.link('/etc/purplemux/root-containers.allow', '/etc/purplemux/list');
    expect(pf1(h).details('PF1')[0]).toBe(
      '  PF1 /etc/purplemux/root-containers.allow is not a file of root\'s alone (link, 0777 0:0); it counts as empty',
    );
  });

  it('reads an active daemon from its files too, and says that it read disk state', () => {
    const h = active(stateM());
    stored(h, ID_B, { name: 'web', running: true, restart: 'always' });
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE.slice(7)}\n`);
    const r = pf1(h);
    expect(r.line('PF1')).toMatch(
      /; measured docker.service active; 0 API endpoint\(s\) named in 0 command line\(s\), 1 config file\(s\) and docker.socket; 2 container\(s\) read from disk under .* \(the files dockerd last wrote; the daemon runs; no docker client runs\); 0 finding\(s\)$/,
    );
  });

  it('refuses each unsafe setting and each unsafe bind, judging a link source by where it leads', () => {
    const h = stateM();
    const bind = (source: string, rw: boolean): object => ({ Type: 'bind', Source: source, Destination: '/x', RW: rw });
    stored(h, ID_B, {
      name: 'web',
      host: { Privileged: true, PidMode: 'host', UsernsMode: 'host', CapAdd: ['SYS_ADMIN', 'CAP_NET_RAW'], Devices: [{ PathOnHost: '/dev/kvm' }] },
      points: {
        '/m1': bind('/run/docker.sock', true),
        '/m2': bind('/', false),
        '/m3': bind('/etc', false),
        '/m4': bind('/etc/app', true),
        '/m5': bind('/var/lib/purplemux/data', false),
        '/m6': bind('/etc/localtime', false),
        '/m7': bind('/srv/cfg', false),
      },
    });
    h.dir('/etc/app');
    h.file('/etc/localtime');
    h.dir('/var/lib/purplemux/data', { mode: '0700' });
    h.link('/srv/cfg', '/etc');
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: privileged`,
      `  PF1 ${label}: PidMode=host`,
      `  PF1 ${label}: UsernsMode=host`,
      `  PF1 ${label}: adds capabilities SYS_ADMIN`,
      `  PF1 ${label}: maps 1 device(s)`,
      `  PF1 ${label}: mount /run/docker.sock -> /x (rw): a socket`,
      `  PF1 ${label}: mount / -> /x (ro): opens /etc, /root, /var/lib/purplemux`,
      `  PF1 ${label}: mount /etc -> /x (ro): opens /etc`,
      `  PF1 ${label}: mount /etc/app -> /x (rw): opens /etc/app`,
      `  PF1 ${label}: mount /var/lib/purplemux/data -> /x (ro): opens /var/lib/purplemux`,
      `  PF1 ${label}: mount /srv/cfg -> /x (ro): opens /etc`,
    ]);
  });

  it('refuses a mount source the agent can write, from MountPoints and from Binds', () => {
    const h = stateM();
    h.dir('/home/mdone/data', { uid: AGENT });
    stored(h, ID_B, { name: 'web', binds: ['/home/mdone/data:/data:rw'] });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: mount /home/mdone/data -> /data (rw): the agent can write it: /home/mdone (0750 1000:1000) is owned by the agent`,
    ]);
  });

  it('refuses a mount the agent can reach and run files from without nosuid; the visible mount decides', () => {
    const h = stateM();
    h.dir('/srv/data');
    stored(h, ID_B, { name: 'web', binds: ['/srv/data:/data:ro'] });
    const finding = [
      `  PF1 ${label}: mount /srv/data -> /data (ro): the agent can reach and run files from it on a mount without nosuid (a setuid file there runs as root)`,
    ];
    expect(pf1(h).details('PF1')).toEqual(finding);

    const root = '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n';
    const nosuid = '30 22 8:2 / /srv rw,nosuid,nodev,relatime shared:2 - ext4 /dev/sda2 rw\n';
    const plain = '31 22 8:3 / /srv rw,relatime shared:4 - ext4 /dev/sda3 rw\n';
    h.file('/proc/self/mountinfo', root + nosuid);
    expect(pf1(h).details('PF1')).toEqual([]);
    // Two mounts at /srv: the later one is on top, and it carries no nosuid.
    h.file('/proc/self/mountinfo', root + nosuid + plain);
    expect(pf1(h).details('PF1')).toEqual(finding);
    h.file('/proc/self/mountinfo', root + plain + nosuid);
    expect(pf1(h).details('PF1')).toEqual([]);
  });

  it('judges each volume: a driver-options bind to an agent path refuses; another driver, a remote device or a missing volume cannot be judged', () => {
    const h = stateM();
    const volume = (name: string, driver = 'local'): object => ({ Type: 'volume', Name: name, Driver: driver, Destination: `/${name}`, RW: true });
    for (const name of ['plain', 'v', 'n']) h.dir(`${ROOT}/volumes/${name}/_data`);
    h.file(`${ROOT}/volumes/v/opts.json`, JSON.stringify({ MountType: 'none', MountOpts: 'bind', MountDevice: '/home/mdone/data' }), { mode: '0600' });
    h.file(`${ROOT}/volumes/n/opts.json`, JSON.stringify({ MountType: 'nfs', MountOpts: 'addr=10.0.0.1', MountDevice: ':/export' }), { mode: '0600' });
    h.dir('/home/mdone/data', { uid: AGENT });
    stored(h, ID_B, {
      name: 'web',
      points: { '/a': volume('plain'), '/b': volume('v'), '/c': volume('p', 'nfsplugin'), '/d': volume('n'), '/e': volume('gone') },
    });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: volume v device /home/mdone/data -> /v (rw): the agent can write it: /home/mdone (0750 1000:1000) is owned by the agent`,
      `  PF1 ${label}: volume p: driver nfsplugin, which the checker cannot judge`,
      `  PF1 ${label}: volume n: its driver options mount nfs :/export, which the checker cannot judge`,
      `  PF1 ${label}: volume gone: not in ${ROOT}/volumes, so the checker cannot judge it`,
    ]);
  });

  it('refuses while docker.service changes state', () => {
    const moving = baseHost();
    moving.cmd('systemctl is-active docker.service', 'activating\n', 3);
    expect(pf1(moving).line('PF1')).toMatch(/^PF1 REFUSE docker: expected .*; measured docker.service is activating: run again when it settles$/);
  });

  it('refuses a container it cannot judge from its files: a file missing or not JSON, a field missing, an entry that is not a directory', () => {
    const h = stateM();
    h.file(`${ROOT}/containers/${ID_A}/hostconfig.json`, '{not json', { mode: '0600' });
    stored(h, ID_B, { name: 'web' });
    delete h.paths[`${ROOT}/containers/${ID_B}/config.v2.json`];
    const c = 'c'.repeat(64);
    stored(h, c, { name: 'web' });
    h.file(`${ROOT}/containers/${c}/hostconfig.json`, JSON.stringify({ RestartPolicy: { Name: 'no' }, Binds: null }), { mode: '0600' });
    h.file(`${ROOT}/containers/stray`, 'x');
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${ROOT}/containers/${ID_A}: hostconfig.json is not JSON`,
      `  PF1 ${ROOT}/containers/${ID_B}: config.v2.json is missing`,
      `  PF1 ${ROOT}/containers/${c}: hostconfig.json has no Privileged, PidMode, IpcMode, UTSMode, UsernsMode, CapAdd, Devices field`,
      `  PF1 ${ROOT}/containers/stray: not a container directory`,
    ]);
  });

  it('refuses an API endpoint other than fd:// or unix://<path> in each place one can be named', () => {
    const h = active(stateM());
    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock\n');
    h.file('/lib/systemd/system/docker.socket', '[Socket]\nListenStream=/run/docker.sock\nSocketMode=0660\n');
    h.file('/etc/docker/daemon.json', `{"data-root": "${ROOT}", "hosts": ["unix:///var/run/docker.sock", "unix://"]}\n`);
    h.proc(3001, 'Name:\tdockerd\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\nCapEff:\t000001ffffffffff\n');
    h.file('/proc/3001/cmdline', '/usr/bin/dockerd\0-H\0fd://\0');
    expect(pf1(h).details('PF1')).toEqual([]);

    // The same host with a TCP endpoint in each of the four places.
    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd:// --host=tcp://127.0.0.1:2375\n');
    h.file('/proc/3001/cmdline', '/usr/bin/dockerd\0-Htcp://127.0.0.1:2378\0');
    h.file('/etc/docker/daemon.json', `{"data-root": "${ROOT}", "hosts": ["tcp://0.0.0.0:2377", "unix://relative.sock"]}\n`);
    h.file('/etc/systemd/system/docker.socket.d/tcp.conf', '[Socket]\nListenStream=2376\n');
    const why = 'only fd:// and unix://<path> pass, because any local user who reaches another endpoint is root';
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 docker.service ExecStart: the daemon serves its API at tcp://127.0.0.1:2375: ${why}`,
      `  PF1 /proc/3001/cmdline: the daemon serves its API at tcp://127.0.0.1:2378: ${why}`,
      `  PF1 /etc/docker/daemon.json hosts: the daemon serves its API at tcp://0.0.0.0:2377: ${why}`,
      `  PF1 /etc/docker/daemon.json hosts: the daemon serves its API at unix://relative.sock: ${why}`,
      `  PF1 docker.socket ListenStream: the daemon serves its API at 2376: ${why}`,
    ]);

    // An empty ListenStream= in a drop-in clears the unit file's port; a hosts field that is not a list refuses.
    h.file('/lib/systemd/system/docker.socket', '[Socket]\nListenStream=2376\n');
    h.file('/etc/systemd/system/docker.socket.d/tcp.conf', '[Socket]\nListenStream=\nListenStream=/run/docker.sock\n');
    expect(pf1(h).details('PF1')).not.toContain(`  PF1 docker.socket ListenStream: the daemon serves its API at 2376: ${why}`);
    h.file('/etc/systemd/system/docker.socket.d/tcp.conf', '[Socket]\nListenStream=/run/docker.sock\n');
    expect(pf1(h).details('PF1')).toContain(`  PF1 docker.socket ListenStream: the daemon serves its API at 2376: ${why}`);
    h.file('/etc/docker/daemon.json', '{"hosts": "tcp://0.0.0.0:2377"}\n');
    expect(pf1(h).line('PF1')).toBe('PF1 REFUSE could not measure: expected every read answers; measured /etc/docker/daemon.json hosts is not a list of text');
  });

  it('reads the config file that ExecStart names with --config-file, and not daemon.json', () => {
    const h = stateM();
    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json\n');
    h.file('/etc/docker/alt.json', '{"data-root": "/srv/dock3", "hosts": ["tcp://127.0.0.1:2375"]}\n');
    h.dir('/srv/dock3/containers', { mode: '0710' });
    const r = pf1(h);
    expect(r.line('PF1')).toContain('0 container(s) read from disk under /srv/dock3 (/etc/docker/alt.json data-root)');
    expect(r.line('PF1')).not.toContain('/srv/docker/engine');
    expect(r.details('PF1')).toEqual([
      '  PF1 /etc/docker/alt.json hosts: the daemon serves its API at tcp://127.0.0.1:2375: only fd:// and unix://<path> ' +
        'pass, because any local user who reaches another endpoint is root',
    ]);
  });

  it('refuses a plugin under a data root; the empty folders dockerd makes there pass', () => {
    const h = stateM();
    h.dir(`${ROOT}/plugins/tmp`, { mode: '0700' });
    h.dir(`${ROOT}/plugins/storage/blobs/tmp`, { mode: '0700' });
    expect(pf1(h).details('PF1')).toEqual([]);
    h.dir(`${ROOT}/plugins/${ID_B}`, { mode: '0700' });
    h.file(`${ROOT}/plugins/storage/blobs/sha256-x`, '', { mode: '0600' });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${ROOT}/plugins/${ID_B}: a Docker plugin, which this checker does not judge`,
      `  PF1 ${ROOT}/plugins/storage/blobs/sha256-x: a file under the plugin folders, so a plugin was installed`,
    ]);
  });

  it('counts a mount source behind a directory the agent cannot search as reachable once protected_hardlinks is 0', () => {
    const h = stateM();
    h.dir('/srv/locked', { mode: '0700' });
    h.dir('/srv/locked/data');
    stored(h, ID_B, { name: 'web', binds: ['/srv/locked/data:/data:ro'] });
    expect(pf1(h).details('PF1')).toEqual([]);
    h.file('/proc/sys/fs/protected_hardlinks', '0\n');
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${label}: mount /srv/locked/data -> /data (ro): the agent can reach and run files from it on a mount without nosuid (a setuid file there runs as root)`,
    ]);
  });

  it('reads every data root: the loaded unit\'s ExecStart (with its environment file) and daemon.json', () => {
    const h = stateM();
    h.file('/lib/systemd/system/docker.service', '[Service]\nEnvironmentFile=-/etc/default/docker\nExecStart=/usr/bin/dockerd -H fd:// $DOCKER_OPTS\n');
    h.file('/etc/default/docker', 'DOCKER_OPTS="--data-root /srv/dock2 --log-level warn"\n');
    h.dir('/srv/dock2/containers', { mode: '0710' });
    stored(h, ID_B, { name: 'web', restart: 'always', root: '/srv/dock2' });
    const r = pf1(h);
    expect(r.line('PF1')).toContain(
      '2 container(s) read from disk under /srv/dock2 (docker.service ExecStart), /srv/docker/engine (/etc/docker/daemon.json data-root)',
    );
    expect(r.details('PF1')).toEqual([`  PF1 ${label}: restart policy always, and its name and image ID are not on the owner's list`]);
  });

  it('reads daemon.json as it is: absent means the default root, graph counts, and a malformed file refuses', () => {
    const none = baseHost();
    expect(pf1(none).line('PF1')).toContain('0 container(s) read from disk under /var/lib/docker (the default)');

    const graph = baseHost();
    graph.file('/etc/docker/daemon.json', '{"graph": "/srv/old"}');
    expect(pf1(graph).line('PF1')).toContain('under /srv/old (/etc/docker/daemon.json graph)');

    const broken = baseHost();
    broken.file('/etc/docker/daemon.json', '{"data-root": ');
    expect(pf1(broken).line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured /etc/docker/daemon.json is not JSON',
    );
  });

  it('refuses a mount source with too many links', () => {
    const h = stateM();
    h.link('/srv/loop', '/srv/loop');
    stored(h, ID_B, { name: 'web', binds: ['/srv/loop:/data'] });
    expect(pf1(h).line('PF1')).toBe('PF1 REFUSE could not measure: expected every read answers; measured /srv/loop: too many links');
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

  it('passes listed sockets, the reviewed notify socket, the agent\'s own socket and one the agent cannot connect to', () => {
    const h = sockets(baseHost(), [
      unixLine({ inode: 11, path: '/run/dbus/system_bus_socket' }),
      unixLine({ inode: 12, path: '/run/user/1000/bus' }),
      unixLine({ inode: 13, path: '/run/root-only.sock' }),
      unixLine({ flags: '00000000', st: '03', inode: 14 }),
      unixLine({ flags: '00000000', st: '03', inode: 15, path: '/run/client-bound.sock' }),
      unixLine({ flags: '00000000', type: '0002', st: '01', inode: 16, path: '/run/systemd/notify' }),
    ]);
    h.socket('/run/dbus/system_bus_socket', { mode: '0666' });
    h.socket('/run/user/1000/bus', { mode: '0666', uid: AGENT });
    h.socket('/run/root-only.sock', { mode: '0600' });
    h.socket('/run/client-bound.sock', { mode: '0666' });
    h.socket('/run/systemd/notify', { mode: '0777' });
    const r = pf2(h);
    expect(r.details('PF2')).toEqual([]);
    expect(r.line('PF2')).toMatch(/^PF2 PASS sockets: .*; measured 4 socket\(s\) that accept; 0 finding\(s\)$/);
  });

  it('passes a socket in the agent\'s runtime directories only when the agent owns it, at its resolved path', () => {
    const h = sockets(baseHost(), [
      unixLine({ inode: 31, path: '/run/user/1000/root.sock' }),
      unixLine({ inode: 32, path: '/tmp/tmux-1000/default' }),
      unixLine({ inode: 33, path: '/tmp/tmux-1001/default' }),
    ]);
    h.socket('/run/user/1000/root.sock', { mode: '0666' });
    h.link('/tmp/tmux-1000', '/srv/elsewhere');
    h.socket('/srv/elsewhere/default', { mode: '0600', uid: AGENT });
    h.socket('/tmp/tmux-1001/default', { mode: '0600', uid: 1001 });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/user/1000/root.sock: the agent can connect: /run/user/1000/root.sock (0666 0:0) gives the agent write',
      '  PF2 /tmp/tmux-1000/default: the agent can connect: /srv/elsewhere/default (0600 1000:0) gives the agent write',
    ]);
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

  it('reads a socket path that holds a space, and refuses a relative path', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 27, path: '/run/my app/app.sock' }), unixLine({ inode: 28, path: 'rel.sock' })]);
    h.dir('/run/my app');
    h.socket('/run/my app/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/my app/app.sock: the agent can connect: /run/my app/app.sock (0666 0:0) gives the agent write',
      '  PF2 rel.sock: a relative path, so it cannot be checked',
    ]);
  });

  it('refuses every abstract socket: there is no reviewed list for them', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 23, path: '@/tmp/.X11-unix/X0' })]);
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 @/tmp/.X11-unix/X0: an abstract socket: any process in its network namespace can connect',
    ]);
    expect(fs.readFileSync(SCRIPT, 'utf8')).not.toContain('ABSTRACT_REVIEWED');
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

  it('refuses an open socket behind a directory the agent cannot search: a bind mount or a hard link reaches it', () => {
    const h = sockets(baseHost(), [unixLine({ inode: 26, path: '/run/private/app.sock' })]);
    h.dir('/run/private', { mode: '0700' });
    h.socket('/run/private/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/private/app.sock: the agent can connect: /run/private/app.sock (0666 0:0) gives the agent write ' +
        '(behind /run/private, which the agent cannot search: a bind mount, a hard link or an open descriptor still reaches it)',
    ]);
  });

  it('refuses while a process sits in a network namespace other than the host\'s', () => {
    const h = baseHost();
    h.proc(4001, 'Name:\tworker\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n', { net: 'net:[4026532999]' });
    expect(pf2(h).details('PF2')).toEqual([
      "  PF2 net:[4026532999] (pids 4001 worker): a network namespace other than the host's; its socket table is not read " +
        'in this version (not built)',
    ]);
  });

  it('refuses when the socket table cannot be read or does not parse, with a RESULT line', () => {
    const h = baseHost();
    delete h.paths['/proc/net/unix'];
    expect(pf2(h).line('PF2')).toBe(
      'PF2 REFUSE could not measure: expected every read answers; measured /proc/net/unix is not there',
    );

    const odd = sockets(baseHost(), ['0000000000000000: 00000002 00000000 zz 0001 01 9 /run/x.sock\n']);
    const r = pf2(odd);
    expect(r.line('PF2')).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/net/unix line 2 does not parse');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF2 refused=PF2 reported=- mode=fixture');
    expect(r.out).not.toContain('Traceback');

    // A line with too few columns, and an inode that is not a number, do not parse either: neither is skipped.
    for (const bad of ['0000000000000000: 00000002 00000000 00010000\n', '0000000000000000: 00000002 00000000 00010000 0001 01 x9 /run/x.sock\n']) {
      expect(pf2(sockets(baseHost(), [bad])).line('PF2')).toBe(
        'PF2 REFUSE could not measure: expected every read answers; measured /proc/net/unix line 2 does not parse',
      );
    }
  });
});

describe('the real host reader, on files this test makes (never a host check)', () => {
  // A driver imports the checker and calls the reader on a temporary tree; it runs no check.
  const DRIVER = String.raw`
import json, os, struct, sys
sys.path.insert(0, sys.argv[1])
import preflight as pf
base = sys.argv[2]
host = pf.RealHost()
os.makedirs(f'{base}/d')
with open(f'{base}/d/f', 'w') as fh:
    fh.write('text')
os.symlink('d/f', f'{base}/l')
os.symlink('d', f'{base}/ld')
os.mkfifo(f'{base}/fifo')
with open(f'{base}/big', 'w') as fh:
    fh.write('x' * 64)
with open(f'{base}/script', 'w') as fh:
    fh.write('#!/bin/sh -e\necho\n')

def elf64(path, interp, needed, runpath):
    strtab, offsets = b'\0', []
    for name in needed + [runpath]:
        offsets.append(len(strtab))
        strtab += name.encode() + b'\0'
    interp_b = interp.encode() + b'\0'
    interp_off = 64 + 56 * 3
    str_off = interp_off + len(interp_b)
    dyn_off = (str_off + len(strtab) + 7) // 8 * 8
    dyn = b''.join(struct.pack('<qQ', 1, o) for o in offsets[:-1]) + struct.pack('<qQ', 29, offsets[-1])
    dyn += struct.pack('<qQ', 5, str_off) + struct.pack('<qQ', 10, len(strtab)) + struct.pack('<qQ', 0, 0)
    total = dyn_off + len(dyn)
    head = struct.pack('<4sBBBBB7sHHIQQQIHHHHHH', b'\x7fELF', 2, 1, 1, 0, 0, b'\0' * 7, 3, 62, 1, 0, 64, 0, 0, 64, 56, 3, 0, 0, 0)
    ph = struct.pack('<IIQQQQQQ', 1, 5, 0, 0, 0, total, total, 4096)
    ph += struct.pack('<IIQQQQQQ', 3, 4, interp_off, interp_off, interp_off, len(interp_b), len(interp_b), 1)
    ph += struct.pack('<IIQQQQQQ', 2, 6, dyn_off, dyn_off, dyn_off, len(dyn), len(dyn), 8)
    data = head + ph + interp_b + strtab
    with open(path, 'wb') as fh:
        fh.write(data + b'\0' * (dyn_off - len(data)) + dyn)

elf64(f'{base}/obj', '/lib64/ld-test.so.2', ['libc.so.6', 'libx.so.1'], '$ORIGIN/../lib')
out = {
    'kinds': [host.lstat(f'{base}/{n}').kind for n in ('d', 'd/f', 'l', 'fifo')],
    'absent': host.lstat(f'{base}/none'),
    'under_file': host.lstat(f'{base}/d/f/x'),
    'through_link': host.lstat(f'{base}/ld/f').kind,
    'read': host.read(f'{base}/d/f'),
    'read_link': host.read(f'{base}/l'),
    'read_fifo': host.read(f'{base}/fifo'),
    'read_device': host.read('/dev/null'),
    'list': host.listdir(f'{base}/d'),
    'list_link': host.listdir(f'{base}/ld'),
    'acl_none': host.acl(f'{base}/d/f'),
    'nosuid': type(host.nosuid(base)).__name__,
    'elf': host.elf(f'{base}/obj'),
    'script': host.elf(f'{base}/script'),
    'text': host.elf(f'{base}/d/f'),
    'env': host.run('/bin/sh', 'sh', ['-c', 'echo "$PATH|$LC_ALL|$HOME"']).out.strip(),
    'rc': host.run('/bin/sh', 'sh', ['-c', 'exit 3']).rc,
    'self': any(p.endswith('preflight.py') for p in host.self_paths()),
    'mapped': any('.so' in p for p in host.self_paths()),
    'bytecode': sys.dont_write_bytecode,
}
pf.READ_LIMIT = 16
try:
    host.read(f'{base}/big')
    out['cap'] = 'read'
except pf.HostError as err:
    out['cap'] = str(err).replace(base, '<base>')
auto = pf.RealHost()
auto._automount = (f'{base}/d',)
try:
    auto.lstat(f'{base}/ld/f')
    out['auto'] = 'read'
except pf.HostError as err:
    out['auto'] = str(err).replace(base, '<base>')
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

  it('reads kinds, links and lists; never opens a fifo or a device; caps a read; parses ELF and ACL; refuses an automount path', () => {
    const base = fs.mkdtempSync(path.join(tmp, 'real-'));
    const driver = path.join(tmp, 'driver.py');
    fs.writeFileSync(driver, DRIVER);
    const done = spawnSync('python3', [...FLAGS, driver, path.dirname(SCRIPT), base], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: '/nowhere', LC_ALL: 'en_US.UTF-8' },
      timeout: 20_000,
    });
    expect(done.stderr).toBe('');
    const out = JSON.parse(done.stdout);
    expect(out.kinds).toEqual(['dir', 'file', 'link', 'fifo']);
    expect(out.absent).toBeNull();
    expect(out.under_file).toBeNull();
    expect(out.through_link).toBe('file');
    expect(out.read).toBe('text');
    expect(out.read_link).toBe('text');
    expect(out.read_fifo).toBeNull();
    expect(out.read_device).toBeNull();
    expect(out.list).toEqual(['f']);
    expect(out.list_link).toEqual(['f']);
    expect(out.acl_none).toBeNull();
    expect(out.nosuid).toBe('bool');
    expect(out.elf).toEqual(['/lib64/ld-test.so.2', ['libc.so.6', 'libx.so.1'], [], ['$ORIGIN/../lib']]);
    expect(out.script).toEqual(['/bin/sh', [], [], []]);
    expect(out.text).toBeNull();
    expect(out.env).toBe('/usr/sbin:/usr/bin:/sbin:/bin|C|');
    expect(out.rc).toBe(3);
    expect(out.self).toBe(true);
    expect(out.mapped).toBe(true);
    expect(out.bytecode).toBe(true);
    expect(out.cap).toBe('<base>/big is larger than 16 bytes');
    expect(out.auto).toBe('<base>/d is at or under the automount point <base>/d, which the checker never enters');
    expect(out.acl).toEqual([6, [[1000, 6]], 4, [], 4, 4]);
    expect(out.bad_acl).toBe('an ACL that is not version 2');
  });
});

describe('PF3: Tailscale', () => {
  it('passes with no operator and SSH off, and prints no other preference', () => {
    const h = fullHost();
    h.cmd(
      'tailscale debug prefs',
      'Warning: client version "1.2" != tailscaled server version "1.3"\n' +
        JSON.stringify({ OperatorUser: '', RunSSH: false, Persist: { PrivateNodeKey: 'privkey:not-printed' } }),
    );
    const r = run(h, '--only', 'PF3');
    expect(r.line('PF3')).toBe('PF3 PASS tailscale: expected no Tailscale operator user, and Tailscale SSH off; measured operator (none); SSH off');
    expect(r.out).not.toContain('not-printed');
  });

  it('refuses an operator user and Tailscale SSH', () => {
    const h = fullHost();
    h.cmd('tailscale debug prefs', JSON.stringify({ OperatorUser: 'mdone', RunSSH: true }));
    const r = run(h, '--only', 'PF3');
    expect(r.details('PF3')).toEqual([
      '  PF3 the operator user is mdone: it can change Tailscale settings',
      '  PF3 Tailscale SSH is on: its server runs as root',
    ]);
    expect(r.code).toBe(1);
  });

  it('refuses when the daemon socket is there but the command is not, or the daemon does not answer', () => {
    const noCli = baseHost();
    noCli.socket('/run/tailscale/tailscaled.sock', { mode: '0666' });
    expect(run(noCli, '--only', 'PF3').line('PF3')).toContain('measured /run/tailscale/tailscaled.sock is there, but the tailscale command is not');

    const down = fullHost();
    down.cmd('tailscale debug prefs', 'failed to connect to local tailscaled\n', 1);
    expect(run(down, '--only', 'PF3').line('PF3')).toContain('could not measure: expected every read answers; measured tailscale debug prefs: exit 1');
  });
});

describe('PF4: LXD', () => {
  it('refuses the installer unit, the snap and each socket', () => {
    const h = fullHost();
    h.cmd('systemctl is-enabled lxd-installer.socket', 'enabled\n');
    h.cmd('snap list lxd', 'Name  Version  Rev    Tracking     Publisher   Notes\nlxd   5.21.3   33110  5.21/stable  canonical  -\n');
    h.socket('/var/snap/lxd/common/lxd/unix.socket', { mode: '0660' });
    h.socket('/var/snap/lxd/common/lxd-user/unix.socket', { mode: '0666' });
    const r = run(h, '--only', 'PF4');
    expect(r.details('PF4')).toEqual([
      '  PF4 lxd-installer.socket is enabled',
      '  PF4 the lxd snap is installed',
      '  PF4 /var/snap/lxd/common/lxd/unix.socket is there',
      '  PF4 /var/snap/lxd/common/lxd-user/unix.socket is there',
    ]);
  });

  it('reads a stopped snapd from its files and never asks it', () => {
    const h = fullHost();
    h.cmd('systemctl is-active snapd.service', 'inactive\n', 3);
    delete h.commands['snap list lxd'];
    h.file('/var/lib/snapd/snaps/lxd_33110.snap', '');
    const r = run(h, '--only', 'PF4');
    expect(r.line('PF4')).toContain('measured lxd-installer.socket not-found; lxd snap installed (snapd inactive; files read)');
    expect(r.details('PF4')).toEqual(['  PF4 the lxd snap is installed']);

    delete h.paths['/var/lib/snapd/snaps/lxd_33110.snap'];
    expect(run(h, '--only', 'PF4').line('PF4')).toMatch(/^PF4 PASS lxd: .*lxd snap absent \(snapd inactive; files read\)$/);
  });

  it('reads the older systemctl answer for a missing unit as absent', () => {
    const h = fullHost();
    h.cmd('systemctl is-enabled lxd-installer.socket', 'Failed to get unit file state for lxd-installer.socket: No such file or directory\n', 1);
    expect(run(h, '--only', 'PF4').details('PF4')).toEqual([]);
  });
});

describe('PF6: what each live gid opens', () => {
  it('passes a gid that reads logs only, and lists each gid with what it opens', () => {
    const r = run(fullHost(), '--only', 'PF6');
    expect(r.line('PF6')).toMatch(/^PF6 PASS live gids: .*; measured 4 live gid\(s\); \d+ object\(s\) the agent reaches; 0 beyond a log read$/);
    expect(r.notes('PF6')).toContain('  PF6 (info) gid 4 (adm): 1 log read(s); 0 other');
    expect(r.notes('PF6')).toContain('  PF6 (info) gid 1600 (?): 0 log read(s); 0 other');
    expect(r.details('PF6')).toEqual([]);
  });

  it('refuses a gid that opens a device, a socket, a writable log, or a file only through a directory it opens', () => {
    const h = fullHost();
    h.file('/dev/kvm', '', { kind: 'char', mode: '0660', gid: 1600 });
    h.dir('/run/app', { mode: '0750', gid: 1600 });
    h.file('/run/app/state', '', { mode: '0644' });
    h.file('/var/log/app.log', '', { mode: '0660', gid: 4 });
    h.file('/etc/shared.conf', '', { mode: '0666' });
    h.file('/proc/net/unix', UNIX_HEADER + unixLine({ inode: 31, path: '/srv/sock/app.sock' }));
    h.socket('/srv/sock/app.sock', { mode: '0660', gid: 1500 });
    const r = run(h, '--only', 'PF6');
    expect(r.notes('PF6')).toEqual([
      '  PF6 (info) gid 4 (adm): 1 log read(s); 1 other',
      '  PF6 (info) gid 1000 (mdone): 0 log read(s); 0 other',
      '  PF6 (info) gid 1500 (ops): 0 log read(s); 1 other',
      '  PF6 (info) gid 1600 (?): 0 log read(s); 3 other',
    ]);
    expect(r.details('PF6')).toEqual([
      '  PF6 gid 4 (adm): /var/log/app.log (file, 0660 0:4): read+write',
      '  PF6 gid 1500 (ops): /srv/sock/app.sock (socket, 0660 0:1500): read+write',
      '  PF6 gid 1600 (?): /dev/kvm (char, 0660 0:1600): read+write',
      '  PF6 gid 1600 (?): /run/app (dir, 0750 0:1600): read',
      '  PF6 gid 1600 (?): /run/app/state (file, 0644 0:0): read',
    ]);
    expect(r.out).not.toContain('/etc/shared.conf');
  });
});

describe('PF7: password and sudo', () => {
  it('passes a locked password with only the helper rule', () => {
    const r = run(fullHost(), '--only', 'PF7');
    expect(r.line('PF7')).toMatch(/^PF7 PASS password and sudo: .*; measured password L; 1 sudo rule\(s\)$/);
  });

  it('refuses a usable password, another sudo rule and a timestamp record', () => {
    const h = fullHost();
    h.cmd('passwd -S mdone', 'mdone P 12/04/2026 0 99999 7 -1\n');
    h.cmd('sudo -l -U mdone', 'User mdone may run the following commands on host:\n    (ALL : ALL) ALL\n' + HELPER_RULE);
    h.link('/var/run', '/run');
    h.file('/run/sudo-rs/ts/1000', '', { mode: '0600' });
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 passwd -S mdone: P, not locked',
      '  PF7 a sudo rule: (ALL : ALL) ALL',
      '  PF7 /var/run/sudo-rs/ts/1000: a sudo timestamp record',
    ]);
  });

  it('passes no sudo rule at all, and refuses a sudo answer it cannot read', () => {
    const none = fullHost();
    none.cmd('sudo -l -U mdone', 'User mdone is not allowed to run sudo on host.\n');
    expect(run(none, '--only', 'PF7').line('PF7')).toContain('measured password L; 0 sudo rule(s)');

    const odd = fullHost();
    odd.cmd('sudo -l -U mdone', 'sudo: unable to resolve host\n', 1);
    expect(run(odd, '--only', 'PF7').line('PF7')).toContain('could not measure: expected every read answers; measured sudo -l -U mdone: exit 1');
  });
});

describe('PF8: polkit', () => {
  it('passes a rule for another user, an admin rule and an action that asks for a password', () => {
    const r = run(fullHost(), '--only', 'PF8');
    expect(r.line('PF8')).toMatch(/^PF8 PASS polkit: .*; measured 2 rule\(s\); 1 action\(s\); 0 unreviewed yes default\(s\)$/);
  });

  it('ends a rule at its own parenthesis: a parenthesis in a string does not join the next rule to it', () => {
    const h = fullHost();
    h.file(
      '/etc/polkit-1/rules.d/40-no.rules',
      'polkit.addRule(function(action, subject) {\n  if (subject.user == "mdone" && action.id.indexOf("(") == 0) { return polkit.Result.NO; }\n});\n' +
        'polkit.addRule(function(action, subject) {\n  if (subject.user == "root") { return polkit.Result.YES; }\n});\n',
    );
    const r = run(h, '--only', 'PF8');
    expect(r.details('PF8')).toEqual([]);
    expect(r.line('PF8')).toContain('measured 4 rule(s)');
  });

  it('refuses a yes for the agent\'s group, a yes for everyone, a local-authority yes, an unreviewed action and a file the agent can change', () => {
    const h = fullHost();
    h.file(
      '/etc/polkit-1/rules.d/60-ops.rules',
      'polkit.addRule(function(action, subject) {\n  if (subject.isInGroup("ops") && action.id.indexOf(")") == 0) {\n    return polkit.Result.YES;\n  }\n});\n',
    );
    h.file('/usr/share/polkit-1/rules.d/70-all.rules', 'polkit.addRule(function(action, subject) { if (subject.local) return polkit.Result.YES; });\n');
    h.file('/usr/share/polkit-1/rules.d/80-off.rules', '/* polkit.addRule(function(a, s) { return polkit.Result.YES; }); */\n');
    h.file('/var/lib/polkit-1/localauthority/50-local.d/x.pkla', '[mine]\nIdentity=unix-user:mdone\nAction=*\nResultAny=yes\n');
    h.file('/usr/share/polkit-1/actions/org.example.open.policy', POLICY('org.example.open', 'no', 'no', 'yes'));
    h.file('/usr/share/polkit-1/actions/org.example.policy', POLICY('org.example.manage', 'auth_admin', 'auth_admin', 'auth_admin_keep'), { gid: 1500, mode: '0664' });
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      '  PF8 /etc/polkit-1/rules.d/60-ops.rules: a rule returns YES and applies to the agent',
      '  PF8 /usr/share/polkit-1/rules.d/70-all.rules: a rule returns YES and applies to the agent',
      '  PF8 /var/lib/polkit-1/localauthority/50-local.d/x.pkla [mine]: ResultAny=yes for unix-user:mdone',
      '  PF8 org.example.open (org.example.open.policy): allow_active=yes, not reviewed',
      '  PF8 /usr/share/polkit-1/actions/org.example.policy: the agent can change it: /usr/share/polkit-1/actions/org.example.policy (0664 0:1500) gives the agent write',
    ]);
  });
});

describe('PF9: the owner\'s list', () => {
  it('reports files and keys and never refuses', () => {
    const h = fullHost();
    h.file('/usr/local/bin/tool', '', { mode: '2755' });
    h.dir('/mnt/disk', { dev: 7 });
    h.file('/mnt/disk/other', '', { mode: '4755', dev: 7 });
    h.dir('/home/admin', { uid: 1001, mode: '0750' });
    h.file('/home/admin/.ssh/authorized_keys', `from="10.0.0.1" ssh-ed25519 ${KEY_BLOB} c\n# old\n`, { uid: 1001, mode: '0600' });
    h.cmd('getent passwd admin', 'admin:x:1001:1001::/home/admin:/bin/bash\n');
    h.file('/etc/systemd/system/custom.service', '[Service]\nExecStart=/usr/local/bin/tool --serve\n');
    h.link('/etc/systemd/system/masked.service', '/dev/null');
    h.file('/dev/null', '', { kind: 'socket', mode: '0666' });
    h.file('/srv/locked', '', { error: 'Permission denied' });
    const r = run(h, '--only', 'PF9', '--admin-user', 'admin');
    expect(r.details('PF9')).toEqual([
      '  PF9 setuid or setgid, not from a package: /usr/local/bin/tool (2755 0:0)',
      '  PF9 not read: lstat /srv/locked: Permission denied',
      `  PF9 /root/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA}`,
      `  PF9 /home/admin/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA} with options`,
      '  PF9 /etc/sudoers.d/20-deploy: mdone ALL=(root) NOPASSWD: /usr/local/sbin/purplemux-deploy',
      '  PF9 /etc/sudoers.d/README: #includedir /etc/sudoers.d',
      '  PF9 unit custom.service, not from a package: /etc/systemd/system/custom.service: ExecStart=/usr/local/bin/tool --serve',
    ]);
    expect(r.line('PF9')).toMatch(/^PF9 REPORT report: .*measured 1 setuid or setgid file\(s\) not from a package; 1 path\(s\) not read;/);
    expect(r.result).toBe('RESULT PASS gate=only:PF9 refused=- reported=PF9 mode=fixture');
    expect(r.code).toBe(0);
  });

  it('refuses when it cannot read the package lists', () => {
    const h = fullHost();
    for (const p of Object.keys(h.paths)) if (p.startsWith('/var/lib/dpkg')) delete h.paths[p];
    expect(run(h, '--only', 'PF9').line('PF9')).toBe(
      'PF9 REFUSE could not measure: expected every read answers; measured /var/lib/dpkg/info is not there',
    );
  });
});

describe('PF10: boot and root passwords', () => {
  it('passes a GRUB password, no recovery entry and a root password, and prints no hash', () => {
    const r = run(fullHost(), '--only', 'PF10');
    expect(r.line('PF10')).toBe(
      'PF10 PASS boot and root: expected grub.cfg sets superusers and a password_pbkdf2 and has no recovery entry; ' +
        'root\'s password is set (P); measured superusers set; password_pbkdf2 set; 3 entries; root P',
    );
    expect(r.out).not.toContain('HASHVALUE');
  });

  it('refuses a missing GRUB password, a recovery entry and a locked root, and notes an entry that will stop a reboot', () => {
    const h = fullHost();
    h.file(
      '/boot/grub/grub.cfg',
      "menuentry 'Ubuntu' --class ubuntu --class gnu-linux {\n}\n" +
        "menuentry 'Ubuntu, with Linux 7.0.0 (recovery mode)' --class ubuntu --class gnu-linux {\n}\n",
      { mode: '0600' },
    );
    h.cmd('passwd -S root', 'root L 12/04/2026 0 99999 7 -1\n');
    const r = run(h, '--only', 'PF10');
    expect(r.details('PF10')).toEqual([
      '  PF10 no `set superusers` line',
      '  PF10 no password_pbkdf2 line',
      '  PF10 a recovery entry: Ubuntu, with Linux 7.0.0 (recovery mode)',
      '  PF10 passwd -S root: L, not a usable password (P)',
    ]);
    expect(r.notes('PF10')).toEqual([
      '  PF10 (info) Ubuntu: no --unrestricted, so an unattended reboot stops at the GRUB password',
      '  PF10 (info) Ubuntu, with Linux 7.0.0 (recovery mode): no --unrestricted, so an unattended reboot stops at the GRUB password',
    ]);
  });

  it('refuses when grub.cfg is not there', () => {
    const h = fullHost();
    delete h.paths['/boot/grub/grub.cfg'];
    expect(run(h, '--only', 'PF10').line('PF10')).toContain('could not measure: expected every read answers; measured /boot/grub/grub.cfg is not there');
  });
});

describe('PF11: the previewer user', () => {
  it('refuses an extra group, a sudo rule, a polkit rule, and paths the agent can change', () => {
    const h = fullHost();
    h.cmd('id -G previewer', '990 1500\n');
    h.cmd('sudo -l -U previewer', 'User previewer may run the following commands on host:\n    (root) /usr/bin/true\n');
    h.file('/etc/polkit-1/rules.d/10-prev.rules', 'polkit.addAdminRule(function(action, subject) { return ["unix-user:previewer"]; });\n');
    h.file('/etc/purplemux/previewer.paths', '/usr/bin/node\n/opt/model/bin/tool\n');
    h.dir('/opt/model/bin', { mode: '0775', gid: 1600 });
    h.file('/opt/model/bin/tool', '', { mode: '0755' });
    h.file('/etc/environment', 'PATH="/home/mdone/bin:/usr/bin"\n');
    const r = run(h, '--gate', 'pf11');
    expect(r.details('PF11')).toEqual([
      '  PF11 previewer is in group 1500 (ops)',
      '  PF11 a sudo rule: (root) /usr/bin/true',
      '  PF11 /etc/polkit-1/rules.d/10-prev.rules: a polkit admin rule applies',
      '  PF11 /opt/model/bin/tool: /opt/model/bin (0775 0:1600) gives the agent write, so the agent can replace tool',
      '  PF11 /home/mdone/bin: /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    expect(r.result).toBe('RESULT REFUSE gate=PF11 refused=PF11 reported=- mode=fixture');
  });

  it('refuses a path list that is missing or not root\'s alone', () => {
    const missing = fullHost();
    delete missing.paths['/etc/purplemux/previewer.paths'];
    expect(run(missing, '--gate', 'pf11').details('PF11')).toEqual([
      '  PF11 /etc/purplemux/previewer.paths is not there: the paths previewer runs cannot be checked',
    ]);

    const agents = fullHost();
    agents.file('/etc/purplemux/previewer.paths', '/usr/bin/node\n', { uid: AGENT });
    expect(run(agents, '--gate', 'pf11').details('PF11')[0]).toBe(
      '  PF11 /etc/purplemux/previewer.paths is not root\'s alone (0644 1000:0; /etc/purplemux/previewer.paths (0644 1000:0) ' +
        'is owned by the agent): the paths previewer runs cannot be checked',
    );
  });

  it('refuses when the previewer user does not exist', () => {
    const h = fullHost();
    h.cmd('getent passwd previewer', '', 2);
    expect(run(h, '--gate', 'pf11').line('PF11')).toContain('could not measure: expected every read answers; measured getent passwd previewer: no such user');
  });
});

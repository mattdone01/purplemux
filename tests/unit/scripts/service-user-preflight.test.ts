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
  caps?: string;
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

  proc(pid: number, status: string, ns: { net?: string; user?: string; mnt?: string; root?: string } = {}): this {
    this.file(`/proc/${pid}/status`, status, { mode: '0444' });
    this.link(`/proc/${pid}/ns/net`, ns.net ?? HOST_NET);
    this.link(`/proc/${pid}/ns/user`, ns.user ?? HOST_USER);
    this.link(`/proc/${pid}/ns/mnt`, ns.mnt ?? HOST_MNT);
    this.link(`/proc/${pid}/root`, ns.root ?? '/');
    return this;
  }

  /** A descriptor of process [pid] on socket [inode] (fd number = the inode). */
  hold(pid: number, inode: number): this {
    return this.link(`/proc/${pid}/fd/${inode}`, `socket:[${inode}]`);
  }

  /** The host's unix socket table (PID 1's network namespace); each socket is held by PID 1 unless [holders] names
   * other pids for its inode. */
  unix(lines: string[], holders: Record<number, number[]> = {}, table = '/proc/1/net/unix'): this {
    this.file(table, UNIX_HEADER + lines.join(''));
    for (const line of lines) {
      const inode = Number(line.trim().split(/\s+/)[6]);
      if (Number.isInteger(inode)) for (const pid of holders[inode] ?? [1]) this.hold(pid, inode);
    }
    return this;
  }
}

const HOST_NET = 'net:[4026531840]';
const HOST_USER = 'user:[4026531837]';
const HOST_MNT = 'mnt:[4026531841]';
const TAILSCALED = 'Name:\ttailscaled\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n';
const ROOT_STATUS = 'Name:\tinit\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\nCapEff:\t000001ffffffffff\n';

/** A host where nothing is open: root owns every system path, the agent owns its home. */
function baseHost(): FakeHost {
  const h = new FakeHost();
  h.dir('/tmp', { mode: '1777' });
  h.dir('/home/mdone', { uid: AGENT, gid: AGENT, mode: '0750' });
  for (const bin of ['getent', 'systemctl', 'python3']) h.file(`/usr/bin/${bin}`, '', { mode: '0755' });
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
  h.file('/proc/sys/kernel/core_pattern', 'core\n');
  h.file('/proc/1/net/unix', UNIX_HEADER);
  h.file('/proc/1/net/tcp', TCP_HEADER);
  h.file('/etc/hostname', 'host\n');
  h.file('/etc/shadow', '', { mode: '0640', gid: 42 });
  h.cmd('systemctl is-active docker.service', 'inactive\n', 3);
  h.cmd('systemctl is-enabled docker.socket', 'masked\n', 1);
  h.cmd('systemctl is-active tailscaled.service', 'inactive\n', 3);
  h.cmd('systemctl is-enabled tailscaled.service', 'not-found\n', 1);
  return h;
}

const UNIX_HEADER = 'Num       RefCount Protocol Flags    Type St Inode Path\n';
const TCP_HEADER =
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n';

const KEY_BLOB = Buffer.from('a test key blob').toString('base64');
const KEY_SHA = crypto.createHash('sha256').update(Buffer.from(KEY_BLOB, 'base64')).digest('base64').replace(/=+$/, '');
const HELPER_RULE = '    (root) NOPASSWD: /usr/local/sbin/purplemux-deploy\n';
/** The two stock rules files of polkitd 127-2ubuntu1.1 (resolute-updates), byte for byte: the md5 of each is in the
 * resolute pin that preflight.py carries (PF8, S8a-3), so the full host passes PF8 on the real pin. */
const STOCK_DEFAULT =
  '/* -*- mode: js; js-indent-level: 4; indent-tabs-mode: nil -*- */\n\n// DO NOT EDIT THIS FILE, it will be overwritten on update\n//\n' +
  '// Default rules for polkit\n//\n// See the polkit(8) man page for more information\n// about configuring polkit.\n\n' +
  'polkit.addAdminRule(function(action, subject) {\n    return ["unix-group:sudo"];\n});\n';
const STOCK_ADMIN = 'polkit.addAdminRule(function(action, subject) {\n    return ["unix-group:sudo", "unix-group:admin"];\n});\n';
const md5 = (text: string): string => crypto.createHash('md5').update(text).digest('hex');
/** The release file as Ubuntu 26.04 ships it (/etc/os-release links to it). */
const OS_RELEASE =
  'PRETTY_NAME="Ubuntu 26.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="26.04"\nVERSION="26.04.1 LTS (Resolute Raccoon)"\n' +
  'VERSION_CODENAME=resolute\nID=ubuntu\nID_LIKE=debian\nHOME_URL="https://www.ubuntu.com/"\nUBUNTU_CODENAME=resolute\nLOGO=ubuntu-logo\n';
const RELEASE = 'ubuntu 26.04 (resolute)';

/** The markers PF12 reads in the CLI's help (preflight.py TOKEN_FILE_MARKERS, oldest first), the newest one, and the
 * real CLI's help line that holds it (bin/cli.js): if the help changes, a marker is added for it. */
const TOKEN_FILE_MARKERS = [
  ...(/^TOKEN_FILE_MARKERS = \((.*)\)$/m.exec(fs.readFileSync(SCRIPT, 'utf8'))?.[1] ?? '').matchAll(/'([^']+)'/g),
].map((m) => m[1]);
const TOKEN_FILE_HELP = TOKEN_FILE_MARKERS[TOKEN_FILE_MARKERS.length - 1] ?? '';
const TOKEN_HELP_LINE =
  fs.readFileSync(path.resolve(__dirname, '../../../bin/cli.js'), 'utf8').split('\n').find((l) => TOKEN_FILE_HELP !== '' && l.includes(TOKEN_FILE_HELP)) ?? '';
const CLI_WITH_FLAG = `const HELP = \`\n${TOKEN_HELP_LINE}\n\`;\n`;
/** A CLI from before the flag: only the ledger commands take --token-file (release 55b6b72e2393). */
const CLI_WITHOUT_FLAG = 'const HELP = `\n  ledger emit -w WS --token-file FILE [--json @FILE|@-|JSON]\n`;\n';
const RELEASE_DIR = '/home/mdone/.purplemux/releases/0123456789ab';

/** The agent's CLI as the deploy links it: ~/.local/bin/purplemux -> releases/current/bin/purplemux.js, which loads
 * the cli.js beside it. */
function agentCli(h: FakeHost, cli: string | null): FakeHost {
  const own = { uid: AGENT, gid: AGENT };
  for (const d of ['/home/mdone/.local', '/home/mdone/.local/bin', '/home/mdone/.purplemux', '/home/mdone/.purplemux/releases', RELEASE_DIR, `${RELEASE_DIR}/bin`]) {
    h.dir(d, own);
  }
  h.link('/home/mdone/.local/bin/purplemux', '/home/mdone/.purplemux/releases/current/bin/purplemux.js');
  h.link('/home/mdone/.purplemux/releases/current', RELEASE_DIR);
  h.file(`${RELEASE_DIR}/bin/purplemux.js`, "require('./cli.js').run();\n", { ...own, mode: '0755' });
  if (cli !== null) h.file(`${RELEASE_DIR}/bin/cli.js`, cli, own);
  return h;
}

/** A host where every check holds: the base, plus what PF3, PF4 and PF6 to PF12 read. */
function fullHost(): FakeHost {
  const h = baseHost();
  for (const bin of ['tailscale', 'id', 'node', 'git']) h.file(`/usr/bin/${bin}`, '', { mode: '0755' });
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
  h.cmd('systemctl is-active tailscaled.service', 'active\n');
  h.cmd('systemctl is-enabled tailscaled.service', 'enabled\n');
  h.proc(500, TAILSCALED);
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
  h.file('/usr/lib/os-release', OS_RELEASE);
  h.link('/etc/os-release', '../usr/lib/os-release');
  h.file('/usr/share/polkit-1/rules.d/49-ubuntu-admin.rules', STOCK_ADMIN);
  h.file('/usr/share/polkit-1/rules.d/50-default.rules', STOCK_DEFAULT);
  h.file('/var/lib/dpkg/info/passwd.list', '/.\n/usr/bin/passwd\n/bin/su\n');
  h.file('/var/lib/dpkg/info/sudo.list', '/usr/bin/sudo\n/etc/sudoers\n');
  h.file(
    '/var/lib/dpkg/info/polkitd.list',
    '/usr/share/polkit-1\n/usr/share/polkit-1/rules.d\n/usr/share/polkit-1/rules.d/49-ubuntu-admin.rules\n/usr/share/polkit-1/rules.d/50-default.rules\n',
  );
  h.file('/var/lib/dpkg/diversions', '');
  agentCli(h, CLI_WITH_FLAG);
  h.dir('/home/mdone/.claude', { uid: AGENT, gid: AGENT, mode: '0700' });
  h.dir('/home/mdone/.claude/projects', { uid: AGENT, gid: AGENT, mode: '0700' });
  h.dir('/root', { mode: '0700' });
  h.file('/root/.ssh/authorized_keys', `ssh-ed25519 ${KEY_BLOB} owner@device\n`, { mode: '0600' });
  h.file('/etc/sudoers', 'Defaults secure_path="/usr/sbin:/usr/bin:/sbin:/bin"\nroot ALL=(ALL:ALL) ALL\n%sudo ALL=(ALL:ALL) ALL\n@includedir /etc/sudoers.d\n', { mode: '0440' });
  h.file('/etc/sudoers.d/README', '# a comment\n#includedir /etc/sudoers.d\n', { mode: '0440' });
  h.file('/etc/pam.d/common-auth', COMMON_AUTH);
  h.file('/etc/pam.d/sudo', '#%PAM-1.0\nsession required pam_env.so readenv=1\nsession required pam_limits.so\n@include common-auth\n@include common-account\n');
  h.file('/etc/pam.d/sudo-i', '#%PAM-1.0\n@include common-auth\n');
  h.file('/etc/pam.d/polkit-1', '#%PAM-1.0\n@include common-auth\n');
  h.cmd('getent passwd oadmin', 'oadmin:x:1001:1001::/home/oadmin:/bin/bash\n');
  h.cmd('passwd -S oadmin', 'oadmin P 12/04/2026 0 99999 7 -1\n');
  h.dir('/home/oadmin', { uid: 1001, gid: 1001, mode: '0750' });
  h.file('/home/oadmin/.ssh/authorized_keys', `ssh-ed25519 ${KEY_BLOB} owner@laptop\n`, { uid: 1001, gid: 1001, mode: '0600' });
  h.file('/etc/sudoers.d/20-deploy', 'mdone ALL=(root) NOPASSWD: /usr/local/sbin/purplemux-deploy\n', { mode: '0440' });
  h.file('/boot/grub/grub.cfg', GRUB_CFG, { mode: '0600' });
  h.file('/etc/purplemux/previewer.paths', '# the review job\n/usr/bin/node\n/usr/bin/git\n');
  h.file('/etc/environment', 'PATH="/usr/local/bin:/usr/bin:/bin"\n');
  userManager(h);
  return h;
}

/** The agent's user manager (PF13, S8a-4): linger on, and `systemd --user` of uid 1000 in the host's namespaces. */
function userManager(h: FakeHost, pid = 2396, ns: { mnt?: string } = {}): FakeHost {
  h.file('/var/lib/systemd/linger/mdone', '');
  h.proc(pid, 'Name:\tsystemd\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t1000\n', ns);
  h.file(`/proc/${pid}/cmdline`, '/usr/lib/systemd/systemd\0--user\0');
  return h;
}

const COMMON_AUTH =
  'auth\t[success=1 default=ignore]\tpam_unix.so nullok\nauth\trequisite\t\t\tpam_deny.so\nauth\trequired\t\t\tpam_permit.so\n' +
  'auth\toptional\t\t\tpam_cap.so\n';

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

/** Runs the checker with [setup] (Python statements on the module `preflight`) applied first: the reviewed lists
 * ship empty, and only a test fills one. Returns the finding lines of [check]. */
function runPatched(h: FakeHost, setup: string[], check: string, ...args: string[]): string[] {
  return runPatchedOut(h, setup, check, ...args).split('\n').filter((l) => l.startsWith(`  ${check} `));
}

/** As runPatched, but the whole output. */
function runPatchedOut(h: FakeHost, setup: string[], check: string, ...args: string[]): string {
  seq += 1;
  const manifest = path.join(tmp, `host-${seq}.json`);
  fs.writeFileSync(manifest, JSON.stringify({ paths: h.paths, commands: h.commands, self: h.self }));
  const driver = path.join(tmp, `driver-${seq}.py`);
  fs.writeFileSync(driver, ['import sys', 'sys.path.insert(0, sys.argv[1])', 'import preflight', ...setup, 'sys.exit(preflight.main(sys.argv[2:]))', ''].join('\n'));
  const done = spawnSync('python3', [...FLAGS, driver, path.dirname(SCRIPT), '--fixture', manifest, '--agent-user', 'mdone', '--only', check, ...args], {
    encoding: 'utf8',
    env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
  });
  return done.stdout;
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
    expect(r.line('PF2')).toMatch(/^PF2 PASS sockets: expected .*; measured 1 network namespace\(s\); 0 unix socket\(s\) that accept; 0 TCP listener\(s\); 0 finding\(s\)$/);
    expect(r.result).toBe('RESULT PASS gate=only:PF2 refused=- reported=- mode=fixture');
    expect(r.code).toBe(0);
  });

  it('passes the default gate (install: PF1-PF10, PF12 and PF13) when every check holds, and PF9 reports', () => {
    const r = run(fullHost(), '--admin-user', 'oadmin');
    for (const check of ['PF1', 'PF2', 'PF3', 'PF4', 'PF5', 'PF6', 'PF7', 'PF8', 'PF10', 'PF12', 'PF13']) {
      expect(r.line(check), r.out).toMatch(new RegExp(`^${check} PASS `));
    }
    expect(r.line('PF9')).toMatch(/^PF9 REPORT /);
    expect(r.line('PF11')).toBe('');
    expect(r.result).toBe('RESULT PASS gate=INSTALL refused=- reported=PF9 mode=fixture');
    expect(r.code).toBe(0);
  });

  it('keeps the sets of the pf1-pf9 and pf1-pf10 gates: neither runs PF12 (S8a-3) or PF13 (S8a-4)', () => {
    for (const [gate, last] of [['pf1-pf9', 'PF9'], ['pf1-pf10', 'PF10']]) {
      const r = run(fullHost(), '--admin-user', 'oadmin', '--gate', gate);
      expect(r.line(last)).not.toBe('');
      expect(r.line('PF12')).toBe('');
      expect(r.line('PF13')).toBe('');
      expect(r.result).toBe(`RESULT PASS gate=${gate.toUpperCase()} refused=- reported=PF9 mode=fixture`);
    }
  });

  it('runs only PF11 for the pf11 gate', () => {
    const r = run(fullHost(), '--gate', 'pf11');
    expect(r.line('PF11')).toMatch(/^PF11 PASS previewer: /);
    expect(r.line('PF1')).toBe('');
    expect(r.result).toBe('RESULT PASS gate=PF11 refused=- reported=- mode=fixture');
  });

  it('stops the install, pf1-pf9 and pf1-pf10 gates with exit 2 without --admin-user; --only and the pf11 gate do not need it', () => {
    for (const gate of [[], ['--gate', 'pf1-pf9'], ['--gate', 'pf1-pf10']]) {
      const r = run(fullHost(), ...gate);
      const name = gate[1] ?? 'install';
      expect(r.result).toMatch(
        new RegExp(`^RESULT REFUSE gate=${name.toUpperCase()} reason="the ${name} gate needs --admin-user: PF7 reads its password and PF9 its keys"`),
      );
      expect(r.code).toBe(2);
      expect(r.line('PF1')).toBe('');
    }
    expect(run(fullHost(), '--only', 'PF1').code).toBe(0);
    expect(run(fullHost(), '--gate', 'pf11').code).toBe(0);
  });

  it('refuses each check of the default gate that cannot measure', () => {
    const r = run(baseHost(), '--admin-user', 'oadmin');
    expect(r.line('PF3')).toBe(
      'PF3 PASS tailscale: expected no Tailscale operator user, and Tailscale SSH off; measured Tailscale is not there (no unit, ' +
        'process, state file, socket or snap)',
    );
    expect(r.line('PF7')).toBe(
      'PF7 REFUSE could not measure: expected every read answers; measured passwd is not at /usr/bin/passwd, /bin/passwd',
    );
    expect(r.line('PF12')).toMatch(/^PF12 REFUSE CLI and folders: .*; measured no CLI at \/home\/mdone\/\.local\/bin\/purplemux; 0 of 4 transcript folder\(s\) outside \/home\/mdone$/);
    expect(r.line('PF13')).toMatch(/^PF13 REFUSE runner tmux view: .*; measured cannot measure: linger off, 0 user manager\(s\)$/);
    expect(r.result).toBe('RESULT REFUSE gate=INSTALL refused=PF4,PF7,PF8,PF9,PF10,PF12,PF13 reported=- mode=fixture');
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
    h.unix([unixLine({ inode: 9, path: '/run/root-only.sock' })]);
    h.socket('/run/root-only.sock');
    const r = run(h, '--only', 'PF1,PF2');
    expect(r.line('PF1')).toBe(
      'PF1 REFUSE could not measure: expected every read answers; measured will not run /usr/bin/systemctl: ' +
        '/usr/lib/sd/libshared.so, which /usr/bin/systemctl loads: /usr/lib/sd/libshared.so (0664 0:1500) gives group write',
    );
    // PF2 runs no command (not ss): it reads /proc only.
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
    h.unix([unixLine({ inode: 9, path: '/run/odd.sock' })]);
    h.socket('/run/odd.sock', { mode: 'zz' });
    const r = run(h, '--only', 'PF2');
    expect(r.line('PF2')).toMatch(/^PF2 REFUSE could not measure: expected every read answers; measured internal error: ValueError: /);
    expect(r.out).not.toContain('Traceback');
    expect(r.code).toBe(1);
  });

  it('prints a control or bidi character in a path escaped', () => {
    const h = baseHost();
    const p = '/run/a\u202eb\u0007\\.sock';
    h.unix([unixLine({ inode: 9, path: p })]);
    h.socket(p, { mode: '0666' });
    const r = run(h, '--only', 'PF2');
    expect(r.details('PF2')).toEqual([
      '  PF2 /run/a\\u202eb\\x07\\\\.sock [init]: the agent can connect: /run/a\\u202eb\\x07\\\\.sock (0666 0:0) gives the agent write',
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
    h.unix([unixLine({ inode: 9, path: '/srv/auto/x.sock' })]);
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
    h.unix([unixLine({ inode: 9, path: '/run/sub.sock' })]);
    h.socket('/run/sub.sock', { mode: '0660', gid: 300004 });
    const r = run(h, '--only', 'PF2,PF5');
    expect(r.out.split('\n')[0]).toContain('gids=50(staff:gshadow),990(prev:gshadow),1000(mdone:live+primary)');
    expect(r.line('ID')).toContain('subordinate uids 100000-165535; subordinate gids 300000-300009;');
    expect(r.details('PF2')).toEqual(['  PF2 /run/sub.sock [init]: the agent can connect: /run/sub.sock (0660 0:300004) gives the agent write']);
    expect(r.details('PF5')).toContain('  PF5 /etc/sub.conf (/etc): /etc/sub.conf (0644 100005:0) is owned by the agent');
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
    expect(r.line('PF5')).toMatch(
      /^PF5 PASS root paths: .*; measured \d+ path\(s\) checked; 0 the agent controls; skipped as the agent's own: 0 unit Exec line\(s\), 0 cron line\(s\)$/,
    );
    expect(r.code).toBe(0);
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

  it('lists a unit line that names an agent path for any user but the agent; skips only the agent\'s Exec lines', () => {
    // Each Exec line that is judged as root names its cause (#190 r3).
    const owned = (p: string, key: string, cause = '', file = '/etc/systemd/system/sync.service'): string =>
      `  PF5 ${p} (${key} in ${file}${cause ? `; ${cause}` : ''}): /home/mdone (0750 1000:1000) is owned by the agent`;
    const notAgent = (value: string): string => `judged as root: sync.service User in /etc/systemd/system/sync.service is '${value}', not the agent`;
    const asRoot = baseHost();
    asRoot.file('/etc/systemd/system/sync.service', '[Service]\nExecStart=/usr/bin/chown -R mdone /home/mdone/cache\n');
    expect(pf5(asRoot).details('PF5')).toEqual([
      owned('/home/mdone/cache', 'ExecStart', 'judged as root: no User= in /etc/systemd/system/sync.service'),
    ]);

    // Another user, a uid-0 alias, a `%` specifier and a dynamic user are not the agent: their lines count.
    for (const [user, value] of [['svc', 'svc'], ['toor', 'toor'], ['%i', '%i'], ['\nDynamicUser=yes', '']]) {
      const h = baseHost();
      h.cmd('getent passwd svc', 'svc:x:500:500::/:/usr/sbin/nologin\n');
      h.cmd('getent passwd toor', 'toor:x:0:0::/root:/bin/sh\n');
      h.file('/etc/systemd/system/sync.service', `[Service]\nUser=${user}\nExecStart=/usr/bin/tool /home/mdone/cache\n`);
      expect(pf5(h).details('PF5'), user).toEqual([owned('/home/mdone/cache', 'ExecStart', notAgent(value))]);
    }

    // The agent (by name or uid): its Exec lines are skipped; every other line still counts.
    for (const user of ['User=mdone', 'User=1000', 'User=mdone\nDynamicUser=yes']) {
      const h = baseHost();
      h.file(
        '/etc/systemd/system/sync.service',
        `[Service]\n${user}\nExecStart=/home/mdone/tool\nWorkingDirectory=/home/mdone/work\nEnvironment=PATH=/home/mdone/bin:/usr/bin\n`,
      );
      const r = pf5(h);
      expect(r.details('PF5'), user).toEqual([
        owned('/home/mdone/work', 'WorkingDirectory'),
        owned('/home/mdone/bin:/usr/bin', 'Environment'),
        owned('/home/mdone/bin', 'Environment'),
      ]);
      expect(r.line('PF5'), user).toContain('skipped as the agent\'s own: 1 unit Exec line(s), 0 cron line(s)');
    }

    // A `+` or `!` prefix, and PermissionsStartOnly for every Exec line but ExecStart, run as root.
    const plus = baseHost();
    plus.file(
      '/etc/systemd/system/sync.service',
      '[Service]\nUser=mdone\nExecStartPre=+/home/mdone/prep\nExecStartPost=!/home/mdone/post\nExecStart=/home/mdone/main\n',
    );
    expect(pf5(plus).details('PF5')).toEqual([
      owned('/home/mdone/prep', 'ExecStartPre', 'judged as root: its + prefix runs it with full privileges'),
      owned('/home/mdone/post', 'ExecStartPost', 'judged as root: its ! prefix runs it with full privileges'),
    ]);
    const startOnly = baseHost();
    startOnly.file(
      '/etc/systemd/system/sync.service',
      '[Service]\nUser=mdone\nPermissionsStartOnly=yes\nExecStartPre=/home/mdone/prep\nExecStart=/home/mdone/main\n',
    );
    expect(pf5(startOnly).details('PF5')).toEqual([owned('/home/mdone/prep', 'ExecStartPre',
      'judged as root: sync.service PermissionsStartOnly in /etc/systemd/system/sync.service runs it as root')]);

    // A user that NSS does not know is not the agent.
    const unknown = baseHost();
    unknown.cmd('getent passwd ghost', '', 2);
    unknown.file('/etc/systemd/system/sync.service', '[Service]\nUser=ghost\nExecStart=/home/mdone/main\n');
    expect(pf5(unknown).details('PF5')).toEqual([owned('/home/mdone/main', 'ExecStart', notAgent('ghost'))]);
  });

  it('takes the user from the loaded unit file and its drop-ins: an empty User= resets to root', () => {
    const h = baseHost();
    h.cmd('getent passwd svc', 'svc:x:500:500::/:/usr/sbin/nologin\n');
    h.file('/lib/systemd/system/job.service', '[Service]\nUser=svc\nExecStart=/home/mdone/job\n');
    h.file('/etc/systemd/system/job.service.d/override.conf', '[Service]\nUser=\n');
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/job (ExecStart in /lib/systemd/system/job.service; judged as root: job.service User in /lib/systemd/system/job.service is \'svc\', not the agent): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);

    const shadow = baseHost();
    shadow.file('/lib/systemd/system/job.service', '[Service]\nUser=svc\nExecStart=/usr/bin/true\n');
    shadow.file('/etc/systemd/system/job.service', '[Service]\nExecStart=/home/mdone/job\n');
    expect(pf5(shadow).details('PF5')).toEqual([
      '  PF5 /home/mdone/job (ExecStart in /etc/systemd/system/job.service; judged as root: no User= in /etc/systemd/system/job.service): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);

    // A drop-in of the unit's dash prefix, or of its type, can reset the user too: root then runs the unit's Exec line.
    for (const folder of ['job-.service.d', 'service.d']) {
      const reset = baseHost();
      reset.file('/lib/systemd/system/job-run.service', '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
      expect(pf5(reset).details('PF5'), folder).toEqual([]);
      reset.file(`/etc/systemd/system/${folder}/user.conf`, '[Service]\nUser=\n');
      expect(pf5(reset).details('PF5'), folder).toEqual([
        '  PF5 /home/mdone/job (ExecStart in /lib/systemd/system/job-run.service; judged as root: job-run.service User in ' +
          `/etc/systemd/system/${folder}/user.conf is '', not the agent): /home/mdone (0750 1000:1000) is owned by the agent`,
      ]);
    }

    // systemd ignores a User= outside [Service], so root still runs the line (#190 r1).
    for (const folder of ['service.d', 'job-.service.d', 'job-run.service.d']) {
      const ignored = baseHost();
      ignored.file('/lib/systemd/system/job-run.service', '[Service]\nExecStart=/home/mdone/job\n');
      ignored.file(`/etc/systemd/system/${folder}/user.conf`, '[Unit]\nUser=mdone\n');
      expect(pf5(ignored).details('PF5'), folder).toEqual([
        '  PF5 /home/mdone/job (ExecStart in /lib/systemd/system/job-run.service; judged as root: no User= in ' +
          '/lib/systemd/system/job-run.service): /home/mdone (0750 1000:1000) is owned by the agent',
      ]);
    }

    // A type drop-in (service.d) applies to every service, root's included: its User= does not skip its Exec lines.
    const typed = baseHost();
    typed.file('/etc/systemd/system/service.d/all.conf', '[Service]\nUser=mdone\nExecStartPre=/home/mdone/pre\n');
    expect(pf5(typed).details('PF5')).toEqual([
      '  PF5 /home/mdone/pre (ExecStartPre in /etc/systemd/system/service.d/all.conf; judged as root: no unit of this name loads it ' +
        '(a type or prefix folder)): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    // A type drop-in is listed under its folder's name, not under a unit that it applies to.
    typed.file('/usr/lib/systemd/system/app.service', '[Service]\nExecStart=/usr/bin/true\n');
    typed.file('/usr/lib/systemd/system/service.d/open.conf', '[Service]\n', { mode: '0666' });
    expect(pf5(typed).details('PF5')).toContain(
      '  PF5 /usr/lib/systemd/system/service.d/open.conf (unit file of service): /usr/lib/systemd/system/service.d/open.conf (0666 0:0) gives the agent write',
    );
  });

  it('judges an instance that only a drop-in folder names, with the files of its template, and refuses an alias\'s drop-ins (#190 r1)', () => {
    const E = '/etc/systemd/system';
    // The first unit that loads the line names the cause: the template itself for its own prefix's folder.
    const line = (folder: string): string => '  PF5 /home/mdone/job (ExecStart in /etc/systemd/system/job-x@.service; judged as root: ' +
      `job-x@${folder === 'job-@.service.d' ? '' : 'one'}.service User in /etc/systemd/system/${folder}/u.conf is '', not the agent): ` +
      '/home/mdone (0750 1000:1000) is owned by the agent';
    // Each folder gives some instance of the template root in place of the agent.
    for (const folder of ['job-x@one.service.d', 'job-@one.service.d', 'job-@.service.d']) {
      const h = baseHost();
      h.file(`${E}/job-x@.service`, '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
      h.link(`${E}/multi-user.target.wants/job-x@one.service`, '../job-x@.service');
      const r = pf5(h);
      expect(r.details('PF5'), folder).toEqual([]);
      expect(r.line('PF5'), folder).toContain('1 unit Exec line(s)');
      h.file(`${E}/${folder}/u.conf`, '[Service]\nUser=\n');
      expect(pf5(h).details('PF5'), folder).toEqual([line(folder)]);
    }
    // An instance that stays the agent's: its line is skipped, and counted once with its template's.
    const own = baseHost();
    own.file(`${E}/job-x@.service`, '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
    own.file(`${E}/job-x@one.service.d/pre.conf`, '[Service]\nExecStartPre=/home/mdone/pre\n');
    const r = pf5(own);
    expect(r.details('PF5')).toEqual([]);
    expect(r.line('PF5')).toContain('2 unit Exec line(s)');
    // Its own drop-in is checked even when a folder of higher precedence shadows it.
    own.file(`${E}/job-@one.service.d/w.conf`, '[Service]\n');
    own.file('/usr/lib/systemd/system/job-x@one.service.d/w.conf', '[Service]\nWorkingDirectory=/home/mdone/work\n');
    expect(pf5(own).details('PF5')).toEqual([
      '  PF5 /home/mdone/work (WorkingDirectory in /usr/lib/systemd/system/job-x@one.service.d/w.conf): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);

    for (const folder of ['al-x.service.d', 'al-.service.d']) {
      const h = baseHost();
      h.file(`${E}/job.service`, '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
      h.link(`${E}/al-x.service`, 'job.service');
      expect(pf5(h).details('PF5'), folder).toEqual([]);
      h.file(`${E}/${folder}/u.conf`, '[Service]\nUser=\n');
      expect(pf5(h).details('PF5'), folder).toEqual([
        `  PF5 ${E}/${folder}/u.conf: it applies to job.service through its alias al-x.service, and this checker does not read an alias's drop-ins: move it to job.service.d`,
      ]);
    }
  });

  it('keeps a refusal whatever a drop-in adds: no value clears another one (#190 r2)', () => {
    const E = '/etc/systemd/system';
    const job = 'ExecStart=/home/mdone/job\n';
    const only = `User=mdone\nPermissionsStartOnly=yes\n${job}ExecStartPre=/home/mdone/pre\n`;
    const append = `User=mdone\nStandardOutput=append:/etc/x\n${job}`;
    // The cause each finding names (#190 r3): UNIT, OWN (the unit's own file) and DROP (the drop-in) are filled in.
    const startOnly = 'UNIT PermissionsStartOnly in OWN runs it as root';
    const gives = (key: string): string => `UNIT ${key} in OWN gives more than the agent holds`;
    const user = (value: string, where = 'OWN'): string => `UNIT User in ${where} is '${value}', not the agent`;
    const noUser = 'no User= in OWN';
    const rows: Array<[string, string, string, string]> = [
      // [the unit's own lines, the drop-in's line, the path that root acts on, why it is judged as root]
      [only, 'PermissionsStartOnly=', 'pre', startOnly],
      [only, 'PermissionsStartOnly=junk', 'pre', startOnly],
      [only, 'PermissionsStartOnly=no', 'pre', startOnly],
      [only.replace('=yes', '=y'), 'Nice=5', 'pre', startOnly],
      [only.replace('=yes', '=no'), 'PermissionsStartOnly=t', 'pre', startOnly.replace('OWN', 'DROP')],
      [append, 'StandardOutput=', 'job', gives('StandardOutput')],
      [append, 'StandardOutput=junk', 'job', gives('StandardOutput')],
      [append, 'StandardOutput=journal', 'job', gives('StandardOutput')],
      [`User=root\n${job}`, 'DynamicUser=yes', 'job', user('root')],
      [`User=www\n${job}`, 'DynamicUser=yes', 'job', user('www')],
      [job, 'DynamicUser=yes', 'job', noUser],
      [`User=root\nDynamicUser=yes\n${job}`, 'Nice=5', 'job', user('root')],
      // systemd runs these three as the agent: refused all the same, and a person decides.
      [job, 'User=mdone', 'job', noUser],
      [`User=root\n${job}`, 'User=mdone', 'job', user('root')],
      [`User=\nUser=mdone\n${job}`, 'Nice=5', 'job', user('')],
      [`User=mdone\n${job}`, 'User=', 'job', user('', 'DROP')],
      [`User=mdone\n${job}`, 'User=0', 'job', user('0', 'DROP')],
      [`User=mdone\nGroup=adm\n${job}`, 'Group=', 'job', gives('Group')],
      [`User=mdone\nAmbientCapabilities=CAP_NET_ADMIN\n${job}`, 'AmbientCapabilities=', 'job', gives('AmbientCapabilities')],
      [`User=mdone\nSupplementaryGroups=adm\n${job}`, 'SupplementaryGroups=', 'job', gives('SupplementaryGroups')],
      [`User=mdone\nLoadCredential=key:/etc/x\n${job}`, 'LoadCredential=', 'job', gives('LoadCredential')],
    ];
    const safe = ['Nice=5', 'User=1000', 'PermissionsStartOnly=no', 'DynamicUser=yes', 'StandardOutput=journal', 'Group=mdone'];
    const host = (): FakeHost => baseHost().cmd('getent passwd www', 'www:x:33:33::/var/www:/bin/sh\n');
    const listed = (unit: string, p: string, cause: string, dropin: string): string => {
      const why = cause.replace('UNIT', unit).replace('OWN', `${E}/${unit}`).replace('DROP', dropin);
      return `  PF5 /home/mdone/${p} (${p === 'pre' ? 'ExecStartPre' : 'ExecStart'} in ${E}/${unit}; judged as root: ${why}): ` +
        '/home/mdone (0750 1000:1000) is owned by the agent';
    };
    // Every row in one host, each with a path of its own: the drop-in in the unit's folder, then in its dash prefix's.
    for (const folder of ['-x.service.d', '-.service.d']) {
      const h = host();
      rows.forEach(([own, dropin], n) => {
        h.file(`${E}/r${n}-x.service`, `[Service]\n${own.replace(/\/home\/mdone\/(job|pre)/g, `/home/mdone/$1${n}`)}`);
        h.file(`${E}/r${n}${folder}/z.conf`, `[Service]\n${dropin}\n`);
      });
      safe.forEach((dropin, n) => {
        h.file(`${E}/s${n}-x.service`, `[Service]\nUser=mdone\nPermissionsStartOnly=false\n${job}ExecStartPre=/home/mdone/pre\n`);
        h.file(`${E}/s${n}${folder}/z.conf`, `[Service]\n${dropin}\n`);
      });
      const found = pf5(h).details('PF5');
      expect(found, folder).toHaveLength(rows.length);
      rows.forEach(([own, dropin, p, cause], n) => {
        const line = listed(`r${n}-x.service`, p, cause, `${E}/r${n}${folder}/z.conf`).replace(`/${p} (`, `/${p}${n} (`);
        expect(found, `${own}with ${dropin}`).toContain(line);
      });
    }
    // The type's folder applies to every service, so each of these has a host of its own.
    for (const n of [0, 1, 6, 8, 9, 12]) {
      const [own, dropin, p, cause] = rows[n];
      const h = host().file(`${E}/job-x.service`, `[Service]\n${own}`).file(`${E}/service.d/z.conf`, `[Service]\n${dropin}\n`);
      expect(pf5(h).details('PF5'), `${own}with ${dropin}`).toEqual([listed('job-x.service', p, cause, `${E}/service.d/z.conf`)]);
    }
  });

  it('judges an instance that has a unit file of its own with the drop-ins of its template (#190 r2)', () => {
    const E = '/etc/systemd/system';
    const h = baseHost();
    h.file(`${E}/job@.service`, '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
    h.file(`${E}/job@.service.d/e.conf`, '[Service]\nExecStartPre=/home/mdone/pre\n');
    expect(pf5(h).details('PF5')).toEqual([]);
    h.file(`${E}/job@one.service`, '[Service]\nExecStart=/usr/bin/true\n');
    const pre = `  PF5 /home/mdone/pre (ExecStartPre in ${E}/job@.service.d/e.conf; judged as root: no User= in ${E}/job@one.service): ` +
      '/home/mdone (0750 1000:1000) is owned by the agent';
    expect(pf5(h).details('PF5')).toEqual([pre]);
    // The same for a unit whose name is the dash prefix of another one.
    const dash = baseHost();
    dash.file(`${E}/job-.service`, '[Service]\nUser=mdone\nExecStart=/home/mdone/job\n');
    dash.file(`${E}/job-.service.d/e.conf`, '[Service]\nExecStartPre=/home/mdone/pre\n');
    expect(pf5(dash).details('PF5')).toEqual([]);
    dash.file(`${E}/job-x.service`, '[Service]\nExecStart=/usr/bin/true\n');
    expect(pf5(dash).details('PF5')).toEqual([pre.replace('job@.service.d', 'job-.service.d').replace('job@one.service', 'job-x.service')]);
  });

  it('skips the Exec lines of an agent unit only when the unit grants nothing more (r2, ruling 2)', () => {
    const h = baseHost();
    h.file('/etc/systemd/system/job.timer', '[Timer]\nOnCalendar=hourly\n');
    const unit = (name: string, extra: string): void => {
      h.file(`/etc/systemd/system/${name}.service`, `[Service]\nUser=mdone\n${extra}ExecStart=/home/mdone/${name}\n`);
    };
    unit('job', 'AmbientCapabilities=CAP_NET_ADMIN\n');
    unit('groups', 'SupplementaryGroups=adm\n');
    unit('group', 'Group=adm\n');
    unit('own', 'Group=mdone\n');
    unit('cred', 'LoadCredential=key:/etc/secret\n');
    unit('setcred', 'SetCredential=token:x\n');
    unit('reset', 'AmbientCapabilities=CAP_NET_ADMIN\nAmbientCapabilities=\n');
    unit('nosuch', 'Group=nosuch\n');
    unit('open', 'OpenFile=/etc/secret:key\n');
    unit('in', 'StandardInput=file:/etc/secret\n');
    unit('out', 'StandardOutput=append:/var/log/root-only.log\n');
    unit('err', 'StandardError=truncate:/var/log/root-only.err\n');
    unit('journal', 'StandardOutput=journal\nStandardError=inherit\n');
    unit('last', 'StandardOutput=file:/var/log/x\nStandardOutput=journal\n');
    h.file('/etc/systemd/system/dyn.service', '[Service]\nDynamicUser=yes\nGroup=9999\nExecStart=/home/mdone/dyn\n');
    const owned = ([name, key]: [string, string]): string => {
      const file = `/etc/systemd/system/${name}.service`;
      const why = key ? `${name}.service ${key} in ${file} gives more than the agent holds` : `no User= in ${file}`;
      return `  PF5 /home/mdone/${name} (ExecStart in ${file}; judged as root: ${why}): /home/mdone (0750 1000:1000) is owned by the agent`;
    };
    const r = pf5(h);
    expect(r.details('PF5')).toEqual(([
      ['cred', 'LoadCredential'], ['dyn', ''], ['err', 'StandardError'], ['group', 'Group'], ['groups', 'SupplementaryGroups'],
      ['in', 'StandardInput'], ['job', 'AmbientCapabilities'], ['last', 'StandardOutput'], ['nosuch', 'Group'], ['open', 'OpenFile'],
      ['out', 'StandardOutput'], ['reset', 'AmbientCapabilities'], ['setcred', 'SetCredential'],
    ] as Array<[string, string]>).map(owned));
    // own and journal (a stream not from a path) give nothing more. A later value, or an empty one, takes nothing back.
    expect(r.line('PF5')).toContain('skipped as the agent\'s own: 2 unit Exec line(s), 0 cron line(s)');
  });

  it('reads the program of a core dump pipe in a sysctl file and live, and the live module loader (r2, ruling 5)', () => {
    const h = baseHost();
    h.file('/etc/sysctl.d/60-core.conf', 'kernel.core_pattern=|/home/mdone/crash\n');
    h.file('/proc/sys/kernel/core_pattern', '|/opt/crash/handler %p %s\n');
    h.dir('/opt/crash', { mode: '0775', gid: 1500 });
    h.file('/proc/sys/kernel/modprobe', '/home/mdone/modprobe\n');
    expect(pf5(h).details('PF5')).toEqual([
      '  PF5 /home/mdone/crash (kernel.core_pattern in /etc/sysctl.d/60-core.conf): /home/mdone (0750 1000:1000) is owned by the agent',
      '  PF5 /opt/crash/handler (the live value of /proc/sys/kernel/core_pattern): /opt/crash/handler is absent, and /opt/crash ' +
        '(0775 0:1500) gives the agent write, so the agent can create it',
      '  PF5 /home/mdone/modprobe (the live value of /proc/sys/kernel/modprobe): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    const none = baseHost();
    delete none.paths['/proc/sys/kernel/core_pattern'];
    expect(pf5(none).line('PF5')).toBe(
      'PF5 REFUSE could not measure: expected every read answers; measured /proc/sys/kernel/core_pattern is not there',
    );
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
      '  PF5 /srv/out.log (ExecStart in /etc/systemd/system/job@.service; judged as root: no User= in /etc/systemd/system/job@.service): /srv/out.log (0644 1000:0) is owned by the agent',
      '  PF5 /srv/jobs (ExecStartPost in /etc/systemd/system/job@.service; judged as root: no User= in /etc/systemd/system/job@.service): /srv/jobs (0775 0:1500) gives the agent write',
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
      '  PF5 /opt/app/bin/../tool (ExecStart in /etc/systemd/system/app.service; judged as root: no User= in ' +
        '/etc/systemd/system/app.service): /opt/app/bin links to /srv/real/bin: ' +
        '/srv/real/tool (0755 1000:0) is owned by the agent',
      '  PF5 /opt/sub/../app/bin/../tool (ExecStart in /etc/systemd/system/app2.service; judged as root: no User= in ' +
        '/etc/systemd/system/app2.service): /opt/app/bin links to ' +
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
      '  PF5 /srv/shared/agent-tool (ExecStartPost in /etc/systemd/system/app.service; judged as root: no User= in /etc/systemd/system/app.service): /srv/shared (1777 0:0) gives the agent write, so the agent can replace agent-tool',
      '  PF5 /srv/shared/missing (ExecStopPost in /etc/systemd/system/app.service; judged as root: no User= in /etc/systemd/system/app.service): /srv/shared/missing is absent, and /srv/shared (1777 0:0) gives the agent write, so the agent can create it',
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
    const root = 'judged as root: no User= in /etc/systemd/system/app.service';
    expect(pf5(h).details('PF5')).toEqual([
      `  PF5 /srv/locked/open/tool (ExecStart in /etc/systemd/system/app.service; ${root}): /srv/locked/open/tool is absent, and ` +
        `/srv/locked/open (0777 0:0) gives the agent write, so the agent can create it ${behind}`,
      `  PF5 /srv/locked/mine (ExecStartPost in /etc/systemd/system/app.service; ${root}): /srv/locked/mine (0644 1000:0) is owned by ` +
        `the agent ${behind}`,
    ]);
  });

  it('lists a cron line on an agent path for any user but the agent, and every path on an environment line', () => {
    const h = baseHost();
    h.cmd('getent passwd svc', 'svc:x:500:500::/:/usr/sbin/nologin\n');
    h.file(
      '/etc/cron.d/jobs',
      'SHELL=/home/mdone/sh\n*/5 * * * * root /home/mdone/run.sh\n@daily svc /home/mdone/svc.sh\n@hourly mdone /home/mdone/own.sh\n',
    );
    const r = pf5(h);
    expect(r.details('PF5')).toEqual([
      '  PF5 /home/mdone/sh (SHELL in /etc/cron.d/jobs): /home/mdone (0750 1000:1000) is owned by the agent',
      '  PF5 /home/mdone/run.sh (a cron line of root in /etc/cron.d/jobs): /home/mdone (0750 1000:1000) is owned by the agent',
      '  PF5 /home/mdone/svc.sh (a cron line of svc in /etc/cron.d/jobs): /home/mdone (0750 1000:1000) is owned by the agent',
    ]);
    expect(r.line('PF5')).toContain('skipped as the agent\'s own: 0 unit Exec line(s), 1 cron line(s)');
  });

  it('checks each directory on root\'s command search path: the defaults and each file that sets one', () => {
    const h = baseHost();
    for (const d of ['/opt/cronbin', '/opt/envbin', '/opt/sudobin', '/opt/rsbin', '/opt/subin', '/opt/sdbin', '/opt/sd2bin', '/opt/anabin', '/opt/crontabbin', '/opt/profbin']) {
      h.dir(d, { mode: '0775', gid: 1500 });
    }
    h.dir('/usr/local/bin', { mode: '0775', gid: 1500 });
    h.file('/etc/crontab', 'PATH=/usr/sbin:/opt/cronbin\n');
    h.file('/etc/environment', 'PATH="/usr/bin:/opt/envbin"\n');
    h.file('/etc/sudoers', 'Defaults secure_path="/usr/sbin:/opt/sudobin"\n#include /opt/sudoinc/extra\n', { mode: '0440' });
    h.file('/opt/sudoinc/extra', '', { uid: AGENT, mode: '0440' });
    h.file('/etc/sudoers-rs', 'Defaults secure_path="/opt/rsbin:/usr/bin"\n', { mode: '0440' });
    h.file('/etc/login.defs', 'ENV_SUPATH PATH=/opt/subin:/usr/bin\n');
    h.file('/etc/systemd/system.conf.d/path.conf', '[Manager]\nDefaultEnvironment=PATH=/opt/sdbin:/usr/bin\n');
    h.file('/etc/systemd/system.conf.d/path2.conf', '[Manager]\nDefaultEnvironment=PATH=/opt/sd2bin\n');
    h.file('/etc/anacrontab', 'PATH=/opt/anabin\n1 5 daily run-parts /etc/cron.daily\n');
    h.file('/var/spool/cron/crontabs/root', 'PATH=/opt/crontabbin\n0 1 * * * /usr/bin/true\n', { mode: '0600' });
    h.file('/etc/profile.d/path.sh', 'export PATH="$PATH:/opt/profbin"\n');
    const write = (d: string): string => `${d} (0775 0:1500) gives the agent write`;
    expect(pf5(h).details('PF5')).toEqual([
      `  PF5 /usr/local/bin (root's default command search path): ${write('/usr/local/bin')}`,
      `  PF5 /opt/cronbin (PATH in /etc/crontab): ${write('/opt/cronbin')}`,
      `  PF5 /opt/envbin (PATH in /etc/environment): ${write('/opt/envbin')}`,
      `  PF5 /opt/subin (ENV_SUPATH in /etc/login.defs): ${write('/opt/subin')}`,
      `  PF5 /opt/sudobin (Defaults in /etc/sudoers): ${write('/opt/sudobin')}`,
      '  PF5 /opt/sudoinc/extra (#include in /etc/sudoers): /opt/sudoinc/extra (0440 1000:0) is owned by the agent',
      `  PF5 /opt/rsbin (Defaults in /etc/sudoers-rs): ${write('/opt/rsbin')}`,
      `  PF5 /opt/anabin (PATH in /etc/anacrontab): ${write('/opt/anabin')}`,
      `  PF5 /opt/crontabbin (PATH in /var/spool/cron/crontabs/root): ${write('/opt/crontabbin')}`,
      `  PF5 /opt/profbin (export in /etc/profile.d/path.sh): ${write('/opt/profbin')}`,
      `  PF5 /opt/sdbin (DefaultEnvironment in /etc/systemd/system.conf.d/path.conf): ${write('/opt/sdbin')}`,
      `  PF5 /opt/sd2bin (DefaultEnvironment in /etc/systemd/system.conf.d/path2.conf): ${write('/opt/sd2bin')}`,
    ]);

    // An ld.so.preload object stops the run before the first command: the loader route is stricter than PF5.
    h.file('/etc/ld.so.preload', '/opt/sdbin/libhook.so\n');
    expect(pf5(h).result).toContain('will not run /usr/bin/getent: /opt/sdbin/libhook.so, which /etc/ld.so.preload names');
  });

  it('checks every absolute path in sshd_config, sysctl, modprobe, PAM, anacrontab and root\'s crontab', () => {
    const h = baseHost();
    h.file('/etc/ssh/sshd_config', 'Subsystem sftp /home/mdone/sftp\n# ForceCommand /home/mdone/commented\n');
    h.file('/usr/lib/sysctl.d/50-core.conf', 'kernel.core_pattern = |/home/mdone/core %p\n');
    h.file('/etc/modprobe.d/x.conf', 'install usb-storage /home/mdone/mod.sh\n');
    h.file('/etc/pam.d/login', 'auth required /home/mdone/pam_x.so\n');
    h.file('/etc/anacrontab', '7 10 weekly /home/mdone/weekly.sh\n');
    h.file('/var/spool/cron/crontabs/root', '0 1 * * * /home/mdone/nightly.sh\n', { mode: '0600' });
    h.file('/usr/lib/modprobe.d/agent.conf', '', { uid: AGENT });
    const owned = (p: string, src: string): string => `  PF5 ${p} (${src}): /home/mdone (0750 1000:1000) is owned by the agent`;
    expect(pf5(h).details('PF5')).toEqual([
      owned('/home/mdone/sftp', 'Subsystem in /etc/ssh/sshd_config'),
      owned('/home/mdone/weekly.sh', '7 in /etc/anacrontab'),
      owned('/home/mdone/nightly.sh', '0 in /var/spool/cron/crontabs/root'),
      owned('/home/mdone/pam_x.so', 'auth in /etc/pam.d/login'),
      owned('/home/mdone/core', 'kernel.core_pattern in /usr/lib/sysctl.d/50-core.conf'),
      owned('/home/mdone/mod.sh', 'install in /etc/modprobe.d/x.conf'),
      '  PF5 /usr/lib/modprobe.d/agent.conf (a file root reads): /usr/lib/modprobe.d/agent.conf (0644 1000:0) is owned by the agent',
    ]);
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
      '  PF5 /home/mdone/pam.sh (session in /etc/pam.d/common-session): /home/mdone (0750 1000:1000) is owned by the agent',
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

  it('counts an owner\'s list that is not root\'s alone, or that is a link, as empty', () => {
    const h = stateM();
    stored(h, ID_B, { name: 'web', restart: 'always' });
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE}\n`, { uid: AGENT });
    const found = pf1(h).details('PF1');
    expect(found[0]).toBe(
      '  PF1 /etc/purplemux/root-containers.allow is not a file of root\'s alone (file, 0644 1000:0; ' +
        '/etc/purplemux/root-containers.allow (0644 1000:0) is owned by uid 1000, not root); it counts as empty',
    );
    expect(found[1]).toContain(`${label}: restart policy always`);

    // The strict form (re-check r3, F2): group write for a group the agent does not hold counts too.
    h.file('/etc/purplemux/root-containers.allow', `web ${IMAGE}\n`, { mode: '0664', gid: 50 });
    expect(pf1(h).details('PF1')[0]).toBe(
      '  PF1 /etc/purplemux/root-containers.allow is not a file of root\'s alone (file, 0664 0:50; ' +
        '/etc/purplemux/root-containers.allow (0664 0:50) gives group write); it counts as empty',
    );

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
      `  PF1 docker.service ExecStart in /lib/systemd/system/docker.service: the daemon serves its API at tcp://127.0.0.1:2375: ${why}`,
      `  PF1 /proc/3001/cmdline: the daemon serves its API at tcp://127.0.0.1:2378: ${why}`,
      `  PF1 /etc/docker/daemon.json hosts: the daemon serves its API at tcp://0.0.0.0:2377: ${why}`,
      `  PF1 /etc/docker/daemon.json hosts: the daemon serves its API at unix://relative.sock: ${why}`,
      `  PF1 docker.socket ListenStream in /etc/systemd/system/docker.socket.d/tcp.conf: the daemon serves its API at 2376: ${why}`,
    ]);

    // An empty ListenStream= in a drop-in does not clear the unit file's port (#190 r2); a hosts field that is not a list refuses.
    h.file('/lib/systemd/system/docker.socket', '[Socket]\nListenStream=2376\n');
    h.file('/etc/systemd/system/docker.socket.d/tcp.conf', '[Socket]\nListenStream=\nListenStream=/run/docker.sock\n');
    expect(pf1(h).details('PF1')).toContain(`  PF1 docker.socket ListenStream in /lib/systemd/system/docker.socket: the daemon serves its API at 2376: ${why}`);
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

  it('refuses a plugin under a data root; the empty folders dockerd makes there (tmp, storage/ingest) pass', () => {
    const h = stateM();
    h.dir(`${ROOT}/plugins`, { mode: '0700' });
    h.dir(`${ROOT}/plugins/tmp`, { mode: '0700' });
    h.dir(`${ROOT}/plugins/storage`, { mode: '0700' });
    h.dir(`${ROOT}/plugins/storage/ingest`, { mode: '0700' });
    expect(pf1(h).details('PF1')).toEqual([]);
    h.dir(`${ROOT}/plugins/${ID_B}`, { mode: '0700' });
    h.file(`${ROOT}/plugins/storage/ingest/ref-x`, '', { mode: '0600' });
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 ${ROOT}/plugins/${ID_B}: a Docker plugin, which this checker does not judge`,
      `  PF1 ${ROOT}/plugins/storage/ingest/ref-x: a file under the plugin folders, so a plugin was installed`,
    ]);
  });

  it('refuses a file or folder that PF1 reads unless it is root\'s alone, once for each reason (re-check r3, F2)', () => {
    const h = stateM();
    h.file('/lib/systemd/system/docker.service', '[Service]\nEnvironmentFile=-/etc/default/docker\nExecStart=/usr/bin/dockerd\n');
    h.file('/etc/systemd/system/docker.service.d/x.conf', '[Service]\n', { uid: AGENT });
    h.file('/etc/default/docker', '', { mode: '0664' });
    h.file('/etc/systemd/system/other.socket', '[Socket]\nListenStream=/run/other.sock\nService=docker.service\n', { mode: '0646' });
    h.file('/etc/docker/daemon.json', `{"data-root": "${ROOT}"}\n`, { uid: 1500 });
    h.paths[`${ROOT}/containers/${ID_A}/hostconfig.json`].uid = 1500;
    h.dir(`${ROOT}/volumes/v1`, { mode: '0701' });
    h.file(`${ROOT}/volumes/v1/opts.json`, '{}', { mode: '0602' });
    h.dir(`${ROOT}/plugins/storage/ingest`, { mode: '0770' });
    // Each finding names why PF1 reads the path (#190 r3).
    const tail = (source: string): string => `: PF1 reads it (${source}), so it must be root's alone`;
    const exec = 'docker.service ExecStart in /lib/systemd/system/docker.service';
    const data = tail(`data root ${ROOT}: /etc/docker/daemon.json data-root`);
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 /etc/systemd/system/docker.service.d/x.conf (0644 1000:0) is owned by uid 1000, not root${tail('a unit file of docker.service')}`,
      `  PF1 /etc/default/docker (0664 0:0) gives group write${tail('docker.service EnvironmentFile in /lib/systemd/system/docker.service')}`,
      `  PF1 /etc/systemd/system/other.socket (0646 0:0) gives other write${tail('a unit file of other.socket')}`,
      `  PF1 /etc/docker/daemon.json (0644 1500:0) is owned by uid 1500, not root${tail(`default config file: ${exec} names none`)}`,
      `  PF1 ${ROOT}/containers/${ID_A}/hostconfig.json (0600 1500:0) is owned by uid 1500, not root${data}`,
      `  PF1 ${ROOT}/volumes/v1/opts.json (0602 0:0) gives other write${data}`,
      `  PF1 ${ROOT}/plugins/storage/ingest (0770 0:0) gives group write${data}`,
    ]);

    // A folder that is not root's alone is named once, not once for each path below it.
    const g = stateM();
    g.dir(ROOT, { mode: '0775', gid: 999 });
    stored(g, ID_B, { name: 'web' });
    expect(pf1(g).details('PF1')).toEqual([`  PF1 ${ROOT} (0775 0:999) gives group write${tail(`data root ${ROOT}: /etc/docker/daemon.json data-root`)}`]);
  });

  it('reads each <uid>.<gid> folder of a data root as a data root, and refuses userns-remap with none (re-check r3, F1)', () => {
    const h = stateM();
    h.file('/etc/docker/daemon.json', `{"data-root": "${ROOT}", "userns-remap": "default"}\n`);
    expect(pf1(h).details('PF1')).toEqual([
      `  PF1 userns-remap is set (/etc/docker/daemon.json userns-remap), and ${ROOT} holds no <uid>.<gid> folder: the remapped ` +
        'data root cannot be found',
    ]);
    const remapped = `${ROOT}/165536.165536`;
    h.dir(remapped, { mode: '0700' });
    h.dir(`${remapped}/containers`, { mode: '0710' });
    stored(h, ID_B, { name: 'web', restart: 'always', root: remapped });
    const r = pf1(h);
    expect(r.line('PF1')).toContain(
      `2 container(s) read from disk under ${ROOT} (/etc/docker/daemon.json data-root), ${remapped} (/etc/docker/daemon.json ` +
        'data-root, remapped)',
    );
    expect(r.details('PF1')).toEqual([`  PF1 ${label}: restart policy always, and its name and image ID are not on the owner's list`]);

    // The flag on a command line counts too; with no data root named, the default root is searched.
    const flag = baseHost();
    flag.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd --userns-remap default\n');
    expect(pf1(flag).details('PF1')).toEqual([
      '  PF1 userns-remap is set (docker.service ExecStart in /lib/systemd/system/docker.service), and /var/lib/docker holds no <uid>.<gid> folder: the remapped data ' +
        'root cannot be found',
    ]);
  });

  it('reads one-letter flags as pflag does: joined letters, a joined value and -H= (re-check r3, F3)', () => {
    const h = stateM();
    h.file(
      '/lib/systemd/system/docker.service',
      '[Service]\nExecStart=/usr/bin/dockerd -DH tcp://0.0.0.0:2375 -DHtcp://0.0.0.0:2376 -H=tcp://0.0.0.0:2377 -lH -D -Dg /srv/g1 -s overlay2\n',
    );
    const why = 'only fd:// and unix://<path> pass, because any local user who reaches another endpoint is root';
    const r = pf1(h);
    expect(r.details('PF1')).toEqual([
      `  PF1 docker.service ExecStart in /lib/systemd/system/docker.service: the daemon serves its API at tcp://0.0.0.0:2375: ${why}`,
      `  PF1 docker.service ExecStart in /lib/systemd/system/docker.service: the daemon serves its API at tcp://0.0.0.0:2376: ${why}`,
      `  PF1 docker.service ExecStart in /lib/systemd/system/docker.service: the daemon serves its API at tcp://0.0.0.0:2377: ${why}`,
    ]);
    expect(r.line('PF1')).toContain('under /srv/g1 (docker.service ExecStart in /lib/systemd/system/docker.service), /srv/docker/engine');

    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -DH\n');
    expect(pf1(h).line('PF1')).toBe('PF1 REFUSE could not measure: expected every read answers; measured docker.service ExecStart in /lib/systemd/system/docker.service ends at -DH');
  });

  it('reads the Listen lines of every socket unit that hands sockets to docker.service (re-check r3, F4)', () => {
    const h = active(stateM());
    h.file('/lib/systemd/system/docker.service', '[Service]\nSockets=extra.socket\nExecStart=/usr/bin/dockerd -H fd://\n');
    h.file('/etc/systemd/system/extra.socket', '[Socket]\nListenStream=0.0.0.0:2380\n');
    h.file('/etc/systemd/system/other.socket', '[Socket]\nListenStream=2381\nService=docker.service\n');
    h.file('/etc/systemd/system/unrelated.socket', '[Socket]\nListenStream=2382\nService=foo.service\n');
    h.file('/etc/systemd/system/moved.socket', '[Socket]\nListenStream=2383\nService=docker.service\n');
    h.file('/etc/systemd/system/moved.socket.d/away.conf', '[Socket]\nService=foo.service\n');
    const why = 'only fd:// and unix://<path> pass, because any local user who reaches another endpoint is root';
    const r = pf1(h);
    // moved.socket too: the Service= of a drop-in does not take it from docker.service (#190 r2).
    expect(r.details('PF1')).toEqual([
      `  PF1 extra.socket ListenStream in /etc/systemd/system/extra.socket: the daemon serves its API at 0.0.0.0:2380: ${why}`,
      `  PF1 moved.socket ListenStream in /etc/systemd/system/moved.socket: the daemon serves its API at 2383: ${why}`,
      `  PF1 other.socket ListenStream in /etc/systemd/system/other.socket: the daemon serves its API at 2381: ${why}`,
    ]);
    expect(r.line('PF1')).toContain('1 config file(s) and docker.socket, extra.socket, moved.socket, other.socket;');

    // An empty Sockets= clears nothing (systemd has no reset for it), and a later Sockets= adds names.
    h.file('/etc/systemd/system/docker.service.d/no-extra.conf', '[Service]\nSockets=\n');
    h.file('/etc/systemd/system/docker.service.d/zz-more.conf', '[Service]\nSockets=more.socket\n');
    h.file('/etc/systemd/system/more.socket', '[Socket]\nListenStream=2384\n');
    expect(pf1(h).details('PF1')).toEqual(
      [['extra.socket', '0.0.0.0:2380'], ['more.socket', '2384'], ['moved.socket', '2383'], ['other.socket', '2381']].map(
        ([unit, at]) => `  PF1 ${unit} ListenStream in /etc/systemd/system/${unit}: the daemon serves its API at ${at}: ${why}`,
      ),
    );
  });

  /** A live docker.service, and socket units that this block's cases add. */
  function dockerHost(service = '[Service]\nExecStart=/usr/bin/dockerd -H fd://\n'): FakeHost {
    return active(stateM()).file('/lib/systemd/system/docker.service', service);
  }
  // A line names the file it is in, the unit's own file included (#190 r3).
  const served = (unit: string, at: string, file = `/etc/systemd/system/${unit}`): string =>
    `  PF1 ${unit} ListenStream in ${file}: the daemon serves its API at ${at}: only fd:// and unix://<path> pass, because any local user who reaches another endpoint is root`;

  it('reads the lines that systemd applies: only those of the unit\'s own section (#190 r1)', () => {
    const Z = '/etc/systemd/system/my-.socket.d/z.conf';
    const withDropin = (text: string): string[] => {
      const h = dockerHost();
      h.file('/etc/systemd/system/my-x.socket', '[Socket]\nListenStream=2381\nService=docker.service\n').file(Z, text);
      return pf1(h).details('PF1');
    };
    for (const ignored of [
      '[Unit]\nListenStream=2382\n',
      '[X-Mine]\nListenStream=2382\n',
      '[socket]\nListenStream=2382\n',
      'ListenStream=2382\n',
      // A header with no closing bracket ends the file.
      '[Unit\n[Socket]\nListenStream=2382\n',
      // A backslash before a CRLF line end joins the next line.
      '[Socket]\nFileDescriptorName=a\\\r\nListenStream=2382\n',
    ]) {
      expect(withDropin(ignored), ignored).toEqual([served('my-x.socket', '2381')]);
    }
    for (const applied of [
      '[Unit]\nDescription=x\n[Socket]\nListenStream=2382\n',
      '\ufeff[Socket]\r\nListenStream=2382\r\n',
      // A carriage return alone, and a NUL after a line feed, end a line too.
      '[Socket]\rListenStream=2382\r',
      '[Socket]\n\0ListenStream=2382\n\0',
    ]) {
      expect(withDropin(applied), applied).toEqual([served('my-x.socket', '2381'), served('my-x.socket', '2382', Z)]);
    }
  });

  it('counts the command lines that the variables of an ExecStart give before it forms them, and refuses over 1,024 (#190 r3)', () => {
    const unit = '/lib/systemd/system/docker.service';
    const env = (name: string, n: number): string => Array.from({ length: n }, (_, i) => `Environment=${name}=--x-${name}${i}`).join('\n');
    const engine = (a: number, b: number): FakeHost =>
      active(baseHost()).file(unit, `[Service]\n${env('A', a)}\n${env('B', b)}\nExecStart=/usr/bin/dockerd -H fd:// $A $B\n`);
    const refused = (where: string, value: string, count: number, names: string): string =>
      `PF1 REFUSE could not measure: expected every read answers; measured ${where} (${value}) gives ${count} command lines, one ` +
      `for each value of ${names}, more than 1024: judge it by hand`;
    // 32 x 32 is the cap: every one is formed and judged. One more value of A is over it.
    expect(pf1(engine(32, 32)).line('PF1')).not.toMatch(/command lines/);
    expect(pf1(engine(33, 32)).line('PF1')).toBe(refused(`docker.service ExecStart in ${unit}`, '/usr/bin/dockerd -H fd:// $A $B', 1056, 'A, B'));
    // A value in a drop-in counts, and so does the empty value of a name that the unit's own file does not set.
    const dropped = engine(32, 32).file('/etc/systemd/system/docker.service.d/z.conf', '[Service]\nEnvironment=A=--more\n');
    expect(pf1(dropped).line('PF1')).toContain('gives 1056 command lines, one for each value of A, B');
    const names = 'CDEFGHIJKLM'.split('');
    const vars = names.map((n) => `$${n}`).join(' ');
    const many = active(baseHost()).file(unit, `[Service]\nExecStart=/usr/bin/dockerd -H fd:// ${vars}\n`);
    many.file('/etc/systemd/system/docker.service.d/z.conf', `[Service]\n${names.map((n) => `Environment=${n}=--x`).join('\n')}\n`);
    expect(pf1(many).line('PF1')).toBe(refused(`docker.service ExecStart in ${unit}`, `/usr/bin/dockerd -H fd:// ${vars}`, 2048, names.join(', ')));
    // An ExecStart in a drop-in is named by its file, and a value longer than 200 characters is cut. P and Q are set only in
    // the drop-in, so each one has the empty value too: 34 x 33.
    const long = engine(1, 1).file('/etc/systemd/system/docker.service.d/y.conf',
      `[Service]\n${env('P', 33)}\n${env('Q', 32)}\nExecStart=/usr/bin/dockerd -H fd:// $P $Q ${'w'.repeat(300)}\n`);
    const value = `/usr/bin/dockerd -H fd:// $P $Q ${'w'.repeat(300)}`.slice(0, 200);
    expect(pf1(long).line('PF1')).toBe(refused('docker.service ExecStart in /etc/systemd/system/docker.service.d/y.conf', value, 1122, 'P, Q'));
  });

  it('names why it reads a config file that a command line names (#190 r3)', () => {
    const h = active(baseHost());
    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd:// --config-file /etc/docker/alt.json\n');
    h.file('/etc/docker/alt.json', '{}', { uid: 1500 });
    expect(pf1(h).details('PF1')).toEqual([
      '  PF1 /etc/docker/alt.json (0644 1500:0) is owned by uid 1500, not root: PF1 reads it (docker.service ExecStart in ' +
        "/lib/systemd/system/docker.service --config-file), so it must be root's alone",
    ]);
    // A path read for two reasons is named once, with the first: here the flag's data root before the config file's.
    const twice = active(baseHost()).dir('/srv/d', { mode: '0775', gid: 999 });
    twice.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd:// --data-root /srv/d\n');
    twice.file('/etc/docker/daemon.json', '{"data-root": "/srv/d"}\n');
    expect(pf1(twice).details('PF1')).toEqual([
      '  PF1 /srv/d (0775 0:999) gives group write: PF1 reads it (data root /srv/d: docker.service ExecStart in ' +
        "/lib/systemd/system/docker.service), so it must be root's alone",
    ]);
  });

  it('keeps a refusal whatever a drop-in adds: each Service=, ExecStart= and variable counts with each default (#190 r2)', () => {
    const E = '/etc/systemd/system';
    // systemd ignores all of these but the last two, which move the socket: refused all the same, and a person decides.
    const services = ['', 'docker', '/etc/systemd/system/other.service', 'other@.service', 'other.service more.service',
      'other-%I.service', 'other-%Z.service', '.service', 'other.service', 'other@one.service'];
    const h = dockerHost();
    services.forEach((value, n) => {
      h.file(`${E}/my${n}-x.socket`, `[Socket]\nListenStream=${3000 + n}\nService=docker.service\n`);
      h.file(`${E}/my${n}-.socket.d/z.conf`, `[Socket]\nService=${value}\n`);
      h.file(`${E}/no${n}-x.socket`, `[Socket]\nListenStream=${4000 + n}\nService=foo.service\n`);
      h.file(`${E}/no${n}-.socket.d/z.conf`, `[Socket]\nService=${value}\n`);
    });
    expect(pf1(h).details('PF1')).toEqual(services.map((_, n) => served(`my${n}-x.socket`, `${3000 + n}`)));
    // The service of the socket's own name counts beside a Service=.
    const named = dockerHost().link('/lib/systemd/system/dkr.service', 'docker.service');
    named.file(`${E}/dkr.socket`, '[Socket]\nListenStream=2375\n').file(`${E}/dkr.socket.d/z.conf`, '[Socket]\nService=foo.service\n');
    expect(pf1(named).details('PF1')).toEqual([served('dkr.socket', '2375')]);

    const tcp = 'tcp://0.0.0.0:2375';
    const exec = served('docker.service', tcp, '/lib/systemd/system/docker.service').replace('ListenStream', 'ExecStart');
    const json = exec.replace('docker.service ExecStart in /lib/systemd/system/docker.service', '/etc/docker/daemon.json hosts');
    const plugin = '  PF1 /var/lib/docker/plugins/x: a Docker plugin, which this checker does not judge';
    const rows: Array<[string, string, string, (host: FakeHost) => void]> = [
      // [docker.service's own lines, the drop-in's lines, the finding that stays, the rest of the host]
      [`ExecStart=/usr/bin/dockerd -H ${tcp}`, 'ExecStart=\nExecStart=/usr/bin/dockerd -H fd://', exec, () => undefined],
      [`Environment="OPTS=-H ${tcp}"\nExecStart=/usr/bin/dockerd $OPTS`, 'Environment=OPTS=', exec, () => undefined],
      [`Environment=AT=${tcp}\nExecStart=/usr/bin/dockerd -H \${AT}`, 'EnvironmentFile=/etc/default/docker', exec,
        (host) => host.file('/etc/default/docker', 'AT=fd://\n')],
      ['ExecStart=/usr/bin/dockerd -H $AT', 'Environment=AT=fd://', '', () => undefined],
      ['ExecStart=/usr/bin/dockerd', 'ExecStart=\nExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json', json,
        (host) => host.file('/etc/docker/daemon.json', `{"hosts": ["${tcp}"]}`).file('/etc/docker/alt.json', '{}')],
      ['ExecStart=/usr/bin/dockerd', 'ExecStart=\nExecStart=/usr/bin/dockerd --data-root=/srv/empty', plugin,
        (host) => host.dir('/var/lib/docker/plugins/x').dir('/srv/empty')],
      ['ExecStart=/usr/bin/dockerd --data-root=/srv/empty', 'ExecStart=\nExecStart=/usr/bin/dockerd', plugin,
        (host) => host.dir('/var/lib/docker/plugins/x').dir('/srv/empty')],
      // An empty ExecStart= with nothing after it, and no ExecStart= in the unit's own file: dockerd's defaults.
      ['ExecStart=/usr/bin/dockerd --data-root=/srv/empty', 'ExecStart=', plugin,
        (host) => host.dir('/var/lib/docker/plugins/x').dir('/srv/empty')],
      // One command line reads a config file that names a root; the other reads one that names none, so it uses the default.
      ['ExecStart=/usr/bin/dockerd', 'ExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json', plugin,
        (host) => host.file('/etc/docker/daemon.json', '{"data-root": "/srv/empty"}').file('/etc/docker/alt.json', '{}')
          .dir('/var/lib/docker/plugins/x').dir('/srv/empty')],
      ['', 'ExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json', json,
        (host) => host.file('/etc/docker/daemon.json', `{"hosts": ["${tcp}"]}`).file('/etc/docker/alt.json', '{}')],
    ];
    for (const [own, dropin, stays, rest] of rows) {
      const engine = active(baseHost()).file('/lib/systemd/system/docker.service', `[Service]\n${own}\n`);
      rest(engine);
      engine.file(`${E}/docker.service.d/z.conf`, `[Service]\n${dropin}\n`);
      const r = pf1(engine);
      expect(r.line('PF1'), `${own} with ${dropin}`).toMatch(/^PF1 REFUSE /);
      if (stays) expect(r.details('PF1'), `${own} with ${dropin}`).toContain(stays);
    }
    // A command line that names its own data root and config file does not use the default ones.
    const own = active(baseHost()).dir('/var/lib/docker/plugins/x').dir('/srv/empty').file('/etc/docker/alt.json', '{}');
    own.file('/etc/docker/daemon.json', `{"hosts": ["${tcp}"]}`);
    own.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json --data-root=/srv/empty\n');
    expect(pf1(own).details('PF1')).toEqual([]);
    // A variable that the unit's own file sets has no empty default.
    const set = active(baseHost()).dir('/var/lib/docker/plugins/x').dir('/srv/empty');
    set.file('/lib/systemd/system/docker.service', '[Service]\nEnvironment=ROOT=/srv/empty\nExecStart=/usr/bin/dockerd --data-root=${ROOT}\n');
    expect(pf1(set).line('PF1')).toMatch(/^PF1 PASS /);
    // Two values of a variable give two command lines, and a finding that both give is listed once.
    const twice = active(baseHost());
    twice.file('/lib/systemd/system/docker.service', `[Service]\nEnvironment=OPTS=--debug\nExecStart=/usr/bin/dockerd -H ${tcp} $OPTS\n`);
    twice.file(`${E}/docker.service.d/z.conf`, '[Service]\nEnvironment=OPTS=\n');
    expect(pf1(twice).details('PF1').filter((line) => line === exec)).toHaveLength(1);
  });

  it('drops comment lines before it joins continued lines, as systemd does (#190 r1)', () => {
    const tcp = dockerHost('[Service]\nExecStart=/usr/bin/dockerd \\\n# a note\n  ; another\n  -H tcp://0.0.0.0:2375\n');
    expect(pf1(tcp).details('PF1')).toEqual([served('docker.service', 'tcp://0.0.0.0:2375', '/lib/systemd/system/docker.service').replace('ListenStream', 'ExecStart')]);
    // A comment that ends in a backslash does not take the next line with it, and an escaped backslash joins nothing.
    for (const text of ['[Socket]\n# a note \\\nListenStream=2375\n', '[Socket]\nFileDescriptorName=a\\\\\nListenStream=2375\n']) {
      const h = dockerHost();
      h.file('/lib/systemd/system/docker.socket', text);
      expect(pf1(h).details('PF1'), text).toEqual([served('docker.socket', '2375', '/lib/systemd/system/docker.socket')]);
    }
  });

  it('judges an instance that only a drop-in folder names, and reads a template as any of its instances loads it (#190 r1)', () => {
    const h = dockerHost();
    h.file('/etc/systemd/system/my-x@.socket', '[Socket]\nListenStream=/run/%i.sock\nService=docker.service\n');
    h.link('/etc/systemd/system/sockets.target.wants/my-x@one.socket', '../my-x@.socket');
    expect(pf1(h).details('PF1')).toEqual([]);
    // The instance's own folder, and a dash prefix's folder for the same instance.
    h.file('/etc/systemd/system/my-x@one.socket.d/p.conf', '[Socket]\nListenStream=2375\n');
    h.file('/etc/systemd/system/my-@two.socket.d/p.conf', '[Socket]\nListenStream=2376\n');
    const E = '/etc/systemd/system';
    expect(pf1(h).details('PF1')).toEqual([
      served('my-x@one.socket', '2375', `${E}/my-x@one.socket.d/p.conf`),
      served('my-x@two.socket', '2376', `${E}/my-@two.socket.d/p.conf`),
    ]);
    // A folder for every instance of the prefix applies to each instance: one a .wants link names, or one started by hand.
    h.file('/etc/systemd/system/my-@.socket.d/q.conf', '[Socket]\nListenStream=2377\n');
    expect(pf1(h).details('PF1')).toContain(served('my-x@.socket', '2377', `${E}/my-@.socket.d/q.conf`));
    // A folder of an instance that no template serves is no unit.
    const none = dockerHost();
    none.file('/etc/systemd/system/gone@one.socket.d/p.conf', '[Socket]\nService=docker.service\nListenStream=2378\n');
    expect(pf1(none).details('PF1')).toEqual([]);
    // A folder of another template's instance, or of another type, names no instance of this template.
    none.file('/etc/systemd/system/my-x@.socket', '[Socket]\nListenStream=2379\nService=docker.service\n');
    none.file('/etc/systemd/system/my-x@two.service.d/p.conf', '[Service]\n');
    expect(pf1(none).details('PF1')).toEqual([served('my-x@.socket', '2379')]);
  });

  it('follows an alias of docker.service, and refuses a socket unit with drop-ins under an alias name (#190 r1)', () => {
    const E = '/etc/systemd/system';
    // Service= names a link to docker.service; with no Service=, the socket's own service name does.
    for (const service of ['Service=dkr.service\n', '']) {
      const h = dockerHost();
      h.link('/lib/systemd/system/dkr.service', 'docker.service');
      h.file(`${E}/dkr.socket`, `[Socket]\nListenStream=2375\n${service}`);
      expect(pf1(h).details('PF1'), service).toEqual([served('dkr.socket', '2375')]);
    }
    // docker.service is itself the alias: its settings, and the target's drop-ins, are read under the target's name.
    const turned = active(stateM());
    turned.link(`${E}/docker.service`, '/lib/systemd/system/engine.service');
    turned.file('/lib/systemd/system/engine.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd://\n');
    turned.file(`${E}/engine.service.d/tcp.conf`, '[Service]\nExecStart=\nExecStart=/usr/bin/dockerd -H tcp://0.0.0.0:2375\n');
    turned.file(`${E}/x.socket`, '[Socket]\nListenStream=2376\nService=engine.service\n');
    expect(pf1(turned).details('PF1')).toEqual([
      served('docker.service', 'tcp://0.0.0.0:2375', `${E}/engine.service.d/tcp.conf`).replace('ListenStream', 'ExecStart'),
      served('x.socket', '2376'),
    ]);

    // A drop-in under an alias's name (its own, its dash prefix's, or an instance's of an alias template) applies to the unit.
    const why = (file: string, alias: string, unit: string): string =>
      `  PF1 ${file}: it applies to ${unit} through its alias ${alias}, and this checker does not read an alias's drop-ins: move it to ${unit}.d`;
    const port = '[Socket]\nListenStream=2375\n';
    for (const folder of ['al-x.socket.d', 'al-.socket.d']) {
      const h = dockerHost();
      h.file('/lib/systemd/system/real.socket', '[Socket]\nListenStream=/run/r.sock\n');
      h.file(`${E}/real.socket.d/q.conf`, '[Socket]\nService=docker.service\n');
      h.link(`${E}/al-x.socket`, '/lib/systemd/system/real.socket');
      expect(pf1(h).details('PF1'), folder).toEqual([]);
      h.file(`${E}/${folder}/p.conf`, port);
      expect(pf1(h).details('PF1'), folder).toEqual([why(`${E}/${folder}/p.conf`, 'al-x.socket', 'real.socket')]);
    }
    // An alias template: a folder of one instance, of one instance of its dash prefix, and of every instance of the prefix.
    for (const folder of ['al-x@one.socket.d', 'al-@one.socket.d', 'al-@.socket.d']) {
      const h = dockerHost();
      h.file('/lib/systemd/system/real@.socket', '[Socket]\nListenStream=/run/%i.sock\n');
      h.link(`${E}/al-x@.socket`, '/lib/systemd/system/real@.socket');
      h.file(`${E}/${folder}/p.conf`, port);
      expect(pf1(h).details('PF1'), folder).toEqual([why(`${E}/${folder}/p.conf`, 'al-x@.socket', 'real@.socket')]);
    }

    // An alias of docker.service: its drop-ins are refused. Those of an alias of another service are PF5's, not PF1's.
    const engine = dockerHost();
    engine.link('/lib/systemd/system/dkr.service', 'docker.service');
    engine.file(`${E}/dkr.service.d/p.conf`, '[Service]\nExecStart=\nExecStart=/usr/bin/dockerd -H tcp://0.0.0.0:2375\n');
    engine.file('/lib/systemd/system/job.service', '[Service]\nExecStart=/usr/bin/true\n');
    engine.link('/lib/systemd/system/al-x.service', 'job.service');
    engine.file(`${E}/al-x.service.d/p.conf`, '[Service]\nNice=5\n');
    expect(pf1(engine).details('PF1')).toEqual([why(`${E}/dkr.service.d/p.conf`, 'dkr.service', 'docker.service')]);

    // An instance of an alias template is the same instance of the template it names, with that template's drop-ins.
    const instance = dockerHost('[Service]\nSockets=al-x@one.socket\nExecStart=/usr/bin/dockerd -H fd://\n');
    instance.file('/lib/systemd/system/real@.socket', '[Socket]\nListenStream=/run/%i.sock\n');
    instance.link(`${E}/al-x@.socket`, '/lib/systemd/system/real@.socket');
    instance.file(`${E}/real@.socket.d/p.conf`, port);
    expect(pf1(instance).details('PF1')).toEqual([served('al-x@one.socket', '2375', `${E}/real@.socket.d/p.conf`)]);

    // No alias: a link to a file outside the search path is a unit of its own name, and a folder that both names share is read.
    const linked = dockerHost();
    linked.file('/opt/real.socket', '[Socket]\nListenStream=/run/r.sock\nService=docker.service\n');
    linked.link(`${E}/al-x.socket`, '/opt/real.socket');
    linked.file(`${E}/al-.socket.d/p.conf`, port);
    expect(pf1(linked).details('PF1')).toEqual([served('al-x.socket', '2375', `${E}/al-.socket.d/p.conf`)]);
    const shared = dockerHost();
    shared.file('/lib/systemd/system/al-real.socket', '[Socket]\nListenStream=/run/r.sock\nService=docker.service\n');
    shared.link(`${E}/al-x.socket`, '/lib/systemd/system/al-real.socket');
    shared.file(`${E}/al-.socket.d/p.conf`, port);
    expect(pf1(shared).details('PF1')).toEqual([served('al-real.socket', '2375', `${E}/al-.socket.d/p.conf`)]);
  });

  it('expands the specifiers in a Service= or Sockets= name, and takes one it cannot know as docker\'s (#190 r1)', () => {
    const E = '/etc/systemd/system';
    const cases: Array<[string, string, boolean]> = [
      // [the socket unit, its Service=, whether the socket is docker.service's]
      ['docker@x.socket', '%p.service', true],
      ['my-docker.socket', '%j.service', true],
      ['x@docker.socket', '%i.service', true],
      ['my@.socket', '%i.service', true],
      ['docker-x.socket', '%p.service', false],
      ['docker-x.socket', '%N.service', false],
      ['my@one.socket', 'my@%i.service', false],
      ['my.socket', '%H.service', true],
      ['my.socket', 'other-%H.service', false],
    ];
    for (const [unit, service, docker] of cases) {
      const h = dockerHost();
      h.file(`${E}/${unit}`, `[Socket]\nListenStream=2375\nService=${service}\n`);
      expect(pf1(h).details('PF1'), `${unit} ${service}`).toEqual(docker ? [served(unit, '2375')] : []);
    }
    // Service= can name an alias of docker.service through a specifier too.
    const alias = dockerHost();
    alias.link('/lib/systemd/system/dkr.service', 'docker.service');
    alias.file(`${E}/dkr@x.socket`, '[Socket]\nListenStream=2375\nService=%p.service\n');
    expect(pf1(alias).details('PF1')).toEqual([served('dkr@x.socket', '2375')]);
    const sockets = dockerHost('[Service]\nSockets=%p-api.socket\nExecStart=/usr/bin/dockerd -H fd://\n');
    sockets.file(`${E}/docker-api.socket`, '[Socket]\nListenStream=2376\n');
    sockets.file(`${E}/other-api.socket`, '[Socket]\nListenStream=2377\n');
    expect(pf1(sockets).details('PF1')).toEqual([served('docker-api.socket', '2376')]);
  });

  it('refuses when a listed unit file or drop-in is gone at its read; a mask and a dangling link are empty (#190 r1)', () => {
    const h = dockerHost();
    h.file('/etc/systemd/system/my-x.socket', '[Socket]\nListenStream=/run/x.sock\nService=docker.service\n');
    h.file('/etc/systemd/system/my-.socket.d/p.conf', '[Socket]\nListenStream=2375\n');
    const gone = (file: string): string[] => ['entry = preflight.FixtureHost._entry',
      `preflight.FixtureHost._entry = lambda self, path: None if path == '${file}' else entry(self, path)`];
    const out = runPatchedOut(h, gone('/etc/systemd/system/my-.socket.d/p.conf'), 'PF1');
    expect(out).toMatch(/^PF1 REFUSE .*\/etc\/systemd\/system\/my-\.socket\.d\/p\.conf was listed, and is gone/m);
    const empty = dockerHost();
    empty.paths['/dev/null'] = { kind: 'char', uid: 0, gid: 0, mode: '0666' };
    empty.file('/etc/systemd/system/my-x.socket', '[Socket]\nListenStream=/run/x.sock\nService=docker.service\n');
    empty.link('/etc/systemd/system/my-x.socket.d/mask.conf', '/dev/null');
    empty.link('/etc/systemd/system/my-x.socket.d/dangling.conf', '/etc/nowhere.conf');
    const r = pf1(empty);
    expect(r.line('PF1')).not.toContain('is gone');
    expect(r.details('PF1').filter((d) => d.includes('serves its API'))).toEqual([]);
  });

  it('refuses when a drop-in folder is gone between its listing and its read (#190 r2)', () => {
    const h = dockerHost();
    const folder = '/etc/systemd/system/my-.socket.d';
    h.file('/etc/systemd/system/my-x.socket', '[Socket]\nListenStream=/run/x.sock\nService=docker.service\n');
    h.file(`${folder}/p.conf`, '[Socket]\nListenStream=2375\n');
    const out = runPatchedOut(h, [
      'listdir, entry, listed = preflight.FixtureHost.listdir, preflight.FixtureHost._entry, []',
      'def once(self, path):',
      `    out = listdir(self, path)`,
      `    listed.extend([path] if path == '${folder}' else [])`,
      '    return out',
      'preflight.FixtureHost.listdir = once',
      `preflight.FixtureHost._entry = lambda self, path: None if listed and path.startswith('${folder}') else entry(self, path)`,
    ], 'PF1');
    expect(out).toMatch(/^PF1 REFUSE .*\/etc\/systemd\/system\/my-\.socket\.d\/p\.conf was listed, and is gone/m);
  });

  it('reads every drop-in in a folder that applies, whatever its name or folder: no order, and no shadowing (#190 r2)', () => {
    const E = '/etc/systemd/system';
    const set = '[Socket]\nListenStream=2381\n';
    const reset = '[Socket]\nListenStream=\nListenStream=/run/my.sock\n';
    const withFiles = (files: Record<string, string>): string[] => {
      const h = dockerHost();
      h.file(`${E}/my-x.socket`, '[Socket]\nListenStream=/run/my.sock\nService=docker.service\n');
      for (const [file, text] of Object.entries(files)) h.file(file, text);
      return pf1(h).details('PF1').filter((line) => line.includes('my-x.socket'));
    };
    // A reset in a later file, in an earlier one, and in one of the same name in a folder of higher or lower precedence.
    const pairs: Array<[string, string]> = [
      [`${E}/my-x.socket.d/10.conf`, `${E}/my-.socket.d/20.conf`],
      [`${E}/my-x.socket.d/20.conf`, `${E}/my-.socket.d/10.conf`],
      [`${E}/my-x.socket.d/x.conf`, `${E}/my-.socket.d/x.conf`],
      [`${E}/my-.socket.d/x.conf`, `${E}/my-x.socket.d/x.conf`],
      ['/usr/lib/systemd/system/my-x.socket.d/x.conf', `${E}/my-.socket.d/x.conf`],
      [`${E}/socket.d/x.conf`, '/usr/lib/systemd/system/my-.socket.d/x.conf'],
      ['/usr/lib/systemd/system/socket.d/x.conf', `${E}/socket.d/x.conf`],
    ];
    for (const [file, other] of pairs) {
      expect(withFiles({ [file]: set, [other]: reset }), `${file}, reset in ${other}`).toEqual([served('my-x.socket', '2381', file)]);
    }
    // Only a name that ends in .conf and is not hidden is a drop-in.
    for (const name of ['z.conf~', 'z.txt', 'conf', '.z.conf']) {
      expect(withFiles({ [`${E}/my-x.socket.d/${name}`]: set }), name).toEqual([]);
    }
  });

  it('applies the drop-ins of each dash prefix of a dashed socket unit, as systemd does (later_S8a4_notes)', () => {
    const why = 'only fd:// and unix://<path> pass, because any local user who reaches another endpoint is root';
    const h = active(stateM());
    h.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd://\n');
    h.file('/etc/systemd/system/my-dock-api.socket', '[Socket]\nListenStream=/run/my.sock\n');
    expect(pf1(h).details('PF1')).toEqual([]);

    // The shortest prefix (my-.socket.d) hands its sockets to docker.service; the longer one (my-dock-.socket.d) opens a port.
    h.file('/etc/systemd/system/my-.socket.d/hand.conf', '[Socket]\nService=docker.service\n', { mode: '0646' });
    h.file('/etc/systemd/system/my-dock-.socket.d/port.conf', '[Socket]\nListenStream=0.0.0.0:2381\n');
    const r = pf1(h);
    expect(r.details('PF1')).toEqual([
      `  PF1 my-dock-api.socket ListenStream in /etc/systemd/system/my-dock-.socket.d/port.conf: the daemon serves its API at 0.0.0.0:2381: ${why}`,
      '  PF1 /etc/systemd/system/my-.socket.d/hand.conf (0646 0:0) gives other write: PF1 reads it (a unit file of my-dock-api.socket), so it must be root\'s alone',
    ]);
    expect(r.line('PF1')).toContain('and docker.socket, my-dock-api.socket;');

    // A double dash: the prefixes are my-- and my- (one trailing dash is cut, once). A leading dash makes no prefix.
    const e = active(stateM());
    e.file('/lib/systemd/system/docker.service', '[Service]\nExecStart=/usr/bin/dockerd -H fd://\n');
    e.file('/etc/systemd/system/my--x.socket', '[Socket]\nListenStream=/run/x.sock\n');
    e.file('/etc/systemd/system/my-.socket.d/hand.conf', '[Socket]\nService=docker.service\n');
    e.file('/etc/systemd/system/my--.socket.d/port.conf', '[Socket]\nListenStream=2382\n');
    e.file('/etc/systemd/system/-x.socket', '[Socket]\nListenStream=/run/y.sock\n');
    e.file('/etc/systemd/system/-.socket.d/hand.conf', '[Socket]\nService=docker.service\nListenStream=2383\n');
    expect(pf1(e).details('PF1')).toEqual([served('my--x.socket', '2382', '/etc/systemd/system/my--.socket.d/port.conf')]);
  });

  it('reads an instance socket from its template: the template\'s unit file, its drop-ins and its prefix\'s', () => {
    const h = active(stateM());
    h.file('/lib/systemd/system/docker.service', '[Service]\nSockets=my-api@one.socket\nExecStart=/usr/bin/dockerd -H fd://\n');
    h.file('/etc/systemd/system/my-api@.socket', '[Socket]\nListenStream=2390\n');
    h.file('/etc/systemd/system/my-api@.socket.d/a.conf', '[Socket]\nListenStream=2391\n');
    h.file('/etc/systemd/system/my-@one.socket.d/b.conf', '[Socket]\nListenStream=2392\n');
    h.file('/etc/systemd/system/my-@two.socket.d/c.conf', '[Socket]\nListenStream=2393\n');
    const dropins = [
      served('my-api@one.socket', '2391', '/etc/systemd/system/my-api@.socket.d/a.conf'),
      served('my-api@one.socket', '2392', '/etc/systemd/system/my-@one.socket.d/b.conf'),
    ];
    expect(pf1(h).details('PF1')).toEqual([served('my-api@one.socket', '2390', '/etc/systemd/system/my-api@.socket'), ...dropins]);
    // An instance's own file is loaded in place of its template's; the template's drop-ins still apply.
    h.file('/usr/lib/systemd/system/my-api@one.socket', '[Socket]\nListenStream=2394\n');
    expect(pf1(h).details('PF1')).toEqual([served('my-api@one.socket', '2394', '/usr/lib/systemd/system/my-api@one.socket'), ...dropins]);
  });

  it('reads the config file that a running dockerd names on its command line', () => {
    const h = active(stateM());
    h.proc(3001, 'Name:\tdockerd\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n');
    h.file('/proc/3001/cmdline', '/usr/bin/dockerd\0--config-file\0/etc/docker/run.json\0');
    h.file('/etc/docker/run.json', '{"data-root": "/srv/dock4", "hosts": ["tcp://127.0.0.1:2375"]}\n');
    h.dir('/srv/dock4/containers', { mode: '0710' });
    const r = pf1(h);
    expect(r.line('PF1')).toContain('0 container(s) read from disk under /srv/dock4 (/etc/docker/run.json data-root)');
    expect(r.details('PF1')).toEqual([
      '  PF1 /etc/docker/run.json hosts: the daemon serves its API at tcp://127.0.0.1:2375: only fd:// and unix://<path> ' +
        'pass, because any local user who reaches another endpoint is root',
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
      '2 container(s) read from disk under /srv/dock2 (docker.service ExecStart in /lib/systemd/system/docker.service), /srv/docker/engine (/etc/docker/daemon.json data-root)',
    );
    expect(r.details('PF1')).toEqual([`  PF1 ${label}: restart policy always, and its name and image ID are not on the owner's list`]);
  });

  it('reads daemon.json as it is: absent means the default root, graph counts, and a malformed file refuses', () => {
    const none = baseHost();
    expect(pf1(none).line('PF1')).toContain(
      '0 container(s) read from disk under /var/lib/docker (default data root: docker.service has no unit file of its own, and no dockerd runs)',
    );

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

describe('PF1 and PF5: a line never clears a refusal (#190 r2)', () => {
  // Generated hosts: unit files, drop-ins, config files and data roots at random, from a fixed seed. Each host is
  // judged, then judged again with one more drop-in in any folder, or with one more line in a drop-in that is there.
  const DRIVER = String.raw`
import copy, json, posixpath, random, sys
sys.path.insert(0, sys.argv[1])
import preflight as pf

base = json.load(open(sys.argv[2]))
dirs = ('/etc/systemd/system', '/run/systemd/system', '/usr/lib/systemd/system')
sockets = ('docker.socket', 'my-x.socket', 'my-x@.socket', 'my-x@one.socket', 'dkr.socket')
services = ('docker.service', 'job-x.service', 'job-x@.service', 'job-x@one.service', 'job-.service')
lines = {
    'socket': ['ListenStream=2375', 'ListenStream=/run/x.sock', 'ListenStream=', 'Service=docker.service', 'Service=dkr.service',
               'Service=foo.service', 'Service=', 'Service=docker', 'Service=%p.service', 'Service=foo@.service'],
    'docker': ['ExecStart=', 'ExecStart=/usr/bin/dockerd -H fd://', 'ExecStart=/usr/bin/dockerd -H tcp://0.0.0.0:2375',
               'ExecStart=/usr/bin/dockerd $OPTS', 'ExecStart=/usr/bin/dockerd -H $AT', 'ExecStart=/usr/bin/dockerd --data-root=/srv/a',
               'ExecStart=/usr/bin/dockerd --config-file=/etc/docker/alt.json', 'Environment="OPTS=-H tcp://0.0.0.0:2375"',
               'Environment=OPTS=', 'Environment=AT=fd://', 'Environment=', 'EnvironmentFile=/etc/default/docker',
               'Sockets=my-x.socket', 'Sockets='],
    'service': ['User=mdone', 'User=1000', 'User=root', 'User=', 'User=www', 'DynamicUser=yes', 'DynamicUser=no',
                'PermissionsStartOnly=yes', 'PermissionsStartOnly=', 'PermissionsStartOnly=no', 'PermissionsStartOnly=junk',
                'StandardOutput=append:/etc/x', 'StandardOutput=', 'StandardOutput=journal', 'Group=adm', 'Group=',
                'AmbientCapabilities=CAP_NET_ADMIN', 'AmbientCapabilities=', 'ExecStart=/home/mdone/job', 'ExecStart=',
                'ExecStartPre=/home/mdone/pre', 'ExecStart=+/home/mdone/job', 'ExecStart=/usr/bin/true'],
}
rng = random.Random(190)

def put(paths, path, **entry):
    parent = posixpath.dirname(path)
    if parent not in paths:
        put(paths, parent, kind='dir', mode='0755')
    paths[path] = {'kind': 'file', 'uid': 0, 'gid': 0, 'mode': '0644', **entry}

def text(unit, most):
    kind = 'socket' if unit.endswith('socket') else 'docker' if unit.startswith(('docker', 'dkr')) else 'service'
    own = kind.capitalize() if kind != 'docker' else 'Service'
    section = rng.choice([own] * 9 + ['Unit'])
    return '[%s]\n%s\n' % (section, '\n'.join(rng.choice(lines[kind]) for _ in range(rng.randint(1, most))))

def dropin(paths):
    unit = rng.choice(sockets + services)
    folder = rng.choice(pf.dropin_names(unit) + [unit.rpartition('.')[2]])
    path = '%s/%s.d/%s.conf' % (rng.choice(dirs), folder, rng.choice('az'))
    if path in paths:
        return None
    put(paths, path, content=text(unit, 3))
    return path

def verdicts(paths):
    out = {}
    host = pf.FixtureHost({**base, 'paths': paths})
    ctx = pf.Ctx(host, pf.read_agent(host, 'mdone'))
    for check, fn in (('PF1', pf.check_pf1), ('PF5', pf.check_pf5)):
        out[check] = pf.run_check(ctx, check, fn).status
    return out

count = {'PF1': {'REFUSE': 0, 'PASS': 0, 'newly refused': 0}, 'PF5': {'REFUSE': 0, 'PASS': 0, 'newly refused': 0}}
cleared = []
for case in range(int(sys.argv[3])):
    paths = copy.deepcopy(base['paths'])
    for unit in sockets + services:
        if rng.random() < 0.4:
            put(paths, '%s/%s' % (rng.choice(dirs), unit), content=text(unit, 3))
    if rng.random() < 0.3:
        put(paths, '/usr/lib/systemd/system/dkr.service', kind='link', target='docker.service')
    put(paths, '/etc/default/docker', content=rng.choice(['', 'OPTS=--debug\n', 'AT=fd://\n']))
    for name in ('daemon', 'alt'):
        put(paths, '/etc/docker/%s.json' % name,
            content=rng.choice(['{}', '{}', '{"data-root": "/srv/b"}', '{"hosts": ["tcp://0.0.0.0:2375"]}']))
    for root in ('/var/lib/docker', '/srv/a', '/srv/b'):
        put(paths, root + ('/plugins/x' if rng.random() < 0.2 else '/plugins'), kind='dir', mode='0755')
    for _ in range(rng.randint(0, 3)):
        dropin(paths)
    before = verdicts(paths)
    for _ in range(3):
        more = copy.deepcopy(paths)
        there = [p for p in more if p.endswith('.conf') and '.d/' in p and more[p]['content'].startswith('[S')]
        if there and rng.random() < 0.3:
            path = rng.choice(there)
            unit = posixpath.basename(posixpath.dirname(path))[:-2]
            more[path]['content'] += text(unit, 1).split('\n')[1] + '\n'
        else:
            path = dropin(more)
        if path is None:
            continue
        after = verdicts(more)
        for check in before:
            count[check][before[check]] += 1
            count[check]['newly refused'] += before[check] == 'PASS' and after[check] == 'REFUSE'
            if before[check] == 'REFUSE' and after[check] == 'PASS':
                units = {p: e.get('content', e.get('target')) for p, e in paths.items() if '/systemd/system/' in p and e['kind'] != 'dir'}
                cleared.append([check, path, more[path]['content'], units])
print(json.dumps({'count': count, 'cleared': cleared[:3], 'total': len(cleared)}))
`;

  it('holds for one more drop-in or one more line on each of 400 generated hosts', () => {
    const h = baseHost();
    h.cmd('systemctl is-active docker.service', 'active\n').cmd('getent passwd www', 'www:x:33:33::/var/www:/bin/sh\n');
    const manifest = path.join(tmp, 'property-host.json');
    fs.writeFileSync(manifest, JSON.stringify({ paths: h.paths, commands: h.commands, self: h.self }));
    const driver = path.join(tmp, 'property.py');
    fs.writeFileSync(driver, DRIVER);
    const done = spawnSync('python3', [...FLAGS, driver, path.dirname(SCRIPT), manifest, '400'], {
      encoding: 'utf8',
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '/usr/bin:/bin', LC_ALL: 'C' },
    });
    expect(done.stderr).toBe('');
    const out = JSON.parse(done.stdout);
    expect(out.cleared).toEqual([]);
    // The hosts are of both kinds, and some of the added lines do refuse.
    for (const check of ['PF1', 'PF5']) {
      expect(out.count[check].REFUSE, check).toBeGreaterThan(200);
      expect(out.count[check].PASS, check).toBeGreaterThan(100);
      expect(out.count[check]['newly refused'], check).toBeGreaterThan(20);
    }
  });
});

describe('PF2: sockets and TCP listeners, in each network namespace', () => {
  function pf2(h: FakeHost): Run {
    return run(h, '--only', 'PF2');
  }

  const AGENT_BASH = 2001;
  const CONTAINER_NET = 'net:[4026532999]';
  const CONTAINER_MNT = 'mnt:[4026532888]';
  const ROOT_PROC = (name: string): string => `Name:\t${name}\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n`;
  const AGENT_PROC = (name: string): string => `Name:\t${name}\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\n`;

  function tcpLine(local: string, inode: number, st = '0A'): string {
    return `   0: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;
  }

  /** A rootful container: pid 4001 (root) in its own network and mount namespaces, on an overlay that the host
   * mounts at /var/lib/docker/overlay2/abc/merged, with /shared bound from the host's /srv/shared. */
  function container(h: FakeHost, lines: string[], holders: Record<number, number[]> = {}): FakeHost {
    h.proc(4001, ROOT_PROC('worker'), { net: CONTAINER_NET, mnt: CONTAINER_MNT });
    h.file('/proc/4001/mountinfo', '500 400 0:50 / / rw - overlay overlay rw\n501 500 8:1 /srv/shared /shared rw - ext4 /dev/sda1 rw\n502 500 0:77 / /data rw - tmpfs tmpfs rw\n');
    h.file(
      '/proc/self/mountinfo',
      '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n60 22 0:50 / /var/lib/docker/overlay2/abc/merged rw - overlay overlay rw\n',
    );
    h.file('/proc/4001/net/tcp', TCP_HEADER);
    const held = Object.fromEntries(lines.map((l) => [Number(l.trim().split(/\s+/)[6]), [4001]]));
    return h.unix(lines, { ...held, ...holders }, '/proc/4001/net/unix');
  }

  it('passes listed sockets, the reviewed notify socket, the agent\'s own socket and one the agent cannot connect to', () => {
    const h = baseHost().unix(
      [
        unixLine({ inode: 11, path: '/run/dbus/system_bus_socket' }),
        unixLine({ inode: 12, path: '/run/user/1000/bus' }),
        unixLine({ inode: 13, path: '/run/root-only.sock' }),
        unixLine({ flags: '00000000', st: '03', inode: 14 }),
        unixLine({ flags: '00000000', st: '03', inode: 15, path: '/run/client-bound.sock' }),
        unixLine({ flags: '00000000', type: '0002', st: '01', inode: 16, path: '/run/systemd/notify' }),
      ],
      { 12: [AGENT_BASH] },
    );
    h.socket('/run/dbus/system_bus_socket', { mode: '0666' });
    h.socket('/run/user/1000/bus', { mode: '0666', uid: AGENT });
    h.socket('/run/root-only.sock', { mode: '0600' });
    h.socket('/run/client-bound.sock', { mode: '0666' });
    h.socket('/run/systemd/notify', { mode: '0777' });
    const r = pf2(h);
    expect(r.details('PF2')).toEqual([]);
    expect(r.line('PF2')).toMatch(
      /^PF2 PASS sockets: .*; measured 1 network namespace\(s\); 4 unix socket\(s\) that accept; 0 TCP listener\(s\); 0 finding\(s\)$/,
    );
  });

  it('passes a socket in the agent\'s runtime directories only when the agent owns it, at its resolved path, and only the agent holds it', () => {
    const h = baseHost().unix(
      [
        unixLine({ inode: 31, path: '/run/user/1000/root.sock' }),
        unixLine({ inode: 32, path: '/tmp/tmux-1000/default' }),
        unixLine({ inode: 33, path: '/tmp/tmux-1001/default' }),
        unixLine({ inode: 34, path: '/run/user/1000/shared.sock' }),
      ],
      { 31: [AGENT_BASH], 32: [AGENT_BASH], 34: [AGENT_BASH, 1] },
    );
    h.socket('/run/user/1000/root.sock', { mode: '0666' });
    h.link('/tmp/tmux-1000', '/srv/elsewhere');
    h.socket('/srv/elsewhere/default', { mode: '0600', uid: AGENT });
    h.socket('/tmp/tmux-1001/default', { mode: '0600', uid: 1001 });
    h.socket('/run/user/1000/shared.sock', { mode: '0600', uid: AGENT });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/user/1000/root.sock [bash]: the agent can connect: /run/user/1000/root.sock (0666 0:0) gives the agent write',
      '  PF2 /tmp/tmux-1000/default [bash]: the agent can connect: /srv/elsewhere/default (0600 1000:0) gives the agent write',
      '  PF2 /run/user/1000/shared.sock [init,bash]: the agent can connect: /run/user/1000/shared.sock (0600 1000:0) gives the agent write',
    ]);
  });

  it('refuses a socket off the list that the agent can connect to, and names the processes that hold it', () => {
    const h = baseHost().proc(77, ROOT_PROC('appd')).unix([unixLine({ inode: 21, path: '/run/app.sock' })], { 21: [77] });
    h.socket('/run/app.sock', { mode: '0660', gid: 1600 });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/app.sock [appd]: the agent can connect: /run/app.sock (0660 0:1600) gives the agent write',
    ]);
  });

  it('refuses through an ACL entry for a gid the agent holds', () => {
    const h = baseHost().unix([unixLine({ type: '0005', inode: 22, path: '/run/seq.sock' })]);
    h.socket('/run/seq.sock', { mode: '0660', acl: [['user_obj', 0, 6], ['group_obj', 0, 0], ['group', 1500, 6], ['mask', 0, 6], ['other', 0, 0]] });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/seq.sock [init]: the agent can connect: /run/seq.sock (0660 0:0 with an ACL) gives the agent write',
    ]);
  });

  it('reads a socket path that holds a space, and refuses a relative path', () => {
    const h = baseHost().unix([unixLine({ inode: 27, path: '/run/my app/app.sock' }), unixLine({ inode: 28, path: 'rel.sock' })]);
    h.dir('/run/my app');
    h.socket('/run/my app/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/my app/app.sock [init]: the agent can connect: /run/my app/app.sock (0666 0:0) gives the agent write',
      '  PF2 rel.sock [init]: a relative path, so it cannot be checked',
    ]);
  });

  it('refuses a filesystem socket that no process holds: the file it is bound to cannot be told', () => {
    const h = baseHost().unix([unixLine({ inode: 29, path: '/run/orphan.sock' })], { 29: [] });
    h.socket('/run/orphan.sock', { mode: '0600' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/orphan.sock: held by no process in /proc, so the file it is bound to cannot be told',
    ]);
  });

  it('passes an abstract socket only when every holder runs only as the agent; there is no reviewed list for them', () => {
    const h = baseHost()
      .proc(2101, 'Name:\tsetuid\nUid:\t1000\t0\t0\t0\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\n')
      .proc(2102, 'Name:\tnouid\n')
      .proc(301, ROOT_PROC('a'))
      .proc(302, ROOT_PROC('b'))
      .proc(303, ROOT_PROC('c'))
      .unix(
        [
          unixLine({ inode: 23, path: '@/tmp/.X11-unix/X0' }),
          unixLine({ inode: 24, path: '@agent-own' }),
          unixLine({ inode: 25, path: '@nobody' }),
          unixLine({ inode: 26, path: '@mixed' }),
          unixLine({ inode: 27, path: '@no-uid-line' }),
          unixLine({ inode: 28, path: '@many' }),
        ],
        { 24: [AGENT_BASH], 25: [], 26: [AGENT_BASH, 2101], 27: [2102], 28: [1, 301, 302, 303] },
      );
    // Only a `socket:[inode]` descriptor holds a socket: a file whose name ends the same way does not.
    h.link('/proc/301/fd/9', '/tmp/ab[24]');
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 @/tmp/.X11-unix/X0: an abstract socket held by 1 init (uid 0): any process in its network namespace can connect',
      '  PF2 @nobody: an abstract socket held by no process in /proc: any process in its network namespace can connect',
      '  PF2 @mixed: an abstract socket held by 2101 setuid (uid 1000,0): any process in its network namespace can connect',
      '  PF2 @no-uid-line: an abstract socket held by 2102 nouid (uid ?): any process in its network namespace can connect',
      '  PF2 @many: an abstract socket held by 1 init (uid 0), 301 a (uid 0), 302 b (uid 0), ...: any process in its network ' +
        'namespace can connect',
    ]);
    expect(fs.readFileSync(SCRIPT, 'utf8')).not.toContain('ABSTRACT_REVIEWED');
  });

  it('counts a named datagram socket in either state column as one that receives', () => {
    const h = baseHost().unix([
      unixLine({ flags: '00000000', type: '0002', st: '03', inode: 24, path: '/run/log.sock' }),
      unixLine({ flags: '00000000', type: '0002', st: '01', inode: 25, path: '/run/systemd/journal/syslog' }),
    ]);
    h.socket('/run/log.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/log.sock [init]: the agent can connect: /run/log.sock (0666 0:0) gives the agent write',
    ]);
  });

  it('refuses an open socket behind a directory the agent cannot search: a bind mount or a hard link reaches it', () => {
    const h = baseHost().unix([unixLine({ inode: 26, path: '/run/private/app.sock' })]);
    h.dir('/run/private', { mode: '0700' });
    h.socket('/run/private/app.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/private/app.sock [init]: the agent can connect: /run/private/app.sock (0666 0:0) gives the agent write ' +
        '(behind /run/private, which the agent cannot search: a bind mount, a hard link or an open descriptor still reaches it)',
    ]);
  });

  it('reads the table of each other network namespace and maps each path through its holder\'s mounts to the host', () => {
    const h = container(baseHost(), [
      unixLine({ inode: 41, path: '/run/app.sock' }),
      unixLine({ inode: 42, path: '/run/closed.sock' }),
      unixLine({ inode: 43, path: '/shared/s.sock' }),
      unixLine({ inode: 44, path: '/data/x.sock' }),
      unixLine({ inode: 45, path: '@inside' }),
    ]);
    h.dir('/var/lib/docker', { mode: '0710' });
    h.socket('/var/lib/docker/overlay2/abc/merged/run/app.sock', { mode: '0666' });
    h.socket('/var/lib/docker/overlay2/abc/merged/run/closed.sock', { mode: '0600' });
    h.socket('/srv/shared/s.sock', { mode: '0666' });
    const r = pf2(h);
    expect(r.details('PF2')).toEqual([
      `  PF2 /run/app.sock in ${CONTAINER_NET} [worker]: at /var/lib/docker/overlay2/abc/merged/run/app.sock on the host: the agent ` +
        'can connect: /var/lib/docker/overlay2/abc/merged/run/app.sock (0666 0:0) gives the agent write (behind /var/lib/docker, ' +
        'which the agent cannot search: a bind mount, a hard link or an open descriptor still reaches it)',
      `  PF2 /shared/s.sock in ${CONTAINER_NET} [worker]: at /srv/shared/s.sock on the host: the agent can connect: ` +
        '/srv/shared/s.sock (0666 0:0) gives the agent write',
      `  PF2 @inside in ${CONTAINER_NET}: an abstract socket held by 4001 worker (uid 0): any process in its network namespace can connect`,
    ]);
    // /data is a tmpfs that no host mount shows: only /proc/4001/root reaches it, which the agent cannot open.
    expect(r.line('PF2')).toContain('measured 2 network namespace(s); 5 unix socket(s) that accept; 0 TCP listener(s); 3 finding(s)');
  });

  it('checks a socket in a mount namespace where an agent process runs by the holder rule', () => {
    const h = container(baseHost(), [unixLine({ inode: 51, path: '/run/api.sock' }), unixLine({ inode: 52, path: '/run/own.sock' })], {
      52: [4101],
    });
    h.proc(4101, AGENT_PROC('podman'), { net: CONTAINER_NET, mnt: CONTAINER_MNT });
    const expected = [
      `  PF2 /run/api.sock in ${CONTAINER_NET} [worker]: bound in the mount namespace of pid 4001, where an agent process runs, and held ` +
        'by 4001 worker (uid 0)',
    ];
    expect(pf2(h).details('PF2')).toEqual(expected);
    // Any uid of the agent counts: a setuid program that the agent started is still the agent's to trace and signal.
    h.proc(4101, 'Name:\tnewuidmap\nUid:\t1000\t0\t0\t0\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\n', {
      net: CONTAINER_NET,
      mnt: CONTAINER_MNT,
    });
    expect(pf2(h).details('PF2')[0]).toBe(expected[0]);
  });

  it('maps a socket of a chrooted holder in the host\'s mount namespace through its mounts', () => {
    const h = baseHost().proc(78, ROOT_PROC('jailed'), { root: '/srv/jail' }).unix([unixLine({ inode: 53, path: '/run/j.sock' })], { 53: [78] });
    h.file('/proc/78/mountinfo', '30 22 8:1 /srv/jail / rw - ext4 /dev/sda1 rw\n');
    h.socket('/srv/jail/run/j.sock', { mode: '0666' });
    h.socket('/run/j.sock', { mode: '0600' });
    expect(pf2(h).details('PF2')).toEqual([
      '  PF2 /run/j.sock [jailed]: at /srv/jail/run/j.sock on the host: the agent can connect: /srv/jail/run/j.sock (0666 0:0) gives the agent write',
    ]);

    // Each distinct view of the holders is checked, not only the first: here PID 1's view is closed and 78's is open.
    const two = baseHost().proc(78, ROOT_PROC('jailed'), { root: '/srv/jail' }).unix([unixLine({ inode: 54, path: '/run/x.sock' })], { 54: [1, 78] });
    two.file('/proc/78/mountinfo', '30 22 8:1 /srv/jail / rw - ext4 /dev/sda1 rw\n');
    two.socket('/run/x.sock', { mode: '0600' });
    two.socket('/srv/jail/run/x.sock', { mode: '0666' });
    expect(pf2(two).details('PF2')).toEqual([
      '  PF2 /run/x.sock [init,jailed]: at /srv/jail/run/x.sock on the host: the agent can connect: /srv/jail/run/x.sock (0666 0:0) gives the agent write',
    ]);
  });

  it('maps through the host mount of the same device with the longest matching root, in any line order', () => {
    const h = container(baseHost(), [unixLine({ inode: 43, path: '/shared/s.sock' })]);
    h.file(
      '/proc/self/mountinfo',
      '40 22 8:1 /srv/shared /mnt/shared rw - ext4 /dev/sda1 rw\n22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n' +
        '60 22 0:50 / /var/lib/docker/overlay2/abc/merged rw - overlay overlay rw\n',
    );
    h.socket('/mnt/shared/s.sock', { mode: '0666' });
    expect(pf2(h).details('PF2')).toEqual([
      `  PF2 /shared/s.sock in ${CONTAINER_NET} [worker]: at /mnt/shared/s.sock on the host: the agent can connect: ` +
        '/mnt/shared/s.sock (0666 0:0) gives the agent write',
    ]);
  });

  it('reports a path that the table lists twice once', () => {
    const h = baseHost().unix([unixLine({ inode: 81, path: '/run/dup.sock' }), unixLine({ inode: 82, path: '/run/dup.sock' })]);
    h.socket('/run/dup.sock', { mode: '0666' });
    const r = pf2(h);
    expect(r.details('PF2')).toEqual(['  PF2 /run/dup.sock [init]: the agent can connect: /run/dup.sock (0666 0:0) gives the agent write']);
    expect(r.line('PF2')).toContain('1 unix socket(s) that accept');
  });

  it('refuses a TCP listener on any address that a process other than the agent holds, with its program and sha256', () => {
    const h = baseHost();
    h.proc(300, ROOT_PROC('sshd'));
    h.link('/proc/300/exe', '/usr/sbin/sshd');
    h.file('/usr/sbin/sshd', 'sshd binary', { mode: '0755' });
    h.proc(301, ROOT_PROC('gone'));
    h.link('/proc/301/exe', '/usr/local/bin/gone (deleted)');
    // A file named like a deleted binary is not the binary: it is never read.
    h.file('/usr/local/bin/gone (deleted)', 'planted', { mode: '0755' });
    h.hold(300, 61).hold(AGENT_BASH, 62).hold(301, 64);
    h.file(
      '/proc/1/net/tcp',
      TCP_HEADER +
        tcpLine('0100007F:0016', 61) +
        tcpLine('00000000:1F90', 62) +
        tcpLine('0100007F:0017', 63) +
        tcpLine('0100007F:C350', 65, '01') +
        tcpLine('00000000:0050', 64),
    );
    h.file('/proc/1/net/tcp6', TCP_HEADER + tcpLine('00000000000000000000000001000000:0035', 61));
    const sha = crypto.createHash('sha256').update('sshd binary').digest('hex');
    const r = pf2(h);
    expect(r.details('PF2')).toEqual([
      `  PF2 tcp 127.0.0.1:22: held by 300 sshd (uid 0; /usr/sbin/sshd; sha256 ${sha}): not a reviewed port and program`,
      '  PF2 tcp 127.0.0.1:23: held by no process in /proc (a kernel listener, such as nfsd, ksmbd or LIO), so its program ' +
        'cannot be checked',
      '  PF2 tcp 0.0.0.0:80: held by 301 gone (uid 0; /usr/local/bin/gone (deleted); sha256 not read): not a reviewed port and program',
      `  PF2 tcp [0000:0000:0000:0000:0000:0000:0000:0001]:53: held by 300 sshd (uid 0; /usr/sbin/sshd; sha256 ${sha}): not a reviewed ` +
        'port and program',
    ]);
    expect(r.line('PF2')).toContain('0 unix socket(s) that accept; 5 TCP listener(s); 4 finding(s)');
  });

  it('reads the TCP listeners of each other network namespace too, and hashes each program at its host path (r2, ruling 4)', () => {
    const h = container(baseHost(), []);
    h.link('/proc/4001/exe', '/usr/bin/worker');
    // The host has its own /usr/bin/worker: the container's program is the file in its overlay.
    h.file('/usr/bin/worker', 'host w', { mode: '0755' });
    h.file('/var/lib/docker/overlay2/abc/merged/usr/bin/worker', 'w', { mode: '0755' });
    h.proc(4002, ROOT_PROC('dataapp'), { net: CONTAINER_NET, mnt: CONTAINER_MNT });
    h.file('/proc/4002/mountinfo', h.paths['/proc/4001/mountinfo'].content!);
    h.link('/proc/4002/exe', '/data/app');
    // A holder whose mounts can no longer be read: its program is not read, and the listener refuses.
    h.proc(4003, ROOT_PROC('gone'), { net: CONTAINER_NET, mnt: CONTAINER_MNT });
    h.link('/proc/4003/exe', '/usr/bin/worker');
    h.hold(4001, 71).hold(4002, 72).hold(4003, 73);
    h.file('/proc/4001/net/tcp', TCP_HEADER + tcpLine('00000000:0050', 71) + tcpLine('00000000:0051', 72) + tcpLine('00000000:0052', 73));
    const sha = crypto.createHash('sha256').update('w').digest('hex');
    const mapped = '/var/lib/docker/overlay2/abc/merged/usr/bin/worker';
    expect(pf2(h).details('PF2')).toEqual([
      `  PF2 tcp 0.0.0.0:80 in ${CONTAINER_NET}: held by 4001 worker (uid 0; /usr/bin/worker at ${mapped} on the host; sha256 ${sha}): ` +
        'not a reviewed port and program',
      `  PF2 tcp 0.0.0.0:81 in ${CONTAINER_NET}: held by 4002 dataapp (uid 0; /data/app, which no host mount shows; sha256 not read): ` +
        'not a reviewed port and program',
      `  PF2 tcp 0.0.0.0:82 in ${CONTAINER_NET}: held by 4003 gone (uid 0; /usr/bin/worker, which no host mount shows; sha256 not read): ` +
        'not a reviewed port and program',
    ]);
    // The pin holds the host path.
    expect(runPatched(h, [`preflight.TCP_REVIEWED[80] = (('${mapped}', '${sha}', '0'),)`], 'PF2')).toHaveLength(2);

    // In the host's mount namespace, a process in a chroot names its program from its own root.
    const jail = baseHost().proc(78, ROOT_PROC('jailed'), { root: '/srv/jail' });
    jail.file('/proc/78/mountinfo', '30 22 8:1 /srv/jail / rw - ext4 /dev/sda1 rw\n');
    jail.link('/proc/78/exe', '/usr/bin/j');
    jail.file('/srv/jail/usr/bin/j', 'jailed', { mode: '0755' });
    jail.hold(78, 74);
    jail.file('/proc/1/net/tcp', TCP_HEADER + tcpLine('00000000:0050', 74));
    expect(pf2(jail).details('PF2')).toEqual([
      `  PF2 tcp 0.0.0.0:80: held by 78 jailed (uid 0; /usr/bin/j at /srv/jail/usr/bin/j on the host; sha256 ${crypto.createHash('sha256').update('jailed').digest('hex')}): ` +
        'not a reviewed port and program',
    ]);
    expect(runPatched(h, [`preflight.TCP_REVIEWED[80] = (('/usr/bin/worker', '${sha}', '0'),)`], 'PF2')).toHaveLength(3);
  });

  it('passes a TCP listener whose port, program (path and sha256) and uids are reviewed, and refuses any other', () => {
    const h = baseHost();
    h.proc(300, ROOT_PROC('sshd'));
    h.link('/proc/300/exe', '/usr/sbin/sshd');
    h.file('/usr/sbin/sshd', 'sshd binary', { mode: '0755' });
    h.hold(300, 61);
    h.file('/proc/1/net/tcp', TCP_HEADER + tcpLine('00000000:0016', 61) + tcpLine('00000000:0017', 61));
    const sha = crypto.createHash('sha256').update('sshd binary').digest('hex');
    const pinned = (digest: string, uids = '0', path = '/usr/sbin/sshd'): string =>
      runPatched(h, [`preflight.TCP_REVIEWED[22] = (('${path}', '${digest}', '${uids}'),)`], 'PF2').join('\n');
    expect(pinned(sha)).toBe(
      `  PF2 tcp 0.0.0.0:23: held by 300 sshd (uid 0; /usr/sbin/sshd; sha256 ${sha}): not a reviewed port and program`,
    );
    expect(pinned('0'.repeat(64))).toContain('  PF2 tcp 0.0.0.0:22: held by 300 sshd');
    expect(pinned(sha, '101')).toContain('  PF2 tcp 0.0.0.0:22: held by 300 sshd');
    expect(pinned(sha, '0', '/usr/bin/other')).toContain('  PF2 tcp 0.0.0.0:22: held by 300 sshd');
  });

  it('refuses when a socket table cannot be read or does not parse, with a RESULT line', () => {
    const h = baseHost();
    delete h.paths['/proc/1/net/unix'];
    expect(pf2(h).line('PF2')).toBe(
      'PF2 REFUSE could not measure: expected every read answers; measured net:[4026531840]: no process in it gives a unix socket table',
    );

    const noNet = baseHost();
    delete noNet.paths['/proc/1/ns/net'];
    expect(pf2(noNet).line('PF2')).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/1/ns/net is not there');

    const lost = baseHost().proc(4003, ROOT_PROC('lost'), { net: 'net:[4026533000]' });
    expect(pf2(lost).line('PF2')).toBe(
      'PF2 REFUSE could not measure: expected every read answers; measured net:[4026533000]: no process in it gives a unix socket table',
    );

    const noTcp = baseHost();
    delete noTcp.paths['/proc/1/net/tcp'];
    expect(pf2(noTcp).line('PF2')).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/1/net/tcp is not there');

    const unmapped = container(baseHost(), [unixLine({ inode: 41, path: '/run/app.sock' })]);
    delete unmapped.paths['/proc/4001/mountinfo'];
    expect(pf2(unmapped).line('PF2')).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/4001/mountinfo is not there');

    const odd = baseHost().unix(['0000000000000000: 00000002 00000000 zz 0001 01 9 /run/x.sock\n']);
    const r = pf2(odd);
    expect(r.line('PF2')).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/1/net/unix line 2 does not parse');
    expect(r.result).toBe('RESULT REFUSE gate=only:PF2 refused=PF2 reported=- mode=fixture');
    expect(r.out).not.toContain('Traceback');

    // A line with too few columns, and an inode that is not a number, do not parse either: neither is skipped.
    for (const bad of ['0000000000000000: 00000002 00000000 00010000\n', '0000000000000000: 00000002 00000000 00010000 0001 01 x9 /run/x.sock\n']) {
      expect(pf2(baseHost().unix([bad])).line('PF2')).toBe(
        'PF2 REFUSE could not measure: expected every read answers; measured /proc/1/net/unix line 2 does not parse',
      );
    }
    for (const bad of [
      tcpLine('0100007F:0016', 0).replace(' 0 1 0000', ' x 1 0000'),
      tcpLine('0100007:0016', 61),
      tcpLine('0100:0016', 61),
      '   0: 0100007F:0016\n',
    ]) {
      const t = baseHost();
      t.file('/proc/1/net/tcp', TCP_HEADER + bad);
      expect(pf2(t).line('PF2'), bad).toBe('PF2 REFUSE could not measure: expected every read answers; measured /proc/1/net/tcp line 2 does not parse');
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
# A unit search path with a drop-in folder that is a link, an instance folder behind a link, and an alias.
for folder in ('etc', 'lib', 'kept'):
    os.makedirs(f'{base}/u/{folder}')
for name, text in (('lib/job-x@.service', ''), ('lib/real.socket', ''), ('kept/a.conf', '[Service]\nUser=\n')):
    with open(f'{base}/u/{name}', 'w') as fh:
        fh.write(text)
os.symlink('../kept', f'{base}/u/etc/job-@one.service.d')
os.symlink('../lib/real.socket', f'{base}/u/etc/al.socket')
pf.UNIT_DIRS = (f'{base}/u/etc', f'{base}/u/lib')
units = pf.Ctx(pf.RealHost(), None)
out['dropins'] = {unit: [p.replace(base, '<base>') for p in files] for unit, files in pf.unit_files(units).dropins.items()}
out['instances'] = pf.unit_instances(units)
out['aliases'] = pf.unit_aliases(units)
pf.READ_LIMIT = 16
try:
    host.read(f'{base}/big')
    out['cap'] = 'read'
except pf.HostError as err:
    out['cap'] = str(err).replace(base, '<base>')
auto = pf.RealHost()
auto.memo['automount'] = (f'{base}/d',)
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
out['sha'] = host.sha256(f'{base}/d/f')
out['sha_link'] = host.sha256(f'{base}/l')
out['sha_fifo'] = host.sha256(f'{base}/fifo')
out['sha_absent'] = host.sha256(f'{base}/none')
out['caps'] = [host.file_caps(f'{base}/{n}') for n in ('d/f', 'l', 'none')]
out['readlink'] = [host.readlink(f'{base}/l'), host.readlink(f'{base}/d/f')]
lines = pf.parse_mountinfo('36 35 98:0 /mnt1 /mnt/parent\\040x rw,noatime master:1 - ext3 /dev/root rw\n'
                           '37 36 0:51 / /run/x rw shared:2 - tmpfs tmpfs rw')
out['mountinfo'] = [[m.point, list(m.options), m.fstype, m.root, m.device] for m in lines]
try:
    pf.parse_mountinfo('36 35 98:0 /mnt1')
    out['bad_mountinfo'] = 'parsed'
except pf.HostError as err:
    out['bad_mountinfo'] = str(err)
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
    // sha256('text'); a link resolves to its file, a FIFO and an absent path give no digest.
    const TEXT_SHA = '982d9e3eb996f559e633f4d194def3761d909f5a3b647d1a851fead67c32c9d1';
    expect([out.sha, out.sha_link, out.sha_fifo, out.sha_absent]).toEqual([TEXT_SHA, TEXT_SHA, null, null]);
    expect(out.caps).toEqual([null, null, null]);
    expect(out.readlink).toEqual(['d/f', null]);
    expect(out.mountinfo).toEqual([
      ['/mnt/parent x', ['rw', 'noatime'], 'ext3', '/mnt1', '98:0'],
      ['/run/x', ['rw'], 'tmpfs', '/', '0:51'],
    ]);
    expect(out.bad_mountinfo).toBe('mountinfo line 1 does not parse');
    // A drop-in folder that is a link is listed as systemd follows it, so the instance it names is judged.
    expect(out.dropins).toEqual({ 'job-@one.service': ['<base>/u/etc/job-@one.service.d/a.conf'] });
    expect(out.instances).toEqual(['job-x@one.service']);
    expect(out.aliases).toEqual({ 'al.socket': 'real.socket' });
  });
});

describe('PF3: Tailscale', () => {
  const CLI_PATHS = '/usr/bin/tailscale, /usr/sbin/tailscale, /usr/local/bin/tailscale';

  it('passes with no operator and SSH off, and prints no other preference', () => {
    const h = fullHost();
    h.cmd(
      'tailscale debug prefs',
      'Warning: client version "1.2" != tailscaled server version "1.3"\n' +
        JSON.stringify({ OperatorUser: '', RunSSH: false, Persist: { PrivateNodeKey: 'privkey:not-printed' } }),
    );
    const r = run(h, '--only', 'PF3');
    expect(r.line('PF3')).toBe(
      'PF3 PASS tailscale: expected no Tailscale operator user, and Tailscale SSH off; measured present (tailscaled.service ' +
        'active; tailscaled.service enabled; tailscaled pid 500); operator (none); SSH off',
    );
    expect(r.out).not.toContain('not-printed');
  });

  it('passes a host where no sign of Tailscale is, and runs no tailscale command', () => {
    const r = run(baseHost(), '--only', 'PF3');
    expect(r.line('PF3')).toBe(
      'PF3 PASS tailscale: expected no Tailscale operator user, and Tailscale SSH off; measured Tailscale is not there (no unit, ' +
        'process, state file, socket or snap)',
    );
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

  it('refuses when any one sign says Tailscale is there and its command is at no known path', () => {
    const signs: [string, (h: FakeHost) => void][] = [
      ['tailscaled.service failed', (h) => h.cmd('systemctl is-active tailscaled.service', 'failed\n', 3)],
      ['tailscaled.service disabled', (h) => h.cmd('systemctl is-enabled tailscaled.service', 'disabled\n', 1)],
      ['tailscaled pid 600', (h) => h.proc(600, TAILSCALED)],
      ['/var/lib/tailscale/tailscaled.state', (h) => h.file('/var/lib/tailscale/tailscaled.state', '', { mode: '0600' })],
      ['/run/tailscale/tailscaled.sock', (h) => h.socket('/run/tailscale/tailscaled.sock', { mode: '0666' })],
      ['/var/lib/snapd/snaps/tailscale_108.snap', (h) => h.file('/var/lib/snapd/snaps/tailscale_108.snap')],
      ['/snap/tailscale', (h) => h.dir('/snap/tailscale')],
      ['/etc/systemd/system/snap-tailscale_x-108.mount', (h) => h.file('/etc/systemd/system/snap-tailscale_x-108.mount')],
    ];
    for (const [sign, add] of signs) {
      const h = baseHost();
      add(h);
      const r = run(h, '--only', 'PF3');
      expect(r.line('PF3'), sign).toMatch(/^PF3 REFUSE tailscale: .*; measured present \((.*; )?/);
      expect(r.line('PF3'), sign).toContain(`${sign}`);
      expect(r.line('PF3'), sign).toMatch(/; no command$/);
      expect(r.details('PF3'), sign).toEqual([
        `  PF3 Tailscale is there, but its command is at no known path (${CLI_PATHS}): its settings cannot be read`,
      ]);
    }
  });

  it('refuses when Tailscale is there but tailscaled does not run, and asks the command nothing', () => {
    const h = fullHost();
    h.cmd('systemctl is-active tailscaled.service', 'inactive\n', 3);
    delete h.paths['/proc/500/status'];
    delete h.commands['tailscale debug prefs'];
    const r = run(h, '--only', 'PF3');
    expect(r.line('PF3')).toMatch(/; measured present \(tailscaled\.service enabled\); not running$/);
    expect(r.details('PF3')).toEqual(['  PF3 Tailscale is there, but tailscaled does not run: its settings cannot be read']);
  });

  it('runs the command from /usr/local/bin, and refuses when the daemon does not answer', () => {
    const local = fullHost();
    delete local.paths['/usr/bin/tailscale'];
    local.file('/usr/local/bin/tailscale', '', { mode: '0755' });
    expect(run(local, '--only', 'PF3').line('PF3')).toMatch(/^PF3 PASS /);

    const down = fullHost();
    down.cmd('tailscale debug prefs', 'failed to connect to local tailscaled\n', 1);
    expect(run(down, '--only', 'PF3').line('PF3')).toContain('could not measure: expected every read answers; measured tailscale debug prefs: exit 1');

    const failed = fullHost();
    failed.cmd('tailscale debug prefs', '{"OperatorUser": "", "RunSSH": false}\n', 1);
    expect(run(failed, '--only', 'PF3').line('PF3')).toContain('measured tailscale debug prefs: exit 1');
  });

  it('reads the settings when tailscaled runs by its unit alone, or as a process alone', () => {
    const byUnit = fullHost();
    byUnit.proc(500, 'Name:\tother\nUid:\t0\t0\t0\t0\nGid:\t0\t0\t0\t0\nGroups:\t\n');
    expect(run(byUnit, '--only', 'PF3').line('PF3')).toMatch(/^PF3 PASS tailscale: .*; operator \(none\); SSH off$/);

    const byProcess = fullHost();
    byProcess.cmd('systemctl is-active tailscaled.service', 'inactive\n', 3);
    expect(run(byProcess, '--only', 'PF3').line('PF3')).toMatch(
      /^PF3 PASS tailscale: .*; measured present \(tailscaled.service enabled; tailscaled pid 500\); operator \(none\); SSH off$/,
    );
  });
});

describe('PF4: LXD, from files only', () => {
  it('refuses the installer unit, each snap file of lxd or an instance, and each data folder', () => {
    const h = fullHost();
    h.cmd('systemctl is-enabled lxd-installer.socket', 'enabled\n');
    h.file('/var/lib/snapd/snaps/lxd_33110.snap');
    h.file('/var/lib/snapd/snaps/lxd_x_33110.snap');
    h.dir('/snap/lxd');
    h.dir('/snap/lxd_x');
    h.file('/etc/systemd/system/snap-lxd-33110.mount');
    h.dir('/var/snap/lxd/common/lxd');
    h.dir('/var/snap/lxd_x');
    h.dir('/var/lib/lxd');
    const r = run(h, '--only', 'PF4');
    expect(r.details('PF4')).toEqual([
      '  PF4 lxd-installer.socket is enabled',
      '  PF4 /var/lib/snapd/snaps/lxd_33110.snap is there: an lxd snap',
      '  PF4 /var/lib/snapd/snaps/lxd_x_33110.snap is there: an lxd snap',
      '  PF4 /snap/lxd is there: an lxd snap',
      '  PF4 /snap/lxd_x is there: an lxd snap',
      '  PF4 /etc/systemd/system/snap-lxd-33110.mount is there: an lxd snap',
      '  PF4 /var/snap/lxd is there: LXD data',
      '  PF4 /var/snap/lxd_x is there: LXD data',
      '  PF4 /var/lib/lxd is there: LXD data',
    ]);
    expect(r.line('PF4')).toContain('measured lxd-installer.socket enabled; 5 lxd snap file(s); 2 snap data folder(s)');
  });

  it('passes with no LXD file, never asks snapd, and does not count another snap whose name starts with lxd', () => {
    const h = fullHost();
    h.file('/var/lib/snapd/snaps/lxd-ui_5.snap');
    h.dir('/snap/lxdx');
    h.dir('/var/snap/lxd-ui');
    const r = run(h, '--only', 'PF4');
    expect(r.line('PF4')).toMatch(/^PF4 PASS lxd: .*; measured lxd-installer.socket not-found; 0 lxd snap file\(s\); 0 snap data folder\(s\)$/);
    expect(fs.readFileSync(SCRIPT, 'utf8')).not.toMatch(/'snap', 'list'|snapd\.service/);
  });

  it('reads the older systemctl answer for a missing unit as absent', () => {
    const h = fullHost();
    h.cmd('systemctl is-enabled lxd-installer.socket', 'Failed to get unit file state for lxd-installer.socket: No such file or directory\n', 1);
    expect(run(h, '--only', 'PF4').details('PF4')).toEqual([]);
  });
});

describe('PF6: what each gid of the agent opens', () => {
  it('passes a gid that reads logs only, and lists each gid, with its sources, and what it opens', () => {
    const r = run(fullHost(), '--only', 'PF6');
    expect(r.line('PF6')).toMatch(
      /^PF6 PASS gids: .*; measured 4 gid\(s\); \d+ object\(s\) the agent reaches; 0 beyond a log read; mounts not walked: none$/,
    );
    expect(r.notes('PF6')).toEqual([
      '  PF6 (info) gid 4 (adm; live): 1 log read(s); 0 other',
      '  PF6 (info) gid 1000 (mdone; live+primary): 0 log read(s); 0 other',
      '  PF6 (info) gid 1500 (ops; live+member): 0 log read(s); 0 other',
      '  PF6 (info) gid 1600 (?; live): 0 log read(s); 0 other',
      '  PF6 (info) gids together (4,1000,1500,1600): 0 log read(s); 0 other',
    ]);
    expect(r.details('PF6')).toEqual([]);
  });

  it('refuses a gid that opens a device, a socket, a writable log, or a file only through a directory it opens', () => {
    const h = fullHost();
    h.file('/dev/kvm', '', { kind: 'char', mode: '0660', gid: 1600 });
    h.dir('/run/app', { mode: '0750', gid: 1600 });
    h.file('/run/app/state', '', { mode: '0644' });
    h.file('/var/log/app.log', '', { mode: '0660', gid: 4 });
    h.file('/etc/shared.conf', '', { mode: '0666' });
    h.socket('/srv/sock/app.sock', { mode: '0660', gid: 1500 });
    const r = run(h, '--only', 'PF6');
    expect(r.notes('PF6')).toEqual([
      '  PF6 (info) gid 4 (adm; live): 1 log read(s); 1 other',
      '  PF6 (info) gid 1000 (mdone; live+primary): 0 log read(s); 0 other',
      '  PF6 (info) gid 1500 (ops; live+member): 0 log read(s); 1 other',
      '  PF6 (info) gid 1600 (?; live): 0 log read(s); 3 other',
      '  PF6 (info) gids together (4,1000,1500,1600): 0 log read(s); 0 other',
    ]);
    expect(r.details('PF6')).toEqual([
      '  PF6 gid 4 (adm; live): /var/log/app.log (file, 0660 0:4): read+write',
      '  PF6 gid 1500 (ops; live+member): /srv/sock/app.sock (socket, 0660 0:1500): read+write',
      '  PF6 gid 1600 (?; live): /run/app (dir, 0750 0:1600): read',
      '  PF6 gid 1600 (?; live): /run/app/state (file, 0644 0:0): read',
      '  PF6 gid 1600 (?; live): /dev/kvm (char, 0660 0:1600): read+write',
    ]);
    expect(r.out).not.toContain('/etc/shared.conf');
  });

  it('judges the gids together too: access that two gids each give alone counts (r2, ruling 3)', () => {
    const h = fullHost();
    const acl = (group: number, bits: number): Array<[string, number, number]> =>
      [['user_obj', 0, 6], ['group_obj', 0, 6], ['group', group, bits], ['mask', 0, 6], ['other', 0, 0]];
    h.file('/srv/both.conf', '', { mode: '0660', gid: 1500, acl: acl(1600, 6) });
    h.file('/var/log/both.log', '', { mode: '0640', gid: 4, acl: [['user_obj', 0, 6], ['group_obj', 0, 4], ['group', 1500, 4], ['mask', 0, 4], ['other', 0, 0]] });
    const r = run(h, '--only', 'PF6');
    expect(r.details('PF6')).toEqual(['  PF6 gids together (4,1000,1500,1600): /srv/both.conf (file, 0660 0:1500): read+write']);
    expect(r.notes('PF6')).toContain('  PF6 (info) gids together (4,1000,1500,1600): 1 log read(s); 1 other');
  });

  it('keeps the gids-together line apart from every gid: an agent with gids (4, 101, 1000) (r3, C)', () => {
    const h = fullHost();
    h.cmd('getent group', 'root:x:0:\nadm:x:4:syslog\nsvc:x:101:\nmdone:x:1000:\nops:x:1500:\n');
    h.proc(2001, 'Name:\tbash\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t4 101 1000\nCapEff:\t0000000000000000\n');
    h.file('/var/log/app.log', '', { mode: '0660', gid: 4 });
    const r = run(h, '--only', 'PF6');
    expect(r.notes('PF6')).toEqual([
      '  PF6 (info) gid 4 (adm; live): 1 log read(s); 1 other',
      '  PF6 (info) gid 101 (svc; live): 0 log read(s); 0 other',
      '  PF6 (info) gid 1000 (mdone; live+primary): 0 log read(s); 0 other',
      '  PF6 (info) gids together (4,101,1000): 0 log read(s); 0 other',
    ]);
    expect(r.details('PF6')).toEqual(['  PF6 gid 4 (adm; live): /var/log/app.log (file, 0660 0:4): read+write']);
  });

  it('checks every gid, not only the live ones: a primary, a member and a gshadow gid each count', () => {
    const h = fullHost();
    h.file('/etc/gshadow', 'staff:$6$salt$hash::\n', { mode: '0640', gid: 42 });
    h.file('/srv/team.conf', '', { mode: '0660', gid: 1000 });
    h.file('/srv/staff.conf', '', { mode: '0620', gid: 50 });
    const r = run(h, '--only', 'PF6');
    expect(r.details('PF6')).toEqual([
      '  PF6 gid 50 (staff; gshadow): /srv/staff.conf (file, 0620 0:50): write',
      '  PF6 gid 1000 (mdone; live+primary): /srv/team.conf (file, 0660 0:1000): read+write',
    ]);
  });

  it('counts a write behind a directory the agent cannot search, a read only where the agent reaches, and a read through a directory a gid opens', () => {
    const h = fullHost();
    h.dir('/srv/locked', { mode: '0700' });
    h.file('/srv/locked/w', '', { mode: '0660', gid: 1600 });
    h.file('/srv/locked/r', '', { mode: '0640', gid: 1600 });
    h.dir('/srv/g', { mode: '0710', gid: 1500 });
    h.file('/srv/g/pub', '', { mode: '0644' });
    h.dir('/home/mdone/own', { uid: AGENT, mode: '0770', gid: 1600 });
    expect(run(h, '--only', 'PF6').details('PF6')).toEqual([
      '  PF6 gid 1500 (ops; live+member): /srv/g/pub (file, 0644 0:0): read',
      '  PF6 gid 1600 (?; live): /srv/locked/w (file, 0660 0:1600): write',
    ]);
  });

  it('counts neither a link nor an object the agent owns, needs search to write a directory, and caps the lines', () => {
    const h = fullHost();
    const reached = (): string => /(\d+) object\(s\) the agent reaches/.exec(run(h, '--only', 'PF6').line('PF6'))?.[1] ?? '?';
    const before = reached();
    h.link('/etc/l', '/etc/hostname');
    h.file('/home/mdone/mine', '', { uid: AGENT, mode: '0660', gid: 1600 });
    expect(reached()).toBe(before);

    h.dir('/run/wonly', { mode: '0720', gid: 1600 });
    expect(run(h, '--only', 'PF6').details('PF6')).toEqual([]);

    for (let i = 0; i < 22; i += 1) h.file(`/dev/k${String(i).padStart(2, '0')}`, '', { kind: 'char', mode: '0660', gid: 1600 });
    const lines = run(h, '--only', 'PF6').details('PF6');
    expect(lines).toHaveLength(21);
    expect(lines[20]).toBe('  PF6 gid 1600 (?; live): and 2 more');
  });

  it('walks / and each local mount from its own base, and counts each other mount by type', () => {
    const h = fullHost();
    h.file(
      '/proc/self/mountinfo',
      '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n30 22 0:30 / /srv/tmp rw - tmpfs tmpfs rw\n' +
        '31 22 0:31 / /srv/ov rw - overlay overlay rw\n32 22 0:32 / /srv/pr rw - proc proc rw\n',
    );
    h.file('/srv/tmp/open', '', { mode: '0660', gid: 1600 });
    h.file('/srv/ov/open', '', { mode: '0660', gid: 1600 });
    h.file('/srv/pr/open', '', { mode: '0660', gid: 1600 });
    const r = run(h, '--only', 'PF6');
    expect(r.details('PF6')).toEqual(['  PF6 gid 1600 (?; live): /srv/tmp/open (file, 0660 0:1600): read+write']);
    expect(r.line('PF6')).toMatch(/; mounts not walked: 1 overlay, 1 proc$/);

    // The type on top decides; a base behind a directory the agent cannot search gives no read, only a write.
    const top = fullHost();
    top.file(
      '/proc/self/mountinfo',
      '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n30 22 0:30 / /srv/tmp rw - tmpfs tmpfs rw\n33 30 0:33 / /srv/tmp rw - fuse fuse rw\n' +
        '34 22 0:34 / /srv/locked/m rw - tmpfs tmpfs rw\n',
    );
    top.file('/srv/tmp/open', '', { mode: '0660', gid: 1600 });
    top.dir('/srv/locked', { mode: '0700' });
    top.file('/srv/locked/m/r', '', { mode: '0640', gid: 1600 });
    const t = run(top, '--only', 'PF6');
    expect(t.details('PF6')).toEqual([]);
    expect(t.line('PF6')).toMatch(/; mounts not walked: 1 fuse$/);
  });
});

describe('PF7: password and sudo', () => {
  it('passes a locked password with only the helper rule, and reads the admin user\'s password when it is given', () => {
    const r = run(fullHost(), '--only', 'PF7');
    expect(r.line('PF7')).toMatch(/^PF7 PASS password and sudo: .*; measured password L; sudoers from files; 1 sudo rule\(s\)$/);
    expect(r.notes('PF7')).toEqual(['  PF7 (info) admin user not given: its password is not read']);

    const h = fullHost();
    h.cmd('passwd -S oadmin', 'oadmin P 12/04/2026 0 99999 7 -1\n');
    const admin = run(h, '--only', 'PF7', '--admin-user', 'oadmin');
    expect(admin.line('PF7')).toContain('measured password L; oadmin P; sudoers from files; 1 sudo rule(s)');
    expect(admin.notes('PF7')).toEqual([]);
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

  it('refuses an admin user with no password: with nullok, su to it from the agent needs none', () => {
    const h = fullHost();
    h.cmd('passwd -S oadmin', 'oadmin NP 12/04/2026 0 99999 7 -1\n');
    expect(run(h, '--only', 'PF7', '--admin-user', 'oadmin').details('PF7')).toEqual([
      '  PF7 passwd -S oadmin: NP: no password, so `su - oadmin` with nullok needs none',
    ]);
  });

  it('refuses a deploy helper whose command the agent can change', () => {
    const h = fullHost();
    h.dir('/usr/local/sbin', { mode: '0775', gid: 1500 });
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 the deploy helper /usr/local/sbin/purplemux-deploy: /usr/local/sbin/purplemux-deploy is absent, and ' +
        '/usr/local/sbin (0775 0:1500) gives the agent write, so the agent can create it',
    ]);
  });

  it('refuses sudo rules from outside the files, and does not ask sudo then', () => {
    const h = fullHost();
    h.file('/etc/nsswitch.conf', 'passwd: files systemd\nsudoers:   files   sss # from the directory\n');
    delete h.commands['sudo -l -U mdone'];
    const r = run(h, '--only', 'PF7');
    expect(r.details('PF7')).toEqual(['  PF7 /etc/nsswitch.conf sudoers: files sss: sudo reads rules from outside the files, so sudo is not asked']);
    expect(r.line('PF7')).toContain('sudoers from files sss; 0 sudo rule(s)');

    h.file('/etc/nsswitch.conf', 'passwd: files\nsudoers: files\n');
    h.cmd('sudo -l -U mdone', 'User mdone is not allowed to run sudo on host.\n');
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([]);
  });

  it('refuses a sudo or sudo-i auth stack that can pass without the password', () => {
    const cases: [string, string, string[]][] = [
      ['a module that is not a password one', 'auth sufficient pam_sss.so\n' + COMMON_AUTH, [
        '  PF7 PAM sudo: pam_sss.so (sufficient) in /etc/pam.d/common-auth is not a password module',
        '  PF7 PAM sudo-i: pam_sss.so (sufficient) in /etc/pam.d/common-auth is not a password module',
      ]],
      ['pam_permit as sufficient', 'auth required pam_unix.so\nauth sufficient pam_permit.so\n', [
        '  PF7 PAM sudo: pam_permit.so (sufficient) in /etc/pam.d/common-auth can pass without a password',
        '  PF7 PAM sudo-i: pam_permit.so (sufficient) in /etc/pam.d/common-auth can pass without a password',
      ]],
      ['pam_permit before pam_unix', 'auth required pam_permit.so\nauth required /lib/security/pam_unix.so\n', [
        '  PF7 PAM sudo: pam_permit.so (required) in /etc/pam.d/common-auth can pass without a password',
        '  PF7 PAM sudo-i: pam_permit.so (required) in /etc/pam.d/common-auth can pass without a password',
      ]],
      ['no pam_unix', 'auth required pam_deny.so\n', ['  PF7 PAM sudo: no pam_unix.so in its auth stack', '  PF7 PAM sudo-i: no pam_unix.so in its auth stack']],
    ];
    for (const [name, stack, want] of cases) {
      const h = fullHost();
      h.file('/etc/pam.d/common-auth', stack);
      expect(run(h, '--only', 'PF7').details('PF7'), name).toEqual(want);
    }
  });

  it('reads include and substack, and the other service when a service has no file', () => {
    const h = fullHost();
    h.file('/etc/pam.d/sudo', 'auth include common-auth\n');
    delete h.paths['/etc/pam.d/sudo-i'];
    h.file('/etc/pam.d/other', 'auth substack extra\nauth required pam_unix.so\n');
    h.file('/etc/pam.d/extra', '-auth optional pam_gnome_keyring.so\n');
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 PAM sudo-i: pam_gnome_keyring.so (optional) in /etc/pam.d/extra is not a password module',
    ]);
    delete h.paths['/etc/pam.d/other'];
    expect(run(h, '--only', 'PF7').line('PF7')).toContain('measured /etc/pam.d/sudo-i and /etc/pam.d/other are not there');
  });

  it('refuses a sudoers group the agent holds, by name or gid, in any included file; a stale live gid counts', () => {
    const h = fullHost();
    h.file('/etc/sudoers.d/30-ops', '%ops ALL=(ALL) NOPASSWD: ALL\n', { mode: '0440' });
    h.file('/etc/sudoers.d/40-live', '@include ../sudoers.extra\n', { mode: '0440' });
    h.file('/etc/sudoers.extra', '# %#1500 is a comment\n%#1600 ALL=(root) ALL\nUser_Alias OPS = %:ops, \\\n  %sudo\n#4242, %#1500 ALL=(ALL) ALL\n', { mode: '0440' });
    h.file('/etc/sudoers.d/50-skip.bak', '%ops ALL=(ALL) ALL\n', { mode: '0440' });
    h.file('/etc/sudoers.d/60-skip~', '%ops ALL=(ALL) ALL\n', { mode: '0440' });
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 /etc/sudoers.d/30-ops names %ops, a group the agent holds (gid 1500; live+member)',
      '  PF7 /etc/sudoers.d/../sudoers.extra names %#1600, a group the agent holds (gid 1600; live)',
      '  PF7 /etc/sudoers.d/../sudoers.extra names %ops, a group the agent holds (gid 1500; live+member)',
      '  PF7 /etc/sudoers.d/../sudoers.extra names %#1500, a group the agent holds (gid 1500; live+member)',
    ]);
  });

  it('reads /etc/sudoers-rs when it exists, and /etc/sudoers too, each with its includes (r3, A)', () => {
    const h = fullHost();
    h.file('/etc/sudoers-rs', 'Defaults !env_reset\n%ops ALL=(ALL) ALL\n@includedir /etc/sudoers-rs.d\n', { mode: '0440' });
    h.file('/etc/sudoers-rs.d/10-live', '%#1600 ALL=(root) ALL\n', { mode: '0440' });
    h.file('/etc/sudoers.d/30-ops', '%ops ALL=(ALL) NOPASSWD: ALL\n', { mode: '0440' });
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 /etc/sudoers-rs names %ops, a group the agent holds (gid 1500; live+member)',
      '  PF7 /etc/sudoers-rs.d/10-live names %#1600, a group the agent holds (gid 1600; live)',
      '  PF7 /etc/sudoers.d/30-ops names %ops, a group the agent holds (gid 1500; live+member)',
      "  PF7 /etc/sudoers-rs: Defaults !env_reset: sudo keeps or sets the caller's environment",
    ]);
  });

  it('refuses a sudo Defaults entry, global or for the agent, that keeps or sets the environment (r2, ruling 6)', () => {
    const h = fullHost();
    h.file(
      '/etc/sudoers.d/40-env',
      [
        'Defaults env_reset, mail_badpass',
        'Defaults:mdone env_keep += "PYTHONPATH LD_LIBRARY_PATH"',
        'Defaults:svc env_keep += "X"',
        'Defaults:%staff setenv',
        'Defaults:%ops setenv',
        'Defaults env_file=/etc/sudo.env',
        'Defaults>root env_check += "LANG,LC_ALL"',
        'Defaults:!svc env_keep += "Y"',
        'Defaults env_keep -= "HOME", !setenv, env_keep = ""',
        'Defaults !env_reset',
        'Defaults !!env_reset',
        'Defaults:OPS env_keep = "A"',
        'Defaults:%#1600, svc restricted_env_file=/etc/r.env',
        '',
      ].join('\n'),
      { mode: '0440' },
    );
    const env = (scope: string, param: string): string => `  PF7 /etc/sudoers.d/40-env: ${scope} ${param}: sudo keeps or sets the caller's environment`;
    expect(run(h, '--only', 'PF7').details('PF7')).toEqual([
      '  PF7 /etc/sudoers.d/40-env names %ops, a group the agent holds (gid 1500; live+member)',
      '  PF7 /etc/sudoers.d/40-env names %#1600, a group the agent holds (gid 1600; live)',
      env('Defaults:mdone', 'env_keep += "PYTHONPATH LD_LIBRARY_PATH"'),
      env('Defaults:%ops', 'setenv'),
      env('Defaults', 'env_file=/etc/sudo.env'),
      env('Defaults>root', 'env_check += "LANG,LC_ALL"'),
      env('Defaults:!svc', 'env_keep += "Y"'),
      env('Defaults', '!env_reset'),
      env('Defaults:OPS', 'env_keep = "A"'),
      env('Defaults:%#1600, svc', 'restricted_env_file=/etc/r.env'),
    ]);
  });

  it('passes no sudo rule at all, and refuses a sudo answer it cannot read', () => {
    const none = fullHost();
    none.cmd('sudo -l -U mdone', 'User mdone is not allowed to run sudo on host.\n');
    expect(run(none, '--only', 'PF7').line('PF7')).toContain('measured password L; sudoers from files; 0 sudo rule(s)');

    const odd = fullHost();
    odd.cmd('sudo -l -U mdone', 'sudo: unable to resolve host\n', 1);
    expect(run(odd, '--only', 'PF7').line('PF7')).toContain('could not measure: expected every read answers; measured sudo -l -U mdone: exit 1');
  });
});

describe('PF8: polkit', () => {
  const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');
  const NOT_STOCK = (text: string): string => `not a stock file of the release, and the file (sha256 ${sha(text)}) is not reviewed`;
  const STOCK = '/usr/share/polkit-1/rules.d/50-default.rules';
  const CHANGED = (text: string): string =>
    `changed stock file: md5 ${md5(text)} is not in the pin (the versions the release's indexes listed when it was taken): ` +
    'upgrade the package, or take the pin again with scripts/service-user/polkit-pin.py';
  const NO_PIN = (release: string): string =>
    `  PF8 ${release} has no pin of its stock polkit rules files, so no rules file can pass as stock: the pin is taken from the release's archive packages, never from the host`;

  it('passes the stock rules files of the release on the pin it carries, an admin rule for another group and an action that asks for a password', () => {
    const r = run(fullHost(), '--only', 'PF8');
    expect(r.line('PF8')).toMatch(
      new RegExp(
        `^PF8 PASS polkit: .*; measured 2 rule\\(s\\) in 2 file\\(s\\) on ubuntu 26\\.04 \\(resolute\\) \\(50 pinned\\), 2 stock with a pinned md5 and 0 reviewed by sha256; ` +
          'a yes outside a comment in no file; 1 action\\(s\\); 0 unreviewed yes default\\(s\\)$',
      ),
    );
  });

  it('S8a-3: refuses a stock path whose md5 is not in the pin, one byte changed too; a forged dpkg record and a review entry never clear it', () => {
    const edited = STOCK_DEFAULT.replace('unix-group:sudo', 'unix-group:mdone');
    const planted = `${STOCK_DEFAULT}polkit.addRule(function(a, s) { return polkit.Result.YES; });\n`;
    for (const [text, yes] of [[edited, ''], [planted, '; it holds a yes outside a comment']]) {
      const h = fullHost();
      h.file(STOCK, text);
      // A forged dpkg record: the md5 of the changed file, written where dpkg keeps it (root can write it).
      h.file('/var/lib/dpkg/info/polkitd.md5sums', `${md5(text)}  usr/share/polkit-1/rules.d/50-default.rules\n`);
      h.file('/var/lib/dpkg/status', `Package: polkitd\nStatus: install ok installed\nConffiles:\n ${STOCK} ${md5(text)}\n`);
      const changed = `  PF8 ${STOCK}: ${CHANGED(text)}${yes}`;
      const r = run(h, '--only', 'PF8');
      expect(r.details('PF8')).toEqual(text === edited ? [changed, `  PF8 ${STOCK}: an admin rule names unix-group:mdone`] : [changed]);
      expect(r.line('PF8')).toContain('on ubuntu 26.04 (resolute) (50 pinned), 1 stock with a pinned md5 and 0 reviewed by sha256;');
      expect(runPatched(h, [`preflight.RULES_REVIEWED['${STOCK}'] = '${sha(text)}'`], 'PF8')).toContain(changed);
    }
  });

  it('S8a-3: passes a stock path with any md5 the pin holds for it (one per package version in the release), and refuses another', () => {
    const v1 = 'polkit.addRule(function(a, s) { return polkit.Result.AUTH_ADMIN; });\n';
    const v2 = `${v1}// a later package version\n`;
    const v3 = `${v1}// a version the pin does not hold\n`;
    const path49 = '/usr/share/polkit-1/rules.d/49-two.rules';
    const pin = [`preflight.POLKIT_STOCK['resolute']['${path49}'] = ('${md5(v1)}', '${md5(v2)}')`];
    for (const text of [v1, v2]) {
      const h = fullHost();
      h.file(path49, text);
      expect(runPatched(h, pin, 'PF8'), text).toEqual([]);
    }
    const h = fullHost();
    h.file(path49, v3);
    expect(runPatched(h, pin, 'PF8')).toEqual([`  PF8 ${path49}: ${CHANGED(v3)}`]);
  });

  it('S8a-3: a release with no pin refuses, and so does every rules file of it: never a pass', () => {
    const release = (text: string): FakeHost => {
      const h = fullHost();
      h.file('/usr/lib/os-release', text);
      return h;
    };
    const stockFiles = [`  PF8 /usr/share/polkit-1/rules.d/49-ubuntu-admin.rules: ${NOT_STOCK(STOCK_ADMIN)}`, `  PF8 ${STOCK}: ${NOT_STOCK(STOCK_DEFAULT)}`];
    const noble = run(release(OS_RELEASE.replace(/resolute/g, 'noble').replace(/26\.04/g, '24.04')), '--only', 'PF8');
    expect(noble.details('PF8')).toEqual([NO_PIN('ubuntu 24.04 (noble)'), ...stockFiles]);
    expect(noble.line('PF8')).toContain('measured 2 rule(s) in 2 file(s) on ubuntu 24.04 (noble) (no pin), 0 stock with a pinned md5 and 0 reviewed by sha256;');
    // The codename of a pinned release on another distribution is not that release.
    expect(run(release(OS_RELEASE.replace('ID=ubuntu', 'ID=debian')), '--only', 'PF8').details('PF8')).toEqual([NO_PIN('debian 26.04 (resolute)'), ...stockFiles]);
    expect(run(release('ID=ubuntu\nVERSION_ID="26.04"\n'), '--only', 'PF8').details('PF8')).toEqual([NO_PIN('ubuntu 26.04'), ...stockFiles]);
    // A quoted codename reads the same as a bare one.
    expect(run(release(OS_RELEASE.replace('VERSION_CODENAME=resolute', 'VERSION_CODENAME="resolute"')), '--only', 'PF8').details('PF8')).toEqual([]);
  });

  it('S8a-3: reads the release from /usr/lib/os-release when /etc/os-release is not there, and refuses when neither reads', () => {
    const h = fullHost();
    delete h.paths['/etc/os-release'];
    expect(run(h, '--only', 'PF8').line('PF8')).toMatch(/^PF8 PASS polkit: .* on ubuntu 26\.04 \(resolute\) \(50 pinned\), 2 stock/);
    delete h.paths['/usr/lib/os-release'];
    expect(run(h, '--only', 'PF8').line('PF8')).toBe(
      'PF8 REFUSE could not measure: expected every read answers; measured no os-release file reads (/etc/os-release, /usr/lib/os-release), so the release is not known',
    );
    const first = fullHost();
    first.paths['/etc/os-release'] = { kind: 'file', uid: 0, gid: 0, mode: '0644', content: OS_RELEASE.replace(/resolute/g, 'plucky') };
    expect(run(first, '--only', 'PF8').details('PF8')[0]).toBe(NO_PIN('ubuntu 26.04 (plucky)'));
  });

  it('S8a-3: reads no dpkg record: a host with no /var/lib/dpkg passes PF8', () => {
    const h = fullHost();
    for (const p of Object.keys(h.paths)) if (p.startsWith('/var/lib/dpkg')) delete h.paths[p];
    expect(run(h, '--only', 'PF8').line('PF8')).toMatch(/^PF8 PASS /);
  });

  it('ends a rule at its own parenthesis, and reads no yes in a comment', () => {
    const h = fullHost();
    const no =
      'polkit.addRule(function(action, subject) {\n  if (subject.user == "mdone" && action.id.indexOf("(") == 0) { return polkit.Result.NO; }\n});\n' +
      '// return polkit.Result.YES;\npolkit.addRule(function(action, subject) {\n  /* "yes" */ return polkit.Result.AUTH_ADMIN;\n});\n';
    h.file('/etc/polkit-1/rules.d/40-no.rules', no);
    const r = run(h, '--only', 'PF8');
    expect(r.details('PF8')).toEqual([`  PF8 /etc/polkit-1/rules.d/40-no.rules: ${NOT_STOCK(no)}`]);
    expect(r.line('PF8')).toContain(`measured 4 rule(s) in 3 file(s) on ${RELEASE} (50 pinned), 2 stock with a pinned md5 and 0 reviewed by sha256; a yes outside a comment in no file;`);
    expect(runPatched(h, [`preflight.RULES_REVIEWED['/etc/polkit-1/rules.d/40-no.rules'] = '${sha(no)}'`], 'PF8')).toEqual([]);
  });

  it('names a yes anywhere outside a comment as a second signal: a named function or a variable outside the addRule call (r2, ruling 1)', () => {
    const h = fullHost();
    const named = 'function allow(action, subject) {\n  return polkit.Result.YES;\n}\npolkit.addRule(allow);\n';
    const variable = 'var ok = polkit.Result.YES;\npolkit.addRule(function(action, subject) { if (subject.user == "mdone") return ok; });\n';
    h.file('/etc/polkit-1/rules.d/30-named.rules', named);
    h.file('/etc/polkit-1/rules.d/31-var.rules', variable);
    const r = run(h, '--only', 'PF8');
    expect(r.details('PF8')).toEqual([
      `  PF8 /etc/polkit-1/rules.d/30-named.rules: ${NOT_STOCK(named)}; it holds a yes outside a comment`,
      `  PF8 /etc/polkit-1/rules.d/31-var.rules: ${NOT_STOCK(variable)}; it holds a yes outside a comment`,
    ]);
    expect(r.line('PF8')).toContain('a yes outside a comment in /etc/polkit-1/rules.d/30-named.rules, /etc/polkit-1/rules.d/31-var.rules;');
  });

  it('reads a yes after a comment marker or an escaped quote in a string; a parenthesis in a string does not end a rule', () => {
    const h = fullHost();
    const url = 'polkit.addRule(function(a, s) { var u = "http://x"; return polkit.Result.YES; });\n';
    const esc = 'polkit.addRule(function(a, s) { var t = "q\\" // "; return polkit.Result.YES; });\n';
    h.file('/etc/polkit-1/rules.d/41-url.rules', url);
    h.file('/etc/polkit-1/rules.d/42-esc.rules', esc);
    const paren =
      'polkit.addRule(function(a, s) { var t = "("; return polkit.Result.NO; });\n' +
      'polkit.addAdminRule(function(a, s) { var t = ")"; return ["unix-user:mdone"]; });\n';
    h.file('/etc/polkit-1/rules.d/43-paren.rules', paren);
    h.file('/etc/polkit-1/localauthority/50-local.d/x.pkla', '[x]\nIdentity=unix-user:mdone\nAction=*\nResultActive=Yes\n');
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      `  PF8 /etc/polkit-1/rules.d/41-url.rules: ${NOT_STOCK(url)}; it holds a yes outside a comment`,
      `  PF8 /etc/polkit-1/rules.d/42-esc.rules: ${NOT_STOCK(esc)}; it holds a yes outside a comment`,
      `  PF8 /etc/polkit-1/rules.d/43-paren.rules: ${NOT_STOCK(paren)}`,
      '  PF8 /etc/polkit-1/rules.d/43-paren.rules: an admin rule names unix-user:mdone',
      '  PF8 /etc/polkit-1/localauthority/50-local.d/x.pkla [x]: ResultActive=yes for unix-user:mdone',
    ]);

    const bad = fullHost();
    bad.file('/usr/share/polkit-1/actions/bad.policy', '<policyconfig><action');
    expect(run(bad, '--only', 'PF8').line('PF8')).toBe(
      'PF8 REFUSE could not measure: expected every read answers; measured /usr/share/polkit-1/actions/bad.policy: XML that does not parse',
    );
  });

  it('refuses any rules file that is not a stock file of the release, in each of the four folders, unless it is reviewed by sha256', () => {
    const h = fullHost();
    const ops = 'polkit.addRule(function(action, subject) {\n  if (subject.isInGroup("ops") && action.id.indexOf(")") == 0) {\n    return polkit.Result.YES;\n  }\n});\n';
    const other = 'polkit.addRule(function(action, subject) { if (subject.user == "svc") return "Yes"; });\n';
    h.file('/etc/polkit-1/rules.d/60-ops.rules', ops);
    h.file('/run/polkit-1/rules.d/70-svc.rules', other);
    const off = '/* polkit.addRule(function(a, s) { return polkit.Result.YES; }); */\n';
    const x = 'polkit.addRule(function(a, s) { return polkit.Result.YES; });\n';
    h.file('/usr/local/share/polkit-1/rules.d/75-x.rules', x);
    h.file('/usr/share/polkit-1/rules.d/80-off.rules', off);
    // The text of a stock file at a path the pin does not name is not stock.
    h.file('/etc/polkit-1/rules.d/50-default.rules', STOCK_DEFAULT);
    const yes = '; it holds a yes outside a comment';
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      `  PF8 /etc/polkit-1/rules.d/50-default.rules: ${NOT_STOCK(STOCK_DEFAULT)}`,
      `  PF8 /etc/polkit-1/rules.d/60-ops.rules: ${NOT_STOCK(ops)}${yes}`,
      `  PF8 /run/polkit-1/rules.d/70-svc.rules: ${NOT_STOCK(other)}${yes}`,
      `  PF8 /usr/local/share/polkit-1/rules.d/75-x.rules: ${NOT_STOCK(x)}${yes}`,
      `  PF8 /usr/share/polkit-1/rules.d/80-off.rules: ${NOT_STOCK(off)}`,
    ]);
    const reviewed = [
      `preflight.RULES_REVIEWED['/etc/polkit-1/rules.d/50-default.rules'] = '${sha(STOCK_DEFAULT)}'`,
      `preflight.RULES_REVIEWED['/etc/polkit-1/rules.d/60-ops.rules'] = '${sha(ops)}'`,
      `preflight.RULES_REVIEWED['/run/polkit-1/rules.d/70-svc.rules'] = '${sha('changed')}'`,
      `preflight.RULES_REVIEWED['/usr/share/polkit-1/rules.d/80-off.rules'] = '${sha(off)}'`,
    ];
    expect(runPatched(h, reviewed, 'PF8')).toEqual([
      `  PF8 /run/polkit-1/rules.d/70-svc.rules: ${NOT_STOCK(other)}${yes}`,
      `  PF8 /usr/local/share/polkit-1/rules.d/75-x.rules: ${NOT_STOCK(x)}${yes}`,
    ]);
  });

  it('refuses a rules file that is not stock whatever its text, a yes built with no yes token too, until it is reviewed (r2, PF8 ruling (c))', () => {
    const h = fullHost();
    const ask = 'polkit.addRule(function(a, s) { return polkit.Result.AUTH_ADMIN; });\n';
    const built = 'polkit.addRule(function(a, s) { if (s.user == "mdone") return Object.keys(polkit.Result)[1].toLowerCase(); });\n';
    const escaped = 'polkit.addRule(function(a, s) { if (s.user == "mdone") return "\\x79es"; });\n';
    const files: [string, string][] = [['10-ask', ask], ['11-built', built], ['12-escaped', escaped]];
    for (const [name, text] of files) h.file(`/etc/polkit-1/rules.d/${name}.rules`, text);
    h.dir('/etc/polkit-1/rules.d/13-dir.rules');
    // A conffile record in dpkg's status names no stock file: only the pin does (S8a-3).
    h.file('/var/lib/dpkg/status', `Package: polkitd\nStatus: install ok installed\nConffiles:\n /etc/polkit-1/rules.d/10-ask.rules ${md5(ask)}\n`);
    const notRead = '  PF8 /etc/polkit-1/rules.d/13-dir.rules: not a stock file of the release, and the file (sha256 not read) is not reviewed';
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([...files.map(([name, text]) => `  PF8 /etc/polkit-1/rules.d/${name}.rules: ${NOT_STOCK(text)}`), notRead]);
    const reviewed = files.map(([name, text]) => `preflight.RULES_REVIEWED['/etc/polkit-1/rules.d/${name}.rules'] = '${sha(text)}'`);
    const out = runPatchedOut(h, reviewed, 'PF8').split('\n');
    expect(out.filter((l) => l.startsWith('  PF8 '))).toEqual([notRead]);
    expect(out.find((l) => l.startsWith('PF8 '))).toContain('in 6 file(s) on ubuntu 26.04 (resolute) (50 pinned), 2 stock with a pinned md5 and 3 reviewed by sha256; a yes outside a comment in no file;');
  });

  it('refuses an admin rule or a local-authority yes that can name the agent: by name, group, pattern or netgroup', () => {
    const h = fullHost();
    const admin = 'polkit.addAdminRule(function(action, subject) { return ["unix-group:ops", "unix-user:root"]; });\n';
    h.file('/etc/polkit-1/rules.d/20-admin.rules', admin);
    h.file(
      '/var/lib/polkit-1/localauthority/50-local.d/x.pkla',
      '[mine]\nIdentity=unix-user:md*\nAction=*\nResultAny=yes\n[net]\nIdentity=unix-netgroup:staff\nAction=*\nResultActive=yes\n' +
        '[other]\nIdentity=unix-user:svc;unix-group:sudo\nAction=*\nResultAny=yes\n[no]\nIdentity=unix-group:ops\nAction=*\nResultAny=auth_admin\n',
    );
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      `  PF8 /etc/polkit-1/rules.d/20-admin.rules: ${NOT_STOCK(admin)}`,
      '  PF8 /etc/polkit-1/rules.d/20-admin.rules: an admin rule names unix-group:ops',
      '  PF8 /var/lib/polkit-1/localauthority/50-local.d/x.pkla [mine]: ResultAny=yes for unix-user:md*',
      '  PF8 /var/lib/polkit-1/localauthority/50-local.d/x.pkla [net]: ResultActive=yes for unix-netgroup:staff',
    ]);
  });

  it('refuses an action with a yes default unless it is reviewed with its three defaults, and a file the agent can change', () => {
    const h = fullHost();
    h.file('/usr/share/polkit-1/actions/org.example.open.policy', POLICY('org.example.open', 'no', 'no', 'yes'));
    h.file('/usr/share/polkit-1/actions/org.example.policy', POLICY('org.example.manage', 'auth_admin', 'auth_admin', 'auth_admin_keep'), { gid: 1500, mode: '0664' });
    const unsafe =
      '  PF8 /usr/share/polkit-1/actions/org.example.policy: the agent can change it: /usr/share/polkit-1/actions/org.example.policy ' +
      '(0664 0:1500) gives the agent write';
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      '  PF8 org.example.open (org.example.open.policy): any=no inactive=no active=yes, not reviewed',
      unsafe,
    ]);
    expect(runPatched(h, ["preflight.ACTIONS_REVIEWED['org.example.open'] = ('no', 'no', 'yes')"], 'PF8')).toEqual([unsafe]);
    expect(runPatched(h, ["preflight.ACTIONS_REVIEWED['org.example.open'] = ('no', 'yes', 'yes')"], 'PF8')).toEqual([
      '  PF8 org.example.open (org.example.open.policy): any=no inactive=no active=yes, not reviewed',
      unsafe,
    ]);
  });

  it('refuses a polkit-1 auth stack that can pass without the password', () => {
    const h = fullHost();
    h.file('/etc/pam.d/polkit-1', 'auth sufficient pam_fprintd.so\n@include common-auth\n');
    expect(run(h, '--only', 'PF8').details('PF8')).toEqual([
      '  PF8 PAM polkit-1: pam_fprintd.so (sufficient) in /etc/pam.d/polkit-1 is not a password module',
    ]);
  });
});

describe('PF9: the owner\'s list', () => {
  // vfs_cap_data v2: magic 0x02000001 (effective), permitted net_raw (13) and net_admin (12), nothing inheritable.
  const CAPS = '010000020030000000000000000000000000000000';

  it('reports files, capabilities and keys and never refuses', () => {
    const h = fullHost();
    h.file('/usr/local/bin/tool', '', { mode: '2755' });
    h.file('/usr/local/bin/capped', '', { mode: '0755', caps: CAPS });
    // bpf is capability 39: the high word of the permitted set. Eight bytes do not hold a whole set.
    h.file('/usr/local/bin/bpf', '', { mode: '0755', caps: '0100000200000000000000008000000000000000' });
    h.file('/usr/local/bin/short', '', { mode: '0755', caps: '0100000200300000' });
    h.file('/usr/bin/ping', '', { mode: '0755', caps: CAPS });
    h.file('/var/lib/dpkg/info/iputils-ping.list', '/bin/ping\n');
    h.file('/usr/local/share/notes', '', { mode: '0644', caps: CAPS });
    h.dir('/mnt/disk', { dev: 7 });
    h.file('/mnt/disk/other', '', { mode: '4755', dev: 7 });
    h.file('/home/oadmin/.ssh/authorized_keys', `from="10.0.0.1" ssh-ed25519 ${KEY_BLOB} c\n# old\n`, { uid: 1001, mode: '0600' });
    h.file('/etc/systemd/system/custom.service', '[Service]\nExecStart=/usr/local/bin/tool --serve\n');
    h.link('/etc/systemd/system/masked.service', '/dev/null');
    h.file('/dev/null', '', { kind: 'socket', mode: '0666' });
    h.file('/srv/locked', '', { error: 'Permission denied' });
    const r = run(h, '--only', 'PF9', '--admin-user', 'oadmin');
    expect(r.details('PF9')).toEqual([
      '  PF9 setuid or setgid, not from a package: /usr/local/bin/tool (2755 0:0)',
      '  PF9 file capabilities, not from a package: /usr/local/bin/bpf (0755 0:0): bpf (effective and permitted)',
      '  PF9 file capabilities, not from a package: /usr/local/bin/capped (0755 0:0): net_admin,net_raw (effective and permitted)',
      '  PF9 file capabilities, not from a package: /usr/local/bin/short (0755 0:0): a value of 8 byte(s) that does not decode',
      '  PF9 not read: lstat /srv/locked: Permission denied',
      `  PF9 /root/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA}`,
      `  PF9 /home/oadmin/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA} with options`,
      '  PF9 /etc/sudoers.d/20-deploy: mdone ALL=(root) NOPASSWD: /usr/local/sbin/purplemux-deploy',
      '  PF9 /etc/sudoers.d/README: #includedir /etc/sudoers.d',
      '  PF9 unit custom.service, not from a package: /etc/systemd/system/custom.service: ExecStart=/usr/local/bin/tool --serve',
    ]);
    expect(r.line('PF9')).toMatch(
      /^PF9 REPORT report: .*measured 4 setuid, setgid or capability file\(s\) not from a package; 1 path\(s\) not read; 2 authorized_keys line\(s\) \(\.ssh\/authorized_keys \.ssh\/authorized_keys2\);/,
    );
    expect(r.result).toBe('RESULT PASS gate=only:PF9 refused=- reported=PF9 mode=fixture');
    expect(r.code).toBe(0);
  });

  it('skips a mount point before any read of it, and says when no admin user is given', () => {
    const h = fullHost();
    h.file('/proc/self/mountinfo', '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n40 22 0:40 / /srv/auto rw - autofs systemd-1 rw\n');
    h.file('/srv/auto', '', { error: 'a read here starts a mount' });
    const r = run(h, '--only', 'PF9');
    expect(r.out).not.toContain('/srv/auto');
    expect(r.details('PF9')).toContain('  PF9 admin user not given: its authorized_keys are not read');
  });

  it('reads AuthorizedKeysFile from sshd_config and its folder, with %h, %u, %U and %%', () => {
    const h = fullHost();
    h.file('/etc/ssh/sshd_config', 'Include /etc/ssh/sshd_config.d/*.conf\nAuthorizedKeysFile .ssh/authorized_keys /etc/ssh/keys/%u\n');
    h.file('/etc/ssh/sshd_config.d/20-keys.conf', 'Match User oadmin\n  AuthorizedKeysFile %h/keys.%U /srv/%%u none\n');
    h.file('/etc/ssh/keys/root', `ssh-ed25519 ${KEY_BLOB} root-key\n`, { mode: '0600' });
    h.file('/home/oadmin/keys.1001', '', { uid: 1001, mode: '0600' });
    h.file('/srv/%u', `ssh-ed25519 ${KEY_BLOB} literal\n`);
    const r = run(h, '--only', 'PF9', '--admin-user', 'oadmin');
    expect(r.details('PF9').filter((l) => l.includes('authorized_keys') || l.includes('/keys') || l.includes('/srv/'))).toEqual([
      `  PF9 /root/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA}`,
      `  PF9 /etc/ssh/keys/root: ssh-ed25519 SHA256:${KEY_SHA}`,
      `  PF9 /srv/%u: ssh-ed25519 SHA256:${KEY_SHA}`,
      `  PF9 /home/oadmin/.ssh/authorized_keys: ssh-ed25519 SHA256:${KEY_SHA}`,
      '  PF9 /home/oadmin/keys.1001: no keys',
      `  PF9 /srv/%u: ssh-ed25519 SHA256:${KEY_SHA}`,
    ]);
    expect(r.line('PF9')).toContain('(.ssh/authorized_keys /etc/ssh/keys/%u %h/keys.%U /srv/%%u)');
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
      'PF10 PASS boot and root: expected grub.cfg sets superusers and a password_pbkdf2; no recovery entry; no entry that ' +
        'opens with no password boots to a shell or single-user mode; root\'s password is set (P); measured superusers set; ' +
        'password_pbkdf2 set; 3 entries; root P',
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

  it('refuses an entry that opens with no password and boots to a shell or single-user mode, in grub.cfg or custom.cfg', () => {
    const h = fullHost();
    h.file(
      '/boot/grub/grub.cfg',
      GRUB_CFG.replace("--unrestricted $menuentry_id_option 'gnulinux-simple' {", "--unrestricted $menuentry_id_option 'gnulinux-simple' {\n\tlinux\t/boot/vmlinuz root=UUID=x ro single") +
        "submenu 'Open' --unrestricted {\n  menuentry 'Inner' {\n    linuxefi /boot/vmlinuz ro init=/bin/sh\n  }\n}\n" +
        "menuentry 'Locked' {\n  linux /boot/vmlinuz ro rescue\n}\n",
      { mode: '0600' },
    );
    h.file('/boot/grub/custom.cfg', "menuentry \"Custom\" --unrestricted {\n  linux16 /boot/vmlinuz ro systemd.unit=emergency.target rd.break=pre-mount quiet\n}\n", { mode: '0600' });
    expect(run(h, '--only', 'PF10').details('PF10')).toEqual([
      '  PF10 Ubuntu: opens with no GRUB password and boots with single',
      '  PF10 Inner: opens with no GRUB password and boots with init=/bin/sh',
      '  PF10 Custom: opens with no GRUB password and boots with systemd.unit=emergency.target rd.break=pre-mount',
    ]);
  });

  it('refuses when grub.cfg is not there', () => {
    const h = fullHost();
    delete h.paths['/boot/grub/grub.cfg'];
    expect(run(h, '--only', 'PF10').line('PF10')).toContain('could not measure: expected every read answers; measured /boot/grub/grub.cfg is not there');
  });
});

describe('PF11: the previewer user', () => {
  const sha = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

  it('passes a separate previewer with a root list, and prints the list\'s sha256', () => {
    const r = run(fullHost(), '--gate', 'pf11');
    expect(r.line('PF11')).toMatch(
      new RegExp(`^PF11 PASS previewer: .*; measured 1 group\\(s\\); /etc/purplemux/previewer.paths sha256 ${sha('# the review job\n/usr/bin/node\n/usr/bin/git\n')}; \\d+ path\\(s\\) checked; 0 finding\\(s\\)$`),
    );
  });

  it('refuses an extra group, a sudo rule, a polkit rule, and paths the agent can change', () => {
    const h = fullHost();
    h.cmd('id -G previewer', '990 1500\n');
    h.cmd('sudo -l -U previewer', 'User previewer may run the following commands on host:\n    (root) /usr/bin/true\n');
    const prev = 'polkit.addAdminRule(function(action, subject) { return ["unix-user:prev*"]; });\n';
    h.file('/etc/polkit-1/rules.d/10-prev.rules', prev);
    h.file('/var/lib/polkit-1/localauthority/50-local.d/p.pkla', '[p]\nIdentity=unix-user:previewer\nAction=*\nResultAny=yes\n');
    h.file('/etc/purplemux/previewer.paths', '/usr/bin/node\n/opt/model\n');
    h.dir('/opt/model/bin', { mode: '0775', gid: 1600 });
    h.file('/opt/model/bin/tool', '', { mode: '0755' });
    h.file('/etc/environment', 'PATH="/home/mdone/bin:/usr/bin"\n');
    const owned = (p: string): string => `  PF11 ${p}: /home/mdone (0750 1000:1000) is owned by the agent`;
    const r = run(h, '--gate', 'pf11');
    expect(r.details('PF11')).toEqual([
      '  PF11 previewer is in group 1500 (ops)',
      '  PF11 a sudo rule: (root) /usr/bin/true',
      `  PF11 /etc/polkit-1/rules.d/10-prev.rules: not a stock file of the release, and the file (sha256 ${sha(prev)}) is not reviewed`,
      '  PF11 /etc/polkit-1/rules.d/10-prev.rules: an admin rule names unix-user:prev*',
      '  PF11 /var/lib/polkit-1/localauthority/50-local.d/p.pkla [p]: ResultAny=yes for unix-user:previewer',
      owned('/home/mdone/bin'),
      owned('/home/mdone/bin/node'),
      owned('/home/mdone/bin/git'),
      owned('/home/mdone/bin/claude'),
      '  PF11 /opt/model/bin: /opt/model/bin (0775 0:1600) gives the agent write',
      '  PF11 /opt/model/bin/tool: /opt/model/bin (0775 0:1600) gives the agent write, so the agent can replace tool',
    ]);
    expect(r.result).toBe('RESULT REFUSE gate=PF11 refused=PF11 reported=- mode=fixture');
  });

  it('refuses a previewer that is root or the agent, or whose primary gid the agent holds', () => {
    for (const [line, want] of [
      ['previewer:x:0:990::/var/lib/purplemux-review/home:/usr/sbin/nologin', '  PF11 previewer has uid 0: root'],
      ['previewer:x:1000:990::/var/lib/purplemux-review/home:/usr/sbin/nologin', '  PF11 previewer has uid 1000: the agent'],
      ['previewer:x:990:1000::/var/lib/purplemux-review/home:/usr/sbin/nologin', "  PF11 previewer's primary gid 1000 is a gid the agent holds"],
    ]) {
      const h = fullHost();
      h.cmd('getent passwd previewer', `${line}\n`);
      h.cmd('id -G previewer', `${line.split(':')[3]}\n`);
      expect(run(h, '--gate', 'pf11').details('PF11'), line).toContain(want);
    }
  });

  it('checks the previewer\'s shell, every entry of its home, and its own ~/.local/bin', () => {
    const h = fullHost();
    h.dir('/var/lib/purplemux-review/home', { uid: 990, gid: 990, mode: '0755' });
    h.file('/var/lib/purplemux-review/home/.bashrc', '', { uid: AGENT, mode: '0644' });
    h.dir('/var/lib/purplemux-review/home/.local/bin', { uid: 990, gid: 1600, mode: '0775' });
    h.cmd('getent passwd previewer', 'previewer:x:990:990::/var/lib/purplemux-review/home:/opt/shell/sh\n');
    h.dir('/opt/shell', { uid: AGENT });
    const r = run(h, '--gate', 'pf11');
    expect(r.details('PF11')).toEqual([
      '  PF11 /opt/shell/sh: /opt/shell (0755 1000:0) is owned by the agent',
      '  PF11 /var/lib/purplemux-review/home/.bashrc: /var/lib/purplemux-review/home/.bashrc (0644 1000:0) is owned by the agent',
      '  PF11 /var/lib/purplemux-review/home/.local/bin: /var/lib/purplemux-review/home/.local/bin (0775 990:1600) gives the agent write',
      '  PF11 /var/lib/purplemux-review/home/.local/bin/node: /var/lib/purplemux-review/home/.local/bin/node is absent, and ' +
        '/var/lib/purplemux-review/home/.local/bin (0775 990:1600) gives the agent write, so the agent can create it',
      '  PF11 /var/lib/purplemux-review/home/.local/bin/git: /var/lib/purplemux-review/home/.local/bin/git is absent, and ' +
        '/var/lib/purplemux-review/home/.local/bin (0775 990:1600) gives the agent write, so the agent can create it',
      '  PF11 /var/lib/purplemux-review/home/.local/bin/claude: /var/lib/purplemux-review/home/.local/bin/claude is absent, and ' +
        '/var/lib/purplemux-review/home/.local/bin (0775 990:1600) gives the agent write, so the agent can create it',
    ]);
  });

  it('refuses a path list that is missing, empty or not root\'s alone', () => {
    const missing = fullHost();
    delete missing.paths['/etc/purplemux/previewer.paths'];
    const r = run(missing, '--gate', 'pf11');
    expect(r.details('PF11')).toEqual(['  PF11 /etc/purplemux/previewer.paths is not there: the paths previewer runs cannot be checked']);
    expect(r.line('PF11')).toContain('previewer.paths sha256 not read;');

    const empty = fullHost();
    empty.file('/etc/purplemux/previewer.paths', '# nothing yet\n');
    expect(run(empty, '--gate', 'pf11').details('PF11')).toEqual(['  PF11 /etc/purplemux/previewer.paths lists no path']);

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

describe('PF12: the agent\'s CLI and transcript folders (S8a-3)', () => {
  const CLI = '/home/mdone/.local/bin/purplemux';
  const CODE = `${RELEASE_DIR}/bin/cli.js`;
  const own = { uid: AGENT, gid: AGENT, mode: '0700' };
  const outside = (path: string, real: string, home = '/home/mdone'): string =>
    `  PF12 (info) ${path} resolves to ${real}, outside the agent's home (${home}): under the flag the server reads no transcript there, so those sessions do not show`;

  it('pins its markers to the real CLI: bin/cli.js prints the newest one, in the help line of the global --token-file flag', () => {
    expect(TOKEN_FILE_HELP).not.toBe('');
    expect(TOKEN_HELP_LINE).toContain(`PMUX_TAB_TOKEN > ${TOKEN_FILE_HELP}`);
  });

  it('keeps its markers append-only: each marker a release printed stays, in its place (review r1 F5)', () => {
    // A release that rewords the help appends its line. Never remove or reorder a line here: an installed release may
    // still print it.
    expect(TOKEN_FILE_MARKERS.slice(0, 1)).toEqual(['--token-file FILE (a service token']);
  });

  it('passes a CLI with the global --token-file flag, read from its help text, and notes no folder inside the home', () => {
    const r = run(fullHost(), '--only', 'PF12');
    expect(r.line('PF12')).toBe(
      'PF12 PASS CLI and folders: expected the CLI at ~mdone/.local/bin/purplemux has the global --token-file flag (read from its ' +
        'help text; the CLI is never run); a note names each transcript folder that a link takes out of the agent\'s home; ' +
        `measured ${CODE} with the flag; 0 of 4 transcript folder(s) outside /home/mdone`,
    );
    expect(r.notes('PF12')).toEqual([]);
    expect(r.details('PF12')).toEqual([]);
    expect(r.code).toBe(0);
  });

  it('refuses a CLI from before the flag, through the link the deploy keeps (current), and names why', () => {
    const old = agentCli(fullHost(), CLI_WITHOUT_FLAG);
    const before =
      `  PF12 the CLI at ${CLI} (${CODE}) predates the global --token-file flag (its help has no "--token-file FILE (a service token"), ` +
      'so each note a timer sends with a token file fails: install a release with the flag before a service token file is written';
    const r = run(old, '--only', 'PF12');
    expect(r.details('PF12')).toEqual([before]);
    expect(r.line('PF12')).toContain(`measured ${CODE} without the flag;`);
    expect(r.result).toBe('RESULT REFUSE gate=only:PF12 refused=PF12 reported=- mode=fixture');
    expect(r.code).toBe(1);
    // A newer release beside it does not count: the CLI is the one the link resolves to.
    old.dir('/home/mdone/.purplemux/releases/fedcba987654/bin', { uid: AGENT, gid: AGENT });
    old.file('/home/mdone/.purplemux/releases/fedcba987654/bin/purplemux.js', "require('./cli.js').run();\n", { uid: AGENT, gid: AGENT, mode: '0755' });
    old.file('/home/mdone/.purplemux/releases/fedcba987654/bin/cli.js', CLI_WITH_FLAG, { uid: AGENT, gid: AGENT });
    old.link('/home/mdone/.purplemux/releases/previous', '/home/mdone/.purplemux/releases/fedcba987654');
    expect(run(old, '--only', 'PF12').details('PF12')).toEqual([before]);
    old.link('/home/mdone/.purplemux/releases/current', 'fedcba987654');
    expect(run(old, '--only', 'PF12').details('PF12')).toEqual([]);
  });

  it('refuses with no CLI, with a link to nothing, and with no cli.js beside the file the link resolves to', () => {
    const noCli = `  PF12 no CLI at ${CLI}, so a service token file has no CLI that reads it with --token-file`;
    const none = fullHost();
    delete none.paths[CLI];
    expect(run(none, '--only', 'PF12').details('PF12')).toEqual([noCli]);
    const dangling = fullHost();
    dangling.link('/home/mdone/.purplemux/releases/current', '/home/mdone/.purplemux/releases/gone');
    expect(run(dangling, '--only', 'PF12').details('PF12')).toEqual([noCli]);
    const noCode = agentCli(fullHost(), null);
    delete noCode.paths[CODE];
    const r = run(noCode, '--only', 'PF12');
    expect(r.details('PF12')).toEqual([`  PF12 ${CODE}, the code the CLI at ${CLI} loads, is not there`]);
    expect(r.line('PF12')).toContain(`measured ${CLI} is ${RELEASE_DIR}/bin/purplemux.js; ${CODE} not there;`);
  });

  it('notes, and never refuses, each transcript folder that a link takes out of the agent\'s home; a link inside the home is no note', () => {
    const h = fullHost();
    // ~/.claude is a link to another disk; ~/.codex/sessions is one; ~/.grok links inside the home; ~/.purplemux is a
    // folder with no workspaces folder yet.
    delete h.paths['/home/mdone/.claude/projects'];
    h.link('/home/mdone/.claude', '/data/claude');
    h.dir('/data', { mode: '0755' }).dir('/data/claude', own).dir('/data/claude/projects', own);
    h.dir('/home/mdone/.codex', own).link('/home/mdone/.codex/sessions', '/mnt/disk2/codex');
    h.dir('/mnt/disk2/codex', own);
    h.link('/home/mdone/.grok', 'data/grok');
    h.dir('/home/mdone/data', own).dir('/home/mdone/data/grok', own).dir('/home/mdone/data/grok/sessions', own);
    const r = run(h, '--only', 'PF12');
    expect(r.notes('PF12')).toEqual([
      outside('/home/mdone/.claude/projects', '/data/claude/projects'),
      outside('/home/mdone/.codex/sessions', '/mnt/disk2/codex'),
    ]);
    expect(r.details('PF12')).toEqual([]);
    expect(r.line('PF12')).toMatch(/^PF12 PASS .*; 2 of 4 transcript folder\(s\) outside \/home\/mdone$/);
    expect(r.code).toBe(0);
  });

  it('judges the top folder of a transcript folder that is not there yet: the folder is made where it points', () => {
    const h = fullHost();
    h.link('/home/mdone/.grok', '/data/grok');
    h.dir('/data', { mode: '0755' }).dir('/data/grok', own);
    expect(run(h, '--only', 'PF12').notes('PF12')).toEqual([outside('/home/mdone/.grok', '/data/grok')]);
  });

  it('judges a folder on the real path of the home, as the server does: a home reached through a link is no note', () => {
    const h = fullHost();
    h.cmd('getent passwd mdone', 'mdone:x:1000:1000::/users/mdone:/bin/bash\n');
    h.link('/users/mdone', '/home/mdone');
    const r = run(h, '--only', 'PF12');
    expect(r.notes('PF12')).toEqual([]);
    expect(r.line('PF12')).toMatch(/^PF12 PASS .*; 0 of 4 transcript folder\(s\) outside \/users\/mdone$/);
    // A path that starts with the home but leaves it on its real path: judged on the real path, not the text.
    h.link('/home/mdone/.codex', '/users/mdone/../other');
    h.dir('/home/other', own);
    expect(run(h, '--only', 'PF12').notes('PF12')).toEqual([outside('/users/mdone/.codex', '/home/other', '/home/mdone')]);
  });

  it('judges the home as a folder, not as text: a link to /home/mdone-data leaves /home/mdone (review r1 F3)', () => {
    const h = fullHost();
    delete h.paths['/home/mdone/.claude/projects'];
    h.link('/home/mdone/.claude', '/home/mdone-data/claude');
    h.dir('/home/mdone-data', own).dir('/home/mdone-data/claude', own).dir('/home/mdone-data/claude/projects', own);
    expect(run(h, '--only', 'PF12').notes('PF12')).toEqual([
      outside('/home/mdone/.claude/projects', '/home/mdone-data/claude/projects'),
    ]);
  });

  it('notes a link out of the home to a path that is not there (a disk that is not mounted), by the path it names (review r1 F4)', () => {
    const toNothing = (p: string, aim: string): string =>
      `  PF12 (info) ${p} links to ${aim}, which is not there now, outside the agent's home (/home/mdone): under the flag ` +
      'the server reads no transcript there, so those sessions do not show';
    const h = fullHost();
    // The top folder links to a disk that is not mounted; a transcript folder links to a folder that is not there; a
    // link inside the home leads to a link out of it, to nothing.
    delete h.paths['/home/mdone/.claude/projects'];
    h.link('/home/mdone/.claude', '/mnt/gone/claude');
    h.dir('/home/mdone/.codex', own).link('/home/mdone/.codex/sessions', '/data/codex');
    h.link('/home/mdone/.grok', 'grok-link').link('/home/mdone/grok-link', '/srv/grok');
    const r = run(h, '--only', 'PF12');
    expect(r.notes('PF12')).toEqual([
      toNothing('/home/mdone/.claude', '/mnt/gone/claude'),
      toNothing('/home/mdone/.codex/sessions', '/data/codex'),
      toNothing('/home/mdone/.grok', '/srv/grok'),
    ]);
    expect(r.details('PF12')).toEqual([]);
    expect(r.code).toBe(0);
    // A link to nothing inside the home is no note.
    const inside = fullHost();
    inside.link('/home/mdone/.grok', 'grok-later');
    expect(run(inside, '--only', 'PF12').notes('PF12')).toEqual([]);
  });

  it('refuses when a link loop makes a transcript folder unknown (review r1 F7)', () => {
    const h = fullHost();
    h.link('/home/mdone/.grok', '.grok2').link('/home/mdone/.grok2', '.grok');
    const r = run(h, '--only', 'PF12');
    expect(r.line('PF12')).toBe(
      'PF12 REFUSE could not measure: expected every read answers; measured /home/mdone/.grok: too many links',
    );
    expect(r.code).toBe(1);
  });

  it('refuses a cli.js that resolves onto procfs or sysfs, in the usual place or mounted elsewhere, and never reads it (review r1 F6)', () => {
    const cases: [string, string][] = [
      ['/proc/kmsg', 'proc at /proc'],
      ['/sys/kernel/notes', 'sysfs at /sys'],
      ['/mnt/p/kmsg', 'proc at /mnt/p'],
    ];
    for (const [target, where] of cases) {
      const h = agentCli(fullHost(), null);
      // The kernel file holds the flag's help line: read, it would pass.
      h.dir('/proc', { mode: '0555' }).dir('/sys', { mode: '0555' }).dir('/sys/kernel', { mode: '0555' });
      h.dir('/mnt', { mode: '0755' }).dir('/mnt/p', { mode: '0555' }).file(target, CLI_WITH_FLAG, { mode: '0400' });
      h.file('/proc/self/mountinfo', '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw\n23 22 0:5 / /mnt/p rw - proc proc rw\n');
      h.link(CODE, target);
      const r = run(h, '--only', 'PF12');
      expect(r.details('PF12')).toEqual([
        `  PF12 ${CODE}, the code the CLI at ${CLI} loads, resolves to ${target}, on ${where}: the checker reads no file ` +
          'there, because a read of a kernel file can take what it reads',
      ]);
      expect(r.line('PF12')).toContain(`measured ${CODE} is ${target}, not read;`);
      expect(r.code).toBe(1);
    }
  });

  it('refuses a cli.js that resolves to something that is not a file', () => {
    const h = agentCli(fullHost(), null);
    h.dir(CODE, own);
    expect(run(h, '--only', 'PF12').details('PF12')).toEqual([`  PF12 ${CODE}, the code the CLI at ${CLI} loads, is not a file`]);
  });

  it('refuses when the agent\'s home is not there', () => {
    const h = fullHost();
    h.cmd('getent passwd mdone', 'mdone:x:1000:1000::/nonexistent:/bin/bash\n');
    expect(run(h, '--only', 'PF12').line('PF12')).toBe(
      'PF12 REFUSE could not measure: expected every read answers; measured /nonexistent, the agent\'s home, is not there',
    );
  });
});

describe('PF13: the runner unit sees the agent\'s tmux server (S8a-4)', () => {
  const SOCKET = '/tmp/tmux-1000/purple';
  const UNIT_FILE = '/etc/systemd/user/purplemux-agent.service';
  /** The runner's unit as the repo ships it: PF13 passes it (the S8a-4 ruling). */
  const SHIPPED = fs.readFileSync(path.resolve(__dirname, '../../../scripts/service-user/purplemux-agent.service'), 'utf8');
  const PRIVATE_MNT = 'mnt:[4026532500]';
  /** A view whose /tmp is a folder of the host's /tmp, as PrivateTmp=yes gives it. */
  const PRIVATE_TMP = '22 1 8:1 / / rw - ext4 /dev/sda1 rw\n23 22 8:1 /tmp/systemd-private-abc/tmp /tmp rw - ext4 /dev/sda1 rw\n';
  const AGENT_STATUS = (name: string): string => `Name:\t${name}\nUid:\t1000\t1000\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t1000\n`;
  const IN_UNIT = '0::/user.slice/user-1000.slice/user@1000.service/app.slice/purplemux-agent.service\n';
  const own = { uid: AGENT, gid: AGENT };
  const EXPECTED =
    'expected linger on and one user manager of mdone, which sees the host /tmp; the agent\'s tmux server for -L purple at ' +
    '/tmp/tmux-1000/purple on the host; no line of purplemux-agent.service or of a drop-in for it that gives the runner ' +
    'another /tmp, changes /tmp/tmux-1000 or sets TMUX_TMPDIR, and its file only in /etc/systemd/user; each process of the ' +
    'unit sees /tmp/tmux-1000/purple at that path';

  function pf13(h: FakeHost): Run {
    return run(h, '--only', 'PF13');
  }

  const measured = (r: Run): string => r.line('PF13').replace(/^.*; measured /, '');

  /** Tmux servers of the agent, each [pid, socket path, inode], listening in the host's network namespace. */
  function tmuxServers(h: FakeHost, servers: [number, string, number][], mnt: Record<number, string> = {}): FakeHost {
    for (const [pid] of servers) h.proc(pid, AGENT_STATUS('tmux: server'), mnt[pid] ? { mnt: mnt[pid] } : {});
    return h.unix(
      servers.map(([, p, inode]) => unixLine({ inode, path: p })),
      Object.fromEntries(servers.map(([pid, , inode]) => [inode, [pid]])),
    );
  }

  it('passes linger on, one user manager in the host view and no tmux server, before the unit is installed', () => {
    const r = pf13(fullHost());
    expect(r.line('PF13')).toBe(
      `PF13 PASS runner tmux view: ${EXPECTED}; measured user manager pid 2396; no tmux server; unit not installed with ` +
        '0 drop-in(s); 0 process(es) in the unit; 0 finding(s)',
    );
    expect(r.notes('PF13')).toEqual([
      '  PF13 (info) no tmux server listens for -L purple: the runner starts the only one, at /tmp/tmux-1000/purple',
      '  PF13 (info) purplemux-agent.service is not installed: the 0 drop-in(s) that would apply to it were read',
    ]);
    expect(r.details('PF13')).toEqual([]);
    expect(r.code).toBe(0);
  });

  it('passes the unit file that the repo ships, installed, with the live tmux server and the runner in the host view', () => {
    const h = tmuxServers(fullHost(), [[3001, SOCKET, 7001]]);
    h.file(UNIT_FILE, SHIPPED);
    h.proc(3100, AGENT_STATUS('node'));
    h.file('/proc/3100/cgroup', IN_UNIT);
    // The tmux server that the runner started stays in the unit's cgroup (KillMode=process).
    h.file('/proc/3001/cgroup', IN_UNIT);
    const r = pf13(h);
    expect(measured(r)).toBe(
      `user manager pid 2396; the tmux server at ${SOCKET}; unit ${UNIT_FILE} with 0 drop-in(s); 2 process(es) in the unit; 0 finding(s)`,
    );
    expect(r.details('PF13')).toEqual([]);
    expect(r.notes('PF13')).toEqual([]);
    expect(r.code).toBe(0);
  });

  it('notes a second tmux server in another folder beside the live one, and refuses when only that one listens', () => {
    const both = pf13(tmuxServers(fullHost(), [[3001, SOCKET, 7001], [3002, '/var/tmp/tmux-1000/purple', 7002]]));
    expect(both.notes('PF13')).toEqual([
      '  PF13 (info) another tmux server for -L purple listens at /var/tmp/tmux-1000/purple (/var/tmp/tmux-1000/purple on ' +
        'the host; pid 3002); the runner uses the one at /tmp/tmux-1000/purple',
      '  PF13 (info) purplemux-agent.service is not installed: the 0 drop-in(s) that would apply to it were read',
    ]);
    expect(both.code).toBe(0);
    const only = pf13(tmuxServers(fullHost(), [[3002, '/var/tmp/tmux-1000/purple', 7002]]));
    expect(only.details('PF13')).toEqual([
      '  PF13 no tmux server listens at /tmp/tmux-1000/purple on the host, but the one that pid 3002 holds listens at ' +
        '/var/tmp/tmux-1000/purple (/var/tmp/tmux-1000/purple on the host): the runner, with TMUX_TMPDIR unset, would not find it',
    ]);
    expect(measured(only)).toMatch(/^user manager pid 2396; none at \/tmp\/tmux-1000\/purple; .*; 1 finding\(s\)$/);
    expect(only.code).toBe(1);
  });

  it('counts only a listening stream socket named tmux-<agent uid>/purple as a tmux server', () => {
    const h = fullHost().unix([
      unixLine({ inode: 7101, path: SOCKET, flags: '00000000', st: '03' }), // a client's end, connected
      unixLine({ inode: 7102, path: SOCKET, type: '0002' }), // a datagram socket
      unixLine({ inode: 7103, path: '/tmp/tmux-1001/purple' }), // another uid's server
      unixLine({ inode: 7104, path: '/tmp/tmux-1000/default' }), // the agent's other tmux server
    ]);
    const r = pf13(h);
    expect(measured(r)).toMatch(/^user manager pid 2396; no tmux server; /);
    expect(r.code).toBe(0);
  });

  it('refuses a tmux server that binds /tmp/tmux-1000/purple in a private /tmp, and one that no process holds', () => {
    const h = tmuxServers(fullHost(), [[3001, SOCKET, 7001]], { 3001: PRIVATE_MNT });
    h.file('/proc/3001/mountinfo', PRIVATE_TMP);
    expect(pf13(h).details('PF13')).toEqual([
      `  PF13 the tmux server that pid 3001 holds binds ${SOCKET} in its own view, which is ` +
        '/tmp/systemd-private-abc/tmp/tmux-1000/purple on the host: the runner, in the host /tmp, would not find it',
    ]);
    const orphan = fullHost();
    orphan.file('/proc/1/net/unix', UNIX_HEADER + unixLine({ inode: 7001, path: SOCKET }));
    expect(pf13(orphan).details('PF13')).toEqual([
      `  PF13 the tmux server that no process holds binds ${SOCKET} in its own view, which is no host path on the host: ` +
        'the runner, in the host /tmp, would not find it',
    ]);
  });

  it('cannot measure with linger off, or with no user manager of the agent, or with two', () => {
    const noLinger = fullHost();
    delete noLinger.paths['/var/lib/systemd/linger/mdone'];
    const a = pf13(noLinger);
    expect(measured(a)).toBe('cannot measure: linger off, 1 user manager(s)');
    expect(a.details('PF13')).toEqual([
      '  PF13 /var/lib/systemd/linger/mdone is not there: with linger off, no user manager starts the runner after a reboot',
    ]);
    expect(a.code).toBe(1);
    const none = fullHost();
    delete none.paths['/proc/2396/status'];
    expect(pf13(none).details('PF13')).toEqual([
      '  PF13 0 user managers (systemd --user) of uid 1000 run, not one: the runner\'s view cannot be told',
    ]);
    expect(pf13(userManager(fullHost(), 2397)).details('PF13')).toEqual([
      '  PF13 2 user managers (systemd --user) of uid 1000 run (pids 2396, 2397), not one: the runner\'s view cannot be told',
    ]);
  });

  it('counts as the user manager only a systemd --user whose four uids are the agent\'s', () => {
    const h = fullHost();
    h.proc(2401, AGENT_STATUS('systemd')).file('/proc/2401/cmdline', '/sbin/init\0'); // an init of uid 1000
    h.proc(2402, ROOT_STATUS.replace('init', 'systemd')).file('/proc/2402/cmdline', '/usr/lib/systemd/systemd\0--user\0');
    h.proc(2403, 'Name:\tsystemd\nUid:\t1000\t0\t1000\t1000\nGid:\t1000\t1000\t1000\t1000\nGroups:\t\n');
    h.file('/proc/2403/cmdline', '/usr/lib/systemd/systemd\0--user\0');
    h.proc(2404, AGENT_STATUS('systemd')).file('/proc/2404/cmdline', '/usr/lib/systemd/systemd\0--system\0');
    h.proc(2405, AGENT_STATUS('bash')).file('/proc/2405/cmdline', '/usr/lib/systemd/systemd\0--user\0');
    const r = pf13(h);
    expect(measured(r)).toMatch(/^user manager pid 2396; /);
    expect(r.code).toBe(0);
  });

  it('refuses a user manager whose /tmp is not the host /tmp', () => {
    const h = userManager(fullHost(), 2396, { mnt: PRIVATE_MNT });
    h.file('/proc/2396/mountinfo', PRIVATE_TMP);
    const r = pf13(h);
    expect(r.details('PF13')).toEqual([
      '  PF13 the user manager (pid 2396) sees /tmp as /tmp/systemd-private-abc/tmp on the host: each unit it starts does too',
    ]);
    expect(r.code).toBe(1);
  });

  it('refuses each loaded line that gives the runner another /tmp, changes the tmux folder or sets TMUX_TMPDIR, in each drop-in folder that applies', () => {
    const h = fullHost();
    for (const d of ['/home/mdone/.config', '/home/mdone/.config/systemd', '/home/mdone/.config/systemd/user']) h.dir(d, own);
    h.dir('/run/user/1000/systemd', own).dir('/run/user/1000/systemd/transient', own);
    h.file('/etc/systemd/user/service.d/10-tmp.conf',
      '[Service]\nPrivateTmp=yes\nPrivateTmp=disconnected\nDynamicUser=yes\nRootDirectory=/srv/root\nRootImage=/srv/root.img\nProtectSystem=strict\n');
    h.file('/home/mdone/.config/systemd/user/purplemux-.service.d/20-paths.conf',
      'TemporaryFileSystem=/tmp:ro\nBindPaths=/srv/t:/tmp\nBindReadOnlyPaths=-/srv/x:/tmp/tmux-1000\nInaccessiblePaths=-/tmp/tmux-1000/purple\n' +
        'ReadOnlyPaths=%T\nMountImages=/srv/i.raw:/tmp\nInaccessiblePaths=%E/x\nMountImages=/srv/i.raw\n', own);
    h.file('/run/user/1000/systemd/transient/purplemux-agent.service.d/30-env.conf',
      'Environment="TMUX_TMPDIR=/var/tmp"\nEnvironmentFile=-%h/.runner-env\nPassEnvironment=LANG TMUX_TMPDIR\nEnvironmentFile=%E/env\n' +
        'Environment="A=1\n', own);
    h.file('/home/mdone/.runner-env', '# the runner\nTMUX_TMPDIR=/var/tmp\n', own);
    const r = pf13(h);
    const env = '/run/user/1000/systemd/transient/purplemux-agent.service.d/30-env.conf';
    const paths = '/home/mdone/.config/systemd/user/purplemux-.service.d/20-paths.conf';
    const tmp = '/etc/systemd/user/service.d/10-tmp.conf';
    const sets = 'sets TMUX_TMPDIR, so tmux looks for its server outside /tmp';
    const near = (p: string): string => `changes ${p}, at or around the tmux socket folder /tmp/tmux-1000`;
    expect(r.details('PF13')).toEqual([
      `  PF13 ${env}: Environment="TMUX_TMPDIR=/var/tmp" ${sets}`,
      `  PF13 ${env}: EnvironmentFile=-%h/.runner-env ${sets}`,
      `  PF13 ${env}: PassEnvironment=LANG TMUX_TMPDIR ${sets}`,
      `  PF13 ${env}: EnvironmentFile=%E/env names %E/env, which this check cannot place`,
      `  PF13 ${env}: Environment="A=1 does not parse (No closing quotation)`,
      `  PF13 ${paths}: TemporaryFileSystem=/tmp:ro ${near('/tmp')}`,
      `  PF13 ${paths}: BindPaths=/srv/t:/tmp ${near('/tmp')}`,
      `  PF13 ${paths}: BindReadOnlyPaths=-/srv/x:/tmp/tmux-1000 ${near('/tmp/tmux-1000')}`,
      `  PF13 ${paths}: InaccessiblePaths=-/tmp/tmux-1000/purple ${near('/tmp/tmux-1000/purple')}`,
      `  PF13 ${paths}: ReadOnlyPaths=%T ${near('/tmp')}`,
      `  PF13 ${paths}: MountImages=/srv/i.raw:/tmp ${near('/tmp')}`,
      `  PF13 ${paths}: InaccessiblePaths=%E/x names %E/x, which this check cannot place`,
      `  PF13 ${paths}: MountImages=/srv/i.raw names no mount point, which this check cannot place`,
      `  PF13 ${tmp}: PrivateTmp=yes gives the runner its own /tmp`,
      `  PF13 ${tmp}: PrivateTmp=disconnected gives the runner its own /tmp`,
      `  PF13 ${tmp}: DynamicUser=yes runs the runner as another uid, with its own /tmp`,
      `  PF13 ${tmp}: RootDirectory=/srv/root gives the runner another root, so another /tmp`,
      `  PF13 ${tmp}: RootImage=/srv/root.img gives the runner another root, so another /tmp`,
      `  PF13 ${tmp}: ProtectSystem=strict makes /tmp read-only for the runner, so tmux cannot make its socket`,
    ]);
    expect(measured(r)).toBe('user manager pid 2396; no tmux server; unit not installed with 3 drop-in(s); 0 process(es) in the unit; 19 finding(s)');
    expect(r.code).toBe(1);
  });

  it('passes lines that keep the host /tmp and leave the tmux folder and TMUX_TMPDIR alone, and skips folders that do not apply', () => {
    const h = fullHost();
    h.file('/etc/systemd/user/purplemux-agent.service.d/10-ok.conf',
      'PrivateTmp=no\nPrivateTmp=\nPrivateTmp=false\nDynamicUser=no\nRootDirectory=\nProtectSystem=full\nBindPaths=/srv/a:/srv/b\n' +
        'InaccessiblePaths=%h/secret /tmp/other /srv/100%%\nReadOnlyPaths=/var/tmp\nEnvironment=FOO=1 "BAR=two words"\nPassEnvironment=LANG\n' +
        'EnvironmentFile=-/etc/purplemux/runner.env\nEnvironmentFile=-/etc/purplemux/none.env\n');
    h.file('/etc/purplemux/runner.env', 'LANG=C\n');
    h.file('/etc/systemd/user/other.service.d/10-x.conf', 'PrivateTmp=yes\n');
    h.file('/etc/systemd/user/purplemux-agentx.service.d/10-x.conf', 'PrivateTmp=yes\n');
    h.file('/etc/systemd/user/purplemux-agent.service.d/10-x.txt', 'PrivateTmp=yes\n');
    const r = pf13(h);
    expect(r.details('PF13')).toEqual([]);
    expect(measured(r)).toBe('user manager pid 2396; no tmux server; unit not installed with 1 drop-in(s); 0 process(es) in the unit; 0 finding(s)');
    expect(r.code).toBe(0);
  });

  it('refuses a unit file of that name outside /etc/systemd/user, or a link there', () => {
    const h = fullHost();
    for (const d of ['/home/mdone/.config', '/home/mdone/.config/systemd', '/home/mdone/.config/systemd/user']) h.dir(d, own);
    h.file('/home/mdone/.config/systemd/user/purplemux-agent.service', SHIPPED, own);
    h.file(UNIT_FILE, SHIPPED);
    const r = pf13(h);
    expect(r.details('PF13')).toEqual([
      '  PF13 /home/mdone/.config/systemd/user/purplemux-agent.service: a unit file of that name is outside /etc/systemd/user: ' +
        'only the copy that the installer puts in /etc/systemd/user, owned by root, may define the runner',
    ]);
    expect(measured(r)).toContain('unit /home/mdone/.config/systemd/user/purplemux-agent.service with 0 drop-in(s)');
    const linked = fullHost();
    linked.file('/srv/unit', SHIPPED).link(UNIT_FILE, '/srv/unit');
    expect(pf13(linked).details('PF13')).toEqual([
      `  PF13 ${UNIT_FILE}: a unit file of that name is a link: only the copy that the installer puts in /etc/systemd/user, ` +
        'owned by root, may define the runner',
    ]);
  });

  it('never reads a drop-in that resolves into /proc: it refuses', () => {
    const h = fullHost();
    for (const d of ['/home/mdone/.config', '/home/mdone/.config/systemd', '/home/mdone/.config/systemd/user']) h.dir(d, own);
    h.dir('/home/mdone/.config/systemd/user/service.d', own);
    h.file('/proc/kmsg', 'PrivateTmp=yes\n', { mode: '0400' });
    h.link('/home/mdone/.config/systemd/user/service.d/x.conf', '/proc/kmsg');
    expect(pf13(h).details('PF13')).toEqual([
      '  PF13 /home/mdone/.config/systemd/user/service.d/x.conf resolves to /proc/kmsg, on proc at /proc: not read',
    ]);
  });

  it('refuses a process of the runner unit that sees the tmux socket elsewhere; cgroup v1 and v2 lines both count', () => {
    const h = tmuxServers(fullHost(), [[3001, SOCKET, 7001]]);
    h.file(UNIT_FILE, SHIPPED);
    h.proc(3100, AGENT_STATUS('node'), { mnt: PRIVATE_MNT }).file('/proc/3100/mountinfo', PRIVATE_TMP).file('/proc/3100/cgroup', IN_UNIT);
    h.proc(3101, AGENT_STATUS('git')).file('/proc/3101/cgroup', '1:name=systemd:/user.slice/user@1000.service/app.slice/purplemux-agent.service\n');
    h.proc(3102, AGENT_STATUS('vim')).file('/proc/3102/cgroup', '0::/user.slice/user@1000.service/app.slice/purplemux-agent.services\n');
    const r = pf13(h);
    expect(r.details('PF13')).toEqual([
      '  PF13 pid 3100 (node) of purplemux-agent.service sees /tmp/tmux-1000/purple as /tmp/systemd-private-abc/tmp/tmux-1000/purple on the host',
    ]);
    expect(measured(r)).toBe(
      `user manager pid 2396; the tmux server at ${SOCKET}; unit ${UNIT_FILE} with 0 drop-in(s); 2 process(es) in the unit; 1 finding(s)`,
    );
    expect(r.code).toBe(1);
  });
});

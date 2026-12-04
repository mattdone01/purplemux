import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// scripts/service-user/polkit-pin.py takes PF8's pin from the archive (review S8a-3 r1 F1). These tests run it offline:
// a small archive is built in a temporary folder, its .deb files in memory, its InRelease clearsigned by a key made for
// the test. The tool reads it through a file:// mirror and verifies it with gpgv, as it verifies the Ubuntu archive.

const TOOL = path.resolve(__dirname, '../../../scripts/service-user/polkit-pin.py');
const SUITE = 'resolute';
const POCKETS = [SUITE, `${SUITE}-updates`, `${SUITE}-security`];
const COMPONENTS = ['main', 'restricted', 'universe', 'multiverse'];
const RULES = 'usr/share/polkit-1/rules.d';

const md5 = (text: string): string => crypto.createHash('md5').update(text).digest('hex');
const sha256 = (data: Buffer): string => crypto.createHash('sha256').update(data).digest('hex');

/** One member of a data.tar: a file (text), a symbolic link (target) or a hard link (hard). */
interface ITarEntry {
  name: string;
  text?: string;
  target?: string;
  hard?: string;
}

const field = (value: string, size: number): Buffer => {
  const out = Buffer.alloc(size);
  out.write(value, 'utf8');
  return out;
};
const octal = (value: number, size: number): Buffer => field(`${value.toString(8).padStart(size - 1, '0')}\0`, size);

/** A ustar archive, as dpkg-deb writes data.tar: one 512-byte header per member, then its data to a 512 boundary. */
const tar = (entries: ITarEntry[]): Buffer => {
  const blocks: Buffer[] = [];
  for (const e of entries) {
    const data = Buffer.from(e.text ?? '', 'utf8');
    const type = e.target !== undefined ? '2' : e.hard !== undefined ? '1' : '0';
    const header = Buffer.concat([
      field(e.name, 100), octal(0o644, 8), octal(0, 8), octal(0, 8), octal(type === '0' ? data.length : 0, 12),
      octal(0, 12), field('        ', 8), field(type, 1), field(e.target ?? e.hard ?? '', 100), field('ustar\0', 6),
      field('00', 2), field('root', 32), field('root', 32), octal(0, 8), octal(0, 8), field('', 155), field('', 12),
    ]);
    let sum = 0;
    for (const byte of header) sum += byte;
    field(`${sum.toString(8).padStart(6, '0')}\0 `, 8).copy(header, 148);
    blocks.push(header);
    if (type === '0') blocks.push(data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
};

/** A .deb: an ar archive of debian-binary, control.tar.gz and the data.tar member [name]. */
const deb = (name: string, data: Buffer): Buffer => {
  const member = (id: string, body: Buffer) => {
    const header = Buffer.from(
      `${id.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(body.length).padEnd(10)}\`\n`,
    );
    return Buffer.concat([header, body, body.length % 2 ? Buffer.from('\n') : Buffer.alloc(0)]);
  };
  return Buffer.concat([
    Buffer.from('!<arch>\n'),
    member('debian-binary', Buffer.from('2.0\n')),
    member('control.tar.gz', zlib.gzipSync(tar([{ name: './control', text: 'Package: x\n' }]))),
    member(name, data),
  ]);
};

/** What a package ships, and the md5 values the pin must hold for it. */
const DEFAULT_V1 = 'polkit.addRule(function () { return null; });\n';
const DEFAULT_V2 = 'polkit.addRule(function () { return polkit.Result.NOT_HANDLED; });\n';
const ADMIN = 'polkit.addAdminRule(function () { return ["unix-group:sudo"]; });\n';
const LOGIND = 'polkit.addRule(function (action) { return null; });\n';

const AT_120 = `${'b'.repeat(50)}.rules`;
const AT_121 = `${'c'.repeat(51)}.rules`;

const polkitd = (defaultRules: string): ITarEntry[] => [
  { name: './usr/share/polkit-1/rules.d/50-org.freedesktop.default.rules', text: defaultRules },
  { name: './usr/share/polkit-1/rules-src/49-ubuntu-admin.js', text: ADMIN },
  // A link the package ships: polkitd reads its target.
  { name: './usr/share/polkit-1/rules.d/49-ubuntu-admin.rules', target: '../rules-src/49-ubuntu-admin.js' },
  // Neither one is a rules file of a rules folder.
  { name: './usr/share/polkit-1/rules.d/50-org.freedesktop.default.rules.example', text: 'x' },
  { name: './usr/share/polkit-1/actions/org.freedesktop.policykit.policy', text: '<policyconfig/>' },
  { name: './usr/share/doc/polkitd/example.rules', text: 'not read by polkitd' },
];

interface IPackage {
  pocket: string;
  name: string;
  version: string;
  deb: Buffer;
}

interface IArchive {
  /** Changes made after the indexes are built, to break one step. */
  tamper?: (root: string) => void;
  /** An index the signed Release leaves out. */
  unlisted?: string;
  packages?: IPackage[];
  /** The Suite each pocket's signed Release names (the pocket itself when not set). */
  suiteOf?: (pocket: string) => string;
}

let work = '';
let gnupg = '';
let keyring = '';

const gpg = (...args: string[]) => {
  const done = spawnSync('gpg', ['--batch', '--homedir', gnupg, '--pinentry-mode', 'loopback', '--passphrase', '', ...args], {
    encoding: 'utf8',
  });
  if (done.status !== 0) throw new Error(`gpg ${args[0]}: ${done.stderr}`);
  return done;
};

const defaultPackages = (): IPackage[] => [
  { pocket: SUITE, name: 'polkitd', version: '127-1', deb: deb('data.tar.zst', zlib.zstdCompressSync(tar(polkitd(DEFAULT_V1)))) },
  { pocket: `${SUITE}-updates`, name: 'polkitd', version: '127-1ubuntu1', deb: deb('data.tar.gz', zlib.gzipSync(tar(polkitd(DEFAULT_V2)))) },
  {
    pocket: `${SUITE}-security`,
    name: 'systemd',
    version: '259-1ubuntu2',
    deb: deb('data.tar', tar([
      { name: './usr/share/polkit-1/rules.d/10-systemd-logind.rules', text: LOGIND },
      // Names whose POLKIT_STOCK lines are 120 and 121 columns long: the first stays on one line, the second wraps.
      { name: `./usr/share/polkit-1/rules.d/${AT_120}`, text: LOGIND },
      { name: `./usr/share/polkit-1/rules.d/${AT_121}`, text: LOGIND },
      { name: './etc/polkit-1/rules.d/60-local.rules', hard: './usr/share/polkit-1/rules.d/10-systemd-logind.rules' },
    ])),
  },
];

/** Writes an archive under a new folder of [work] and returns its file:// mirror. */
const archive = (opts: IArchive = {}): string => {
  const root = fs.mkdtempSync(path.join(work, 'mirror-'));
  const packages = opts.packages ?? defaultPackages();
  for (const pocket of POCKETS) {
    const dists = path.join(root, 'dists', pocket);
    fs.mkdirSync(dists, { recursive: true });
    const mine = packages.filter((p) => p.pocket === pocket);
    const sums: string[] = [];
    const index = (name: string, data: Buffer) => {
      fs.mkdirSync(path.dirname(path.join(dists, name)), { recursive: true });
      fs.writeFileSync(path.join(dists, name), data);
      if (`${pocket}/${name}` !== opts.unlisted) sums.push(` ${sha256(data)} ${String(data.length).padStart(16)} ${name}`);
    };
    // Contents names each package with a rules file, and other files that the tool skips.
    const contents = ['usr/bin/bash                                            shells/bash'];
    for (const p of mine) contents.push(`${RULES}/x-${p.name}.rules                admin/${p.name}`);
    // Not a rules file, and not in a rules folder: bash is never fetched (its .deb is not there).
    contents.push(`${RULES}/50-default.rules.example                shells/bash`);
    contents.push('usr/share/doc/bash/example.rules                         shells/bash');
    index('Contents-amd64.gz', zlib.gzipSync(contents.join('\n') + '\n'));
    for (const component of COMPONENTS) {
      const stanzas: string[] = [];
      if (component === 'main') {
        for (const p of mine) {
          const file = `pool/main/${p.name[0]}/${p.name}/${p.name}_${p.version}_amd64.deb`;
          fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
          fs.writeFileSync(path.join(root, file), p.deb);
          stanzas.push(`Package: ${p.name}\nArchitecture: amd64\nVersion: ${p.version}\nFilename: ${file}\nSize: ${p.deb.length}\nSHA256: ${sha256(p.deb)}\n`);
        }
        // A package with no rules file, and another architecture: never fetched (neither .deb is there).
        stanzas.push('Package: bash\nArchitecture: amd64\nVersion: 5.3-1\nFilename: pool/main/b/bash/bash_5.3-1_amd64.deb\nSHA256: 00\n');
        stanzas.push('Package: polkitd\nArchitecture: i386\nVersion: 127-1\nFilename: pool/main/p/polkitd/polkitd_127-1_i386.deb\nSHA256: 00\n');
      }
      index(`${component}/binary-amd64/Packages.gz`, zlib.gzipSync(stanzas.join('\n')));
    }
    const release = `Origin: Test\nSuite: ${opts.suiteOf ? opts.suiteOf(pocket) : pocket}\nDate: Fri, 04 Dec 2026 09:03:24 UTC\nSHA256:\n${sums.join('\n')}\n`;
    fs.writeFileSync(path.join(dists, 'Release'), release);
    gpg('--clearsign', '--output', path.join(dists, 'InRelease'), path.join(dists, 'Release'));
  }
  opts.tamper?.(root);
  return `file://${root}`;
};

const pin = (mirror: string, ...extra: string[]) => {
  const done = spawnSync('python3', ['-I', TOOL, SUITE, '--mirror', mirror, '--keyring', keyring, ...extra], { encoding: 'utf8' });
  return { code: done.status, out: done.stdout, err: done.stderr.trim() };
};

beforeAll(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'polkit-pin-'));
  gnupg = path.join(work, 'gnupg');
  fs.mkdirSync(gnupg, { mode: 0o700 });
  gpg('--quick-gen-key', 'polkit-pin test <polkit-pin@example.invalid>', 'ed25519', 'sign', 'never');
  keyring = path.join(work, 'keyring.gpg');
  const exported = spawnSync('gpg', ['--batch', '--homedir', gnupg, '--export']);
  if (exported.status !== 0 || exported.stdout.length === 0) throw new Error('gpg --export: no key');
  fs.writeFileSync(keyring, exported.stdout);
}, 60_000);

afterAll(() => {
  spawnSync('gpgconf', ['--homedir', gnupg, '--kill', 'gpg-agent']);
  fs.rmSync(work, { recursive: true, force: true });
});

describe('polkit-pin.py: the pin of PF8, taken from a signed archive (offline)', () => {
  it('pins each rules file of each listed version: zstd, gzip and plain data.tar; a link is read at its target', () => {
    const r = pin(archive());
    expect(r.err).toBe('');
    expect(r.code).toBe(0);
    const result = JSON.parse(r.out);
    expect(result.pin).toEqual({
      '/etc/polkit-1/rules.d/60-local.rules': [md5(LOGIND)],
      [`/${RULES}/10-systemd-logind.rules`]: [md5(LOGIND)],
      [`/${RULES}/${AT_120}`]: [md5(LOGIND)],
      [`/${RULES}/${AT_121}`]: [md5(LOGIND)],
      [`/${RULES}/49-ubuntu-admin.rules`]: [md5(ADMIN)],
      [`/${RULES}/50-org.freedesktop.default.rules`]: [md5(DEFAULT_V1), md5(DEFAULT_V2)].sort(),
    });
    expect(result.indexes).toEqual(Object.fromEntries(POCKETS.map((p) => [p, 'Fri, 04 Dec 2026 09:03:24 UTC'])));
    expect(result.sources.map((s: { pocket: string; package: string; version: string }) => `${s.pocket} ${s.package} ${s.version}`)).toEqual([
      `${SUITE} polkitd 127-1`,
      `${SUITE}-updates polkitd 127-1ubuntu1`,
      `${SUITE}-security systemd 259-1ubuntu2`,
    ]);
    expect(result.sources[0].files).toContainEqual([`/${RULES}/49-ubuntu-admin.rules`, md5(ADMIN), 'link -> ../rules-src/49-ubuntu-admin.js']);
  });

  it('prints the POLKIT_STOCK entry in the layout of preflight.py', () => {
    const r = pin(archive(), '--python');
    expect(r.code).toBe(0);
    const two = [md5(DEFAULT_V1), md5(DEFAULT_V2)].sort().map((m) => `'${m}',`).join(' ');
    expect(r.out).toBe(
      [
        `    '${SUITE}': {`,
        `        '/etc/polkit-1/rules.d/60-local.rules': ('${md5(LOGIND)}',),`,
        `        f'{_STOCK_DIR}/10-systemd-logind.rules': ('${md5(LOGIND)}',),`,
        `        f'{_STOCK_DIR}/49-ubuntu-admin.rules': ('${md5(ADMIN)}',),`,
        `        f'{_STOCK_DIR}/50-org.freedesktop.default.rules':`,
        `            (${two}),`,
        `        f'{_STOCK_DIR}/${AT_120}': ('${md5(LOGIND)}',),`,
        `        f'{_STOCK_DIR}/${AT_121}':`,
        `            ('${md5(LOGIND)}',),`,
        '    },',
        '',
      ].join('\n'),
    );
  });

  const refused = (mirror: string) => {
    const r = pin(mirror);
    expect(r.out).toBe('');
    expect(r.code).toBe(1);
    return r.err;
  };

  it('refuses an InRelease whose signed text was changed', () => {
    const mirror = archive({
      tamper: (root) => {
        const file = path.join(root, 'dists', `${SUITE}-updates`, 'InRelease');
        fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('Origin: Test', 'Origin: Tess'));
      },
    });
    expect(refused(mirror)).toMatch(/^polkit-pin: gpgv refused the InRelease: [^]*BAD signature/);
  });

  it('refuses an InRelease signed by a key that is not in the keyring', () => {
    const mirror = archive();
    const other = path.join(work, 'empty.gpg');
    fs.writeFileSync(other, Buffer.alloc(0));
    const r = spawnSync('python3', ['-I', TOOL, SUITE, '--mirror', mirror, '--keyring', other], { encoding: 'utf8' });
    expect(r.stdout).toBe('');
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/^polkit-pin: gpgv refused the InRelease: /);
  });

  // #148 r2: the archive key signs every suite, and the mirror is plain http, so a validly signed InRelease of another
  // suite could stand in for the one asked for and widen the pin.
  it('refuses a signed Release whose Suite is not the pocket it asked for, or names none', () => {
    expect(refused(archive({ suiteOf: (pocket) => (pocket === `${SUITE}-security` ? `${SUITE}-proposed` : pocket) }))).toBe(
      `polkit-pin: ${SUITE}-security: the signed Release is for suite ${SUITE}-proposed, not ${SUITE}-security`,
    );
    expect(refused(archive({ suiteOf: (pocket) => (pocket === SUITE ? '' : pocket) }))).toBe(
      `polkit-pin: ${SUITE}: the signed Release is for suite (none), not ${SUITE}`,
    );
  });

  it('refuses a Contents, a Packages or a .deb whose sha256 is not the one the step before it names', () => {
    const swap = (rel: string, data: Buffer) => (root: string) => fs.writeFileSync(path.join(root, rel), data);
    expect(refused(archive({ tamper: swap(`dists/${SUITE}/Contents-amd64.gz`, zlib.gzipSync('')) }))).toMatch(
      new RegExp(`^polkit-pin: ${SUITE} Contents-amd64.gz: sha256 [0-9a-f]{64} is not [0-9a-f]{64}, the one the step before it names$`),
    );
    expect(refused(archive({ tamper: swap(`dists/${SUITE}-security/main/binary-amd64/Packages.gz`, zlib.gzipSync('')) }))).toMatch(
      new RegExp(`^polkit-pin: ${SUITE}-security main/binary-amd64/Packages.gz: sha256 `),
    );
    expect(refused(archive({ tamper: swap('pool/main/p/polkitd/polkitd_127-1_amd64.deb', deb('data.tar', tar(polkitd('x')))) }))).toMatch(
      /^polkit-pin: file:\/\/.*\/pool\/main\/p\/polkitd\/polkitd_127-1_amd64.deb: sha256 /,
    );
  });

  it('refuses when the signed Release names no Contents, or no Packages of a component', () => {
    expect(refused(archive({ unlisted: `${SUITE}-updates/Contents-amd64.gz` }))).toBe(
      `polkit-pin: ${SUITE}-updates: the signed Release names no Contents-amd64.gz`,
    );
    expect(refused(archive({ unlisted: `${SUITE}/universe/binary-amd64/Packages.gz` }))).toBe(
      `polkit-pin: ${SUITE}: the signed Release names no universe/binary-amd64/Packages.gz`,
    );
  });

  it('refuses a rules link to a file the package does not hold, and a chain of links that does not end', () => {
    const one = (entries: ITarEntry[]): IPackage[] => [{ pocket: SUITE, name: 'polkitd', version: '1', deb: deb('data.tar', tar(entries)) }];
    expect(refused(archive({ packages: one([{ name: `./${RULES}/50-x.rules`, target: '/etc/elsewhere.js' }]) }))).toBe(
      `polkit-pin: /${RULES}/50-x.rules: links to /etc/elsewhere.js, which the package does not hold`,
    );
    const loop = one([
      { name: `./${RULES}/50-x.rules`, target: '50-y.rules' },
      { name: `./${RULES}/50-y.rules`, target: '50-x.rules' },
    ]);
    expect(refused(archive({ packages: loop }))).toBe(`polkit-pin: /${RULES}/50-x.rules: more than 8 links`);
  });
});

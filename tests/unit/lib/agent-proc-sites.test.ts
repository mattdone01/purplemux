import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { fsProcReads, procPaths } from './member-scan';

// S5b2-2b: every read of another process's /proc goes through the agent side (agentSide().proc and procFind), which a
// runner answers in service-user mode. A new /proc path or a new fs read of one fails here. Two rules, on the one
// scanner (`member-scan.ts`): R1 finds every /proc path (a literal, a template, a `+` chain or a path join, judged by
// its leading static text); R2 finds every fs read whose first argument is one, through `const` names. The server's own
// process (`/proc/self`, its own pid resolved by scope) and the host files (uptime, mounts, meminfo, loadavg, and the
// boot id the server lock stores, #168 r1) stay. The lock reads its holder through the local side's reader.
// There is no pending list: every site moved.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** The files that may hold a /proc path, each with its reason. */
const ALLOWED: Record<string, string> = {
  'src/lib/agent-side/local-proc.ts': 'the local side\'s process reads: the only reader',
  'src/lib/agent-side/runner-tmux-view.ts':
    'the runner\'s start guard (S8a-4 r1): it runs in the runner, as the agents\' uid, before its first dial and before any agent side exists',
  'src/lib/job-file-policy.ts': '`/proc` as a denied folder of a job file: no read',
};

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

const parseFile = (file: string) => parse(file, fs.readFileSync(path.join(ROOT, file), 'utf-8'));

/** R1 and R2 of `sf`, as `<file>:<line> <what>`. */
const procSites = (sf: ts.SourceFile): string[] => [...procPaths(sf), ...fsProcReads(sf)];

describe('every read of another process\'s /proc goes through the agent side (S5b2-2b)', () => {
  it('no module outside the allowed files names a /proc path or reads one with fs', () => {
    const files = [...sourcesUnder(SRC), path.join(ROOT, 'server.ts')].map((file) => path.relative(ROOT, file));
    const found = files.filter((file) => !(file in ALLOWED)).flatMap((file) => procSites(parseFile(file)));
    expect(found).toEqual([]);
  }, 120_000);

  it('the allowed files still hold their /proc paths, so no allow entry is empty', () => {
    expect(procPaths(parseFile('src/lib/agent-side/local-proc.ts')).length).toBeGreaterThan(0);
    expect(procPaths(parseFile('src/lib/job-file-policy.ts')).length).toBeGreaterThan(0);
    // job-file-policy names /proc to deny it: it reads none.
    expect(fsProcReads(parseFile('src/lib/job-file-policy.ts'))).toEqual([]);
  });

  it('the moved modules read their host files and their own process only', () => {
    for (const file of ['src/lib/tab-reaper.ts', 'src/lib/tab-orphans.ts', 'src/lib/process-utils.ts', 'src/lib/liveness-manager.ts', 'src/lib/tmux.ts']) {
      expect(procSites(parseFile(file)), file).toEqual([]);
    }
  });
});

describe('the /proc rules of the scanner (HARDEST INPUT 1)', () => {
  it.each([
    ['the shadowed process of a loop (the :180 shape)', "import fs from 'fs/promises'; for (const process of list) await fs.readFile(`/proc/${process.pid}/stat`);"],
    ['a helper-wrapped read', 'readText(`/proc/${p}/comm`);'],
    ['a path held in a const, then read', "import fs from 'fs/promises'; const f = '/proc/' + p + '/environ'; fs.readFile(f);"],
    ['a path join', "import path from 'path'; path.join('/proc', String(p), 'cwd');"],
    ['a name that only starts like self', "const f = '/proc/selfish';"],
    ['a substitution after /proc/self', 'const f = `/proc/self${x}`;'],
    ['a + after /proc/self', "const f = '/proc/self' + x;"],
    ['the process table', "import fs from 'fs/promises'; fs.readdir('/proc');"],
    ['a sync stat read', "import { readFileSync } from 'fs'; readFileSync(`/proc/${pid}/stat`, 'utf-8');"],
    ['a stat through fs.promises', "import fs from 'fs'; fs.promises.stat('/proc/' + pid);"],
    ['a read stream', "import { createReadStream } from 'fs'; createReadStream(`/proc/${pid}/environ`);"],
    ['a split literal', "const f = '/pro' + 'c/1/environ';"],
    ['a pid of another object', 'readText(`/proc/${child.pid}/stat`);'],
    ['a let pid that may change', 'let me = process.pid; me = other; readText(`/proc/${me}/stat`);'],
    ['the own pid followed by more than a slash', 'readText(`/proc/${process.pid}0/stat`);'],
    ['/proc itself', "const root = '/proc';"],
    ['another /proc file of the host', "const f = '/proc/cpuinfo';"],
    ['a template in a template', 'const f = `${`/proc/${pid}`}`;'],
    // #155 review r1 (2): the path as the kernel reads it
    ['a path join from the root', "import path from 'path'; path.join('/', 'proc', String(p), 'cwd');"],
    ['a path resolve from the root', "import path from 'path'; path.resolve('/', 'proc', String(p), 'environ');"],
    ['the root of the own process', "const f = '/proc/self/root/proc/1/environ';"],
    ['a step up out of the own process', 'const f = `/proc/self/../${p}/environ`;'],
    ['the cwd of the own process', "const f = '/proc/self/cwd/x';"],
    ['a substitution in place of the entry under /proc/self', 'const f = `/proc/self/${entry}/x`;'],
    ['a doubled slash', "const f = '//proc/' + p + '/stat';"],
  ])('fails %s', (_why, code) => {
    expect(procSites(parse('x.ts', code)).length).toBeGreaterThan(0);
  });

  it.each([
    ['the own pid, destructured from process', "import { readFileSync } from 'fs'; const { pid } = process; readFileSync(`/proc/${pid}/stat`);"],
    ['the own pid itself', 'readText(`/proc/${process.pid}/stat`);'],
    ['the own pid through a const', 'const me = process.pid; readText(`/proc/${me}/stat`);'],
    ['the own pid alone', 'readText(`/proc/${process.pid}`);'],
    ['/proc/self', "const a = '/proc/self'; const b = '/proc/self/environ';"],
    ['a descriptor of the own process', 'readlink(`/proc/self/fd/${handle.fd}`);'],
    ['the host files', "const a = '/proc/uptime'; const b = '/proc/mounts'; const c = '/proc/meminfo'; const d = '/proc/loadavg';"],
    ['the boot id, read', "import fs from 'fs'; const BOOT = '/proc/sys/kernel/random/boot_id'; fs.readFileSync(BOOT, 'utf-8');"],
    ['a path join under /proc/self', "import path from 'path'; path.join('/proc/self', 'fd', String(fd));"],
    ['a shell script that reads /proc on another host', 'const script = `\nst=$(cat "/proc/$1/stat")\n[ -O "/proc/$p" ]`;'],
    ['a comment', '// readFile(`/proc/${pid}/environ`)\nconst x = 1;'],
    ['a path that only holds /proc later', "const f = 'x/proc/1'; const g = dir + '/proc/1';"],
    ['an fs read of another path', "import fs from 'fs/promises'; fs.readFile(`/tmp/${pid}`);"],
  ])('passes %s', (_why, code) => {
    expect(procSites(parse('x.ts', code))).toEqual([]);
  });

  it('R2 names the read site of a /proc path held in a const, to depth 8', () => {
    const chain = Array.from({ length: 7 }, (_, i) => `const c${i + 1} = c${i};`).join(' ');
    const found = fsProcReads(parse('x.ts', `import fs from 'fs/promises'; const c0 = '/proc/' + p; ${chain} fs.readFile(c7);`));
    expect(found).toEqual(['x.ts:1 readFile of a /proc path']);
    expect(fsProcReads(parse('x.ts', "import fs from 'fs'; const f = `/proc/${p}/stat`; fs.readFileSync(f);"))).toEqual(['x.ts:1 readFileSync of a /proc path']);
    expect(fsProcReads(parse('x.ts', "import fs from 'fs'; let f = `/proc/${p}`; fs.statSync(f);"))).toEqual([]);
  });
});

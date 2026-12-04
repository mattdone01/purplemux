import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { fsWatches, processKills } from './member-scan';

// S5b2: every fs watch and every real signal to another process goes through the agent side (agentSide().watch and
// agentSide().signal), which a runner answers in service-user mode. A new fs watch or process kill fails here. The
// scanner is the one the agent-files guard uses (`member-scan.ts`, review r1 (1)): it tracks imports, require and
// import(), aliases, destructures, element and computed access, `promises`, and `globalThis.process`.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** The agent side's own implementation of watch and signal, and of its process calls. */
const AGENT_SIDE_IMPL = new Set(['src/lib/agent-side/local-watch.ts', 'src/lib/agent-side/local.ts']);

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Each fs watch and each real signal to another process in `sf`, as `<file>:<line> <what>`. */
const watchAndSignalSites = (sf: ts.SourceFile): string[] => [...fsWatches(sf), ...processKills(sf)];

describe('every fs watch and process signal goes through the agent side (S5b2)', () => {
  it('no module outside the agent side watches with fs or signals another process', () => {
    const files = [...sourcesUnder(SRC), path.join(ROOT, 'server.ts')];
    const found = files
      .filter((file) => !AGENT_SIDE_IMPL.has(path.relative(ROOT, file)))
      .flatMap((file) => watchAndSignalSites(parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8'))));
    expect(found).toEqual([]);
  }, 120_000);

  it('the agent side itself is still where they are', () => {
    for (const file of AGENT_SIDE_IMPL) {
      expect(watchAndSignalSites(parse(file, fs.readFileSync(path.join(ROOT, file), 'utf-8'))).length, file).toBeGreaterThan(0);
    }
  });

  it.each([
    ['fs.watch on a default import', "import fs from 'fs'; fs.watch(a, f);"],
    ['a named watch import', "import { watch } from 'fs'; watch(a, f);"],
    ['an aliased watchFile', "import { watchFile as w } from 'node:fs'; w(a, f);"],
    ['a namespace import', "import * as fs from 'fs'; fs.watchFile(a, f);"],
    ['a group kill', "process.kill(-pid, 'SIGTERM');"],
    ['a kill with the default signal', 'process.kill(pid);'],
    ['a kill with a computed signal', 'process.kill(pid, sig);'],
    // review r1 (1): the eight forms the first guard missed
    ['a destructured watch', "import fs from 'fs'; const { watch } = fs; watch(a, f);"],
    ['watch on a require call', "require('fs').watch(a, f);"],
    ['an element access watch', "import fs from 'fs'; fs['watch'](a, f);"],
    ['fs.promises.watch', "import fs from 'fs'; fs.promises.watch(a);"],
    ['a destructured kill', "const { kill } = process; kill(pid, 'SIGTERM');"],
    ['an element access kill', "process['kill'](pid, 'SIGKILL');"],
    ['globalThis.process.kill', "globalThis.process.kill(pid, 'SIGTERM');"],
    ['an alias of kill', "const k = process.kill; k(pid, 'SIGTERM');"],
    // and their neighbours
    ['a computed fs member', "import fs from 'fs'; fs[name](a, f);"],
    ['a watch from fs/promises', "import { watch } from 'node:fs/promises'; watch(a);"],
    ['fs passed on', "import fs from 'fs'; use(fs);"],
    ['an imported process', "import proc from 'node:process'; proc.kill(pid, 'SIGTERM');"],
    ['a named kill import', "import { kill } from 'process'; kill(pid, 'SIGKILL');"],
    ['an alias of process', "const p = globalThis['process']; p.kill(pid, 'SIGTERM');"],
    ['process passed on', 'use(process);'],
    ['kill passed as a value', 'pids.forEach(process.kill);'],
    ['a kill through call', "process.kill.call(process, pid, 'SIGTERM');"],
    // review r2 (A)
    ['a pid that only shares the own pid binding\'s name', "function a() { const { pid } = process; } function b(pid: number) { process.kill(pid, 'SIGTERM'); }"],
    ['a let pid that may change', "let me = process.pid; me = other; process.kill(me, 'SIGTERM');"],
    ['a pid of another object', "process.kill(child.pid, 'SIGTERM');"],
    ['an alias of globalThis', "const g = globalThis; g.process.kill(pid, 'SIGTERM');"],
    ['process destructured from global', "const { process: p } = global; p.kill(pid, 'SIGKILL');"],
    ['global[\'process\']', "global['process'].kill(pid, 'SIGTERM');"],
    // review r3 nits
    ['kill destructured from globalThis, nested', "const { process: { kill } } = globalThis; kill(pid, 'SIGTERM');"],
    ['watch destructured from fs.promises, nested', "import fs from 'fs'; const { promises: { watch } } = fs; watch(a);"],
    ['the pid of a local named process', "function f(process: Child) { globalThis.process.kill(process.pid, 'SIGTERM'); }"],
    ['the pid of a value that only shares a process alias name', "function a() { const p = process; } function b(p: Child) { process.kill(p.pid, 'SIGTERM'); }"],
    ['import(fs).then with a watch', "import('fs').then((m) => m.watch(a, f));"],
    ['import(fs).then with a destructured watch', "import('node:fs').then(({ watch }) => watch(a, f));"],
    ['import(fs).then with a named callback', "import('fs').then(useFs);"],
    ['the global next to a shadow in another scope', "const f = (process: P) => process.kill(); process.kill(pid, 'SIGTERM');"],
  ])('sees %s', (_why, code) => {
    expect(watchAndSignalSites(parse('x.ts', code)).length).toBeGreaterThan(0);
  });

  it.each([
    ['a liveness probe', 'process.kill(pid, 0);'],
    ['a signal to the own process', "process.kill(process.pid, 'SIGTERM');"],
    ['a destructured liveness probe', 'const { kill } = process; kill(pid, 0);'],
    ['the own pid through a const alias', "const me = process.pid; const self = me; process.kill(self, 'SIGTERM');"],
    ['the own pid of an imported process', "import proc from 'node:process'; proc.kill(proc.pid, 'SIGTERM');"],
    ['the own pid through a const alias of globalThis.process', "const p = globalThis.process; process.kill(p.pid, 'SIGTERM');"],
    ['the own pid in an inner scope', "function f() { const { pid } = globalThis.process; process.kill(pid, 'SIGTERM'); }"],
    ['import(fs).then with a read', "import('fs').then((m) => m.readFileSync(a));"],
    ['a signal to the own pid, destructured', "const { pid } = process; process.kill(pid, 'SIGTERM');"],
    ['a kill that is not process', "child.kill('SIGTERM');"],
    ['process members that are not kill', "process.on('exit', f); const { env } = process; process.exitCode = 1;"],
    ['a read of fs', "import fs from 'fs'; fs.readFileSync(a); const { statSync } = fs;"],
    ['a parameter named process', 'const f = (process: P) => process.kill(); use(f);'],
    ['a local named process', "function g() { const process = spawn('x'); process.kill('SIGTERM'); }"],
    ['a destructured prop named process', 'const C = ({ process }: Props) => use({ process });'],
    ['a watch that is not fs', "const w = { watch: (x: string) => x }; w.watch('a');"],
  ])('does not count %s', (_why, code) => {
    expect(watchAndSignalSites(parse('x.ts', code))).toEqual([]);
  });
});

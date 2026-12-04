import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { fsBindings, FS_MODULES } from './fs-write-scan';

// S5b2: every fs watch and every real signal to another process goes through the agent side (agentSide().watch and
// agentSide().signal), which a runner answers in service-user mode. A new fs.watch or process.kill fails here.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** The agent side's own implementation of watch and signal, and of its process calls. */
const AGENT_SIDE_IMPL = new Set(['src/lib/agent-side/local-watch.ts', 'src/lib/agent-side/local.ts']);

const WATCH_CALLS = new Set(['watch', 'watchFile', 'unwatchFile']);

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Whether `node` is the number 0 (a liveness probe sends no signal). */
const isZero = (node: ts.Expression | undefined): boolean => !!node && ts.isNumericLiteral(node) && node.text === '0';

/** `process.pid` itself: the server signals its own process (a re-raised signal), not an agent's. */
const isOwnPid = (node: ts.Expression | undefined): boolean =>
  !!node && ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)
  && node.expression.text === 'process' && node.name.text === 'pid';

/** Each fs watch and each real signal to another process in `sf`, as `<file>:<line> <what>`. */
export const watchAndSignalSites = (sf: ts.SourceFile): string[] => {
  const found: string[] = [];
  const at = (node: ts.Node, what: string) =>
    found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${what}`);
  const { namespaces } = fsBindings(sf);
  const watchNames = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const el of named.elements) if (WATCH_CALLS.has((el.propertyName ?? el.name).text)) watchNames.add(el.name.text);
      }
    }
    if (ts.isPropertyAccessExpression(node) && WATCH_CALLS.has(node.name.text)
      && ts.isIdentifier(node.expression) && namespaces.has(node.expression.text)) at(node, `fs.${node.name.text}`);
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && watchNames.has(node.expression.text)) {
      at(node, node.expression.text);
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'process'
      && node.expression.name.text === 'kill' && !isZero(node.arguments[1]) && !isOwnPid(node.arguments[0])) {
      at(node, 'process.kill with a signal');
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

describe('every fs watch and process signal goes through the agent side (S5b2)', () => {
  it('no module outside the agent side watches with fs or signals another process', () => {
    const files = [...sourcesUnder(SRC), path.join(ROOT, 'server.ts')];
    const found = files
      .filter((file) => !AGENT_SIDE_IMPL.has(path.relative(ROOT, file)))
      .flatMap((file) => watchAndSignalSites(parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8'))));
    expect(found).toEqual([]);
  });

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
  ])('sees %s', (_why, code) => {
    expect(watchAndSignalSites(parse('x.ts', code)).length).toBeGreaterThan(0);
  });

  it.each([
    ['a liveness probe', 'process.kill(pid, 0);'],
    ['a signal to the own process', "process.kill(process.pid, 'SIGTERM');"],
    ['a watch that is not fs', "const w = { watch: (x: string) => x }; w.watch('a');"],
  ])('does not count %s', (_why, code) => {
    expect(watchAndSignalSites(parse('x.ts', code))).toEqual([]);
  });
});

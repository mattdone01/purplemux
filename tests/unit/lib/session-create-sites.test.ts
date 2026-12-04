import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bindings, memberUses, type IValueSpec } from './member-scan';

// later_resume_revive_race: a create of an existing tab's session (a revive) reads the presence and creates under the
// session's create gate (`withSessionCreateGate`), or two revive paths at once make the session twice. A create of a
// new session name cannot race a revive. Each call site of `createSession` is listed here as one or the other; a new
// call site fails until it is listed, and a revive outside the gate fails.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** `<file> <enclosing function>` of each createSession call: 'revive' runs under the gate; 'fresh' makes a new name. */
const SITES: Record<string, 'revive' | 'fresh'> = {
  'src/lib/auto-resume.ts presenceThenCreate': 'revive',
  'src/lib/layout-store.ts crossCheckLayout': 'revive',
  'src/lib/layout-store.ts restartTabSessionUnguarded': 'revive',
  'src/lib/layout-store.ts createDefaultLayout': 'fresh',
  'src/lib/layout-store.ts getLayout': 'fresh',
  'src/lib/layout-store.ts createPane': 'fresh',
  'src/lib/layout-store.ts addTabToPane': 'fresh',
  'src/lib/layout-store.ts splitPaneInLayout': 'fresh',
  'src/lib/terminal-server.ts handleConnection': 'fresh',
};

// './tmux': a module beside tmux.ts imports it by path (terminal-server.ts).
const TMUX: IValueSpec = { label: 'tmux', isModule: (specifier) => specifier === '@/lib/tmux' || specifier === './tmux', inner: new Set(['default']) };

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** The nearest named function around `node`, else `(module)`. */
const enclosingName = (node: ts.Node): string => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name && ts.isIdentifier(at.name)) return at.name.text;
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at))
      && (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent) || ts.isPropertyDeclaration(at.parent))
      && ts.isIdentifier(at.parent.name)) return at.parent.name.text;
  }
  return '(module)';
};

/** Whether `node` runs inside the work of a `withSessionCreateGate(...)` call. */
const gated = (node: ts.Node): boolean => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isCallExpression(at) && ts.isIdentifier(at.expression) && at.expression.text === 'withSessionCreateGate') return true;
  }
  return false;
};

/** Each createSession use in `sf`: `<file> <function>`, and whether it is gated. */
const createSites = (sf: ts.SourceFile): Array<{ site: string; gated: boolean }> => {
  const b = bindings(sf, TMUX);
  if (b.modules.length === 0) return [];
  const found: Array<{ site: string; gated: boolean }> = [];
  memberUses(sf, b, new Set(['createSession']), (node) => {
    found.push({ site: `${sf.fileName} ${enclosingName(node)}`, gated: gated(node) });
    return '';
  });
  return found;
};

const allSites = () => sourcesUnder(SRC)
  .filter((file) => path.relative(ROOT, file) !== 'src/lib/tmux.ts')
  .flatMap((file) => createSites(parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8'))));

describe('session create sites (later_resume_revive_race)', () => {
  it('every createSession call site is listed', () => {
    expect([...new Set(allSites().map((s) => s.site))].sort()).toEqual(Object.keys(SITES).sort());
  }, 120_000);

  it('every revive creates under the create gate', () => {
    expect(allSites().filter((s) => SITES[s.site] === 'revive' && !s.gated).map((s) => s.site)).toEqual([]);
  }, 120_000);

  it('the scan sees a gated and an ungated create', () => {
    const sites = createSites(parse('src/x.ts', [
      "import { createSession } from '@/lib/tmux';",
      "import { withSessionCreateGate } from '@/lib/session-create-gate';",
      "export const revive = () => withSessionCreateGate('s', async () => { await createSession('s', 80, 24); });",
      "export const loose = async () => { await createSession('s', 80, 24); };",
    ].join('\n')));
    expect(sites).toEqual([{ site: 'src/x.ts revive', gated: true }, { site: 'src/x.ts loose', gated: false }]);
  });
});

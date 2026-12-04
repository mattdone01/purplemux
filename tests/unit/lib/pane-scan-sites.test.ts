import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bindings, memberUses } from './member-scan';
import { tmuxSpec } from './tmux-module';

// The S5d r1 gate (the later list's localPanes line): a pane scan (`getAllPanesInfo`) may not read a session that is
// missing from it as gone, because the host (this one, or a remote one) may not have answered. Every reader asks
// `paneUnread` and keeps the last known pane state for an unread pane. The lock is per call site (#157 r1): each
// function that reads the scan is listed below with what it does on an unread pane, and that same function asks
// `paneUnread`. A new call site fails here until it is listed and asks.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** Each call site of the pane scan (`<file> <enclosing function>`, one call each), and what it does on an unread pane. */
const SITES: Record<string, string> = {
  'src/lib/status-manager.ts scanAllTabs': 'the rescan keeps the last pane state; an unknown tab is deferred to the poll',
  'src/lib/status-manager.ts resolveUnknown': 'the agent check answers unknown: the tab stays unknown, marked for the poll',
  'src/lib/status-manager.ts runPollBody': 'the poll keeps the last pane state, reads no title, and resolves a deferred tab once read',
  'src/lib/mission-control-runtime.ts inspectTab': 'the target view answers unknown, never not live',
  'src/lib/mission-control-runtime.ts discoverMissionControlWorkspaces': 'activity, confidence and each agent\'s liveness are unknown',
};


const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** The nearest named function around `node`: a method, a function, or a function bound to a name; else `(module)`. */
const enclosingName = (node: ts.Node): string => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if ((ts.isMethodDeclaration(at) || ts.isFunctionDeclaration(at)) && at.name && ts.isIdentifier(at.name)) return at.name.text;
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at))
      && (ts.isVariableDeclaration(at.parent) || ts.isPropertyAssignment(at.parent) || ts.isPropertyDeclaration(at.parent))
      && ts.isIdentifier(at.parent.name)) return at.parent.name.text;
  }
  return '(module)';
};

/** Each destructure of `member` (`const [{ getAllPanesInfo }] = await Promise.all([import('@/lib/tmux')])`). */
const destructures = (sf: ts.SourceFile, member: string): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && key.text === member) found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${member} (destructured) in ${enclosingName(node)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Each use of tmux's `member` in `sf`. */
const usesOf = (sf: ts.SourceFile, member: string): string[] => {
  const b = bindings(sf, tmuxSpec(sf.fileName));
  if (b.modules.length === 0) return [];
  const uses = memberUses(sf, b, new Set([member]), (node) => ` in ${enclosingName(node)}`)
    .filter((use) => !use.endsWith('a tmux value that leaves a member access'));
  return [...uses, ...destructures(sf, member)];
};

/** `<file> <enclosing function>` of each use. */
const siteOf = (use: string): string => `${use.split(':')[0]} ${use.slice(use.lastIndexOf(' in ') + 4)}`;

/** The call sites of the scan in `sfs`, each with its count. */
const scanSites = (sfs: ts.SourceFile[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const use of sfs.flatMap((sf) => usesOf(sf, 'getAllPanesInfo'))) counts[siteOf(use)] = (counts[siteOf(use)] ?? 0) + 1;
  return counts;
};

/** The listed sites whose own function never asks `paneUnread`. */
const sitesNotAsking = (sfs: ts.SourceFile[], sites: string[]): string[] => {
  const asking = new Set(sfs.flatMap((sf) => usesOf(sf, 'paneUnread')).map(siteOf));
  return sites.filter((site) => !asking.has(site));
};

const sources = () => sourcesUnder(SRC)
  .filter((file) => path.relative(ROOT, file) !== 'src/lib/tmux.ts')
  .map((file) => parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8')));

describe('pane scan readers (S5d r1 gate)', () => {
  it('only the listed functions read the pane scan, one call each', () => {
    const counts = scanSites(sources());
    expect(counts).toEqual(Object.fromEntries(Object.keys(SITES).map((site) => [site, 1])));
  }, 120_000);

  it('every listed function asks paneUnread itself', () => {
    expect(sitesNotAsking(sources(), Object.keys(SITES))).toEqual([]);
  }, 120_000);

  it('the lock is per function: a second reader in a listed module that never asks is caught', () => {
    const sf = parse('src/x.ts', [
      "import { getAllPanesInfo, paneUnread } from '@/lib/tmux';",
      'export const asks = async () => { const p = await getAllPanesInfo(); return paneUnread(p, { sessionName: "a" }); };',
      'export const skips = async () => (await getAllPanesInfo()).size;',
      'class C { async method() { await getAllPanesInfo(); } }',
    ].join('\n'));
    expect(scanSites([sf])).toEqual({ 'src/x.ts asks': 1, 'src/x.ts skips': 1, 'src/x.ts method': 1 });
    expect(sitesNotAsking([sf], ['src/x.ts asks', 'src/x.ts skips', 'src/x.ts method'])).toEqual(['src/x.ts skips', 'src/x.ts method']);
  });

  it('the scanner sees an import, an alias, a dynamic import and a destructure', () => {
    const uses = (code: string) => usesOf(parse('src/x.ts', code), 'getAllPanesInfo');
    expect(uses("import { getAllPanesInfo } from '@/lib/tmux';\nawait getAllPanesInfo();")).not.toEqual([]);
    expect(uses("import { getAllPanesInfo as scan } from '@/lib/tmux';\nawait scan();")).not.toEqual([]);
    expect(uses("const tmux = await import('@/lib/tmux');\nawait tmux.getAllPanesInfo();")).not.toEqual([]);
    expect(uses("const [{ getAllPanesInfo }] = await Promise.all([import('@/lib/tmux')]);\nawait getAllPanesInfo();")).not.toEqual([]);
    expect(uses("import { getPaneTitle } from '@/lib/tmux';\nawait getPaneTitle('a');")).toEqual([]);
  });

  it('a relative tmux import is resolved against the importing file (#163 r1 N2)', () => {
    const at = (file: string, specifier: string) => usesOf(parse(file, `import { getAllPanesInfo } from '${specifier}';\nawait getAllPanesInfo();`), 'getAllPanesInfo');
    expect(at('src/pages/index.ts', '../lib/tmux')).not.toEqual([]);
    expect(at('src/lib/x.ts', './tmux')).not.toEqual([]);
    expect(at('src/pages/index.ts', './tmux')).toEqual([]);
  });
});

import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bindings, memberUses } from './member-scan';
import { tmuxSpec } from './tmux-module';

// later_resume_revive_race: a create of an existing tab's session (a revive) reads the presence and creates under the
// session's create gate (`withSessionCreateGate`), or two revive paths at once make the session twice. A create of a
// new session name cannot race a revive. Each call site of `createSession` is listed here as one or the other, with its
// count of uses; a new call site or a new use fails until it is listed. A revive's create must sit in the gate's work,
// after a presence read in that same work (#163 r1 L2): a read outside the gate is stale by the time of the create.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/**
 * `<file> <enclosing function>` of each createSession use, with its count: a 'revive' reads the presence and creates in
 * the gate's work; a 'fresh' makes a new name.
 */
const SITES: Record<string, { kind: 'revive' | 'fresh'; uses: number }> = {
  'src/lib/auto-resume.ts presenceThenCreate': { kind: 'revive', uses: 1 },
  'src/lib/layout-store.ts crossCheckLayout': { kind: 'revive', uses: 1 },
  'src/lib/layout-store.ts restartTabSessionUnguarded': { kind: 'revive', uses: 2 }, // a ternary: trustCwd or not
  'src/lib/layout-store.ts createDefaultLayout': { kind: 'fresh', uses: 1 },
  'src/lib/layout-store.ts getLayout': { kind: 'fresh', uses: 1 },
  'src/lib/layout-store.ts createPane': { kind: 'fresh', uses: 1 },
  'src/lib/layout-store.ts addTabToPane': { kind: 'fresh', uses: 2 }, // a ternary: trustCwd or not
  'src/lib/layout-store.ts splitPaneInLayout': { kind: 'fresh', uses: 1 },
  'src/lib/terminal-server.ts handleConnection': { kind: 'fresh', uses: 1 },
};

/** The tmux reads that say whether a session is there: a revive reads one of them in the gate's work, before its create. */
const PRESENCE_READS = new Set(['sessionPresence', 'hasSessionOrUnreachable']);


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

/** The work (the second argument) of the nearest `withSessionCreateGate(name, work)` call `node` runs inside, or null. */
const gateWork = (node: ts.Node): ts.Node | null => {
  for (let at: ts.Node = node; at.parent; at = at.parent) {
    const up = at.parent;
    if (ts.isCallExpression(up) && ts.isIdentifier(up.expression) && up.expression.text === 'withSessionCreateGate') {
      return up.arguments[1] === at ? at : null;
    }
  }
  return null;
};

interface ICreateSite { site: string; gated: boolean; presenceFirst: boolean }

/**
 * Each createSession use in `sf`: `<file> <function>`, whether it runs in a gate's work, and whether a presence read in
 * that same work comes before it.
 */
const createSites = (sf: ts.SourceFile): ICreateSite[] => {
  const b = bindings(sf, tmuxSpec(sf.fileName));
  if (b.modules.length === 0) return [];
  const reads: ts.Node[] = [];
  memberUses(sf, b, PRESENCE_READS, (node) => { reads.push(node); return ''; });
  const found: ICreateSite[] = [];
  memberUses(sf, b, new Set(['createSession']), (node) => {
    const work = gateWork(node);
    const presenceFirst = work !== null && reads.some((read) =>
      read.getStart(sf) >= work.getStart(sf) && read.getEnd() <= work.getEnd() && read.getStart(sf) < node.getStart(sf));
    found.push({ site: `${sf.fileName} ${enclosingName(node)}`, gated: work !== null, presenceFirst });
    return '';
  });
  return found;
};

const countBySite = (sites: ICreateSite[]): Record<string, number> =>
  sites.reduce<Record<string, number>>((counts, { site }) => ({ ...counts, [site]: (counts[site] ?? 0) + 1 }), {});

const allSites = () => sourcesUnder(SRC)
  .filter((file) => path.relative(ROOT, file) !== 'src/lib/tmux.ts')
  .flatMap((file) => createSites(parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8'))));

describe('session create sites (later_resume_revive_race)', () => {
  it('every createSession call site is listed, with its count of uses', () => {
    expect(countBySite(allSites())).toEqual(Object.fromEntries(Object.entries(SITES).map(([site, { uses }]) => [site, uses])));
  }, 120_000);

  it('every revive reads the presence and creates in the create gate\'s work, the read first', () => {
    const revives = allSites().filter((s) => SITES[s.site]?.kind === 'revive');
    expect(revives).toHaveLength(Object.values(SITES).filter((s) => s.kind === 'revive').reduce((sum, s) => sum + s.uses, 0));
    expect(revives.filter((s) => !s.gated || !s.presenceFirst)).toEqual([]);
  }, 120_000);

  it('the scan tells a gated read-then-create from each way to miss it', () => {
    const sites = createSites(parse('src/x.ts', [
      "import { createSession, sessionPresence, hasSessionOrUnreachable } from '@/lib/tmux';",
      "import { withSessionCreateGate } from '@/lib/session-create-gate';",
      "export const revive = () => withSessionCreateGate('s', async () => { if (await sessionPresence('s') === 'absent') await createSession('s', 80, 24); });",
      "export const reviveHas = () => withSessionCreateGate('s', async () => { if (!(await hasSessionOrUnreachable('s'))) await createSession('s', 80, 24); });",
      "export const noRead = () => withSessionCreateGate('s', async () => { await createSession('s', 80, 24); });",
      "export const readAfter = () => withSessionCreateGate('s', async () => { await createSession('s', 80, 24); await sessionPresence('s'); });",
      "export const readOutside = async () => { const p = await sessionPresence('s'); await withSessionCreateGate('s', async () => { if (p === 'absent') await createSession('s', 80, 24); }); };",
      "export const inKey = () => withSessionCreateGate(String(createSession('s', 80, 24)), async () => { await sessionPresence('s'); });",
      "export const loose = async () => { await sessionPresence('s'); await createSession('s', 80, 24); };",
    ].join('\n')));
    expect(sites).toEqual([
      { site: 'src/x.ts revive', gated: true, presenceFirst: true },
      { site: 'src/x.ts reviveHas', gated: true, presenceFirst: true },
      { site: 'src/x.ts noRead', gated: true, presenceFirst: false },
      { site: 'src/x.ts readAfter', gated: true, presenceFirst: false },
      { site: 'src/x.ts readOutside', gated: true, presenceFirst: false },
      { site: 'src/x.ts inKey', gated: false, presenceFirst: false },
      { site: 'src/x.ts loose', gated: false, presenceFirst: false },
    ]);
  });

  it('a relative tmux import is resolved against the importing file (#163 r1 N2)', () => {
    const at = (file: string, specifier: string) => createSites(parse(file, `import { createSession } from '${specifier}';\nawait createSession('s', 80, 24);`));
    expect(at('src/pages/index.ts', '../lib/tmux')).toHaveLength(1);
    expect(at('src/lib/x.ts', './tmux')).toHaveLength(1);
    expect(at('src/pages/index.ts', './tmux')).toEqual([]);
  });

  it('the use count catches a second create in a listed function', () => {
    const sites = createSites(parse('src/lib/layout-store.ts', [
      "import { createSession } from '@/lib/tmux';",
      "export const getLayout = async () => { await createSession('a', 80, 24); await createSession('b', 80, 24); };",
    ].join('\n')));
    expect(countBySite(sites)).toEqual({ 'src/lib/layout-store.ts getLayout': 2 });
  });
});

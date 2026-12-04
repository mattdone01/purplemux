import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bindings, memberUses, type IValueSpec } from './member-scan';

// The S5d r1 gate (the later list's localPanes line): a pane scan (`getAllPanesInfo`) may not read a session that is
// missing from it as gone, because the host (this one, or a remote one) may not have answered. Every reader asks
// `paneUnread` and keeps the last known pane state for an unread pane. A new reader fails here until it does, and
// until it is listed below with what it does on an unread pane.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** Each reader of the pane scan, and what it does on an unread pane. */
const READERS: Record<string, string> = {
  'src/lib/status-manager.ts': 'the poll and the rescan keep the last pane state; the agent check answers unknown',
  'src/lib/mission-control-runtime.ts': 'the target view answers unknown; discovery reads the activity as unknown',
};

const TMUX: IValueSpec = { label: 'tmux', isModule: (specifier) => specifier === '@/lib/tmux', inner: new Set(['default']) };

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Each destructure of `member` (`const [{ getAllPanesInfo }] = await Promise.all([import('@/lib/tmux')])`). */
const destructures = (sf: ts.SourceFile, member: string): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && key.text === member) found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${member} (destructured)`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Each use of tmux's `member` in `sf`. */
const usesOf = (sf: ts.SourceFile, member: string): string[] => {
  const b = bindings(sf, TMUX);
  if (b.modules.length === 0) return [];
  const uses = memberUses(sf, b, new Set([member])).filter((use) => !use.endsWith('a tmux value that leaves a member access'));
  return [...uses, ...destructures(sf, member)];
};

const sources = () => sourcesUnder(SRC)
  .filter((file) => path.relative(ROOT, file) !== 'src/lib/tmux.ts')
  .map((file) => parse(path.relative(ROOT, file), fs.readFileSync(file, 'utf-8')));

describe('pane scan readers (S5d r1 gate)', () => {
  it('only the listed modules read the pane scan', () => {
    const readers = new Set(sources().flatMap((sf) => usesOf(sf, 'getAllPanesInfo')).map((use) => use.split(':')[0]));
    expect([...readers].sort()).toEqual(Object.keys(READERS).sort());
  }, 120_000);

  it('every reader asks paneUnread', () => {
    const asking = new Set(sources().flatMap((sf) => usesOf(sf, 'paneUnread')).map((use) => use.split(':')[0]));
    expect(Object.keys(READERS).filter((reader) => !asking.has(reader))).toEqual([]);
  }, 120_000);

  it('the scanner sees an import, an alias, a dynamic import and a destructure', () => {
    const uses = (code: string) => usesOf(parse('src/x.ts', code), 'getAllPanesInfo');
    expect(uses("import { getAllPanesInfo } from '@/lib/tmux';\nawait getAllPanesInfo();")).not.toEqual([]);
    expect(uses("import { getAllPanesInfo as scan } from '@/lib/tmux';\nawait scan();")).not.toEqual([]);
    expect(uses("const tmux = await import('@/lib/tmux');\nawait tmux.getAllPanesInfo();")).not.toEqual([]);
    expect(uses("const [{ getAllPanesInfo }] = await Promise.all([import('@/lib/tmux')]);\nawait getAllPanesInfo();")).not.toEqual([]);
    expect(uses("import { getPaneTitle } from '@/lib/tmux';\nawait getPaneTitle('a');")).toEqual([]);
  });
});

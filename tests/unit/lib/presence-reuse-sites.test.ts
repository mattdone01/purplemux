import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// #187 r1 (3): `reuseHostUnknown` lets a read take a remote host's recent unknown with no probe (later_presence_cache).
// Only a read whose unknown just means "try again later" may opt in: the terminal's attach and its lost attach. A read
// that creates, revives, reaps or refuses a send must ask the host each time. A new opt-in fails here until it is
// reviewed and listed.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** The modules that may opt in, with their uses. tmux.ts defines the option and reads it. */
const OPT_IN_SITES: Record<string, number> = {
  'src/lib/terminal-server.ts': 2,
};
const DEFINED_IN = 'src/lib/tmux.ts';

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** Each use of the option's name in `sf`: an identifier, or a string literal (a computed or quoted key). */
const optionUses = (sf: ts.SourceFile): number => {
  let count = 0;
  const visit = (node: ts.Node) => {
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && node.text === 'reuseHostUnknown') count += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return count;
};

describe('the reads that reuse a host\'s unknown presence (#187 r1 (3))', () => {
  it('only the terminal opts in, with exactly its two reads', () => {
    const found: Record<string, number> = {};
    for (const file of sourcesUnder(SRC)) {
      const name = path.relative(ROOT, file);
      if (name === DEFINED_IN) continue;
      const uses = optionUses(parse(name, fs.readFileSync(file, 'utf-8')));
      if (uses > 0) found[name] = uses;
    }
    expect(found).toEqual(OPT_IN_SITES);
  });

  it('the guard sees the option by name, by a quoted key and in a computed key', () => {
    const uses = (code: string) => optionUses(parse('x.ts', code));
    expect(uses('sessionPresence(n, { reuseHostUnknown: true });')).toBe(1);
    expect(uses("const o = { 'reuseHostUnknown': true }; sessionPresence(n, o);")).toBe(1);
    expect(uses("sessionPresence(n, { ['reuseHostUnknown']: true });")).toBe(1);
    expect(uses('sessionPresence(n);')).toBe(0);
  });
});

import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// #223 r2 (iv): the boot backfills a start record for each live session made before this code. The lead's conditions:
// one tmux read for all sessions (tmux-session-starts.test.ts), after the boot is ready, never blocking it, and only
// missing records are written.

const SERVER = path.resolve(__dirname, '../../server.ts');
const sf = ts.createSourceFile(SERVER, fs.readFileSync(SERVER, 'utf8'), ts.ScriptTarget.Latest, true);

/** The top-level statements of `export const start = async (...) => { ... }`, as text. */
const startStatements = (): string[] => {
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations) {
      if (!ts.isIdentifier(decl.name) || decl.name.text !== 'start' || !decl.initializer) continue;
      if (!ts.isArrowFunction(decl.initializer) || !ts.isBlock(decl.initializer.body)) continue;
      return decl.initializer.body.statements.map((s) => s.getText(sf));
    }
  }
  return [];
};

/** The index of the one statement of `start` that starts with `head`; -1 when there is none or more than one. */
const indexOfHead = (statements: readonly string[], head: string): number => {
  const found = statements.flatMap((s, i) => (s.startsWith(head) ? [i] : []));
  return found.length === 1 ? found[0] : -1;
};

describe('the boot backfill of the session start records', () => {
  const statements = startStatements();
  const backfill = indexOfHead(statements, 'backfillSessionStarts()');

  it('start() runs it once, as a statement of its own, with its failure caught, and never awaits it', () => {
    expect(statements.length).toBeGreaterThan(0);
    expect(backfill).toBeGreaterThan(-1);
    expect(statements[backfill]).toMatch(/\.catch\(/);
    expect(statements.some((s) => /await\s+backfillSessionStarts/.test(s))).toBe(false);
    expect(sf.text.match(/\bbackfillSessionStarts\(/g)).toHaveLength(1);
  });

  it('after the server listens and after the local auto-resume made its sessions', () => {
    const listens = indexOfHead(statements, 'const result = dev');
    const resume = indexOfHead(statements, 'await autoResumeOnStartup();');
    expect(listens).toBeGreaterThan(-1);
    expect(resume).toBeGreaterThan(-1);
    expect(backfill).toBeGreaterThan(listens);
    expect(backfill).toBeGreaterThan(resume);
  });
});

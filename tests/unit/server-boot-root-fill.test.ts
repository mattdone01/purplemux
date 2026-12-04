import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// S5b2-2d part 7c-2 (#210 r1 (3)): the boot fills the transcript roots' real paths once the agent side is in place, and
// before the session scan and the hook spool's drain read a transcript path by them.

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

/** The one statement of `start` that is exactly `text`, by its index; -1 when there is none or more than one. */
const indexOf = (statements: readonly string[], text: string): number => {
  const found = statements.flatMap((s, i) => (s === text ? [i] : []));
  return found.length === 1 ? found[0] : -1;
};

describe('the boot fill of the transcript roots\' real paths', () => {
  const statements = startStatements();

  it('start() awaits it once, as a statement of its own', () => {
    expect(statements.length).toBeGreaterThan(0);
    expect(indexOf(statements, 'await fillTranscriptRootReals();')).toBeGreaterThan(-1);
    expect(sf.text.match(/\bfillTranscriptRootReals\(/g)).toHaveLength(1);
  });

  it('after the agent side is in place, before the session scan and before the hook spool\'s drain is set and run', () => {
    const fill = indexOf(statements, 'await fillTranscriptRootReals();');
    const agentSide = indexOf(statements, 'await awaitServiceUserAgentSide(runnerLog);');
    const scan = indexOf(statements, 'await scanSessions();');
    const drain = statements.findIndex((s) => s.includes('setHookSpoolDrain('));
    const init = indexOf(statements, 'await getStatusManager().init();');
    expect([agentSide, scan, drain, init].every((i) => i > -1)).toBe(true);
    expect(agentSide).toBeLessThan(fill);
    expect(fill).toBeLessThan(scan);
    expect(fill).toBeLessThan(drain);
    expect(fill).toBeLessThan(init);
  });
});

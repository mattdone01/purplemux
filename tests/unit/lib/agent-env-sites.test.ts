import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';

// S5a r1 F3, built in S5c: a command's environment is a set of changes on top of the agent side's own, never a whole
// environment. In service-user mode the runner applies the changes to the agents' environment, so a spread of the
// server's would carry the server's HOME, USER and PATH into every command. tsc cannot see it (a spread of an
// index-signature type drops the signature), so this test reads the syntax tree: no source spreads process.env,
// buildShellEnv() or PRISTINE_ENV, except the modules that build a base. A script held in a string is not code.

const ROOT = path.resolve(__dirname, '../../..');
const ALLOWED = new Set([
  // The snapshot of the starting environment.
  'src/lib/pristine-env.ts',
  // The agent side's base: 'own', 'shell' and { only }.
  'src/lib/agent-side/env.ts',
  // The text of a pane's `env -i ... $SHELL -l` command: the pane's environment, set by tmux, not an exec's.
  'src/lib/shell-env.ts',
]);
const WHOLE = new Set(['process.env', 'buildShellEnv()', 'PRISTINE_ENV', 'collectShellEnv()']);

const sourceFiles = (): string[] => {
  const out = [path.join(ROOT, 'server.ts'), path.join(ROOT, 'runner.ts')];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(path.join(ROOT, 'src'));
  return out;
};

let spreads: string[] = [];
beforeAll(() => {
  spreads = [];
  for (const file of sourceFiles()) {
    const rel = path.relative(ROOT, file);
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node) => {
      if (ts.isSpreadAssignment(node) && WHOLE.has(node.expression.getText(sf)) && !ALLOWED.has(rel)) {
        spreads.push(`${rel}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${node.getText(sf)}`);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
}, 60_000);

describe('a command environment is changes, never a whole environment (S5a r1 F3)', () => {
  it('no source spreads process.env, buildShellEnv() or PRISTINE_ENV outside the base builders', () => {
    expect(spreads).toEqual([]);
  });
});

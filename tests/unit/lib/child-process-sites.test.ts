import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { CREDENTIAL_ENV_NAMES } from '@/lib/child-env';

// S2 hardening: every child process the server starts goes through one helper. This test reads the syntax tree of
// every server source file (src/ and server.ts), so a script held in a string (a generated hook or launcher) does not
// count, and a new call site fails here until it uses the helper.

const ROOT = path.resolve(__dirname, '../../..');
const WRAPPER = 'src/lib/child-process.ts';
const CHILD_PROCESS = new Set(['child_process', 'node:child_process']);

const sourceFiles = (): string[] => {
  const out: string[] = [path.join(ROOT, 'server.ts')];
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

interface IFound { file: string; line: number; text: string }

const scan = (visit: (node: ts.Node, sf: ts.SourceFile, found: IFound[]) => void): IFound[] => {
  const found: IFound[] = [];
  for (const file of sourceFiles()) {
    const sf = ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const walk = (node: ts.Node) => { visit(node, sf, found); ts.forEachChild(node, walk); };
    walk(sf);
  }
  return found;
};

const at = (node: ts.Node, sf: ts.SourceFile): IFound => ({
  file: path.relative(ROOT, sf.fileName),
  line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
  text: node.getText(sf).slice(0, 120),
});

const specifierOf = (node: ts.Node): string | null => {
  if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
    return node.moduleSpecifier.text;
  }
  if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])
    && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
    return node.arguments[0].text;
  }
  return null;
};

describe('every child process goes through the helper (src/lib/child-process.ts)', () => {
  it('no server module but the helper loads child_process', () => {
    const direct = scan((node, sf, found) => {
      const spec = specifierOf(node);
      if (spec && CHILD_PROCESS.has(spec) && path.relative(ROOT, sf.fileName) !== WRAPPER) found.push(at(node, sf));
    });
    expect(direct).toEqual([]);
  });

  it('the helper is used: the modules that start a child are the ones listed (a new one is added here on purpose)', () => {
    const users = new Set(scan((node, sf, found) => {
      if (specifierOf(node) === '@/lib/child-process') found.push(at(node, sf));
    }).map((f) => f.file));
    expect(users.size).toBeGreaterThanOrEqual(29);
    for (const file of ['src/lib/tmux.ts', 'src/lib/remote-host.ts', 'src/lib/process-utils.ts', 'src/lib/git-status.ts']) expect(users).toContain(file);
  });

  it('every pty spawn passes env through childEnv(...)', () => {
    const sites = scan((node, sf, found) => {
      if (!ts.isCallExpression(node) || node.expression.getText(sf) !== 'pty.spawn') return;
      const options = node.arguments[2];
      const env = options && ts.isObjectLiteralExpression(options)
        ? options.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'env')
        : undefined;
      found.push({ ...at(node, sf), text: env ? env.initializer.getText(sf).split('(')[0] : 'no env' });
    });
    expect(sites.map((s) => [s.file, s.text])).toEqual([
      ['src/lib/install-server.ts', 'childEnv'],
      ['src/lib/terminal-server.ts', 'childEnv'],
    ]);
  });

  it('no server module writes a credential name into process.env', () => {
    const names = new Set<string>(CREDENTIAL_ENV_NAMES);
    const writes = scan((node, sf, found) => {
      if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
      const left = node.left;
      const name = ts.isPropertyAccessExpression(left) && left.expression.getText(sf) === 'process.env' ? left.name.text
        : ts.isElementAccessExpression(left) && left.expression.getText(sf) === 'process.env' && ts.isStringLiteralLike(left.argumentExpression) ? left.argumentExpression.text
          : null;
      if (name && names.has(name)) found.push(at(node, sf));
    });
    expect(writes).toEqual([]);
  });
});

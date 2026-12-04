import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// later_flake_log_dir: no test removes or moves the worker HOME, its .purplemux folder or its logs folder. The root
// logger is made once per worker (tests/setup/record-pid.ts) and opens its file in a worker thread, after it makes the
// folder. A removal between the two ends the thread with ENOENT, and each later log call throws "the worker has exited":
// the tests pass and the run fails. A test removes the store files it needs, or uses a home of its own.
//
// The scan reads each removal's target from the source: path.join, path.resolve, path.dirname, templates, `+`, and names
// and one-expression functions of the same file. It does not see a target that arrives as a parameter, from another
// file or through a shell command.

const TESTS = path.resolve(__dirname, '../..');
const HOME = '<home>';
const UNKNOWN = '<unknown>';
const REMOVALS = new Set(['rm', 'rmSync', 'rmdir', 'rmdirSync', 'rename', 'renameSync', 'rimraf', 'rimrafSync']);

/** The worker HOME, its .purplemux, its logs folder, or anything in the logs folder. */
const isProtected = (target: string): boolean =>
  target === HOME || target === `${HOME}/.purplemux` || /^<home>\/\.purplemux\/logs(\/|$)/.test(target);

const nameOf = (node: ts.Expression): string | null => {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return null;
};

const isEnvHome = (node: ts.Expression): boolean =>
  (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
  && nameOf(node) === 'HOME' && nameOf(node.expression) === 'env';

/** `line: target` for each removal of a protected folder in one source text. */
const protectedRemovals = (text: string, fileName = 'sample.test.ts'): string[] => {
  // A removal of the worker HOME names a removal and a home; a file without both is not parsed.
  if (!/\b(rm|rmdir|rename|rimraf)(Sync)?\b/.test(text) || !/\b(homedir|serverHome|HOME)\b/.test(text)) return [];
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const values = new Map<string, ts.Expression[]>();
  const aliases = new Map<string, string>();
  const note = (name: string, value: ts.Expression) => values.set(name, [...(values.get(name) ?? []), value]);

  const collect = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) note(node.name.text, node.initializer);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      note(node.left.text, node.right);
    }
    if ((ts.isImportSpecifier(node) || ts.isBindingElement(node)) && node.propertyName && ts.isIdentifier(node.name)
      && ts.isIdentifier(node.propertyName)) {
      aliases.set(node.name.text, node.propertyName.text);
    }
    ts.forEachChild(node, collect);
  };
  collect(source);

  const called = (node: ts.Expression): string | null => {
    const name = nameOf(node);
    return name !== null && ts.isIdentifier(node) ? aliases.get(name) ?? name : name;
  };

  /** Every path the expression can stand for; a part the scan cannot read is UNKNOWN. */
  const targets = (node: ts.Expression, seen: ReadonlySet<string>): string[] => {
    const all = (parts: readonly ts.Expression[], join: (values: string[]) => string): string[] =>
      parts.reduce<string[][]>((heads, part) => heads.flatMap((head) => targets(part, seen).map((t) => [...head, t])), [[]]).map(join);

    if (ts.isStringLiteralLike(node)) return [node.text];
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) {
      return targets(node.expression, seen);
    }
    if (isEnvHome(node)) return [HOME];
    if (ts.isTemplateExpression(node)) {
      return all(node.templateSpans.map((s) => s.expression), (v) => node.head.text + v.map((t, i) => t + node.templateSpans[i].literal.text).join(''));
    }
    if (ts.isConditionalExpression(node)) return [...targets(node.whenTrue, seen), ...targets(node.whenFalse, seen)];
    if (ts.isBinaryExpression(node)) {
      if (node.operatorToken.kind === ts.SyntaxKind.PlusToken) return all([node.left, node.right], (v) => v.join(''));
      if ([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind)) {
        return [...targets(node.left, seen), ...targets(node.right, seen)];
      }
    }
    if (ts.isIdentifier(node) && !seen.has(node.text)) {
      const found = (values.get(node.text) ?? []).flatMap((v) => targets(v, new Set([...seen, node.text])));
      return found.length > 0 ? found : [UNKNOWN];
    }
    if (ts.isCallExpression(node)) {
      const name = called(node.expression);
      if (name === 'homedir' || name === 'serverHome') return [HOME];
      if (name === 'join' || name === 'resolve') return all(node.arguments, (v) => path.posix.join(...v));
      if (name === 'dirname' && node.arguments.length === 1) return targets(node.arguments[0], seen).map((t) => path.posix.dirname(t));
      if (ts.isIdentifier(node.expression) && !seen.has(node.expression.text)) {
        const bodies = (values.get(node.expression.text) ?? [])
          .flatMap((v) => (ts.isArrowFunction(v) && !ts.isBlock(v.body) ? [v.body] : []));
        const inner = new Set([...seen, node.expression.text]);
        if (bodies.length > 0) return bodies.flatMap((b) => targets(b, inner));
      }
    }
    return [UNKNOWN];
  };

  const hits: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments.length > 0 && REMOVALS.has(called(node.expression) ?? '')) {
      const target = targets(node.arguments[0], new Set()).map((t) => t.replace(/(.)\/+$/, '$1')).find(isProtected);
      if (target) hits.push(`${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}: ${target}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
};

const testSources = (): string[] =>
  fs.readdirSync(TESTS, { recursive: true, encoding: 'utf-8' }).filter((f) => /\.(ts|tsx|mts|js|mjs|cjs)$/.test(f));

describe('the worker HOME keeps its .purplemux and logs folders', () => {
  it('no test removes or moves them', { timeout: 60_000 }, () => {
    const files = testSources();
    expect(files).toContain(path.join('unit', 'lib', 'workspace-token-scope.test.ts'));
    const hits = files.flatMap((f) => protectedRemovals(fs.readFileSync(path.join(TESTS, f), 'utf-8'), f).map((hit) => `${f}:${hit}`));
    expect(hits, 'Remove the store files the test needs, or use a home of its own.').toEqual([]);
  });

  it.each([
    ['the folder', "fs.rmSync(path.join(os.homedir(), '.purplemux'), { recursive: true });", '<home>/.purplemux'],
    ['the logs folder', "await fs.rm(path.join(os.homedir(), '.purplemux', 'logs'), { recursive: true });", '<home>/.purplemux/logs'],
    ['a log file', "fs.rmSync(path.join(homedir(), '.purplemux/logs', name));", '<home>/.purplemux/logs/<unknown>'],
    ['the home itself', 'fs.rmSync(process.env.HOME!, { recursive: true });', '<home>'],
    ['the home by a computed name', "fs.rmSync(process.env['HOME'] ?? '', { recursive: true });", '<home>'],
    ['a template', 'fs.rmSync(`${os.homedir()}/.purplemux/`, { recursive: true });', '<home>/.purplemux'],
    ['a sum', "fs.rmSync(os.homedir() + '/.purplemux', { recursive: true });", '<home>/.purplemux'],
    ['a name', "const dir = path.join(serverHome(), '.purplemux'); fs.rmdirSync(dir);", '<home>/.purplemux'],
    ['a name set later', "let dir = ''; dir = path.join(os.homedir(), '.purplemux'); fs.rmSync(dir);", '<home>/.purplemux'],
    ['a function', "const dir = () => path.join(os.homedir(), '.purplemux'); fs.rmSync(dir());", '<home>/.purplemux'],
    ['the parent of a store file', "const f = path.join(os.homedir(), '.purplemux', 'a.json'); fs.rmSync(path.dirname(f));", '<home>/.purplemux'],
    ['a move', "fs.renameSync(path.join(os.homedir(), '.purplemux'), other);", '<home>/.purplemux'],
    ['an imported alias', "import { rmSync as drop } from 'fs'; drop(path.join(os.homedir(), '.purplemux'));", '<home>/.purplemux'],
  ])('the scan finds a removal of %s', (_name, text, target) => {
    expect(protectedRemovals(text)).toEqual([`1: ${target}`]);
  });

  it.each([
    ['one store file', "fs.rmSync(path.join(os.homedir(), '.purplemux', 'service-tokens.json'), { force: true });"],
    ['a store file by a name the scan cannot read', "fs.rmSync(path.join(os.homedir(), '.purplemux', name), { force: true });"],
    ['another folder of the home', "fs.rmSync(path.join(os.homedir(), '.codex', 'sessions'), { recursive: true });"],
    ['a home of its own', "const home = fs.mkdtempSync(path.join(os.tmpdir(), 'x-')); fs.rmSync(path.join(home, '.purplemux'), { recursive: true });"],
    ['a mocked home', "fs.rm(path.join(mockHome.value, '.purplemux'), { recursive: true });"],
    ['a read', "fs.readdirSync(path.join(os.homedir(), '.purplemux'));"],
  ])('the scan passes %s', (_name, text) => {
    expect(protectedRemovals(text)).toEqual([]);
  });
});

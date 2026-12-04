import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import { CREDENTIAL_ENV_NAMES } from '@/lib/child-env';

// S2 hardening, moved behind the agent side by S5a: every child process the server starts goes through one module,
// the local agent side, and every caller reaches it through agentSide() or the execFile facade (src/lib/child-process.ts).
// This test reads the syntax tree of every server source file (src/ and server.ts), so a script held in a string (a
// generated hook or launcher) does not count, and a new call site fails here until it uses the agent side.

const ROOT = path.resolve(__dirname, '../../..');
const WRAPPER = 'src/lib/agent-side/local.ts';
const FACADE = '@/lib/child-process';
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

// The whole tree is parsed once, before the scans, and each scan has its own timeout: under CI load one parse of every
// file took over vitest's 5 s default (run 47306936634).
const SCAN_TIMEOUT_MS = 60_000;
let sources: ts.SourceFile[] = [];
beforeAll(() => {
  sources = sourceFiles().map((file) =>
    ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS));
}, SCAN_TIMEOUT_MS);

const scan = (visit: (node: ts.Node, sf: ts.SourceFile, found: IFound[]) => void): IFound[] => {
  const found: IFound[] = [];
  for (const sf of sources) {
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

/** The one module that loads a native addon by hand: native/peercred (S5c, design §R3c-3). */
const PEERCRED_LOADER = 'src/lib/agent-side/peercred.ts';
/** The one module that loads the local agent side at run time, by createRequire (S5d consult ruling (A)). */
const LOCAL_LOADER = 'src/lib/agent-side/load-local.ts';

const BACK_DOOR_STRINGS = new Set(['child_process', 'node:child_process', 'node-pty', 'cluster', 'node:cluster']);

/**
 * A way around the import rule (S5a r1 F4): one of those module names as a string literal (a computed require or
 * import, a type import), `createRequire`, `process.mainModule` or `module.require`. A generated script held in a
 * template string is not code of this process and is not read.
 */
const backDoorOf = (node: ts.Node, sf: ts.SourceFile): string | null => {
  if (ts.isStringLiteralLike(node) && BACK_DOOR_STRINGS.has(node.text)) return `string '${node.text}'`;
  if (ts.isIdentifier(node) && node.text === 'createRequire' && path.relative(ROOT, sf.fileName) !== LOCAL_LOADER) return 'createRequire';
  if (ts.isPropertyAccessExpression(node)) {
    if (node.name.text === 'mainModule') return 'mainModule';
    // A native module can start a process of its own: only the peer-credential addon is loaded so (S5c).
    if (node.name.text === 'dlopen' && path.relative(ROOT, sf.fileName) !== PEERCRED_LOADER) return 'process.dlopen';
    if (node.name.text === 'require' && node.expression.getText(sf) === 'module') return 'module.require';
  }
  return null;
};

/**
 * A load of a module whose name is computed (S5d consult ruling (A)): `require(x)`, `import(x)` or
 * `createRequire(...)(x)`. No bundler follows one, so a spawn module loaded that way escapes the build scan.
 */
const computedLoadOf = (node: ts.Node, sf: ts.SourceFile): string | null => {
  if (!ts.isCallExpression(node) || node.arguments.length === 0 || ts.isStringLiteralLike(node.arguments[0])) return null;
  // A template with a fixed relative folder (`../../messages/${locale}/x.json`) is a context the bundler follows.
  const first = node.arguments[0];
  if (ts.isTemplateExpression(first) && /^\.\.?\/[^$]*\//.test(first.head.text)) return null;
  const callee = node.expression;
  if (callee.kind === ts.SyntaxKind.ImportKeyword) return 'import';
  if (ts.isIdentifier(callee) && callee.text === 'require') return 'require';
  if (ts.isCallExpression(callee) && callee.expression.getText(sf) === 'createRequire') return 'createRequire';
  return null;
};

const scanSources = (visit: (sf: ts.SourceFile) => IFound[]): IFound[] => sources.flatMap(visit);

const CREDENTIAL_NAMES = new Set<string>(CREDENTIAL_ENV_NAMES);
const ASSIGN_OPS = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
const isProcessEnv = (node: ts.Node, sf: ts.SourceFile, aliases: ReadonlySet<string>): boolean =>
  node.getText(sf) === 'process.env' || (ts.isIdentifier(node) && aliases.has(node.text));

/**
 * The writes to process.env that could put a credential there: a credential name by property or string key, any
 * computed key, Object.assign / defineProperty / defineProperties / Reflect.set on it, a new object for it, and a
 * write through a local alias of it. A plain name that is not a credential (PORT) and a delete are not writes of one.
 */
const envWrites = (sf: ts.SourceFile): IFound[] => {
  const found: IFound[] = [];
  const aliases = new Set<string>();
  const findAliases = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer?.getText(sf) === 'process.env') aliases.add(node.name.text);
    ts.forEachChild(node, findAliases);
  };
  findAliases(sf);
  const walk = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && ASSIGN_OPS.has(node.operatorToken.kind)) {
      const left = node.left;
      if (left.getText(sf) === 'process.env') found.push(at(node, sf));
      else if (ts.isPropertyAccessExpression(left) && isProcessEnv(left.expression, sf, aliases)) {
        if (CREDENTIAL_NAMES.has(left.name.text) || aliases.has(left.expression.getText(sf))) found.push(at(node, sf));
      } else if (ts.isElementAccessExpression(left) && isProcessEnv(left.expression, sf, aliases)) {
        const key = left.argumentExpression;
        if (!ts.isStringLiteralLike(key) || CREDENTIAL_NAMES.has(key.text)) found.push(at(node, sf));
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length > 0 && isProcessEnv(node.arguments[0], sf, aliases)
      && ['Object.assign', 'Object.defineProperty', 'Object.defineProperties', 'Reflect.set', 'Reflect.defineProperty'].includes(node.expression.getText(sf))) {
      found.push(at(node, sf));
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found;
};

describe('every child process goes through the local agent side (src/lib/agent-side/local.ts)', () => {
  it('no server module but the local agent side loads child_process', () => {
    const direct = scan((node, sf, found) => {
      const spec = specifierOf(node);
      if (spec && CHILD_PROCESS.has(spec) && path.relative(ROOT, sf.fileName) !== WRAPPER) found.push(at(node, sf));
    });
    expect(direct).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('no other module names child_process, node-pty or cluster in a string, or reaches a loader around the import (S5a r1 F4)', () => {
    const found = scan((node, sf, out) => {
      if (path.relative(ROOT, sf.fileName) === WRAPPER) return;
      const hit = backDoorOf(node, sf);
      if (hit) out.push({ ...at(node, sf), text: hit });
    });
    expect(found).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('S5d: only agent-side/boot.ts puts an agent side in place', () => {
    const sites = scan((node, sf, found) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'setAgentSide') found.push(at(node, sf));
    }).map((f) => f.file);
    expect([...new Set(sites)]).toEqual(['src/lib/agent-side/boot.ts']);
  }, SCAN_TIMEOUT_MS);

  it('S5d: a require or import() of a computed name only in load-local.ts (the local side) and server.ts (the Next server)', () => {
    const sites = scan((node, sf, found) => {
      const hit = computedLoadOf(node, sf);
      if (hit) found.push({ ...at(node, sf), text: hit });
    }).map((f) => `${f.file} ${f.text}`);
    expect(sites).toEqual(['server.ts require', `${LOCAL_LOADER} createRequire`]);
  }, SCAN_TIMEOUT_MS);

  it('the computed-load detector sees each form', () => {
    const hits = (code: string) => {
      const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
      const out: string[] = [];
      const walk = (node: ts.Node) => { const hit = computedLoadOf(node, sf); if (hit) out.push(hit); ts.forEachChild(node, walk); };
      walk(sf);
      return out;
    };
    expect(hits("require(x); import(y); createRequire(__filename)(z); require('fs'); import('fs'); createRequire(f)('fs');"))
      .toEqual(['require', 'import', 'createRequire']);
    expect(hits('import(`../../messages/${l}/a.json`); import(`${dir}/x`); import(`./${name}`);')).toEqual(['import', 'import']);
  });

  it('the back-door detector sees each form', () => {
    const hits = (code: string) => {
      const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
      const out: string[] = [];
      const walk = (node: ts.Node) => { const hit = backDoorOf(node, sf); if (hit) out.push(hit); ts.forEachChild(node, walk); };
      walk(sf);
      return out;
    };
    expect(hits("const m = 'child_process'; const n = \"node:child_process\"; const p = 'node-pty'; const c = 'node:cluster';")).toHaveLength(4);
    expect(hits("type T = typeof import('child_process');")).toHaveLength(1);
    expect(hits("import { createRequire } from 'module'; const r = createRequire(x);")).toHaveLength(2);
    expect(hits('process.mainModule; module.require(x);')).toHaveLength(2);
    expect(hits('const p = import(`node-pty`); const c = `cluster`;')).toHaveLength(2);
    expect(hits('const s = `require("node:child_process")`; const t = "child_process_x";')).toEqual([]);
  });

  it('the agent side is used: the modules that start a child are the ones listed (a new one is added here on purpose)', () => {
    const users = new Set(scan((node, sf, found) => {
      const spec = specifierOf(node);
      if (spec === FACADE || spec === '@/lib/agent-side') found.push(at(node, sf));
    }).map((f) => f.file));
    expect(users.size).toBeGreaterThanOrEqual(29);
    for (const file of [
      'src/lib/tmux.ts', 'src/lib/remote-host.ts', 'src/lib/process-utils.ts', 'src/lib/git-status.ts', 'src/lib/host-signals.ts',
      'src/pages/api/status/statusline.ts', 'src/lib/terminal-server.ts', 'src/lib/install-server.ts', 'src/lib/stats/daily-report-builder.ts',
    ]) expect(users).toContain(file);
  }, SCAN_TIMEOUT_MS);

  /**
   * What a call's `env` option is, by the name of the call that makes it. `env` may name a const of the enclosing function
   * (later_spawn_cwd_hung: the same env also goes to the working-folder step); the guard then reads that one const.
   */
  const envOf = (call: ts.Node, options: ts.ObjectLiteralExpression | undefined, sf: ts.SourceFile): string => {
    const prop = options?.properties.find((p) => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText(sf) === 'env');
    if (!prop) return 'no env';
    const value = ts.isShorthandPropertyAssignment(prop) ? prop.name : (prop as ts.PropertyAssignment).initializer;
    if (!ts.isIdentifier(value)) return value.getText(sf).split('(')[0];
    return constCallOf(call, value.text, sf);
  };

  /** The call that makes `name`, when `name` is one const of the function around `call`; else why not. */
  const constCallOf = (call: ts.Node, name: string, sf: ts.SourceFile): string => {
    let fn: ts.Node | undefined = call.parent;
    while (fn && !ts.isFunctionLike(fn)) fn = fn.parent;
    const decls: ts.VariableDeclaration[] = [];
    const walk = (n: ts.Node) => {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === name) decls.push(n);
      ts.forEachChild(n, walk);
    };
    if (fn) walk(fn);
    const [decl] = decls;
    if (decls.length !== 1 || !decl.initializer || !(ts.getCombinedNodeFlags(decl) & ts.NodeFlags.Const)) return `${name}: not one const`;
    return decl.initializer.getText(sf).split('(')[0];
  };

  /**
   * What a cp call starts: its program, its arguments and its folder, as the text of each, and the call that makes
   * `start`. A direct spawn of the request (later_spawn_cwd_hung) reads `request.file`, `request.cwd`: CI has no FUSE to
   * run the hung-mount test, so this scan is what keeps every call on the folder step.
   */
  const startOf = (call: ts.CallExpression, sf: ts.SourceFile): string => {
    const [file, args] = call.arguments;
    const options = call.arguments.find(ts.isObjectLiteralExpression);
    const cwd = options?.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'cwd');
    return [file?.getText(sf), args?.getText(sf), cwd ? cwd.initializer.getText(sf) : 'no cwd', constCallOf(call, 'start', sf)].join(', ');
  };

  it('every child_process call in the local agent side starts what the folder step gives (later_spawn_cwd_hung)', () => {
    const calls = scan((node, sf, found) => {
      if (path.relative(ROOT, sf.fileName) !== WRAPPER || !ts.isCallExpression(node)) return;
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee) || callee.expression.getText(sf) !== 'cp') return;
      found.push({ ...at(node, sf), text: `${callee.name.text}: ${startOf(node, sf)}` });
    }).map((f) => f.text);
    expect(calls).toEqual(['execFile', 'spawn', 'spawn'].map((name) => `${name}: start.file, start.args, start.cwd, folderStart`));
  }, SCAN_TIMEOUT_MS);

  it('the start reader names a direct spawn, and a start that is not one const of folderStart', () => {
    const read = (code: string) => {
      const sf = ts.createSourceFile('invented.ts', code, ts.ScriptTarget.Latest, true);
      const out: string[] = [];
      const walk = (n: ts.Node) => {
        if (ts.isCallExpression(n) && n.expression.getText(sf) === 'cp.spawn') out.push(startOf(n, sf));
        ts.forEachChild(n, walk);
      };
      walk(sf);
      return out;
    };
    expect(read('const f = () => { const start = folderStart(a); cp.spawn(start.file, start.args, { cwd: start.cwd }); };'))
      .toEqual(['start.file, start.args, start.cwd, folderStart']);
    expect(read('const f = () => { cp.spawn(request.file, request.args, { cwd: request.cwd }); };'))
      .toEqual(['request.file, request.args, request.cwd, start: not one const']);
    expect(read('const f = () => { const start = other(a); cp.spawn(start.file, start.args, {}); };'))
      .toEqual(['start.file, start.args, no cwd, other']);
  });

  it('the env reader follows a name to its one const, and refuses any other', () => {
    const read = (code: string) => {
      const sf = ts.createSourceFile('invented.ts', code, ts.ScriptTarget.Latest, true);
      const out: string[] = [];
      const walk = (n: ts.Node) => {
        if (ts.isCallExpression(n) && n.expression.getText(sf) === 'cp.spawn') out.push(envOf(n, n.arguments.find(ts.isObjectLiteralExpression), sf));
        ts.forEachChild(n, walk);
      };
      walk(sf);
      return out;
    };
    expect(read('const f = () => { const env = childEnv(x); cp.spawn(a, b, { env }); };')).toEqual(['childEnv']);
    expect(read('const f = () => { const env = childEnv(x); cp.spawn(a, b, { env: env }); };')).toEqual(['childEnv']);
    expect(read('const f = () => { const env = process.env; cp.spawn(a, b, { env }); };')).toEqual(['process.env']);
    expect(read('const f = () => { let env = childEnv(x); cp.spawn(a, b, { env }); };')).toEqual(['env: not one const']);
    expect(read('const env = childEnv(x); const f = () => { cp.spawn(a, b, { env }); };')).toEqual(['env: not one const']);
    expect(read('const f = () => { cp.spawn(a, b, {}); };')).toEqual(['no env']);
  });

  it('every child_process call in the local agent side passes env through childEnv(...)', () => {
    const calls = scan((node, sf, found) => {
      if (path.relative(ROOT, sf.fileName) !== WRAPPER || !ts.isCallExpression(node)) return;
      const callee = node.expression;
      if (!ts.isPropertyAccessExpression(callee) || callee.expression.getText(sf) !== 'cp') return;
      const options = node.arguments.find(ts.isObjectLiteralExpression);
      found.push({ ...at(node, sf), text: `${callee.name.text}: ${envOf(node, options, sf)}` });
    }).map((f) => f.text);
    // exec, the runner's bounded exec (S5c review r1 F1), and process.
    expect(calls).toEqual(['execFile: childEnv', 'spawn: childEnv', 'spawn: childEnv']);
  }, SCAN_TIMEOUT_MS);

  it("no module uses the return value of the facade's execFile (it returns no child: stdin goes in the request)", () => {
    const misuse = scan((node, sf, found) => {
      if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== FACADE) return;
      const bindings = node.importClause?.namedBindings;
      const local = bindings && ts.isNamedImports(bindings)
        ? bindings.elements.find((el) => (el.propertyName ?? el.name).text === 'execFile')?.name.text
        : undefined;
      if (!local) return;
      const walk = (n: ts.Node) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === local && !ts.isExpressionStatement(n.parent)) {
          found.push(at(n.parent, sf));
        }
        ts.forEachChild(n, walk);
      };
      walk(sf);
    });
    expect(misuse).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('every module that loads node-pty is found, and each of its spawn calls passes env through childEnv(...)', () => {
    // S2 r1 F3: the sites are found from the import of node-pty, under any local name, not from the text "pty.spawn".
    const modules: string[] = [];
    const calls: Array<[string, string]> = [];
    for (const sf of sources) {
      const rel = path.relative(ROOT, sf.fileName);
      const namespaces = new Set<string>();
      const spawns = new Set<string>();
      let loads = false;
      const collect = (node: ts.Node) => {
        const spec = specifierOf(node);
        if (spec === 'node-pty' || spec?.startsWith('node-pty/')) {
          loads = true;
          const clause = ts.isImportDeclaration(node) ? node.importClause : undefined;
          if (clause?.name) namespaces.add(clause.name.text);
          const bindings = clause?.namedBindings;
          if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
          if (bindings && ts.isNamedImports(bindings)) {
            for (const el of bindings.elements) if ((el.propertyName ?? el.name).text === 'spawn') spawns.add(el.name.text);
          }
          if (!ts.isImportDeclaration(node)) calls.push([rel, 'node-pty loaded by require or import(): not checkable']);
        }
        ts.forEachChild(node, collect);
      };
      collect(sf);
      if (!loads) continue;
      modules.push(rel);
      const check = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const callee = node.expression;
          const isSpawn = (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && callee.name.text === 'spawn')
            || (ts.isIdentifier(callee) && spawns.has(callee.text));
          if (isSpawn) {
            const options = node.arguments[2];
            const env = options && ts.isObjectLiteralExpression(options)
              ? options.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === 'env')
              : undefined;
            calls.push([rel, env ? env.initializer.getText(sf).split('(')[0] : 'no env']);
          }
        }
        ts.forEachChild(node, check);
      };
      check(sf);
    }
    expect(modules).toEqual([WRAPPER]);
    expect(calls).toEqual([[WRAPPER, 'childEnv']]);
  }, SCAN_TIMEOUT_MS);

  it('no server module writes a credential name into process.env, in any form the detector reads', () => {
    expect(scanSources(envWrites)).toEqual([]);
  }, SCAN_TIMEOUT_MS);

  it('the detector sees each write form (S2 r1 F4)', () => {
    const found = (code: string) => envWrites(ts.createSourceFile('invented.ts', code, ts.ScriptTarget.Latest, true));
    expect(found('process.env.NEXTAUTH_SECRET = s;')).toHaveLength(1);
    expect(found("process.env['PMUX_TOKEN'] = s;")).toHaveLength(1);
    expect(found('process.env[name] = s;')).toHaveLength(1);
    expect(found('Object.assign(process.env, { A: s });')).toHaveLength(1);
    expect(found("Object.defineProperty(process.env, 'A', { value: s });")).toHaveLength(1);
    expect(found('Object.defineProperties(process.env, {});')).toHaveLength(1);
    expect(found("Reflect.set(process.env, 'A', s);")).toHaveLength(1);
    expect(found('process.env = { ...process.env, A: s };')).toHaveLength(1);
    expect(found('process.env.NEXTAUTH_SECRET ??= s; process.env.PMUX_TOKEN ||= s; process.env.AUTH_PASSWORD &&= s;')).toHaveLength(3);
    expect(found('const env = process.env; env.A = s;')).toHaveLength(1);
    expect(found("process.env.PORT = '1'; delete process.env.PMUX_TOKEN; const a = process.env[name];")).toEqual([]);
  });
});

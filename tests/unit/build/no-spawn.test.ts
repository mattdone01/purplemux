import { spawnSync } from 'child_process';
import fs from 'fs';
import { createRequire } from 'node:module';
import os from 'os';
import path from 'path';
import ts from 'typescript';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SERVER_POOL_ENV } from '@/lib/agent-side/thread-budgets';

// S5d (S1-design §R3-5; consult ruling (A)): the server holds no spawn site and makes no tmux call of its own. Only the
// local agent side loads child_process or node-pty; the server loads it at run time in single-user mode and never in
// service-user mode, where the runner runs every command. A "tmux call" is a spawn of tmux by the server or a
// connection to a socket by path; an exec request that names tmux is data for the side that runs it.
//
// (i) the source import closure of server.ts and src/pages; (ii) the build scanner (scripts/no-spawn-scan.cjs, which
// scripts/post-build.js runs on every build) on fixtures and, where a build is there, on it; (iii) the boot under tsx,
// as `pnpm start` runs it.

const ROOT = path.resolve(__dirname, '../../..');
const LOCAL_SIDE = 'src/lib/agent-side/local.ts';
const SPAWN_MODULES = new Set(['child_process', 'node:child_process', 'node-pty']);
const EXTENSIONS = ['', '.ts', '.tsx', '/index.ts', '/index.tsx'];

const rel = (file: string): string => path.relative(ROOT, file);

/** The modules `sf` loads when it runs: imports and re-exports that are not type-only, and literal require and import(). */
const runtimeSpecifiers = (sf: ts.SourceFile): string[] => {
  const out: string[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && !node.importClause?.isTypeOnly) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && !node.isTypeOnly) {
      out.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      out.push(node.arguments[0].text);
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return out;
};

/** A project file for `spec` from `from`, or null for a package or a file that is not TypeScript (JSON, CSS). */
const resolveProjectFile = (spec: string, from: string): string | null => {
  let base: string | null = null;
  if (spec.startsWith('@/')) base = path.join(ROOT, 'src', spec.slice(2));
  else if (spec.startsWith('./') || spec.startsWith('../')) base = path.resolve(path.dirname(from), spec);
  if (!base) return null;
  for (const ext of EXTENSIONS) {
    const file = base + ext;
    if (/\.(ts|tsx)$/.test(file) && fs.existsSync(file) && fs.statSync(file).isFile()) return file;
  }
  return null;
};

const isPackage = (spec: string): boolean => !spec.startsWith('@/') && !spec.startsWith('.') && !spec.startsWith('/');

const parse = (file: string): ts.SourceFile =>
  ts.createSourceFile(file, fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

interface IClosure { files: Map<string, ts.SourceFile>; packages: Map<string, string> }

/** Every project file the entries load, and each package with the first file that loads it. */
const closureOf = (entries: string[]): IClosure => {
  const files = new Map<string, ts.SourceFile>();
  const packages = new Map<string, string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    const sf = parse(file);
    files.set(file, sf);
    for (const spec of runtimeSpecifiers(sf)) {
      if (isPackage(spec)) {
        if (!packages.has(spec)) packages.set(spec, rel(file));
        continue;
      }
      const next = resolveProjectFile(spec, file);
      if (next && !files.has(next)) queue.push(next);
    }
  }
  return { files, packages };
};

const pageFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(path.join(ROOT, 'src', 'pages'));
  return out;
};

const CONNECT_CALLEES = new Set(['connect', 'createConnection']);

/** A connection to a socket by path: `connect('/x')`, `createConnection({ path })`, `socket.connect({ path: p })`. */
const connectsByPath = (sf: ts.SourceFile): string[] => {
  const found: string[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node) && node.arguments.length > 0) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : null;
      const first = node.arguments[0];
      const byPath = ts.isStringLiteralLike(first) || ts.isTemplateExpression(first)
        || (ts.isObjectLiteralExpression(first) && first.properties.some((p) => p.name?.getText(sf) === 'path'));
      if (name && CONNECT_CALLEES.has(name) && byPath) {
        found.push(`${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
      }
    }
    ts.forEachChild(node, walk);
  };
  walk(sf);
  return found;
};

const SCAN_TIMEOUT_MS = 60_000;

describe('(i) the server source loads no spawn module and connects to no socket by path', () => {
  let closure: IClosure;
  beforeAll(() => {
    closure = closureOf([path.join(ROOT, 'server.ts'), ...pageFiles()]);
  }, SCAN_TIMEOUT_MS);

  it('the closure is the server: it holds the boot, the runner server and the terminal server', () => {
    const files = new Set([...closure.files.keys()].map(rel));
    expect(files.size).toBeGreaterThan(200);
    for (const file of ['src/lib/agent-side/install.ts', 'src/lib/agent-side/boot.ts', 'src/lib/agent-side/runner-server.ts', 'src/lib/terminal-server.ts', 'src/lib/tmux.ts']) {
      expect(files).toContain(file);
    }
  });

  it('holds no local agent side and no runner entry', () => {
    const files = [...closure.files.keys()].map(rel);
    expect(files.filter((file) => file === LOCAL_SIDE || file === 'src/lib/agent-side/runner.ts' || file === 'runner.ts')).toEqual([]);
  });

  it('loads no child_process or node-pty', () => {
    expect([...closure.packages].filter(([spec]) => SPAWN_MODULES.has(spec))).toEqual([]);
  });

  it('connects to no socket by path (no tmux client of its own)', () => {
    expect([...closure.files.values()].flatMap(connectsByPath)).toEqual([]);
  });

  it('the readers see each form (a control)', () => {
    const sf = (code: string) => ts.createSourceFile('/x/src/lib/x.ts', code, ts.ScriptTarget.Latest, true);
    expect(runtimeSpecifiers(sf("import a from 'node-pty'; import type { B } from 'child_process'; export * from './c'; export type { D } from './d'; require('e'); import('f'); require(g);")))
      .toEqual(['node-pty', './c', 'e', 'f']);
    expect(connectsByPath(sf("net.createConnection({ path: p }); createConnection('/tmp/s'); s.connect(`/tmp/${n}`); createConnection({ host, port }); ws.connect(u);")))
      .toHaveLength(3);
    expect(resolveProjectFile('@/lib/agent-side', path.join(ROOT, 'server.ts'))).toBe(path.join(ROOT, 'src/lib/agent-side/index.ts'));
  });
});

// S5d r1 F4: a tsx script runs outside server.ts, so nothing boots the agent side for it. A script whose closure reaches
// the agent side imports the boot first, as server.ts does; without it every command it runs refuses (ENOAGENTSIDE).
const scriptEntries = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.tsx?$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full);
    }
  };
  walk(path.join(ROOT, 'scripts'));
  return out;
};

describe('a tsx script that reaches the agent side boots it first', () => {
  const AGENT_SIDE_INDEX = path.join(ROOT, 'src/lib/agent-side/index.ts');
  const BOOT = '@/lib/agent-side/install';
  let reaching: string[];
  beforeAll(() => {
    reaching = scriptEntries().filter((file) => closureOf([file]).files.has(AGENT_SIDE_INDEX));
  }, SCAN_TIMEOUT_MS);

  it('the scripts that reach it are the known ones (a control: the scan sees them)', () => {
    expect(reaching.map(rel).sort()).toEqual(expect.arrayContaining([
      'scripts/curator/backfill-twins.ts', 'scripts/curator/extract-candidates.ts', 'scripts/curator/queue-text.ts',
      'scripts/curator/reshape-set.ts', 'scripts/install-hook-scripts.ts',
    ]));
  });

  /** A literal `import()` of the boot: a script that a test also imports boots in its entry guard. */
  const importsBootLater = (sf: ts.SourceFile): boolean => {
    let found = false;
    const walk = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
        && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]) && node.arguments[0].text === BOOT) found = true;
      ts.forEachChild(node, walk);
    };
    walk(sf);
    return found;
  };

  it('each one imports the boot before any other module, or in its entry guard', () => {
    const unbooted = reaching.filter((file) => {
      const sf = parse(file);
      return runtimeSpecifiers(sf)[0] !== BOOT && !importsBootLater(sf);
    });
    expect(unbooted.map(rel)).toEqual([]);
  });
});

// The scanner is CommonJS, shared with scripts/post-build.js.
const scanner = createRequire(__filename)(path.join(ROOT, 'scripts', 'no-spawn-scan.cjs')) as {
  spawnSitesIn(text: string): string[];
  describeSpawnSites(root: string): string | null;
};

describe('(ii) the build scanner', () => {
  it.each([
    ['require, double quotes', 'const cp = require("child_process");', 1],
    ['require, node: prefix, single quotes', "const cp = require('node:child_process');", 1],
    ['import() of node-pty', 'const p = import(`node-pty`);', 1],
    ["Turbopack's external loader", 'var cp = e.x("child_process", () => require("child_process"));', 2],
    ['a launcher script held in a template string', 'const s = `const { spawn } = require("node:child_process");`;', 0],
    ['a plain string', 'const name = "child_process";', 0],
    ['another module', 'require("child_process_x"); require("fs");', 0],
  ])('%s', (_name, code, sites) => {
    expect(scanner.spawnSitesIn(code)).toHaveLength(sites);
  });

  const roots: string[] = [];
  afterEach(() => {
    for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const buildTree = (files: Record<string, string>): string => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-no-spawn-'));
    roots.push(root);
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    return root;
  };
  const CLEAN = {
    'dist/server.js': 'module.exports = {};',
    'dist/agent-local.js': 'const cp = require("child_process");',
    '.next/server/pages/index.js': 'module.exports = {};',
  };

  it('a clean build passes', () => {
    expect(scanner.describeSpawnSites(buildTree(CLEAN))).toBeNull();
  });

  it.each([
    ['a site in dist/server.js', { ...CLEAN, 'dist/server.js': 'require("node-pty")' }, 'measured: dist/server.js: node-pty at 0'],
    ['a site in a Next chunk', { ...CLEAN, '.next/server/chunks/a.js': 'e.x("child_process", 0)' }, `measured: ${path.join('.next/server/chunks/a.js')}: child_process at 0`],
    ['no dist/server.js', { ...CLEAN, 'dist/server.js': undefined }, 'measured: no dist/server.js'],
    ['no Next server output', { ...CLEAN, '.next/server/pages/index.js': undefined }, 'measured: no .next/server/**/*.js'],
    ['no local side entry', { ...CLEAN, 'dist/agent-local.js': undefined }, 'measured: no dist/agent-local.js'],
    ['a local side entry the scanner sees nothing in', { ...CLEAN, 'dist/agent-local.js': 'module.exports = {};' }, 'has no spawn site, so the scanner sees none'],
  ])('refuses %s', (_name, files, line) => {
    const present = Object.fromEntries(Object.entries(files).filter((entry): entry is [string, string] => entry[1] !== undefined));
    const text = scanner.describeSpawnSites(buildTree(present)) ?? '';
    expect(text).toContain('REFUSED SPAWN-SITE');
    expect(text).toContain(line);
  });

  // CI runs no build; scripts/post-build.js runs this check on every real one.
  it.skipIf(!fs.existsSync(path.join(ROOT, 'dist', 'agent-local.js')) || !fs.existsSync(path.join(ROOT, '.next', 'server')))(
    'this checkout\'s build is clean', () => {
      expect(scanner.describeSpawnSites(ROOT)).toBeNull();
    }, SCAN_TIMEOUT_MS,
  );
});

const TSX = path.join(ROOT, 'node_modules', '.bin', 'tsx');

/**
 * Runs `code` under tsx from the project root, as `pnpm start` runs server.ts (with its pool key, so the server's lanes log
 * no small pool after the probe's line); returns its one JSON line.
 */
const underTsx = (code: string, env: Record<string, string | undefined>): Record<string, unknown> => {
  const childEnv: Record<string, string | undefined> = { ...process.env, ...SERVER_POOL_ENV, ...env };
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const r = spawnSync(TSX, ['-e', code], { cwd: ROOT, env: childEnv as NodeJS.ProcessEnv, encoding: 'utf-8', timeout: 60_000 });
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
};

const BOOT_PROBE = `
import './src/lib/agent-side/install';
import { agentSide } from './src/lib/agent-side';
const loaded = () => Object.keys(require.cache).filter((k) => k.endsWith('/src/lib/agent-side/local.ts') || k.includes('/node-pty/'));
agentSide().exec({ file: 'true', args: [], timeoutMs: 5000, maxBuffer: 100 })
  .then(() => 'ran', (e) => e.code)
  .then((result) => console.log(JSON.stringify({ kind: agentSide().kind, result, loaded: loaded().length })));
`;

describe.skipIf(process.platform !== 'linux')('(iii) the boot, under tsx', () => {
  it('service-user mode: nothing is installed, a call refuses, and neither the local side nor node-pty is loaded', () => {
    expect(underTsx(BOOT_PROBE, { PMUX_AGENT_USER: 'pmux-agents' })).toEqual({ kind: 'none', result: 'ENOAGENTSIDE', loaded: 0 });
  }, SCAN_TIMEOUT_MS);

  it('single-user mode: the local side, loaded at run time, runs the command', () => {
    const out = underTsx(BOOT_PROBE, { PMUX_AGENT_USER: undefined });
    expect(out).toMatchObject({ kind: 'local', result: 'ran' });
    expect(out.loaded).toBeGreaterThan(0);
  }, SCAN_TIMEOUT_MS);

  // The bundled local side has its own copy of child-env; the credentials it drops are on globalThis, shared.
  it.skipIf(!fs.existsSync(path.join(ROOT, 'dist', 'agent-local.js')))('the built local side drops a credential the server holds', () => {
    const code = `
      globalThis.__ptAuthCredentials = { passwordHash: null, secret: 'S5D-HELD-SECRET', init: false };
      const { LOCAL_AGENT_SIDE } = require('./dist/agent-local.js');
      LOCAL_AGENT_SIDE.exec({ file: 'sh', args: ['-c', 'printf "%s|%s" "\${HELD-unset}" "\${KEPT-unset}"'], env: { HELD: 'a S5D-HELD-SECRET b', KEPT: 'k' }, timeoutMs: 5000, maxBuffer: 100 })
        .then((r) => console.log(JSON.stringify({ out: r.stdout })), (e) => console.log(JSON.stringify({ err: e.code })));
    `;
    const r = spawnSync(process.execPath, ['-e', code], { cwd: ROOT, encoding: 'utf-8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout.trim())).toEqual({ out: 'unset|k' });
  }, SCAN_TIMEOUT_MS);
});

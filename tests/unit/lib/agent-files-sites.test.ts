import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// S5b1: the modules that write the agents' home do it through agentSide().files, so service-user mode can move every
// such write to the runner. This test reads each module's syntax tree: a module listed as an agent-home writer loads no
// fs module at all; a module that keeps a server-side read (its own store, the release, /proc) makes no fs write.

const ROOT = path.resolve(__dirname, '../../..');
const FS_MODULES = new Set(['fs', 'fs/promises', 'node:fs', 'node:fs/promises']);
const WRITE_CALLS = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'mkdir', 'mkdirSync', 'symlink', 'symlinkSync', 'rename',
  'renameSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'rmdir', 'rmdirSync', 'chmod', 'chmodSync', 'copyFile', 'cp', 'open',
  'createWriteStream', 'truncate', 'utimes', 'link',
]);

/** The agent-home writers: no fs at all. */
const AGENT_ONLY = [
  'src/lib/claude-prompt.ts',
  'src/lib/grok-home.ts',
  'src/lib/hook-floors.ts',
  'src/lib/hook-scripts.ts',
  'src/lib/hook-scripts-install.ts',
  'src/lib/hook-settings.ts',
  'src/lib/hook-spool.ts',
  'src/lib/local-tab-env.ts',
  'src/lib/providers/codex/hook-config.ts',
  'src/lib/providers/grok/hook-config.ts',
  'src/lib/remote-spool.ts',
  'src/lib/uploads-store.ts',
  'src/lib/workspace-prompt-refresh.ts',
];

/** Agent-home writers that keep a server-side read: fs is loaded, but no fs call writes. */
const SERVER_READS = {
  'src/lib/workspace-home.ts': 'workspaces.json, the server\'s own store',
  'src/lib/providers/codex/index.ts': 'the codex prompt, in the server\'s layout folder',
  'src/lib/tab-role.ts': 'npx beside the server\'s own node',
  'src/lib/tmux.ts': 'the release\'s tmux.conf and CLI modules, and /proc',
};

const parse = (rel: string): ts.SourceFile =>
  ts.createSourceFile(rel, fs.readFileSync(path.join(ROOT, rel), 'utf-8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);

/** The local names an fs module is bound to in `sf` (default, namespace and named imports, and require). */
const fsBindings = (sf: ts.SourceFile): { modules: string[]; namespaces: Set<string>; named: Map<string, string> } => {
  const modules: string[] = [];
  const namespaces = new Set<string>();
  const named = new Map<string, string>();
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && FS_MODULES.has(node.moduleSpecifier.text)) {
      modules.push(node.moduleSpecifier.text);
      const clause = node.importClause;
      if (clause?.name) namespaces.add(clause.name.text);
      const bindings = clause?.namedBindings;
      if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
      if (bindings && ts.isNamedImports(bindings)) {
        for (const el of bindings.elements) {
          const imported = (el.propertyName ?? el.name).text;
          if (imported === 'promises') namespaces.add(el.name.text);
          else named.set(el.name.text, imported);
        }
      }
    }
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])
      && FS_MODULES.has(node.arguments[0].text)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
      modules.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { modules, namespaces, named };
};

/** Each fs call in `sf` that writes: `<ns>.<write>(...)`, `<ns>.promises.<write>(...)` or a named write import. */
const fsWrites = (sf: ts.SourceFile): string[] => {
  const { namespaces, named } = fsBindings(sf);
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let name: string | null = null;
      if (ts.isPropertyAccessExpression(callee)) {
        const target = callee.expression;
        const onFs = (ts.isIdentifier(target) && namespaces.has(target.text))
          || (ts.isPropertyAccessExpression(target) && target.name.text === 'promises' && ts.isIdentifier(target.expression) && namespaces.has(target.expression.text));
        if (onFs) name = callee.name.text;
      } else if (ts.isIdentifier(callee) && named.has(callee.text)) {
        name = named.get(callee.text) ?? null;
      }
      if (name && WRITE_CALLS.has(name)) {
        found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} ${name}`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

describe('the agent-home writers go through agentSide().files (S5b1)', () => {
  it.each(AGENT_ONLY)('%s loads no fs module', (rel) => {
    expect(fsBindings(parse(rel)).modules).toEqual([]);
  });

  it.each(Object.keys(SERVER_READS))('%s makes no fs write (it keeps a server-side read only)', (rel) => {
    expect(fsWrites(parse(rel))).toEqual([]);
  });

  it('the detector sees each write form', () => {
    const writes = (code: string) => fsWrites(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));
    expect(writes("import fs from 'fs/promises'; fs.writeFile(a, b);")).toHaveLength(1);
    expect(writes("import * as fs from 'fs'; fs.promises.rm(a); fs.mkdirSync(a);")).toHaveLength(2);
    expect(writes("import { promises as p } from 'fs'; p.rename(a, b);")).toHaveLength(1);
    expect(writes("import { writeFile as w, readFile } from 'node:fs/promises'; w(a, b); readFile(a);")).toHaveLength(1);
    expect(writes("import fs from 'fs/promises'; fs.readFile(a); fs.stat(a); fs.readlink(a);")).toEqual([]);
  });

  it('the detector sees each way of loading fs', () => {
    const modules = (code: string) => fsBindings(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true)).modules;
    expect(modules("import fs from 'fs';")).toEqual(['fs']);
    expect(modules("const fs = require('node:fs');")).toEqual(['node:fs']);
    expect(modules("const fs = await import('fs/promises');")).toEqual(['fs/promises']);
    expect(modules("import path from 'path';")).toEqual([]);
  });
});

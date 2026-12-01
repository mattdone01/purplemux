import fs from 'fs';
import { builtinModules } from 'module';
import path from 'path';
import { describe, expect, it } from 'vitest';

// The GitHub board renders in the browser. A value import that reaches a Node module (fs, os, path, child_process)
// breaks `next build` (main 854db5a2: config.ts imported FLEET_VALUE_MAX from fleet-config-store, which imports
// fs/promises), and lint, tsc and the unit tests all stay green. This walks the value imports from each client entry.

const SRC = path.resolve(__dirname, '../../../src');
const NODE = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

const resolveLocal = (from: string, spec: string): string | null => {
  const base = spec.startsWith('@/') ? path.join(SRC, spec.slice(2)) : spec.startsWith('.') ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  throw new Error(`cannot resolve ${spec} from ${from}`);
};

/** The specifiers of the value imports and re-exports of one file; `import type` and `export type` carry no code. */
const valueImports = (source: string): string[] => {
  const specs: string[] = [];
  for (const m of source.matchAll(/^\s*(import|export)\s+(type\s+)?([^'";]*?)\s*from\s*['"]([^'"]+)['"]/gm)) {
    if (!m[2]) specs.push(m[4]);
  }
  for (const m of source.matchAll(/^\s*import\s+['"]([^'"]+)['"]/gm)) specs.push(m[1]);
  return specs;
};

/** Every Node module the entry reaches, each with the import chain that reached it. */
const nodeModulesReached = (entry: string): string[] => {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (file: string, chain: string[]) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const spec of valueImports(fs.readFileSync(file, 'utf-8'))) {
      if (NODE.has(spec)) {
        found.push([...chain, path.relative(SRC, file), spec].join(' -> '));
        continue;
      }
      const next = resolveLocal(file, spec);
      if (next) walk(next, [...chain, path.relative(SRC, file)]);
    }
  };
  walk(entry, []);
  return found;
};

describe('the GitHub board is client-safe', () => {
  it('reads value imports only: a type import carries no code', () => {
    expect(valueImports("import type { A } from 'fs';\nimport { b } from 'os';\nexport { c } from 'path';\nimport 'child_process';"))
      .toEqual(['os', 'path', 'child_process']);
  });

  it.each([
    'components/features/mission-control/github-board.tsx',
    'components/features/mission-control/github-board-model.ts',
    'pages/mission-control.tsx',
  ])('%s reaches no Node module through a value import', (entry) => {
    expect(nodeModulesReached(path.join(SRC, entry))).toEqual([]);
  });
});

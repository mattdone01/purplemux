import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { bindings, memberUses, type IValueSpec } from './member-scan';

// The S5d r1 gate, part 2 (consult ruling 2K): plain `hasSession` folds an unknown presence (an agent side or a host
// that did not answer) into false. Only a reader that refuses, skips or answers 404 on false may use it. A site that
// creates, revives, reaps or confirms a reap reads `sessionPresence` or `hasSessionOrUnreachable`. A new reader fails
// here until its author chooses the form, and adds it below only if false never creates or confirms anything.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** Each reader, and what it does on false: a refusal, a skip, a 404 or `exists: false`. Nothing here creates or reaps. */
const PLAIN_READERS: Record<string, string> = {
  'src/lib/agent-steer.ts': 'not-ok',
  'src/lib/automated-prompt-dispatcher.ts': 'session-not-found (a retry)',
  'src/lib/inbox-dispatcher.ts': 'refused session-not-running (a retry)',
  'src/lib/providers/codex/model-observation.ts': 'runtime-unavailable',
  'src/lib/reports-to.ts': 'a validation refusal',
  'src/lib/scrum-master-access.ts': '403',
  'src/pages/api/check-agent.ts': 'running: false',
  'src/pages/api/git/sync.ts': '404',
  'src/pages/api/layout/commit-diff.ts': '404',
  'src/pages/api/layout/cwd.ts': '404',
  'src/pages/api/layout/diff.ts': '404',
  'src/pages/api/layout/file-content.ts': '404',
  'src/pages/api/layout/git-log.ts': '404',
  'src/pages/api/timeline/sessions.ts': '404',
  'src/pages/api/tmux/ask-question-state.ts': '404',
  'src/pages/api/tmux/capture.ts': '404',
  'src/pages/api/tmux/info.ts': 'exists: false',
  'src/pages/api/tmux/permission-options.ts': '404',
  'src/pages/api/tmux/plan-options.ts': '404',
  'src/pages/api/tmux/send-input.ts': '404',
};

const TMUX: IValueSpec = { label: 'tmux', isModule: (specifier) => specifier === '@/lib/tmux', inner: new Set(['default']) };

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const parse = (name: string, code: string) =>
  ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true, name.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

const HAS_SESSION = new Set(['hasSession']);

/**
 * Each destructure of `hasSession` in a module that loads `@/lib/tmux`: the scanner follows a module value only through
 * a name, so `const [{ hasSession }] = await Promise.all([import('@/lib/tmux'), ...])` is read here.
 */
const destructures = (sf: ts.SourceFile): string[] => {
  const found: string[] = [];
  const visit = (node: ts.Node) => {
    if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      if (ts.isIdentifier(key) && key.text === 'hasSession') {
        found.push(`${sf.fileName}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1} hasSession (destructured)`);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
};

/** Each use of plain `hasSession` from `@/lib/tmux` in `sf`, as `<file>:<line> <what>`. */
const plainUsesOf = (sf: ts.SourceFile): string[] => {
  const b = bindings(sf, TMUX);
  if (b.modules.length === 0) return [];
  // A module value that leaves a name (an argument of Promise.all) is read by `destructures`, not reported as a use.
  const uses = memberUses(sf, b, HAS_SESSION).filter((use) => !use.endsWith('a tmux value that leaves a member access'));
  return [...uses, ...destructures(sf)];
};

const plainUses = (file: string): string[] => {
  const name = path.relative(ROOT, file);
  return plainUsesOf(parse(name, fs.readFileSync(file, 'utf-8')));
};

describe('plain hasSession readers (S5d r1 gate, part 2)', () => {
  it('only the listed readers use plain hasSession; every other site reads a form that can say unknown', () => {
    const files = sourcesUnder(SRC).filter((file) => path.relative(ROOT, file) !== 'src/lib/tmux.ts');
    const readers = new Set(files.flatMap(plainUses).map((use) => use.split(':')[0]));
    expect([...readers].sort()).toEqual(Object.keys(PLAIN_READERS).sort());
  }, 120_000);

  it('the scanner sees an import, an alias, a dynamic import and a member access', () => {
    const uses = (code: string) => plainUsesOf(parse('src/x.ts', code));
    expect(uses("import { hasSession } from '@/lib/tmux';\nawait hasSession('a');")).not.toEqual([]);
    expect(uses("import { hasSession as alive } from '@/lib/tmux';\nawait alive('a');")).not.toEqual([]);
    expect(uses("const { hasSession } = await import('@/lib/tmux');\nawait hasSession('a');")).not.toEqual([]);
    expect(uses("import * as tmux from '@/lib/tmux';\nawait tmux.hasSession('a');")).not.toEqual([]);
    expect(uses("const tmux = await import('@/lib/tmux');\nawait tmux.hasSession('a');")).not.toEqual([]);
    expect(uses("const [{ hasSession }] = await Promise.all([import('@/lib/tmux')]);\nawait hasSession('a');")).not.toEqual([]);
    expect(uses("const [{ hasSession: alive }] = await Promise.all([import('@/lib/tmux')]);\nawait alive('a');")).not.toEqual([]);
    expect(uses("import { hasSessionOrUnreachable, sessionPresence } from '@/lib/tmux';\nawait sessionPresence('a');")).toEqual([]);
    // A deps object's own hasSession, in a module that never loads tmux, is not a reader.
    expect(uses("const run = async (deps: { hasSession: (n: string) => Promise<boolean> }) => deps.hasSession('a');")).toEqual([]);
  });
});

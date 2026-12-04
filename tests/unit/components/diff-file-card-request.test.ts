import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

// #222 r1 (3) and (6) M2: the file card asks for its whole files with the request the pure helpers build (the ids
// included), is keyed by fileCardKey, and Refresh diff never asks again with the old ids: the new diff makes a new card.
// The tests run in node with no DOM, so these read the component's source.

const FILE = path.join(process.cwd(), 'src/components/features/workspace/diff-file-list.tsx');
const source = ts.createSourceFile(FILE, fs.readFileSync(FILE, 'utf-8'), ts.ScriptTarget.Latest, true);

const calls = (name: string): ts.CallExpression[] => {
  const out: ts.CallExpression[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === name) out.push(node);
    ts.forEachChild(node, walk);
  };
  walk(source);
  return out;
};

describe('the diff file card', () => {
  it('fetches only the URL built from fileContentQuery', () => {
    const fetches = calls('fetch');
    expect(fetches).toHaveLength(1);
    expect(fetches[0].arguments[0].getText(source)).toBe('`/api/layout/file-content?${query}`');
    const queries = calls('fileContentQuery');
    expect(queries).toHaveLength(1);
    expect(queries[0].arguments.map((arg) => arg.getText(source))).toEqual(['file', 'sessionName', 'oldRef', 'newRef']);
    // `query` is that call's answer.
    expect(source.getFullText()).toContain('const query = fileContentQuery(file, sessionName, oldRef, newRef)?.toString() ?? null;');
  });

  it('is keyed by fileCardKey', () => {
    const keyed = calls('fileCardKey');
    expect(keyed).toHaveLength(1);
    const attribute = keyed[0].parent;
    expect(ts.isJsxExpression(attribute) && ts.isJsxAttribute(attribute.parent) && attribute.parent.name.getText(source)).toBe('key');
  });

  it('Refresh diff asks for the diff again and never re-arms the card\'s own fetch: only Retry does', () => {
    const note = (name: string) => {
      const found: string[] = [];
      const walk = (node: ts.Node) => {
        if (ts.isJsxAttribute(node) && node.name.getText(source) === name && ts.isJsxOpeningLikeElement(node.parent.parent)
          && node.parent.parent.tagName.getText(source) === 'FileContentNote') found.push(node.initializer?.getText(source) ?? '');
        ts.forEachChild(node, walk);
      };
      walk(source);
      return found;
    };
    expect(note('onRefreshDiff')).toEqual(['{onRefreshDiff}']);
    expect(note('onRetry')).toHaveLength(1);
    expect(note('onRetry')[0]).toContain('setFetched(false)');
  });
});

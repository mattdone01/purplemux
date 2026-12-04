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

  it('is keyed by fileCardKey, with the refresh token', () => {
    const keyed = calls('fileCardKey');
    expect(keyed).toHaveLength(1);
    const attribute = keyed[0].parent;
    expect(ts.isJsxExpression(attribute) && ts.isJsxAttribute(attribute.parent) && attribute.parent.name.getText(source)).toBe('key');
    expect(keyed[0].arguments.map((arg) => arg.getText(source))).toEqual(['f.key', 'f.source', 'refreshToken']);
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

// #222 r2 (3): an explicit Refresh (the button, or a card's Refresh diff) bumps the panel's card token, and only when the new
// diff lands, in the same update as the diff: the cards are new with the new diff, never re-armed with the old ids.
describe('the diff panel: the card token', () => {
  const PANEL = path.join(process.cwd(), 'src/components/features/workspace/diff-panel.tsx');
  const panel = ts.createSourceFile(PANEL, fs.readFileSync(PANEL, 'utf-8'), ts.ScriptTarget.Latest, true);
  const found = (test: (node: ts.Node) => boolean): ts.Node[] => {
    const out: ts.Node[] = [];
    const walk = (node: ts.Node) => {
      if (test(node)) out.push(node);
      ts.forEachChild(node, walk);
    };
    walk(panel);
    return out;
  };
  const callsOf = (name: string) => found((node) => ts.isCallExpression(node) && node.expression.getText(panel) === name) as ts.CallExpression[];
  const enclosing = (node: ts.Node, test: (node: ts.Node) => boolean): ts.Node | undefined => {
    for (let at: ts.Node | undefined = node.parent; at; at = at.parent) if (test(at)) return at;
    return undefined;
  };
  const declaredAs = (node: ts.Node): string | undefined => {
    const declaration = enclosing(node, ts.isVariableDeclaration) as ts.VariableDeclaration | undefined;
    return declaration?.name.getText(panel);
  };

  it('the token is bumped once, in fetchDiff, after setDiff, under the explicit option', () => {
    const bumps = callsOf('setCardToken');
    expect(bumps).toHaveLength(1);
    expect(declaredAs(bumps[0])).toBe('fetchDiff');
    const guard = enclosing(bumps[0], ts.isIfStatement) as ts.IfStatement | undefined;
    expect(guard?.expression.getText(panel)).toBe('opts.explicit');
    // The diff that was read (later_diff_denied_folders adds two calls that clear it on a failure or a refusal).
    const setDiff = callsOf('setDiff').filter((call) => call.arguments[0]?.getText(panel) === "data.diff ?? ''");
    expect(setDiff).toHaveLength(1);
    expect(callsOf('setDiff').filter((call) => call.arguments[0]?.getText(panel) !== "''")).toHaveLength(1);
    expect(setDiff[0].getStart(panel)).toBeLessThan(bumps[0].getStart(panel));
    expect(enclosing(setDiff[0], ts.isIfStatement)?.getText(panel)).toContain('setCardToken');
  });

  it('the Refresh button and a card\'s Refresh diff are explicit; no other read is', () => {
    const reads = callsOf('fetchDiff').map((call) => [declaredAs(call) ?? 'effect', call.arguments.map((arg) => arg.getText(panel)).join()]);
    expect(reads.filter(([, args]) => args.includes('explicit: true')).map(([where]) => where).sort()).toEqual(['handleRefresh', 'refreshLocalDiff']);
  });

  it('the changes list gets the token', () => {
    const lists = found((node) => ts.isJsxSelfClosingElement(node) && node.tagName.getText(panel) === 'DiffFileList') as ts.JsxSelfClosingElement[];
    expect(lists).toHaveLength(1);
    expect(lists[0].attributes.properties.map((prop) => prop.getText(panel))).toContain('refreshToken={cardToken}');
  });
});

import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { diffAnswerView, diffRefusalKey } from '@/lib/diff-scope-view';

// later_diff_denied_folders: the diff panel and the history read every answer through diffAnswerView, so a non-200 is a read
// failure with Retry (never the old diff), a refusal is the server's reason in words, and a withheld answer says so. The
// tests run in node with no DOM, so these read the components' source.

const sourceOf = (file: string) => {
  const full = path.join(process.cwd(), file);
  return ts.createSourceFile(full, fs.readFileSync(full, 'utf-8'), ts.ScriptTarget.Latest, true);
};
const PANEL = sourceOf('src/components/features/workspace/diff-panel.tsx');
const HISTORY = sourceOf('src/components/features/workspace/diff-history-view.tsx');

const nodes = (source: ts.SourceFile, test: (node: ts.Node) => boolean): ts.Node[] => {
  const out: ts.Node[] = [];
  const walk = (node: ts.Node) => {
    if (test(node)) out.push(node);
    ts.forEachChild(node, walk);
  };
  walk(source);
  return out;
};
const callsOf = (source: ts.SourceFile, name: string) =>
  nodes(source, (node) => ts.isCallExpression(node) && node.expression.getText(source) === name) as ts.CallExpression[];
const enclosingFunction = (source: ts.SourceFile, node: ts.Node): string | undefined => {
  for (let at: ts.Node | undefined = node.parent; at; at = at.parent) {
    if (ts.isVariableDeclaration(at)) return at.name.getText(source);
  }
  return undefined;
};
const text = (node: ts.Node, source: ts.SourceFile) => node.getText(source);

describe('the diff panel', () => {
  it('reads the answer through diffAnswerView, in fetchDiff, with no early return on a non-200', () => {
    const views = callsOf(PANEL, 'diffAnswerView');
    expect(views).toHaveLength(1);
    expect(enclosingFunction(PANEL, views[0])).toBe('view');
    expect(views[0].arguments.map((arg) => text(arg, PANEL))).toEqual(['res.ok', 'data']);
    const fetchDiff = nodes(PANEL, (node) => ts.isVariableDeclaration(node) && node.name.getText(PANEL) === 'fetchDiff');
    expect(fetchDiff).toHaveLength(1);
    expect(text(fetchDiff[0], PANEL)).not.toContain('if (!res.ok) return;');
  });

  it('a failure or a refusal clears the diff: in the branch that is not read, and in the catch', () => {
    const notRead = nodes(PANEL, (node) => ts.isIfStatement(node) && text(node.expression, PANEL) === "view.kind !== 'read'") as ts.IfStatement[];
    expect(notRead).toHaveLength(1);
    expect(text(notRead[0].thenStatement, PANEL)).toContain("setDiff('')");
    const catches = nodes(PANEL, (node) => ts.isCatchClause(node) && enclosingFunction(PANEL, node) === 'fetchDiff') as ts.CatchClause[];
    expect(catches).toHaveLength(1);
    expect(text(catches[0].block, PANEL)).toContain("setAnswer({ kind: 'read-failed' })");
    expect(text(catches[0].block, PANEL)).toContain("setDiff('')");
  });

  it('shows the read failure with Retry, the refusal by its key, and the withheld line', () => {
    const body = PANEL.getFullText();
    expect(body).toContain("answer.kind === 'read-failed' ? (");
    expect(body).toContain("<Button variant=\"outline\" size=\"sm\" onClick={() => fetchDiff()}>{t('fileRetry')}</Button>");
    expect(body).toContain('{t(answer.key)}');
    expect(body).toContain("{answer.withheld && <div className=\"px-3 pt-2 text-[11px] text-muted-foreground\">{t('diffWithheld')}</div>}");
  });
});

describe('the history view', () => {
  it('reads a commit answer through diffAnswerView; a 404 stays not found', () => {
    const views = callsOf(HISTORY, 'diffAnswerView');
    expect(views).toHaveLength(1);
    expect(views[0].arguments.map((arg) => text(arg, HISTORY))).toEqual(['res.ok', 'json']);
    expect(HISTORY.getFullText()).toContain('if (res.status === 404) return');
  });

  it('shows the read failure with a Retry that reads again, the refusal by its key, and the withheld line', () => {
    const body = HISTORY.getFullText();
    expect(body).toContain("onClick={() => setDetailRetry((n) => n + 1)}>{t('fileRetry')}</Button>");
    expect(body).toContain('}, [sessionName, selectedHash, refreshToken, detailRetry]);');
    expect(body).toContain('{t(detailView.key)}');
    expect(body).toContain("{detailView.withheld && <div");
  });
});

describe('the words', () => {
  const KEYS = ['diffRefusedOutside', 'diffRefusedDeniedRepo', 'diffRefusedUnknown', 'diffWithheld', 'diffReadFailed'];
  const locales = fs.readdirSync(path.join(process.cwd(), 'messages'));
  const read = (locale: string) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'messages', locale, 'diff.json'), 'utf-8')) as Record<string, string>;

  it.each(locales)('%s has every key, each with words', (locale) => {
    const messages = read(locale);
    for (const key of KEYS) expect(messages[key]?.trim().length ?? 0).toBeGreaterThan(0);
  });

  // #226 r1 (5): the refusal and the withheld line name both folders the rule denies.
  it.each(['diffRefusedDeniedRepo', 'diffWithheld'])('%s names the state folder and the server\'s home (en)', (key) => {
    expect(read('en')[key]).toMatch(/state folder.*server's home/);
  });

  it('every key the view can give is a message', () => {
    const en = read('en');
    for (const reason of ['outside', 'denied-repo', 'other']) expect(Object.hasOwn(en, diffRefusalKey(reason))).toBe(true);
  });

  it('a non-English locale has its own words, never the token', () => {
    const de = read('de');
    const view = diffAnswerView(true, { refused: 'denied-repo' });
    expect(view.kind === 'refused' && de[view.key]).toBe('Dieses Repository liegt in einem Ordner, den diese Ansicht nicht liest: dem eigenen Statusordner von purplemux oder dem Home-Ordner des Servers, wenn Agenten als eigener Benutzer laufen.');
    expect(de.diffWithheld).not.toBe(read('en').diffWithheld);
  });
});

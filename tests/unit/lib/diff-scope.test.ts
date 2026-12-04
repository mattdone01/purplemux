import { describe, expect, it } from 'vitest';
import { diffScope, scopeHides, type IScopeFolders } from '@/lib/diff-scope';
import { diffAnswerView, diffRefusalKey } from '@/lib/diff-scope-view';

// later_diff_denied_folders: the diff views read a repo under the file view's own rule (#209): the folders the rule denies
// are left out of every diff, and a repo the rule cannot read is refused, with the reason the face maps to words.

const STATE = '/h/u/.purplemux';
const WORKSPACES = '/h/u/.purplemux/workspaces';
const SINGLE: IScopeFolders = { denied: [STATE], allowed: [WORKSPACES] };
const AGENT: IScopeFolders = { denied: [STATE, '/h/u'], allowed: [] };

describe('diffScope', () => {
  it('a repo with no denied folder under its top: one run with no pathspec, nothing withheld', () => {
    expect(diffScope('/w/repo', '/w/repo/sub', SINGLE)).toEqual({ runs: [[]], withheld: false, excluded: [], reread: [], hidden: [], icase: false });
  });

  it('the cwd outside the top (core.worktree elsewhere): refused, outside', () => {
    expect(diffScope('/h/u', '/w/repo', SINGLE)).toEqual({ refused: 'outside' });
    // whole path parts: /w/repo2 is not inside /w/repo
    expect(diffScope('/w/repo', '/w/repo2', SINGLE)).toEqual({ refused: 'outside' });
  });

  it('a home repo: the state folder is left out, and the workspaces folder in it is read in a second run', () => {
    expect(diffScope('/h/u', '/h/u/code', SINGLE)).toEqual({
      runs: [[':(top)', ':(top,literal,exclude).purplemux'], [':(top,literal).purplemux/workspaces']],
      withheld: true,
      excluded: [STATE],
      reread: [WORKSPACES],
      hidden: [':(top,literal).purplemux', ':(top,literal,exclude).purplemux/workspaces'], icase: false,
    });
  });

  it('a repo whose top is the state folder or inside it: refused, denied-repo', () => {
    expect(diffScope(STATE, STATE, SINGLE)).toEqual({ refused: 'denied-repo' });
    expect(diffScope(`${STATE}/logs`, `${STATE}/logs`, SINGLE)).toEqual({ refused: 'denied-repo' });
  });

  it('a repo inside the workspaces folder (single-user): read as the file view reads it', () => {
    expect(diffScope(`${WORKSPACES}/w1`, `${WORKSPACES}/w1`, SINGLE)).toEqual({ runs: [[]], withheld: false, excluded: [], reread: [], hidden: [], icase: false });
  });

  it('with an agent user the server home is denied: a home repo is refused', () => {
    expect(diffScope('/h/u', '/h/u', AGENT)).toEqual({ refused: 'denied-repo' });
    expect(diffScope('/h/u/code', '/h/u/code', AGENT)).toEqual({ refused: 'denied-repo' });
    expect(diffScope('/h', '/h/other', AGENT)).toEqual({
      runs: [[':(top)', ':(top,literal,exclude)u/.purplemux', ':(top,literal,exclude)u']],
      withheld: true,
      excluded: [STATE, '/h/u'],
      reread: [],
      hidden: [':(top,literal)u/.purplemux', ':(top,literal)u'], icase: false,
    });
  });

  it('a folder by its name and by its real path: both are left out, once each', () => {
    const folders: IScopeFolders = { denied: [STATE, '/data/u/.purplemux', STATE], allowed: [] };
    expect(diffScope('/data/u', '/data/u', folders)).toEqual({
      runs: [[':(top)', ':(top,literal,exclude).purplemux']],
      withheld: true,
      excluded: ['/data/u/.purplemux'],
      reread: [],
      hidden: [':(top,literal).purplemux'], icase: false,
    });
  });

  it('a folder name with glob characters is literal', () => {
    const folders: IScopeFolders = { denied: ['/w/r/st*'], allowed: [] };
    expect(diffScope('/w/r', '/w/r', folders)).toMatchObject({ runs: [[':(top)', ':(top,literal,exclude)st*']] });
  });

  it('a denied folder inside an allowed one that is read again stays left out of that run', () => {
    const folders: IScopeFolders = { denied: ['/r/a', '/r/a/b/c'], allowed: ['/r/a/b'] };
    expect(diffScope('/r', '/r', folders)).toMatchObject({
      runs: [[':(top)', ':(top,literal,exclude)a', ':(top,literal,exclude)a/b/c'], [':(top,literal)a/b', ':(top,literal,exclude)a/b/c']],
    });
  });
  it('hidden: the left-out folders as positive pathspecs, less the re-read ones (the history\'s withheld listing)', () => {
    expect(diffScope('/h/u', '/h/u', SINGLE)).toMatchObject({ hidden: [':(top,literal).purplemux', ':(top,literal,exclude).purplemux/workspaces'] });
    expect(diffScope('/h/u', '/h/u', SINGLE, true)).toMatchObject({ hidden: [':(top,literal,icase).purplemux', ':(top,literal,exclude,icase).purplemux/workspaces'] });
    expect(diffScope('/w/r', '/w/r', SINGLE)).toMatchObject({ hidden: [] });
  });

  it('core.ignorecase: the pathspecs carry icase', () => {
    expect(diffScope('/h/u', '/h/u', SINGLE, true)).toMatchObject({
      runs: [[':(top)', ':(top,literal,exclude,icase).purplemux'], [':(top,literal,icase).purplemux/workspaces']],
      icase: true,
    });
  });
});

describe('scopeHides: a path of the repo the diff left out', () => {
  const scope = diffScope('/h/u', '/h/u', SINGLE);
  if ('refused' in scope) throw new Error('read');

  it.each([
    ['/h/u/.purplemux/cli-token', true],
    ['/h/u/.purplemux', true],
    ['/h/u/.purplemux/workspaces/w1/x', false],
    ['/h/u/.purplemuxx/a', false],
    ['/h/u/code/a.ts', false],
  ])('%s: %s', (file, hidden) => {
    expect(scopeHides(scope, file)).toBe(hidden);
  });

  it('core.ignorecase: a path is compared without case', () => {
    const folded = diffScope('/h/u', '/h/u', SINGLE, true);
    if ('refused' in folded) throw new Error('read');
    expect(scopeHides(folded, '/h/u/.PurpleMux/cli-token')).toBe(true);
    expect(scopeHides(folded, '/h/u/.PURPLEMUX/Workspaces/w1/x')).toBe(false);
    expect(scopeHides(scope, '/h/u/.PurpleMux/cli-token')).toBe(false);
  });

  it('a scope that leaves nothing out hides nothing', () => {
    const open = diffScope('/w/r', '/w/r', SINGLE);
    if ('refused' in open) throw new Error('read');
    expect(scopeHides(open, '/w/r/a')).toBe(false);
  });
});

describe('diffRefusalKey: the words of a served refusal', () => {
  it.each([
    ['outside', 'diffRefusedOutside'],
    ['denied-repo', 'diffRefusedDeniedRepo'],
    ['toString', 'diffRefusedUnknown'],
    ['__proto__', 'diffRefusedUnknown'],
    ['other', 'diffRefusedUnknown'],
    [7, 'diffRefusedUnknown'],
  ])('%s -> %s', (reason, key) => {
    expect(diffRefusalKey(reason)).toBe(key);
  });
});

// The face reads a diff answer one way: a non-200 or a body that is not an object is a read failure (Retry), never the old
// diff; a served refusal is its words; otherwise the diff, with the withheld line when the answer says so.
describe('diffAnswerView', () => {
  it.each<[string, boolean, unknown, ReturnType<typeof diffAnswerView>]>([
    ['a 5xx', false, { error: 'Failed to get diff' }, { kind: 'read-failed' }],
    ['a 200 with no body', true, null, { kind: 'read-failed' }],
    ['a 200 with a string body', true, 'x', { kind: 'read-failed' }],
    ['refused outside', true, { isGitRepo: true, refused: 'outside', diff: '' }, { kind: 'refused', key: 'diffRefusedOutside' }],
    ['refused, an unknown reason', true, { isGitRepo: true, refused: 'later', diff: '' }, { kind: 'refused', key: 'diffRefusedUnknown' }],
    ['a diff with files withheld', true, { isGitRepo: true, diff: 'd', withheld: true }, { kind: 'read', withheld: true }],
    ['a diff with none withheld', true, { isGitRepo: true, diff: 'd', withheld: false }, { kind: 'read', withheld: false }],
    ['an older server (no field)', true, { isGitRepo: true, diff: 'd' }, { kind: 'read', withheld: false }],
    ['withheld that is not true', true, { isGitRepo: true, diff: 'd', withheld: 'yes' }, { kind: 'read', withheld: false }],
    ['not a git repo', true, { isGitRepo: false, diff: '', hash: '' }, { kind: 'read', withheld: false }],
  ])('%s', (_name, ok, body, view) => {
    expect(diffAnswerView(ok, body)).toEqual(view);
  });

  it('a refusal field from the prototype is no refusal', () => {
    const body = Object.create({ refused: 'outside' }) as object;
    expect(diffAnswerView(true, body)).toEqual({ kind: 'read', withheld: false });
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  confine,
  confineReal,
  confinementReason,
  isPathConfinementError,
  isSafeSegment,
  openConfined,
  PathConfinementError,
  readFileConfined,
} from '@/lib/confine';

let scratch = '';
let root = '';
let outside = '';

beforeEach(() => {
  scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-confine-')));
  root = path.join(scratch, 'root');
  outside = path.join(scratch, 'outside');
  fs.mkdirSync(path.join(root, 'ws-a'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(root, 'ws-a', 'layout.json'), '{"ok":true}');
  fs.writeFileSync(path.join(outside, 'secret.json'), 'not for requests');
});

afterEach(() => fs.rmSync(scratch, { recursive: true, force: true }));

const refusal = (fn: () => unknown): string | null => {
  try {
    fn();
    return null;
  } catch (error) {
    if (!isPathConfinementError(error)) throw error;
    return error.reason;
  }
};

const asyncRefusal = async (fn: () => Promise<unknown>): Promise<string | null> => {
  try {
    await fn();
    return null;
  } catch (error) {
    if (!isPathConfinementError(error)) throw error;
    return error.reason;
  }
};

describe('confine', () => {
  it('joins relative parts under the root', () => {
    expect(confine(root, 'ws-a', 'layout.json')).toBe(path.join(root, 'ws-a', 'layout.json'));
    expect(confine(root, 'ws-a/layout.json')).toBe(path.join(root, 'ws-a', 'layout.json'));
    expect(confine(`${root}/`, 'ws-a')).toBe(path.join(root, 'ws-a'));
    expect(confine(root, '%2e%2e')).toBe(path.join(root, '%2e%2e'));
    expect(confine(root, '..foo', 'a..b')).toBe(path.join(root, '..foo', 'a..b'));
  });

  it.each([
    ['a parent segment', ['..']],
    ['a parent segment inside a part', ['ws-a/../../outside']],
    ['a decoded %2e%2e%2f', [decodeURIComponent('%2e%2e%2f') + 'outside']],
    ['a backslash parent segment', ['..\\outside']],
    ['a dot segment', ['.']],
  ])('refuses %s', (_name, parts) => {
    expect(refusal(() => confine(root, ...parts))).toBe('dot-segment');
  });

  it('refuses absolute parts, NUL, empty and non-string parts, and the root itself', () => {
    expect(refusal(() => confine(root, '/etc/passwd'))).toBe('absolute');
    expect(refusal(() => confine(root, 'C:\\Windows'))).toBe('absolute');
    expect(refusal(() => confine(root, 'layout.json\0.png'))).toBe('nul');
    expect(refusal(() => confine(root, ''))).toBe('empty');
    expect(refusal(() => confine(root))).toBe('empty');
    expect(refusal(() => confine(root, ['ws-a']))).toBe('not-a-string');
    expect(refusal(() => confine(root, undefined))).toBe('not-a-string');
    expect(refusal(() => confine(root, 'a//'))).toBeNull();
  });

  it('carries a code that survives a second module graph', () => {
    const error = new PathConfinementError('nul', root);
    expect(isPathConfinementError(error)).toBe(true);
    expect(isPathConfinementError({ code: 'path-outside-root' })).toBe(true);
    expect(isPathConfinementError(new Error('x'))).toBe(false);
    expect(error.message).not.toContain(root);
  });
});

describe('isSafeSegment', () => {
  it.each([
    ['ws-MMKl07', true], ['tab-abc', true], ['3f2a-uuid', true], ['a..b', true],
    ['..', false], ['.', false], ['', false], ['a/b', false], ['a\\b', false], ['a\0', false], [42, false], ['x'.repeat(256), false],
  ])('%s → %s', (value, safe) => {
    expect(isSafeSegment(value)).toBe(safe);
  });
});

describe('confineReal', () => {
  it('accepts a file and a missing file under the root', async () => {
    expect(await confineReal(root, 'ws-a', 'layout.json')).toBe(path.join(root, 'ws-a', 'layout.json'));
    expect(await confineReal(root, 'ws-new', 'deep', 'file.json')).toBe(path.join(root, 'ws-new', 'deep', 'file.json'));
  });

  it('refuses a symlink, or a symlinked parent, that leads out of the root', async () => {
    fs.symlinkSync(path.join(outside, 'secret.json'), path.join(root, 'ws-a', 'link.json'));
    fs.symlinkSync(outside, path.join(root, 'ws-out'));
    expect(await asyncRefusal(() => confineReal(root, 'ws-a', 'link.json'))).toBe('symlink-escape');
    expect(await asyncRefusal(() => confineReal(root, 'ws-out', 'secret.json'))).toBe('symlink-escape');
    expect(await asyncRefusal(() => confineReal(root, 'ws-out', 'new.json'))).toBe('symlink-escape');
  });

  it('accepts a symlink that stays inside the root, and a root that is itself a symlink', async () => {
    fs.symlinkSync(path.join(root, 'ws-a'), path.join(root, 'ws-alias'));
    expect(await confineReal(root, 'ws-alias', 'layout.json')).toBe(path.join(root, 'ws-alias', 'layout.json'));
    const linkedRoot = path.join(scratch, 'root-link');
    fs.symlinkSync(root, linkedRoot);
    expect(await confineReal(linkedRoot, 'ws-a', 'layout.json')).toBe(path.join(linkedRoot, 'ws-a', 'layout.json'));
  });

  it('keeps the lexical refusals', async () => {
    expect(await asyncRefusal(() => confineReal(root, '../outside/secret.json'))).toBe('dot-segment');
  });
});

describe('openConfined and readFileConfined', () => {
  it('reads a file under the root', async () => {
    expect((await readFileConfined(root, 'ws-a', 'layout.json')).toString()).toBe('{"ok":true}');
  });

  it('refuses to follow a symlink in the last component, even one that points inside the root', async () => {
    fs.symlinkSync(path.join(root, 'ws-a', 'layout.json'), path.join(root, 'ws-a', 'inner-link.json'));
    expect(await asyncRefusal(() => openConfined(root, 'ws-a', 'inner-link.json'))).toBe('symlink-escape');
  });

  it('passes a missing file through as ENOENT', async () => {
    await expect(readFileConfined(root, 'ws-a', 'missing.json')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('confinementReason', () => {
  it('reads the reason of a local refusal, and of one a runner sent (only its code and message)', () => {
    expect(confinementReason(new PathConfinementError('not-a-file', '/r'))).toBe('not-a-file');
    const sent = Object.assign(new Error('path refused: symlink-escape'), { code: 'path-outside-root' });
    expect(confinementReason(sent)).toBe('symlink-escape');
  });

  it('is null for another error, and for a refusal that names no known reason', () => {
    expect(confinementReason(Object.assign(new Error('EACCES'), { code: 'EACCES' }))).toBeNull();
    expect(confinementReason(Object.assign(new Error('path refused: made-up'), { code: 'path-outside-root' }))).toBeNull();
    expect(confinementReason(Object.assign(new Error('refused'), { code: 'path-outside-root' }))).toBeNull();
    expect(confinementReason(null)).toBeNull();
  });
});

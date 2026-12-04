import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const home = vi.hoisted(() => ({ value: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => home.value }, homedir: () => home.value };
});

const file = () => path.join(home.value, '.purplemux', 'workspace-deletions.json');

describe('workspace deletion records (G3 r1 #2)', () => {
  beforeEach(async () => {
    home.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-deletions-'));
  });
  afterEach(async () => {
    await fs.rm(home.value, { recursive: true, force: true });
  });

  it('absent file: no recorded delete', async () => {
    const { readWorkspaceDeletionsStrict } = await import('@/lib/workspace-deletions');
    expect(await readWorkspaceDeletionsStrict()).toEqual([]);
  });

  it('records each delete once, newest last, owner-only', async () => {
    const { readWorkspaceDeletionsStrict, recordWorkspaceDeletion } = await import('@/lib/workspace-deletions');
    await recordWorkspaceDeletion({ id: 'ws-lxdAlh', name: 'Beta-Data', deletedAt: 1 });
    await recordWorkspaceDeletion({ id: 'ws-rqnXFk', name: 'Dev-check team', deletedAt: 2 });
    await recordWorkspaceDeletion({ id: 'ws-lxdAlh', name: 'Beta-Data', deletedAt: 3 });
    expect(await readWorkspaceDeletionsStrict()).toEqual([
      { id: 'ws-rqnXFk', name: 'Dev-check team', deletedAt: 2 },
      { id: 'ws-lxdAlh', name: 'Beta-Data', deletedAt: 3 },
    ]);
    expect((await fs.stat(file())).mode & 0o777).toBe(0o600);
  });

  it('keeps the dialog\'s confirmation on a record, and refuses a file whose confirmation is not true (R2b r2 #1)', async () => {
    const { readWorkspaceDeletionsStrict, recordWorkspaceDeletion } = await import('@/lib/workspace-deletions');
    await recordWorkspaceDeletion({ id: 'ws-conf', name: 'Confirmed', deletedAt: 1, recordedBy: 'delete', closeMissionWork: true });
    await recordWorkspaceDeletion({ id: 'ws-impl', name: 'Implicit', deletedAt: 2, recordedBy: 'delete' });
    expect(await readWorkspaceDeletionsStrict()).toEqual([
      { id: 'ws-conf', name: 'Confirmed', deletedAt: 1, recordedBy: 'delete', closeMissionWork: true },
      { id: 'ws-impl', name: 'Implicit', deletedAt: 2, recordedBy: 'delete' },
    ]);
    for (const value of [false, 'true', 1]) {
      await fs.writeFile(file(), JSON.stringify({ deletions: [{ id: 'ws-x', name: 'x', deletedAt: 1, recordedBy: 'delete', closeMissionWork: value }] }));
      await expect(readWorkspaceDeletionsStrict()).rejects.toThrow('closeMissionWork?: true');
    }
  });

  it('keeps the newest WORKSPACE_DELETIONS_MAX records', async () => {
    const { WORKSPACE_DELETIONS_MAX, readWorkspaceDeletionsStrict, recordWorkspaceDeletion } = await import('@/lib/workspace-deletions');
    await fs.mkdir(path.dirname(file()), { recursive: true });
    const old = Array.from({ length: WORKSPACE_DELETIONS_MAX }, (_, i) => ({ id: `ws-old${i}`, name: 'x', deletedAt: i }));
    await fs.writeFile(file(), JSON.stringify({ deletions: old }));
    await recordWorkspaceDeletion({ id: 'ws-new', name: 'n', deletedAt: 9_999 });
    const list = await readWorkspaceDeletionsStrict();
    expect(list).toHaveLength(WORKSPACE_DELETIONS_MAX);
    expect(list[0].id).toBe('ws-old1');
    expect(list.at(-1)?.id).toBe('ws-new');
  });

  it('a malformed file throws and is never rewritten', async () => {
    const { readWorkspaceDeletionsStrict, recordWorkspaceDeletion } = await import('@/lib/workspace-deletions');
    await fs.mkdir(path.dirname(file()), { recursive: true });
    for (const bad of ['{ not json', '{"deletions": [{"id": "not-a-ws", "name": "x", "deletedAt": 1}]}', '{}']) {
      await fs.writeFile(file(), bad);
      await expect(readWorkspaceDeletionsStrict()).rejects.toThrow(file());
      await expect(recordWorkspaceDeletion({ id: 'ws-a', name: 'a', deletedAt: 1 })).rejects.toThrow();
      expect(await fs.readFile(file(), 'utf-8')).toBe(bad);
    }
  });
});

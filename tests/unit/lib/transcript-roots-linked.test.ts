import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

// #147 review r1 (4): a Codex hook names its transcript by the real path through a linked ~/.codex, and the status
// manager takes it so (S10 review r1 F7). The transcript checks take a fixed root's real path too, so the tab's status
// does not blank; the rule still judges the opened file's real path against the root's real path.

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});

const base = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-linked-root-')));
fx.home = path.join(base, 'home');

const { isAllowedJsonlPath, isAllowedJsonlPathReal, isCodexJsonlPath, transcriptSource } = await import('@/lib/path-validation');
const { getProviderByPanelType } = await import('@/lib/providers');

const record = (payload: unknown) => `${JSON.stringify({ timestamp: '2026-12-04T07:37:02.000Z', type: 'event_msg', payload })}\n`;
const CONTENT = record({ type: 'user_message', message: 'implement it' })
  + record({ type: 'agent_message', message: 'Codex finished the task.' })
  + record({ type: 'task_complete' });

let realCodex: string;
let realPath: string;
let lexicalPath: string;
let n = 0;

beforeEach(async () => {
  n += 1;
  await fs.rm(fx.home, { recursive: true, force: true });
  await fs.mkdir(fx.home, { recursive: true });
  // ~/.codex is a link to a folder outside the home, as on a host that keeps the Codex state on another disk
  realCodex = path.join(base, `codex-real-${n}`);
  const day = path.join('sessions', '2026', '12', '04');
  await fs.mkdir(path.join(realCodex, day), { recursive: true });
  await fs.symlink(realCodex, path.join(fx.home, '.codex'));
  realPath = path.join(realCodex, day, 'rollout-a.jsonl');
  lexicalPath = path.join(fx.home, '.codex', day, 'rollout-a.jsonl');
  await fs.writeFile(realPath, CONTENT);
});

afterAll(() => fsSync.rmSync(base, { recursive: true, force: true }));

describe('a transcript named by its real path through a linked root (#147 review r1 (4))', () => {
  it('passes the transcript checks by the real path as by the linked path', async () => {
    for (const named of [realPath, lexicalPath]) {
      expect(isAllowedJsonlPath(named), named).toBe(true);
      expect(isCodexJsonlPath(named), named).toBe(true);
      expect(await isAllowedJsonlPathReal(named), named).toBe(true);
      expect((await transcriptSource(named).range(0)).data.toString()).toBe(CONTENT);
    }
  });

  it('the Codex runtime snapshot of the real path is the snapshot of the linked path: a working tab does not blank', async () => {
    const provider = getProviderByPanelType('codex-cli');
    if (!provider) throw new Error('no codex provider');
    const byLink = await provider.readRuntimeSnapshot(lexicalPath);
    expect(byLink.lastAssistantSnippet).toBe('Codex finished the task.');
    expect(await provider.readRuntimeSnapshot(realPath)).toEqual(byLink);
  });

  it('still refuses a path below neither the root nor its real path, and a link out of the real root', async () => {
    const elsewhere = path.join(base, `elsewhere-${n}`, 'sessions', 'x.jsonl');
    await fs.mkdir(path.dirname(elsewhere), { recursive: true });
    await fs.writeFile(elsewhere, CONTENT);
    expect(isAllowedJsonlPath(elsewhere)).toBe(false);
    await expect(transcriptSource(elsewhere).range(0)).rejects.toMatchObject({ name: 'PathConfinementError' });
    // a folder inside the real root that links out of it: the opened file's real path is judged
    await fs.symlink(path.dirname(elsewhere), path.join(realCodex, 'sessions', 'out'));
    const through = path.join(realCodex, 'sessions', 'out', 'x.jsonl');
    expect(isAllowedJsonlPath(through)).toBe(true);
    expect(await isAllowedJsonlPathReal(through)).toBe(false);
    await expect(transcriptSource(through).range(0)).rejects.toMatchObject({ name: 'PathConfinementError' });
  });

  it('a root that is not a link adds nothing: its real path is the path itself', async () => {
    await fs.rm(path.join(fx.home, '.codex'));
    await fs.mkdir(path.join(fx.home, '.codex', 'sessions'), { recursive: true });
    expect(isAllowedJsonlPath(realPath)).toBe(false);
    expect(isAllowedJsonlPath(path.join(fx.home, '.codex', 'sessions', 'b.jsonl'))).toBe(true);
  });
});

import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #147 review r1 (4): a Codex hook names its transcript by the real path through a linked ~/.codex, and the status
// manager takes it so (S10 review r1 F7). The transcript checks take a fixed root's real path too, so the tab's status
// does not blank; the rule still judges the opened file's real path against the root's real path. Since S5b2-2d part
// 7c-2 the root's real path is the one the agent side resolved (transcript-root-reals.ts): the boot fills it, and a
// transcript check that finds no rule asks again.

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});

const base = fsSync.realpathSync(fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-linked-root-')));
fx.home = path.join(base, 'home');

const { fillTranscriptRootReals, isAllowedJsonlPath, isAllowedJsonlPathReal, isCodexJsonlPath, transcriptReadRule, transcriptSource } =
  await import('@/lib/path-validation');
const { readBackgroundLedger } = await import('@/lib/providers/claude/background-ledger');
const { resetRootReals } = await import('@/lib/transcript-root-reals');
const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { LOCAL_AGENT_FILES } = await import('@/lib/agent-side/local-files');

/** The local side, whose realpath goes through `realpath` (to count calls, or to refuse a path). */
const sideWithRealpath = (realpath: (file: string) => Promise<string>) =>
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: Object.assign(Object.create(LOCAL_AGENT_FILES), { realpath }) });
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
  resetRootReals();
  await fillTranscriptRootReals();
});

afterEach(() => setAgentSide(LOCAL_AGENT_SIDE));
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
    await fillTranscriptRootReals();
    expect(isAllowedJsonlPath(realPath)).toBe(false);
    expect(isAllowedJsonlPath(path.join(fx.home, '.codex', 'sessions', 'b.jsonl'))).toBe(true);
  });

  it('the rule\'s root stays the words root when the path is named by the root\'s real path (T1)', () => {
    const words = path.join(fx.home, '.codex', 'sessions');
    expect(transcriptReadRule(realPath)?.root).toBe(words);
    expect(transcriptReadRule(lexicalPath)?.root).toBe(words);
  });

  it('a link moved after the fill is refused: the agent side judges the read against the root\'s real path now (T2)', async () => {
    const moved = path.join(base, `codex-moved-${n}`);
    await fs.mkdir(path.join(moved, 'sessions'), { recursive: true });
    await fs.rm(path.join(fx.home, '.codex'));
    await fs.symlink(moved, path.join(fx.home, '.codex'));
    // the entry still names the old real path, so the path keeps a rule; no read under it is served
    expect(isAllowedJsonlPath(realPath)).toBe(true);
    await expect(transcriptSource(realPath).range(0)).rejects.toMatchObject({ name: 'PathConfinementError' });
    expect(await isAllowedJsonlPathReal(realPath)).toBe(false);
  });

  it('a root whose real path is not known yet: the real path has no rule, and every read of it is refused, never empty (T3)', async () => {
    resetRootReals();
    expect(isAllowedJsonlPath(realPath)).toBe(false);
    expect(isCodexJsonlPath(realPath)).toBe(false);
    expect(transcriptReadRule(realPath)).toBeNull();
    await expect(transcriptSource(realPath).range(0)).rejects.toMatchObject({ name: 'PathConfinementError' });
    await expect(readBackgroundLedger(realPath)).rejects.toMatchObject({ name: 'PathConfinementError', reason: 'outside-root' });
    // the words path needs no real path
    expect((await transcriptSource(lexicalPath).range(0)).data.toString()).toBe(CONTENT);
  });

  it('a ledger read whose rule is gone after its main file was read refuses its subagents, never "no subagents" (T3)', async () => {
    // ~/.claude is a link too; the session's main file reads through the source cached by the first read
    const realClaude = path.join(base, `claude-real-${n}`);
    const session = path.join(realClaude, 'projects', 'p', 'session.jsonl');
    await fs.mkdir(path.join(realClaude, 'projects', 'p', 'session', 'subagents'), { recursive: true });
    await fs.writeFile(session, '');
    await fs.writeFile(path.join(realClaude, 'projects', 'p', 'session', 'subagents', 'agent-a.jsonl'), '');
    await fs.symlink(realClaude, path.join(fx.home, '.claude'));
    await fillTranscriptRootReals();
    await expect(readBackgroundLedger(session)).resolves.toBeDefined();
    resetRootReals();
    await expect(readBackgroundLedger(session)).rejects.toMatchObject({ name: 'PathConfinementError', reason: 'outside-root' });
  });

  it('a remote tab\'s copy is judged with the server\'s own real paths: the agents\' user cannot enter the server\'s state (#210 r1 (1))', async () => {
    const state = path.join(fx.home, '.purplemux');
    const copy = path.join(state, 'remote-transcripts', 'tab-a', 'sess.jsonl');
    await fs.mkdir(path.dirname(copy), { recursive: true });
    await fs.writeFile(copy, '{"a":1}\n');
    const notYet = path.join(state, 'remote-transcripts', 'tab-b', 'sess.jsonl');
    sideWithRealpath((p) => (p === state || p.startsWith(state + path.sep)
      ? Promise.reject(Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' }))
      : LOCAL_AGENT_FILES.realpath(p)));
    expect((await transcriptSource(copy).range(0)).data.toString()).toBe('{"a":1}\n');
    expect(await isAllowedJsonlPathReal(copy)).toBe(true);
    expect(await isAllowedJsonlPathReal(notYet)).toBe(true);
    // a link out of the copies folder is still refused, by the server's own real paths
    await fs.symlink(path.dirname(realPath), path.join(state, 'remote-transcripts', 'out'));
    expect(await isAllowedJsonlPathReal(path.join(state, 'remote-transcripts', 'out', 'rollout-a.jsonl'))).toBe(false);
  });

  it('a remote copy keeps the remote rule when an agent root is linked over the copies folder (#210 r2 (1))', async () => {
    const state = path.join(fx.home, '.purplemux');
    const copies = path.join(state, 'remote-transcripts');
    const copy = path.join(copies, 'tab-a', 'sess.jsonl');
    await fs.mkdir(path.dirname(copy), { recursive: true });
    await fs.writeFile(copy, '{"a":1}\n');
    // ~/.claude/projects is a link to the copies folder: its real path, once known, holds every copy
    await fs.mkdir(path.join(fx.home, '.claude'), { recursive: true });
    await fs.symlink(copies, path.join(fx.home, '.claude', 'projects'));
    await fillTranscriptRootReals();
    expect(transcriptReadRule(copy)?.root).toBe(copies);
    sideWithRealpath((p) => (p === state || p.startsWith(state + path.sep)
      ? Promise.reject(Object.assign(new Error(`EACCES: ${p}`), { code: 'EACCES' }))
      : LOCAL_AGENT_FILES.realpath(p)));
    expect(await isAllowedJsonlPathReal(copy)).toBe(true);
    expect((await transcriptSource(copy).range(0)).data.toString()).toBe('{"a":1}\n');
  });

  it('an agent path is never judged by the server\'s files', async () => {
    const asked: string[] = [];
    sideWithRealpath((p) => {
      asked.push(p);
      return fs.realpath(p);
    });
    const server = vi.spyOn(LOCAL_AGENT_FILES, 'realpath');
    try {
      const notYet = path.join(fx.home, '.codex', 'sessions', '2026', '12', '05', 'rollout-c.jsonl');
      for (const named of [realPath, lexicalPath, notYet]) expect(await isAllowedJsonlPathReal(named), named).toBe(true);
      expect(server).not.toHaveBeenCalled();
      expect(asked).toContain(realPath);
    } finally {
      server.mockRestore();
    }
  });

  it('a file not written yet is resolved through its folders up to the rule\'s root, never above it (#210 r1 (7))', async () => {
    await fs.rm(path.join(fx.home, '.codex'));
    const asked: string[] = [];
    sideWithRealpath((p) => {
      asked.push(p);
      return LOCAL_AGENT_FILES.realpath(p);
    });
    const deep = path.join(fx.home, '.codex', 'sessions', '2026', '12', '04', 'rollout-b.jsonl');
    expect(await isAllowedJsonlPathReal(deep)).toBe(false);
    const root = path.join(fx.home, '.codex', 'sessions');
    expect(asked.filter((p) => p.startsWith(fx.home + path.sep) && !p.startsWith(path.join(fx.home, '.purplemux')))
      .filter((p) => p !== root && !p.startsWith(root + path.sep))).toEqual([]);
    expect(asked).not.toContain(fx.home);
    expect(asked).not.toContain(path.parse(fx.home).root);
    expect(asked).toContain(root);
  });

  it('a transcript check that finds no rule asks the agent side again, once, and then serves the real path', async () => {
    resetRootReals();
    expect(await isAllowedJsonlPathReal(realPath)).toBe(true);
    expect(isAllowedJsonlPath(realPath)).toBe(true);
    expect((await transcriptSource(realPath).range(0)).data.toString()).toBe(CONTENT);
  });

  it('a path below no root, or no transcript name, stays refused after the agent side is asked again', async () => {
    const elsewhere = path.join(base, `elsewhere-again-${n}`, 'x.jsonl');
    expect(await isAllowedJsonlPathReal(elsewhere)).toBe(false);
    expect(await isAllowedJsonlPathReal(`${realPath}\u0000`)).toBe(false);
    expect(await isAllowedJsonlPathReal(path.join(realCodex, 'sessions', 'notes.txt'))).toBe(false);
  });
});

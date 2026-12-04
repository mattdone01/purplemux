import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { AGENT_FILE_REPLACED, type IAgentFiles } from '@/lib/agent-side/types';
import { PathConfinementError } from '@/lib/confine';
import { readEntriesBefore, readTailEntries } from '@/lib/session-parser';
import { readCodexEntriesBefore, readTailCodexEntries } from '@/lib/session-parser-codex';
import { readGrokEntriesBefore, readTailGrokEntries } from '@/lib/session-parser-grok';
import { transcriptSourceWith, type ITranscriptSource } from '@/lib/transcript-source';

// later_timeline_empty_on_error (GATES, from #172 r1 Q3): a transcript read that fails for a reason other than a
// refusal or a file not written yet is an unknown read, never an empty transcript. The source keeps the failed read's
// code, as it keeps a refusal, so each caller can serve an error with Retry. The readers still answer empty.

let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-failure-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const errno = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

/** The local tail, except that the tails listed in [faults] (by call number, from 0) reject with that error. */
const faulty = (faults: Record<number, Error>) => {
  let call = 0;
  const files = {
    tail: (file: string, request: Parameters<IAgentFiles['tail']>[1]) => {
      const fault = faults[call];
      call += 1;
      return fault ? Promise.reject(fault) : LOCAL_AGENT_FILES.tail(file, request);
    },
  } as IAgentFiles;
  return () => files;
};

const put = async (name: string, data: string): Promise<string> => {
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return file;
};

const LINE = `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-04T00:00:00Z', message: { role: 'user', content: 'hi' } })}\n`;

describe('the source keeps the code of a failed read (failure)', () => {
  it.each(['ERUNNERDOWN', 'ERUNNERLOST', 'ETIMEDOUT', 'EAGAIN', 'EACCES', 'EIO'])('%s is a failure, not a refusal', async (code) => {
    const file = await put('a.jsonl', LINE);
    const source = transcriptSourceWith(file, { root: dir }, faulty({ 0: errno(code) }));
    expect(source.failure).toBeNull();
    await expect(source.size()).rejects.toMatchObject({ code });
    expect(source.failure).toBe(code);
    expect(source.refused).toBe(false);
  });

  it('an error with no code is a failure named by failureCode\'s neutral code', async () => {
    const file = await put('a.jsonl', LINE);
    const source = transcriptSourceWith(file, { root: dir }, faulty({ 0: new Error('socket hang up') }));
    await expect(source.size()).rejects.toThrow('socket hang up');
    expect(source.failure).toBe('unreadable');
  });

  it('an absent file (isAbsentRead: ENOENT or ENOTDIR, no pin) is neither: the transcript is empty', async () => {
    const source = transcriptSourceWith(path.join(dir, 'none.jsonl'), { root: dir }, () => LOCAL_AGENT_FILES);
    await expect(source.size()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(source.failure).toBeNull();
    expect(source.refused).toBe(false);
    const file = await put('a.jsonl', LINE);
    const underFile = transcriptSourceWith(path.join(file, 'b.jsonl'), { root: dir }, () => LOCAL_AGENT_FILES);
    await expect(underFile.size()).rejects.toMatchObject({ code: 'ENOTDIR' });
    expect([underFile.failure, underFile.refused]).toEqual([null, false]);
  });

  it('a refusal is a refusal, not a failure: another file, a pinned file gone, a path outside the rule', async () => {
    const file = await put('a.jsonl', LINE);
    for (const fault of [errno(AGENT_FILE_REPLACED), new PathConfinementError('outside-root', dir)]) {
      const source = transcriptSourceWith(file, { root: dir }, faulty({ 0: fault }));
      await expect(source.size()).rejects.toBeDefined();
      expect([source.refused, source.failure]).toEqual([true, null]);
    }
    for (const code of ['ENOENT', 'ENOTDIR']) {
      // a pinned file the path no longer opens: gone, or a folder on the path is now a file (#176 r1 (4))
      const pinned = transcriptSourceWith(file, { root: dir }, faulty({ 1: errno(code) }));
      await pinned.size();
      await expect(pinned.size()).rejects.toMatchObject({ code });
      expect([pinned.refused, pinned.failure], code).toEqual([true, null]);
    }
  });

  it('the next tail that reads clears it; repin clears it; a fork starts with none', async () => {
    const file = await put('a.jsonl', LINE);
    const source = transcriptSourceWith(file, { root: dir }, faulty({ 0: errno('ETIMEDOUT'), 2: errno('ERUNNERLOST') }));
    await expect(source.size()).rejects.toBeDefined();
    expect(source.fork().failure).toBeNull();
    expect(await source.size()).toBe(LINE.length);
    expect(source.failure).toBeNull();
    await expect(source.size()).rejects.toBeDefined();
    expect(source.failure).toBe('ERUNNERLOST');
    source.repin();
    expect(source.failure).toBeNull();
  });
});

describe('every timeline reader answers a failed read as empty and leaves the failure on its source', () => {
  type TRead = (source: ITranscriptSource) => Promise<{ entries: unknown[] }>;
  const readers: Array<[string, string, TRead]> = [
    ['readTailEntries', 'a.jsonl', (source) => readTailEntries(source, 50)],
    ['readEntriesBefore', 'a.jsonl', (source) => readEntriesBefore(source, LINE.length, 50)],
    ['readTailCodexEntries', 'rollout-2026-12-04T00-00-00-0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl', (source) => readTailCodexEntries(source, 50)],
    ['readCodexEntriesBefore', 'rollout-2026-12-04T00-00-00-0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl', (source) => readCodexEntriesBefore(source, LINE.length, 50)],
    ['readTailGrokEntries', 'grok.jsonl', (source) => readTailGrokEntries(source, 50)],
    ['readGrokEntriesBefore', 'grok.jsonl', (source) => readGrokEntriesBefore(source, 1, 50)],
  ];

  it.each(readers)('%s', async (_name, name, read) => {
    const file = await put(name, LINE);
    const source = transcriptSourceWith(file, { root: dir }, faulty({ 0: errno('ERUNNERDOWN') }));
    expect((await read(source)).entries).toEqual([]);
    expect(source.failure).toBe('ERUNNERDOWN');
    const absent = transcriptSourceWith(path.join(dir, `none-${name}`), { root: dir }, () => LOCAL_AGENT_FILES);
    expect((await read(absent)).entries).toEqual([]);
    expect(absent.failure).toBeNull();
  });
});

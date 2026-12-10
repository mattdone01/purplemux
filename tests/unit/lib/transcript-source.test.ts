import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { AGENT_TAIL_MAX_BYTES, type IAgentFiles, type IAgentTail, type IAgentTailRequest } from '@/lib/agent-side/types';
import { parseIncremental } from '@/lib/session-parser';
import {
  REWRITE_CHECK_BYTES, refusedTranscriptSource, transcriptLines, transcriptSourceWith,
} from '@/lib/transcript-source';
import { sourceOf } from './transcript-source-helper';

// S5b2-2a: one transcript, read only through the agent side's tail (the consult ruling on the ticket). The lead's two
// cases are pinned here: a file that grows between the stat and the read, and a file truncated and written again
// under the same inode.

let dir: string;

beforeEach(async () => {
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'transcript-source-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

const put = async (name: string, data: string | Buffer): Promise<string> => {
  const file = path.join(dir, name);
  await fs.writeFile(file, data);
  return file;
};

/** The local tail, with each request recorded. */
const recorded = () => {
  const calls: IAgentTailRequest[] = [];
  const files = { tail: (file: string, request: IAgentTailRequest) => { calls.push(request); return LOCAL_AGENT_FILES.tail(file, request); } } as IAgentFiles;
  return { calls, files: () => files };
};

describe('the source reads in bounded tails of one pinned file', () => {
  it('range reads a file larger than one tail, in tails of at most AGENT_TAIL_MAX_BYTES, every one pinned', async () => {
    const bytes = Buffer.alloc(AGENT_TAIL_MAX_BYTES * 2 + 100);
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = i % 251;
    const file = await put('big.jsonl', bytes);
    const { calls, files } = recorded();
    const source = transcriptSourceWith(file, { root: dir }, files);
    const { data, size } = await source.range(0);
    expect(size).toBe(bytes.length);
    expect(data.equals(bytes)).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls.every((call) => call.maxBytes <= AGENT_TAIL_MAX_BYTES)).toBe(true);
    expect(calls[0].expect).toBeUndefined();
    expect(calls.slice(1).every((call) => call.expect !== undefined && call.expect.ino === source.pin?.ino)).toBe(true);
  });

  it('range stops at `to`, at the size the first tail saw, and gives fewer bytes when the file shrinks', async () => {
    const file = await put('a.jsonl', '0123456789');
    const source = sourceOf(file);
    expect((await source.range(2, 6)).data.toString()).toBe('2345');
    expect((await source.range(8, 100)).data.toString()).toBe('89');
    await fs.truncate(file, 4);
    expect(await source.range(0)).toMatchObject({ size: 4 });
    expect((await source.range(6)).data).toHaveLength(0);
  });

  it('a pinned source refuses another file in place, and a file gone from the path, and says so', async () => {
    const file = await put('a.jsonl', 'one');
    const source = sourceOf(file);
    await source.size();
    expect(source.refused).toBe(false);
    await fs.rename(file, `${file}.old`);
    await expect(source.size()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(source.refused).toBe(true);
    await put('a.jsonl', 'two');
    source.repin();
    expect(source.refused).toBe(false);
    expect((await source.range(0)).data.toString()).toBe('two');
    await fs.rename(file, `${file}.two`);
    await put('a.jsonl', 'three');
    await expect(source.range(0)).rejects.toMatchObject({ code: 'agent-file-replaced' });
    expect(source.refused).toBe(true);
  });

  it('an unpinned source answers a missing file with ENOENT and is not refused', async () => {
    const source = sourceOf(path.join(dir, 'none.jsonl'));
    await expect(source.size()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(source.refused).toBe(false);
  });

  it('adopt takes a pin only when there is none, and says whether it is the source pin', async () => {
    const file = await put('a.jsonl', 'x');
    const other = await put('b.jsonl', 'y');
    const pinOf = async (f: string) => (await LOCAL_AGENT_FILES.tail(f, { offset: 0, maxBytes: 0, rule: { root: dir } })).pin;
    const source = sourceOf(file);
    expect(source.adopt(await pinOf(file))).toBe(true);
    expect(source.adopt(await pinOf(other))).toBe(false);
    expect(source.pin).toEqual(await pinOf(file));
  });

  it('a source for a path with no rule refuses every read', async () => {
    const source = refusedTranscriptSource('/etc/passwd', 'transcript roots');
    await expect(source.range(0)).rejects.toMatchObject({ name: 'PathConfinementError' });
    expect(source.refused).toBe(true);
  });
});

describe('the lead\'s case 1: a file that grows between the stat and the read', () => {
  /** A tail that answers as if the file grew after its fstat: the size it states is past the bytes it gives. */
  const growing = (file: string, extra: number) => ({
    tail: async (f: string, request: IAgentTailRequest): Promise<IAgentTail> => {
      const real = await LOCAL_AGENT_FILES.tail(f, request);
      return { ...real, size: real.size + extra };
    },
  }) as IAgentFiles;

  it('the incremental reader stores the end of the bytes it read, never the size it saw', async () => {
    const file = await put('a.jsonl', `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-04T00:00:00Z', message: { role: 'user', content: 'one' } })}\n`);
    const realSize = (await fs.stat(file)).size;
    const source = transcriptSourceWith(file, { root: dir }, () => growing(file, 40));
    const result = await parseIncremental(source, 0);
    expect(result.newEntries).toHaveLength(1);
    expect(result.newOffset).toBe(realSize);
  });

  it('a Claude incremental read of a same-inode rewrite says rewritten, with no entries and the pending bytes dropped', async () => {
    const rec = (uuid: string, content: string) =>
      `${JSON.stringify({ type: 'user', uuid, timestamp: '2026-12-04T00:00:00Z', message: { role: 'user', content } })}\n`;
    const file = await put('c.jsonl', rec('u1', 'one') + rec('u2', 'two'));
    const source = sourceOf(file);
    const first = await parseIncremental(source, 0);
    expect(first.newEntries).toHaveLength(2);
    await fs.writeFile(file, rec('v1', 'other') + rec('v2', 'other two') + rec('v3', 'other three'));
    expect(await parseIncremental(source, first.newOffset, Buffer.from('{"partial'))).toEqual({
      newEntries: [], newOffset: first.newOffset, pendingBuffer: Buffer.alloc(0), rewritten: true,
    });
  });

  it('the local tail never reads past the size it states', async () => {
    const file = await put('a.jsonl', 'abcdef');
    const tail = await LOCAL_AGENT_FILES.tail(file, { offset: 2, maxBytes: 100, rule: { root: dir } });
    expect(tail.offset + tail.data.length).toBe(tail.end);
    expect(tail.end).toBeLessThanOrEqual(tail.size);
  });
});

describe('the lead\'s case 2: next() and the rewrite check (consult ruling 3)', () => {
  it('gives the bytes appended past the offset, and nothing when none came', async () => {
    const file = await put('a.jsonl', 'line one\n');
    const source = sourceOf(file);
    const first = await source.next(0);
    expect(first).toMatchObject({ rewritten: false, end: 9, size: 9 });
    await fs.appendFile(file, 'line two\n');
    const second = await source.next(9);
    expect(second.rewritten).toBe(false);
    expect(second.rewritten === false && second.data.toString()).toBe('line two\n');
    expect(await source.next(18)).toMatchObject({ rewritten: false, end: 18 });
  });

  it('a file shorter than the offset is rewritten', async () => {
    const file = await put('a.jsonl', 'line one\nline two\n');
    const source = sourceOf(file);
    await source.next(0);
    await fs.writeFile(file, 'short\n');
    expect(await source.next(18)).toEqual({ rewritten: true, size: 6 });
  });

  it('a file truncated and written again under the same inode, longer than before, is rewritten', async () => {
    const file = await put('a.jsonl', '{"uuid":"a1"}\n{"uuid":"a2"}\n');
    const source = sourceOf(file);
    const first = await source.next(0);
    const { ino } = await fs.stat(file);
    await fs.writeFile(file, '{"uuid":"b1"}\n{"uuid":"b2"}\n{"uuid":"b3"}\n');
    expect((await fs.stat(file)).ino).toBe(ino);
    expect(await source.next(first.rewritten ? 0 : first.end)).toMatchObject({ rewritten: true });
  });

  it(`compares the ${REWRITE_CHECK_BYTES} bytes before the offset: a change further back is not seen, one inside is`, async () => {
    const file = await put('a.jsonl', 'h'.repeat(1000) + 'b'.repeat(REWRITE_CHECK_BYTES));
    const source = sourceOf(file);
    const first = await source.next(0);
    expect(first).toMatchObject({ rewritten: false, end: 1256 });
    // a change before the window [1000, 1256) is not seen; the read moves the mark to 1260, window [1004, 1260)
    const grown = Buffer.from('H'.repeat(1000) + 'b'.repeat(REWRITE_CHECK_BYTES) + 'more');
    await fs.writeFile(file, grown);
    expect(await source.next(1256)).toMatchObject({ rewritten: false, end: 1260 });
    const changed = (at: number): Buffer => { const copy = Buffer.from(grown); copy[at] = 0x5a; return copy; };
    await fs.writeFile(file, changed(1003));
    expect(await source.next(1260)).toMatchObject({ rewritten: false, end: 1260 });
    await fs.writeFile(file, changed(1004));
    expect(await source.next(1260)).toMatchObject({ rewritten: true });
  });

  it('the first read of a short file checks all the bytes before the offset', async () => {
    const file = await put('a.jsonl', 'ab\n');
    const source = sourceOf(file);
    await source.range(0);
    await fs.writeFile(file, 'xy\nmore\n');
    expect(await source.next(3)).toMatchObject({ rewritten: true });
  });

  it('a fork reads the same pinned file with its own mark: a join read to the end does not hide a rewrite (#147 r1 (1))', async () => {
    const file = await put('a.jsonl', 'line one\n');
    const source = sourceOf(file);
    const first = await source.next(0);
    const end = first.rewritten ? 0 : first.end;
    // appends wait, and a client that joins reads the file to its end through a fork
    await fs.appendFile(file, 'line two\nline three\n');
    const join = source.fork();
    expect(join.pin).toEqual(source.pin);
    expect((await join.range(0)).data.toString()).toBe('line one\nline two\nline three\n');
    // the file is truncated and written again under the same inode, longer than every offset read so far
    const { ino } = await fs.stat(file);
    await fs.writeFile(file, 'B-0 rewritten\nB-1 rewritten\nB-2 rewritten\n');
    expect((await fs.stat(file)).ino).toBe(ino);
    expect(await source.next(end)).toMatchObject({ rewritten: true });
  });

  it('a fork keeps the pin: a file put in its place is refused to the fork, which says so, and the source is not marked', async () => {
    const file = await put('a.jsonl', 'one\n');
    const source = sourceOf(file);
    await source.size();
    await fs.rename(file, `${file}.old`);
    await put('a.jsonl', 'two\n');
    const join = source.fork();
    await expect(join.range(0)).rejects.toMatchObject({ code: 'agent-file-replaced' });
    expect(join.refused).toBe(true);
    expect(source.refused).toBe(false);
  });

  it('the mark only moves forward: a read of the head does not move it back', async () => {
    const file = await put('a.jsonl', 'x'.repeat(600));
    const source = sourceOf(file);
    await source.next(0);
    await source.range(0, 10);
    await fs.writeFile(file, 'x'.repeat(599) + 'Y');
    expect(await source.next(600)).toMatchObject({ rewritten: true });
  });
});

describe('chunks and lines', () => {
  it('lines split at LF and CRLF, and join a character cut between two tails', async () => {
    const filler = 'a'.repeat(AGENT_TAIL_MAX_BYTES - 1);
    const file = await put('a.jsonl', Buffer.from(`${filler}😀\r\nsecond\nlast`, 'utf-8'));
    const lines: string[] = [];
    for await (const line of transcriptLines(sourceOf(file))) lines.push(line);
    expect(lines).toEqual([`${filler}😀`, 'second', 'last']);
  });

  it('chunks of an empty file are none', async () => {
    const file = await put('a.jsonl', '');
    const chunks: Buffer[] = [];
    for await (const chunk of sourceOf(file).chunks()) chunks.push(chunk);
    expect(chunks).toEqual([]);
  });

  it('nextChunks streams multi-tail files without buffering the whole delta and detects same-inode rewrites', async () => {
    const body = Buffer.alloc(AGENT_TAIL_MAX_BYTES * 2 + 123);
    for (let i = 0; i < body.length; i += 1) body[i] = (i * 7 + 3) % 251;
    const file = await put('stream.jsonl', body);
    const { calls, files } = recorded();
    const source = transcriptSourceWith(file, { root: dir }, files);
    const received: Buffer[] = [];
    const first = await source.nextChunks(0, (chunk) => { received.push(Buffer.from(chunk)); });
    expect(first).toEqual({ rewritten: false, end: body.length, size: body.length });
    expect(calls.length).toBe(3);
    expect(calls.every((call) => call.maxBytes <= AGENT_TAIL_MAX_BYTES)).toBe(true);
    expect(Buffer.concat(received).equals(body)).toBe(true);

    // Appending bytes streams only the new delta and advances the rewrite mark.
    await fs.appendFile(file, 'tail-append\n');
    const appended: Buffer[] = [];
    const second = await source.nextChunks(body.length, (chunk) => { appended.push(Buffer.from(chunk)); });
    expect(second).toEqual({ rewritten: false, end: body.length + 12, size: body.length + 12 });
    expect(Buffer.concat(appended).toString('utf-8')).toBe('tail-append\n');

    // A same-inode rewrite that alters bytes inside the REWRITE_CHECK_BYTES tail window is detected before any chunk callback.
    const modified = Buffer.concat([body, Buffer.from('TAIL-APPEND\nextra\n')]);
    await fs.writeFile(file, modified);
    let called = false;
    const rewritten = await source.nextChunks(body.length + 12, () => { called = true; });
    expect(rewritten).toEqual({ rewritten: true, size: modified.length });
    expect(called).toBe(false);
  });
});

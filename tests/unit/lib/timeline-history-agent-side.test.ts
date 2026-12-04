import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readHistoryPage, readLastSeq } from '@/lib/timeline-history';

// S5b2-2c: timeline-history reads a transcript only through the agent side's tail. A transcript the side refuses is
// unreadable (a rejection, or a null last seq), never an empty page or an empty session; an absent one stays absent.

const line = (i: number) => JSON.stringify({
  type: 'user', uuid: `u-${i}`, timestamp: `2026-12-01T00:00:0${i}.000Z`, message: { role: 'user', content: `hello ${i}` },
});

describe('timeline-history through the agent side', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const projects = path.join(os.homedir(), '.claude', 'projects');
    await fs.mkdir(projects, { recursive: true });
    root = await fs.mkdtemp(path.join(projects, 'pmux-history-side-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-history-outside-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  const write = async (name: string): Promise<string> => {
    const file = path.join(root, name);
    await fs.writeFile(file, [line(1), line(2)].join('\n') + '\n');
    return file;
  };

  /** A transcript name under the root that is a link to a file outside it. */
  const linkedOut = async (): Promise<string> => {
    const target = path.join(outside, 'real.jsonl');
    await fs.writeFile(target, [line(1), line(2)].join('\n') + '\n');
    const link = path.join(root, 'linked.jsonl');
    await fs.symlink(target, link);
    return link;
  };

  it('pages a transcript under the root', async () => {
    const file = await write('s.jsonl');
    const page = await readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 });
    expect(page?.entries.length).toBe(2);
    expect(await readLastSeq(file, 'claude')).toBeGreaterThan(0);
  });

  it('an absent transcript is no page and an empty session', async () => {
    const file = path.join(root, 'absent.jsonl');
    expect(await readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 })).toBeNull();
    expect(await readLastSeq(file, 'claude')).toBe(-1);
  });

  it('a refused transcript rejects the page and has no last seq: never an empty page or session', async () => {
    const file = await linkedOut();
    await expect(readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 })).rejects.toThrow();
    expect(await readLastSeq(file, 'claude')).toBeNull();
  });

  it('a path outside every transcript root is refused, not read by the server', async () => {
    const file = path.join(outside, 'plain.jsonl');
    await fs.writeFile(file, line(1) + '\n');
    await expect(readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 })).rejects.toThrow();
    expect(await readLastSeq(file, 'claude')).toBeNull();
  });

  it('a rewritten transcript under the same path gives a new revision', async () => {
    const file = await write('r.jsonl');
    const first = await readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 });
    await fs.writeFile(file, line(5) + '\n');
    const second = await readHistoryPage({ jsonlPath: file, provider: 'claude', afterSeq: -1, limit: 10 });
    expect(second?.sessionRevision).not.toBe(first?.sessionRevision);
    expect(second?.entries.length).toBe(1);
  });
});

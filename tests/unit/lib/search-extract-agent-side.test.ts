import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { extractJsonlDocs } from '@/lib/search-extract';

// S5b2-2c: search-extract reads a transcript whole in bounded tails through the agent side; a refused one rejects.

const userLine = (uuid: string, text: string) => JSON.stringify({
  type: 'user', uuid, timestamp: '2026-12-01T00:00:00.000Z', message: { role: 'user', content: text },
});

describe('extractJsonlDocs through the agent side', () => {
  let root: string;
  let outside: string;

  beforeEach(async () => {
    const projects = path.join(os.homedir(), '.claude', 'projects');
    await fs.mkdir(projects, { recursive: true });
    root = await fs.mkdtemp(path.join(projects, 'pmux-extract-'));
    outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-extract-outside-'));
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(outside, { recursive: true, force: true });
  });

  it('reads the docs of a transcript larger than one tail', async () => {
    const file = path.join(root, 'big.jsonl');
    const filler = 'x'.repeat(2000);
    const lines = Array.from({ length: 400 }, (_, i) => userLine(`u-${i}`, `${filler} marker-${i}`));
    await fs.writeFile(file, lines.join('\n') + '\n');
    expect((await fs.stat(file)).size).toBeGreaterThan(512 * 1024);
    const docs = await extractJsonlDocs(file, 'claude');
    expect(docs).toHaveLength(400);
    expect(docs[399].text).toContain('marker-399');
  });

  it('rejects a transcript the side refuses, never an empty list of docs', async () => {
    const target = path.join(outside, 'real.jsonl');
    await fs.writeFile(target, userLine('u-1', 'hidden') + '\n');
    const link = path.join(root, 'linked.jsonl');
    await fs.symlink(target, link);
    await expect(extractJsonlDocs(link, 'claude')).rejects.toThrow();
  });
});

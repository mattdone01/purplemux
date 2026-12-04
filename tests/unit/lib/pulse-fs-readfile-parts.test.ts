import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentTail } from '@/lib/agent-side/types';
import { PULSE_TEXT_MAX_BYTES, configurePulseFsForTests, pulseFs, resetPulseFsForTests } from '@/lib/pulse-fs';

// Review probes on pulseFs.readFile: the parts of a whole read after the first.
const sideWith = (after: (n: number, opts: { offset: unknown; maxBytes: number }) => void): void => {
  const files = LOCAL_AGENT_SIDE.files;
  let n = 0;
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...files, tail: async (file: string, opts: { offset: unknown; maxBytes: number }) => {
    const result = await (files.tail as (f: string, o: unknown) => Promise<unknown>)(file, opts);
    n += 1;
    after(n, opts);
    return result;
  } } as typeof files });
};

/** The local side, with each tail's result changed by `change` (n counts the tails). */
const tailsChanged = (change: (n: number, result: IAgentTail) => IAgentTail): void => {
  const files = LOCAL_AGENT_SIDE.files;
  let n = 0;
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...files, tail: async (file, request) => change(n += 1, await files.tail(file, request)) } });
};

afterEach(() => { resetPulseFsForTests(); setAgentSide(null); });

describe('review: readFile parts', () => {
  it('a file that grows past the bound between the size call and the read is still refused', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-rf-'));
    const file = path.join(dir, 'landings.log');
    fs.writeFileSync(file, Buffer.alloc(PULSE_TEXT_MAX_BYTES - 10, 0x61));
    configurePulseFsForTests({ mounts: [] });
    sideWith((n) => { if (n === 1) fs.appendFileSync(file, Buffer.alloc(4 * 1024 * 1024, 0x62)); });
    const text = await pulseFs.readFile(file).then((t) => t, (e: Error) => e);
    console.log('grow:', text instanceof Error ? `error ${text.message}` : `read ${text.length} bytes (bound ${PULSE_TEXT_MAX_BYTES})`);
    expect(text).toBeInstanceOf(Error);
  });

  it('a file rewritten in place between two tails is not read as one version', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-rf-'));
    const file = path.join(dir, 'landings.log');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 0x61));
    configurePulseFsForTests({ mounts: [] });
    // Call 1 is the first tail, which states the size (r1 (2): no size call before it). After it, the same inode is
    // rewritten and grows, so the second tail sees another size and mtime.
    sideWith((n) => { if (n === 1) { const fd = fs.openSync(file, 'r+'); fs.writeSync(fd, Buffer.alloc(1536 * 1024, 0x62), 0, 1536 * 1024, 0); fs.closeSync(fd); } });
    const text = await pulseFs.readFile(file).then((t) => t, (e: Error) => e);
    const desc = text instanceof Error ? `error ${text.message}` : `read a=${(text.match(/a/g) ?? []).length} b=${(text.match(/b/g) ?? []).length}`;
    console.log('rewrite:', desc);
    expect(text).toBeInstanceOf(Error);
  });
  it('a rewrite that keeps the size but moves the mtime is not read as one version (#204 r1 (2))', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-rf-'));
    const file = path.join(dir, 'landings.log');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 0x61));
    configurePulseFsForTests({ mounts: [] });
    sideWith((n) => {
      if (n !== 1) return;
      const fd = fs.openSync(file, 'r+');
      fs.writeSync(fd, Buffer.alloc(1024 * 1024, 0x62), 0, 1024 * 1024, 0);
      fs.closeSync(fd);
      const later = new Date(Date.now() + 10_000);
      fs.utimesSync(file, later, later);
    });
    expect(await pulseFs.readFile(file).catch((e: Error) => e)).toMatchObject({ name: 'PulseReadError', code: 'changed-while-read' });
  });

  it('a later part that states another size, with the same mtime, is not read as one version', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-rf-'));
    const file = path.join(dir, 'landings.log');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 0x61));
    configurePulseFsForTests({ mounts: [] });
    tailsChanged((n, result) => (n === 2 ? { ...result, size: result.size + 1 } : result));
    expect(await pulseFs.readFile(file).catch((e: Error) => e)).toMatchObject({ name: 'PulseReadError', code: 'changed-while-read' });
  });

  it('a later part with no bytes fails at once: the read never loops on it', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-rf-'));
    const file = path.join(dir, 'landings.log');
    fs.writeFileSync(file, Buffer.alloc(1024 * 1024, 0x61));
    configurePulseFsForTests({ mounts: [] });
    tailsChanged((n, result) => (n === 2 ? { ...result, data: Buffer.alloc(0), end: result.offset } : result));
    expect(await pulseFs.readFile(file).catch((e: Error) => e)).toMatchObject({ name: 'PulseReadError', code: 'changed-while-read' });
  }, 5_000);
});

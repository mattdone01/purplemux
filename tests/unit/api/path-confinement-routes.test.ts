import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { UPLOADS_DIR } from '@/lib/uploads-store';

/**
 * A traversal attempt per route that builds a file path from request input: a parent segment, an encoded one
 * (decoded by the router before the handler sees it), an absolute path, NUL, and a symlink out of the root.
 */

interface IResult {
  status: number;
  body: unknown;
  sent: Buffer;
}

const call = async (
  handler: (req: NextApiRequest, res: NextApiResponse) => unknown,
  req: Partial<NextApiRequest>,
): Promise<IResult> => {
  const chunks: Buffer[] = [];
  const result: IResult = { status: 200, body: undefined, sent: Buffer.alloc(0) };
  const res = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
  }) as unknown as NextApiResponse & Writable;
  Object.assign(res, {
    status(code: number) { result.status = code; return res; },
    json(payload: unknown) { result.body = payload; res.end(); return res; },
    setHeader() { return res; },
  });
  await handler({ method: 'GET', headers: {}, query: {}, ...req } as NextApiRequest, res);
  result.sent = Buffer.concat(chunks);
  return result;
};

const SECRET = 'outside-the-root';
const decoded = (value: string): string => decodeURIComponent(value);

describe('GET /api/uploads/[...path]', () => {
  let outside = '';

  beforeEach(() => {
    fs.mkdirSync(path.join(UPLOADS_DIR, 'ws-1', 'tab-1'), { recursive: true });
    fs.writeFileSync(path.join(UPLOADS_DIR, 'ws-1', 'tab-1', 'ok.png'), 'PNGDATA');
    outside = fs.mkdtempSync(path.join(path.dirname(UPLOADS_DIR), 'outside-'));
    fs.writeFileSync(path.join(outside, 'secret.png'), SECRET);
  });

  afterEach(() => {
    fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
    fs.rmSync(outside, { recursive: true, force: true });
  });

  const get = async (parts: string[]) => {
    const { default: handler } = await import('@/pages/api/uploads/[...path]');
    return call(handler, { query: { path: parts } });
  };

  it('serves an upload inside the root', async () => {
    const r = await get(['ws-1', 'tab-1', 'ok.png']);
    expect(r.status).toBe(200);
    expect(r.sent.toString()).toBe('PNGDATA');
  });

  it.each([
    ['a parent segment', () => ['ws-1', '..', '..', path.basename(outside), 'secret.png']],
    ['an encoded parent segment', () => ['ws-1', decoded('%2e%2e'), decoded('%2e%2e'), path.basename(outside), 'secret.png']],
    ['an encoded slash', () => [decoded('..%2f..%2f') + path.basename(outside), 'secret.png']],
    ['an absolute path', () => [path.join(outside, 'secret.png')]],
    ['NUL', () => ['ws-1', 'tab-1', 'ok.png\0.png']],
  ])('refuses %s with 403', async (_name, parts) => {
    const r = await get(parts());
    expect(r.status).toBe(403);
    expect(r.sent.toString()).not.toContain(SECRET);
  });

  it('refuses a symlink that leads out of the root, and one in the last component', async () => {
    fs.symlinkSync(path.join(outside, 'secret.png'), path.join(UPLOADS_DIR, 'ws-1', 'tab-1', 'link.png'));
    fs.symlinkSync(outside, path.join(UPLOADS_DIR, 'ws-out'));
    for (const parts of [['ws-1', 'tab-1', 'link.png'], ['ws-out', 'secret.png']]) {
      const r = await get(parts);
      expect(r.status).toBe(403);
      expect(r.sent.toString()).not.toContain(SECRET);
    }
  });
});

import fs from 'fs';
import path from 'path';
import { Writable } from 'stream';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSide, REFUSING_AGENT_SIDE, setAgentSide } from '@/lib/agent-side';
import { readRuleError } from '@/lib/agent-side/tail-grammar';
import { AGENT_TAIL_MAX_BYTES, type IAgentFiles, type IAgentSide, type IAgentTailRequest } from '@/lib/agent-side/types';
import { uploadSource } from '@/lib/path-validation';
import { UPLOADS_DIR } from '@/lib/uploads-store';
import handler from '@/pages/api/uploads/[...path]';

// S5b2-2d part 7a: the image GET reads through the agent side, in bounded tails of one pinned file. An absent image is
// 404; one that cannot be read is an error with its code; a transfer that cannot end whole is broken, never cut short.

interface IResult {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  sent: Buffer;
  destroyed: boolean;
}

const PARTS = ['ws-1', 'tab-1', 'image.png'];
const FILE = path.join(UPLOADS_DIR, ...PARTS);
const BIG = Buffer.alloc(2 * AGENT_TAIL_MAX_BYTES + 4321, 'abcdefg');

const get = async (parts: string[] = PARTS): Promise<IResult> => {
  const chunks: Buffer[] = [];
  const result: IResult = { status: 200, body: undefined, headers: {}, sent: Buffer.alloc(0), destroyed: false };
  let finished = false;
  const res = new Writable({
    write(chunk, _encoding, done) {
      chunks.push(Buffer.from(chunk));
      done();
    },
    final(done) {
      finished = true;
      done();
    },
  }) as unknown as NextApiResponse & Writable;
  Object.assign(res, {
    status(code: number) { result.status = code; return res; },
    json(payload: unknown) { result.body = payload; res.end(); return res; },
    setHeader(name: string, value: string) { result.headers[name] = value; return res; },
  });
  await handler({ method: 'GET', headers: {}, query: { path: parts } } as unknown as NextApiRequest, res);
  result.sent = Buffer.concat(chunks);
  result.destroyed = !finished && res.destroyed;
  return result;
};

/** The side the test setup installed. */
let side: IAgentSide;
const installTail = (tail: IAgentFiles['tail']): void => setAgentSide({ ...side, files: { ...side.files, tail } });

beforeEach(() => {
  side = agentSide();
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, BIG);
});

afterEach(() => {
  setAgentSide(side);
  vi.unstubAllEnvs();
  fs.rmSync(UPLOADS_DIR, { recursive: true, force: true });
});

describe('GET /api/uploads/[...path] reads through the agent side', () => {
  it('serves an image longer than one tail whole, each tail bounded and pinned to the first one\'s file', async () => {
    const asked: IAgentTailRequest[] = [];
    installTail(async (file, request) => {
      expect(file).toBe(FILE);
      asked.push(request);
      return side.files.tail(file, request);
    });
    const r = await get();
    expect(r.status).toBe(200);
    expect(r.headers).toEqual({ 'Content-Type': 'image/png', 'Content-Length': String(BIG.length), 'Cache-Control': 'private, max-age=86400' });
    expect(r.sent.equals(BIG)).toBe(true);
    expect(asked.map(({ offset, maxBytes }) => [offset, maxBytes])).toEqual([
      [0, AGENT_TAIL_MAX_BYTES], [AGENT_TAIL_MAX_BYTES, AGENT_TAIL_MAX_BYTES], [2 * AGENT_TAIL_MAX_BYTES, 4321],
    ]);
    expect(asked[0].expect).toBeUndefined();
    expect(asked[1].expect).toMatchObject({ ino: String(fs.statSync(FILE).ino) });
    expect(asked[2].expect).toEqual(asked[1].expect);
  });

  it('serves an empty upload as empty', async () => {
    fs.writeFileSync(FILE, '');
    expect(await get()).toMatchObject({ status: 200, headers: { 'Content-Length': '0' }, sent: Buffer.alloc(0), destroyed: false });
  });

  it('an absent image is 404, and so is one under a name that is no folder', async () => {
    expect(await get(['ws-1', 'tab-1', 'none.png'])).toMatchObject({ status: 404, body: { error: 'Not found' } });
    expect(await get(['ws-1', 'tab-1', 'image.png', 'below.png'])).toMatchObject({ status: 404 });
  });

  it('a folder under an image name is refused', async () => {
    fs.mkdirSync(path.join(UPLOADS_DIR, 'ws-1', 'dir.png'));
    expect(await get(['ws-1', 'dir.png'])).toMatchObject({ status: 403 });
  });

  it.each(['EACCES', 'ERUNNERDOWN', 'ETIMEDOUT', 'agent-unknown-code'])('an image that cannot be read (%s) is 503 with its code, with no image head', async (code) => {
    installTail(() => Promise.reject(Object.assign(new Error(code), { code })));
    expect(await get()).toMatchObject({ status: 503, body: { error: 'read-failed', code }, headers: {} });
  });

  it('no agent side is 503, and the server reads nothing itself', async () => {
    setAgentSide(REFUSING_AGENT_SIDE);
    expect(await get()).toMatchObject({ status: 503, body: { error: 'read-failed', code: 'ENOAGENTSIDE' } });
  });

  it.each<[string, () => void]>([
    ['became shorter', () => fs.truncateSync(FILE, 10)],
    ['was replaced', () => { fs.renameSync(FILE, `${FILE}.old`); fs.writeFileSync(FILE, BIG); }],
    ['was removed', () => fs.rmSync(FILE)],
    // Written in place: the same inode, so the pin holds (#196 r1 (4)).
    ['was overwritten with other bytes of the same size', () => { fs.writeFileSync(FILE, Buffer.alloc(BIG.length, 'z')); fs.utimesSync(FILE, 1, 1); }],
    ['grew, with its old mtime', () => { fs.appendFileSync(FILE, 'more'); fs.utimesSync(FILE, 1000, 1000); }],
  ])('a file that %s during the transfer breaks it: never a short or a mixed image that ends well', async (_what, change) => {
    // A whole second: utimes gives it back exactly, so only the size tells a file that grew.
    fs.utimesSync(FILE, 1000, 1000);
    let calls = 0;
    installTail(async (file, request) => {
      calls += 1;
      if (calls === 2) change();
      return side.files.tail(file, request);
    });
    const r = await get();
    expect(r.destroyed).toBe(true);
    expect(r.body).toBeUndefined();
    expect(r.sent.length).toBeLessThan(BIG.length);
  });
});

describe('the rule of an upload read', () => {
  const ruleOf = async (): Promise<IAgentTailRequest['rule']> => {
    let rule: IAgentTailRequest['rule'] | undefined;
    installTail((_file, request) => {
      rule = request.rule;
      return Promise.reject(new Error('seen'));
    });
    await uploadSource(UPLOADS_DIR, FILE).size().catch(() => undefined);
    return rule as IAgentTailRequest['rule'];
  };

  it('in a single-user install, the uploads root is the one exception in the server\'s state folder', async () => {
    const rule = await ruleOf();
    expect(rule).toEqual({ root: UPLOADS_DIR, denied: [path.dirname(UPLOADS_DIR)], allowed: [UPLOADS_DIR] });
    expect(readRuleError(rule)).toBeNull();
  });
});

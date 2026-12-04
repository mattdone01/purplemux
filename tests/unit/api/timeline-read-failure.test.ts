import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { AGENT_FILE_REPLACED, type IAgentFiles } from '@/lib/agent-side/types';
import { transcriptSourceWith } from '@/lib/transcript-source';

// later_timeline_empty_on_error (GATES, from #172 r1 Q3): the timeline routes serve an unknown read as an error the
// client can retry (503 read-failed with the code), never as an empty page or zero counts. A file not written yet
// stays empty, and a refusal stays 403.

const fault = vi.hoisted(() => ({ code: null as string | null }));

vi.mock('@/lib/path-validation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/path-validation')>();
  return {
    ...actual,
    isAllowedJsonlPathReal: async () => true,
    // The route's own source, on the test's folder, whose tails fail with `fault.code` while it is set.
    transcriptSource: (file: string) => transcriptSourceWith(file, { root: path.dirname(file) }, () => ({
      tail: (target: string, request: Parameters<IAgentFiles['tail']>[1]) => (fault.code
        ? Promise.reject(Object.assign(new Error(fault.code), { code: fault.code }))
        : LOCAL_AGENT_FILES.tail(target, request)),
    }) as IAgentFiles),
  };
});

const { default: entriesHandler } = await import('@/pages/api/timeline/entries');
const { default: countsHandler } = await import('@/pages/api/timeline/message-counts');

let dir: string;

beforeEach(async () => {
  fault.code = null;
  dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'timeline-read-failure-')));
});

afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

type THandler = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>;

const call = async (handler: THandler, query: Record<string, string>): Promise<{ status: number; body: unknown }> => {
  const out = { status: 0, body: undefined as unknown };
  const res = {
    status(code: number) {
      out.status = code;
      return this;
    },
    json(payload: unknown) {
      out.body = payload;
      return this;
    },
    setHeader() {
      return this;
    },
  } as unknown as NextApiResponse;
  await handler({ method: 'GET', query } as unknown as NextApiRequest, res);
  return out;
};

const LINE = `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-04T00:00:00Z', message: { role: 'user', content: 'hi' } })}\n`;
const CODEX = 'rollout-2026-12-04T00-00-00-0193a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl';

const put = async (name: string): Promise<string> => {
  const file = path.join(dir, name);
  await fs.writeFile(file, LINE);
  return file;
};

describe('GET /api/timeline/entries: an unknown read is a served error', () => {
  it.each([['claude', 'a.jsonl'], ['codex', CODEX]])('%s: read, absent, failed', async (_kind, name) => {
    const file = await put(name);
    const read = await call(entriesHandler, { jsonlPath: file, beforeByte: String(LINE.length) });
    expect(read.status).toBe(200);
    const absent = await call(entriesHandler, { jsonlPath: path.join(dir, `none-${name}`), beforeByte: '10' });
    expect(absent).toMatchObject({ status: 200, body: { entries: [], hasMore: false } });
    for (const code of ['ERUNNERDOWN', 'ERUNNERLOST', 'ETIMEDOUT', 'EAGAIN']) {
      fault.code = code;
      expect(await call(entriesHandler, { jsonlPath: file, beforeByte: String(LINE.length) })).toEqual({
        status: 503, body: { error: 'read-failed', code },
      });
    }
  });

  it('a refusal stays 403, never a read failure', async () => {
    const file = await put('a.jsonl');
    fault.code = AGENT_FILE_REPLACED;
    expect(await call(entriesHandler, { jsonlPath: file, beforeByte: String(LINE.length) })).toEqual({
      status: 403, body: { error: 'Path not allowed' },
    });
  });
});

describe('GET /api/timeline/message-counts: an unknown read is a served error, never zero counts', () => {
  it('read, absent, failed, refused', async () => {
    const file = await put('a.jsonl');
    expect(await call(countsHandler, { jsonlPath: file })).toMatchObject({ status: 200, body: { userCount: 1 } });
    expect(await call(countsHandler, { jsonlPath: path.join(dir, 'none.jsonl') })).toMatchObject({
      status: 200, body: { userCount: 0, assistantCount: 0, toolCount: 0 },
    });
    fault.code = 'ERUNNERDOWN';
    expect(await call(countsHandler, { jsonlPath: path.join(dir, 'b.jsonl') })).toEqual({ status: 503, body: { error: 'read-failed', code: 'ERUNNERDOWN' } });
    fault.code = AGENT_FILE_REPLACED;
    expect(await call(countsHandler, { jsonlPath: file })).toEqual({ status: 403, body: { error: 'Path not allowed' } });
  });
});

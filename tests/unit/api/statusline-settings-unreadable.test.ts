import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// S5b2-2d: an unreadable statusline settings file means no user command runs, and the route logs why. The route runs
// on each status tick, so it logs a file and code once, and again only after a change or a good read.

const mockHome = vi.hoisted(() => ({ value: '' }));
const warn = vi.hoisted(() => vi.fn());

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => mockHome.value }, homedir: () => mockHome.value };
});
vi.mock('@/lib/cli-token', () => ({ verifyCliToken: () => true, verifyTokenValue: () => true }));
vi.mock('@/lib/rate-limits-cache', () => ({ writeProviderRateLimits: vi.fn(async () => {}) }));
vi.mock('@/lib/session-stats', () => ({ writeSessionStats: vi.fn(async () => {}), readSessionStats: vi.fn(async () => null) }));
vi.mock('@/lib/timeline-server', () => ({ broadcastSessionStats: vi.fn() }));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ recordContextReading: vi.fn() }) }));
vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const MESSAGE = 'statusline settings unreadable: no user command runs';
const userSettings = () => path.join(mockHome.value, '.claude', 'settings.json');
/** The unreadable-settings lines the route logged (the route logs other warnings too). */
const logged = () => warn.mock.calls.filter((call) => call[1] === MESSAGE).map(([fields]) => fields);

const post = async () => {
  const { default: handler } = await import('@/pages/api/status/statusline');
  let code = 0;
  const res = {
    status: (c: number) => { code = c; return res; }, end: () => res, send: () => res, json: () => res, setHeader: () => res,
  } as unknown as NextApiResponse;
  await handler({ method: 'POST', headers: { 'x-pmux-token': 'host-token' }, query: {}, body: { workspace: { project_dir: '/nonexistent-project' } } } as unknown as NextApiRequest, res);
  return code;
};

/** The agent side's tail rejects with `code` for every file while `failing.code` is set. */
const failing = { code: '' };

beforeEach(async () => {
  mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-statusline-'));
  failing.code = '';
  warn.mockClear();
  const files = (await import('@/lib/agent-side')).agentSide().files;
  const real = files.tail.bind(files);
  vi.spyOn(files, 'tail').mockImplementation(async (file, request) => {
    if (failing.code) throw Object.assign(new Error(failing.code), { code: failing.code });
    return real(file, request);
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(mockHome.value, { recursive: true, force: true });
});

describe('POST /api/status/statusline with unreadable settings', () => {
  it('answers 204 and logs the file and code once per change, and again after a good read', async () => {
    failing.code = 'EACCES';
    expect(await post()).toBe(204);
    expect(await post()).toBe(204);
    expect(logged()).toEqual([{ file: userSettings(), code: 'EACCES' }]);

    failing.code = 'EIO';
    await post();
    expect(logged()).toEqual([{ file: userSettings(), code: 'EACCES' }, { file: userSettings(), code: 'EIO' }]);

    failing.code = '';
    expect(await post()).toBe(204);
    failing.code = 'EIO';
    await post();
    expect(logged()).toHaveLength(3);
  });
});

import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

// S5b1 r2 (4): the wait for a transcript whose project folder is missing. The agent side makes the projects folder, and
// the folder (and its transcript) can appear before the watch on it arms; the wait checks again once armed, so it
// still finds the transcript with no watch event.

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  getSessionPanePid: vi.fn(async () => 4242),
  getSessionCwd: vi.fn(async () => null),
  getPaneTitle: vi.fn(async () => null),
}));
vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => null }));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/layout-store')>(),
  updateTabAgentSessionId: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabLastUserMessage: vi.fn(async () => {}),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ notifyLastUserMessage: vi.fn(), markAgentLaunch: vi.fn() }) }));

fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-race-'));

const { setAgentSide } = await import('@/lib/agent-side');
const { LOCAL_AGENT_SIDE } = await import('@/lib/agent-side/local');
const { getProviderByPanelType } = await import('@/lib/providers');
const { handleTimelineConnection } = await import('@/lib/timeline-server');

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close'); }
}

afterEach(() => {
  setAgentSide(LOCAL_AGENT_SIDE);
  vi.restoreAllMocks();
});
afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

describe('the wait for a transcript in a missing project folder (S5b1 r2 (4))', () => {
  it('finds a folder and transcript made before the parent watch armed', async () => {
    const sessionId = '0f9e2c4a-1111-2222-3333-444455556666';
    const cwd = '/srv/race';
    const provider = getProviderByPanelType('claude-code');
    if (!provider) throw new Error('no claude provider');
    vi.spyOn(provider, 'detectActiveSession').mockResolvedValue({ status: 'running', sessionId, jsonlPath: null, pid: 7, startedAt: null, cwd });
    vi.spyOn(provider, 'watchSessions').mockReturnValue({ stop: () => {} });
    let file = '';
    setAgentSide({
      ...LOCAL_AGENT_SIDE,
      files: {
        ...LOCAL_AGENT_SIDE.files,
        // The agent makes the projects folder, and in the same window the project folder and its transcript appear.
        mkdir: async (dir, options) => {
          await LOCAL_AGENT_SIDE.files.mkdir(dir, options);
          const project = path.join(dir, '-srv-race');
          file = path.join(project, `${sessionId}.jsonl`);
          await fs.mkdir(project, { recursive: true });
          await fs.writeFile(file, `${JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-12-04T06:00:00.000Z', sessionId, message: { role: 'user', content: 'first' } })}\n`);
        },
      },
    });
    const ws = new FakeSocket();
    await handleTimelineConnection(ws as never, { url: '/api/timeline?session=pt-ws-a-pane-b-tab-race&panelType=claude-code' } as never);
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:init' && m.jsonlPath === file && file !== '')).toBe(true), { timeout: 3000 });
    ws.close();
  });
});

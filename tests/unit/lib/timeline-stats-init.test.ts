import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// S5b2-2c r1 (4): the codex session stats reader rejects on a transcript it cannot read. A rejection is "no stats", and
// the timeline init still goes out with its entries.

const fx = vi.hoisted(() => ({ home: '', stats: vi.fn() }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});
vi.mock('@/lib/stats/jsonl-parser-codex', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/stats/jsonl-parser-codex')>(),
  readCodexTimelineSessionStats: fx.stats,
}));
vi.mock('@/lib/tmux', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/tmux')>(),
  getSessionPanePid: vi.fn(async () => null),
  getPaneTitle: vi.fn(async () => null),
}));
vi.mock('@/lib/session-host', () => ({ sessionHostOf: async () => 'host-b' }));
vi.mock('@/lib/remote-transcript', () => ({
  remoteTranscriptCopy: vi.fn(async () => null),
  syncRemoteTranscript: vi.fn(async () => false),
}));
vi.mock('@/lib/layout-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/lib/layout-store')>(),
  updateTabAgentSessionId: vi.fn(async () => {}),
  updateTabAgentState: vi.fn(async () => {}),
  updateTabAgentSummary: vi.fn(async () => {}),
  updateTabLastUserMessage: vi.fn(async () => {}),
}));
vi.mock('@/lib/status-manager', () => ({ getStatusManager: () => ({ notifyLastUserMessage: vi.fn(), markAgentLaunch: vi.fn() }) }));

fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-stats-'));

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close'); }
}

const SESSION = '33333333-3333-4333-8333-333333333333';
const codexLine = (payload: Record<string, unknown>, type: string) =>
  `${JSON.stringify({ timestamp: '2026-12-04T06:00:00.000Z', type, payload })}\n`;

let n = 0;
const subscribe = async () => {
  n += 1;
  const dir = path.join(fx.home, '.codex', 'sessions', '2026', '12', '04');
  const file = path.join(dir, `rollout-2026-12-04T06-00-0${n}-${SESSION}.jsonl`);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(file, codexLine({ id: SESSION, cwd: '/repo' }, 'session_meta')
    + codexLine({ type: 'user_message', message: 'hello codex' }, 'event_msg'));
  const { handleTimelineConnection } = await import('@/lib/timeline-server');
  const ws = new FakeSocket();
  await handleTimelineConnection(ws as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-${n}&panelType=codex-cli` } as never);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
  return ws;
};

/** The init of the subscribe: the connection's own first init is empty, with no entries. */
const init = (ws: FakeSocket) => ws.sent.find((m) => m.type === 'timeline:init' && (m.entries as unknown[]).length > 0);

describe('the timeline init when the session stats cannot be read (S5b2-2c r1 (4))', () => {
  afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

  it('a rejected stats read is no stats: the init goes out with its entries', async () => {
    fx.stats.mockRejectedValue(Object.assign(new Error('unreadable'), { name: 'TranscriptsUnreadableError' }));
    const ws = await subscribe();
    await vi.waitFor(() => expect(init(ws)).toBeDefined(), { timeout: 3000 });
    expect(fx.stats).toHaveBeenCalled();
    expect(init(ws)?.sessionStats).toBeNull();
    expect(ws.sent.filter((m) => m.type === 'timeline:error')).toEqual([]);
  });

  it('stats that read go out with the init', async () => {
    const stats = { sessionId: SESSION, inputTokens: 3 };
    fx.stats.mockResolvedValue(stats);
    const ws = await subscribe();
    await vi.waitFor(() => expect(init(ws)).toBeDefined(), { timeout: 3000 });
    expect(init(ws)?.sessionStats).toEqual(stats);
  });
});

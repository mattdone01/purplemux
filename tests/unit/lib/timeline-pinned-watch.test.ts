import { EventEmitter } from 'events';
import fsSync from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterAll, describe, expect, it, vi } from 'vitest';

// S10 review r2 C: a client's transcript watch reads only the file its subscribe checked. Each read opens the path
// with O_NOFOLLOW and compares the descriptor's dev and ino with the pin; a failed open or stat, or another file,
// ends the watch with forbidden-path, and no byte of the other file reaches the client.

const fx = vi.hoisted(() => ({ home: '' }));
vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return { ...actual, default: { ...actual, homedir: () => fx.home }, homedir: () => fx.home };
});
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

// The modules under test read the home folder when they load, and they load at the first subscribe below.
fx.home = fsSync.mkdtempSync(path.join(os.tmpdir(), 'pmux-timeline-pin-'));

const SECRET = 'outside-the-root-secret';

class FakeSocket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  sent: Record<string, unknown>[] = [];
  send(data: string) { this.sent.push(JSON.parse(data)); }
  ping() {}
  close() { this.readyState = 3; this.emit('close'); }
}

const line = (uuid: string, content: string) =>
  `${JSON.stringify({ type: 'user', uuid, timestamp: '2026-12-04T06:00:00.000Z', sessionId: 's', message: { role: 'user', content } })}\n`;

let n = 0;
const subscribe = async () => {
  n += 1;
  const project = path.join(fx.home, '.claude', 'projects', `-repo-${n}`);
  const file = path.join(project, `0f9e2c4a-1111-2222-3333-44445555666${n}.jsonl`);
  await fs.mkdir(project, { recursive: true });
  await fs.writeFile(file, line('u1', 'checked file'));
  const outside = path.join(fx.home, `outside-${n}`);
  await fs.mkdir(outside, { recursive: true });
  await fs.writeFile(path.join(outside, path.basename(file)), line('x1', SECRET) + line('x2', SECRET));
  const { handleTimelineConnection } = await import('@/lib/timeline-server');
  const ws = new FakeSocket();
  await handleTimelineConnection(ws as never, { url: `/api/timeline?session=pt-ws-a-pane-b-tab-${n}&panelType=claude-code` } as never);
  ws.emit('message', Buffer.from(JSON.stringify({ type: 'timeline:subscribe', jsonlPath: file })));
  await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:init' && (m.entries as unknown[]).length > 0)).toBe(true));
  return { ws, file, project, outside };
};

const errors = (ws: FakeSocket) => ws.sent.filter((m) => m.type === 'timeline:error').map((m) => m.code);

describe('a client transcript watch reads only the pinned file (S10 review r2 C)', () => {
  afterAll(() => fsSync.rmSync(fx.home, { recursive: true, force: true }));

  it('a folder swapped for a link after the subscribe ends the watch, and no byte of the other file is sent', async () => {
    const { ws, file, project, outside } = await subscribe();
    await fs.rename(project, `${project}-old`);
    await fs.symlink(outside, project);
    // a write to the checked file (now in the -old folder) wakes the watch
    await fs.appendFile(path.join(`${project}-old`, path.basename(file)), line('u2', 'checked file grows'));
    await vi.waitFor(() => expect(errors(ws)).toContain('forbidden-path'), { timeout: 3000 });
    expect(JSON.stringify(ws.sent)).not.toContain(SECRET);
  });

  it('a removed file (the open fails) ends the watch', async () => {
    const { ws, file } = await subscribe();
    await fs.rm(file);
    await vi.waitFor(() => expect(errors(ws)).toContain('forbidden-path'), { timeout: 3000 });
  });

  it('a file put in place of the checked one by a rename ends the watch (AGENT_FILE_REPLACED)', async () => {
    const { ws, file } = await subscribe();
    await fs.writeFile(`${file}.new`, line('r1', SECRET));
    await fs.rename(`${file}.new`, file);
    await vi.waitFor(() => expect(errors(ws)).toContain('forbidden-path'), { timeout: 3000 });
    expect(JSON.stringify(ws.sent)).not.toContain(SECRET);
  });

  it('the checked file truncated and written again under the same inode is read again from the start (S5b2-2a)', async () => {
    const { ws, file } = await subscribe();
    const { ino } = await fs.stat(file);
    const inits = () => ws.sent.filter((m) => m.type === 'timeline:init');
    const before = inits().length;
    const sentBefore = ws.sent.length;
    // longer than before, so only the rewrite check (not the size) can see it
    await fs.writeFile(file, line('w1', 'rewritten one') + line('w2', 'rewritten two'));
    expect((await fs.stat(file)).ino).toBe(ino);
    // the client's view after the last init: that init's entries and the appends after it
    const view = () => {
      const after = ws.sent.slice(sentBefore);
      const last = after.map((m) => m.type).lastIndexOf('timeline:init');
      return last < 0 ? '' : JSON.stringify(after.slice(last));
    };
    await vi.waitFor(() => {
      expect(inits().length).toBeGreaterThan(before);
      expect(view()).toContain('rewritten two');
    }, { timeout: 3000 });
    expect(view()).toContain('rewritten one');
    expect(view()).not.toContain('checked file');
    // no append before the re-init carries a part of the new file read from the old offset
    const firstReinit = ws.sent.findIndex((m, i) => i >= sentBefore && m.type === 'timeline:init');
    expect(ws.sent.slice(sentBefore, firstReinit).filter((m) => m.type === 'timeline:append')).toEqual([]);
    expect(errors(ws)).toEqual([]);
  });

  it('the file growing in place is served as before', async () => {
    const { ws, file } = await subscribe();
    await fs.appendFile(file, line('u2', 'checked file grows'));
    await vi.waitFor(() => expect(ws.sent.some((m) => m.type === 'timeline:append')).toBe(true), { timeout: 3000 });
    expect(errors(ws)).toEqual([]);
    expect(os.homedir()).toBe(fx.home);
  });
});

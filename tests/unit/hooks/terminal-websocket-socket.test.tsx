import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import useTerminalWebSocket from '@/hooks/use-terminal-websocket';
import { REMOTE_ATTACH_LOST_CODE, TAB_RESTARTING_CODE, encodeStdin } from '@/lib/terminal-protocol';
import { forgetPendingRestart, takePendingRestart, waitForShell } from '@/lib/waiting-agent-restarts';

// The real hook on a fake socket (#195 r2 (1), (4)). A server render runs the hook once, and connect() dials at once; the
// effects do not run, so no retry dials again.

class FakeSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 3;
  static all: FakeSocket[] = [];
  readyState = FakeSocket.CONNECTING;
  sent: Uint8Array[] = [];
  onopen: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  constructor(readonly url: string) { FakeSocket.all.push(this); }
  send(data: Uint8Array) { this.sent.push(data); }
  close() { this.readyState = FakeSocket.CLOSED; }
  open() { this.readyState = FakeSocket.OPEN; this.onopen?.(); }
  closeFromServer(code: number) { this.readyState = FakeSocket.CLOSED; this.onclose?.({ code, reason: '' }); }
}

type THook = ReturnType<typeof useTerminalWebSocket>;
const Probe = ({ onHook, onSessionEnded }: { onHook: (hook: THook) => void; onSessionEnded?: (sessionName: string) => void }) => {
  onHook(useTerminalWebSocket({ onSessionEnded }));
  return null;
};
const mount = (onSessionEnded?: (sessionName: string) => void): THook => {
  const seen: THook[] = [];
  renderToStaticMarkup(<Probe onHook={(hook) => { seen.push(hook); }} onSessionEnded={onSessionEnded} />);
  return seen[0];
};
const connectTo = (hook: THook, session: string): FakeSocket => {
  hook.connect(session);
  return FakeSocket.all.at(-1)!;
};
const waitIn = (tabId: string, sessionName: string) =>
  waitForShell({ tabId, sessionName, command: 'claude', resumeSessionId: null, sentAt: Date.now() });
const waits = (tabId: string, sessionName: string) => takePendingRestart({ tabId, sessionName, title: 'bash|~' }) !== null;

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost' });
  for (const tabId of ['tab-a', 'tab-b']) forgetPendingRestart(tabId);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a tab that restarts under its terminal (4002)', () => {
  it('drops the claude command that waits for that session, and no other', () => {
    waitIn('tab-a', 'pt-a');
    waitIn('tab-b', 'pt-b');
    const socket = connectTo(mount(), 'pt-a');
    socket.open();
    socket.closeFromServer(TAB_RESTARTING_CODE);
    expect(waits('tab-a', 'pt-a')).toBe(false);
    expect(waits('tab-b', 'pt-b')).toBe(true);
  });

  it('drops it too when the pane already shows another tab', () => {
    waitIn('tab-a', 'pt-a');
    waitIn('tab-b', 'pt-b');
    const hook = mount();
    const first = connectTo(hook, 'pt-a');
    connectTo(hook, 'pt-b').open();
    first.closeFromServer(TAB_RESTARTING_CODE);
    expect(waits('tab-a', 'pt-a')).toBe(false);
    expect(waits('tab-b', 'pt-b')).toBe(true);
  });

  it.each([REMOTE_ATTACH_LOST_CODE, 1006, 1011])('a close %i restarts nothing: the command waits on', (code) => {
    waitIn('tab-a', 'pt-a');
    const socket = connectTo(mount(), 'pt-a');
    socket.open();
    socket.closeFromServer(code);
    expect(waits('tab-a', 'pt-a')).toBe(true);
  });
});

describe('sendStdin says whether the text was sent', () => {
  it('true on an open socket; false before the open, after the close, and with no socket', () => {
    const hook = mount();
    expect(hook.sendStdin('none')).toBe(false);
    const socket = connectTo(hook, 'pt-a');
    expect(hook.sendStdin('early')).toBe(false);
    socket.open();
    expect(hook.sendStdin('/exit\r')).toBe(true);
    socket.readyState = FakeSocket.CLOSED;
    expect(hook.sendStdin('late')).toBe(false);
    socket.closeFromServer(1006);
    expect(hook.sendStdin('later')).toBe(false);
    expect(socket.sent).toEqual([encodeStdin('/exit\r')]);
  });
});

describe('a session that ended', () => {
  it('is named to the panel; the session of a socket that the pane left is not', () => {
    const ended: string[] = [];
    const hook = mount((sessionName) => { ended.push(sessionName); });
    const first = connectTo(hook, 'pt-a');
    first.open();
    const second = connectTo(hook, 'pt-b');
    second.open();
    first.closeFromServer(1000);
    expect(ended).toEqual([]);
    second.closeFromServer(1000);
    expect(ended).toEqual(['pt-b']);
  });
});

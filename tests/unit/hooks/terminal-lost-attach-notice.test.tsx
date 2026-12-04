import fs from 'fs';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';
import ConnectionStatus from '@/components/features/workspace/connection-status';
import {
  LOST_ATTACH_LABEL_KEYS,
  LOST_ATTACH_NOTICE_AFTER,
  NO_RETRIES,
  lostAttachNotice,
  reconnectingMessage,
  terminalSocketStep,
  type ITerminalRetryCounts,
} from '@/hooks/use-terminal-websocket';
import {
  ATTACH_LOST_REASON,
  REMOTE_ATTACH_LOST_CODE,
  REMOTE_HOST_UNREACHABLE_REASON,
  RUNNER_UNAVAILABLE_REASON,
  TMUX_MISSING_REASON,
  TMUX_UNANSWERED_REASON,
} from '@/lib/terminal-protocol';
import type { TLostAttachReason } from '@/types/terminal';
import connection from '../../../messages/en/connection.json';
import common from '../../../messages/en/common.json';

// later_runner_down_ui, part 2 (also later_remote_probe): a run of lost attaches (4001: no runner, a remote host that
// does not answer, an attach that ended) backs off to 16 s and, from LOST_ATTACH_NOTICE_AFTER on, the terminal names
// the served reason through a label map in place of "Reconnecting (1/5)". While the run lasts, an open does not read the
// session again (the cwd): the first frame of an attach that holds does.

const ROOT = path.resolve(__dirname, '../../..');
const read = (file: string): string => fs.readFileSync(path.join(ROOT, file), 'utf8');
const between = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return source.slice(start, end);
};

const REASONS: TLostAttachReason[] = ['runner-unavailable', 'tmux-unanswered', 'tmux-missing', 'remote-unreachable', 'attach-lost', 'unknown'];

describe('lostAttachNotice: the notice after a close', () => {
  it('a run of 4001s names its served reason from the third lost attach on, never before', () => {
    let counts: ITerminalRetryCounts = NO_RETRIES;
    const notices: Array<TLostAttachReason | null> = [];
    for (let i = 0; i < 6; i += 1) {
      counts = terminalSocketStep(counts, { kind: 'open' }).counts;
      counts = terminalSocketStep(counts, { kind: 'close', code: REMOTE_ATTACH_LOST_CODE }).counts;
      notices.push(lostAttachNotice(counts, REMOTE_ATTACH_LOST_CODE, RUNNER_UNAVAILABLE_REASON));
    }
    expect(LOST_ATTACH_NOTICE_AFTER).toBe(3);
    expect(notices).toEqual([null, null, 'runner-unavailable', 'runner-unavailable', 'runner-unavailable', 'runner-unavailable']);
  });

  it('each served reason through the label map; a reason it does not name is unknown, never the served text', () => {
    const run = { ...NO_RETRIES, lostAttaches: LOST_ATTACH_NOTICE_AFTER };
    expect(lostAttachNotice(run, REMOTE_ATTACH_LOST_CODE, REMOTE_HOST_UNREACHABLE_REASON)).toBe('remote-unreachable');
    expect(lostAttachNotice(run, REMOTE_ATTACH_LOST_CODE, TMUX_UNANSWERED_REASON)).toBe('tmux-unanswered');
    expect(lostAttachNotice(run, REMOTE_ATTACH_LOST_CODE, TMUX_MISSING_REASON)).toBe('tmux-missing');
    expect(lostAttachNotice(run, REMOTE_ATTACH_LOST_CODE, ATTACH_LOST_REASON)).toBe('attach-lost');
    expect(lostAttachNotice(run, REMOTE_ATTACH_LOST_CODE, 'something new')).toBe('unknown');
  });

  it('any other close gives no notice, whatever the run before it', () => {
    const run = { ...NO_RETRIES, lostAttaches: 7 };
    for (const code of [1000, 1006, 1011, 1013, 4002]) expect(lostAttachNotice(run, code, RUNNER_UNAVAILABLE_REASON), String(code)).toBeNull();
  });
});

describe('reconnectingMessage and the overlay', () => {
  it('no notice: the retry count; a notice: its label key, with no count', () => {
    expect(reconnectingMessage(2, null)).toEqual({ key: 'reconnecting', values: { count: 2, max: 5 } });
    for (const reason of REASONS) expect(reconnectingMessage(2, reason)).toEqual({ key: LOST_ATTACH_LABEL_KEYS[reason] });
  });

  it('every reason has a label, in all 11 locales', () => {
    expect(Object.keys(LOST_ATTACH_LABEL_KEYS).sort()).toEqual([...REASONS].sort());
    const locales = fs.readdirSync(path.join(ROOT, 'messages'));
    expect(locales).toHaveLength(11);
    for (const locale of locales) {
      const strings = JSON.parse(read(`messages/${locale}/connection.json`)) as Record<string, unknown>;
      for (const key of Object.values(LOST_ATTACH_LABEL_KEYS)) {
        expect(typeof strings[key] === 'string' && (strings[key] as string).trim() !== '', `${locale}: ${key}`).toBe(true);
      }
    }
  });

  const render = (notice: TLostAttachReason | null, status: 'reconnecting' | 'connected' = 'reconnecting') => renderToStaticMarkup(
    <NextIntlClientProvider locale="en" timeZone="UTC" messages={{ connection, common }}>
      <ConnectionStatus status={status} retryCount={1} lostAttachNotice={notice} disconnectReason={null} onReconnect={() => {}} />
    </NextIntlClientProvider>,
  );

  it('the overlay shows the count with no notice, and the reason in its place with one; never the served text', () => {
    expect(render(null)).toContain('data-testid="terminal-reconnecting">Reconnecting... (1/5)</span>');
    const words: Record<TLostAttachReason, string> = {
      'runner-unavailable': 'The agent runner is not available. Retrying...',
      'tmux-unanswered': 'tmux does not answer on this host. Retrying...',
      'tmux-missing': 'This host has no tmux installed. Retrying...',
      'remote-unreachable': 'The remote host does not answer. Retrying...',
      'attach-lost': 'The terminal lost its connection to the session. Retrying...',
      unknown: 'Reconnecting... The cause is not known.',
    };
    for (const reason of REASONS) {
      const html = render(reason);
      expect(html, reason).toContain(`data-testid="terminal-reconnecting">${words[reason]}</span>`);
      expect(html, reason).not.toContain('(1/5)');
      for (const served of [RUNNER_UNAVAILABLE_REASON, TMUX_UNANSWERED_REASON, TMUX_MISSING_REASON, REMOTE_HOST_UNREACHABLE_REASON, ATTACH_LOST_REASON]) expect(html).not.toContain(served);
    }
  });

  it('#183 r1 (4): the open of the next attach keeps the notice up until the first frame clears it; connected alone is hidden', () => {
    const open = render('runner-unavailable', 'connected');
    expect(open).toContain('data-testid="terminal-reconnecting">The agent runner is not available. Retrying...</span>');
    expect(open).toContain('animate-delayed-fade-in-long');
    expect(open).not.toContain('opacity-0');
    const held = render(null, 'connected');
    expect(held).not.toContain('terminal-reconnecting');
    expect(held).toContain('opacity-0');
  });
});

describe('the hook and its two callers (source pins)', () => {
  const hook = read('src/hooks/use-terminal-websocket.ts');

  it('an open tells its caller whether it follows a lost attach; the first frame of a held attach ends the run and its notice', () => {
    const onopen = between(hook, 'ws.onopen = () => {', 'ws.onmessage');
    const step = onopen.indexOf("countsRef.current = terminalSocketStep(countsRef.current, { kind: 'open' }).counts;");
    const call = onopen.indexOf('callbacksRef.current.onConnected?.({ reattaching: countsRef.current.lostAttaches > 0 });');
    expect(step).toBeGreaterThan(0);
    expect(call).toBeGreaterThan(step);
    expect(onopen).toContain("setStatus('connected');");
    const stdout = between(hook, 'case MSG_STDOUT:', 'break;');
    expect(stdout).toMatch(/if \(countsRef\.current\.lostAttaches > 0\) \{\s+(\/\/[^\n]*\n\s+)?countsRef\.current = terminalSocketStep\(countsRef\.current, \{ kind: 'frame' \}\)\.counts;\s+setLostAttachNotice\(null\);\s+callbacksRef\.current\.onReattached\?\.\(\);\s+\}\s+callbacksRef\.current\.onData\?\.\(payload\);/);
  });

  it('each close sets the notice from the counts after it; a connect, a reconnect and a return to the page clear it', () => {
    const onclose = between(hook, 'ws.onclose = (event: CloseEvent) => {', 'ws.onerror');
    expect(onclose).toMatch(/countsRef\.current = step\.counts;\s+setLostAttachNotice\(lostAttachNotice\(step\.counts, event\.code, event\.reason\)\);/);
    for (const [from, to] of [['const connect = useCallback(', 'const disconnect'], ['const reconnect = useCallback(', '}, [doConnect]);'], ['const handleVisibilityChange', 'document.addEventListener']]) {
      expect(between(hook, from, to), from).toContain('setLostAttachNotice(null);');
    }
    expect(hook.match(/setLostAttachNotice\(/g)).toHaveLength(5);
    expect(between(hook, '  return {\n    status,', '};')).toContain('lostAttachNotice: lostAttachNoticeState,');
  });

  it.each(['src/components/features/workspace/pane-container.tsx', 'src/components/features/mobile/mobile-surface-view.tsx'])(
    '%s: the overlay gets the notice; the cwd is read at an open only outside a run, and again once an attach holds',
    (file) => {
      const source = read(file);
      expect(source).toContain('lostAttachNotice={lostAttachNotice}');
      const onConnected = between(source, 'onConnected: (open) => {', 'onSessionEnded: handleSessionEnded,');
      expect(onConnected).toContain('if (!open.reattaching) fetchAndUpdateCwd();');
      expect(onConnected.match(/fetchAndUpdateCwd/g)).toHaveLength(2);
      expect(onConnected).toContain('onReattached: fetchAndUpdateCwd,');
    },
  );

  it('the server sends no frame of its own on an attach: its only stdout is the tmux client\'s output (why the open stays connected)', () => {
    const server = read('src/lib/terminal-server.ts');
    expect(server.match(/encodeStdout\(/g)).toHaveLength(1);
    expect(server).toContain('const sendStdout = (data: string) => {\n    ws.send(encodeStdout(data));');
    expect(server.match(/sendStdout\(/g)).toHaveLength(2);
    expect(between(server, 'const flushThrottleBuffer = () => {', '};')).toContain('sendStdout(conn.throttleBuffer);');
    expect(between(server, 'ptyProcess.onData((data: string) => {', '}),')).toContain('sendStdout(data);');
  });
});

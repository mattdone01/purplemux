import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  MAX_RESTART_RETRIES,
  NO_RETRIES,
  RESTART_RETRY_DELAY_MS,
  TERMINAL_UNOPENED_WINDOW_MS,
  createSelectionRequests,
  terminalCloseAction,
  terminalSocketStep,
  type ITerminalRetryCounts,
  type TTerminalCloseAction,
  type TTerminalSocketEvent,
} from '@/hooks/use-terminal-websocket';
import { TAB_RESTARTING_CODE } from '@/lib/terminal-protocol';

// ADR-0028 §12: the terminal hook's close decision, pinned without a DOM. 1000 is the only code that
// ends the session (the pane then closes the tab); 4002 is a restarting tab, re-attached every second
// on its own counter, so it spends none of the backoff budget.

describe('terminalCloseAction', () => {
  it('1000 ends the session, as today', () => {
    expect(terminalCloseAction(1000, 0, 0)).toEqual({ kind: 'session-ended' });
  });

  it('4002 never ends the session: it retries after 1 s on the restart counter', () => {
    expect(RESTART_RETRY_DELAY_MS).toBe(1_000);
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 0, 0)).toEqual({ kind: 'retry', delay: 1_000, restart: true });
  });

  it('4002 leaves the backoff budget untouched: the same 1 s retry with the backoff budget spent', () => {
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 5, 7)).toEqual({ kind: 'retry', delay: 1_000, restart: true });
  });

  it('after 120 restart retries a 4002 falls back to the normal backoff', () => {
    expect(MAX_RESTART_RETRIES).toBe(120);
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 0, 119)).toEqual({ kind: 'retry', delay: 1_000, restart: true });
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 0, 120)).toEqual({ kind: 'retry', delay: 1_000, restart: false });
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 2, 120)).toEqual({ kind: 'retry', delay: 4_000, restart: false });
    expect(terminalCloseAction(TAB_RESTARTING_CODE, 5, 120)).toEqual({ kind: 'exhausted' });
  });

  it.each([[1011, 'session-not-found'], [1013, 'max-connections']] as const)('%i disconnects with its reason', (code, reason) => {
    expect(terminalCloseAction(code, 0, 0)).toEqual({ kind: 'disconnected', reason });
  });

  it('4001 and any other code retry with backoff until the budget is spent', () => {
    expect(terminalCloseAction(4001, 0, 0)).toEqual({ kind: 'retry', delay: 1_000, restart: false });
    expect(terminalCloseAction(1006, 3, 0)).toEqual({ kind: 'retry', delay: 8_000, restart: false });
    expect(terminalCloseAction(4001, 5, 0)).toEqual({ kind: 'exhausted' });
  });
});

/** The counts and the close actions after [events], from no retries, as the hook's onopen and onclose apply them. */
const drive = (events: TTerminalSocketEvent[]): { counts: ITerminalRetryCounts; actions: TTerminalCloseAction[] } => {
  let counts = NO_RETRIES;
  const actions: TTerminalCloseAction[] = [];
  for (const event of events) {
    const step = terminalSocketStep(counts, event);
    counts = step.counts;
    if (step.action) actions.push(step.action);
  }
  return { counts, actions };
};

const OPEN: TTerminalSocketEvent = { kind: 'open' };
const close = (code: number): TTerminalSocketEvent => ({ kind: 'close', code });

// The restart budget (S8 GATES): the backoff budget counts only sockets that never open. A socket that opens reached a
// listening server; its 4001 says the runner (or a remote host) is not there yet, so the terminal retries every second
// until the attach holds. A runner restart under a live server therefore never makes a terminal give up.
describe('terminalSocketStep: the retry budget counts only sockets that never open', () => {
  it('a socket that opens and then closes 4001 never spends the budget: 120 rounds, each retried after 1 s', () => {
    const rounds = Array.from({ length: 120 }, () => [OPEN, close(4001)]).flat();
    const { counts, actions } = drive(rounds);
    expect(actions).toHaveLength(120);
    expect(actions.every((action) => action.kind === 'retry' && action.delay === 1_000 && !action.restart)).toBe(true);
    expect(counts).toEqual({ retries: 1, restartRetries: 0 });
  });

  it('a socket that never opens gives up after five retries, 31 s of waits in all: a server that does not listen', () => {
    const { actions } = drive(Array.from({ length: 6 }, () => close(1006)));
    expect(actions.slice(0, 5).map((action) => (action.kind === 'retry' ? action.delay : -1))).toEqual([1_000, 2_000, 4_000, 8_000, 16_000]);
    expect(actions[5]).toEqual({ kind: 'exhausted' });
    expect(TERMINAL_UNOPENED_WINDOW_MS).toBe(31_000);
  });

  it('a server that listens again inside the window starts the count again', () => {
    const { counts, actions } = drive([close(1006), close(1006), close(1006), OPEN, close(4001)]);
    expect(actions.at(-1)).toEqual({ kind: 'retry', delay: 1_000, restart: false });
    expect(counts).toEqual({ retries: 1, restartRetries: 0 });
  });

  it('an open starts the 4002 count again too; a close that ends or refuses keeps the counts', () => {
    // A 4002 adds to the restart count only: the backoff budget stays whole (#167 r1 mutation check).
    expect(drive([OPEN, close(4002)]).counts).toEqual({ retries: 0, restartRetries: 1 });
    expect(drive([close(4002), close(4002), OPEN]).counts).toEqual(NO_RETRIES);
    expect(drive([close(1006), close(1000)])).toEqual({ counts: { retries: 1, restartRetries: 0 }, actions: [
      { kind: 'retry', delay: 1_000, restart: false },
      { kind: 'session-ended' },
    ] });
    expect(drive([close(1011)]).counts).toEqual(NO_RETRIES);
  });

  it('the hook applies the step on every open and every close, acts on its action and delay, and sets the counts nowhere else', () => {
    const hook = fs.readFileSync(path.resolve(__dirname, '../../../src/hooks/use-terminal-websocket.ts'), 'utf8');
    const between = (from: string, to: string): string => hook.slice(hook.indexOf(from), hook.indexOf(to, hook.indexOf(from)));
    expect(between('ws.onopen = () => {', 'ws.onmessage')).toContain("countsRef.current = terminalSocketStep(countsRef.current, { kind: 'open' }).counts;");
    const onclose = between('ws.onclose = (event: CloseEvent) => {', 'ws.onerror');
    for (const line of [
      "const step = terminalSocketStep(countsRef.current, { kind: 'close', code: event.code });",
      'countsRef.current = step.counts;',
      'const { action } = step;',
      '}, action.delay);',
    ]) {
      expect(onclose).toContain(line);
    }
    // #167 r1 (1): the retry timer is the only timer of onclose, and it waits the step's delay.
    expect(onclose.match(/setTimeout\(/g)).toHaveLength(1);
    // terminalCloseAction is called once, inside terminalSocketStep: no close decides past the step.
    const start = hook.indexOf('export function terminalSocketStep(');
    const calls = [...hook.matchAll(/terminalCloseAction\(/g)].map((match) => match.index ?? -1);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toBeGreaterThan(start);
    expect(calls[0]).toBeLessThan(hook.indexOf('const getOrCreateClientId', start));
    // #167 r2: only the timer redials, after its delay; the counts start at zero only on a connect, a reconnect and a
    // return to the page, never on a redial (doConnect), so the 31 s give-up stays.
    expect(onclose.match(/[Cc]onnect(?:Ref\.current)?\(/g)).toHaveLength(1);
    expect(between('retryTimerRef.current = setTimeout(() => {', '}, action.delay);')).toContain('doConnectRef.current(sessionNameRef.current, connectId);');
    const resets = [...hook.matchAll(/countsRef\.current\s*=\s*NO_RETRIES;/g)].map((match) => match.index ?? -1);
    expect(resets).toHaveLength(3);
    const redial = [hook.indexOf('const doConnect = useCallback('), hook.indexOf('doConnectRef.current = doConnect')];
    expect(resets.filter((at) => at > redial[0] && at < redial[1])).toEqual([]);
    for (const [from, to] of [['const connect = useCallback(', 'const disconnect'], ['const reconnect = useCallback(', '}, [doConnect]);'], ['const handleVisibilityChange', 'document.addEventListener']]) {
      expect(between(from, to).match(/countsRef\.current = NO_RETRIES;/g)).toHaveLength(1);
    }
    const sets = [...hook.matchAll(/countsRef\.current\s*=\s*([^;]+);/g)].map((m) => m[1]);
    expect(sets.every((value) => value === 'NO_RETRIES' || value === 'step.counts' || value.startsWith('terminalSocketStep('))).toBe(true);
    expect(hook).not.toMatch(/retryCountRef|restartRetryCountRef/);
  });
});

describe('createSelectionRequests (copy-on-select replies)', () => {
  afterEach(() => vi.useRealTimers());

  it('a reply settles its own request only', async () => {
    const requests = createSelectionRequests(2_500);
    const a = requests.open();
    const b = requests.open();
    expect(b.requestId).not.toBe(a.requestId);
    requests.settle(b.requestId, 'second');
    requests.settle(a.requestId, 'first');
    expect(await a.text).toBe('first');
    expect(await b.text).toBe('second');
    expect(requests.size).toBe(0);
  });

  it('a late or unknown reply changes nothing', async () => {
    const requests = createSelectionRequests(2_500);
    const a = requests.open();
    requests.settle(a.requestId, 'once');
    requests.settle(a.requestId, 'twice');
    requests.settle(999, 'stray');
    expect(await a.text).toBe('once');
  });

  it('no reply in time is no text', async () => {
    vi.useFakeTimers();
    const requests = createSelectionRequests(2_500);
    const a = requests.open();
    vi.advanceTimersByTime(2_500);
    expect(await a.text).toBe('');
    expect(requests.size).toBe(0);
  });

  it('a closed or replaced socket ends every open request with no text', async () => {
    const requests = createSelectionRequests(2_500);
    const a = requests.open();
    const b = requests.open();
    requests.clear();
    expect(await Promise.all([a.text, b.text])).toEqual(['', '']);
    expect(requests.size).toBe(0);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { isServerMade, isSideEagain, markServerMade } from '@/lib/agent-side/server-made';
import { CommandNotRunError } from '@/lib/worker-event-validators';

// #217 r2 (1): server.ts and the Next routes each load a copy of src/lib, and an error that one copy makes is read in
// the other (the runner connection is the server's; a route reads its errors). vi.resetModules() between two imports
// gives two module graphs, as coded-error.test.ts does.

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const coded = (code: string): NodeJS.ErrnoException => Object.assign(new Error(code), { code });

describe('the server-made mark across module graphs (#217 r2 (1))', () => {
  it('an error that one copy of the module marks is server-made to another copy', async () => {
    vi.resetModules();
    const serverGraph = await import('@/lib/agent-side/server-made');
    vi.resetModules();
    const routeGraph = await import('@/lib/agent-side/server-made');
    expect(routeGraph).not.toBe(serverGraph);
    const error = serverGraph.markServerMade(coded('EAGAIN'));
    expect(routeGraph.isServerMade(error)).toBe(true);
    expect(routeGraph.isSideEagain(error)).toBe(false);
    expect(routeGraph.isSideEagain(coded('EAGAIN'))).toBe(true);
  });

  it('a full stream table on the server\'s runner connection is server-made to the routes\' copy', async () => {
    vi.resetModules();
    const serverGraph = await import('@/lib/agent-side/runner-side');
    const { MAX_STREAMS } = await import('@/lib/agent-side/protocol');
    vi.resetModules();
    const routeGraph = await import('@/lib/agent-side/server-made');
    const socket = { write: () => true, destroy: () => {}, on: () => undefined };
    const connection = new serverGraph.RunnerConnection(socket, 4242, () => {}, serverGraph.RUNNER_TIMINGS);
    try {
      for (let i = 0; i < MAX_STREAMS; i += 1) connection.pty({ file: 'tmux', args: [], cols: 80, rows: 24 });
      let full: unknown = null;
      try {
        connection.pty({ file: 'tmux', args: [], cols: 80, rows: 24 });
      } catch (error) {
        full = error;
      }
      expect(full).toMatchObject({ code: 'EAGAIN' });
      expect(routeGraph.isServerMade(full)).toBe(true);
      expect(routeGraph.isSideEagain(full)).toBe(false);
    } finally {
      connection.close('test end');
    }
  });
});

describe('what carries the mark', () => {
  it('the error that was marked, and the same object given back', () => {
    const error = coded('ETIMEDOUT');
    expect(markServerMade(error)).toBe(error);
    expect(isServerMade(error)).toBe(true);
  });

  it('never a copy, a wire answer with the same code, a lookalike key, or a value that is no object', () => {
    const error = markServerMade(coded('EAGAIN'));
    expect(isServerMade({ ...error })).toBe(false);
    expect(isServerMade(structuredClone(error))).toBe(false);
    expect(isServerMade(JSON.parse(JSON.stringify({ code: 'EAGAIN', message: 'x' })))).toBe(false);
    expect(isServerMade({ code: 'EAGAIN', 'purplemux.agent-side.server-made': true })).toBe(false);
    for (const value of [null, undefined, 'EAGAIN', 11, true]) expect(isServerMade(value), String(value)).toBe(false);
  });

  it('the mark is not enumerable and changes nothing that is printed or sent', () => {
    const plain = coded('EAGAIN');
    const marked = markServerMade(coded('EAGAIN'));
    expect(Object.keys(marked)).toEqual(Object.keys(plain));
    expect(JSON.stringify(marked)).toBe(JSON.stringify(plain));
  });

  it('a mark inherited from a prototype is no mark', () => {
    const base = markServerMade({});
    expect(isServerMade(Object.create(base))).toBe(false);
  });

  it('a command that gave no exit code is this server\'s verdict, so its EAGAIN is no side answer', () => {
    const error = new CommandNotRunError(['git', 'status'], 'EAGAIN');
    expect(isServerMade(error)).toBe(true);
    expect(isSideEagain(error)).toBe(false);
  });
});

describe('an EAGAIN that the side answered (isSideEagain, #217 r2 (2))', () => {
  it.each([
    ['an EAGAIN from the side', coded('EAGAIN'), true],
    ['an EAGAIN this server made', markServerMade(coded('EAGAIN')), false],
    ['another code from the side', coded('ETIMEDOUT'), false],
    ['a code that is no string', { code: 11 }, false],
    ['null', null, false],
    ['a string', 'EAGAIN', false],
  ])('%s: %s', (_name, error, side) => {
    expect(isSideEagain(error)).toBe(side);
  });
});

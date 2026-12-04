import { beforeEach, describe, expect, it, vi } from 'vitest';

// S5b2-2d (#188 r1 (5), r2 (5)): only ps's own "no such process" (exit 1, no error text) proves that a process is gone.

const ps = vi.hoisted(() => ({ error: null as (Error & { code?: number | string; killed?: boolean }) | null, stderr: '' as string }));
vi.mock('@/lib/child-process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/child-process')>()),
  execFile: (_file: string, _args: string[], _options: unknown, callback: (error: Error | null, stdout: string, stderr: string) => void) => callback(ps.error, '', ps.stderr),
}));

const { processState } = await import('@/lib/process-utils');

beforeEach(() => { ps.error = null; ps.stderr = ''; });

describe('processState', () => {
  it.each([
    ['running', null, ''],
    ['gone', { code: 1, killed: false }, ''],
    ['unknown', { code: 1, killed: false }, 'ps: error while loading shared libraries: libproc2.so.0'],
    ['unknown', { code: 1, killed: true }, ''],
    ['unknown', { code: 'ENOENT' }, ''],
    ['unknown', { code: 2, killed: false }, ''],
  ] as const)('is %s for a ps result of %o with stderr "%s"', async (state, error, stderr) => {
    ps.stderr = stderr;
    ps.error = error && Object.assign(new Error('ps'), error);
    expect(await processState(4242)).toBe(state);
  });
});

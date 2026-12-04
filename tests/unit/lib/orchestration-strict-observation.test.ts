import { beforeEach, describe, expect, it, vi } from 'vitest';
const fixture = vi.hoisted(() => ({ output: '', failure: null as unknown, read: vi.fn() }));
// Node's execFile contract: the callback gets (error, stdout, stderr), and the call returns the child (its stdin is ended) before that.
vi.mock('child_process', () => ({
  execFile: (_bin: string, _args: string[], _opts: unknown, callback: (error: unknown, stdout: string, stderr: string) => void) => {
    const failure = fixture.failure as { stderr?: string } | null;
    const output = failure ? '' : fixture.output;
    queueMicrotask(() => callback(failure, output, failure?.stderr ?? ''));
    return { stdin: { on: () => {}, end: () => {} } };
  },
}));
vi.mock('fs/promises', () => ({ default: { readFile: fixture.read } }));
vi.mock('@/lib/platform', () => ({ isLinux: true }));
import { observeProcessExistence, observeProviderProcess } from '@/lib/process-utils';
import { observeSessionStrict, observeTabSessionsStrict } from '@/lib/tmux';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import type { IAgentProc, IAgentProcRequest } from '@/lib/agent-side/types';
beforeEach(() => { fixture.output = ''; fixture.failure = null; fixture.read.mockReset(); });
/** The process reads come from the agent side (S5b2-2b): a fake one answers them here. */
const procSide = (answer: (request: IAgentProcRequest) => Promise<IAgentProc>) => setAgentSide({ ...LOCAL_AGENT_SIDE, proc: answer });
const unsupported = () => Promise.reject(Object.assign(new Error('no runner'), { code: 'ERUNNERUNSUPPORTED' }));
describe('strict low-level runtime proof', () => {
  it('only accepts exact explicit missing-target responses as absent', async () => {
    for (const stderr of ["can't find session: target", "can't find window: target"]) {
      fixture.failure = { code: 1, stderr };
      expect(await observeSessionStrict('target')).toMatchObject({ state: 'absent' });
    }
    for (const error of [{ code: 1, stderr: 'no server running' }, { code: 1, stderr: "can't find session: other" }, { code: 1, stderr: "can't find window: other" }, { code: 1, stderr: "can't find window: target", killed: true }, { code: 'EACCES' }]) {
      fixture.failure = error; expect(await observeSessionStrict('target')).toMatchObject({ state: 'unknown' });
    }
  });
  it('proves a closed tab only when no session of it survives on a readable listing', async () => {
    fixture.output = 'pt-ws-a-pane-1-tab-other\npt-ws-b-pane-1-tab-x\n';
    expect(await observeTabSessionsStrict('ws-a', 'tab-x')).toMatchObject({ state: 'absent' });
    fixture.output = 'pt-ws-a-pane-9-tab-x\n';
    expect(await observeTabSessionsStrict('ws-a', 'tab-x')).toEqual({ state: 'present', sessions: ['pt-ws-a-pane-9-tab-x'] });
    fixture.failure = { code: 1, stderr: 'no server running on /tmp/tmux-1000/purple' };
    expect(await observeTabSessionsStrict('ws-a', 'tab-x')).toMatchObject({ state: 'absent' });
    for (const error of [{ code: 1, stderr: 'error connecting to /tmp/tmux-1000/purple' }, { code: 1, stderr: 'no server running on x', killed: true }, { code: 'EACCES' }]) {
      fixture.failure = error; expect(await observeTabSessionsStrict('ws-a', 'tab-x')).toMatchObject({ state: 'unknown' });
    }
  });
  it('requires an unambiguous matching session and pane identity', async () => {
    fixture.output = 'target\t%4\t40\n'; expect(await observeSessionStrict('target')).toMatchObject({ state: 'present', panePid: 40 });
    for (const output of ['', 'other\t%4\t40', 'target\t%4\t0', 'target\t%4\t40\ntarget\t%5\t41']) {
      fixture.output = output; expect(await observeSessionStrict('target')).toMatchObject({ state: 'unknown' });
    }
  });
  it('distinguishes a shell without a provider from unreadable process evidence', async () => {
    fixture.output = '40 1 bash';
    procSide(async ({ pid }) => ({ pid, gone: false, argv: ['/bin/bash'], startTime: '9' }));
    expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'absent' });
    procSide(async ({ pid }) => ({ pid, gone: false, argv: null, startTime: null }));
    expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'unknown' });
    procSide(async ({ pid }) => ({ pid, gone: true, argv: null, startTime: null }));
    expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'unknown' });
    procSide(unsupported);
    expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'unknown' });
    fixture.failure = new Error('timeout'); expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'unknown' });
  });
  it('binds the current provider PID and start generation; another session does not count', async () => {
    fixture.output = '40 1 bash\n41 40 claude\n50 1 claude';
    const asked: IAgentProcRequest[] = [];
    procSide(async (request) => {
      asked.push(request);
      return { pid: request.pid, gone: false, argv: [request.pid === 40 ? '/bin/bash' : '/bin/claude'], startTime: request.pid === 41 ? '123' : '9' };
    });
    expect(await observeProviderProcess(40, 'claude')).toEqual({ state: 'present', identity: '41:123:claude' });
    // One read per process: argv and the start time of the same process.
    expect(asked).toEqual([{ pid: 40, fields: ['argv', 'startTime'] }, { pid: 41, fields: ['argv', 'startTime'] }]);
    fixture.output = '40 1 bash\n50 1 claude'; expect(await observeProviderProcess(40, 'claude')).toMatchObject({ state: 'absent' });
    fixture.output = '41 1 claude';
    procSide(async ({ pid }) => ({ pid, gone: false, argv: ['/bin/claude'], startTime: null }));
    expect(await observeProviderProcess(41, 'claude')).toMatchObject({ state: 'unknown', reason: 'process start identity unavailable' });
  });
});
describe('observeProcessExistence through the agent side (S5b2-2b)', () => {
  it('gone is absent; a zombie is absent; a live process is present with its start time', async () => {
    procSide(async ({ pid }) => ({ pid, gone: true, state: null, startTime: null }));
    expect(await observeProcessExistence(42)).toEqual({ state: 'absent', reason: 'process absent' });
    procSide(async ({ pid }) => ({ pid, gone: false, state: 'Z', startTime: '7' }));
    expect(await observeProcessExistence(42)).toEqual({ state: 'absent', reason: 'process exited' });
    procSide(async ({ pid }) => ({ pid, gone: false, state: 'S', startTime: '7' }));
    expect(await observeProcessExistence(42)).toEqual({ state: 'present', identity: '42:7' });
  });

  it('a read the side cannot make is unknown, never absent', async () => {
    procSide(unsupported);
    expect(await observeProcessExistence(42)).toMatchObject({ state: 'unknown' });
    procSide(async ({ pid }) => ({ pid, gone: false, state: null, startTime: null }));
    expect(await observeProcessExistence(42)).toMatchObject({ state: 'unknown' });
    expect(await observeProcessExistence(1)).toMatchObject({ state: 'unknown' });
  });
});

import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ADR-0052: the server's install probe of claude on a remote host has three answers. Only ssh's own failure is
// "unknown" (the host is retried); any other failure of the lookup is "no" (the tab is skipped, nothing created).

const ssh = vi.hoisted(() => ({ runSsh: vi.fn(), calls: [] as string[] }));

vi.mock('@/lib/remote-host', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/remote-host')>();
  return { ...actual, runSsh: ssh.runSsh };
});

describe('the remote resume runtime (ADR-0052)', () => {
  beforeEach(() => {
    ssh.runSsh.mockReset();
  });

  it('claude found: yes; the lookup fails on the host: no; ssh fails or times out: unknown', async () => {
    const { defaultRemoteResumeDeps } = await import('@/lib/remote-resume-runtime');
    const deps = defaultRemoteResumeDeps();
    ssh.runSsh.mockResolvedValueOnce({ stdout: '', stderr: '' });
    expect(await deps.claudeInstalled('host-b')).toBe('yes');
    expect(ssh.runSsh).toHaveBeenCalledWith('host-b', expect.stringContaining('command -v claude'), expect.objectContaining({ timeoutMs: 10_000 }));
    ssh.runSsh.mockRejectedValueOnce(Object.assign(new Error('exit 1'), { code: 1 }));
    expect(await deps.claudeInstalled('host-b')).toBe('no');
    ssh.runSsh.mockRejectedValueOnce(Object.assign(new Error('ssh failed'), { code: 255 }));
    expect(await deps.claudeInstalled('host-b')).toBe('unknown');
    ssh.runSsh.mockRejectedValueOnce(Object.assign(new Error('timed out'), { killed: true }));
    expect(await deps.claudeInstalled('host-b')).toBe('unknown');
  });

  it('the pane read for a resume is the strict one: an ssh failure throws RemoteHostError, so the host is retried', async () => {
    const [{ defaultRemoteResumeDeps }, { registerSessionHost }] = await Promise.all([import('@/lib/remote-resume-runtime'), import('@/lib/session-host')]);
    const deps = defaultRemoteResumeDeps();
    registerSessionHost('pt-ws-a-pane-p-tab-r', 'host-b');
    ssh.runSsh.mockResolvedValueOnce({ stdout: 'zsh\n', stderr: '' });
    expect(await deps.paneCommand('pt-ws-a-pane-p-tab-r')).toBe('zsh');
    ssh.runSsh.mockRejectedValueOnce(Object.assign(new Error('ssh failed'), { code: 255 }));
    const err = await deps.paneCommand('pt-ws-a-pane-p-tab-r').catch((e: unknown) => e);
    expect(deps.isHostSilent(err)).toBe(true);
  });

  it('the server start is before now, from the process uptime', async () => {
    const { defaultRemoteResumeDeps } = await import('@/lib/remote-resume-runtime');
    const deps = defaultRemoteResumeDeps();
    expect(deps.serverStartedAt).toBeLessThanOrEqual(Date.now());
    const age = Date.now() - deps.serverStartedAt;
    expect(age).toBeGreaterThanOrEqual(Math.floor(process.uptime() * 1000) - 1000);
    expect(age).toBeLessThanOrEqual(Math.ceil(process.uptime() * 1000) + 1000);
  });

  it('a RemoteHostError is a silent host; any other error is not', async () => {
    const [{ defaultRemoteResumeDeps }, { RemoteHostError }] = await Promise.all([import('@/lib/remote-resume-runtime'), import('@/lib/remote-host')]);
    const deps = defaultRemoteResumeDeps();
    expect(deps.isHostSilent(new RemoteHostError('host-b', 'remote host host-b did not answer over ssh'))).toBe(true);
    expect(deps.isHostSilent(new Error('remote session broke'))).toBe(false);
  });
});

describe('the remote phase at boot (ADR-0052 §2, r1 finding 7)', () => {
  afterEach(() => vi.useRealTimers());

  const startDeps = () => {
    const closed: Array<(tabId: string) => void> = [];
    const deps = {
      run: vi.fn(async () => {}),
      onTabClosed: (handler: (tabId: string) => void) => { closed.push(handler); },
      clearRecord: vi.fn(),
    };
    return { deps, closeTab: (tabId: string) => { for (const handler of closed) handler(tabId); } };
  };
  const never = new Promise<never>(() => {});

  it('is never awaited by the boot: it returns at once, and a local resume that never ends holds back only the pass', async () => {
    vi.useFakeTimers();
    const { beginRemoteResume } = await import('@/lib/remote-resume-runtime');
    const { deps } = startDeps();
    expect(beginRemoteResume(never, Promise.resolve(), deps)).toBeUndefined();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(deps.run).not.toHaveBeenCalled();
  });

  it('runs after the local resume, and after the first spool drain when it comes first', async () => {
    vi.useFakeTimers();
    const { beginRemoteResume } = await import('@/lib/remote-resume-runtime');
    const { deps } = startDeps();
    let endLocal!: () => void;
    let drained!: () => void;
    beginRemoteResume(new Promise<void>((resolve) => { endLocal = resolve; }), new Promise<void>((resolve) => { drained = resolve; }), deps);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.run).not.toHaveBeenCalled();
    endLocal();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(deps.run).not.toHaveBeenCalled();
    drained();
    await vi.advanceTimersByTimeAsync(0);
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('waits at most 10 s for the spool drain; a local resume that failed still lets the pass run', async () => {
    vi.useFakeTimers();
    const { beginRemoteResume, SPOOL_WAIT_MS } = await import('@/lib/remote-resume-runtime');
    expect(SPOOL_WAIT_MS).toBe(10_000);
    const { deps } = startDeps();
    beginRemoteResume(Promise.reject(new Error('local resume broke')), never, deps);
    await vi.advanceTimersByTimeAsync(SPOOL_WAIT_MS - 1);
    expect(deps.run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(deps.run).toHaveBeenCalledTimes(1);
  });

  it('the record of a closed tab is cleared, from the start of the phase, before the pass runs', async () => {
    const { beginRemoteResume } = await import('@/lib/remote-resume-runtime');
    const { deps, closeTab } = startDeps();
    beginRemoteResume(never, never, deps);
    closeTab('tab-closed');
    expect(deps.clearRecord).toHaveBeenCalledWith('tab-closed');
  });

  it('the start of the server clears the served record on a real tab close, and a second start does nothing', async () => {
    const [{ startRemoteResume }, record, lifecycle] = await Promise.all([
      import('@/lib/remote-resume-runtime'), import('@/lib/remote-resume-record'), import('@/lib/tab-lifecycle'),
    ]);
    // The local resume never ends here, so no pass runs and no ssh call is made.
    startRemoteResume(never, never);
    startRemoteResume(never, never);
    record.setRemoteResumeRecord('tab-x', { outcome: 'retrying', reason: 'r', host: 'host-b', at: 1 });
    lifecycle.emitTabClosed({ workspaceId: 'ws-a', tabId: 'tab-x', sessionName: 'pt-ws-a-pane-p-tab-x', reason: 'layout-removed' });
    expect(record.remoteResumeRecordOf('tab-x')).toBeNull();
  });

  it('server.ts starts it after the local resume, with the spool drain, and does not await it', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../server.ts'), 'utf8');
    const local = source.indexOf('await autoResumeOnStartup();');
    const start = source.indexOf('startRemoteResume(localAutoResumeDone(), getStatusManager().bootHookSpoolDrained());');
    expect(local).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(local);
    expect(source).not.toMatch(/await\s+startRemoteResume/);
  });
});

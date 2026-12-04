import { beforeEach, describe, expect, it, vi } from 'vitest';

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

  it('a RemoteHostError is a silent host; any other error is not', async () => {
    const [{ defaultRemoteResumeDeps }, { RemoteHostError }] = await Promise.all([import('@/lib/remote-resume-runtime'), import('@/lib/remote-host')]);
    const deps = defaultRemoteResumeDeps();
    expect(deps.isHostSilent(new RemoteHostError('host-b', 'remote host host-b did not answer over ssh'))).toBe(true);
    expect(deps.isHostSilent(new Error('remote session broke'))).toBe(false);
  });
});

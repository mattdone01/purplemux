import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockHome = vi.hoisted(() => ({ value: '' }));
const processUtils = vi.hoisted(() => ({
  readChildPids: vi.fn(),
  getProcessArgs: vi.fn(),
  getProcessCwd: vi.fn(),
  getProcessStartTimeMs: vi.fn(),
  processState: vi.fn(),
}));

vi.mock('os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('os')>();
  return {
    ...actual,
    default: { ...actual, homedir: () => mockHome.value },
    homedir: () => mockHome.value,
  };
});

vi.mock('@/lib/process-utils', () => processUtils);

vi.mock('@/lib/providers/codex/preflight', () => ({
  runCodexPreflight: vi.fn(async () => ({
    installed: true,
    version: null,
    binaryPath: null,
  })),
}));

const writeCodexSession = async (home: string, sessionId: string, cwd: string): Promise<string> => {
  const now = new Date();
  const dayDir = path.join(
    home,
    '.codex',
    'sessions',
    String(now.getFullYear()),
    String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0'),
  );
  await fs.mkdir(dayDir, { recursive: true });
  const jsonlPath = path.join(dayDir, `rollout-${sessionId}.jsonl`);
  await fs.writeFile(jsonlPath, JSON.stringify({
    type: 'session_meta',
    timestamp: new Date(Date.now() - 5_000).toISOString(),
    payload: {
      id: sessionId,
      timestamp: new Date(Date.now() - 5_000).toISOString(),
      cwd,
    },
  }) + '\n');
  return jsonlPath;
};

describe('codex active session detection fallback', () => {
  beforeEach(async () => {
    vi.resetModules();
    vi.clearAllMocks();
    mockHome.value = await fs.mkdtemp(path.join(os.tmpdir(), 'purplemux-codex-home-'));
  });

  // later_codex_cwd_lookup_exec, ruled (b): codex has no cwd fallback. Two tabs can share a cwd (grok dropped its own in
  // #18 for that), and the newest rollout there can be another tab's session, a native subagent's or a codex exec run.
  // A codex with no session id in its arguments is running with no session until a hook names one.
  it('never attaches the newest session of the cwd, whatever the caller passes', async () => {
    const cwd = '/tmp/project-a';
    await writeCodexSession(mockHome.value, '55555555-5555-4555-8555-555555555555', cwd);

    processUtils.readChildPids.mockResolvedValue([1234]);
    processUtils.getProcessArgs.mockResolvedValue('codex');
    processUtils.getProcessCwd.mockResolvedValue(cwd);
    processUtils.getProcessStartTimeMs.mockResolvedValue(Date.now() - 10_000);

    const detection = await import('@/lib/providers/codex/session-detection');
    const { codexProvider } = await import('@/lib/providers/codex');
    // The old option, as a caller written before the ruling would still pass it, through the provider every caller uses.
    const legacy = { allowCwdFallback: true, tmuxSession: 'pt-ws-a-pane-1-tab-a' };
    for (const info of [
      await detection.detectActiveSession(999),
      await codexProvider.detectActiveSession(999),
      await codexProvider.detectActiveSession(999, undefined, legacy),
    ]) {
      expect(info).toMatchObject({ status: 'running', sessionId: null, jsonlPath: null, cwd, pid: 1234 });
    }
    expect(Object.keys(detection).filter((name) => /cwd/i.test(name))).toEqual([]);
  });
});

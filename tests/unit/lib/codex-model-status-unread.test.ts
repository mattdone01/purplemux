import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICodexActiveLaunch, ITab } from '@/types/terminal';

// later_codex_unread_proof: the model status read proves the tab's current generation. An unread proof holds nothing and
// is runtime-unavailable; a wrong process is launch-held; a generation held for an unread proof is proven again, and any
// other hold is launch-held with no proof.

const lifecycle = vi.hoisted(() => ({
  verifyCodexActiveRuntime: vi.fn(),
  settleCodexActiveProof: vi.fn(),
}));
vi.mock('@/lib/providers/codex/launch-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/providers/codex/launch-lifecycle')>()),
  ...lifecycle,
}));

const UNREAD = 'process-identity-unavailable';

const active = (overrides: Partial<ICodexActiveLaunch> = {}): ICodexActiveLaunch => ({
  generation: 'codex-g1', workspaceId: 'ws-test', tabId: 'tab-1', sessionName: 'pmux-tab-1', resumeSessionId: null,
  launchedConfig: { model: 'gpt-6-astra', effort: 'high' }, observationBoundary: null,
  launcher: { pid: 20, startedAtMs: 20_000 }, agent: { pid: 30, startedAtMs: 30_000 },
  phase: 'active', bootstrap: 'unused', confirmedAt: '2026-12-04T10:00:00.000Z', ...overrides,
});

const tabWith = (launch: ICodexActiveLaunch): ITab => ({
  id: 'tab-1', sessionName: 'pmux-tab-1', name: 'worker', order: 0, panelType: 'codex-cli',
  agentState: { providerId: 'codex', sessionId: null, jsonlPath: null, summary: null },
  agentLaunchConfig: { model: 'gpt-6-astra', effort: 'high' },
  codexLaunchRuntime: { active: launch },
});

describe('the model status of a Codex launch whose proof could not be read', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  const status = async (launch: ICodexActiveLaunch) => {
    const { getCodexModelStatus } = await import('@/lib/providers/codex/model-observation');
    return getCodexModelStatus(tabWith(launch));
  };

  it('an unread proof is runtime-unavailable, and it is settled as unread (which holds nothing)', async () => {
    const proof = { ok: false, reason: UNREAD };
    lifecycle.verifyCodexActiveRuntime.mockResolvedValue(proof);
    lifecycle.settleCodexActiveProof.mockResolvedValue(proof);
    const launch = active();
    expect(await status(launch)).toMatchObject({ status: 'unknown', reason: 'runtime-unavailable' });
    expect(lifecycle.settleCodexActiveProof).toHaveBeenCalledWith('ws-test', 'tab-1', launch, proof);
  });

  it('a wrong process is launch-held', async () => {
    const proof = { ok: false, reason: 'process-lineage-mismatch' };
    lifecycle.verifyCodexActiveRuntime.mockResolvedValue(proof);
    lifecycle.settleCodexActiveProof.mockResolvedValue(proof);
    expect(await status(active())).toMatchObject({ status: 'unknown', reason: 'launch-held' });
  });

  it('a settle that fails is launch-held, never a model read', async () => {
    lifecycle.verifyCodexActiveRuntime.mockResolvedValue({ ok: true });
    lifecycle.settleCodexActiveProof.mockRejectedValue(new Error('layout write failed'));
    expect(await status(active())).toMatchObject({ status: 'unknown', reason: 'launch-held' });
  });

  it('a generation held for an unread proof is proven again; a good proof goes on to the observation', async () => {
    lifecycle.verifyCodexActiveRuntime.mockResolvedValue({ ok: true });
    lifecycle.settleCodexActiveProof.mockResolvedValue({ ok: true });
    expect(await status(active({ phase: 'held', heldReason: UNREAD }))).toMatchObject({ status: 'unknown', reason: 'awaiting-first-turn' });
    expect(lifecycle.verifyCodexActiveRuntime).toHaveBeenCalledOnce();
  });

  it('a generation held for a wrong process is launch-held with no proof', async () => {
    expect(await status(active({ phase: 'held', heldReason: 'competing-agent-process' }))).toMatchObject({ status: 'unknown', reason: 'launch-held' });
    expect(lifecycle.verifyCodexActiveRuntime).not.toHaveBeenCalled();
  });
});

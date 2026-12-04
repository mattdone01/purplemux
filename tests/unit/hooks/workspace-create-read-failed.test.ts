import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #191 r1 (1): the workspace-create toast names an agent check that could not be read in words, never as the
// contract's read-failed token.

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('sonner', () => ({ toast }));

import useWorkspaceStore from '@/hooks/use-workspace-store';
import { setMessages } from '@/lib/i18n';
import toolsRequired from '../../../messages/en/toolsRequired.json';

const answer = (status: number, body: unknown) =>
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

describe('createWorkspace on a refused create', () => {
  beforeEach(() => {
    toast.error.mockReset();
    setMessages({ en: { toolsRequired } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('a read-failed agent check shows the preflight sentence', async () => {
    answer(503, { error: 'read-failed', code: 'EACCES', providerId: 'claude', providerDisplayName: 'Claude Code' });
    expect(await useWorkspaceStore.getState().createWorkspace('/srv/project')).toBeNull();
    expect(toast.error.mock.calls).toEqual([[toolsRequired.preflightFailedDescription]]);
  });

  it("another refusal shows the server's own sentence", async () => {
    answer(400, { error: 'Directory does not exist' });
    expect(await useWorkspaceStore.getState().createWorkspace('/srv/none')).toBeNull();
    expect(toast.error.mock.calls).toEqual([['Directory does not exist']]);
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';

// Token scoping: auth.* and deploy.* are admin-only fleet keys, and each write is checked against the key's grammar.

let directory = '';
let home: ReturnType<typeof vi.spyOn>;
const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
const orchestrator: ICaller = {
  scope: { type: 'workspace', workspaceId: 'ws-a' } as ICaller['scope'], workspaceId: 'ws-a', tabId: 'tab-o', tabName: 'o', verified: true, identity: 'launch', admin: false,
};
const authority = { isWorkspaceOrchestrator: vi.fn(async () => true), now: () => 1 };

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-token-scope-keys-'));
  home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
  delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
});

afterEach(() => {
  home.mockRestore();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('the token scoping fleet keys', () => {
  it.each(['off', 'warn', 'block'])('the admin token sets auth.token-file.mode to %s', async (mode) => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(admin, 'auth.token-file.mode', { value: mode }, authority)).resolves.toBeTruthy();
  });

  it('refuses a mode off the list, and a key under auth. that nothing reads', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(admin, 'auth.token-file.mode', { value: 'strict' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: 'auth.token-file.mode must be off, warn, block, got "strict"' });
    await expect(putValue(admin, 'auth.other', { value: 'x' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: 'auth.other is not a key: auth.token-file.mode' });
    await expect(putValue(admin, 'deploy.other', { value: 'x' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: 'deploy.other is not a key: deploy.deployer' });
  });

  it.each(['auth.token-file.mode', 'deploy.deployer'])('a workspace orchestrator cannot set %s', async (key) => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(orchestrator, key, { value: 'warn' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

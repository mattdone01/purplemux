import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ICaller } from '@/lib/caller';

// mc-receipts R2: `note.role-name.mode` is off, warn or block; the admin token alone writes it; the notes service reads
// it at each send, unset as warn.

let directory = '';
let home: ReturnType<typeof vi.spyOn>;
const admin: ICaller = { scope: { type: 'admin' } as ICaller['scope'], workspaceId: null, tabId: null, tabName: null, verified: false, identity: 'none', admin: true };
const orchestrator: ICaller = {
  scope: { type: 'workspace', workspaceId: 'ws-a' } as ICaller['scope'], workspaceId: 'ws-a', tabId: 'tab-o', tabName: 'o', verified: true, identity: 'launch', admin: false,
};
const authority = { isWorkspaceOrchestrator: vi.fn(async () => true), now: () => 1 };

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-role-name-key-'));
  home = vi.spyOn(os, 'homedir').mockReturnValue(directory);
  delete (globalThis as Record<string, unknown>).__ptFleetConfigLock;
});

afterEach(() => {
  home.mockRestore();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('note.role-name.mode (mc-receipts R2)', () => {
  it('the admin token sets off, warn or block, and the value reads back as set', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    const { readFleetConfig, valueOf } = await import('@/lib/fleet-config-store');
    const { parseRoleNameMode } = await import('@/lib/role-holders');
    for (const mode of ['off', 'warn', 'block']) {
      await putValue(admin, 'note.role-name.mode', { value: mode }, authority);
      expect(parseRoleNameMode(valueOf(await readFleetConfig(), 'note.role-name.mode')?.value ?? null)).toBe(mode);
    }
  });

  it('refuses another value, another note.* key, and a workspace orchestrator', async () => {
    const { putValue } = await import('@/lib/fleet-config-http');
    await expect(putValue(admin, 'note.role-name.mode', { value: 'loud' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: 'note.role-name.mode must be off, warn, block, got "loud"' });
    await expect(putValue(admin, 'note.role-name.modes', { value: 'block' }, authority))
      .rejects.toMatchObject({ code: 'config-invalid', message: 'note.role-name.modes is not a key: note.role-name.mode' });
    await expect(putValue(orchestrator, 'note.role-name.mode', { value: 'off' }, authority)).rejects.toMatchObject({ code: 'forbidden' });
  });
});

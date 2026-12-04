import fs from 'fs';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// resolveCliScope (token scoping): a service token resolves only on a route it was issued for, and a token the CLI
// read from a file is admitted, logged or refused by auth.token-file.mode.

const gate = vi.hoisted(() => ({ mode: 'warn' as 'off' | 'warn' | 'block', uses: [] as string[] }));
vi.mock('@/lib/cli-token', () => ({ verifyTokenValue: (v: string) => v === 'admin-token' }));
vi.mock('@/lib/tab-token', () => ({ resolveTabToken: () => null, notePresented: vi.fn(), tokenOrigin: () => 'launch' }));
vi.mock('@/lib/token-scope-config', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/token-scope-config')>()),
  noteTokenFileUse: (kind: string, measured: string) => {
    gate.uses.push(`${kind} ${measured}`);
    return gate.mode;
  },
}));

const req = (token: string, method: string, url: string, headers: Record<string, string> = {}) =>
  ({ method, url, headers: { 'x-pmux-token': token, ...headers } }) as unknown as NextApiRequest;

const response = () => {
  const headers: Record<string, string> = {};
  return { headers, res: { headersSent: false, setHeader: (k: string, v: string) => { headers[k] = v; } } as unknown as NextApiResponse };
};

const load = async () => {
  vi.resetModules();
  const g = globalThis as Record<string, unknown>;
  delete g.__ptServiceTokens;
  delete g.__ptWorkspaceTokens;
  return { scope: await import('@/lib/workspace-token'), svc: await import('@/lib/service-token') };
};

describe('resolveCliScope: service tokens and the token-file gate', () => {
  beforeEach(() => {
    gate.mode = 'warn';
    gate.uses = [];
    fs.rmSync(path.join(os.homedir(), '.purplemux'), { recursive: true, force: true });
  });

  it('resolves a service token on a route it was issued for, as type service with its name', async () => {
    const { scope, svc } = await load();
    const { token } = svc.issueServiceToken({ name: 'board-collect', routes: ['tabs'], createdBy: 'admin' });
    expect(scope.resolveCliScope(req(token, 'GET', '/api/cli/tabs'))).toEqual({ type: 'service', name: 'board-collect' });
  });

  it('refuses a service token off its routes, and the refusal header names the route and the list', async () => {
    const { scope, svc } = await load();
    const { token } = svc.issueServiceToken({ name: 'board-collect', routes: ['tabs'], createdBy: 'admin' });
    const { headers, res } = response();
    expect(scope.resolveCliScope(req(token, 'POST', '/api/cli/tabs/tab-a/send'), { response: res })).toBeNull();
    expect(headers['X-Pmux-Refusal']).toBe('service token board-collect may not call POST /api/cli/tabs/tab-a/send; its routes: tabs');
  });

  it('resolves no unknown pmsv_ token, and never falls through to another kind', async () => {
    const { scope } = await load();
    expect(scope.resolveCliScope(req(`pmsv_x1_${'0'.repeat(64)}`, 'GET', '/api/cli/tabs'))).toBeNull();
  });

  it('admits the admin token without the file mark and logs nothing', async () => {
    const { scope } = await load();
    expect(scope.resolveCliScope(req('admin-token', 'GET', '/api/cli/tabs'))).toEqual({ type: 'admin' });
    expect(gate.uses).toEqual([]);
  });

  it.each(['warn', 'off'] as const)('admits a file-read admin token in %s mode and counts the use', async (mode) => {
    gate.mode = mode;
    const { scope } = await load();
    expect(scope.resolveCliScope(req('admin-token', 'GET', '/api/cli/tabs?x=1', { 'x-pmux-token-source': 'file' }))).toEqual({ type: 'admin' });
    expect(gate.uses).toEqual(['admin GET /api/cli/tabs']);
  });

  it('refuses a file-read admin or workspace token in block mode, naming the rule', async () => {
    gate.mode = 'block';
    const { scope } = await load();
    fs.mkdirSync(path.join(os.homedir(), '.purplemux'), { recursive: true });
    fs.writeFileSync(path.join(os.homedir(), '.purplemux', 'workspace-tokens.json'), JSON.stringify({ 'ws-a': 'w'.repeat(64) }));
    const admin = response();
    expect(scope.resolveCliScope(req('admin-token', 'GET', '/api/cli/tabs', { 'x-pmux-token-source': 'file' }), { response: admin.res })).toBeNull();
    expect(admin.headers['X-Pmux-Refusal']).toContain('auth.token-file.mode is block: a admin token read from a file is refused for GET /api/cli/tabs');
    const ws = response();
    expect(scope.resolveCliScope(req('w'.repeat(64), 'GET', '/api/cli/tabs', { 'x-pmux-token-source': 'file' }), { response: ws.res })).toBeNull();
    expect(ws.headers['X-Pmux-Refusal']).toContain('a workspace token read from a file');
    expect(scope.resolveCliScope(req('w'.repeat(64), 'GET', '/api/cli/tabs'))).toEqual({ type: 'workspace', workspaceId: 'ws-a' });
  });
});

describe('resolveCaller: a service token', () => {
  it('is no tab, no human and no admin, and reads the fleet', async () => {
    const { svc } = await load();
    const { token } = svc.issueServiceToken({ name: 'board-collect', routes: ['watches'], createdBy: 'admin' });
    const { resolveCaller, readsFleet } = await import('@/lib/caller');
    const caller = await resolveCaller(req(token, 'GET', '/api/cli/watches'));
    expect(caller).toMatchObject({ workspaceId: null, tabId: null, verified: false, identity: 'none', admin: false, service: 'board-collect' });
    expect(readsFleet(caller!)).toBe(true);
    expect(readsFleet({ admin: false })).toBe(false);
  });
});

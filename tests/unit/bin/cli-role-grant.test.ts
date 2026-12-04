import { execFile } from 'child_process';
import { createServer } from 'http';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';
import { roleShowLine, type TRoleResolution } from '@/lib/role-holders';

// mc-receipts R7: `purplemux role grant`, the owner-answer setter in config list and history, and the role show line the
// server reads back, against a stub server. Every row is invented.

const run = promisify(execFile);
const cli = path.resolve('bin/cli.js');
const servers: ReturnType<typeof createServer>[] = [];
const callerFreeEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PMUX_'))),
  NODE_ENV: process.env.NODE_ENV,
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  })));
});

interface IRouted { status?: number; body: unknown }

const runRouted = async (args: string[], route: (method: string, url: string, body: unknown) => IRouted) => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) as unknown : null;
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      const answer = route(request.method ?? '', request.url ?? '', body);
      response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a port');
  try {
    const result = await run(process.execPath, [cli, ...args], { env: { ...callerFreeEnv(), PMUX_PORT: String(address.port), PMUX_TOKEN: 'test-token' } });
    return { stdout: result.stdout, stderr: result.stderr, code: 0, requests };
  } catch (error) {
    const failed = error as { stdout: string; stderr: string; code: number };
    return { stdout: failed.stdout, stderr: failed.stderr, code: failed.code, requests };
  }
};

const CURRENT = 'owner-chat: nobody (owner-chat-unset: the fleet key mission.opener.owner-chat is not set) — source fleet-config:mission.opener.owner-chat';

describe('purplemux role grant', () => {
  it('--value posts the key and value, and prints the item and the role now', async () => {
    const result = await runRouted(['role', 'grant', 'owner-chat', '--value', 'ws-oc/tab-oc'], () => ({
      status: 201,
      body: { itemId: 'role-grant-0123456789abcdef01234567', workspaceId: 'ws-desk', runId: 'run-desk', key: 'mission.opener.owner-chat', value: 'ws-oc/tab-oc', current: CURRENT },
    }));
    expect(result.code).toBe(0);
    expect(result.requests).toEqual([{ method: 'POST', url: '/api/cli/roles/grants', body: { key: 'mission.opener.owner-chat', value: 'ws-oc/tab-oc' } }]);
    expect(result.stdout).toBe([
      'role grant role-grant-0123456789abcdef01234567 opened: mission.opener.owner-chat = ws-oc/tab-oc on ws-desk; the owner answers it in Mission Control, and only the owner\'s Yes writes the key',
      `  now: ${CURRENT}`,
      '',
    ].join('\n'));
  });

  it('--unset posts value null', async () => {
    const result = await runRouted(['role', 'grant', 'owner-chat', '--unset'], () => ({
      status: 201, body: { itemId: 'role-grant-x', workspaceId: 'ws-oc', runId: 'r', key: 'mission.opener.owner-chat', value: null, current: CURRENT },
    }));
    expect(result.requests[0].body).toEqual({ key: 'mission.opener.owner-chat', value: null });
    expect(result.stdout).toContain('opened: mission.opener.owner-chat unset on ws-oc;');
  });

  it.each([
    [['role', 'grant', 'owner-chat'], 'role grant needs one of --value WS/TAB or --unset'],
    [['role', 'grant', 'owner-chat', '--value', 'ws-a/tab-a', '--unset'], 'role grant needs one of --value WS/TAB or --unset'],
    [['role', 'grant', '--unset'], 'role grant needs one role'],
    [['role', 'grant', 'scrum-master', '--unset'], 'saw role "scrum-master"; a grant sets only owner-chat'],
  ])('refuses %j before any request (exit 2)', async (args, message) => {
    const result = await runRouted(args, () => ({ body: {} }));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain(message);
    expect(result.requests).toEqual([]);
  });

  it.each([
    [409, 'role-grant-refused', 'mission.opener.owner-chat already holds ws-oc/tab-oc', 3],
    [400, 'role-grant-invalid', 'mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "x"', 2],
    [403, 'forbidden', 'owner-chat is held by ws-oc/tab-oc, live; only that tab opens a role grant while it holds the role', 3],
  ])('a %i %s exits %i with the server\'s words', async (status, code, error, exit) => {
    const result = await runRouted(['role', 'grant', 'owner-chat', '--value', 'ws-oc/tab-oc'], () => ({ status, body: { code, error } }));
    expect(result.code).toBe(exit);
    expect(result.stderr).toContain(error);
  });
});

describe('the owner-answer setter', () => {
  const setBy = { workspaceId: null, tabId: null, admin: false, role: 'owner-answer', answerId: 'ans-0123' };

  it('config list prints owner-answer:<answerId>', async () => {
    const result = await runRouted(['config', 'list'], () => ({
      body: { values: { 'mission.opener.owner-chat': { value: 'ws-oc/tab-oc', version: 1, setAt: Date.UTC(2026, 11, 3, 22), setBy } } },
    }));
    expect(result.stdout).toBe('mission.opener.owner-chat=ws-oc/tab-oc  v1  set 2026-12-03T22:00:00.000Z by owner-answer:ans-0123\n');
  });

  it('config history prints owner-answer:<answerId> beside the reason', async () => {
    const result = await runRouted(['config', 'history'], () => ({
      body: { history: [{ key: 'mission.opener.owner-chat', oldValue: null, newValue: 'ws-oc/tab-oc', version: 1, at: Date.UTC(2026, 11, 3, 22), by: setBy,
        reason: 'owner answer ans-0123 on Mission Control item role-grant-x' }] },
    }));
    expect(result.stdout).toContain('by owner-answer:ans-0123  reason: owner answer ans-0123 on Mission Control item role-grant-x');
  });
});

describe('role show and the server\'s read-back print the same line', () => {
  it.each<TRoleResolution>([
    { role: 'owner-chat', status: 'held', source: 'fleet-config:mission.opener.owner-chat',
      holder: { workspaceId: 'ws-oc', workspaceName: 'Invented Owner Chat', tabId: 'tab-oc', tabName: 'Owner', live: true } },
    { role: 'owner-chat', status: 'held', source: 'fleet-config:mission.opener.owner-chat',
      holder: { workspaceId: 'ws-oc', workspaceName: null, tabId: 'tab-oc', tabName: null, live: false } },
    { role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'the fleet key mission.opener.owner-chat is not set',
      source: 'fleet-config:mission.opener.owner-chat', workspaceId: null },
  ])('%#', async (resolution) => {
    const result = await runRouted(['role', 'show', 'owner-chat'], () => ({ body: { roles: [resolution] } }));
    expect(result.stdout).toBe(`${roleShowLine(resolution)}\n`);
  });
});

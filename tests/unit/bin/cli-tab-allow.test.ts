import { execFile } from 'child_process';
import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// G2: `tab allow` sets, clears and shows a tab's allow-list (fleet key tab-send.allow.<TAB_ID>); a send the list
// refuses exits 3 with the server's measurement.

const ENTRY = path.resolve('bin/purplemux.js');
const run = promisify(execFile);

interface IRequest { method: string; url: string; body: unknown }

describe('purplemux tab allow (G2)', { timeout: 30_000 }, () => {
  let server: http.Server;
  let port = 0;
  let home = '';
  let requests: IRequest[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };

  beforeEach(async () => {
    requests = [];
    reply = { status: 200, body: { key: 'tab-send.allow.tab-1', version: 1 } };
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cli-allow-'));
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => { raw += d; });
      req.on('end', () => {
        requests.push({ method: req.method ?? '', url: req.url ?? '', body: raw ? JSON.parse(raw) : null });
        res.writeHead(reply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(reply.body));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await fs.rm(home, { recursive: true, force: true });
  });

  const cli = async (args: string[]) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [ENTRY, ...args], {
        env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: home, NO_UPDATE_NOTIFIER: '1', PMUX_PORT: String(port), PMUX_TOKEN: 'ws-token' },
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const f = err as { code?: number; stdout?: string; stderr?: string };
      return { code: f.code ?? -1, stdout: f.stdout ?? '', stderr: f.stderr ?? '' };
    }
  };

  it('--set writes the fleet key with the list and the reason', async () => {
    const { code } = await cli(['tab', 'allow', '-w', 'ws-A', 'tab-1', '--set', 'ws-pay1/tab-lead=STOP:,owner=*', '--reason', 'owner plan 7']);
    expect(code).toBe(0);
    expect(requests).toEqual([{ method: 'PUT', url: '/api/cli/fleet-config/tab-send.allow.tab-1', body: { value: 'ws-pay1/tab-lead=STOP:,owner=*', reason: 'owner plan 7' } }]);
  });

  it('--clear unsets the key', async () => {
    const { code } = await cli(['tab', 'allow', '-w', 'ws-A', 'tab-1', '--clear']);
    expect(code).toBe(0);
    expect(requests).toEqual([{ method: 'DELETE', url: '/api/cli/fleet-config/tab-send.allow.tab-1', body: {} }]);
  });

  it('with no flag, shows the list and mode from tab status', async () => {
    reply = { status: 200, body: { tabId: 'tab-1', allowList: { mode: 'warn', list: 'owner=*', entries: 1 } } };
    const { code, stdout } = await cli(['tab', 'allow', '-w', 'ws-A', 'tab-1']);
    expect(code).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/api/cli/tabs/tab-1/status?workspaceId=ws-A' });
    expect(JSON.parse(stdout)).toEqual({ tabId: 'tab-1', allowList: { mode: 'warn', list: 'owner=*', entries: 1 } });
  });

  it('refuses --set with --clear, and a missing tab id, with no request', async () => {
    expect((await cli(['tab', 'allow', '-w', 'ws-A', 'tab-1', '--set', 'owner=*', '--clear'])).code).toBe(2);
    expect((await cli(['tab', 'allow', '-w', 'ws-A'])).code).toBe(2);
    expect(requests).toEqual([]);
  });

  it('a send the list refuses exits 3 and prints what was measured', async () => {
    reply = { status: 403, body: { error: 'tab-1 takes only its allow-list: sender ws-A/tab-9, first line "hi"; allowed: owner=*', code: 'allow-list-refused' } };
    const { code, stderr } = await cli(['tab', 'send', '-w', 'ws-A', 'tab-1', 'hi']);
    expect(code).toBe(3);
    expect(stderr).toContain('sender ws-A/tab-9, first line "hi"; allowed: owner=*');
  });
});

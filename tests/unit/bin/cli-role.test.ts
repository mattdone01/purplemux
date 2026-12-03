import { execFile } from 'child_process';
import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// mc-receipts R2: `note send --to-role`, `role show`, `tab address --role` and the `note list --from-me` stamp rows,
// against a stub server that records each request.

const ENTRY = path.resolve('bin/purplemux.js');
const run = promisify(execFile);

interface IRequest { method: string; url: string; body: unknown }

const T = Date.parse('2026-12-03T22:27:00.000Z');

describe('purplemux roles and note stamps (mc-receipts R2)', { timeout: 30_000 }, () => {
  let server: http.Server;
  let port = 0;
  let home = '';
  let requests: IRequest[] = [];
  let reply: { status: number; body: unknown } = { status: 200, body: {} };

  beforeEach(async () => {
    requests = [];
    reply = { status: 200, body: {} };
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cli-role-'));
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

  const cli = async (args: string[], env: Record<string, string> = {}) => {
    try {
      const { stdout, stderr } = await run(process.execPath, [ENTRY, ...args], {
        env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: home, NO_UPDATE_NOTIFIER: '1', PMUX_PORT: String(port), PMUX_TOKEN: 'ws-token', ...env },
      });
      return { code: 0, stdout, stderr };
    } catch (err) {
      const f = err as { code?: number; stdout?: string; stderr?: string };
      return { code: f.code ?? -1, stdout: f.stdout ?? '', stderr: f.stderr ?? '' };
    }
  };

  const bodyFile = async () => {
    const file = path.join(home, 'body.md');
    await fs.writeFile(file, 'the body');
    return file;
  };

  it('note send --to-role scrum-master posts toRole and prints the holder and its source', async () => {
    reply = { status: 200, body: { note: { id: 'n-abcd1', recipient: { role: 'scrum-master', status: 'held', workspaceId: 'ws-SpQPPj',
      workspaceName: 'Flow', tabId: 'tab-dBMEnw', tabName: null, live: true, source: 'portfolio-selection' } } } };
    const { code, stderr } = await cli(['note', 'send', '--to-role', 'scrum-master', '--subject', 's', '-f', await bodyFile()]);
    expect(code).toBe(0);
    expect(requests).toEqual([{ method: 'POST', url: '/api/cli/notes', body: { subject: 's', body: 'the body', toRole: 'scrum-master' } }]);
    expect(stderr).toContain('note n-abcd1 to scrum-master: ws-SpQPPj/tab-dBMEnw (Flow) — source portfolio-selection');
  });

  it('prints an unheld role and a name-trap warning on stderr', async () => {
    reply = { status: 200, body: { note: { id: 'n-abcd2', roleNameWarning: 'workspace "Scrum Master" (ws-lfWyYT) does not hold scrum-master; holder ws-SpQPPj/tab-dBMEnw (Flow): use --to-role scrum-master' } } };
    const warned = await cli(['note', 'send', '--to-workspace', 'ws-lfWyYT', '--subject', 's', '-f', await bodyFile()]);
    expect(warned.stderr).toContain('warning: workspace "Scrum Master" (ws-lfWyYT) does not hold scrum-master;');
    reply = { status: 200, body: { note: { id: 'n-abcd3', recipient: { role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset',
      detail: 'the fleet key mission.opener.owner-chat is not set', source: 'fleet-config:mission.opener.owner-chat' } } } };
    const unheld = await cli(['note', 'send', '--to-role', 'owner-chat', '--subject', 's', '-f', await bodyFile()]);
    expect(unheld.stderr).toContain('note n-abcd3 to owner-chat: nobody holds it (owner-chat-unset: the fleet key mission.opener.owner-chat is not set)');
  });

  it('a 409 note-role-name exits 3', async () => {
    reply = { status: 409, body: { code: 'note-role-name', error: 'workspace "Scrum Master" (ws-lfWyYT) does not hold scrum-master' } };
    const { code, stderr } = await cli(['note', 'send', '--to-workspace', 'ws-lfWyYT', '--subject', 's', '-f', await bodyFile()]);
    expect(code).toBe(3);
    expect(stderr).toContain('note-role-name');
  });

  it('--to-role orchestrator takes -w WS, else PMUX_WORKSPACE_ID; refuses bad shapes with no request', async () => {
    reply = { status: 200, body: { note: { id: 'n-abcd4' } } };
    const file = await bodyFile();
    expect((await cli(['note', 'send', '--to-role', 'orchestrator', '-w', 'ws-L-ii_b', '--subject', 's', '-f', file])).code).toBe(0);
    expect(requests[0].body).toMatchObject({ toRole: 'orchestrator', roleWorkspace: 'ws-L-ii_b' });
    expect((await cli(['note', 'send', '--to-role', 'orchestrator', '--subject', 's', '-f', file], { PMUX_WORKSPACE_ID: 'ws-own' })).code).toBe(0);
    expect(requests[1].body).toMatchObject({ toRole: 'orchestrator', roleWorkspace: 'ws-own' });
    requests = [];
    expect((await cli(['note', 'send', '--to-role', 'orchestrator', '--subject', 's', '-f', file])).code).toBe(2);
    expect((await cli(['note', 'send', '--to-role', 'scrum-master', '-w', 'ws-x', '--subject', 's', '-f', file])).code).toBe(2);
    expect((await cli(['note', 'send', '--to-role', 'Scrum Master', '--subject', 's', '-f', file])).code).toBe(2);
    expect((await cli(['note', 'send', '--to-role', 'scrum-master', '--to-workspace', 'ws-x', '--subject', 's', '-f', file])).code).toBe(2);
    expect(requests).toEqual([]);
  });

  it('note list --from-me keeps the JSON on stdout and prints SENT, RECEIVED and APPLIED rows on stderr', async () => {
    const notes = [
      { id: 'n-aaaa1', subject: 'receipts design', stamps: { sentAt: T, deliveredAt: null, receivedAt: T + 60_000,
        receivedBy: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }, receivedVia: 'list', appliedAt: null, appliedBy: null, receipt: null } },
      { id: 'n-aaaa2', subject: 'gates', stamps: { sentAt: T, deliveredAt: T + 1, receivedAt: T + 120_000,
        receivedBy: { workspaceId: 'ws-SpQPPj', tabId: 'tab-dBMEnw' }, receivedVia: 'ack', appliedAt: T + 120_000, appliedBy: null, receipt: 'applied: deployed' } },
      { id: 'n-aaaa3', subject: 'not read', stamps: { sentAt: T, deliveredAt: null, receivedAt: null, receivedBy: null, receivedVia: null,
        appliedAt: null, appliedBy: null, receipt: null } },
    ];
    reply = { status: 200, body: { notes } };
    const { code, stdout, stderr } = await cli(['note', 'list', '--from-me']);
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ notes });
    const lines = stderr.trimEnd().split('\n');
    expect(lines[0]).toMatch(/^NOTE\s+SENT\s+RECEIVED\s+APPLIED\s+SUBJECT$/);
    expect(lines[1]).toMatch(/^n-aaaa1\s+2026-12-03 22:27Z\s+2026-12-03 22:28Z by ws-SpQPPj\/tab-dBMEnw \(list\)\s+—\s+receipts design$/);
    expect(lines[2]).toMatch(/^n-aaaa2\s+2026-12-03 22:27Z\s+2026-12-03 22:29Z by ws-SpQPPj\/tab-dBMEnw \(ack\)\s+2026-12-03 22:29Z: applied: deployed\s+gates$/);
    expect(lines[3]).toMatch(/^n-aaaa3\s+2026-12-03 22:27Z\s+—\s+—\s+not read$/);
    const plain = await cli(['note', 'list', '--to-me']);
    expect(plain.stderr).toBe('');
  });

  it('role show prints each role, holder and source, or nobody with the reason; --json prints the body', async () => {
    const body = { roles: [
      { role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'the fleet key mission.opener.owner-chat is not set',
        source: 'fleet-config:mission.opener.owner-chat', workspaceId: 'ws-L-ii_b' },
      { role: 'scrum-master', status: 'held', source: 'portfolio-selection',
        holder: { workspaceId: 'ws-SpQPPj', workspaceName: 'Flow', tabId: 'tab-dBMEnw', tabName: 'scrum', live: true } },
    ] };
    reply = { status: 200, body };
    const { code, stdout } = await cli(['role', 'show'], { PMUX_WORKSPACE_ID: 'ws-L-ii_b' });
    expect(code).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/api/cli/roles?workspaceId=ws-L-ii_b' });
    expect(stdout).toBe('owner-chat: nobody (owner-chat-unset: the fleet key mission.opener.owner-chat is not set) — source fleet-config:mission.opener.owner-chat\n'
      + 'scrum-master: ws-SpQPPj/tab-dBMEnw (Flow / scrum), live — source portfolio-selection\n');
    const json = await cli(['role', 'show', 'orchestrator', '-w', 'ws-SpQPPj', '--json']);
    expect(requests[1].url).toBe('/api/cli/roles?role=orchestrator&workspaceId=ws-SpQPPj');
    expect(JSON.parse(json.stdout)).toEqual(body);
    requests = [];
    expect((await cli(['role', 'show', 'Scrum Master'])).code).toBe(2);
    expect((await cli(['role', 'list'])).code).toBe(2);
    expect(requests).toEqual([]);
  });

  it('tab address --role asks the role route; role-unheld exits 3 with the hint', async () => {
    reply = { status: 200, body: { address: 'uds:/tmp/s', role: 'scrum-master' } };
    expect((await cli(['tab', 'address', '--role', 'scrum-master'])).code).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'GET', url: '/api/cli/roles/address?role=scrum-master' });
    reply = { status: 409, body: { code: 'role-unheld', error: 'nobody holds owner-chat: x', hint: 'use `purplemux note send --to-role owner-chat`; a note waits for a holder' } };
    const unheld = await cli(['tab', 'address', '--role', 'owner-chat', '-w', 'ws-L-ii_b']);
    expect(unheld.code).toBe(3);
    expect(requests[1].url).toBe('/api/cli/roles/address?role=owner-chat&workspaceId=ws-L-ii_b');
    expect(unheld.stderr).toContain('hint: use `purplemux note send --to-role owner-chat`');
    requests = [];
    expect((await cli(['tab', 'address', '--role', 'scrum-master', 'tab-x'])).code).toBe(2);
    expect((await cli(['tab', 'address', '--role', 'boss'])).code).toBe(2);
    expect(requests).toEqual([]);
  });
});

import { execFile } from 'child_process';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

// Token scoping, the CLI side: PMUX_TAB_TOKEN > --token-file (a service token) > PMUX_TOKEN; a token file
// on disk only behind them, marked X-Pmux-Token-Source: file; else exit 3 no-token with nothing sent.

const ENTRY = path.resolve('bin/purplemux.js');
const run = promisify(execFile);

interface IRecorded { method: string; url: string; headers: http.IncomingHttpHeaders; body: unknown }

let server: http.Server;
let port = 0;
const requests: IRecorded[] = [];
let reply: (req: IRecorded, res: http.ServerResponse) => void = (_req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ workspaces: [] }));
};
let home = '';

const SERVICE = `pmsv_board-collect_${'ab'.repeat(32)}`;

const cli = async (args: string[], env: Record<string, string> = {}) => {
  try {
    const { stdout, stderr } = await run(process.execPath, [ENTRY, ...args], {
      env: { NODE_ENV: 'test', PATH: process.env.PATH ?? '', HOME: home, NO_UPDATE_NOTIFIER: '1', PMUX_PORT: String(port), ...env },
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const f = err as { code?: number; stdout?: string; stderr?: string };
    return { code: f.code ?? -1, stdout: f.stdout ?? '', stderr: f.stderr ?? '' };
  }
};

const writeHomeFile = (name: string, content: string) => {
  fs.mkdirSync(path.join(home, '.purplemux'), { recursive: true });
  fs.writeFileSync(path.join(home, '.purplemux', name), content);
};

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const recorded = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined };
      requests.push(recorded);
      reply(recorded, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-cli-token-'));
});

afterEach(() => {
  requests.length = 0;
  reply = (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ workspaces: [] }));
  };
  fs.rmSync(home, { recursive: true, force: true });
});

describe('the CLI token order', () => {
  it('presents PMUX_TAB_TOKEN over every other token, and reads no token file', async () => {
    writeHomeFile('cli-token', 'admin-from-file');
    const file = path.join(home, 'svc.token');
    fs.writeFileSync(file, `${SERVICE}\n`, { mode: 0o600 });
    const { code } = await cli(['workspaces', '--token-file', file], { PMUX_TAB_TOKEN: 'tab-tok', PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(0);
    expect(requests[0].headers['x-pmux-token']).toBe('tab-tok');
    expect(requests[0].headers['x-pmux-token-source']).toBeUndefined();
  });

  it('presents a --token-file service token over PMUX_TOKEN, and passes no flag to the command', async () => {
    writeHomeFile('cli-token', 'admin-from-file');
    const file = path.join(home, 'svc.token');
    fs.writeFileSync(file, `${SERVICE}\n`, { mode: 0o600 });
    const { code } = await cli(['workspaces', `--token-file=${file}`], { PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(0);
    expect(requests[0].headers['x-pmux-token']).toBe(SERVICE);
    expect(requests[0].headers['x-pmux-token-source']).toBeUndefined();
    expect(requests[0].url).toBe('/api/cli/workspaces');
  });

  it('presents PMUX_TOKEN when no tab token and no --token-file is given', async () => {
    writeHomeFile('cli-token', 'admin-from-file');
    await cli(['workspaces'], { PMUX_TOKEN: 'ws-tok' });
    expect(requests[0].headers['x-pmux-token']).toBe('ws-tok');
    expect(requests[0].headers['x-pmux-token-source']).toBeUndefined();
  });

  it('falls back to the host token file only behind the three, and marks it', async () => {
    writeHomeFile('cli-token', 'admin-from-file\n');
    await cli(['workspaces']);
    expect(requests[0].headers['x-pmux-token']).toBe('admin-from-file');
    expect(requests[0].headers['x-pmux-token-source']).toBe('file');
  });

  it('falls back to the -w workspace token on disk before the host token, and marks it', async () => {
    writeHomeFile('cli-token', 'admin-from-file');
    writeHomeFile('workspace-tokens.json', JSON.stringify({ 'ws-a': 'ws-a-from-file' }));
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ tabs: [] }));
    };
    await cli(['tab', 'list', '-w', 'ws-a']);
    expect(requests[0].headers['x-pmux-token']).toBe('ws-a-from-file');
    expect(requests[0].headers['x-pmux-token-source']).toBe('file');
  });

  it('exits 3 no-token and sends nothing when there is no token anywhere', async () => {
    const { code, stderr } = await cli(['workspaces']);
    expect(code).toBe(3);
    expect(stderr).toContain('no-token');
    expect(stderr).toContain('run inside a purplemux tab, or pass a service token (--token-file FILE)');
    expect(requests).toHaveLength(0);
  });

  it.each<[string, (dir: string) => string, string]>([
    ['a missing file', (dir: string) => path.join(dir, 'absent.token'), 'cannot read'],
    ['a file without a service token', (dir: string) => {
      const f = path.join(dir, 'bad.token');
      fs.writeFileSync(f, 'not-a-service-token', { mode: 0o600 });
      return f;
    }, 'does not hold a service token'],
    // Any group or other bit: one policy with the board collector and the Python helper.
    ...[0o644, 0o640, 0o604, 0o660].map((mode) => [`a service token file of mode ${mode.toString(8).padStart(4, '0')}`, (dir: string) => {
      const f = path.join(dir, `loose-${mode.toString(8)}.token`);
      fs.writeFileSync(f, `${SERVICE}\n`, { mode });
      fs.chmodSync(f, mode);
      return f;
    }, 'token-file-mode'] as [string, (dir: string) => string, string]),
  ])('refuses --token-file with %s (exit 2), and sends nothing', async (_label, make, words) => {
    const { code, stderr } = await cli(['workspaces', '--token-file', make(home)], { PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(2);
    expect(stderr).toContain(words);
    expect(requests).toHaveLength(0);
  });

  it('names the mode and the fix when it refuses a loose token file, and never prints the token', async () => {
    const file = path.join(home, 'svc.token');
    fs.writeFileSync(file, `${SERVICE}\n`, { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    const { code, stderr } = await cli(['workspaces', '--token-file', file], { PMUX_TAB_TOKEN: 'tab-tok' });
    expect(code).toBe(2);
    expect(stderr).toContain(`token-file-mode`);
    expect(stderr).toContain(`--token-file ${file} is mode 0644; a service token file must be owner only (chmod 600)`);
    expect(stderr).not.toContain(SERVICE);
    expect(requests).toHaveLength(0);
  });

  it('takes a token file of mode 0400', async () => {
    const file = path.join(home, 'svc.token');
    fs.writeFileSync(file, `${SERVICE}\n`, { mode: 0o400 });
    const { code } = await cli(['workspaces', '--token-file', file], { PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(0);
    expect(requests[0].headers['x-pmux-token']).toBe(SERVICE);
  });

  it('refuses a bare --token-file (exit 2)', async () => {
    const { code, stderr } = await cli(['workspaces', '--token-file'], { PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(2);
    expect(stderr).toContain('--token-file needs a file');
  });

  it('leaves --token-file to ledger, whose flag names a ledger token file', async () => {
    const file = path.join(home, 'svc.token');
    fs.writeFileSync(file, `${SERVICE}\n`, { mode: 0o600 });
    const { code, stderr } = await cli(['ledger', 'show', '-w', 'ws-a', '--token-file', file], { PMUX_TOKEN: 'ws-tok' });
    // The ledger's own reader took the flag: it parses a ledger token file (JSON), so a service token is not one.
    expect(code).toBe(2);
    expect(stderr).toContain('is not valid JSON');
    expect(stderr).not.toContain('does not hold a service token');
  });

  it('prints the server refusal header beside the error', async () => {
    reply = (_req, res) => {
      res.writeHead(403, { 'Content-Type': 'application/json', 'X-Pmux-Refusal': 'service token board-collect may not call GET /api/cli/grants; its routes: tabs' });
      res.end(JSON.stringify({ error: 'Forbidden', code: 'forbidden' }));
    };
    const { code, stderr } = await cli(['workspaces'], { PMUX_TOKEN: 'ws-tok' });
    expect(code).toBe(3);
    expect(stderr).toContain('refusal: service token board-collect may not call GET /api/cli/grants; its routes: tabs');
  });
});

describe('service-token commands', () => {
  it('issue writes the token to --out with mode 0600 and prints only the path', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: SERVICE, record: { name: 'board-collect', routes: ['tabs'] } }));
    };
    const out = path.join(home, 'cfg', 'svc-board-collect.token');
    const { code, stdout } = await cli(['service-token', 'issue', 'board-collect', '--routes', 'tabs', '--out', out], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'POST', url: '/api/cli/service-tokens', body: { name: 'board-collect', routes: ['tabs'], replace: false } });
    expect(fs.readFileSync(out, 'utf-8')).toBe(`${SERVICE}\n`);
    expect(fs.statSync(out).mode & 0o777).toBe(0o600);
    expect(stdout).not.toContain(SERVICE);
    expect(stdout).toContain(out);
  });

  it('issue sends --workspaces as a list, and prints the workspaces beside the routes', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ token: SERVICE, record: { name: 'status-push', routes: ['standup-report'], workspaces: ['ws-a', 'ws-b'] } }));
    };
    const out = path.join(home, 'cfg', 'svc-status-push.token');
    const { code, stdout } = await cli(['service-token', 'issue', 'status-push', '--routes', 'standup-report', '--workspaces', 'ws-a,ws-b', '--out', out], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(0);
    expect(requests[0].body).toEqual({ name: 'status-push', routes: ['standup-report'], workspaces: ['ws-a', 'ws-b'], replace: false });
    expect(stdout).toContain('(routes: standup-report; workspaces: ws-a, ws-b)');
  });

  it('issue refuses an --out file that exists, before any request', async () => {
    const out = path.join(home, 'exists.token');
    fs.writeFileSync(out, 'x');
    const { code, stderr } = await cli(['service-token', 'issue', 'board-collect', '--routes', 'tabs', '--out', out], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(2);
    expect(stderr).toContain('exists');
    expect(requests).toHaveLength(0);
  });

  it('issue refuses a token with no --routes, before any request', async () => {
    const { code, stderr } = await cli(['service-token', 'issue', 'board-collect'], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(2);
    expect(stderr).toContain('needs --routes a,b');
    expect(requests).toHaveLength(0);
  });

  it('revoke sends DELETE with the name', async () => {
    reply = (_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ record: { name: 'board-collect' } }));
    };
    const { code, stdout } = await cli(['service-token', 'revoke', 'board-collect'], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(0);
    expect(requests[0]).toMatchObject({ method: 'DELETE', url: '/api/cli/service-tokens?name=board-collect' });
    expect(stdout).toContain('revoked board-collect');
  });

  it('maps service-token-not-found to exit 7', async () => {
    reply = (_req, res) => {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'no live service token "x1"', code: 'service-token-not-found' }));
    };
    const { code } = await cli(['service-token', 'revoke', 'x1'], { PMUX_TOKEN: 'admin' });
    expect(code).toBe(7);
  });
});

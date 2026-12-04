import fs from 'fs';
import os from 'os';
import path from 'path';
import http from 'http';
import net from 'net';
import type { AddressInfo } from 'net';
import { SignJWT } from 'jose';
import { WebSocket, WebSocketServer } from 'ws';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const setup = vi.hoisted(() => ({ needed: false }));
vi.mock('@/lib/config-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/config-store')>()),
  needsSetup: async () => setup.needed,
}));

import { signSessionToken, SESSION_COOKIE } from '@/lib/auth';
import { getAuthSessionStore, resetAuthSessionStoreForTests, SESSION_LIFETIME_S } from '@/lib/auth-session-store';
import {
  openSessionSocketCount,
  recheckSessionSockets,
  resetSessionSocketsForTests,
  SESSION_ENDED_CLOSE_CODE,
  startSessionSocketRecheck,
} from '@/lib/auth-socket-registry';
import { CLIENT_HEADER, readClientHeader } from '@/lib/client-header';
import {
  installUpgradeAuth,
  proxyRequest,
  proxyUpgrade,
  trackSessionRawSocket,
  trackSessionWebSocket,
  verifyWebSocketAuth,
} from '@/lib/server-forward';
import { setAuthCredentials } from '@/lib/auth-secret-holder';

const CLIENT = { remoteAddr: '100.64.0.7', userAgent: 'Dart/3.5 (dart:io)', device: 'phone app' };
const SECRET = 'server-forward-test-secret-0123456789abcdef';
const secret = () => new TextEncoder().encode(SECRET);

const closers: Array<() => Promise<void> | void> = [];
const listen = async (server: http.Server | net.Server): Promise<number> => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return (server.address() as AddressInfo).port;
};

let storeDir = '';
beforeAll(() => {
  setAuthCredentials({ passwordHash: 'unused', secret: SECRET });
});
beforeEach(() => {
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'server-forward-'));
  resetAuthSessionStoreForTests(path.join(storeDir, 'auth.sqlite'));
  resetSessionSocketsForTests();
});
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) await close();
  resetSessionSocketsForTests();
  resetAuthSessionStoreForTests();
  fs.rmSync(storeDir, { recursive: true, force: true });
});

/** A fake upgrade request: a cookie header and a socket address, as verifyWebSocketAuth reads them. */
const upgradeRequest = (cookie?: string) =>
  ({
    headers: { ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}), 'user-agent': CLIENT.userAgent },
    socket: { remoteAddress: CLIENT.remoteAddr },
  }) as unknown as http.IncomingMessage;

describe('verifyWebSocketAuth', () => {
  it('passes a live session and returns it, with the root of its chain', async () => {
    const token = await signSessionToken(CLIENT);
    const verdict = await verifyWebSocketAuth(upgradeRequest(token));
    expect(verdict.ok).toBe(true);
    if (!verdict.ok) return;
    expect(verdict.session.rootJti).toBe(verdict.payload.jti);
  });

  it('refuses an upgrade with no cookie', async () => {
    expect(await verifyWebSocketAuth(upgradeRequest())).toEqual({ ok: false, refusal: 'no-cookie' });
  });

  it('refuses a well-signed token whose jti the store does not hold, and logs it', async () => {
    const token = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti('a'.repeat(32))
      .setIssuedAt().setExpirationTime('1h').sign(secret());
    expect(await verifyWebSocketAuth(upgradeRequest(token))).toEqual({ ok: false, refusal: 'unknown-jti' });
    expect(getAuthSessionStore().recentEvents()[0]).toMatchObject({ kind: 'unknown-jti', remoteAddr: CLIENT.remoteAddr });
  });

  it('refuses a revoked session, and logs it', async () => {
    const token = await signSessionToken(CLIENT);
    const [session] = getAuthSessionStore().listActive();
    getAuthSessionStore().revokeChain(session.jti, 'owner', null);
    expect(await verifyWebSocketAuth(upgradeRequest(token))).toEqual({ ok: false, refusal: 'revoked' });
    expect(getAuthSessionStore().recentEvents()[0]).toMatchObject({ kind: 'revoked-session' });
  });

  it('refuses an expired token, and a session the store holds as expired', async () => {
    const store = getAuthSessionStore();
    const old = store.create(CLIENT, Date.now() - 2 * SESSION_LIFETIME_S * 1000);
    const pastExp = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti(old.jti)
      .setIssuedAt(old.iatS).setExpirationTime(old.expS).sign(secret());
    expect(await verifyWebSocketAuth(upgradeRequest(pastExp))).toEqual({ ok: false, refusal: 'expired' });
    const futureExp = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti(old.jti)
      .setIssuedAt().setExpirationTime('1h').sign(secret());
    expect(await verifyWebSocketAuth(upgradeRequest(futureExp))).toEqual({ ok: false, refusal: 'expired' });
  });

  it('refuses a token signed with another key', async () => {
    const forged = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti('b'.repeat(32))
      .setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode('another-key-0123456789abcdef0123456789'));
    expect(await verifyWebSocketAuth(upgradeRequest(forged))).toEqual({ ok: false, refusal: 'bad-signature' });
  });
});

describe('open sockets end with their sign-in', () => {
  /** A WebSocket server that tracks each socket under the root of the cookie's session, as server.ts does. */
  const startTrackedServer = async (): Promise<number> => {
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer();
    server.on('upgrade', async (request, socket, head) => {
      const auth = await verifyWebSocketAuth(request);
      if (!auth.ok) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => trackSessionWebSocket(auth.session.rootJti, ws));
    });
    closers.push(() => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    });
    return listen(server);
  };

  const openClient = async (port: number, token: string) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/status`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    closers.push(() => ws.terminate());
    return { ws, closed };
  };

  const until = async (check: () => boolean) => {
    for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  };

  it('a revoke of the device closes its sockets with 1008, and leaves another device open', async () => {
    const port = await startTrackedServer();
    const phone = await signSessionToken(CLIENT);
    const laptop = await signSessionToken({ ...CLIENT, device: 'web: Chrome on macOS' });
    const a = await openClient(port, phone);
    const b = await openClient(port, phone);
    const other = await openClient(port, laptop);
    await until(() => openSessionSocketCount() === 3);
    const store = getAuthSessionStore();
    const phoneJti = store.listActive().find((s) => s.device === 'phone app')!.jti;
    store.revokeChain(phoneJti, 'owner', null);
    expect(await a.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(await b.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
    await until(() => openSessionSocketCount() === 1);
    expect(openSessionSocketCount()).toBe(1);
  });

  it('a logout closes the sockets of its own sign-in, the renewed child included', async () => {
    const port = await startTrackedServer();
    const store = getAuthSessionStore();
    const parentToken = await signSessionToken(CLIENT);
    const [parent] = store.listActive();
    const child = store.renew(parent.jti, CLIENT)!;
    const childToken = await new SignJWT({ sub: 'user' }).setProtectedHeader({ alg: 'HS256' }).setJti(child.jti)
      .setIssuedAt(child.iatS).setExpirationTime(child.expS).sign(secret());
    const onParent = await openClient(port, parentToken);
    const onChild = await openClient(port, childToken);
    store.revokeChain(child.jti, 'logout', CLIENT);
    expect(await onParent.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(await onChild.closed).toBe(SESSION_ENDED_CLOSE_CODE);
  });

  it('revokeAll (a new password) closes every socket', async () => {
    const port = await startTrackedServer();
    const a = await openClient(port, await signSessionToken(CLIENT));
    const b = await openClient(port, await signSessionToken(CLIENT));
    getAuthSessionStore().revokeAll('rotation');
    expect(await a.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(await b.closed).toBe(SESSION_ENDED_CLOSE_CODE);
  });

  it('the sweep closes the sockets of every sign-in that expired', async () => {
    const port = await startTrackedServer();
    const store = getAuthSessionStore();
    const open = await openClient(port, await signSessionToken(CLIENT));
    const second = await openClient(port, await signSessionToken({ ...CLIENT, device: 'other' }));
    const [first] = store.listActive().filter((s) => s.device === 'phone app');
    store.sweep(first.expiresAt + 1);
    expect(await open.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(await second.closed).toBe(SESSION_ENDED_CLOSE_CODE);
    expect(openSessionSocketCount()).toBe(0);
  });

  it('the minute re-check closes a socket whose sign-in ended without a close call', async () => {
    const port = await startTrackedServer();
    const open = await openClient(port, await signSessionToken(CLIENT));
    const [session] = getAuthSessionStore().listActive();
    await until(() => openSessionSocketCount() === 1);
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let live = true;
    startSessionSocketRecheck((root) => root === session.rootJti && live);
    vi.advanceTimersByTime(60_000);
    expect(openSessionSocketCount()).toBe(1);
    live = false;
    vi.advanceTimersByTime(60_000);
    expect(await open.closed).toBe(SESSION_ENDED_CLOSE_CODE);
  });

  it('a socket that closed on its own leaves the registry, and a failed live check closes the socket', () => {
    const listeners: Array<() => void> = [];
    const ws = { close: vi.fn(), terminate: vi.fn(), once: (_event: 'close', listener: () => void) => listeners.push(listener) };
    trackSessionWebSocket('r'.repeat(32), ws);
    expect(openSessionSocketCount()).toBe(1);
    listeners.forEach((listener) => listener());
    expect(openSessionSocketCount()).toBe(0);
    trackSessionWebSocket('s'.repeat(32), ws);
    expect(recheckSessionSockets(() => { throw new Error('store closed'); })).toBe(1);
    expect(ws.close).toHaveBeenCalledWith(SESSION_ENDED_CLOSE_CODE, 'session ended');
  });

  it('cuts a WebSocket that does not answer the close frame', () => {
    vi.useFakeTimers();
    const ws = { close: vi.fn(), terminate: vi.fn(), once: () => undefined };
    trackSessionWebSocket('t'.repeat(32), ws);
    recheckSessionSockets(() => false);
    expect(ws.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5_000);
    expect(ws.terminate).toHaveBeenCalled();
  });

  it('a raw forwarded socket is cut when its sign-in ends', async () => {
    const accepted: net.Socket[] = [];
    const server = net.createServer((socket) => {
      accepted.push(socket);
      trackSessionRawSocket('u'.repeat(32), socket);
    });
    const port = await listen(server);
    const client = net.connect(port, '127.0.0.1');
    closers.push(() => { client.destroy(); });
    const ended = new Promise<void>((resolve) => client.on('close', () => resolve()));
    await until(() => openSessionSocketCount() === 1);
    recheckSessionSockets(() => false);
    await ended;
    expect(accepted[0].destroyed).toBe(true);
    expect(openSessionSocketCount()).toBe(0);
  });
});

describe('the install socket', () => {
  afterEach(() => {
    setup.needed = false;
  });

  it('serves onboarding with no session before setup, untracked', async () => {
    setup.needed = true;
    expect(await installUpgradeAuth(upgradeRequest())).toEqual({ allow: true, rootJti: null });
  });

  it('needs a live session once setup is complete, and names its sign-in', async () => {
    expect(await installUpgradeAuth(upgradeRequest())).toEqual({ allow: false });
    const token = await signSessionToken(CLIENT);
    const [session] = getAuthSessionStore().listActive();
    expect(await installUpgradeAuth(upgradeRequest(token))).toEqual({ allow: true, rootJti: session.rootJti });
    getAuthSessionStore().revokeChain(session.jti, 'owner', null);
    expect(await installUpgradeAuth(upgradeRequest(token))).toEqual({ allow: false });
  });

  it('a revoke closes an open install socket', async () => {
    const wss = new WebSocketServer({ noServer: true });
    const server = http.createServer();
    server.on('upgrade', async (request, socket, head) => {
      const install = await installUpgradeAuth(request);
      if (!install.allow) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        if (install.rootJti) trackSessionWebSocket(install.rootJti, ws);
      });
    });
    closers.push(() => {
      for (const client of wss.clients) client.terminate();
      wss.close();
    });
    const port = await listen(server);
    const token = await signSessionToken(CLIENT);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/install`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    const closed = new Promise<number>((resolve) => ws.on('close', (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      ws.on('open', () => resolve());
      ws.on('error', reject);
    });
    closers.push(() => ws.terminate());
    const [session] = getAuthSessionStore().listActive();
    getAuthSessionStore().revokeChain(session.jti, 'owner', null);
    expect(await closed).toBe(SESSION_ENDED_CLOSE_CODE);

    const refused = new WebSocket(`ws://127.0.0.1:${port}/api/install`);
    const status = await new Promise<number>((resolve) => {
      refused.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
      refused.on('error', () => resolve(-1));
    });
    expect(status).toBe(401);
  });
});

describe('every forward path stamps the client header first', () => {
  const FORGED = { [CLIENT_HEADER]: '203.0.113.9|forged' };

  it('proxyRequest replaces a client-sent header with one signed for the socket address', async () => {
    let seen: string | string[] | undefined;
    const inner = http.createServer((req, res) => {
      seen = req.headers[CLIENT_HEADER];
      res.end('ok');
    });
    const innerPort = await listen(inner);
    const outer = http.createServer((req, res) => proxyRequest(req, res, innerPort));
    const outerPort = await listen(outer);
    const status = await new Promise<number>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: outerPort, path: '/api/x', headers: FORGED }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }).on('error', reject);
    });
    expect(status).toBe(200);
    const verdict = readClientHeader(seen);
    expect(verdict.state).toBe('valid');
    expect(verdict.state === 'valid' && verdict.address.endsWith('127.0.0.1')).toBe(true);
  });

  it('proxyUpgrade replaces a client-sent header with one signed for the socket address', async () => {
    const received = new Promise<string>((resolve) => {
      const inner = net.createServer((socket) => {
        socket.once('data', (chunk) => {
          resolve(chunk.toString('latin1'));
          socket.destroy();
        });
      });
      void listen(inner).then((innerPort) => {
        const outer = http.createServer();
        outer.on('upgrade', (req, socket, head) => proxyUpgrade(req, socket, head, innerPort));
        void listen(outer).then((outerPort) => {
          const req = http.request({
            host: '127.0.0.1', port: outerPort, path: '/_next/webpack-hmr',
            headers: { ...FORGED, Connection: 'Upgrade', Upgrade: 'websocket' },
          });
          req.on('error', () => undefined);
          req.end();
          closers.push(() => { req.destroy(); });
        });
      });
    });
    const text = await received;
    const line = text.split('\r\n').find((l) => l.toLowerCase().startsWith(`${CLIENT_HEADER}:`))!;
    const verdict = readClientHeader(line.slice(line.indexOf(':') + 1).trim());
    expect(verdict.state).toBe('valid');
    expect(text).not.toContain('203.0.113.9');
  });

  it('server.ts stamps before every hand-off on the dev paths, and uses the stamped forward paths in production', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../server.ts'), 'utf8');
    const section = (start: string, end?: string) => {
      const from = source.indexOf(start);
      expect(from).toBeGreaterThan(-1);
      const to = end ? source.indexOf(end, from) : source.length;
      expect(to).toBeGreaterThan(from);
      return source.slice(from, to);
    };
    const dev = section('const startDev', 'const startProd');
    const devRequest = section('const startDev', 'const wsServers');
    expect(devRequest.indexOf('stampClientHeader(req.headers')).toBeGreaterThan(-1);
    expect(devRequest.indexOf('stampClientHeader(req.headers')).toBeLessThan(devRequest.indexOf('handle(req, res)'));
    const devUpgrade = dev.slice(dev.indexOf("server.on('upgrade'"));
    const stamp = devUpgrade.indexOf('stampClientHeader(request.headers');
    expect(stamp).toBeGreaterThan(-1);
    for (const handoff of ['upgrade(request, socket, head)', 'handleWsUpgrade(', 'verifyWebSocketAuth(request)']) {
      expect(devUpgrade.indexOf(handoff)).toBeGreaterThan(stamp);
    }
    const prod = section('const startProd');
    expect(prod).toContain('proxyRequest(req, res, internalPort)');
    expect(prod).toContain('proxyUpgrade(request, socket, head, internalPort)');
    expect(source).not.toMatch(/httpRequest\(|const proxyRequest|const proxyUpgrade/);
    // Every authenticated hand-off passes the session root, so its sockets end with the sign-in.
    const authed = source.match(/handleWsUpgrade\([^)]*\)/g)!;
    expect(authed.filter((call) => call.includes('auth.session.rootJti'))).toHaveLength(2);
    expect(authed.filter((call) => call.includes('install.rootJti'))).toHaveLength(2);
    expect(authed.filter((call) => call.endsWith('null)'))).toHaveLength(0);
    // The install path asks installUpgradeAuth first and refuses when it says no, in dev and in production.
    for (const branch of source.split('if (ONBOARDING_WS_PATHS.has(url.pathname)) {').slice(1)) {
      const body = branch.slice(0, branch.indexOf('return;\n    }\n'));
      expect(body.indexOf('installUpgradeAuth(request)')).toBeGreaterThan(-1);
      expect(body.indexOf('if (!install.allow)')).toBeGreaterThan(body.indexOf('installUpgradeAuth(request)'));
    }
    expect(source.split('if (ONBOARDING_WS_PATHS.has(url.pathname)) {')).toHaveLength(3);
    expect(source.match(/trackSessionRawSocket\(auth\.session\.rootJti, socket\)/g)).toHaveLength(2);
  });

  it('every WebSocket branch of handleWsUpgrade ties the socket to its sign-in before it emits the connection', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../server.ts'), 'utf8');
    const start = source.indexOf('const handleWsUpgrade = (');
    const dispatch = source.slice(start, source.indexOf('\n};\n', start));
    const branches = dispatch.split(/\.handleUpgrade\(request, socket, head, \(ws\) => \{/).slice(1);
    expect(branches).toHaveLength(5);
    for (const branch of branches) {
      const body = branch.slice(0, branch.indexOf('});'));
      expect(body.indexOf('track(ws);'), body).toBeGreaterThan(-1);
      expect(body.indexOf('track(ws);'), body).toBeLessThan(body.indexOf('.emit('));
    }
    expect(dispatch).toContain('if (rootJti) trackSessionWebSocket(rootJti, ws);');
  });
});

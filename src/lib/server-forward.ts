/**
 * The outer server's forward paths and its WebSocket sign-in check. They live here, not in server.ts, so that tests can
 * reach them: importing server.ts starts the server.
 *
 * Every forward path stamps the signed client header first, so the Next side reads the socket address only from a
 * header this process signed, never from one the client sent.
 */
import { request as httpRequest } from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { createConnection } from 'net';
import type { Duplex } from 'stream';
import { checkSessionToken, extractCookie, SESSION_COOKIE, type TSessionVerdict } from '@/lib/auth';
import { registerSessionSocket, SESSION_ENDED_CLOSE_CODE } from '@/lib/auth-socket-registry';
import { stampClientHeader } from '@/lib/client-header';
import { needsSetup } from '@/lib/config-store';
import { sessionClientOfSocket } from '@/lib/session-client';

export type TWebSocketAuth = TSessionVerdict | { ok: false; refusal: 'no-cookie' };

/** The session of a WebSocket upgrade, from its cookie: a verdict with the session, or the refusal. */
export const verifyWebSocketAuth = async (request: IncomingMessage): Promise<TWebSocketAuth> => {
  const value = extractCookie(request.headers.cookie ?? '', SESSION_COOKIE);
  if (!value) return { ok: false, refusal: 'no-cookie' };
  return checkSessionToken(value, sessionClientOfSocket(request.socket.remoteAddress, request.headers['user-agent']));
};

export type TInstallUpgrade = { allow: true; rootJti: string | null } | { allow: false };

/**
 * The install socket (`/api/install`). Before the first password exists it serves onboarding with no session, as
 * before. Once setup is complete it needs a live session, and its socket is tied to that sign-in like any other.
 */
export const installUpgradeAuth = async (request: IncomingMessage): Promise<TInstallUpgrade> => {
  if (await needsSetup()) return { allow: true, rootJti: null };
  const auth = await verifyWebSocketAuth(request);
  return auth.ok ? { allow: true, rootJti: auth.session.rootJti } : { allow: false };
};

/** How long a closed WebSocket may take to answer the close frame before its socket is cut. */
export const SESSION_CLOSE_GRACE_MS = 5_000;

interface IClosableWebSocket {
  close: (code?: number, reason?: string) => void;
  terminate: () => void;
  once: (event: 'close', listener: () => void) => unknown;
}

/** Ties an open WebSocket to its sign-in: a revoke, a logout or an expiry closes it with 1008. */
export const trackSessionWebSocket = (rootJti: string, ws: IClosableWebSocket): void => {
  const unregister = registerSessionSocket(rootJti, {
    close: () => {
      ws.close(SESSION_ENDED_CLOSE_CODE, 'session ended');
      setTimeout(() => ws.terminate(), SESSION_CLOSE_GRACE_MS).unref();
    },
  });
  ws.once('close', unregister);
};

/**
 * Ties a raw upgraded socket (one the outer server pipes to Next) to its sign-in. It carries frames the outer server
 * does not parse, so an ended session cuts the socket instead of sending a close frame.
 */
export const trackSessionRawSocket = (rootJti: string, socket: Duplex): void => {
  const unregister = registerSessionSocket(rootJti, { close: () => socket.destroy() });
  socket.once('close', unregister);
};

export const proxyRequest = (req: IncomingMessage, res: ServerResponse, internalPort: number): void => {
  stampClientHeader(req.headers, req.socket.remoteAddress);
  const proxyReq = httpRequest(
    {
      hostname: '127.0.0.1',
      port: internalPort,
      path: req.url,
      method: req.method,
      headers: req.headers,
    },
    (proxyRes) => {
      res.writeHead(proxyRes.statusCode!, proxyRes.headers);
      proxyRes.pipe(res);
    },
  );
  proxyReq.on('error', () => {
    if (!res.headersSent) {
      res.writeHead(502);
      res.end('Bad Gateway');
    }
  });
  req.pipe(proxyReq);
};

export const proxyUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer, internalPort: number): void => {
  stampClientHeader(req.headers, req.socket.remoteAddress);
  const proxySocket = createConnection({ host: '127.0.0.1', port: internalPort }, () => {
    const reqLine = `${req.method} ${req.url} HTTP/1.1\r\n`;
    const headers = Object.entries(req.headers)
      .map(([k, v]) => `${k}: ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('\r\n');
    proxySocket.write(reqLine + headers + '\r\n\r\n');
    if (head.length > 0) proxySocket.write(head);
    socket.pipe(proxySocket).pipe(socket);
  });
  proxySocket.on('error', () => socket.destroy());
  socket.on('error', () => proxySocket.destroy());
  socket.once('close', () => proxySocket.destroy());
};

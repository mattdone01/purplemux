if (!process.env.PURPLEMUX_CLI) process.env.PURPLEMUX_CLI = '1';
import './src/lib/pristine-env';
// Second: the agent side is in place before any module runs a command (S5d consult ruling (A)).
import './src/lib/agent-side/install';
import { createServer } from 'http';
import type { IncomingMessage, ServerResponse } from 'http';
import { createConnection } from 'net';
import path from 'path';
import next from 'next';
import { WebSocketServer } from 'ws';
import { getAuthSessionStore, startAuthSessions, stopAuthSessions } from './src/lib/auth-session-store';
import { stampClientHeader } from './src/lib/client-header';
import {
  installUpgradeAuth,
  proxyRequest,
  proxyUpgrade,
  trackSessionRawSocket,
  trackSessionWebSocket,
  verifyWebSocketAuth,
} from './src/lib/server-forward';
import { handleConnection, gracefulShutdown } from './src/lib/terminal-server';
import { handleInstallConnection, gracefulInstallShutdown } from './src/lib/install-server';
import { handleTimelineConnection, gracefulTimelineShutdown } from './src/lib/timeline-server';
import { handleSyncConnection, gracefulSyncShutdown } from './src/lib/sync-server';
import { handleStatusConnection, gracefulStatusShutdown } from './src/lib/status-server';
import { getStatusManager } from './src/lib/status-manager';
import { getMissionControlRuntime } from './src/lib/mission-control-runtime';
import { startMissionReceiptWatchdog, stopMissionReceiptWatchdog } from './src/lib/mission-receipt-watchdog-runtime';
import { startAutoAnswerTick, stopAutoAnswerTick } from './src/lib/mission-control-auto-answer-tick';
import { startInbox, stopInbox } from './src/lib/inbox-dispatcher';
import { startMessagingDirectory } from './src/lib/messaging-directory';
import { startNotes, stopNotes } from './src/lib/notes-service';
import { startGrants, stopGrants } from './src/lib/grant-service';
import { startHostSignals, stopHostSignals } from './src/lib/host-signals';
import { startWatches, stopWatches } from './src/lib/watch-manager';
import { startPortfolioRuntime, stopPortfolioRuntime } from './src/lib/portfolio-runtime';
import { startSpend, stopSpend } from './src/lib/spend/spend-service';
import { startConstraintFinder, stopConstraintFinder } from './src/lib/constraint-tick';
import { startFlagAlerts, stopFlagAlerts } from './src/lib/flag-alerts';
import { startLedgerRetention, stopLedgerRetention } from './src/lib/ledger-retention';
import { startPoolPoller, stopPoolPoller } from './src/lib/pool-read';
import { startGithubBoardPoller, stopGithubBoardPoller } from './src/lib/github-board/service';
import { startFleetCostPoller, stopFleetCostPoller } from './src/lib/fleet-cost/fleet-cost-service';
import { startCurator, stopCurator } from './src/lib/curator-service';
import { ensureHookSettings, removePortFile } from './src/lib/hook-settings';
import { dispatchHook } from './src/lib/hook-dispatch';
import { drainHookSpoolsWithRemotePull } from './src/lib/remote-spool';
import { enqueueSystemToast } from './src/lib/sync-server';
import { getCliToken } from './src/lib/cli-token';
import { acquireLock, releaseLock, registerLockCleanup } from './src/lib/lock';
import { scanSessions, applyConfig, backfillSessionStarts } from './src/lib/tmux';
import { initWorkspaceStore, getWorkspaces, writeAllWorkspacePrompts } from './src/lib/workspace-store';
import { initTabTokens } from './src/lib/tab-token';
import { startLocalTabEnvSweep } from './src/lib/local-tab-env';
import { initLeases } from './src/lib/lease-sweeper';
import { startCredentialForkSync } from './src/lib/workspace-home';
import { autoResumeOnStartup, localAutoResumeDone } from './src/lib/auto-resume';
import { startRemoteResume } from './src/lib/remote-resume-runtime';
import { initAuthCredentials } from './src/lib/auth-credentials';
import { authSessionSecret } from './src/lib/auth-secret-holder';
import { scrubProcessEnv } from './src/lib/child-env';
import { initConfigStore, getConfig } from './src/lib/config-store';
import { listInterfaceIps, resolveBindPlan } from './src/lib/network-access';
import { getCurrentSpec, initAccessFilter, isBoundToLocalhostOnly, isRequestAllowed, setBoundHost } from './src/lib/access-filter';
import { describeLocalRefusal, localRefusalState } from './src/lib/login-guard';
import { initShellPath } from './src/lib/preflight';
import { cleanupExpiredUploads } from './src/lib/uploads-store';
import { cleanupOrphanSessionStats } from './src/lib/session-stats';
import { createLogger } from './src/lib/logger';
import { awaitServiceUserAgentSide, reportServerThreadpool, startServiceUserAgentSide, stopServiceUserAgentSide } from './src/lib/agent-side/boot';
import { fillTranscriptRootReals } from './src/lib/path-validation';
import pkg from './package.json';

const log = createLogger('server');
const dev = process.env.NODE_ENV !== 'production';

const WS_PATHS = new Set(['/api/terminal', '/api/timeline', '/api/sync', '/api/status', '/api/install']);

const createWsServers = () => {
  const wss = new WebSocketServer({ noServer: true });
  wss.on('connection', handleConnection);

  const timelineWss = new WebSocketServer({ noServer: true });
  timelineWss.on('connection', handleTimelineConnection);

  const syncWss = new WebSocketServer({ noServer: true });
  syncWss.on('connection', handleSyncConnection);

  const statusWss = new WebSocketServer({ noServer: true });
  statusWss.on('connection', handleStatusConnection);

  const installWss = new WebSocketServer({ noServer: true });
  installWss.on('connection', handleInstallConnection);

  return { wss, timelineWss, syncWss, statusWss, installWss };
};

const handleWsUpgrade = (
  { wss, timelineWss, syncWss, statusWss, installWss }: ReturnType<typeof createWsServers>,
  request: IncomingMessage,
  socket: import('stream').Duplex,
  head: Buffer,
  port: number,
  rootJti: string | null,
) => {
  const url = new URL(request.url ?? '', `http://localhost:${port}`);
  // A socket of a sign-in closes when that sign-in ends (logout, revoke, rotation or expiry).
  const track = (ws: Parameters<typeof trackSessionWebSocket>[1]) => {
    if (rootJti) trackSessionWebSocket(rootJti, ws);
  };

  if (url.pathname === '/api/terminal') {
    const sessionId = url.searchParams.get('session');
    wss.handleUpgrade(request, socket, head, (ws) => {
      track(ws);
      wss.emit('connection', ws, request, sessionId);
    });
  } else if (url.pathname === '/api/timeline') {
    timelineWss.handleUpgrade(request, socket, head, (ws) => {
      track(ws);
      timelineWss.emit('connection', ws, request);
    });
  } else if (url.pathname === '/api/sync') {
    syncWss.handleUpgrade(request, socket, head, (ws) => {
      track(ws);
      syncWss.emit('connection', ws);
    });
  } else if (url.pathname === '/api/status') {
    statusWss.handleUpgrade(request, socket, head, (ws) => {
      track(ws);
      statusWss.emit('connection', ws, request);
    });
  } else if (url.pathname === '/api/install') {
    installWss.handleUpgrade(request, socket, head, (ws) => {
      track(ws);
      installWss.emit('connection', ws, request);
    });
  }
};

/** Before setup these serve onboarding with no session; after it, they need one (installUpgradeAuth). */
const ONBOARDING_WS_PATHS = new Set(['/api/install']);

const shutdownWs = async () => {
  // Stop new portfolio notes before the inbox stops accepting deliveries.
  await stopPortfolioRuntime();
  // The inbox then waits for a paste in flight to be recorded, and Mission Control's stop
  // settles that paste in one last sync (story 12 review r1, N5). Notices enqueued after this wait
  // in inbox.json for the next boot.
  await stopAutoAnswerTick();
  await stopInbox();
  await stopFlagAlerts();
  await stopConstraintFinder();
  await stopMissionReceiptWatchdog();
  await getMissionControlRuntime().stop();
  await stopSpend();
  stopLedgerRetention();
  stopPoolPoller();
  stopGithubBoardPoller();
  stopFleetCostPoller();
  stopCurator();
  await stopWatches();
  await stopNotes();
  stopGrants();
  stopHostSignals();
  stopAuthSessions();
  gracefulTimelineShutdown();
  gracefulSyncShutdown();
  await gracefulStatusShutdown();
  gracefulInstallShutdown();
  await gracefulShutdown();
};

const getFreePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const srv = createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number };
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });

const listenWithFallback = (server: import('http').Server, port: number, host: string): Promise<number> =>
  new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      if (err.code === 'EADDRINUSE') {
        log.warn(`Port ${port} is in use, finding an available port...`);
        server.removeListener('error', onError);
        server.on('error', reject);
        server.listen(0, host, () => {
          resolve((server.address() as { port: number }).port);
        });
      } else {
        reject(err);
      }
    };
    server.on('error', onError);
    server.listen(port, host, () => {
      resolve((server.address() as { port: number }).port);
    });
  });

const waitForPort = (port: number, timeoutMs = 10_000): Promise<void> =>
  new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      if (Date.now() > deadline) {
        reject(new Error(`Standalone server failed to start on port ${port}`));
        return;
      }
      const sock = createConnection({ host: '127.0.0.1', port });
      sock.on('connect', () => {
        sock.destroy();
        resolve();
      });
      sock.on('error', () => setTimeout(check, 50));
    };
    check();
  });

// --- Start ---

interface IStartOptions {
  port?: number;
}

interface IStartResult {
  port: number;
  shutdown: () => Promise<void>;
}

const rejectRequest = (res: ServerResponse) => {
  res.writeHead(403, { 'Content-Type': 'text/plain' });
  res.end('Forbidden');
};

const rejectSocket = (socket: import('stream').Duplex) => {
  socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
  socket.destroy();
};

const startDev = async (port: number, appDir: string, bindHost: string): Promise<IStartResult> => {
  const app = next({ dev: true, dir: appDir });
  const handle = app.getRequestHandler();

  await app.prepare();

  const upgrade = app.getUpgradeHandler();
  const server = createServer((req, res) => {
    if (!isRequestAllowed(req.socket.remoteAddress)) {
      rejectRequest(res);
      return;
    }
    stampClientHeader(req.headers, req.socket.remoteAddress);
    handle(req, res);
  });

  const wsServers = createWsServers();

  server.on('upgrade', async (request, socket, head) => {
    if (!isRequestAllowed(request.socket.remoteAddress)) {
      rejectSocket(socket);
      return;
    }
    const url = new URL(request.url ?? '', `http://localhost:${port}`);

    stampClientHeader(request.headers, request.socket.remoteAddress);
    if (url.pathname.startsWith('/_next/')) {
      upgrade(request, socket, head);
      return;
    }

    if (ONBOARDING_WS_PATHS.has(url.pathname)) {
      const install = await installUpgradeAuth(request);
      if (!install.allow) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      handleWsUpgrade(wsServers, request, socket, head, port, install.rootJti);
      return;
    }

    const auth = await verifyWebSocketAuth(request);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (WS_PATHS.has(url.pathname)) {
      handleWsUpgrade(wsServers, request, socket, head, port, auth.session.rootJti);
    } else {
      trackSessionRawSocket(auth.session.rootJti, socket);
      upgrade(request, socket, head);
    }
  });

  const shutdown = async () => {
    releaseLock();
    await removePortFile();
    server.close();
    await shutdownWs();
    await stopServiceUserAgentSide();
  };

  const exitGracefully = async () => {
    await shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', exitGracefully);
  process.on('SIGINT', exitGracefully);

  const actualPort = await listenWithFallback(server, port, bindHost);
  return { port: actualPort, shutdown };
};

const startProd = async (port: number, appDir: string, bindHost: string): Promise<IStartResult> => {
  const internalPort = await getFreePort();

  const savedPort = process.env.PORT;
  process.env.PORT = String(internalPort);
  process.env.HOSTNAME = '127.0.0.1';

  const standaloneDir = process.env.__PMUX_APP_DIR_UNPACKED || appDir;
  const standalonePath = path.join(standaloneDir, '.next', 'standalone', 'server.js');
  require(standalonePath); // eslint-disable-line @typescript-eslint/no-require-imports

  process.env.PORT = savedPort;

  await waitForPort(internalPort);

  const server = createServer((req, res) => {
    if (!isRequestAllowed(req.socket.remoteAddress)) {
      rejectRequest(res);
      return;
    }
    proxyRequest(req, res, internalPort);
  });

  const wsServers = createWsServers();

  server.on('upgrade', async (request, socket, head) => {
    if (!isRequestAllowed(request.socket.remoteAddress)) {
      rejectSocket(socket);
      return;
    }
    const url = new URL(request.url ?? '', `http://localhost:${port}`);

    if (ONBOARDING_WS_PATHS.has(url.pathname)) {
      const install = await installUpgradeAuth(request);
      if (!install.allow) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }
      handleWsUpgrade(wsServers, request, socket, head, port, install.rootJti);
      return;
    }

    const auth = await verifyWebSocketAuth(request);
    if (!auth.ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    if (WS_PATHS.has(url.pathname)) {
      handleWsUpgrade(wsServers, request, socket, head, port, auth.session.rootJti);
    } else {
      trackSessionRawSocket(auth.session.rootJti, socket);
      proxyUpgrade(request, socket, head, internalPort);
    }
  });

  const shutdown = async () => {
    releaseLock();
    await removePortFile();
    server.close();
    await shutdownWs();
    await stopServiceUserAgentSide();
  };

  const exitGracefully = async () => {
    await shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', exitGracefully);
  process.on('SIGINT', exitGracefully);

  const actualPort = await listenWithFallback(server, port, bindHost);
  return { port: actualPort, shutdown };
};

export const DEFAULT_PORT = 8022;



export const start = async (opts?: IStartOptions): Promise<IStartResult> => {
  const port = opts?.port ?? parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
  const appDir = process.env.__PMUX_APP_DIR || process.cwd();

  await acquireLock(port);
  registerLockCleanup();
  // Service-user mode: the runner socket listens before the first command; single-user mode: nothing here.
  const runnerLog = (event: string, fields: Record<string, unknown>) => log.info({ ...fields }, event);
  startServiceUserAgentSide(runnerLog);
  // Single-user mode: a pool under the server's need is named once (later_local_hung_fs); every start passes the key.
  reportServerThreadpool();
  // Service-user mode: no step below runs before a runner sent its hello; none comes within 30 s, the boot refuses and
  // exits 3 (S5f). Single-user mode: returns at once.
  await awaitServiceUserAgentSide(runnerLog);
  // The real paths of the agent transcript roots, through the agent side, before the session scan and the hook spool's
  // drain read a transcript path by them (S5b2-2d part 7c-2). Each waits at most 1 s; a failure leaves the words only.
  await fillTranscriptRootReals();

  await Promise.all([initConfigStore(), initShellPath()]);

  // The credentials go to the in-memory holder, never to process.env; then no credential name stays in this
  // process's environment, so no child or tmux call can inherit one.
  const credentials = await initAuthCredentials();
  scrubProcessEnv();
  startAuthSessions();
  // A key that differs from the last one recorded (first start, or a change made outside the server) is recorded.
  const sessionKey = authSessionSecret();
  if (sessionKey) getAuthSessionStore().noteKeyAtStart(sessionKey);

  await scanSessions();
  await applyConfig();
  await initWorkspaceStore();
  await initTabTokens();
  startLocalTabEnvSweep();
  startCredentialForkSync();
  await autoResumeOnStartup();
  // Hooks spool what they cannot deliver while no server answers; the status
  // manager replays it through the route's own dispatcher (ADR-0020).
  // Remote tabs spool on their host; each drain first moves those files here (ADR-0022).
  getStatusManager().setHookSpoolDrain(() => drainHookSpoolsWithRemotePull(dispatchHook));
  await getStatusManager().init();
  await initLeases();
  // After the tab tokens: grants reconcile against the live tabs themselves (ADR-0010 boot-sweep note).
  await startGrants();
  // The Mission Control coordination panel's optional host signals (story 20).
  startHostSignals();
  await getMissionControlRuntime().start();
  // mc-receipts §3: after the runtime, whose start applied the close files, so no baseline counts their answers.
  await startMissionReceiptWatchdog();
  // The bookkeeping auto-answer rule: off until the admin sets its fleet-config key (ADR-0031).
  startAutoAnswerTick();
  // The constraint finder's 60 s tick caches each workspace's board; its breached anomalies reach the flag tick (ADR-0034).
  startConstraintFinder();
  // One raise-edge flag tick per process; its first tick, 60 s on, is the no-replay baseline (ADR-0032).
  startFlagAlerts();
  // The spend index starts its first pass 120 s after boot, one transcript at a time (ADR-0030).
  await startSpend();
  // The work-item ledger's daily rollup and retention pass, first 10 min after boot (ADR-0033).
  startLedgerRetention();
  // The pool read model: one ssh read of each remote host now, then every 30 s (ADR-0039).
  startPoolPoller();
  // The Mission Control GitHub board: the last read from its cache file now, then a read every 10 min (MC-1).
  startGithubBoardPoller();
  // Mission Control's fleet & cost view: the runner pool and the GitHub jobs, read now and then every 2 min (MC-2).
  startFleetCostPoller();
  // The local curator: the shadow clock, a health probe a minute, the kodit check every 6 h (ADR-0038).
  await startCurator();
  // The inbox's first tick waits for the first boot drain of the hook spool (at most
  // 10 s): a tab's state from before the restart gap must not look ready (ADR-0020).
  // Note paste-time policy must be registered before the inbox can drain legacy notices.
  await startNotes();
  await startInbox({ firstTickAfter: getStatusManager().bootHookSpoolDrained() });
  await startMessagingDirectory();
  await startWatches();
  startPortfolioRuntime();

  const envHost = process.env.HOST?.trim();
  const configData = await getConfig();
  initAccessFilter(envHost, configData.networkAccess);
  const accessSpec = getCurrentSpec();
  const bindPlan = resolveBindPlan(accessSpec);
  setBoundHost(bindPlan.host);
  log.info(describeLocalRefusal(localRefusalState(configData.loginRefuseLocal, isBoundToLocalhostOnly())));

  const result = dev
    ? await startDev(port, appDir, bindPlan.host)
    : await startProd(port, appDir, bindPlan.host);

  process.env.PORT = String(result.port);

  const hookResult = await ensureHookSettings(result.port);
  // Hooks spooled while no server answered: replayed now that the server
  // listens and the port file exists, never awaited (ADR-0020).
  getStatusManager().startBootHookSpoolDrains();
  // Remote agent tabs (ADR-0052): after the local resume, once the status manager holds the tabs and the first drain
  // has applied a spooled session id (at most 10 s). Never awaited: a silent host must not hold up the boot.
  startRemoteResume(localAutoResumeDone(), getStatusManager().bootHookSpoolDrained());
  if (hookResult.codexHookInstallFailed) {
    enqueueSystemToast({
      type: 'system-toast',
      key: 'codexHookInstallFailed',
      variant: 'warning',
      message: 'Codex hook 설치 실패. codex 상태가 정확하지 않을 수 있습니다.',
      durationMs: 8000,
    });
  }
  if (hookResult.grokHookInstallFailed) {
    enqueueSystemToast({
      type: 'system-toast',
      key: 'grokHookInstallFailed',
      variant: 'warning',
      message: 'Grok hook installation failed. State detection may be inaccurate.',
      durationMs: 8000,
    });
  }
  if (hookResult.agyHookInstallFailed) {
    enqueueSystemToast({
      type: 'system-toast',
      key: 'agyHookInstallFailed',
      variant: 'warning',
      message: 'Antigravity hook installation failed. State detection may be inaccurate.',
      durationMs: 8000,
    });
  }
  getCliToken();
  const { workspaces } = await getWorkspaces();
  await writeAllWorkspacePrompts(workspaces);

  cleanupExpiredUploads()
    .then((r) => {
      if (r.deleted > 0) log.info(`uploads cleanup: removed ${r.deleted} files (${r.freedBytes} bytes)`);
    })
    .catch((err) => log.warn(`uploads cleanup failed: ${err instanceof Error ? err.message : err}`));

  cleanupOrphanSessionStats().catch((err) =>
    log.warn(`session-stats cleanup failed: ${err instanceof Error ? err.message : err}`),
  );

  // A start record for each live session made before this code (#223 r2 (iv)): one tmux read, after the server
  // listens, never awaited, and only missing records are written.
  backfillSessionStarts()
    .then((count) => {
      if (count > 0) log.info(`session starts: ${count} recorded for live sessions`);
    })
    .catch((err) => log.warn(`session start backfill failed: ${err instanceof Error ? err.message : err}`));

  const mode = dev ? 'development' : process.env.NODE_ENV;
  const urls = listInterfaceIps(accessSpec, result.port);
  console.log('');
  console.log(`  \x1b[1m\x1b[35m⚡ purplemux\x1b[0m  \x1b[2mv${pkg.version}\x1b[0m`);
  console.log(`  \x1b[2m➜\x1b[0m  Available on:`);
  for (const url of urls) {
    console.log(`       \x1b[36m${url}\x1b[0m`);
  }
  if (envHost) {
    console.log(`  \x1b[2m➜\x1b[0m  Access: \x1b[33mHOST=${envHost}\x1b[0m`);
  }
  console.log(`  \x1b[2m➜\x1b[0m  Mode:   \x1b[33m${mode}\x1b[0m`);
  const authStatus = !credentials
    ? `\x1b[33mwaiting for onboarding\x1b[0m \x1b[2m(${urls[0]}/login)\x1b[0m`
    : credentials.init
      ? `\x1b[33minit password\x1b[0m \x1b[2m(onboarding required)\x1b[0m`
      : `\x1b[32mconfigured\x1b[0m`;
  console.log(`  \x1b[2m➜\x1b[0m  Auth:   ${authStatus}`);
  console.log('');

  return result;
};

if (!process.env.__PMUX_ELECTRON) {
  start();
}

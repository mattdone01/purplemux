import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { agentSideHealth } from '@/lib/agent-side/health';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { encodeFrame, PROTOCOL_VERSION } from '@/lib/agent-side/protocol';
import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import { startRunnerServer, type IRunnerServer } from '@/lib/agent-side/runner-server';
import { RunnerAgentSide } from '@/lib/agent-side/runner-side';
import type { IAgentSide } from '@/lib/agent-side/types';

// S5f, item 2: in service-user mode /api/health answers 503 with the agent side's code while no runner is live, so the
// deploy's 90 s health gate rolls back. The body keeps `app`, which is all lock.ts reads. Single-user mode never reads
// the agent side, and the answer is as before.

vi.mock('@/lib/logger', () => {
  const logger = { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {}, child: () => logger };
  return { createLogger: () => logger };
});

const SINGLE = {};
const SERVICE = { PMUX_AGENT_USER: 'pmux-agents' };
const UID = process.getuid?.() ?? 0;
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 's5f-health-'));
// The socket's folder must be a 0755 folder of the server (S8a-4, runner-socket.ts): mkdtemp makes it 0700.
fs.chmodSync(scratch, 0o755);
afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  setAgentSide(LOCAL_AGENT_SIDE);
  vi.unstubAllEnvs();
});

/** A runner server on a scratch socket whose gate takes this process's uid; `hello` connects a runner to it. */
const serve = async (): Promise<{ server: IRunnerServer; hello: () => Promise<net.Socket> }> => {
  const file = path.join(scratch, `h-${cleanups.length}-${Date.now()}.sock`);
  const server = startRunnerServer({ path: file, allowedUid: UID, peercred: () => ({ uid: UID, gid: 0, pid: process.pid }), log: () => {} });
  await server.listening;
  cleanups.push(() => server.close());
  const hello = async () => {
    const client = net.createConnection(file);
    cleanups.push(() => client.destroy());
    client.on('error', () => {});
    client.resume();
    await new Promise<void>((resolve) => client.once('connect', () => resolve()));
    client.write(encodeFrame({ t: 'hello', v: PROTOCOL_VERSION }));
    await server.side.whenLive();
    return client;
  };
  return { server, hello };
};

const until = async (check: () => boolean): Promise<void> => {
  for (let i = 0; i < 200 && !check(); i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  expect(check()).toBe(true);
};

describe('isLive on each side', () => {
  it('the local side is live; the refusing side is not', () => {
    expect(LOCAL_AGENT_SIDE.isLive()).toBe(true);
    expect(REFUSING_AGENT_SIDE.isLive()).toBe(false);
  });

  it('the runner side is live only while a runner that sent its hello is connected', async () => {
    expect(new RunnerAgentSide().isLive()).toBe(false);
    const { server, hello } = await serve();
    expect(server.side.isLive()).toBe(false);
    const client = await hello();
    expect(server.side.isLive()).toBe(true);
    client.destroy();
    await until(() => !server.side.isLive());
  });

  it('whenLive resolves at the first hello, not at the connect', async () => {
    const { server, hello } = await serve();
    let resolved = false;
    void server.side.whenLive().then(() => {
      resolved = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resolved).toBe(false);
    await hello();
    expect(resolved).toBe(true);
  });
});

describe('agentSideHealth', () => {
  it('single-user mode: healthy, and the agent side is never read', () => {
    const read = vi.fn(() => REFUSING_AGENT_SIDE);
    expect(agentSideHealth(SINGLE, read)).toEqual({ ok: true });
    expect(read).not.toHaveBeenCalled();
  });

  it('service-user mode with nothing installed: ENOAGENTSIDE', () => {
    expect(agentSideHealth(SERVICE, () => REFUSING_AGENT_SIDE)).toEqual({ ok: false, code: 'ENOAGENTSIDE' });
  });

  it('service-user mode with the runner side and no live runner: ERUNNERDOWN; with one: healthy', async () => {
    const { server, hello } = await serve();
    expect(agentSideHealth(SERVICE, () => server.side)).toEqual({ ok: false, code: 'ERUNNERDOWN' });
    await hello();
    expect(agentSideHealth(SERVICE, () => server.side)).toEqual({ ok: true });
  });

  it('reads isLive, never kind alone, and makes no call through the side', () => {
    const calls: string[] = [];
    const side = new Proxy({ kind: 'runner', isLive: () => true } as unknown as IAgentSide, {
      get: (target, key) => {
        calls.push(String(key));
        return Reflect.get(target, key);
      },
    });
    expect(agentSideHealth(SERVICE, () => side)).toEqual({ ok: true });
    expect(calls).toEqual(['isLive']);
  });
});

describe('GET /api/health', () => {
  const call = async (): Promise<{ status: number; body: unknown }> => {
    const { default: handler } = await import('@/pages/api/health');
    const out = { status: 200, body: undefined as unknown };
    const res = {
      status: (code: number) => {
        out.status = code;
        return res;
      },
      json: (body: unknown) => {
        out.body = body;
        return res;
      },
    };
    handler({} as NextApiRequest, res as unknown as NextApiResponse);
    return out;
  };

  it('single-user mode: 200 with exactly {app, version}', async () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    setAgentSide(null);
    const { status, body } = await call();
    expect(status).toBe(200);
    expect(Object.keys(body as object).sort()).toEqual(['app', 'version']);
    expect(body).toMatchObject({ app: 'purplemux' });
  });

  it('service-user mode with no agent side: 503 ENOAGENTSIDE, and the body keeps app', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'pmux-agents');
    setAgentSide(null);
    const { status, body } = await call();
    expect(status).toBe(503);
    expect(body).toMatchObject({ app: 'purplemux', agentSide: 'down', code: 'ENOAGENTSIDE' });
  });

  it('service-user mode: 503 ERUNNERDOWN with no runner, 200 once one is live', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'pmux-agents');
    const { server, hello } = await serve();
    setAgentSide(server.side);
    expect(await call()).toMatchObject({ status: 503, body: { code: 'ERUNNERDOWN' } });
    await hello();
    expect(await call()).toMatchObject({ status: 200 });
  });

  it('a side put in place through one module copy reads the same from a fresh copy of the route', async () => {
    vi.stubEnv('PMUX_AGENT_USER', 'pmux-agents');
    setAgentSide(REFUSING_AGENT_SIDE);
    vi.resetModules();
    const fresh = await import('@/lib/agent-side');
    expect(fresh.agentSide()).toBe(agentSide());
    expect(await call()).toMatchObject({ status: 503, body: { code: 'ENOAGENTSIDE' } });
    fresh.setAgentSide(LOCAL_AGENT_SIDE);
    expect(await call()).toMatchObject({ status: 200 });
  });
});

describe("lock.ts's checkHealth", () => {
  it('a 503 that carries app purplemux still counts as a running purplemux', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ app: 'purplemux', version: '0', agentSide: 'down', code: 'ERUNNERDOWN' }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise((resolve) => server.close(resolve)));
    const { checkHealth } = await import('@/lib/lock');
    expect(await checkHealth((server.address() as net.AddressInfo).port)).toBe(true);
  });
});

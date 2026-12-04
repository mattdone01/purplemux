import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentSide, setAgentSide } from '@/lib/agent-side';
import { bootAgentSide, startServiceUserAgentSide, stopServiceUserAgentSide } from '@/lib/agent-side/boot';
import { LOCAL_ENTRY, loadLocalAgentSide, localEntryOf } from '@/lib/agent-side/load-local';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { REFUSING_AGENT_SIDE } from '@/lib/agent-side/refusing';
import type { IRunnerServer } from '@/lib/agent-side/runner-server';
import type { IAgentSide } from '@/lib/agent-side/types';

// The agent side at start (S5d consult ruling (A)): single-user mode loads the local side at run time; service-user mode
// never loads it, and puts the runner side in place once, for the server's life.

const SINGLE = {};
const SERVICE = { PMUX_AGENT_USER: 'pmux-agents' };
const fakeSide = { kind: 'local' } as IAgentSide;

afterEach(async () => {
  await stopServiceUserAgentSide();
  setAgentSide(LOCAL_AGENT_SIDE);
});

describe('bootAgentSide', () => {
  it('single-user mode: loads the local side and puts it in place', () => {
    setAgentSide(null);
    expect(bootAgentSide(SINGLE, () => fakeSide)).toBe(fakeSide);
    expect(agentSide()).toBe(fakeSide);
  });

  it('service-user mode: never loads the local side, and the refusing side stays', () => {
    setAgentSide(null);
    let loaded = false;
    expect(bootAgentSide(SERVICE, () => { loaded = true; return fakeSide; })).toBeNull();
    expect(loaded).toBe(false);
    expect(agentSide()).toBe(REFUSING_AGENT_SIDE);
  });
});

describe('startServiceUserAgentSide', () => {
  const fakeServer = () => {
    const state = { closed: 0, starts: 0 };
    const side = { kind: 'runner' } as unknown as IRunnerServer['side'];
    const server = { side, close: async () => { state.closed += 1; } } as unknown as IRunnerServer;
    const start = () => { state.starts += 1; return server; };
    return { state, server, side, start };
  };

  it('single-user mode: starts nothing', () => {
    const { state, start } = fakeServer();
    expect(startServiceUserAgentSide(() => {}, SINGLE, start)).toBeNull();
    expect(state.starts).toBe(0);
    expect(agentSide()).toBe(LOCAL_AGENT_SIDE);
  });

  it('service-user mode: puts the runner side in place once; stop closes it and the refusing side comes back', async () => {
    const { state, server, side, start } = fakeServer();
    expect(startServiceUserAgentSide(() => {}, SERVICE, start)).toBe(server);
    expect(startServiceUserAgentSide(() => {}, SERVICE, start)).toBe(server);
    expect(state.starts).toBe(1);
    expect(agentSide()).toBe(side);
    await stopServiceUserAgentSide();
    expect(state.closed).toBe(1);
    expect(agentSide()).toBe(REFUSING_AGENT_SIDE);
    await stopServiceUserAgentSide();
    expect(state.closed).toBe(1);
  });

  it('service-user mode with no usable gate: nothing listens, and every call refuses', async () => {
    setAgentSide(null);
    expect(startServiceUserAgentSide(() => {}, SERVICE, () => null)).toBeNull();
    await expect(agentSide().exec({ file: 'true', args: [], timeoutMs: 1_000, maxBuffer: 10 })).rejects.toMatchObject({ code: 'ENOAGENTSIDE' });
  });
});

describe('loadLocalAgentSide', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const tempDir = () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-load-local-'));
    dirs.push(dir);
    return dir;
  };

  // tsx loads local.ts with the '@' paths; vitest's own require does not, so this test checks the choice of file.
  // tests/unit/build/no-spawn.test.ts starts the real entry under tsx.
  it('from the source tree: local.ts beside it', () => {
    const dir = path.resolve(__dirname, '../../../src/lib/agent-side');
    expect(localEntryOf(dir)).toBe(path.join(dir, 'local.ts'));
  });

  it('from a bundle: the agent-local entry beside it wins', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, LOCAL_ENTRY), "exports.LOCAL_AGENT_SIDE = { kind: 'local', marker: 'bundle' };\n");
    expect((loadLocalAgentSide(dir) as IAgentSide & { marker?: string }).marker).toBe('bundle');
  });

  it('an entry with no local side is an error, not a quiet start', () => {
    const dir = tempDir();
    fs.writeFileSync(path.join(dir, LOCAL_ENTRY), "exports.LOCAL_AGENT_SIDE = { kind: 'runner' };\n");
    expect(() => loadLocalAgentSide(dir)).toThrow(/holds no local agent side/);
  });
});

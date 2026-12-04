import { execFile } from 'child_process';
import fs from 'fs/promises';
import http from 'http';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Rule 5: the owner gate's finding names the payload field (ownerItem). When the finding is one the mc ask flags fix
// (kind, act, proof or record), mc ask names those flags on the same line, in warn mode and in block mode. Other
// findings (sender, identity, party) and other commands (mission events, which takes raw JSON) print the server's text.

const ENTRY = path.resolve('bin/purplemux.js');
const run = promisify(execFile);
const FIX = 'add --act KIND --proof TEXT, or --record PATH';

const finding = (rule: string) => ({
  rule, itemId: 'q-3', measured: `measured ${rule}`, expected: `expected ${rule}`, message: `REFUSED item q-3: ${rule} finding (measured ${rule})`,
});

describe('purplemux mc ask: the owner gate names the flags that fix an owner-item finding', { timeout: 30_000 }, () => {
  let server: http.Server;
  let port = 0;
  let home = '';
  let eventsReply: { status: number; body: unknown } = { status: 200, body: {} };

  beforeEach(async () => {
    home = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-cli-mc-gate-'));
    server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const check = req.url?.startsWith('/api/cli/mission-control/questions/check');
        res.writeHead(check ? 200 : eventsReply.status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(check
          ? { ok: true, formatVersion: 2, minVersion: 1, defects: [], lint: [], question: {}, reshape: { enabled: false, reason: 'off' } }
          : eventsReply.body));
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

  const event = {
    eventId: 'evt-gate-1', schemaVersion: 1, workspaceId: 'ws-a', runId: 'run-1', expectedRevision: 0, producerAt: 1, bindingGeneration: 1,
    type: 'attention.opened',
    payload: { itemId: 'q-3', formatVersion: 2, kind: 'action', title: 'T', decision: 'D', whyNow: 'W', answerType: 'action-done',
      storyIds: [], blockingScope: 'story', canContinue: true },
  };
  const draft = async (): Promise<string> => {
    const file = path.join(home, 'draft.json');
    await fs.writeFile(file, JSON.stringify(event));
    return `@${file}`;
  };
  const stderrLines = (stderr: string, prefix: string) => stderr.split('\n').filter((line) => line.startsWith(prefix));

  it.each(['kind', 'act', 'proof', 'record'])('warn mode: a %s finding names the flags on its line', async (rule) => {
    eventsReply = { status: 200, body: { events: [{ id: 'e-1' }], cursor: 1, replayed: false, lint: [], ownerGate: [finding(rule)] } };
    const result = await cli(['mc', 'ask', '-w', 'ws-a', '--json', await draft()]);
    expect(result.code).toBe(0);
    expect(stderrLines(result.stderr, 'owner gate')).toEqual([`owner gate (warn mode; block refuses this): ${finding(rule).message}; ${FIX}`]);
  });

  it.each(['sender', 'identity', 'party'])('warn mode: a %s finding prints the server text alone (no flag fixes it)', async (rule) => {
    eventsReply = { status: 200, body: { events: [], cursor: 1, replayed: false, lint: [], ownerGate: [finding(rule)] } };
    const result = await cli(['mc', 'ask', '-w', 'ws-a', '--json', await draft()]);
    expect(stderrLines(result.stderr, 'owner gate')).toEqual([`owner gate (warn mode; block refuses this): ${finding(rule).message}`]);
    expect(result.stderr).not.toContain(FIX);
  });

  it.each(['kind', 'act', 'proof', 'record'])('block mode: a %s finding names the flags, then the refusal exits', async (rule) => {
    const findings = [finding('sender'), finding(rule)];
    eventsReply = { status: 403, body: { error: findings.map((f) => f.message).join('; '), code: 'owner-gate-refused', ownerGate: findings } };
    const result = await cli(['mc', 'ask', '-w', 'ws-a', '--json', await draft()]);
    expect(result.code).not.toBe(0);
    expect(stderrLines(result.stderr, 'owner gate')).toEqual([
      `owner gate (block mode): ${finding('sender').message}`,
      `owner gate (block mode): ${finding(rule).message}; ${FIX}`,
    ]);
    expect(result.stderr).toMatch(/^error: owner-gate-refused/m);
  });

  it('another refusal code prints no owner-gate line, even with findings in its body', async () => {
    eventsReply = { status: 409, body: { error: 'conflict', code: 'conflict', ownerGate: [finding('kind')] } };
    const result = await cli(['mc', 'ask', '-w', 'ws-a', '--json', await draft()]);
    expect(result.code).not.toBe(0);
    expect(stderrLines(result.stderr, 'owner gate')).toEqual([]);
  });

  it('mission events (raw JSON, no owner-item flags) prints no flag fix on a block refusal', async () => {
    eventsReply = { status: 403, body: { error: finding('kind').message, code: 'owner-gate-refused', ownerGate: [finding('kind')] } };
    const result = await cli(['mission', 'events', '-w', 'ws-a', '--json', JSON.stringify({ events: [event] })]);
    expect(result.code).not.toBe(0);
    expect(result.stderr).toMatch(/^error: owner-gate-refused/m);
    expect(result.stderr).not.toContain(FIX);
  });
});

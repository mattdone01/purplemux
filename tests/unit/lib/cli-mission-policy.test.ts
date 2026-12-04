import { execFile } from 'child_process';
import { createServer } from 'http';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';

// A remote tab exports PMUX_URL and PMUX_TAB_TOKEN, which outrank PMUX_PORT and PMUX_TOKEN: the CLI under test
// would reach the tab's live server instead of this stub (story 36 gate r1).
const callerFreeEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PMUX_'))),
  NODE_ENV: process.env.NODE_ENV,
});

// The first load of this module graph costs about 1 s alone and passed the 5 s test budget on a loaded gate
// (story hfl2-53). Load it once here, at collection, outside every test's budget; the tests' own imports
// resolve to this instance.
await import('@/lib/mission-control-runtime');

const run = promisify(execFile);
const cli = path.resolve('bin/cli.js');
const servers: ReturnType<typeof createServer>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  })));
});

const humanInboxPolicy = {
  version: 1,
  legacyReviewPending: 2,
  guidance: 'Review legacy candidates on the next ordinary turn.',
};

const runMission = async (
  args: string[],
  responseBody: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const server = createServer((request, response) => {
    // The pending-answers route of mc-receipts is absent here: these tests pin the older server's snapshot read.
    if (request.url?.startsWith('/api/cli/mission-control/answers')) {
      response.writeHead(404, { 'Content-Type': 'text/html' });
      response.end('<html>404</html>');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(responseBody));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a port');
  const result = await run(process.execPath, [cli, 'mission', ...args, '-w', 'ws-one'], {
    env: { ...callerFreeEnv(), PMUX_PORT: String(address.port), PMUX_TOKEN: 'test-token' },
  });
  return JSON.parse(result.stdout) as Record<string, unknown>;
};

describe('Mission Control CLI policy forwarding', () => {
  it.each([false, true])('keeps human inbox guidance in answers output (all=%s)', async (all) => {
    const output = await runMission(
      ['answers', ...(all ? ['--all'] : [])],
      { answers: [], deliveries: [], items: [], runs: [], humanInboxPolicy },
    );

    expect(output.humanInboxPolicy).toEqual(humanInboxPolicy);
  });

  it.each([
    ['snapshot', ['snapshot'], { cursor: 1, humanInboxPolicy }],
    ['events', ['events', '--json', '{"events":[]}'], { events: [], cursor: 1, replayed: false, humanInboxPolicy }],
  ])('keeps human inbox guidance in %s output', async (_name, args, responseBody) => {
    const output = await runMission(args as string[], responseBody as Record<string, unknown>);

    expect(output.humanInboxPolicy).toEqual(humanInboxPolicy);
  });
});

describe('Mission Control CLI pull commands (story 12)', () => {
  const answer = { id: '3f2b8c1e-9a4d-4e6f-8b2a-1c3d5e7f9a0b', runId: "run one's", itemId: 'item-a', createdAt: 1_700_000_000_500 };
  const item = { id: 'item-a', runId: "run one's", state: 'answered', revision: 4, title: 'Choose' };
  const delivery = { answerId: answer.id, runId: answer.runId, state: 'submitted' };

  it('prints the exact ack command for each pending answer, shell-quoting producer-chosen ids', async () => {
    const output = await runMission(['answers'], {
      answers: [answer], deliveries: [delivery], items: [item],
      runs: [{ id: answer.runId, binding: { generation: 7 } }], humanInboxPolicy,
    });

    const [row] = output.answers as Array<Record<string, unknown>>;
    expect(row.ackCommand).toBe(
      `purplemux mission ack -w ws-one --run 'run one'\\''s' --answer ${answer.id} --generation 7 --revision 4 --producer-at 1700000000500 --receipt "<what you will do>"`,
    );
  });

  it('prints no ack command while the run has no binding', async () => {
    const output = await runMission(['answers'], {
      answers: [answer], deliveries: [delivery], items: [item], runs: [{ id: answer.runId, binding: null }], humanInboxPolicy,
    });
    expect((output.answers as Array<Record<string, unknown>>)[0].ackCommand).toBeNull();
  });

  it('prints the reconcile steps for this workspace\'s pending bootstrap entries only', async () => {
    const output = await runMission(['bootstrap'], {
      bootstrap: {
        id: 'bootstrap-one',
        entries: [
          { workspaceId: 'ws-one', runId: 'run-a', state: 'queued', binding: { tabId: 'tab-orch' } },
          { workspaceId: 'ws-one', runId: 'run-b', state: 'confirmed', binding: { tabId: 'tab-orch' } },
          { workspaceId: 'ws-two', runId: 'run-c', state: 'queued', binding: { tabId: 'tab-other' } },
        ],
      },
      runs: [{ id: 'run-a', revision: 0, objective: 'Ship it', phase: 'implementation' }],
      items: [{ id: 'q-1', runId: 'run-a', state: 'candidate', title: 'Rollout?' }],
    });

    expect(output.workspaceId).toBe('ws-one');
    const entries = output.entries as Array<{ runId: string; steps: string[] }>;
    expect(entries.map((entry) => entry.runId)).toEqual(['run-a']);
    expect(entries[0].steps).toContain('Observed objective: Ship it; phase: implementation; possible outstanding questions: q-1: Rollout?.');
    expect(entries[0].steps.join('\n')).toContain('emitting run.resumed for run run-a with tabId tab-orch, expectedRevision 0, bindingGeneration 0, transferPendingAnswers false');
  });

  it('prints an empty list when there is no bootstrap', async () => {
    const output = await runMission(['bootstrap'], { bootstrap: null, runs: [], items: [] });
    expect(output.entries).toEqual([]);
  });
});

describe('mission bootstrap reads every pending bootstrap, keyed like the notice (story 12 CONFIRM)', () => {
  it('prints the older bootstrap\'s pending entry with the key the server typed', async () => {
    const { missionBootstrapKey } = await import('@/lib/mission-control-runtime');
    const output = await runMission(['bootstrap'], {
      bootstrap: { id: 'bootstrap-second', entries: [{ workspaceId: 'ws-one', runId: 'run-a', state: 'provisional', binding: null }] },
      pendingBootstrapEntries: [
        { bootstrapId: 'bootstrap-first', entry: { workspaceId: 'ws-one', runId: 'run-a', state: 'queued', binding: { tabId: 'tab-orch' } } },
        { bootstrapId: 'bootstrap-first', entry: { workspaceId: 'ws-two', runId: 'run-z', state: 'queued', binding: { tabId: 'tab-x' } } },
      ],
      runs: [{ id: 'run-a', revision: 0, objective: 'Ship it', phase: 'implementation' }],
      items: [],
    });
    const entries = output.entries as Array<{ key: string; bootstrapId: string; runId: string; steps: string[] }>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ bootstrapId: 'bootstrap-first', runId: 'run-a', key: missionBootstrapKey('bootstrap-first', 'ws-one', 'run-a') });
    expect(entries[0].steps.join('\n')).toContain('run.resumed for run run-a with tabId tab-orch');
  });
});

describe('mission bootstrap lists the bound runs of the workspace (orchestrator rebind)', () => {
  const boundTo = (tabId: string, generation: number) => ({ tabId, providerId: 'claude', sessionId: `session-${tabId}`, generation, runtimeGeneration: null });

  it('prints an open run with the tab and generation the server holds after a handoff', async () => {
    const output = await runMission(['bootstrap'], {
      bootstrap: null,
      pendingBootstrapEntries: [],
      runs: [
        { id: 'run-a', workspaceId: 'ws-one', state: 'waiting', revision: 5, objective: 'Safeguard the cutover', phase: 'cutover', binding: boundTo('tab-next', 2) },
        { id: 'run-done', workspaceId: 'ws-one', state: 'completed', revision: 9, objective: 'Old', phase: null, binding: boundTo('tab-next', 4) },
        { id: 'run-dropped', workspaceId: 'ws-one', state: 'cancelled', revision: 3, objective: 'Dropped', phase: null, binding: boundTo('tab-next', 1) },
        { id: 'run-provisional', workspaceId: 'ws-one', state: 'running', revision: 0, objective: 'Unknown', phase: null, binding: null },
        { id: 'run-foreign', workspaceId: 'ws-two', state: 'running', revision: 1, objective: 'Other', phase: null, binding: boundTo('tab-x', 1) },
      ],
      items: [],
    });

    expect(output.entries).toEqual([]);
    expect(output.runs).toEqual([
      { runId: 'run-a', objective: 'Safeguard the cutover', phase: 'cutover', state: 'waiting', revision: 5, tabId: 'tab-next', bindingGeneration: 2 },
    ]);
  });

  it('prints no bound run for a workspace that has none', async () => {
    const output = await runMission(['bootstrap'], { bootstrap: null, pendingBootstrapEntries: [], runs: [], items: [] });

    expect(output).toEqual({ workspaceId: 'ws-one', entries: [], runs: [] });
  });
});

// mc-receipts R1 (design §2; Owner desk ask 3): a stub that answers per route and records every request.
interface IRouted { status?: number; body: unknown; json?: boolean }
const runRouted = async (
  args: string[],
  route: (method: string, url: string, body: unknown) => IRouted,
): Promise<{ stdout: string; stderr: string; code: number; requests: Array<{ method: string; url: string; body: unknown }> }> => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) as unknown : null;
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      const answer = route(request.method ?? '', request.url ?? '', body);
      const json = answer.json !== false;
      response.writeHead(answer.status ?? 200, { 'Content-Type': json ? 'application/json' : 'text/html' });
      response.end(json ? JSON.stringify(answer.body) : String(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a port');
  try {
    const result = await run(process.execPath, [cli, 'mission', ...args], {
      env: { ...callerFreeEnv(), PMUX_PORT: String(address.port), PMUX_TOKEN: 'test-token' },
    });
    return { stdout: result.stdout, stderr: result.stderr, code: 0, requests };
  } catch (error) {
    const failed = error as { stdout: string; stderr: string; code: number };
    return { stdout: failed.stdout, stderr: failed.stderr, code: failed.code, requests };
  }
};

describe('mission answers reads the server\'s pending view (mc-receipts §2)', () => {
  const pending = {
    id: 'answer-1', runId: 'run-a', itemId: 'item-a', createdAt: 1_700_000_000_500, itemRevision: 4, bindingGeneration: 7,
    delivery: { state: 'submitted' }, receipt: { state: 'received', receivedVia: 'read' },
  };

  it('prints each answer with the ack command that carries the receipt placeholder', async () => {
    const result = await runRouted(['answers', '-w', 'ws-one'], () => ({ body: { workspaceId: 'ws-one', humanInboxPolicy, answers: [pending], readStamped: ['answer-1'] } }));
    const output = JSON.parse(result.stdout) as { answers: Array<Record<string, unknown>>; readStamped: string[] };
    expect(result.requests.map((r) => r.url)).toEqual(['/api/cli/mission-control/answers?workspaceId=ws-one']);
    expect(output.answers[0].ackCommand).toBe('purplemux mission ack -w ws-one --run run-a --answer answer-1 --generation 7 --revision 4 --producer-at 1700000000500 --receipt "<what you will do>"');
    expect(output.answers[0].receipt).toEqual(pending.receipt);
    expect(output.readStamped).toEqual(['answer-1']);
  });

  it('passes --run to the route', async () => {
    const result = await runRouted(['answers', '-w', 'ws-one', '--run', 'run-a'], () => ({ body: { answers: [], humanInboxPolicy } }));
    expect(result.requests[0].url).toBe('/api/cli/mission-control/answers?workspaceId=ws-one&runId=run-a');
  });

  it('--all and --unresolved read the snapshot and never the stamping route', async () => {
    const snapshot = {
      humanInboxPolicy, deliveries: [], runs: [],
      items: [{ id: 'item-a', state: 'answered', answerId: 'answer-1' }, { id: 'item-b', state: 'answered', answerId: 'answer-2' }, { id: 'item-c', state: 'resolved', answerId: 'answer-3' }],
      answers: [
        { id: 'answer-2', itemId: 'item-b', runId: 'run-a', createdAt: 2, receipt: { acknowledgedAt: 5, closedAs: null } },
        { id: 'answer-1', itemId: 'item-a', runId: 'run-a', createdAt: 1, receipt: { acknowledgedAt: 4, closedAs: null } },
        { id: 'answer-3', itemId: 'item-c', runId: 'run-a', createdAt: 0, receipt: { acknowledgedAt: 3, closedAs: 'resolved' } },
        { id: 'answer-4', itemId: 'item-d', runId: 'run-a', createdAt: 0, receipt: { acknowledgedAt: null, closedAs: null } },
      ],
    };
    const all = await runRouted(['answers', '-w', 'ws-one', '--all'], () => ({ body: snapshot }));
    expect(all.requests.map((r) => r.url)).toEqual(['/api/cli/mission-control?workspaceId=ws-one']);
    expect((JSON.parse(all.stdout) as { answers: unknown[] }).answers).toHaveLength(4);
    const unresolved = await runRouted(['answers', '-w', 'ws-one', '--unresolved'], () => ({ body: snapshot }));
    expect(unresolved.requests.map((r) => r.url)).toEqual(['/api/cli/mission-control?workspaceId=ws-one']);
    const rows = (JSON.parse(unresolved.stdout) as { answers: Array<{ id: string; resolveCommand: string }> }).answers;
    expect(rows.map((row) => row.id)).toEqual(['answer-1', 'answer-2']);
    expect(rows[0].resolveCommand).toBe('purplemux mission resolve -w ws-one --item item-a --resolution "<what was done>"');
  });

  it('--unresolved on a server before receipts exits 6, never a false empty list (review R1 r1, finding 7)', async () => {
    const older = {
      humanInboxPolicy, deliveries: [], runs: [],
      items: [{ id: 'item-a', state: 'answered', answerId: 'answer-1' }],
      answers: [{ id: 'answer-1', itemId: 'item-a', runId: 'run-a', createdAt: 1 }],
    };
    const result = await runRouted(['answers', '-w', 'ws-one', '--unresolved'], () => ({ body: older }));
    expect(result.code).toBe(6);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('the server predates receipts: 1 of 1 answers carry no receipt (expected one on each)');
    // --all still reads the older server: it never needed a receipt.
    const all = await runRouted(['answers', '-w', 'ws-one', '--all'], () => ({ body: older }));
    expect(all.code).toBe(0);
  });
});

describe('mission ack --receipt (design §2; Owner desk ask 3)', () => {
  const ackArgs = ['ack', '-w', 'ws-one', '--run', 'run-a', '--answer', 'answer-1', '--generation', '7', '--revision', '4', '--producer-at', '1700000000500'];
  const warning = { answerId: 'answer-1', itemId: 'item-a', rule: 'receipt-missing', message: 'answer answer-1 is acknowledged with no receipt: the owner reads "no receipt yet".' };

  it('an ack without --receipt prints the owed line once; a second ack prints nothing more', async () => {
    let acks = 0;
    const route = () => {
      acks += 1;
      return { body: { events: [], cursor: 1, replayed: acks > 1, ...(acks === 1 ? { receiptWarning: [warning] } : {}) } };
    };
    const first = await runRouted(ackArgs, route);
    expect(first.requests[0].body).toMatchObject({ events: [{ eventId: 'mission-ack-answer-1', type: 'answer.acknowledged', payload: { answerId: 'answer-1' } }] });
    expect((first.requests[0].body as { events: Array<{ payload: object }> }).events[0].payload).not.toHaveProperty('receipt');
    expect(first.stderr.match(/receipt owed:/g)).toHaveLength(1);
    expect(first.stderr).toContain('purplemux mission ack -w ws-one --run run-a --answer answer-1 --generation 7 --revision 4 --producer-at 1700000000500 --receipt "<what you will do>"');
    const second = await runRouted(ackArgs, route);
    expect(second.stderr).not.toContain('receipt owed');
  });

  it('a later ack --receipt sends the text under its own event id; the same text again is the same id', async () => {
    const one = await runRouted([...ackArgs, '--receipt', 'received; doing X'], () => ({ body: { events: [], cursor: 1, replayed: false } }));
    const two = await runRouted([...ackArgs, '--receipt', 'received; doing X'], () => ({ body: { events: [], cursor: 1, replayed: true } }));
    const other = await runRouted([...ackArgs, '--receipt', 'received; doing Y'], () => ({ body: { events: [], cursor: 1, replayed: false } }));
    const eventOf = (r: { requests: Array<{ body: unknown }> }) => (r.requests[0].body as { events: Array<{ eventId: string; payload: Record<string, unknown> }> }).events[0];
    expect(eventOf(one).payload).toEqual({ answerId: 'answer-1', receipt: 'received; doing X' });
    expect(eventOf(one).eventId).toMatch(/^mission-ack-answer-1-r[0-9a-f]{12}$/);
    expect(eventOf(two).eventId).toBe(eventOf(one).eventId);
    expect(eventOf(other).eventId).not.toBe(eventOf(one).eventId);
    expect(one.stderr).not.toContain('receipt owed');
  });

  it('keeps an explicit --event-id from an older printed command as the base', async () => {
    const result = await runRouted([...ackArgs, '--event-id', 'mission-ack-answer-1', '--receipt', 'received'], () => ({ body: { events: [] } }));
    expect((result.requests[0].body as { events: Array<{ eventId: string }> }).events[0].eventId).toMatch(/^mission-ack-answer-1-r[0-9a-f]{12}$/);
  });

  it('exits 2 on the server\'s receipt-required refusal (block mode)', async () => {
    const result = await runRouted(ackArgs, () => ({ status: 400, body: { error: 'mission.receipt.mode is block', code: 'receipt-required' } }));
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('mission.receipt.mode is block');
  });
});

describe('mission pin, unpin and resolve compose the event from the snapshot', () => {
  const snapshot = {
    runs: [{ id: 'run-a', binding: { generation: 3, tabId: 'tab-orch' } }],
    items: [{ id: 'item-a', runId: 'run-a', state: 'answered', revision: 5, updatedAt: 1_700_000_000_900 }],
    answers: [{ id: 'answer-1', itemId: 'item-a', runId: 'run-a', createdAt: 1_700_000_000_500, receipt: { pin: { at: 1_700_000_001_000 } } }],
    deliveries: [],
  };
  const routes = (method: string) => (method === 'GET' ? { body: snapshot } : { body: { events: [], cursor: 1, replayed: false } });
  const posted = (r: { requests: Array<{ method: string; body: unknown }> }) =>
    (r.requests.find((q) => q.method === 'POST')?.body as { events: Array<Record<string, unknown>> }).events[0];

  it('pins until 23:59 AEDT of a bare date, with the run, revision and generation the snapshot holds', async () => {
    const result = await runRouted(['pin', '-w', 'ws-one', '--answer', 'answer-1', '--until', '2026-12-05', '--tool', 'release-tool', '--reason', 'waits for payment 1'], routes);
    expect(posted(result)).toMatchObject({
      type: 'answer.pinned', runId: 'run-a', expectedRevision: 5, bindingGeneration: 3, producerAt: 1_700_000_001_000,
      payload: { answerId: 'answer-1', until: Date.UTC(2026, 11, 5, 12, 59), tool: 'release-tool', reason: 'waits for payment 1' },
    });
  });

  it('reads 23:59 AEST of a winter date, and an ISO time as given', async () => {
    const winter = await runRouted(['pin', '-w', 'ws-one', '--answer', 'answer-1', '--until', '2026-07-01', '--tool', 't'], routes);
    expect(posted(winter)).toMatchObject({ payload: { until: Date.UTC(2026, 6, 1, 13, 59) } });
    const iso = await runRouted(['pin', '-w', 'ws-one', '--answer', 'answer-1', '--until', '2026-12-05T10:00:00+11:00', '--tool', 't'], routes);
    expect(posted(iso)).toMatchObject({ payload: { until: Date.UTC(2026, 11, 4, 23, 0) } });
  });

  it('refuses an --until that is no date, with nothing posted', async () => {
    const result = await runRouted(['pin', '-w', 'ws-one', '--answer', 'answer-1', '--until', 'friday', '--tool', 't'], routes);
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('--until is "friday"');
    expect(result.requests.some((q) => q.method === 'POST')).toBe(false);
  });

  it('unpins the live pin under an id the pin names', async () => {
    const result = await runRouted(['unpin', '-w', 'ws-one', '--answer', 'answer-1'], routes);
    expect(posted(result)).toMatchObject({ eventId: 'mission-unpin-answer-1-1700000001000', type: 'answer.unpinned', payload: { answerId: 'answer-1' } });
  });

  it('pin, unpin, then the same pin is a new event; a re-run with nothing between replays (review R1 r1, finding 4)', async () => {
    const pinArgs = ['pin', '-w', 'ws-one', '--answer', 'answer-1', '--until', '2026-12-05', '--tool', 'release-tool'];
    const withPin = (pin: Record<string, unknown> | null) => (method: string) => (method === 'GET'
      ? { body: { ...snapshot, answers: [{ ...snapshot.answers[0], receipt: { pin } }] } }
      : { body: { events: [], cursor: 1, replayed: false } });
    const first = posted(await runRouted(pinArgs, withPin(null)));
    const again = posted(await runRouted(pinArgs, withPin(null)));
    expect(again.eventId).toBe(first.eventId);
    expect(first.producerAt).toBe(1_700_000_000_500);
    const live = { at: 1_700_000_001_000, unpinnedAt: null };
    const afterPin = posted(await runRouted(pinArgs, withPin(live)));
    expect(afterPin.eventId).not.toBe(first.eventId);
    const afterUnpin = posted(await runRouted(pinArgs, withPin({ ...live, unpinnedAt: 1_700_000_002_000 })));
    expect(new Set([first.eventId, afterPin.eventId, afterUnpin.eventId]).size).toBe(3);
    expect(afterUnpin.producerAt).toBe(1_700_000_002_000);
  });

  it('resolves an item at its revision', async () => {
    const result = await runRouted(['resolve', '-w', 'ws-one', '--item', 'item-a', '--resolution', 'Applied the rollout'], routes);
    expect(posted(result)).toMatchObject({
      eventId: 'mission-resolve-item-a-r5', type: 'attention.resolved', expectedRevision: 5, bindingGeneration: 3,
      payload: { itemId: 'item-a', resolution: 'Applied the rollout' },
    });
  });

  it('refuses an answer the snapshot does not hold (exit 7)', async () => {
    const result = await runRouted(['pin', '-w', 'ws-one', '--answer', 'answer-9', '--until', '2026-12-05', '--tool', 't'], routes);
    expect(result.code).toBe(7);
  });
});

describe('mission receipts prints the day\'s count', () => {
  const body = {
    day: '2026-12-04', dayStart: 0, dayEnd: 1, generatedAt: 1,
    workspaces: [{ workspaceId: 'ws-one', workspaceName: 'Payments', ownerAnswers: 3, receivedOnTime: 1, receivedLate: 1, notReceived: 1, overdue: 0, pinned: 0, done: 1 }],
    total: { ownerAnswers: 3, receivedOnTime: 1, receivedLate: 1, notReceived: 1, overdue: 0, pinned: 0, done: 1 },
  };

  it('reads one workspace and prints a row per workspace and the total', async () => {
    const result = await runRouted(['receipts', '-w', 'ws-one', '--day', '2026-12-04'], () => ({ body }));
    expect(result.requests[0].url).toBe('/api/cli/mission-control/receipts?workspaceId=ws-one&day=2026-12-04');
    expect(result.stdout).toContain('owner answers of 2026-12-04 (AEDT)');
    expect(result.stdout).toMatch(/Payments \(ws-one\)\s+3\s+1\s+1\s+1\s+0\s+0\s+1/);
    expect(result.stdout).toMatch(/total\s+3/);
  });

  it('asks the fleet with --fleet, and prints JSON with --json', async () => {
    const result = await runRouted(['receipts', '--fleet', '--json'], () => ({ body }));
    expect(result.requests[0].url).toBe('/api/cli/mission-control/receipts?fleet=1');
    expect(JSON.parse(result.stdout)).toEqual(body);
  });

  it('needs one of -w or --fleet', async () => {
    const result = await runRouted(['receipts'], () => ({ body }));
    expect(result.code).toBe(2);
    expect(result.requests).toHaveLength(0);
  });
});

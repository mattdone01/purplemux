import { execFile } from 'child_process';
import { createServer } from 'http';
import path from 'path';
import { promisify } from 'util';
import { afterEach, describe, expect, it } from 'vitest';

// mc-receipts R2b: the CLI faces — `mission close-deleted` and the board's answer lines — against a stub server.
// Every row is invented.

const run = promisify(execFile);
const cli = path.resolve('bin/cli.js');
const servers: ReturnType<typeof createServer>[] = [];
const callerFreeEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('PMUX_'))),
  NODE_ENV: process.env.NODE_ENV,
});

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  })));
});

interface IRouted { status?: number; body: unknown }

const runRouted = async (args: string[], route: (method: string, url: string, body: unknown) => IRouted) => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer((request, response) => {
    let raw = '';
    request.on('data', (chunk: Buffer) => { raw += chunk.toString(); });
    request.on('end', () => {
      const body = raw ? JSON.parse(raw) as unknown : null;
      requests.push({ method: request.method ?? '', url: request.url ?? '', body });
      const answer = route(request.method ?? '', request.url ?? '', body);
      response.writeHead(answer.status ?? 200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(answer.body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('test server did not bind a port');
  try {
    const result = await run(process.execPath, [cli, ...args], { env: { ...callerFreeEnv(), PMUX_PORT: String(address.port), PMUX_TOKEN: 'test-token' } });
    return { stdout: result.stdout, stderr: result.stderr, code: 0, requests };
  } catch (error) {
    const failed = error as { stdout: string; stderr: string; code: number };
    return { stdout: failed.stdout, stderr: failed.stderr, code: failed.code, requests };
  }
};

// 3 Dec 2026 22:00Z is 4 Dec 09:00 AEDT.
const T0 = Date.UTC(2026, 11, 3, 22, 0, 0);

describe('purplemux mission close-deleted', () => {
  it('--list prints the items with their receipt state in AEDT, and the command to close them', async () => {
    const result = await runRouted(['mission', 'close-deleted', '--workspace', 'ws-gone', '--list'], () => ({
      body: {
        workspaceId: 'ws-gone', name: 'Invented Gone', deleteRecord: null,
        items: [{ itemId: 'item-a', title: 'Invented question', state: 'answered', answerId: 'ans-a', receipt: { state: 'orphaned', receivedAt: T0 }, closedByDelete: null }],
      },
    }));
    expect(result.code).toBe(0);
    expect(result.requests).toEqual([{ method: 'GET', url: '/api/cli/mission-control/close-deleted?workspaceId=ws-gone', body: null }]);
    expect(result.stdout).toBe([
      'workspace ws-gone (Invented Gone): no delete record (deleted before G3); 1 item(s) not closed, 0 closed by the delete or a record',
      '  item-a  [answered]  answer ans-a (orphaned, received 2026-12-04 09:00 AEDT)  Invented question',
      'close them: purplemux mission close-deleted --workspace ws-gone --record "<why>" [--item ID]...',
      '',
    ].join('\n'));
  });

  it('--list after a delete prints the items the delete closed, each marked, and no close command (R2b r1 #1)', async () => {
    const result = await runRouted(['mission', 'close-deleted', '--workspace', 'ws-gone', '--list'], () => ({
      body: {
        workspaceId: 'ws-gone', name: 'Invented Gone', deleteRecord: { id: 'ws-gone', name: 'Invented Gone', deletedAt: T0, recordedBy: 'delete' },
        items: [
          { itemId: 'item-q', title: 'Invented open question', state: 'cancelled', answerId: null, receipt: null, closedByDelete: { closedAs: 'workspace-deleted', at: T0 } },
          { itemId: 'item-a', title: 'Invented answer', state: 'cancelled', answerId: 'ans-a', receipt: { state: 'closed', receivedAt: null }, closedByDelete: { closedAs: 'workspace-deleted', at: T0 } },
          { itemId: 'item-r', title: 'Invented recorded', state: 'cancelled', answerId: 'ans-r', receipt: { state: 'closed', receivedAt: T0 }, closedByDelete: { closedAs: 'record', at: T0 + 60_000 } },
        ],
      },
    }));
    expect(result.code).toBe(0);
    expect(result.stdout).toBe([
      'workspace ws-gone (Invented Gone): deleted 2026-12-04 09:00 AEDT; 0 item(s) not closed, 3 closed by the delete or a record',
      '  item-q  [closed by the delete 2026-12-04 09:00 AEDT]  answer — (no answer)  Invented open question',
      '  item-a  [closed by the delete 2026-12-04 09:00 AEDT]  answer ans-a (received never)  Invented answer',
      '  item-r  [closed with a record 2026-12-04 09:01 AEDT]  answer ans-r (received 2026-12-04 09:00 AEDT)  Invented recorded',
      '',
    ].join('\n'));
  });

  it('--list against a server with no closedByDelete reads every item as open', async () => {
    const result = await runRouted(['mission', 'close-deleted', '--workspace', 'ws-gone', '--list'], () => ({
      body: { workspaceId: 'ws-gone', name: '', deleteRecord: null, items: [{ itemId: 'item-a', title: 'Invented', state: 'open', answerId: null, receipt: null }] },
    }));
    expect(result.stdout).toContain('1 item(s) not closed, 0 closed by the delete or a record');
    expect(result.stdout).toContain('close them: purplemux mission close-deleted');
  });

  it('--record posts the record and the named items, and prints what closed', async () => {
    const result = await runRouted(['mission', 'close-deleted', '--workspace', 'ws-gone', '--record', 'Invented: the seat is gone', '--item', 'item-a', '--item', 'item-b'], () => ({
      body: {
        workspaceId: 'ws-gone', recordWritten: true, deleteRecord: { id: 'ws-gone', name: 'Invented Gone', deletedAt: T0, recordedBy: 'close-deleted' },
        close: { closedItemIds: ['item-a'], answers: 1, answersNoReceipt: 1, openQuestions: 0, runs: 0, deliveries: 1, skipped: [{ itemId: 'item-b', reason: 'already cancelled' }] },
      },
    }));
    expect(result.code).toBe(0);
    expect(result.requests[0]).toEqual({
      method: 'POST', url: '/api/cli/mission-control/close-deleted',
      body: { workspaceId: 'ws-gone', record: 'Invented: the seat is gone', itemIds: ['item-a', 'item-b'] },
    });
    expect(result.stdout).toContain('workspace ws-gone: closed 1 item(s) (1 answer(s), 1 with no receipt; 0 open question(s)), 0 run(s), 1 delivery(ies) held');
    expect(result.stdout).toContain('delete record written (recordedBy close-deleted, name Invented Gone)');
    expect(result.stdout).toContain('  not closed: item-b (already cancelled)');
  });

  it('a listed workspace exits 3 with the server\'s words', async () => {
    const result = await runRouted(['mission', 'close-deleted', '--workspace', 'ws-a', '--record', 'x'], () => ({
      status: 409, body: { code: 'workspace-listed', error: 'ws-a is a live workspace (the store lists it); close-deleted closes only a deleted workspace\'s items' },
    }));
    expect(result.code).toBe(3);
    expect(result.stderr).toContain('ws-a is a live workspace');
  });

  it.each([
    [['--workspace', 'ws-gone'], 'needs one of --list or --record TEXT'],
    [['--workspace', 'ws-gone', '--list', '--record', 'x'], 'needs one of --list or --record TEXT'],
    [['--list'], 'needs --workspace WS'],
    [['--workspace', 'ws-gone', '--list', '--item', 'item-a'], '--item goes with --record'],
  ])('refuses %j before any request', async (args, message) => {
    const result = await runRouted(['mission', 'close-deleted', ...args], () => ({ body: {} }));
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(message);
    expect(result.requests).toEqual([]);
  });
});

describe('purplemux board show: the owner\'s answers (mc-receipts §2)', () => {
  const board = (receipts: unknown) => ({
    workspaceId: 'ws-one', ageMs: 0, generatedAt: T0, line: 'ws-one: no constraint', staleSince: null, curator: null, onTrack: null,
    constraint: null, needsYou: [], stuck: [], stuckTotal: 0, anomalies: [],
    inputs: { ledger: { state: 'ok' }, flow: { state: 'ok' }, spend: { state: 'ok' }, pool: { state: 'ok' } },
    ...(receipts === undefined ? {} : { receipts }),
  });
  const receipts = {
    notReceived: [{ itemId: 'item-a', answerId: 'ans-a', title: 'Invented rollout', answeredAt: T0, receivedAt: null, state: 'no-receiver' }],
    overdue: [{ itemId: 'item-b', answerId: 'ans-b', title: 'Invented approval', answeredAt: T0 - 3 * 86_400_000, receivedAt: T0 - 2 * 86_400_000 - 3_600_000, state: 'overdue' }],
    pinned: 1,
    counts: { notReceived: 1, overdue: 1, pinned: 1 },
  };
  const show = (body: unknown, ...flags: string[]) => runRouted(['board', 'show', '-w', 'ws-one', ...flags], () => ({ body }));

  it('prints the counts and one line per answer, times in AEDT', async () => {
    const result = await show(board(receipts));
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('answers: 1 not received over 2 min · 1 received, not done over 24 h · 1 pinned\n'
      + '  item-a  Invented rollout · answered 2026-12-04 09:00 AEDT, not received (no live receiver)\n'
      + '  item-b  Invented approval · received 2026-12-02 08:00 AEDT, not done after 2 d\n');
  });

  it('--line appends the answers only when one is not received or not done', async () => {
    expect((await show(board(receipts), '--line')).stdout).toBe('ws-one: no constraint · answers: 1 not received, 1 not done\n');
    const quiet = { notReceived: [], overdue: [], pinned: 2, counts: { notReceived: 0, overdue: 0, pinned: 2 } };
    expect((await show(board(quiet), '--line')).stdout).toBe('ws-one: no constraint\n');
  });

  it('says unknown, never 0, when Mission Control is unreadable or the server predates receipts', async () => {
    expect((await show(board(null))).stdout).toContain('answers: unknown (Mission Control unreadable)');
    expect((await show(board(undefined))).stdout).toContain('answers: not served (the server predates receipts)');
    expect((await show(board(undefined), '--line')).stdout).toBe('ws-one: no constraint\n');
  });
});

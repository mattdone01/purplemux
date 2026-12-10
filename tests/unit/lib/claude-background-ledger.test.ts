import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  MONITOR_EXPIRY_GRACE_MS,
  __testing,
  applyBackgroundLine,
  createBackgroundLedger,
  latestBackgroundActivityAt,
  mergeLedgers,
  openBackgroundTasks,
  readBackgroundLedger,
} from '@/lib/providers/claude/background-ledger';
import { PATH_CONFINEMENT_CODE } from '@/lib/confine';

const FIXTURES = path.join(__dirname, '../../fixtures/claude-background');
const at = (iso: string) => Date.parse(iso);

/** A folder under the Claude transcript root, where the agent side reads a transcript (S5b2-2c). */
const projectsTmp = async (): Promise<string> => {
  const root = path.join(os.homedir(), '.claude', 'projects');
  await fs.mkdir(root, { recursive: true });
  return fs.mkdtemp(path.join(root, 'pmux-ledger-'));
};

const fixtureLines = async (name: string): Promise<string[]> =>
  (await fs.readFile(path.join(FIXTURES, name), 'utf-8')).split('\n').filter((l) => l.trim());

const ledgerOf = (lines: string[]) => {
  const ledger = createBackgroundLedger();
  for (const line of lines) applyBackgroundLine(ledger, line);
  return ledger;
};

const openIds = (lines: string[], now: number) =>
  openBackgroundTasks(ledgerOf(lines), now).map((t) => t.id).sort();

const toolResult = (tur: Record<string, unknown>, extra: Record<string, unknown> = {}) => JSON.stringify({
  type: 'user',
  isSidechain: false,
  timestamp: '2026-09-26T01:00:00.000Z',
  message: { content: [{ type: 'tool_result', content: 'x' }] },
  toolUseResult: tur,
  ...extra,
});

describe('background ledger — Claude Code 2.1.283 shapes', () => {
  it('keeps exactly the async agent and the live monitor open at the end of the recorded turn', async () => {
    const lines = await fixtureLines('shapes-2.1.283.jsonl');
    expect(openIds(lines, at('2026-09-26T02:35:00.000Z'))).toEqual(['aagent0001', 'bmon0001']);
  });

  it('closes the agent on a task notification delivered as a user message', async () => {
    const lines = [...await fixtureLines('shapes-2.1.283.jsonl'), ...await fixtureLines('agent-completed.jsonl')];
    expect(openIds(lines, at('2026-09-26T02:35:00.000Z'))).toEqual(['bmon0001']);
  });

  it('ends a monitor at its deadline plus grace even when no expiry notice was written', async () => {
    const lines = await fixtureLines('shapes-2.1.283.jsonl');
    const deadline = at('2026-09-26T02:04:00.000Z') + 30 * 60 * 1000;
    expect(openIds(lines, deadline + MONITOR_EXPIRY_GRACE_MS)).toContain('bmon0001');
    expect(openIds(lines, deadline + MONITOR_EXPIRY_GRACE_MS + 1)).not.toContain('bmon0001');
  });

  it('records a monitor event as activity without ending the monitor', async () => {
    const ledger = ledgerOf(await fixtureLines('shapes-2.1.283.jsonl'));
    expect(ledger.lastEventAt.get('bmon0001')).toBe(at('2026-09-26T02:10:00.000Z'));
  });

  it('counts the shell moved to the background on its timeout until its attachment notification', async () => {
    const lines = await fixtureLines('shapes-2.1.283.jsonl');
    const upToStart = lines.findIndex((l) => l.includes('bshell02')) + 1;
    expect(openIds(lines.slice(0, upToStart), at('2026-09-26T02:03:00.000Z'))).toContain('bshell02');
    expect(openIds(lines, at('2026-09-26T02:35:00.000Z'))).not.toContain('bshell02');
  });

  it('ends a shell stopped with TaskStop', async () => {
    const lines = await fixtureLines('shapes-2.1.283.jsonl');
    const beforeStop = lines.findIndex((l) => l.includes('Successfully stopped'));
    expect(openIds(lines.slice(0, beforeStop), at('2026-09-26T02:13:30.000Z'))).toContain('bshell03');
    expect(openIds(lines, at('2026-09-26T02:35:00.000Z'))).not.toContain('bshell03');
  });

  it('never opens a task from quoted text, a sidechain entry or assistant text', async () => {
    const ids = [...ledgerOf(await fixtureLines('shapes-2.1.283.jsonl')).open.keys()];
    expect(ids).not.toContain('bquoted1');
    expect(ids).not.toContain('aquoted1');
    expect(ids).not.toContain('bquoted2');
    expect(ids).not.toContain('bside01');
  });

  it('ignores a notification a person quotes inside a longer message', () => {
    const start = toolResult({ backgroundTaskId: 'bq1' });
    const quoted = JSON.stringify({
      type: 'user',
      message: { content: 'please look at <task-notification><task-id>bq1</task-id><status>completed</status></task-notification>' },
    });
    expect(openIds([start, quoted], 0)).toEqual(['bq1']);
  });

  it('reopens an agent resumed with SendMessage until it finishes again', async () => {
    const base = [...await fixtureLines('shapes-2.1.283.jsonl'), ...await fixtureLines('agent-completed.jsonl')];
    const resumed = [...base, ...await fixtureLines('agent-resumed.jsonl')];
    const now = at('2026-09-26T02:45:00.000Z');
    expect(openIds(base, now)).not.toContain('aagent0001');
    expect(openIds(resumed, now)).toContain('aagent0001');
    expect(openIds([...resumed, ...await fixtureLines('agent-finished-again.jsonl')], now)).not.toContain('aagent0001');
  });

  it('ignores the queue removing a notification it already delivered', () => {
    const start = toolResult({ backgroundTaskId: 'bz1' });
    const removed = JSON.stringify({
      type: 'queue-operation',
      operation: 'remove',
      content: '<task-notification>\n<task-id>bz1</task-id>\n<status>killed</status>\n</task-notification>',
    });
    expect(openIds([start, removed], 0)).toEqual(['bz1']);
  });

  it('does not end a Monitor whose event text quotes a status tag', () => {
    const start = toolResult({ taskId: 'bm1', timeoutMs: 10 ** 12 });
    const event = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: '<task-notification>\n<task-id>bm1</task-id>\n<summary>Monitor event</summary>\n<event>grep hit: <status>completed</status></event>\n</task-notification>',
    });
    expect(openIds([start, event], 0)).toEqual(['bm1']);
  });

  it('skips malformed lines and lines with no background hint', () => {
    expect(openIds(['{not json backgroundTaskId', '{"type":"user"}', ''], 0)).toEqual([]);
  });
});

describe('readBackgroundLedger — whole transcript, incremental', () => {
  const dirs: string[] = [];
  const tmp = async () => {
    const dir = await projectsTmp();
    dirs.push(dir);
    return dir;
  };
  afterEach(async () => {
    __testing.ledgers.clear();
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('finds a start 20 turns and >1 MB before the stop (the 8 KB tail read 0 on 2026-09-26)', async () => {
    const dir = await tmp();
    const file = path.join(dir, 's.jsonl');
    const filler = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'x'.repeat(60_000) }] } });
    const lines = [toolResult({ backgroundTaskId: 'bearly1' })];
    for (let i = 0; i < 20; i++) lines.push(filler);
    await fs.writeFile(file, lines.join('\n') + '\n');
    const ledger = await readBackgroundLedger(file);
    expect(openBackgroundTasks(ledger, Date.now()).map((t) => t.id)).toEqual(['bearly1']);
  });

  it('reads only appended bytes and waits for a partial last line', async () => {
    const dir = await tmp();
    const file = path.join(dir, 's.jsonl');
    await fs.writeFile(file, toolResult({ backgroundTaskId: 'b1' }) + '\n');
    await readBackgroundLedger(file);
    const done = JSON.stringify({ type: 'queue-operation', operation: 'enqueue', content: '<task-notification><task-id>b1</task-id><status>completed</status></task-notification>' });
    await fs.appendFile(file, done.slice(0, 40));
    expect((await readBackgroundLedger(file)).open.has('b1')).toBe(true);
    await fs.appendFile(file, done.slice(40) + '\n');
    expect((await readBackgroundLedger(file)).open.has('b1')).toBe(false);
  });

  it('starts over when the file is truncated or replaced', async () => {
    const dir = await tmp();
    const file = path.join(dir, 's.jsonl');
    await fs.writeFile(file, toolResult({ backgroundTaskId: 'b1' }) + '\n' + toolResult({ backgroundTaskId: 'b2' }) + '\n');
    expect((await readBackgroundLedger(file)).open.size).toBe(2);
    await fs.writeFile(file, toolResult({ backgroundTaskId: 'b3' }) + '\n');
    expect([...(await readBackgroundLedger(file)).open.keys()]).toEqual(['b3']);
  });

  it('reports the newest activity across output files, subagent transcripts and monitor events', async () => {
    const dir = await tmp();
    const file = path.join(dir, 'sess.jsonl');
    const tasks = path.join(dir, 'tasks');
    const subagents = path.join(dir, 'sess', 'subagents');
    await fs.mkdir(tasks, { recursive: true });
    await fs.mkdir(subagents, { recursive: true });
    await fs.writeFile(path.join(tasks, 'bshell.output'), '');
    await fs.writeFile(path.join(tasks, 'bmon.output'), '');
    await fs.writeFile(path.join(subagents, 'agent-a1.jsonl'), '');
    const start = (tur: Record<string, unknown>, text = 'x') => JSON.stringify({
      type: 'user', timestamp: '2026-09-26T01:00:00.000Z',
      message: { content: [{ type: 'tool_result', content: text }] }, toolUseResult: tur,
    });
    await fs.writeFile(file, [
      start({ backgroundTaskId: 'bshell' }, `Output is being written to: ${path.join(tasks, 'bshell.output')}. You will be notified`),
      start({ taskId: 'bmon', timeoutMs: 10 ** 12 }),
    ].join('\n') + '\n');
    const old = new Date('2026-09-26T01:00:00.000Z');
    await fs.utimes(file, old, old);
    await fs.utimes(path.join(tasks, 'bshell.output'), old, old);
    await fs.utimes(path.join(subagents, 'agent-a1.jsonl'), old, old);
    const newer = new Date('2026-09-26T01:30:00.000Z');
    await fs.utimes(path.join(tasks, 'bmon.output'), newer, newer);

    const ledger = await readBackgroundLedger(file);
    const now = at('2026-09-26T02:00:00.000Z');
    expect(await latestBackgroundActivityAt(file, ledger, now)).toBe(newer.getTime());

    const newest = new Date('2026-09-26T01:45:00.000Z');
    await fs.utimes(path.join(subagents, 'agent-a1.jsonl'), newest, newest);
    expect(await latestBackgroundActivityAt(file, ledger, now)).toBe(newest.getTime());
  });
});

// Story 37: tab-dTsAzt got four READY nudges on 2026-09-26 while three shells ran.
// A subagent's foreground Bash, moved to the background on its timeout just before
// the subagent returned, is recorded only in `<session>/subagents/agent-<id>.jsonl`
// (sidechain lines); its completion lands later in the main transcript.
describe('readBackgroundLedger — shells a subagent started (story 37)', () => {
  const FIXTURE = path.join(FIXTURES, 'subagent-shells', 'sess-1.jsonl');
  afterEach(() => __testing.ledgers.clear());

  const openAt = async (file: string, iso: string) =>
    openBackgroundTasks(await readBackgroundLedger(file), at(iso)).map((t) => `${t.kind}:${t.id}`).sort();

  /** The fixture session as the server saw it at `iso`: every file cut to the lines written by then. */
  const replayAt = async (iso: string): Promise<string[]> => {
    const dir = await projectsTmp();
    try {
      const upTo = (text: string) => text.split('\n').filter((l) => l.trim() && Date.parse(JSON.parse(l).timestamp) <= at(iso)).map((l) => `${l}\n`).join('');
      const srcSub = path.join(path.dirname(FIXTURE), 'sess-1', 'subagents');
      const sub = path.join(dir, 'sess-1', 'subagents');
      await fs.mkdir(sub, { recursive: true });
      await fs.writeFile(path.join(dir, 'sess-1.jsonl'), upTo(await fs.readFile(FIXTURE, 'utf-8')));
      for (const name of await fs.readdir(srcSub)) {
        const text = await fs.readFile(path.join(srcSub, name), 'utf-8');
        await fs.writeFile(path.join(sub, name), name.endsWith('.jsonl') ? upTo(text) : text);
      }
      return await openAt(path.join(dir, 'sess-1.jsonl'), iso);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  };

  it('replays tab-dTsAzt at each READY nudge: 2, 3 and 3 open shells, all started by subagents', async () => {
    // Only the main file: the defect (every start is in a subagent file).
    const mainOnly = ledgerOf(await fixtureLines('subagent-shells/sess-1.jsonl'));
    expect(openBackgroundTasks(mainOnly, at('2026-09-26T15:52:55.000Z'))).toEqual([]);
    expect(await replayAt('2026-09-26T15:21:20.000Z')).toEqual(['shell:bojj89i0e', 'shell:bpic9vrwt']);
    expect(await replayAt('2026-09-26T15:49:47.000Z')).toEqual(['shell:b1tu3atis', 'shell:b6qc6fwtg', 'shell:bqk1wfdeb']);
    expect(await replayAt('2026-09-26T15:52:55.000Z')).toEqual(['shell:b1tu3atis', 'shell:bchsaon9x', 'shell:bqk1wfdeb']);
  });

  it('a completed async subagent woken by its own shell\'s delivery is open until its next completion', async () => {
    // adb9dae4: completed 15:46:11, woken 15:50:30 (b6qc6fwtg delivered into its file), completed 15:51:37.
    // The main file records no resume, so the main file alone reads it as finished.
    expect(await replayAt('2026-09-26T15:50:40.000Z')).toEqual(['agent:adb9dae4f7fcfa50e', 'shell:b1tu3atis', 'shell:bqk1wfdeb']);
    // a749e9c8: resumed 15:32:56, completed 15:33:56, woken 15:42:15 by badbi4d6d, completed 15:42:35.
    expect(await replayAt('2026-09-26T15:40:00.000Z')).toEqual(['agent:adb9dae4f7fcfa50e', 'shell:badbi4d6d']);
    expect(await replayAt('2026-09-26T15:42:20.000Z')).toEqual(['agent:a749e9c84f6955c4c', 'agent:adb9dae4f7fcfa50e']);
    expect(await replayAt('2026-09-26T15:42:40.000Z')).toEqual(['agent:adb9dae4f7fcfa50e', 'shell:b1tu3atis']);
  });

  it('a delivery into the file of an agent never started as async wakes nothing (a synchronous subagent has no completion notice)', () => {
    const sub = createBackgroundLedger();
    applyBackgroundLine(sub, JSON.stringify({
      type: 'user', isSidechain: true, agentId: 'async-unknown', timestamp: '2026-09-26T01:00:00.000Z', origin: { kind: 'task-notification' },
      message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><task-id>bz</task-id><status>completed</status></task-notification>' },
    }), 'subagent');
    expect(sub.wokenAt.get('async-unknown')).toBe(at('2026-09-26T01:00:00.000Z'));
    expect(mergeLedgers([createBackgroundLedger(), sub]).open.size).toBe(0);
  });

  it('a shell ends on any end, even one stamped before its start (single-use ids); an agent needs an end not older than its start', () => {
    const main = createBackgroundLedger();
    // The notification line lands before the tool_result line (a shell that exits at once), and the clock steps back.
    applyBackgroundLine(main, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-26T01:00:00.000Z', content: '<task-notification><task-id>bfast</task-id><status>completed</status></task-notification>' }));
    applyBackgroundLine(main, toolResult({ backgroundTaskId: 'bfast' }, { timestamp: '2026-09-26T01:00:01.000Z' }));
    applyBackgroundLine(main, toolResult({ taskId: 'bmonfast', timeoutMs: 10 ** 9 }, { timestamp: '2026-09-26T01:00:01.000Z' }));
    applyBackgroundLine(main, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-26T00:59:00.000Z', content: '<task-notification><task-id>bmonfast</task-id><status>killed</status></task-notification>' }));
    expect([...main.open.keys()].sort()).toEqual(['bfast']);
    expect(openBackgroundTasks(mergeLedgers([main]), at('2026-09-26T01:05:00.000Z'))).toEqual([]);
    // An agent resumed after an older end stays open.
    applyBackgroundLine(main, toolResult({ resumedAgentId: 'aR' }, { timestamp: '2026-09-26T01:10:00.000Z' }));
    const sub = createBackgroundLedger();
    applyBackgroundLine(sub, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-26T01:09:00.000Z', content: '<task-notification><task-id>aR</task-id><status>completed</status></task-notification>' }), 'subagent');
    expect(openBackgroundTasks(mergeLedgers([main, sub]), at('2026-09-26T01:11:00.000Z')).map((t) => t.id)).toEqual(['aR']);
  });

  it('an untimed delivery wakes nothing (no later end could close it)', () => {
    const sub = createBackgroundLedger();
    applyBackgroundLine(sub, JSON.stringify({
      type: 'user', isSidechain: true, agentId: 'aU', origin: { kind: 'task-notification' },
      message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><task-id>bz</task-id><status>completed</status></task-notification>' },
    }), 'subagent');
    expect(sub.wokenAt.size).toBe(0);
  });

  it('a subagent-started Monitor keeps the activity of its events reported in the main file', () => {
    const sub = createBackgroundLedger();
    applyBackgroundLine(sub, JSON.stringify({
      type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
      message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { taskId: 'bmonsub', timeoutMs: 10 ** 9 },
    }), 'subagent');
    const main = createBackgroundLedger();
    applyBackgroundLine(main, JSON.stringify({ type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-26T01:20:00.000Z', content: '<task-notification><task-id>bmonsub</task-id><event>gate slot free</event></task-notification>' }));
    const merged = mergeLedgers([main, sub]);
    expect([...merged.open.keys()]).toEqual(['bmonsub']);
    expect(merged.lastEventAt.get('bmonsub')).toBe(at('2026-09-26T01:20:00.000Z'));
  });

  it('skips a subagent file last written before the agent process started', async () => {
    const dir = await projectsTmp();
    try {
      const file = path.join(dir, 's.jsonl');
      const sub = path.join(dir, 's', 'subagents');
      await fs.mkdir(sub, { recursive: true });
      await fs.writeFile(file, '');
      const old = path.join(sub, 'agent-old.jsonl');
      await fs.writeFile(old, JSON.stringify({
        type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
        message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: 'bold' },
      }) + '\n');
      const t = new Date('2026-09-26T01:00:00.000Z');
      await fs.utimes(old, t, t);
      await readBackgroundLedger(file, at('2026-09-26T02:00:00.000Z'));
      expect(__testing.ledgers.has(old)).toBe(false);
      await readBackgroundLedger(file, at('2026-09-26T00:30:00.000Z'));
      expect(__testing.ledgers.has(old)).toBe(true);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a subagent shell closes on its completion in the main transcript', async () => {
    // b6qc6fwtg ended at 15:50:30 in both files; the main-file end alone closes it.
    const dir = await projectsTmp();
    try {
      const file = path.join(dir, 's.jsonl');
      const sub = path.join(dir, 's', 'subagents');
      await fs.mkdir(sub, { recursive: true });
      await fs.writeFile(path.join(sub, 'agent-a1.jsonl'), JSON.stringify({
        type: 'user', isSidechain: true, agentId: 'a1', timestamp: '2026-09-26T01:00:00.000Z',
        message: { content: [{ type: 'tool_result', content: 'moved to the background' }] }, toolUseResult: { backgroundTaskId: 'bsub1' },
      }) + '\n');
      await fs.writeFile(file, '');
      expect(await openAt(file, '2026-09-26T01:05:00.000Z')).toEqual(['shell:bsub1']);
      await fs.appendFile(file, JSON.stringify({
        type: 'queue-operation', operation: 'enqueue', timestamp: '2026-09-26T01:10:00.000Z',
        content: '<task-notification>\n<task-id>bsub1</task-id>\n<status>completed</status>\n</task-notification>',
      }) + '\n');
      expect(await openAt(file, '2026-09-26T01:11:00.000Z')).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a subagent file\'s own harness notification (prefixed, origin task-notification) ends the task', () => {
    const ledger = createBackgroundLedger();
    applyBackgroundLine(ledger, JSON.stringify({
      type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
      message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: 'bs' },
    }), 'subagent');
    expect([...ledger.open.keys()]).toEqual(['bs']);
    applyBackgroundLine(ledger, JSON.stringify({
      type: 'user', isSidechain: true, isMeta: true, timestamp: '2026-09-26T01:01:00.000Z', origin: { kind: 'task-notification' },
      message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\nautomated.\n\n<task-notification>\n<task-id>bs</task-id>\n<status>completed</status>\n</task-notification>' },
    }), 'subagent');
    expect(ledger.open.size).toBe(0);
    expect(ledger.endedAt.get('bs')).toBe(at('2026-09-26T01:01:00.000Z'));
  });

  it('a person quoting a notification (no harness origin) still ends nothing', () => {
    const ledger = createBackgroundLedger();
    applyBackgroundLine(ledger, toolResult({ backgroundTaskId: 'bq' }));
    applyBackgroundLine(ledger, JSON.stringify({
      type: 'user', timestamp: '2026-09-26T01:02:00.000Z',
      message: { content: 'look: <task-notification><task-id>bq</task-id><status>completed</status></task-notification>' },
    }));
    expect([...ledger.open.keys()]).toEqual(['bq']);
  });

  it('the main file still ignores sidechain lines; a subagent file reads them', () => {
    const line = JSON.stringify({
      type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
      message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: 'bside' },
    });
    const main = createBackgroundLedger();
    applyBackgroundLine(main, line);
    expect(main.open.size).toBe(0);
    const sub = createBackgroundLedger();
    applyBackgroundLine(sub, line, 'subagent');
    expect([...sub.open.keys()]).toEqual(['bside']);
  });

  it('an agent resumed after its end (same id) is open again; an end in another file before the resume does not close it', async () => {
    const dir = await projectsTmp();
    try {
      const file = path.join(dir, 's.jsonl');
      const sub = path.join(dir, 's', 'subagents');
      await fs.mkdir(sub, { recursive: true });
      const note = (ts: string) => JSON.stringify({
        type: 'user', isSidechain: true, timestamp: ts, origin: { kind: 'task-notification' },
        message: { content: '[SYSTEM NOTIFICATION - NOT USER INPUT]\n<task-notification><task-id>aX</task-id><status>completed</status></task-notification>' },
      });
      // An earlier end of aX recorded in a subagent file (01:00), then a resume in main (02:00).
      await fs.writeFile(path.join(sub, 'agent-a2.jsonl'), note('2026-09-26T01:00:00.000Z') + '\n');
      await fs.writeFile(file, toolResult({ resumedAgentId: 'aX' }, { timestamp: '2026-09-26T02:00:00.000Z' }) + '\n');
      expect(await openAt(file, '2026-09-26T02:05:00.000Z')).toEqual(['agent:aX']);
      // Its next end (03:00), wherever it is written, closes it.
      await fs.appendFile(path.join(sub, 'agent-a2.jsonl'), note('2026-09-26T03:00:00.000Z') + '\n');
      expect(await openAt(file, '2026-09-26T03:05:00.000Z')).toEqual([]);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('a subagent file added after the first read is picked up; files are read incrementally', async () => {
    const dir = await projectsTmp();
    try {
      const file = path.join(dir, 's.jsonl');
      await fs.writeFile(file, '');
      expect(await openAt(file, '2026-09-26T01:05:00.000Z')).toEqual([]);
      const sub = path.join(dir, 's', 'subagents');
      await fs.mkdir(sub, { recursive: true });
      const start = JSON.stringify({
        type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
        message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: 'blate' },
      });
      await fs.writeFile(path.join(sub, 'agent-a3.jsonl'), start + '\n');
      await fs.writeFile(path.join(sub, 'agent-a3.meta.json'), '{}');
      expect(await openAt(file, '2026-09-26T01:05:00.000Z')).toEqual(['shell:blate']);
      expect(__testing.ledgers.has(path.join(sub, 'agent-a3.jsonl'))).toBe(true);
      expect(__testing.ledgers.has(path.join(sub, 'agent-a3.meta.json'))).toBe(false);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// S5b2-2c: every byte comes through the agent side's tail. A file the side cannot read is unreadable: the ledger rejects,
// so the snapshot keeps no count rather than reading zero open work.
describe('readBackgroundLedger — reads through the agent side (S5b2-2c)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    __testing.ledgers.clear();
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });
  const shell = (id: string) => JSON.stringify({
    type: 'user', isSidechain: true, timestamp: '2026-09-26T01:00:00.000Z',
    message: { content: [{ type: 'tool_result', content: 'x' }] }, toolUseResult: { backgroundTaskId: id },
  });

  it('rejects a transcript outside the transcript roots, never an empty ledger', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-ledger-out-'));
    dirs.push(dir);
    const file = path.join(dir, 's.jsonl');
    await fs.writeFile(file, toolResult({ backgroundTaskId: 'b1' }) + '\n');
    await expect(readBackgroundLedger(file)).rejects.toMatchObject({ code: PATH_CONFINEMENT_CODE });
  });

  it('rejects when a subagent file is a link out of the root, never zero open work', async () => {
    const dir = await projectsTmp();
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-ledger-out-'));
    dirs.push(dir, outside);
    const file = path.join(dir, 's.jsonl');
    await fs.writeFile(file, '');
    const sub = path.join(dir, 's', 'subagents');
    await fs.mkdir(sub, { recursive: true });
    await fs.writeFile(path.join(outside, 'agent-x.jsonl'), shell('bout') + '\n');
    await fs.symlink(path.join(outside, 'agent-x.jsonl'), path.join(sub, 'agent-x.jsonl'));
    await expect(readBackgroundLedger(file)).rejects.toMatchObject({ code: PATH_CONFINEMENT_CODE });
  });

  it('starts over on the new file when another file is renamed over the transcript', async () => {
    const dir = await projectsTmp();
    dirs.push(dir);
    const file = path.join(dir, 's.jsonl');
    await fs.writeFile(file, toolResult({ backgroundTaskId: 'b1' }) + '\n');
    expect([...(await readBackgroundLedger(file)).open.keys()]).toEqual(['b1']);
    const next = path.join(dir, 'next.tmp');
    await fs.writeFile(next, `${toolResult({ backgroundTaskId: 'b1' })}\n${toolResult({ backgroundTaskId: 'b2' })}\n`.replace(/b1/g, 'b9'));
    await fs.rename(next, file);
    expect([...(await readBackgroundLedger(file)).open.keys()].sort()).toEqual(['b2', 'b9']);
  });

  it('reads the subagent files of a workspace transcript under its exact-name rule', async () => {
    const project = path.join(os.homedir(), '.purplemux', 'workspaces', 'ws-ledger', 'claude-home', 'projects', '-p');
    dirs.push(path.join(os.homedir(), '.purplemux', 'workspaces', 'ws-ledger'));
    const sub = path.join(project, 's', 'subagents');
    await fs.mkdir(sub, { recursive: true });
    const file = path.join(project, 's.jsonl');
    await fs.writeFile(file, '');
    await fs.writeFile(path.join(sub, 'agent-a1.jsonl'), shell('bws') + '\n');
    const ledger = await readBackgroundLedger(file);
    expect(openBackgroundTasks(ledger, at('2026-09-26T01:05:00.000Z')).map((t) => t.id)).toEqual(['bws']);
  });

  it('streams multi-chunk transcripts across 512 KiB boundaries and serializes concurrent reads', async () => {
    const dir = await projectsTmp();
    dirs.push(dir);
    const file = path.join(dir, 'large-stream.jsonl');
    // Put a background start line straddling the 512 KiB chunk boundary, followed by >1 MiB of filler lines.
    const padLine = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'a'.repeat(512 * 1024 - 120) }] } });
    const startLine = toolResult({ backgroundTaskId: 'bchunk1' });
    const trailerLine = JSON.stringify({ type: 'assistant', message: { stop_reason: 'end_turn', content: [{ type: 'text', text: 'b'.repeat(600 * 1024) }] } });
    await fs.writeFile(file, `${padLine}\n${startLine}\n${trailerLine}\n`);

    // Launch multiple concurrent reads against the same uncached file; all must see the exact open task without duplicating work.
    const results = await Promise.all([
      readBackgroundLedger(file),
      readBackgroundLedger(file),
      readBackgroundLedger(file),
    ]);
    for (const ledger of results) {
      expect(openBackgroundTasks(ledger, Date.now()).map((t) => t.id)).toEqual(['bchunk1']);
    }

    // Incremental append closes the task without re-reading the file from 0.
    const done = JSON.stringify({
      type: 'queue-operation',
      operation: 'enqueue',
      content: '<task-notification><task-id>bchunk1</task-id><status>completed</status></task-notification>',
    });
    await fs.appendFile(file, `${done}\n`);
    expect(openBackgroundTasks(await readBackgroundLedger(file), Date.now())).toEqual([]);
  });
});

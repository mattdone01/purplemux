import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import {
  __testing,
  activeWorkflowAgents,
  applyBackgroundLine,
  classifySubagentTail,
  createBackgroundLedger,
  inspectStalledSubagents,
  openBackgroundTasks,
  readBackgroundLedger,
  type IStalledSubagent,
} from '@/lib/providers/claude/background-ledger';
import {
  SUBAGENT_STALL_DEFAULT_MS,
  SubagentStallWatch,
  formatSubagentStallMessage,
  parseSubagentStallMinutes,
} from '@/lib/subagent-stall-watch';
import { isWindowExempt } from '@/lib/coordinator-window';
import { deriveFleetRow } from '@/lib/fleet-status';
import { classifyWake } from '@/lib/wake-class';

const MIN = 60_000;
const T0 = Date.UTC(2026, 11, 20, 10, 0, 0);
const iso = (ms: number) => new Date(ms).toISOString();

const tempDirs: string[] = [];

const makeSessionDir = async (): Promise<{ dir: string; mainFile: string; subDir: string }> => {
  const root = path.join(os.homedir(), '.claude', 'projects');
  await fs.mkdir(root, { recursive: true });
  const dir = await fs.mkdtemp(path.join(root, 'pmux-subagent-stall-'));
  tempDirs.push(dir);
  const sessionId = 'sess-1234';
  const mainFile = path.join(dir, `${sessionId}.jsonl`);
  const subDir = path.join(dir, sessionId, 'subagents');
  await fs.mkdir(subDir, { recursive: true });
  return { dir, mainFile, subDir };
};

const writeWithMtime = async (file: string, lines: readonly string[], mtimeMs: number): Promise<void> => {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${lines.join('\n')}\n`, 'utf-8');
  const sec = mtimeMs / 1000;
  await fs.utimes(file, sec, sec);
};

afterEach(async () => {
  __testing.ledgers.clear();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe('classifySubagentTail', () => {
  it('flags an open foreground Bash tool_use silent past threshold (reproduces ab8d847 hang)', () => {
    const callAt = T0;
    const now = T0 + 16 * MIN;
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(callAt),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{
            type: 'tool_use',
            id: 'toolu_01RnYkQNntj1K6BxstbhnKi6',
            name: 'Bash',
            input: {
              command: 'export AWS_PROFILE=dev; aws logs start-query ...',
              description: 'Peak rises, worker-stops count, worker task and service events',
            },
          }],
        },
      }),
    ];
    const result = classifySubagentTail(lines, now, callAt, 15 * MIN);
    expect(result).toEqual({
      reason: 'tool-call',
      anchorKey: 'toolu_01RnYkQNntj1K6BxstbhnKi6',
      lastActivityAt: callAt,
      toolName: 'Bash',
      toolSummary: 'Peak rises, worker-stops count, worker task and service events',
    });
  });

  it('does NOT flag a cleanly idle subagent whose last entry ended with end_turn', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(T0),
        message: {
          role: 'assistant',
          stop_reason: 'end_turn',
          content: [{ type: 'text', text: 'Job 1 and job 2 are finished. Waiting for next instruction.' }],
        },
      }),
    ];
    expect(classifySubagentTail(lines, T0 + 220 * MIN, T0, 15 * MIN)).toBeNull();
  });

  it('does NOT flag a subagent stopped by user interrupt or turn_duration system entry', () => {
    const interrupted = [
      JSON.stringify({
        type: 'user',
        timestamp: iso(T0),
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user for tool use]' }] },
      }),
    ];
    expect(classifySubagentTail(interrupted, T0 + 30 * MIN, T0, 15 * MIN)).toBeNull();

    const turnDone = [
      JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: iso(T0) }),
    ];
    expect(classifySubagentTail(turnDone, T0 + 30 * MIN, T0, 15 * MIN)).toBeNull();
  });

  it('flags a subagent stuck awaiting an API reply after a tool_result past threshold', () => {
    const lines = [
      JSON.stringify({
        type: 'user',
        uuid: 'u-await-1',
        timestamp: iso(T0),
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
      }),
    ];
    const result = classifySubagentTail(lines, T0 + 18 * MIN, T0, 15 * MIN);
    expect(result).toEqual({
      reason: 'awaiting-api',
      anchorKey: 'u-await-1',
      lastActivityAt: T0,
      toolName: null,
      toolSummary: null,
    });
  });

  it('ignores trailing api-request/progress noise and still inspects the real pending tool_use', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(T0),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_abc', name: 'Read', input: { file_path: '/tmp/x' } }],
        },
      }),
      JSON.stringify({ type: 'progress', timestamp: iso(T0 + 1 * MIN) }),
    ];
    const result = classifySubagentTail(lines, T0 + 20 * MIN, T0, 15 * MIN);
    expect(result?.reason).toBe('tool-call');
    expect(result?.anchorKey).toBe('toolu_abc');
    expect(result?.toolName).toBe('Read');
  });

  it('returns null when the pending tool call is still younger than thresholdMs', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        timestamp: iso(T0),
        message: {
          role: 'assistant',
          stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_young', name: 'Bash', input: { command: 'cargo test' } }],
        },
      }),
    ];
    expect(classifySubagentTail(lines, T0 + 10 * MIN, T0, 15 * MIN)).toBeNull();
  });
});

describe('local_workflow tracking and activeWorkflowAgents', () => {
  it('tracks a local_workflow as an open agent task until its task-notification completes', () => {
    const ledger = createBackgroundLedger();
    applyBackgroundLine(ledger, JSON.stringify({
      type: 'user',
      isSidechain: false,
      timestamp: iso(T0),
      message: { content: [{ type: 'tool_result', content: 'Workflow launched in background.' }] },
      toolUseResult: {
        status: 'async_launched',
        taskId: 'wq0mh90cf',
        taskType: 'local_workflow',
        workflowName: 'pr-5464-onto-main',
        runId: 'wf_f4088383-c8f',
        transcriptDir: '/tmp/subagents/workflows/wf_f4088383-c8f',
      },
    }));
    const open = openBackgroundTasks(ledger, T0 + 5 * MIN);
    expect(open).toHaveLength(1);
    expect(open[0]).toMatchObject({
      id: 'wq0mh90cf',
      kind: 'agent',
      description: 'pr-5464-onto-main',
      transcriptDir: '/tmp/subagents/workflows/wf_f4088383-c8f',
    });

    applyBackgroundLine(ledger, JSON.stringify({
      type: 'user',
      isSidechain: false,
      timestamp: iso(T0 + 10 * MIN),
      origin: { kind: 'task-notification' },
      message: { content: '<task-notification><task-id>wq0mh90cf</task-id><status>completed</status></task-notification>' },
    }));
    expect(openBackgroundTasks(ledger, T0 + 11 * MIN)).toHaveLength(0);
  });

  it('extracts only started workflow agents that lack a result/failed/cancelled entry', () => {
    const lines = [
      JSON.stringify({ type: 'launched' }),
      JSON.stringify({ type: 'started', agentId: 'a1', label: 'build:5464', phase: 'Build' }),
      JSON.stringify({ type: 'result', agentId: 'a1', result: {} }),
      JSON.stringify({ type: 'started', agentId: 'a2', label: 'review:5464', phase: 'Review' }),
    ];
    expect(activeWorkflowAgents(lines)).toEqual([{ agentId: 'a2', label: 'review:5464' }]);
  });
});

describe('inspectStalledSubagents (real transcript files)', () => {
  it('detects a hung async subagent, preserves description across resume, and ignores healthy/waiting subagents', async () => {
    const { mainFile, subDir } = await makeSessionDir();
    const now = T0 + 30 * MIN;

    // Main transcript launches 3 agents:
    // 1. a_hung (launched at T0, completed at T0+2m, resumed at T0+5m, then hung at T0+6m in Bash)
    // 2. a_monitor (launched at T0, waiting on its own live Monitor until T0+60m)
    // 3. a_idle (launched at T0, cleanly ended turn with end_turn at T0+3m)
    const mainLines = [
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0),
        message: { content: [{ type: 'tool_result', content: 'started' }] },
        toolUseResult: { isAsync: true, agentId: 'a_hung', description: 'Dev agent: deploy 9 and slots' },
      }),
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0 + 2 * MIN),
        origin: { kind: 'task-notification' },
        message: { content: '<task-notification><task-id>a_hung</task-id><status>completed</status></task-notification>' },
      }),
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0 + 5 * MIN),
        message: { content: [{ type: 'tool_result', content: 'resumed' }] },
        toolUseResult: { resumedAgentId: 'a_hung' },
      }),
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0),
        message: { content: [{ type: 'tool_result', content: 'started' }] },
        toolUseResult: { isAsync: true, agentId: 'a_monitor', description: 'CI watcher' },
      }),
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0),
        message: { content: [{ type: 'tool_result', content: 'started' }] },
        toolUseResult: { isAsync: true, agentId: 'a_idle', description: 'QA idle seat' },
      }),
    ];
    await writeWithMtime(mainFile, mainLines, now);

    await writeWithMtime(path.join(subDir, 'agent-a_hung.jsonl'), [
      JSON.stringify({
        type: 'assistant', isSidechain: true, agentId: 'a_hung', timestamp: iso(T0 + 6 * MIN),
        message: {
          role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_hung1', name: 'Bash', input: { description: 'AWS log chain', command: 'aws logs ...' } }],
        },
      }),
    ], T0 + 6 * MIN);

    // a_monitor opened a Monitor valid for 60 min (still live at now = T0+30m)
    await writeWithMtime(path.join(subDir, 'agent-a_monitor.jsonl'), [
      JSON.stringify({
        type: 'user', isSidechain: true, agentId: 'a_monitor', timestamp: iso(T0 + 2 * MIN),
        message: { content: [{ type: 'tool_result', content: 'monitor started' }] },
        toolUseResult: { taskId: 'bmon_child', timeoutMs: 60 * MIN },
      }),
      JSON.stringify({
        type: 'assistant', isSidechain: true, agentId: 'a_monitor', timestamp: iso(T0 + 3 * MIN),
        message: {
          role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_mon', name: 'Bash', input: { command: 'wait' } }],
        },
      }),
    ], T0 + 3 * MIN);

    await writeWithMtime(path.join(subDir, 'agent-a_idle.jsonl'), [
      JSON.stringify({
        type: 'assistant', isSidechain: true, agentId: 'a_idle', timestamp: iso(T0 + 3 * MIN),
        message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'Done with phase 1.' }] },
      }),
    ], T0 + 3 * MIN);

    const ledger = await readBackgroundLedger(mainFile, T0 - MIN);
    const stalled = await inspectStalledSubagents(mainFile, ledger, now, { since: T0 - MIN, thresholdMs: 15 * MIN });
    expect(stalled).toHaveLength(1);
    expect(stalled[0]).toMatchObject({
      taskId: 'a_hung',
      agentId: 'a_hung',
      label: 'Dev agent: deploy 9 and slots',
      workflowName: null,
      anchorKey: 'toolu_hung1',
      reason: 'tool-call',
      toolName: 'Bash',
      toolSummary: 'AWS log chain',
    });
  });

  it('detects a hung child agent inside a local_workflow transcriptDir', async () => {
    const { mainFile, subDir } = await makeSessionDir();
    const wfDir = path.join(subDir, 'workflows', 'wf_test123');
    const now = T0 + 25 * MIN;

    await writeWithMtime(mainFile, [
      JSON.stringify({
        type: 'user', isSidechain: false, timestamp: iso(T0),
        message: { content: [{ type: 'tool_result', content: 'Workflow launched' }] },
        toolUseResult: {
          status: 'async_launched',
          taskId: 'wq_wf1',
          taskType: 'local_workflow',
          workflowName: 'pr-5464-onto-main',
          runId: 'wf_test123',
          transcriptDir: wfDir,
        },
      }),
    ], now);

    await writeWithMtime(path.join(wfDir, 'journal.jsonl'), [
      JSON.stringify({ type: 'launched' }),
      JSON.stringify({ type: 'started', agentId: 'awf_step1', label: 'build:5464', phase: 'Build' }),
    ], T0 + 1 * MIN);

    await writeWithMtime(path.join(wfDir, 'agent-awf_step1.jsonl'), [
      JSON.stringify({
        type: 'assistant', isSidechain: true, agentId: 'awf_step1', timestamp: iso(T0 + 2 * MIN),
        message: {
          role: 'assistant', stop_reason: 'tool_use',
          content: [{ type: 'tool_use', id: 'toolu_wf_hang', name: 'Bash', input: { description: 'cargo check' } }],
        },
      }),
    ], T0 + 2 * MIN);

    const ledger = await readBackgroundLedger(mainFile, T0 - MIN);
    const stalled = await inspectStalledSubagents(mainFile, ledger, now, { since: T0 - MIN, thresholdMs: 15 * MIN });
    expect(stalled).toHaveLength(1);
    expect(stalled[0]).toMatchObject({
      taskId: 'wq_wf1',
      agentId: 'awf_step1',
      label: 'build:5464',
      workflowName: 'pr-5464-onto-main',
      anchorKey: 'toolu_wf_hang',
      toolName: 'Bash',
    });
  });
});

describe('SubagentStallWatch (token efficiency & wake routing)', () => {
  const seat = { workspaceId: 'ws-1', tabId: 'tab-lead', tabName: 'lead' };
  const makeStalled = (overrides: Partial<IStalledSubagent> = {}): IStalledSubagent => ({
    taskId: 'ab8d847',
    agentId: 'ab8d847',
    label: 'Dev agent',
    workflowName: null,
    anchorKey: 'toolu_1',
    lastActivityAt: T0,
    silentMs: 16 * MIN,
    reason: 'tool-call',
    toolName: 'Bash',
    toolSummary: 'AWS log chain',
    ...overrides,
  });

  it('enforces a strict one-shot latch per (tabId, agentId, anchorKey) — never re-pings the same hang', () => {
    const watch = new SubagentStallWatch();
    const first = watch.observeTab(seat, [makeStalled()]);
    expect(first).not.toBeNull();
    expect(first!.text).toContain('ab8d847');
    expect(first!.text).toContain('TaskStop(task_id="ab8d847")');
    expect(watch.stalledForTab(seat.tabId)).toHaveLength(1);

    // Repeated observations of the same stalled tool call (even as silentMs grows to 3 hours) emit ZERO alerts.
    for (const mins of [20, 35, 60, 120, 180]) {
      expect(watch.observeTab(seat, [makeStalled({ silentMs: mins * MIN })])).toBeNull();
    }
    expect(watch.stalledForTab(seat.tabId)).toHaveLength(1);
  });

  it('clears the latch on recovery and reports once if the agent stalls again on a new tool call', () => {
    const watch = new SubagentStallWatch();
    expect(watch.observeTab(seat, [makeStalled({ anchorKey: 'toolu_1' })])).not.toBeNull();
    // Agent recovers
    expect(watch.observeTab(seat, [])).toBeNull();
    expect(watch.stalledForTab(seat.tabId)).toHaveLength(0);
    // Later stalls on a different tool call -> one fresh alert
    const second = watch.observeTab(seat, [makeStalled({ anchorKey: 'toolu_2', toolSummary: 'second hang' })]);
    expect(second).not.toBeNull();
    expect(second!.text).toContain('second hang');
    expect(watch.observeTab(seat, [makeStalled({ anchorKey: 'toolu_2', toolSummary: 'second hang' })])).toBeNull();
  });

  it('batches multiple newly-stalled subagents on the same tab into ONE message', () => {
    const watch = new SubagentStallWatch();
    const alert = watch.observeTab(seat, [
      makeStalled({ taskId: 'a1', agentId: 'a1', label: 'Dev agent', anchorKey: 't1' }),
      makeStalled({ taskId: 'a2', agentId: 'a2', label: 'QA agent', anchorKey: 't2', reason: 'awaiting-api', toolName: null, toolSummary: null }),
    ]);
    expect(alert).not.toBeNull();
    expect(alert!.stalled).toHaveLength(2);
    expect(alert!.text).toContain('2 subagents stalled');
    expect(alert!.text).toContain('Dev agent');
    expect(alert!.text).toContain('QA agent');
  });

  it('uses digest wake class and obeys the coordinator window (never urgent/window-exempt)', () => {
    expect(classifyWake('subagent-stalled')).toBe('digest');
    expect(isWindowExempt('subagent-stalled')).toBe(false);
  });

  it('parses watchdog.subagent-stall-minutes cleanly, allowing 0/off/false to disable', () => {
    expect(parseSubagentStallMinutes('0')).toBe(0);
    expect(parseSubagentStallMinutes('off')).toBe(0);
    expect(parseSubagentStallMinutes('FALSE')).toBe(0);
    expect(parseSubagentStallMinutes('15')).toBe(SUBAGENT_STALL_DEFAULT_MS);
    expect(parseSubagentStallMinutes('0.5')).toBe(30_000);
    expect(parseSubagentStallMinutes(null)).toBeNull();
    expect(parseSubagentStallMinutes('-5')).toBeNull();
    expect(parseSubagentStallMinutes('99999')).toBeNull();
  });

  it('formats workflow stall alerts pointing to the parent workflow taskId for TaskStop', () => {
    const text = formatSubagentStallMessage([
      makeStalled({ taskId: 'wq_wf1', agentId: 'awf_step1', label: 'build:5464', workflowName: 'pr-5464-onto-main' }),
    ]);
    expect(text).toContain('workflow "pr-5464-onto-main"');
    expect(text).toContain('step "build:5464"');
    expect(text).toContain('TaskStop(task_id="wq_wf1")');
  });

  it('surfaces stalled subagents as a red STALL? flag in Mission Control fleet status at zero token cost', () => {
    const row = deriveFleetRow({
      workspaceId: 'ws-1',
      workspaceName: 'ws',
      tabId: 'tab-lead',
      tabName: 'lead',
      panelType: 'claude-code',
      providerId: 'claude',
      epic: null,
      status: { cliState: 'busy', lastEvent: { name: 'prompt-submit', at: T0 + 15 * MIN, seq: 1 }, busySince: T0 },
      transcriptAt: T0 + 15 * MIN,
      stallReportedAt: null,
      inactiveSince: null,
      watches: [],
      liveJobs: [],
      composer: null,
      inbox: [],
      stalledSubagents: [{
        agentId: 'ab8d847',
        label: 'Dev agent',
        workflowName: null,
        silentMs: 16 * MIN,
        reason: 'tool-call',
        toolName: 'Bash',
      }],
    }, T0 + 16 * MIN);
    expect(row.flags).toEqual([
      { flag: 'stall', reason: 'subagent "Dev agent" (ab8d847) silent 16 min in Bash' },
    ]);
  });
});

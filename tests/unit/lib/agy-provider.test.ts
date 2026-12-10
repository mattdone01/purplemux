import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { sessionActorFromPayload, signSessionToken, verifySessionToken } from '@/lib/auth';
import { clearAuthCredentials, setAuthCredentials } from '@/lib/auth-secret-holder';
import { agentDisplayName, panelTypeForProviderId, providerIdForPanelType } from '@/lib/agent-panel-types';
import { isValidAgyEffort } from '@/lib/agent-effort';
import { agySessionIdFromJsonlPath, agyTranscriptPath } from '@/lib/providers/agy/paths';
import { buildAgyHookSpec, ensureAgyHookFile } from '@/lib/providers/agy/hook-config';
import { processAgyHookPayload } from '@/lib/providers/agy/hook-handler';
import { parseAgyToolActivity, translateAgyHookEvent } from '@/lib/providers/agy/hook-payload';
import { summarizeAgyEntries } from '@/lib/providers/agy/runtime-snapshot';
import { hasEmptyAgentComposer } from '@/lib/composer-readiness';
import { extractAgySessionId, matchesAgyArgs } from '@/lib/providers/agy/session-detection';
import {
  findAgySessionByPid,
  isAgyNotFullyIdle,
  isValidAgySessionId,
  recordAgyStopFullyIdle,
} from '@/lib/providers/agy/session-store';
import { resolveRole, rolesNamedBy, type IRoleHolderDeps } from '@/lib/role-holders';
import { parseAgyContent } from '@/lib/session-parser-agy';
import { estimateAgyStepCostUsd, readAgyTurnTotals } from '@/lib/stats/agy-usage';

const SESSION_ID = '6cbeebbb-aa9f-4377-aa3a-8e19b473ed38';

const tempDirs: string[] = [];

const makeTempDir = async (): Promise<string> => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pmux-agy-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe('Antigravity (agy-cli) provider', () => {
  it('maps agy-cli <-> agy in agent panel types and validates efforts', () => {
    expect(providerIdForPanelType('agy-cli')).toBe('agy');
    expect(panelTypeForProviderId('agy')).toBe('agy-cli');
    expect(agentDisplayName('agy-cli')).toBe('Antigravity');
    expect(isValidAgyEffort('xhigh')).toBe(true);
    expect(isValidAgyEffort('none')).toBe(true);
    expect(isValidAgyEffort('minimal')).toBe(false);
  });

  it('extracts session UUIDs from transcript paths, argv, and /proc/<pid>/fd presence locks', async () => {
    const brain = '/tmp/brain';
    const tp = agyTranscriptPath(SESSION_ID, brain);
    expect(tp).toBe(`/tmp/brain/${SESSION_ID}/.system_generated/logs/transcript.jsonl`);
    expect(agySessionIdFromJsonlPath(tp)).toBe(SESSION_ID);
    expect(isValidAgySessionId(SESSION_ID)).toBe(true);

    expect(matchesAgyArgs('/home/mdone/.local/bin/agy --dangerously-skip-permissions')).toBe(true);
    expect(matchesAgyArgs('/home/mdone/.grok/bin/agent')).toBe(false);
    expect(extractAgySessionId(`agy --resume '${SESSION_ID}' --remote-control`)).toBe(SESSION_ID);
    expect(extractAgySessionId(`agy -r ${SESSION_ID}`)).toBe(SESSION_ID);

    const root = await makeTempDir();
    const fdDir = path.join(root, '4242', 'fd');
    const lockTarget = path.join(root, 'presence', `${SESSION_ID}.lock`);
    await fs.mkdir(fdDir, { recursive: true });
    await fs.mkdir(path.dirname(lockTarget), { recursive: true });
    await fs.writeFile(lockTarget, '');
    await fs.symlink(lockTarget, path.join(fdDir, '32'));

    const bound = await findAgySessionByPid(4242, root);
    expect(bound?.sessionId).toBe(SESSION_ID);
  });

  it('writes purplemux hooks into hooks.json while preserving existing user hooks', async () => {
    const dir = await makeTempDir();
    const hooksPath = path.join(dir, 'hooks.json');
    await fs.writeFile(hooksPath, JSON.stringify({ customSuite: { Stop: [{ command: 'echo hi' }] } }, null, 2));

    const wroteFirst = await ensureAgyHookFile('/home/dev/.purplemux/agy-hook.sh', hooksPath);
    expect(wroteFirst).toBe(true);
    const wroteSecond = await ensureAgyHookFile('/home/dev/.purplemux/agy-hook.sh', hooksPath);
    expect(wroteSecond).toBe(false);

    const parsed = JSON.parse(await fs.readFile(hooksPath, 'utf-8')) as Record<string, unknown>;
    expect(parsed.customSuite).toEqual({ Stop: [{ command: 'echo hi' }] });
    expect(parsed.purplemux).toEqual(buildAgyHookSpec('/home/dev/.purplemux/agy-hook.sh'));
  });

  it('translates SessionStart, PreInvocation (invocationNum 0 vs >0), PostToolUse, and Stop hooks', () => {
    expect(translateAgyHookEvent({ hookEventName: 'SessionStart' })).toEqual({ kind: 'session-start' });
    expect(translateAgyHookEvent({ hookEventName: 'PreInvocation', invocationNum: 0 })).toEqual({ kind: 'prompt-submit' });
    expect(translateAgyHookEvent({ hookEventName: 'PreInvocation', invocationNum: 2 })).toEqual({
      kind: 'prompt-submit',
      fromTool: true,
    });
    expect(translateAgyHookEvent({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' })).toEqual({ kind: 'stop' });
    expect(translateAgyHookEvent({ hookEventName: 'Stop', terminationReason: 'USER_CANCELED' })).toEqual({ kind: 'interrupt' });

    const { result, translation } = processAgyHookPayload({
      hookEventName: 'PreInvocation',
      conversationId: SESSION_ID,
      invocationNum: 0,
      lastUserInput: 'Audit the ledger migration',
      cwd: '/repo',
    });
    expect(result.ok).toBe(true);
    expect(translation.meta?.sessionId).toBe(SESSION_ID);
    expect(translation.meta?.lastUserMessage).toBe('Audit the ledger migration');
    expect(translation.sessionInfo?.cwd).toBe('/repo');

    const activity = parseAgyToolActivity({
      hookEventName: 'PostToolUse',
      toolCall: { name: 'run_command', args: { CommandLine: '"pnpm test"', Path: '"/repo/a.ts"' } },
      error: 'exit status 1',
    });
    expect(activity).toMatchObject({
      tool: 'run_command',
      paths: ['/repo/a.ts'],
      failed: true,
      commandPreview: 'pnpm test',
    });
  });

  it('parses Antigravity transcript.jsonl entries, runtime snapshots, and priced token usage', () => {
    const sample = [
      JSON.stringify({
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-09T20:00:00Z',
        content: '<USER_REQUEST>\nReview PR #5008\n</USER_REQUEST>\n<ADDITIONAL_METADATA>ignored</ADDITIONAL_METADATA>',
      }),
      JSON.stringify({
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T20:00:02Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 5_000,
        cache_read_tokens: 400_000,
        output_tokens: 1_000,
        thinking: 'Checking coverage',
        content: '',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"cargo test"' } }],
      }),
      JSON.stringify({
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-09T20:00:05Z',
        content: 'test result: ok',
      }),
      JSON.stringify({
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-09T20:00:07Z',
        model: 'gemini-4-neon-xhigh',
        input_tokens: 2_000,
        cache_read_tokens: 410_000,
        output_tokens: 500,
        thinking: '',
        content: 'DONE: PR #5008 verified green.',
        tool_calls: [],
      }),
    ].join('\n');

    const entries = parseAgyContent(sample, SESSION_ID);
    expect(entries.map((e) => e.type)).toEqual([
      'user-message',
      'thinking',
      'tool-call',
      'tool-result',
      'assistant-message',
    ]);
    if (entries[0]?.type === 'user-message') {
      expect(entries[0].text).toBe('Review PR #5008');
    }

    const snap = summarizeAgyEntries(entries, Date.parse('2026-12-09T20:00:10Z'));
    expect(snap.idle).toBe(true);
    expect(snap.currentAction).toBeNull();
    expect(snap.lastAssistantTail).toBe('DONE: PR #5008 verified green.');

    const totals = readAgyTurnTotals(sample);
    expect(totals.inputTokens).toBe(7_000);
    expect(totals.cacheReadTokens).toBe(810_000);
    expect(totals.outputTokens).toBe(1_500);
    expect(totals.userMessageTimestamps).toHaveLength(1);
    const expectedCost = estimateAgyStepCostUsd('gemini-4-neon-xhigh', 7_000, 810_000, 1_500);
    expect(totals.costUsd).toBeCloseTo(expectedCost!, 8);
  });
});

describe('cross-vendor advisor role and named operator JWT identity', () => {
  it('resolves the advisor role from mission.role.advisor and detects advisor workspace names', async () => {
    const deps: IRoleHolderDeps = {
      ownerChatValue: async () => null,
      advisorValue: async () => 'ws-lfWyYT/tab-agy001',
      scrumMasterSeat: async () => null,
      orchestration: async () => ({ exists: false, tabId: null }),
      workspaceName: async () => 'Control Plane',
      tabName: async () => 'Gemini Neon Advisor',
      tabState: async () => 'live',
    };
    const resolved = await resolveRole(deps, 'advisor');
    expect(resolved).toEqual({
      role: 'advisor',
      status: 'held',
      source: 'fleet-config:mission.role.advisor',
      holder: {
        workspaceId: 'ws-lfWyYT',
        workspaceName: 'Control Plane',
        tabId: 'tab-agy001',
        tabName: 'Gemini Neon Advisor',
        live: true,
      },
    });
    expect(rolesNamedBy('Neon Advisor Desk')).toEqual(['advisor']);
  });

  it('mints and verifies operator JWTs while keeping owner sub === "user"', async () => {
    setAuthCredentials({ passwordHash: 'hash', secret: 'unit-test-secret-key-at-least-32-chars' });
    try {
      const ownerJwt = await signSessionToken();
      const ownerPayload = await verifySessionToken(ownerJwt);
      expect(ownerPayload?.sub).toBe('user');
      expect(sessionActorFromPayload(ownerPayload)).toBe('user');

      const opJwt = await signSessionToken(undefined, 'josh');
      const opPayload = await verifySessionToken(opJwt);
      expect(opPayload?.sub).toBe('user');
      expect(opPayload?.operator).toBe('josh');
      expect(sessionActorFromPayload(opPayload)).toBe('operator:josh');
    } finally {
      clearAuthCredentials();
    }
  });

  it('recognizes framed agy-cli empty composers while rejecting unframed > lines', () => {
    const framedEmpty = [
      '  PurpleMux fleet advisor active. DONE: advisor ready',
      '',
      '─'.repeat(80),
      '>',
      '─'.repeat(80),
      '? for shortcuts                                            Gemini 4 Neon · xhigh',
    ].join('\n');
    expect(hasEmptyAgentComposer('agy-cli', framedEmpty)).toBe(true);

    const framedWithText = [
      '─'.repeat(80),
      '> draft prompt still in composer',
      '─'.repeat(80),
    ].join('\n');
    expect(hasEmptyAgentComposer('agy-cli', framedWithText)).toBe(false);

    const unframed = [
      '> quoted line in markdown output',
      'plain shell text',
    ].join('\n');
    expect(hasEmptyAgentComposer('agy-cli', unframed)).toBe(false);
  });

  it('tracks Stop hook fullyIdle override before SQLite status flips from RUNNING to IDLE', async () => {
    const missingDb = '/tmp/nonexistent-agy-summaries-db.sqlite';
    recordAgyStopFullyIdle(SESSION_ID, null);
    expect(await isAgyNotFullyIdle(SESSION_ID, missingDb)).toBe(false);

    processAgyHookPayload({
      hookEventName: 'Stop',
      conversationId: SESSION_ID,
      fullyIdle: false,
    });
    expect(await isAgyNotFullyIdle(SESSION_ID, missingDb)).toBe(true);

    processAgyHookPayload({
      hookEventName: 'Stop',
      conversationId: SESSION_ID,
      fullyIdle: true,
    });
    expect(await isAgyNotFullyIdle(SESSION_ID, missingDb)).toBe(false);

    recordAgyStopFullyIdle(SESSION_ID, null);
  });
});

import fs from 'fs';
import path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { applyAgentCheckResult, type IAgentCheckResponse } from '@/lib/agent-check';
import { checkBeforeAgentSwitch } from '@/lib/agent-switch-check';

// #188 r1 (1): the agent-mode switch sends ^C twice and starts a new command. It never does that over a session whose
// state the server could not read: it asks check-agent first, and a failed check refuses the restart, with Retry.

const store = vi.hoisted(() => ({ setDetectedAgent: vi.fn() }));
vi.mock('@/hooks/use-tab-store', () => ({ default: { getState: () => store } }));

const answer = (status: number, body: unknown) => async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

beforeEach(() => { store.setDetectedAgent.mockClear(); });

describe('checkBeforeAgentSwitch', () => {
  it('lets the switch restart only on an answered check, and asks for the encoded session', async () => {
    const fetchCheck = vi.fn(answer(200, { running: true, sessionId: 's-1' }));
    expect(await checkBeforeAgentSwitch('pt a&b', fetchCheck)).toEqual({ kind: 'restart' });
    expect(fetchCheck).toHaveBeenCalledWith('/api/check-agent?session=pt%20a%26b');
    expect(await checkBeforeAgentSwitch('s', answer(200, { running: false }))).toEqual({ kind: 'restart' });
  });

  it.each([
    ['an unknown session', answer(503, { error: 'read-failed', code: 'unreadable' }), 'unknown'],
    ['a runner that is down', answer(503, { error: 'read-failed', code: 'ERUNNERDOWN' }), 'runner'],
    ['a refused read', answer(503, { error: 'read-failed', code: 'EACCES' }), 'access'],
    ['another failed answer', answer(500, { error: 'x' }), 'unknown'],
    ['a failed answer with no JSON', answer(502, '<html>'), 'unknown'],
    ['no answer', async () => { throw new TypeError('fetch failed'); }, 'unknown'],
  ] as const)('refuses the restart for %s', async (_name, fetchCheck, reason) => {
    expect(await checkBeforeAgentSwitch('s', fetchCheck)).toEqual({ kind: 'refused', reason });
  });
});

describe('applyAgentCheckResult', () => {
  it('keeps the last known agent on a read failure; an answered check sets it', () => {
    expect(applyAgentCheckResult('tab-a', { error: 'read-failed', code: 'unreadable' } as IAgentCheckResponse)).toBeNull();
    expect(store.setDetectedAgent).not.toHaveBeenCalled();
    expect(applyAgentCheckResult('tab-a', { running: false, checkedAt: 5 })).toEqual({ running: false, checkedAt: 5 });
    expect(store.setDetectedAgent).toHaveBeenCalledWith('tab-a', { running: false, checkedAt: 5 });
  });
});

const ROOT = path.resolve(__dirname, '../../..');
const between = (source: string, from: string, to: string): string => {
  const start = source.indexOf(from);
  expect(start, from).toBeGreaterThanOrEqual(0);
  const end = source.indexOf(to, start + from.length);
  expect(end, to).toBeGreaterThan(start);
  return source.slice(start, end);
};

describe.each(['src/components/features/workspace/pane-container.tsx', 'src/components/features/mobile/mobile-surface-view.tsx'])('%s', (file) => {
  const source = fs.readFileSync(path.join(ROOT, file), 'utf8');

  it('the switch refuses on a failed check before it changes the panel, launches or sends ^C, and offers Retry', () => {
    const body = between(source, 'const switchToAgentMode = useCallback', 'switchToAgentModeRef.current = switchToAgentMode;');
    const refusal = between(body, "if (check.kind === 'refused') {", 'setAgentModePrompt(null);');
    expect(refusal).toMatch(/return;\s*\}\s*\}\s*$/);
    expect(refusal).toContain('READ_FAILURE_LABEL_KEYS[check.reason]');
    expect(refusal).toContain('switchToAgentModeRef.current(prompt)');
    const refusedAt = body.indexOf("check.kind === 'refused'");
    expect(body.indexOf('await checkBeforeAgentSwitch(sessionName)')).toBeLessThan(refusedAt);
    for (const act of ['setAgentModePrompt(null)', 'prompt.panelType)', 'prepareCodexLaunch(', 'buildClaudeCommand(', "sendStdin('\\x03')"]) {
      expect(body.indexOf(act), act).toBeGreaterThan(refusedAt);
    }
  });

  it('a check that could not read the session leaves the prompt as it is', () => {
    const body = between(source, 'const handleAgentCheckResult = useCallback', 'setAgentModePrompt(');
    expect(body).toContain('if (isReadFailedBody(data)) return;');
  });

  it('every locale names the refusal', () => {
    for (const locale of fs.readdirSync(path.join(ROOT, 'messages'))) {
      const terminal = JSON.parse(fs.readFileSync(path.join(ROOT, 'messages', locale, 'terminal.json'), 'utf8')) as Record<string, string>;
      expect(terminal.agentSwitchReadFailed, locale).toBeTruthy();
      expect(terminal.retryAction, locale).toBeTruthy();
    }
  });
});

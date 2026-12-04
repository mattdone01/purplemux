import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CODEX_UPDATE_RELAUNCH_MS, createCodexUpdateRelaunch } from '@/lib/codex-update-relaunch';

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('the relaunch after a codex update', () => {
  it('comes once for a tab, after the delay', () => {
    const relaunch = vi.fn();
    const updates = createCodexUpdateRelaunch();
    updates.show('tab-a');
    updates.succeeded('tab-a', relaunch);
    updates.succeeded('tab-a', relaunch);
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS - 1);
    expect(relaunch).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    updates.succeeded('tab-a', relaunch);
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it('does not come in another tab, and comes when the person is back', () => {
    const relaunch = vi.fn();
    const updates = createCodexUpdateRelaunch();
    updates.succeeded('tab-a', relaunch);
    updates.show('tab-b');
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    expect(relaunch).not.toHaveBeenCalled();
    updates.show('tab-a');
    updates.succeeded('tab-a', relaunch);
    updates.show('tab-a');
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    expect(relaunch).toHaveBeenCalledTimes(1);
  });

  it('a relaunched tab stays handled while other tabs show; each tab has its own relaunch', () => {
    const a = vi.fn();
    const b = vi.fn();
    const updates = createCodexUpdateRelaunch();
    updates.succeeded('tab-a', a);
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    updates.show('tab-b');
    updates.succeeded('tab-b', b);
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    updates.show('tab-a');
    updates.succeeded('tab-a', a);
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    expect([a.mock.calls.length, b.mock.calls.length]).toEqual([1, 1]);
  });

  it('a reset stops the relaunch that waits, and a later update is a new one', () => {
    const relaunch = vi.fn();
    const updates = createCodexUpdateRelaunch();
    updates.succeeded('tab-a', relaunch);
    updates.reset();
    vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
    expect(relaunch).not.toHaveBeenCalled();
    for (let update = 1; update <= 2; update += 1) {
      updates.succeeded('tab-a', relaunch);
      vi.advanceTimersByTime(CODEX_UPDATE_RELAUNCH_MS);
      expect(relaunch).toHaveBeenCalledTimes(update);
      updates.reset();
    }
  });

  // The hook's effects need a DOM renderer, which the repository does not have.
  it('the hook tells it the shown tab, the success of that tab, and the reset', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/hooks/use-codex-update-prompt-detector.ts'), 'utf8');
    expect(source).toContain('scopeKeyRef.current = scopeKey ?? null;\n    relaunch.show(scopeKeyRef.current);\n  }, [relaunch, scopeKey]);');
    expect(source).toContain("if (matched?.status === 'success') relaunch.succeeded(currentScopeKey, () => onUpdatedRef.current?.());");
    expect(source.match(/relaunch\.reset\(\);/g)).toHaveLength(2);
  });
});

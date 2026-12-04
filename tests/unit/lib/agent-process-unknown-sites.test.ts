import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// S5b2-2d 4c: a listing of processes that failed is never an answer. The readers give a third one (null or 'unknown'),
// and the readers that gave `[]` or `false` for it are removed. This table names each caller and what it does when it
// cannot tell; a new caller is a decision about that answer, so it is a change to this table.

const ROOT = path.resolve(__dirname, '../../..');

/** The readers with a third answer, as they are called. */
const READERS = ['agentRunState', 'findAgentProcess', 'paneProcesses', 'processState', 'readChildPids', 'readProcChildren'];

/** Each file that calls a reader, the number of calls of each, and what it does on unknown. */
const CALLERS: Record<string, { calls: Record<string, number>; onUnknown: string }> = {
  'src/lib/process-utils.ts': { calls: { readProcChildren: 1 }, onUnknown: 'readChildPids asks pgrep, then answers null' },
  'src/lib/agent-run-state.ts': {
    calls: { findAgentProcess: 1, processState: 1, readChildPids: 2 },
    onUnknown: 'complete is false, and the run state is unknown unless a process matched',
  },
  'src/lib/providers/types.ts': { calls: { agentRunState: 1 }, onUnknown: 'the declaration: no boolean form beside it' },
  'src/lib/providers/claude/session-detection.ts': {
    calls: { agentRunState: 1, paneProcesses: 1, processState: 3, readChildPids: 1 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/codex/session-detection.ts': {
    calls: { agentRunState: 1, findAgentProcess: 1, paneProcesses: 2, processState: 1 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/grok/session-detection.ts': {
    calls: { agentRunState: 1, findAgentProcess: 1, paneProcesses: 2, processState: 1 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/codex/launch-lifecycle.ts': {
    calls: { processState: 1, readChildPids: 2 },
    onUnknown: 'process-identity-unavailable: asked again, then held, and a held generation can be proven later',
  },
  'src/lib/providers/codex/model-observation.ts': { calls: { agentRunState: 1 }, onUnknown: 'runtime-unavailable, whose status is unknown' },
  'src/lib/status-manager.ts': { calls: { agentRunState: 1 }, onUnknown: 'null: the poll keeps the state, the session and the transcript' },
  'src/lib/mission-control-runtime.ts': { calls: { agentRunState: 2 }, onUnknown: 'alive is null and the target is unknown, never stopped' },
  'src/lib/auto-resume.ts': { calls: { readChildPids: 1 }, onUnknown: 'types nothing, creates nothing, logs why' },
  'src/lib/timeline-server.ts': { calls: { agentRunState: 1 }, onUnknown: 'read-failed, never an empty init' },
  'src/pages/api/check-agent.ts': { calls: { agentRunState: 1, readChildPids: 1 }, onUnknown: '503' },
  // later_reap_protected_set: the walk in tmux.ts still reads a failed listing as no children.
  'src/lib/tmux.ts': { calls: { readProcChildren: 1 }, onUnknown: 'asks pgrep; a failed pgrep is still no children (open)' },
};

/** The modules that run `pgrep` themselves. A caller elsewhere uses `readChildPids`. */
const PGREP_SITES: Record<string, number> = {
  'src/lib/process-utils.ts': 1,
  // later_reap_protected_set: the descendant walk, and the last command of a shell.
  'src/lib/tmux.ts': 2,
};

/** The removed readers: each answered a failed listing with `[]` or `false`. */
const REMOVED = /\b(getChildPids|isProcessRunning|isAnyAgentRunning|isClaudeRunning|isCodexRunning|isGrokRunning)\b|\.isAgentRunning\b|\bisAgentRunning\s*[:(]\s*(panePid|async)/;

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

/** Every source file without its comment lines, by its path in the repository. */
const sources = (): [string, string][] =>
  [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'server.ts')].map((file) => [
    path.relative(ROOT, file),
    fs.readFileSync(file, 'utf-8').split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n'),
  ]);

const countBy = (count: (code: string) => number): Record<string, number> =>
  Object.fromEntries(sources().map(([rel, code]) => [rel, count(code)] as const).filter(([, n]) => n > 0));

describe('no caller takes a failed listing of processes as an answer (S5b2-2d 4c)', () => {
  it('each caller of a reader is in the table, with its number of calls', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const [rel, code] of sources()) {
      const calls = READERS.map((name) => [name, (code.match(new RegExp(`\\b${name}\\(`, 'g')) ?? []).length] as const).filter(([, n]) => n > 0);
      if (calls.length > 0) found[rel] = Object.fromEntries(calls);
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(CALLERS).map(([rel, { calls }]) => [rel, calls])));
  });

  it('the readers that answered a failed listing with an empty list or "not running" are gone', () => {
    expect(countBy((code) => (REMOVED.test(code) ? 1 : 0))).toEqual({});
  });

  it('no other module runs pgrep', () => {
    expect(countBy((code) => (code.match(/['"`]pgrep['"`]/g) ?? []).length - (code.includes('EVALUATOR_BASH_DENY =') ? 1 : 0))).toEqual(PGREP_SITES);
  });
});

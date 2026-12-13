import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// S5b2-2d 4c: a listing of processes that failed is never an answer. The readers give a third one (null or 'unknown'),
// and the readers that gave `[]` or `false` for it are removed. This table names each caller and what it does when it
// cannot tell; a new caller is a decision about that answer, so it is a change to this table.

const ROOT = path.resolve(__dirname, '../../..');

/** The readers with a third answer, and the functions that hand it on: a provider's run state, Mission Control's target. */
const READERS = [
  'agentRunState', 'agyRunState', 'claudeRunState', 'codexRunState', 'findAgentProcess', 'getDescendantPids', 'grokRunState', 'observeMissionTarget', 'paneProcesses',
  'processState', 'readChildPids', 'readProcChildren', 'resolveMissionTargetIdentity',
];

/**
 * Each file that names a reader, how often each name stands in it outside a comment line (the import and the declaration
 * too, so a reader that is renamed or passed on as a value is counted), and what the file does on unknown.
 */
const CALLERS: Record<string, { names: Record<string, number>; onUnknown: string }> = {
  'src/lib/process-utils.ts': { names: { processState: 1, readChildPids: 1, readProcChildren: 2 }, onUnknown: 'readChildPids asks pgrep when the kernel list is unknown or partial (later_children_partial_read), then answers null' },
  'src/lib/agent-run-state.ts': {
    names: { agentRunState: 1, findAgentProcess: 2, paneProcesses: 1, processState: 2, readChildPids: 3 },
    onUnknown: 'complete is false, and the run state is unknown unless a process matched',
  },
  'src/lib/providers/types.ts': { names: { agentRunState: 1 }, onUnknown: 'the declaration: no boolean form beside it' },
  'src/lib/providers/claude/index.ts': { names: { agentRunState: 1, claudeRunState: 2 }, onUnknown: 'handed on as it is' },
  'src/lib/providers/codex/index.ts': { names: { agentRunState: 1, codexRunState: 2 }, onUnknown: 'handed on as it is' },
  'src/lib/providers/grok/index.ts': { names: { agentRunState: 1, grokRunState: 2 }, onUnknown: 'handed on as it is' },
  'src/lib/providers/agy/index.ts': { names: { agentRunState: 1, agyRunState: 2 }, onUnknown: 'handed on as it is' },
  'src/lib/providers/claude/session-detection.ts': {
    names: { agentRunState: 2, claudeRunState: 1, paneProcesses: 2, processState: 4, readChildPids: 2 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/codex/session-detection.ts': {
    names: { agentRunState: 2, codexRunState: 1, findAgentProcess: 2, paneProcesses: 3, processState: 2 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/grok/session-detection.ts': {
    names: { agentRunState: 2, findAgentProcess: 2, grokRunState: 1, paneProcesses: 3, processState: 2 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/agy/session-detection.ts': {
    names: { agentRunState: 2, agyRunState: 1, findAgentProcess: 2, paneProcesses: 3, processState: 2 },
    onUnknown: 'the run state or the session is unknown; a watch keeps its process',
  },
  'src/lib/providers/codex/launch-lifecycle.ts': {
    names: { processState: 2, readChildPids: 3 },
    onUnknown: 'process-identity-unavailable: asked again until the deadline, then 503 and no hold (later_codex_unread_proof)',
  },
  'src/lib/providers/codex/model-observation.ts': { names: { agentRunState: 1 }, onUnknown: 'runtime-unavailable, whose status is unknown' },
  'src/lib/status-manager.ts': { names: { agentRunState: 1 }, onUnknown: 'null: the poll keeps the state, the session and the transcript, warns once, and nothing is typed over a shell' },
  'src/lib/mission-control-runtime.ts': {
    names: { agentRunState: 2, observeMissionTarget: 4, resolveMissionTargetIdentity: 2 },
    onUnknown: 'alive is null and the target is unknown, never stopped; the rebind, the one user of the identity alone, waits',
  },
  'src/lib/mission-control-events.ts': { names: { observeMissionTarget: 2 }, onUnknown: '503 target-unknown: nothing is written, and the batch can be sent again' },
  'src/pages/api/cli/mission-control/answers.ts': { names: { observeMissionTarget: 2 }, onUnknown: 'the bound tab counts as live: another tab\'s read stamps nothing' },
  'src/lib/auto-resume.ts': { names: { readChildPids: 2 }, onUnknown: 'types nothing, creates nothing, logs why' },
  'src/lib/timeline-server.ts': { names: { agentRunState: 1 }, onUnknown: 'read-failed, never an empty init' },
  'src/pages/api/check-agent.ts': { names: { agentRunState: 1, readChildPids: 2 }, onUnknown: '503' },
  // later_reap_protected_set: the walk answers null; each user of it decides what that means.
  'src/lib/tmux.ts': {
    names: { getDescendantPids: 4, readChildPids: 2 },
    onUnknown: 'the walk is null; a close reaps what it listed and says unread (targets), or signals nothing (protected-set); ports show none',
  },
  'src/lib/tab-orphans-service.ts': { names: { getDescendantPids: 2 }, onUnknown: 'the host is unread with why; nothing is reaped' },
};

/** The modules that run `pgrep` themselves. A caller elsewhere uses `readChildPids`. */
const PGREP_SITES: Record<string, number> = {
  'src/lib/process-utils.ts': 1,
  // The last command of a shell (getLastCommand): a display read, null for none and for unread; it signals nothing.
  'src/lib/tmux.ts': 1,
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
  it('each file that names a reader is in the table, with how often it names each', () => {
    const found: Record<string, Record<string, number>> = {};
    for (const [rel, code] of sources()) {
      const names = READERS.map((name) => [name, (code.match(new RegExp(`\\b${name}\\b`, 'g')) ?? []).length] as const).filter(([, n]) => n > 0);
      if (names.length > 0) found[rel] = Object.fromEntries(names);
    }
    expect(found).toEqual(Object.fromEntries(Object.entries(CALLERS).map(([rel, { names }]) => [rel, names])));
  });

  it('the readers that answered a failed listing with an empty list or "not running" are gone', () => {
    expect(countBy((code) => (REMOVED.test(code) ? 1 : 0))).toEqual({});
  });

  it('no other module runs pgrep', () => {
    expect(countBy((code) => (code.match(/['"`]pgrep['"`]/g) ?? []).length - (code.includes('EVALUATOR_BASH_DENY =') ? 1 : 0))).toEqual(PGREP_SITES);
  });
});

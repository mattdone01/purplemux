import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { CODEX_SESSIONS_DIR, transcriptSource } from '@/lib/path-validation';
import { isPathConfinementError } from '@/lib/confine';
import { failureCode, isAbsentRead, transcriptLines, transcriptSourceWith } from '@/lib/transcript-source';

const isRolloutUnder = (root: string, jsonlPath: string): boolean => {
  const resolved = path.resolve(jsonlPath);
  return resolved.startsWith(path.resolve(root) + path.sep) && resolved.endsWith('.jsonl');
};

/** One read of a rollout's first line: the line (null for an empty file), an absent file, or a path the rule refuses. */
export type TRolloutFirstLine = { kind: 'read'; line: string | null } | { kind: 'absent' } | { kind: 'refused' };

/** A rollout read the agent side could not make (S5b2-2d): its code, never an absent file. */
export class RolloutUnreadableError extends Error {
  constructor(readonly code: string, readonly file: string) {
    super(`codex rollout unreadable (${code}): ${file}`);
    this.name = 'RolloutUnreadableError';
  }
}

/**
 * A Codex rollout's first line is its `session_meta` record. It carries the base instructions,
 * so it is large (20-30 KB measured on 2026-09-29) and read whole, with no byte cap: a cap would
 * silently stop recognising a session whose instructions grew.
 *
 * Strict (S5b2-2d): an absent file is `absent`; a path no rule admits (not a rollout under
 * `root`, or a link out of it: S10) is `refused`, which a scan skips; any other failure (a read error, an agent side
 * that is down) rejects with RolloutUnreadableError, so a caller never reads it as no session.
 */
export const readRolloutFirstLine = async (jsonlPath: string, root?: string): Promise<TRolloutFirstLine> => {
  // S10: a hook names this path; read it only when it is a rollout under `root` (~/.codex/sessions unless the caller
  // scans its own sessions root). The agent side reads it in bounded tails (S5b2-2c), each judged on the OPENED
  // descriptor, so a folder swapped for a link after a check is not followed.
  if (!isRolloutUnder(root ?? CODEX_SESSIONS_DIR, jsonlPath)) return { kind: 'refused' };
  const source = root === undefined
    ? transcriptSource(jsonlPath)
    : transcriptSourceWith(path.resolve(jsonlPath), { root }, () => agentSide().files);
  try {
    for await (const line of transcriptLines(source)) return { kind: 'read', line };
    return { kind: 'read', line: null };
  } catch (error) {
    if (isPathConfinementError(error)) return { kind: 'refused' };
    if (isAbsentRead(source, error)) return { kind: 'absent' };
    throw new RolloutUnreadableError(failureCode(error), jsonlPath);
  }
};

/** A rollout's first line as one record, or null when it is no session_meta. */
const sessionMetaPayload = (line: string): Record<string, unknown> | null => {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return null;
  }
  if (!record || typeof record !== 'object') return null;
  const { type, payload } = record as { type?: unknown; payload?: unknown };
  return type === 'session_meta' && payload && typeof payload === 'object' ? payload as Record<string, unknown> : null;
};

/**
 * True when a rollout's first line marks a `codex exec` run (later_codex_nested_exec): `source: "exec"` or `originator:
 * "codex_exec"`. Measured 4 Dec 2026 (codex-cli 0.160.1): an exec run says both, with `thread_source: "user"`.
 */
export const isExecSessionMeta = (line: string): boolean => {
  const meta = sessionMetaPayload(line);
  return !!meta && (meta.source === 'exec' || meta.originator === 'codex_exec');
};

/**
 * True when a rollout's first line marks a native subagent session (a `spawn_agent` thread):
 * `source.subagent` or `thread_source: "subagent"`. A root session says `source: "cli"` and
 * `thread_source: "user"`.
 */
export const isSubagentSessionMeta = (line: string): boolean => {
  const meta = sessionMetaPayload(line);
  if (!meta) return false;
  if (meta.thread_source === 'subagent') return true;
  return !!meta.source && typeof meta.source === 'object' && 'subagent' in (meta.source as object);
};

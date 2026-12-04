import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { CODEX_SESSIONS_DIR, transcriptSource } from '@/lib/path-validation';
import { transcriptLines, transcriptSourceWith } from '@/lib/transcript-source';

const isRolloutUnder = (root: string, jsonlPath: string): boolean => {
  const resolved = path.resolve(jsonlPath);
  return resolved.startsWith(path.resolve(root) + path.sep) && resolved.endsWith('.jsonl');
};

/**
 * A Codex rollout's first line is its `session_meta` record. It carries the base instructions,
 * so it is large (20-30 KB measured on 2026-09-29) and read whole, with no byte cap: a cap would
 * silently stop recognising a session whose instructions grew.
 */
export const readTranscriptFirstLine = async (jsonlPath: string, root?: string): Promise<string | null> => {
  // S10: a hook names this path; read it only when it is a rollout under `root` (~/.codex/sessions unless the caller
  // scans its own sessions root). The agent side reads it in bounded tails (S5b2-2c), each judged on the OPENED
  // descriptor, so a folder swapped for a link after a check is not followed.
  if (!isRolloutUnder(root ?? CODEX_SESSIONS_DIR, jsonlPath)) return null;
  const source = root === undefined
    ? transcriptSource(jsonlPath)
    : transcriptSourceWith(path.resolve(jsonlPath), { root }, () => agentSide().files);
  try {
    for await (const line of transcriptLines(source)) return line;
    return null;
  } catch {
    return null;
  }
};

/**
 * True when a rollout's first line marks a native subagent session (a `spawn_agent` thread):
 * `source.subagent` or `thread_source: "subagent"`. A root session says `source: "cli"` and
 * `thread_source: "user"`.
 */
export const isSubagentSessionMeta = (line: string): boolean => {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return false;
  }
  if (!record || typeof record !== 'object') return false;
  const { type, payload } = record as { type?: unknown; payload?: unknown };
  if (type !== 'session_meta' || !payload || typeof payload !== 'object') return false;
  const meta = payload as { source?: unknown; thread_source?: unknown };
  if (meta.thread_source === 'subagent') return true;
  return !!meta.source && typeof meta.source === 'object' && 'subagent' in (meta.source as object);
};

import type { FileHandle } from 'fs/promises';
import readline from 'readline';
import { openVerified } from '@/lib/confine';
import path from 'path';
import { CODEX_SESSIONS_DIR } from '@/lib/path-validation';

const isRolloutUnder = (root: string, jsonlPath: string): boolean => {
  const resolved = path.resolve(jsonlPath);
  return resolved.startsWith(path.resolve(root) + path.sep) && resolved.endsWith('.jsonl');
};

/**
 * A Codex rollout's first line is its `session_meta` record. It carries the base instructions,
 * so it is large (20-30 KB measured on 2026-09-29) and read whole, with no byte cap: a cap would
 * silently stop recognising a session whose instructions grew.
 */
export const readTranscriptFirstLine = async (jsonlPath: string, root: string = CODEX_SESSIONS_DIR): Promise<string | null> => {
  // S10: a hook names this path; read it only when it is a rollout under `root` (~/.codex/sessions unless the caller
  // scans its own sessions root), judged on the OPENED descriptor (review r1 F3), so a folder swapped for a link after a
  // check is not followed.
  if (!isRolloutUnder(root, jsonlPath)) return null;
  let handle: FileHandle;
  try {
    ({ handle } = await openVerified([root], jsonlPath));
  } catch {
    return null;
  }
  const stream = handle.createReadStream({ encoding: 'utf-8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of rl) {
      return line;
    }
    return null;
  } catch {
    return null;
  } finally {
    rl.close();
    stream.destroy();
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

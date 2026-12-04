import { codexProvider } from '@/lib/providers/codex';
import type { ICodexHookPayload } from '@/lib/providers/codex/hook-payload';
import {
  isExecSessionMeta, isSubagentSessionMeta, readRolloutFirstLine, RolloutUnreadableError, type TRolloutFirstLine,
} from '@/lib/providers/codex/session-meta-line';

export { isExecSessionMeta, isSubagentSessionMeta } from '@/lib/providers/codex/session-meta-line';

/**
 * A Codex native subagent (a `spawn_agent` thread) runs inside its parent's process and pane, so
 * its hooks carry the parent's tmux session and launch generation. Applied to the parent's tab,
 * they re-key it: measured 2026-09-29 on tab-QizeO4, a subagent's hooks set the tab's transcript
 * to the subagent's rollout (the model observation then reported `session-identity-mismatch`)
 * and its tool calls set the tab busy again after the root's Stop, so readiness never cleared
 * and every send to the tab waited.
 *
 * A hook is the subagent's when either:
 * 1. its transcript names another session than its own `session_id` (the case measured: the tab
 *    kept the root's id and took the subagent's transcript); or
 * 2. its transcript's `session_meta` says the session is a subagent, and the hook's session is
 *    not the one the tab is bound to (a subagent that reports its own id). A `SessionStart` with
 *    source `resume` is never dropped by this rule: a resume is a top-level launch.
 * 3. (later_codex_nested_exec) its transcript's `session_meta` marks a `codex exec` run, and the tab is bound to another
 *    session: a `codex exec` that the agent runs in its shell inherits the tab's generation and tmux session, so its
 *    hooks, when they reach the hook script, re-key the tab and its Stop ends the root's turn (reproduced). A tab with no
 *    bound session keeps the rule before it: an exec run that is the root itself binds. A resume is never dropped.
 *
 * A subagent's hook describes its own session, never the tab's, so none of it applies: not its
 * session metadata, not its work-state events, and not its PermissionRequest (architect ruling
 * 2026-09-29, option C; see hook-dispatch.ts).
 */

/** What a rollout's session_meta says a session is. */
type TRolloutKind = 'subagent' | 'exec' | 'root';

/** A transcript's first line never changes: remember the answer per path (bounded). */
const MAX_CACHED_TRANSCRIPTS = 512;
const kindByTranscript = new Map<string, TRolloutKind>();

/**
 * The most a hook waits for its rollout's first line. The hook script's POST ends at HOOK_MAX_TIME_SECONDS (2 s), and a
 * timeout after the connect is never spooled, so a slower read would lose the event (S5b2-2d 4b, consult ruling).
 */
export const ROLLOUT_READ_TIMEOUT_MS = 1_000;

const readFirstLineBounded = async (transcriptPath: string): Promise<TRolloutFirstLine> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new RolloutUnreadableError('ETIMEDOUT', transcriptPath)), ROLLOUT_READ_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readRolloutFirstLine(transcriptPath), late]);
  } finally {
    clearTimeout(timer);
  }
};

/**
 * What the transcript's session_meta says: `subagent`, `exec` or `root`. `root` too when it is not written yet, or is no
 * rollout under ~/.codex/sessions. Rejects with RolloutUnreadableError when the agent side could not read it in time:
 * whose hook it is stays unknown, and nothing is cached (S5b2-2d 4b).
 */
const transcriptKind = async (transcriptPath: string): Promise<TRolloutKind> => {
  const cached = kindByTranscript.get(transcriptPath);
  if (cached !== undefined) return cached;
  const read = await readFirstLineBounded(transcriptPath);
  const firstLine = read.kind === 'read' ? read.line : null;
  if (firstLine === null) return 'root'; // absent, refused or empty: never cached
  try {
    JSON.parse(firstLine);
  } catch {
    return 'root'; // caught mid-write (a last line without its newline): not cached
  }
  const kind: TRolloutKind = isSubagentSessionMeta(firstLine) ? 'subagent' : isExecSessionMeta(firstLine) ? 'exec' : 'root';
  if (kindByTranscript.size >= MAX_CACHED_TRANSCRIPTS) {
    const oldest = kindByTranscript.keys().next().value;
    if (oldest !== undefined) kindByTranscript.delete(oldest);
  }
  kindByTranscript.set(transcriptPath, kind);
  return kind;
};

/** True when the transcript's session_meta marks a subagent (transcriptKind). */
export const transcriptIsSubagent = async (transcriptPath: string): Promise<boolean> =>
  (await transcriptKind(transcriptPath)) === 'subagent';

/**
 * True when the hook is a native subagent's, or a nested exec run's under a bound tab, which the dispatcher drops (rules
 * above). Rejects with RolloutUnreadableError when only the rollout can say and it could not be read.
 */
export const isCodexSubagentHook = async (
  payload: ICodexHookPayload,
  tabSessionId: string | null,
): Promise<boolean> => {
  const transcript = typeof payload.transcript_path === 'string' ? payload.transcript_path : '';
  if (!transcript) return false;
  const transcriptSession = codexProvider.sessionIdFromJsonlPath(transcript);
  let subagent = !!transcriptSession && !!payload.session_id && transcriptSession !== payload.session_id;
  if (!subagent) {
    const isResume = payload.hook_event_name === 'SessionStart' && payload.source === 'resume';
    const ownSession = payload.session_id ?? transcriptSession;
    if (!isResume && ownSession !== tabSessionId) {
      const kind = await transcriptKind(transcript);
      subagent = kind === 'subagent' || (kind === 'exec' && tabSessionId !== null);
    }
  }
  return subagent;
};

/** Test seam: forget cached answers. */
export const resetSubagentTranscriptCache = (): void => {
  kindByTranscript.clear();
};

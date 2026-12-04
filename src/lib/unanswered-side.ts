import { agentSide } from '@/lib/agent-side';
import { TMUX_MISSING_REASON, TMUX_UNANSWERED_REASON } from '@/lib/terminal-protocol';

/** This server runs tmux itself, with no runner between: an unknown session or list is then tmux's own silence. */
export const runsTmuxItself = (): boolean => agentSide()?.kind === 'local';

const g = globalThis as unknown as { __ptLocalTmuxMissing?: boolean };

/** The last local tmux call: true when the tmux binary was not found (ENOENT), false when tmux ran. */
export const noteLocalTmuxMissing = (missing: boolean): void => {
  g.__ptLocalTmuxMissing = missing;
};

/** Why the session `name` of this host is unknown. With no tmux binary, no session of this host runs (#202 r2 (4)). */
export const unansweredFor = (name: string): string => {
  const why = unanswered();
  return why === TMUX_MISSING_REASON ? why : `${why}; ${name} may still run on this host`;
};

/** What did not answer when a session, or the session list, of this host is unknown: `<side> did not answer`. */
export const unanswered = (): string => {
  if (!runsTmuxItself()) return 'the agent side did not answer';
  return g.__ptLocalTmuxMissing === true ? TMUX_MISSING_REASON : TMUX_UNANSWERED_REASON;
};

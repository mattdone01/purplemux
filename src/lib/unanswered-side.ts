import { agentSide } from '@/lib/agent-side';

/** This server runs tmux itself, with no runner between: an unknown session or list is then tmux's own silence. */
export const runsTmuxItself = (): boolean => agentSide()?.kind === 'local';

/** What did not answer when a session, or the session list, of this host is unknown. */
export const unansweredSide = (): string => (runsTmuxItself() ? 'tmux' : 'the agent side');

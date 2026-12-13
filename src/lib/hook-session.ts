import type { IHookDelivery } from '@/lib/hook-dispatch';

// The session a local hook delivery applies to: the one routing table that `dispatchHook`, the hook route's auth and the
// spool drain read (#235 r1 (1)). A leaf module: it imports no handler, so the spool drain reads it with no cycle.

/** A query value that is one string, or null. */
export const queryString = (query: IHookDelivery['query'], key: string): string | null => {
  const value = query[key];
  return typeof value === 'string' ? value : null;
};

/** The body as a plain record, or an empty one. */
export const bodyRecord = (body: unknown): Record<string, unknown> =>
  body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};

export type TLocalHookHandler = 'codex' | 'grok' | 'agy' | 'claude-tool' | 'claude-stop' | 'claude';

/** The handler a local (not remote) delivery goes to: the one routing table that `dispatchHook` and the auth read. */
export const localHookHandler = (query: IHookDelivery['query']): TLocalHookHandler => {
  const provider = queryString(query, 'provider') ?? 'claude';
  if (provider === 'codex' || provider === 'grok' || provider === 'agy') return provider;
  const kind = queryString(query, 'kind');
  if (kind === 'tool') return 'claude-tool';
  if (kind === 'stop') return 'claude-stop';
  return 'claude';
};

/**
 * The tmux session a local delivery's handler applies it to, or null when it names none: the query's `tmuxSession`
 * for Codex and Grok, the query's `session` for a Claude tool or stop event, else the body's `session`. The hook
 * route authorizes a tab token against this session, and the spool drain checks a refused event's fingerprint against
 * it, so it is read here, beside the routing, and nowhere else.
 */
export const localHookSession = (query: IHookDelivery['query'], body: unknown): string | null => {
  const handler = localHookHandler(query);
  const value = handler === 'codex' || handler === 'grok' || handler === 'agy' ? queryString(query, 'tmuxSession')
    : handler === 'claude' ? bodyRecord(body).session
      : queryString(query, 'session');
  return typeof value === 'string' && value ? value : null;
};

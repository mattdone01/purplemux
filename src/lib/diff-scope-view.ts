/**
 * later_diff_denied_folders: the face's words for a diff the server refused (diff-scope.ts gives the reasons). Client-safe:
 * no server module.
 */

const REFUSAL_KEYS: Readonly<Record<string, string>> = {
  outside: 'diffRefusedOutside',
  'denied-repo': 'diffRefusedDeniedRepo',
};

/** The message key of a served refusal; an unknown reason gets neutral words, never the token. */
export const diffRefusalKey = (reason: unknown): string =>
  typeof reason === 'string' && Object.hasOwn(REFUSAL_KEYS, reason) ? REFUSAL_KEYS[reason] : 'diffRefusedUnknown';

/** How the face shows one diff answer (the local diff or a commit's). */
export type TDiffAnswerView = { kind: 'read-failed' } | { kind: 'refused'; key: string } | { kind: 'read'; withheld: boolean };

/**
 * A non-200, or a body that is not an object, is a read failure that the face offers to Retry, never the old diff; a body
 * with its own `refused` field is the server's refusal, shown in words; otherwise it is read, with `withheld` only when the
 * server says true.
 */
export const diffAnswerView = (ok: boolean, body: unknown): TDiffAnswerView => {
  if (!ok || typeof body !== 'object' || body === null) return { kind: 'read-failed' };
  if (Object.hasOwn(body, 'refused')) return { kind: 'refused', key: diffRefusalKey((body as { refused: unknown }).refused) };
  return { kind: 'read', withheld: Object.hasOwn(body, 'withheld') && (body as { withheld: unknown }).withheld === true };
};

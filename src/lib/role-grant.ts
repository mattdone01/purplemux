import { createHash } from 'crypto';
import { fenceFor } from '@/lib/markdown-fence';
import { ROLE_GRANT_ITEM_PREFIX } from '@/lib/mission-control-validation';
import { OWNER_CHAT_KEY, ownerGateValueRefusal } from '@/lib/mission-owner-gate';
import type { TRole } from '@/lib/role-holders';
import { SESSION_SUBJECT } from '@/lib/session-subject';
import { DEPLOYER_KEY, tokenScopeValueRefusal } from '@/lib/token-scope-config';

// A fleet role key the owner grants by answering one Mission Control item (mc-receipts R7). The owner types no
// command (G37) and no agent uses the admin token, so the server writes the key as itself on the owner's Yes. Pure:
// the allow-list, the value check, the item id, the question, and every sentence the owner reads on the item. The
// runtime is `role-grant-service.ts`.

/** The grantable set: a fixed allow-list in code. A key outside it is refused at open and again at the write. */
export const GRANTABLE_KEYS = [OWNER_CHAT_KEY, DEPLOYER_KEY] as const;
export type TGrantableKey = (typeof GRANTABLE_KEYS)[number];

/** The role each key names, and what holding it allows: the item says so before the owner answers. */
export const GRANTABLE_ROLES: Record<TGrantableKey, { role: TRole; allows: string }> = {
  [OWNER_CHAT_KEY]: {
    role: 'owner-chat',
    allows: 'opens Mission Control items for you in block mode of the owner gate (rule 5), takes notes sent to the owner-chat role, reads how many answered items the deleted workspaces hold, and closes them',
  },
  [DEPLOYER_KEY]: {
    role: 'deployer',
    allows: 'with its own launch-bound tab token: takes the deploy:purplemux lease, announces and withdraws a deploy of this server, and lists the tabs of every workspace. Nothing else: no other lease, no fleet config write, no admin route',
  },
};

export const roleOfKey = (key: TGrantableKey): TRole => GRANTABLE_ROLES[key].role;

/** An open grant with no answer expires 24 h after it opened (R7 r1 F1): a squatted grant cannot hold the key. */
export const ROLE_GRANT_TTL_MS = 24 * 60 * 60_000;

export const YES = 'yes';
export const NO = 'no';

/** The setter role the fleet config stores beside the answer id; the CLI prints `owner-answer:<answerId>`. */
export const OWNER_ANSWER_ROLE = 'owner-answer';

/** The record's states. `open` until a Yes writes (`granted`), a check refuses (`refused`), a No, a cancel, or 24 h. */
export const ROLE_GRANT_STATES = ['open', 'granted', 'refused', 'declined', 'withdrawn', 'expired'] as const;
export type TRoleGrantState = (typeof ROLE_GRANT_STATES)[number];

export interface IRoleGrantPayload {
  key: string;
  /** null: unset the key. */
  value: string | null;
}

export const isGrantableKey = (key: unknown): key is TGrantableKey =>
  typeof key === 'string' && (GRANTABLE_KEYS as readonly string[]).includes(key);

const shown = (value: unknown): string => (value === undefined ? 'nothing' : JSON.stringify(value));

/**
 * Why a key and a value cannot be granted, or null. The value is checked as the fleet config checks it today
 * (`ownerGateValueRefusal`), and it must also carry no space around it: the owner reads the exact value that is stored.
 */
export const roleGrantRefusal = (key: unknown, value: unknown): string | null => {
  if (!isGrantableKey(key)) return `key must be one of ${GRANTABLE_KEYS.join(', ')}, got ${shown(key)}`;
  if (value === null) return null;
  if (typeof value !== 'string') return `value must be <workspaceId>/<tabId> (ws-.../tab-...) or null to unset, got ${shown(value)}`;
  if (value !== value.trim()) return `${key} must be <workspaceId>/<tabId> with no space around it, got ${JSON.stringify(value)}`;
  return ownerGateValueRefusal(key, value) ?? tokenScopeValueRefusal(key, value);
};

/** The payload exactly as the item quotes it and the record holds it: `{"key":…,"value":…}`. */
export const payloadText = (payload: IRoleGrantPayload): string => JSON.stringify({ key: payload.key, value: payload.value });

/** 16 hex of the payload: two grants of one key and value share it. */
export const roleGrantPayloadKey = (payload: IRoleGrantPayload): string =>
  createHash('sha256').update(payloadText(payload)).digest('hex').slice(0, 16);

/** `role-grant-<16 hex of the payload><8 hex of the open time>`; the time is in seconds. */
export const roleGrantItemId = (payload: IRoleGrantPayload, at: number): string =>
  `${ROLE_GRANT_ITEM_PREFIX}${roleGrantPayloadKey(payload)}${(Math.floor(at / 1000) >>> 0).toString(16).padStart(8, '0')}`;

/** The SHA-256 of a stored question: the record keeps the one the item opened with. */
export const questionSha256 = (questionJson: string): string => createHash('sha256').update(questionJson).digest('hex');

/** The first lines of the item's context: the payload in a `json` fence, so the card shows the exact key and value. */
export const payloadBlock = (payload: IRoleGrantPayload): string => {
  const text = payloadText(payload);
  const fence = fenceFor(text);
  return `${fence}json\n${text}\n${fence}`;
};

/** True when the question's context opens with exactly this payload: the item shows what the record would write. */
export const contextCarriesPayload = (context: unknown, payload: IRoleGrantPayload): boolean =>
  typeof context === 'string' && (context === payloadBlock(payload) || context.startsWith(`${payloadBlock(payload)}\n`));

export interface IRoleGrantDraft extends IRoleGrantPayload {
  openerWorkspaceId: string;
  openerTabId: string;
  /** The `role show` line now. */
  current: string;
  /** The tab the value names, as a person reads it (`ws-…/tab-… (names), live`); null for an unset. */
  next: string | null;
}

const clip = (text: string, max: number): string => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`);

/**
 * Format 2 `confirm`, class `scope` (never `bookkeeping`, which the auto-answer rule may answer), no default and
 * nothing recommended. The question validator needs two options for a confirm, so there is a No beside the Yes.
 */
export const buildRoleGrantQuestion = (draft: IRoleGrantDraft): Record<string, unknown> => {
  const set = draft.value !== null;
  const current = fenceFor(draft.current);
  const grantable = isGrantableKey(draft.key) ? GRANTABLE_ROLES[draft.key] : null;
  const role = grantable?.role ?? draft.key;
  const label = `${role.charAt(0).toUpperCase()}${role.slice(1)}`;
  return {
    formatVersion: 2,
    kind: 'question',
    title: clip(set ? `${label} role: grant it to ${draft.value}` : `${label} role: unset it`, 80),
    decision: set ? `Grant the ${role} role as quoted below?` : `Unset the ${role} role as quoted below?`,
    whyNow: 'Only your answer may write this key: no agent may use the admin token, and you type no command.',
    answerType: 'confirm',
    options: [
      {
        id: YES,
        label: set ? 'Yes, set it' : 'Yes, unset it',
        consequence: 'The server writes the key exactly as quoted, with your answer as its authority, and shows the read-back here.',
        recommended: false,
        needsText: false,
      },
      { id: NO, label: 'No', consequence: 'Nothing is written.', recommended: false, needsText: false },
    ],
    context: [
      payloadBlock(draft),
      '',
      ...(grantable ? [`What the ${role} role allows: it ${grantable.allows}.`, ''] : []),
      'Who holds the role now (role show):',
      '',
      `${current}text`,
      draft.current,
      current,
      '',
      ...(draft.next === null ? ['- Yes unsets the key: nobody holds the role after it'] : [`- Yes makes ${draft.next} the holder`]),
      `- Opened by \`${draft.openerWorkspaceId}/${draft.openerTabId}\``,
      ...(draft.value === `${draft.openerWorkspaceId}/${draft.openerTabId}` ? ['- This tab asks for the role for itself.'] : []),
      '',
      'Yes writes the key exactly as quoted. No, text alone or a cancel writes nothing. A Yes that did not come from your own web or phone session writes nothing.',
    ].join('\n'),
    storyIds: [],
    blockingScope: 'none',
    canContinue: true,
    class: 'scope',
  };
};

/** True only for an answer made in the owner's own login session (web or phone). */
export const isHumanSessionActor = (actor: string): boolean => actor === SESSION_SUBJECT;

/** Who answered, as the owner reads it; never the actor id itself. */
const ACTOR_WORDS: Readonly<Record<string, string>> = { 'system:auto-answer': 'the auto-answer rule' };

export const actorWords = (actor: string): string => {
  if (Object.hasOwn(ACTOR_WORDS, actor)) return ACTOR_WORDS[actor];
  return actor.startsWith('system:') ? 'a server rule' : 'a caller that is not your own web or phone session';
};

/** The record's refusal codes: recorded and audited, never shown. */
export const ROLE_GRANT_REFUSAL_CODES = [
  'not-owner-session', 'payload-edited', 'value-invalid', 'write-refused', 'role-changed', 'item-closed',
] as const;
export type TRoleGrantRefusalCode = (typeof ROLE_GRANT_REFUSAL_CODES)[number];

/** The item's resolution when the server refuses the answer. */
export const refusedResolution = (reason: string): string => `refused: ${reason}; nothing was written`;

export const notOwnerSessionReason = (actor: string): string => `the answer came from ${actorWords(actor)}, not your own web or phone session`;

export const EDITED_REASON = 'the question or its record changed after the item opened, so the quoted key and value are not the ones on record';

/** The role moved after the item opened, or the opener may no longer ask for it (G1 at settle; R7 r1 F1). */
export const roleChangedReason = (now: string): string => `the role changed since this item opened (now ${now})`;

/** The item was closed before the server settled the answer (R7 r1 F2, defence in depth). */
export const ITEM_CLOSED_REASON = 'item closed before the settle';

/** The resolution of an open grant at 24 h with no answer. */
export const EXPIRED_RESOLUTION = 'expired; nothing was written';

/**
 * The item's resolution after the write: what changed, the setter, and the read-back as `role show` prints it.
 * `earlier`: this answer's own write was found already done (a step lost to a restart), so this step wrote nothing.
 */
export const grantedResolution = (
  payload: IRoleGrantPayload, answerId: string, version: number | null, readBack: string, earlier = false,
): string => {
  const what = payload.value === null ? `${payload.key} unset` : `${payload.key} set to ${payload.value}`;
  const how = earlier ? 'granted (this answer\'s write, completed after a restart)' : 'by your answer';
  const at = version === null ? '' : `, version ${version}`;
  return `${what} ${how}, setter ${OWNER_ANSWER_ROLE}:${answerId}${at}. Read back: ${readBack}`;
};

export const DECLINED_RESOLUTION = 'No: nothing was written.';
export const NO_YES_RESOLUTION = 'Answered without Yes: nothing was written.';

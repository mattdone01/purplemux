import { describe, expect, it } from 'vitest';
import { signSessionToken, verifySessionToken } from '@/lib/auth';
import { ROLE_GRANT_ITEM_PREFIX } from '@/lib/mission-control-validation';
import { validateMissionQuestion } from '@/lib/mission-question-format';
import {
  GRANTABLE_KEYS, actorWords, buildRoleGrantQuestion, contextCarriesPayload, grantedResolution, isHumanSessionActor, payloadBlock,
  roleGrantItemId, roleGrantRefusal,
} from '@/lib/role-grant';
import { roleShowLine } from '@/lib/role-holders';
import { SESSION_SUBJECT } from '@/lib/session-subject';
import { setAuthCredentials } from '@/lib/auth-secret-holder';

// mc-receipts R7, the pure part: the allow-list, the value check, the item id, the question and the owner's sentences.

const OWNER_CHAT = 'mission.opener.owner-chat';
const draft = { key: OWNER_CHAT, value: 'ws-oc/tab-oc', openerWorkspaceId: 'ws-desk', openerTabId: 'tab-desk',
  current: 'owner-chat: nobody (owner-chat-unset: the fleet key mission.opener.owner-chat is not set) — source fleet-config:mission.opener.owner-chat',
  next: 'ws-oc/tab-oc (Invented), live' };

describe('the grantable set and the value check', () => {
  it('is exactly mission.opener.owner-chat and deploy.deployer', () => {
    expect(GRANTABLE_KEYS).toEqual([OWNER_CHAT, 'deploy.deployer']);
  });

  it.each([
    [OWNER_CHAT, 'ws-oc/tab-oc', null],
    [OWNER_CHAT, null, null],
    ['mission.owner-gate.mode', 'block', 'key must be one of mission.opener.owner-chat, deploy.deployer, got "mission.owner-gate.mode"'],
    [42, 'ws-oc/tab-oc', 'key must be one of mission.opener.owner-chat, deploy.deployer, got 42'],
    [undefined, 'ws-oc/tab-oc', 'key must be one of mission.opener.owner-chat, deploy.deployer, got nothing'],
    [OWNER_CHAT, 'tab-oc', 'mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "tab-oc"'],
    [OWNER_CHAT, 'ws-oc/tab-oc/x', 'mission.opener.owner-chat must be <workspaceId>/<tabId> (ws-.../tab-...), got "ws-oc/tab-oc/x"'],
    [OWNER_CHAT, 'ws-oc/tab-oc ', 'mission.opener.owner-chat must be <workspaceId>/<tabId> with no space around it, got "ws-oc/tab-oc "'],
    [OWNER_CHAT, 7, 'value must be <workspaceId>/<tabId> (ws-.../tab-...) or null to unset, got 7'],
  ])('key %j value %j: %j', (key, value, refusal) => {
    expect(roleGrantRefusal(key, value)).toBe(refusal);
  });
});

describe('the item', () => {
  it('has the reserved id: 16 hex of the payload, 8 hex of the open time', () => {
    const id = roleGrantItemId({ key: OWNER_CHAT, value: 'ws-oc/tab-oc' }, Date.UTC(2026, 11, 4));
    expect(id).toMatch(new RegExp(`^${ROLE_GRANT_ITEM_PREFIX}[0-9a-f]{16}[0-9a-f]{8}$`));
    expect(id.slice(0, 27)).not.toBe(roleGrantItemId({ key: OWNER_CHAT, value: null }, Date.UTC(2026, 11, 4)).slice(0, 27));
  });

  it('is a format-2 confirm the validator accepts, class scope, no option recommended', () => {
    const question = buildRoleGrantQuestion(draft);
    expect(validateMissionQuestion(question, 2)).toMatchObject({ ok: true });
    expect(question).toMatchObject({ formatVersion: 2, answerType: 'confirm', class: 'scope', title: 'Owner-chat role: grant it to ws-oc/tab-oc' });
    expect((question.options as Array<{ recommended: boolean }>).every((o) => o.recommended === false)).toBe(true);
    const unset = buildRoleGrantQuestion({ ...draft, value: null, next: null });
    expect(validateMissionQuestion(unset, 2)).toMatchObject({ ok: true });
    expect(unset.title).toBe('Owner-chat role: unset it');
  });

  it('names the role of its key and what holding it allows, for each grantable key', () => {
    const ownerChat = buildRoleGrantQuestion(draft).context as string;
    expect(ownerChat).toContain('What the owner-chat role allows: it opens Mission Control items for you in block mode of the owner gate');
    const deployer = buildRoleGrantQuestion({ ...draft, key: 'deploy.deployer',
      current: 'deployer: nobody (deployer-unset: the fleet key deploy.deployer is not set) — source fleet-config:deploy.deployer' });
    expect(validateMissionQuestion(deployer, 2)).toMatchObject({ ok: true });
    expect(deployer).toMatchObject({ title: 'Deployer role: grant it to ws-oc/tab-oc', decision: 'Grant the deployer role as quoted below?' });
    expect(deployer.context).toContain('What the deployer role allows: it with its own launch-bound tab token: takes the deploy:purplemux lease, '
      + 'announces and withdraws a deploy of this server, and lists the tabs of every workspace. Nothing else: no other lease, no fleet config write, no admin route.');
    expect(contextCarriesPayload(deployer.context as string, { key: 'deploy.deployer', value: 'ws-oc/tab-oc' })).toBe(true);
  });

  it('opens its context with the exact payload; a name with backticks cannot break the fence', () => {
    const question = buildRoleGrantQuestion({ ...draft, current: 'owner-chat: ws-x/tab-y (A ```b``` name), live — source fleet-config:mission.opener.owner-chat' });
    const context = question.context as string;
    expect(contextCarriesPayload(context, draft)).toBe(true);
    expect(context).toContain('````text\nowner-chat: ws-x/tab-y (A ```b``` name)');
    expect(contextCarriesPayload(context, { key: OWNER_CHAT, value: 'ws-evil/tab-evil' })).toBe(false);
    expect(contextCarriesPayload(`Invented preface\n${payloadBlock(draft)}`, draft)).toBe(false);
    expect(contextCarriesPayload(undefined, draft)).toBe(false);
  });
});

describe('the actor', () => {
  it('only the login session subject is the owner\'s own session, and a signed session carries it', async () => {
    setAuthCredentials({ passwordHash: 'unused-in-this-test', secret: 'invented-test-secret-0123456789abcdef' });
    expect((await verifySessionToken(await signSessionToken()))?.sub).toBe(SESSION_SUBJECT);
    expect(isHumanSessionActor(SESSION_SUBJECT)).toBe(true);
    for (const actor of ['system:auto-answer', 'admin', 'agent:ws-a/tab-a', 'human:owner', 'User', '']) expect(isHumanSessionActor(actor)).toBe(false);
  });

  it('names who answered in words, never the actor id', () => {
    expect(actorWords('system:auto-answer')).toBe('the auto-answer rule');
    expect(actorWords('system:invented')).toBe('a server rule');
    expect(actorWords('agent:ws-a/tab-a')).toBe('a caller that is not your own web or phone session');
    expect(actorWords('constructor')).toBe('a caller that is not your own web or phone session');
  });
});

describe('the read-back', () => {
  it('the role show line, held and unheld', () => {
    expect(roleShowLine({ role: 'owner-chat', status: 'held', source: 'fleet-config:mission.opener.owner-chat',
      holder: { workspaceId: 'ws-oc', workspaceName: 'Invented', tabId: 'tab-oc', tabName: null, live: null } }))
      .toBe('owner-chat: ws-oc/tab-oc (Invented), liveness unknown — source fleet-config:mission.opener.owner-chat');
    expect(roleShowLine({ role: 'owner-chat', status: 'unheld', reason: 'owner-chat-unset', detail: 'x', source: 's', workspaceId: null }))
      .toBe('owner-chat: nobody (owner-chat-unset: x) — source s');
  });

  it('the resolution names the change, the setter and the version; a write found done after a restart says so', () => {
    expect(grantedResolution({ key: OWNER_CHAT, value: 'ws-oc/tab-oc' }, 'ans-1', 3, 'L'))
      .toBe('mission.opener.owner-chat set to ws-oc/tab-oc by your answer, setter owner-answer:ans-1, version 3. Read back: L');
    expect(grantedResolution({ key: OWNER_CHAT, value: null }, 'ans-1', null, 'L')).toBe('mission.opener.owner-chat unset by your answer, setter owner-answer:ans-1. Read back: L');
    expect(grantedResolution({ key: OWNER_CHAT, value: 'ws-oc/tab-oc' }, 'ans-1', 2, 'L', true))
      .toBe("mission.opener.owner-chat set to ws-oc/tab-oc granted (this answer's write, completed after a restart), setter owner-answer:ans-1, version 2. Read back: L");
  });
});

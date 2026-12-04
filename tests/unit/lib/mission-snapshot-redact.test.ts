import { describe, expect, it } from 'vitest';
import { isRedactedKey, redactForService } from '@/lib/mission-snapshot-redact';
import type { IMissionAnswerAuth, IMissionAnswerAuthRecord } from '@/lib/mission-control-store';
import type { ISessionClient } from '@/lib/auth-session-store';

// Token scoping: a service token's Mission Control snapshot carries no sign-in field (the session's jti, device and
// address, from the session audit) and no token, at any depth.

const SIGN_IN = ['jti', 'auth', 'answerAuth', 'missionAnswerAuth', 'mission_answer_auth', 'device', 'deviceId', 'device_id',
  'userAgent', 'user_agent', 'address', 'remoteAddr', 'remote_addr', 'remoteAddress', 'remote_address', 'ip', 'ipAddress', 'ip_address', 'sessionId',
  'session_id', 'authSessionId', 'hmac', 'signature'];
const CREDENTIALS = ['token', 'tokens', 'secret', 'password', 'cookie', 'apiKey', 'api_key', 'tabToken', 'auth_token', 'PMUX_TAB_TOKEN',
  'csrftoken', 'CSRFToken', 'refreshTokens', 'refresh_tokens', 'accessTokens'];
const KEPT = ['inputTokens', 'outputTokens', 'tokenCount', 'id', 'question', 'state', 'answeredBy', 'actorKind', 'tabId', 'workspaceId'];

describe('the keys a service snapshot never carries', () => {
  it.each(SIGN_IN)('removes the sign-in field %s', (key) => expect(isRedactedKey(key)).toBe(true));
  it.each(CREDENTIALS)('removes the credential %s', (key) => expect(isRedactedKey(key)).toBe(true));
  it.each(KEPT)('keeps %s', (key) => expect(isRedactedKey(key)).toBe(false));
});

describe('redactForService', () => {
  it('removes them at every depth of arrays and objects, and keeps every other value as JSON serves it', () => {
    const at = new Date(0);
    const snapshot = {
      items: [{ id: 'i1', question: 'q', at }],
      answers: [{
        id: 'a1', answeredBy: 'human', inputTokens: 3,
        mission_answer_auth: { jti: 'j', device: 'phone', address: '100.64.0.1' },
        actor: { kind: 'human', sessionId: 's', remoteAddress: '1.2.3.4', userAgent: 'ua', tabToken: 't' },
        attachments: [{ id: 'f', url: '/x', token: 'secret' }],
      }],
      binding: { tabId: 'tab-a', sessionId: 'claude-uuid' },
    };
    expect(redactForService(snapshot)).toEqual({
      items: [{ id: 'i1', question: 'q', at: '1970-01-01T00:00:00.000Z' }],
      answers: [{ id: 'a1', answeredBy: 'human', inputTokens: 3, actor: { kind: 'human' }, attachments: [{ id: 'f', url: '/x' }] }],
      binding: { tabId: 'tab-a' },
    });
    expect(snapshot.answers[0].mission_answer_auth.jti).toBe('j');
  });

  it('removes them from a class instance too, whose own fields JSON would write', () => {
    class Answer {
      constructor(readonly id: string, readonly sessionId: string, readonly refreshTokens: string[]) {}
    }
    const answer = new Answer('a1', 's1', ['r']);
    expect(redactForService({ answers: [answer] })).toEqual({ answers: [{ id: 'a1' }] });
    expect(answer.sessionId).toBe('s1');
  });

  it('passes a value that is not an object or an array through', () => {
    expect([null, undefined, 3, 'jti', true].map(redactForService)).toEqual([null, undefined, 3, 'jti', true]);
  });
});

describe('the session audit\'s answer sign-in record', () => {
  // Typed on the audit's interfaces: a field added to any of them fails tsc here until it is classified, and then
  // this test checks the class.
  const auth: Record<keyof IMissionAnswerAuth, string> = { sessionId: 's1', remoteAddr: '100.64.0.9', userAgent: 'ua', device: 'phone' };
  const recordKeys: Record<keyof IMissionAnswerAuthRecord, 'redacted' | 'kept'> = {
    sessionId: 'redacted', remoteAddr: 'redacted', userAgent: 'redacted', device: 'redacted',
    answerId: 'kept', actorKind: 'kept', at: 'kept',
  };
  const clientKeys: Record<keyof ISessionClient, 'redacted' | 'kept'> = { remoteAddr: 'redacted', userAgent: 'redacted', device: 'redacted' };

  it.each(Object.keys(auth))('removes its field %s', (key) => expect(isRedactedKey(key)).toBe(true));
  it.each(Object.entries(recordKeys))('classifies the answer record field %s as %s', (key, kind) =>
    expect(isRedactedKey(key)).toBe(kind === 'redacted'));
  it.each(Object.entries(clientKeys))('classifies the session client field %s as %s', (key, kind) =>
    expect(isRedactedKey(key)).toBe(kind === 'redacted'));

  it('keeps the record\'s answer id, actor kind and time, and nothing of the sign-in', () => {
    const record: IMissionAnswerAuthRecord = { answerId: 'a1', actorKind: 'human', at: 5, ...auth };
    expect(redactForService({ answers: [{ id: 'a1', record }] })).toEqual({ answers: [{ id: 'a1', record: { answerId: 'a1', actorKind: 'human', at: 5 } }] });
  });
});

import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { loginErrorKey } from '@/components/features/login/login-form';
import login from '../../../messages/en/login.json';

const ERROR_KEYS = ['invalidPassword', 'rateLimited', 'refusedLocalSource', 'refusedSource', 'addressUnknown', 'loginFailed'];

describe('the login form error', () => {
  it.each([
    [403, { code: 'local-source' }, 'refusedLocalSource'],
    [403, { code: 'refused-source' }, 'refusedSource'],
    [403, { code: 'address-unknown' }, 'addressUnknown'],
    [429, { code: 'rate-limited' }, 'rateLimited'],
    [401, { code: 'bad-password' }, 'invalidPassword'],
    [401, null, 'invalidPassword'],
    [429, {}, 'rateLimited'],
    [403, { code: 'something-new' }, 'loginFailed'],
    [403, { code: 'constructor' }, 'loginFailed'],
    [403, { code: '__proto__' }, 'loginFailed'],
    [500, 'oops', 'loginFailed'],
  ])('status %s with %j shows %s', (status, body, key) => {
    expect(loginErrorKey(status, body)).toBe(key);
  });

  it('names both remedies for a sign-in from this host', () => {
    expect(login.refusedLocalSource).toContain('another device');
    expect(login.refusedLocalSource).toContain('"loginRefuseLocal": false');
    expect(login.refusedLocalSource).toContain('~/.purplemux/config.json');
  });

  it('has every error sentence in every locale, each naming the config key for a local refusal, never a raw code', () => {
    const root = path.resolve(__dirname, '../../../messages');
    for (const locale of fs.readdirSync(root)) {
      const strings = JSON.parse(fs.readFileSync(path.join(root, locale, 'login.json'), 'utf8')) as Record<string, string>;
      for (const key of ERROR_KEYS) {
        expect(strings[key], `${locale}.${key}`).toBeTruthy();
        expect(strings[key], `${locale}.${key}`).not.toMatch(/local-source|refused-source|address-unknown|rate-limited/);
      }
      expect(strings.refusedLocalSource, locale).toContain('"loginRefuseLocal": false');
      expect(strings.refusedLocalSource, locale).toContain('~/.purplemux/config.json');
    }
  });

  it('the form shows the mapped sentence, never the served text', () => {
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/components/features/login/login-form.tsx'), 'utf8');
    expect(source).toContain('setError(t(loginErrorKey(res.status, data)))');
    expect(source).not.toMatch(/data\?\.error/);
  });
});

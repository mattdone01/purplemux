import fs from 'node:fs';
import path from 'node:path';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { describe, expect, it, vi } from 'vitest';
import nextConfig from '../../../next.config';
import { config } from '@/proxy';

const stores = vi.hoisted(() => ({ getWorkspaces: vi.fn(), createWorkspace: vi.fn() }));
vi.mock('@/lib/workspace-store', () => stores);

// The proxy's matcher through Next's own helper and the app's own config: with `i18n`, Next adds the locale to the path
// before it matches, so each URL here carries one, as the server's does.
const PAGES = path.resolve(__dirname, '../../../src/pages');
const PUBLIC = path.resolve(__dirname, '../../../public');
const EXTENSIONS = ['svg', 'png', 'ico', 'jpg', 'jpeg', 'webp', 'webmanifest', 'ttf', 'woff', 'woff2'];
const LOCALES = nextConfig.i18n!.locales as string[];

/** The root page is `/<locale>`, with no trailing slash, as Next gives it to the matcher. */
const matches = (pathname: string, locale = 'en'): boolean =>
  unstable_doesMiddlewareMatch({ config, nextConfig, url: `http://localhost/${locale}${pathname === '/' ? '' : pathname}` });

const filesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => path.relative(dir, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
    .sort();

/** `stats.tsx` is the route `/stats`; an index file is its folder's route. */
const routeOf = (file: string): string => `/${file.replace(/\.tsx?$/, '').replace(/(^|\/)index$/, '')}`.replace(/(.)\/$/, '$1');
/** The route with `value` in each dynamic part, and below a catch-all part. */
const urlOf = (route: string, value: string): string =>
  route.replace(/\[\.\.\.[^\]]+\]/g, `a/${value}`).replace(/\[[^\]]+\]/g, value);

const API_ROUTES = filesUnder(path.join(PAGES, 'api')).map((file) => `/api${routeOf(file)}`);

/** The API routes the proxy leaves to their own checks: a new route under one of the matcher's prefixes fails here. */
const OWN_CHECKS = [
  '/api/auth/login', '/api/auth/logout', '/api/auth/preflight', '/api/auth/sessions', '/api/auth/sessions/revoke', '/api/auth/setup',
  '/api/health', '/api/manifest', '/api/status/hook', '/api/status/statusline',
];
const hasOwnCheck = (route: string): boolean => OWN_CHECKS.includes(route) || route.startsWith('/api/cli/');
// Each handler under api/cli/ refuses a call with no token: tests/unit/api/cli-routes-refuse-no-token.test.ts.

/** The pages outside the matcher: the sign-in page, and the root page, which checks the session itself (below). */
const PAGES_OUTSIDE = ['/', '/login'];

describe('the proxy matcher', () => {
  it('covers every API route, whatever extension a dynamic part ends in, except the routes with their own checks', () => {
    expect(API_ROUTES.length).toBeGreaterThan(100);
    expect(OWN_CHECKS.filter((route) => !API_ROUTES.includes(route))).toEqual([]);
    const wrong: string[] = [];
    for (const route of API_ROUTES) {
      for (const value of ['x', ...EXTENSIONS.flatMap((ext) => [`x.${ext}`, `x.${ext}.x`, `x.${ext.toUpperCase()}`])]) {
        const url = urlOf(route, value);
        if (matches(url) === hasOwnCheck(route)) wrong.push(`${url} ${hasOwnCheck(route) ? 'covered' : 'not covered'}`);
      }
    }
    expect([...new Set(wrong)]).toEqual([]);
  });

  it.each(LOCALES)('reads the same paths under the locale %s', (locale) => {
    expect(matches('/api/a/b/x.png', locale)).toBe(true);
    expect(matches('/avatars/avatar0.png', locale)).toBe(false);
  });

  it('leaves the static files of public/ outside, the ones of the sign-in page included', () => {
    const files = filesUnder(PUBLIC);
    const served = files.filter((file) => EXTENSIONS.some((ext) => file.endsWith(`.${ext}`)) || file.startsWith('fonts/'));
    expect(served).toEqual(expect.arrayContaining(['apple-touch-icon.png', 'avatars/avatar0.png', 'favicon.ico']));
    expect(served.filter((file) => matches(`/${file}`))).toEqual([]);
    // As before: a file with another extension goes through the proxy.
    expect(files.filter((file) => !served.includes(file))).toEqual(['browserconfig.xml', 'sw.js']);
    expect(['/sw.js', '/browserconfig.xml'].every((file) => matches(file))).toBe(true);
  });

  it('covers every page except the sign-in page, and no extension in a path takes one out', () => {
    const pages = filesUnder(PAGES).filter((file) => !file.startsWith('api/') && !file.startsWith('_')).map(routeOf);
    expect(pages).toEqual(expect.arrayContaining(['/', '/stats']));
    expect(pages.filter((page) => !matches(page))).toEqual(PAGES_OUTSIDE);
    for (const pathname of ['/stats.png/x', '/stats/x.png', '/x.pngx', '/x.png.json', '/a%2Fx.png', '/%61pi/x.png']) {
      expect(matches(pathname), pathname).toBe(true);
    }
  });

  it.each(LOCALES)('leaves the root page under the locale %s to its own check', (locale) => {
    expect(matches('/', locale)).toBe(false);
  });

  it('the root page sends a caller with no session to the sign-in page, and reads nothing', async () => {
    const { getServerSideProps } = await import('@/pages/index');
    const { SESSION_COOKIE } = await import('@/lib/auth');
    for (const cookies of [{}, { [SESSION_COOKIE]: 'x' }]) {
      const context = { req: { cookies, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, resolvedUrl: '/', query: {} };
      const result = await getServerSideProps(context as unknown as Parameters<typeof getServerSideProps>[0]);
      expect(result, JSON.stringify(cookies)).toEqual({ redirect: { destination: '/login', permanent: false } });
    }
    expect(stores.getWorkspaces).not.toHaveBeenCalled();
    expect(stores.createWorkspace).not.toHaveBeenCalled();
  });

  it('leaves the install socket to the server', () => {
    expect(matches('/api/install')).toBe(false);
  });
});

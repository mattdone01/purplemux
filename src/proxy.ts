import { NextRequest, NextResponse } from 'next/server';
import { verifySessionToken, renewSessionToken, buildCookieHeader, SESSION_COOKIE } from '@/lib/auth';
import { getAuthSessionStore } from '@/lib/auth-session-store';
import { verifyTokenValue } from '@/lib/cli-token';
import { sessionClientFrom } from '@/lib/session-client';

export const proxy = async (request: NextRequest) => {
  const { forged, ...client } = sessionClientFrom((name) => request.headers.get(name));
  if (forged) getAuthSessionStore().record('client-header-dropped', { client, detail: request.nextUrl.pathname });

  const cliToken = request.headers.get('x-pmux-token');
  const machineLaunch = /^\/api\/(?:codex\/launch-(?:command|args|submit|confirm)|claude\/launch-command)$/.test(request.nextUrl.pathname);
  // Browser-only writes: a CLI token never makes them. `/api/config` holds the sign-in password (token scoping).
  const uiMutation = !['GET', 'HEAD', 'OPTIONS'].includes(request.method)
    && /^\/api\/(?:layout(?:\/|$)|workspace(?:\/|$)|config$|tabs\/[^/]+\/send$|tmux\/(?:send-input|reset|recover-unknown)$|status\/agent-launch$)/.test(request.nextUrl.pathname);
  if (cliToken && (machineLaunch || (!uiMutation && verifyTokenValue(cliToken)))) {
    return NextResponse.next();
  }

  const token = request.cookies.get(SESSION_COOKIE)?.value;
  const payload = token ? await verifySessionToken(token, client) : null;
  if (!payload) {
    if (cliToken && !uiMutation) {
      getAuthSessionStore().record('token-rejected', { client, detail: request.nextUrl.pathname });
    }
    // No Set-Cookie here: the phone app signs in again by itself after a 401 that does not clear its cookie.
    if (request.nextUrl.pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    return NextResponse.redirect(new URL('/login', request.url));
  }

  const response = NextResponse.next();
  const fresh = typeof payload.jti === 'string' ? await renewSessionToken({ ...payload, jti: payload.jti }, client) : null;
  if (fresh) {
    const secure = request.nextUrl.protocol === 'https:';
    response.headers.set('Set-Cookie', buildCookieHeader(fresh, secure));
  }
  return response;
};

// Outside the proxy: the sign-in page, the API routes with their own checks, Next's own files, and the static files of
// public/: a listed extension that ends the path, at the top or in avatars/ or splash/ (fonts/ is named whole). So a path
// under /api is matched whatever it ends in. tests/unit/api/static-matcher.test.ts reads every route and public file.
export const config = {
  matcher: [
    '/((?!login|api/auth|api/install|api/cli/|api/status/hook|api/status/statusline|api/health|api/manifest|_next|favicon\\.ico|fonts|(?:avatars/|splash/)?[\\w-]+\\.(?:svg|png|ico|jpg|jpeg|webp|webmanifest|ttf|woff|woff2)$).*)',
  ],
};

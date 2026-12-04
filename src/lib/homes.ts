import fs from 'fs';
import os from 'os';
import path from 'path';

// The two homes of service-user mode (S5, design §2.4). The server's home holds its secrets and stores: tokens, keys,
// grants, the SQLite stores, logs, every server JSON. The agent home holds what the agents read and write: the hook
// scripts and `hooks.json`, `port`, the spools, the workspace prompts, `claude-home` and `grok-home`, uploads, the
// one-time tab env files, and the agents' own `~/.claude`, `~/.codex`, `~/.grok` and `~/.aws`.
//
// With `PMUX_AGENT_USER` unset (a single-user install) both are `os.homedir()`, as before. Set, the server runs as its
// own user, so `os.homedir()` is the server's home, and the agent home is the home of PMUX_AGENT_USER in /etc/passwd.
// Each module names the home it means; no module calls `os.homedir()` itself (tests/unit/lib/homes-sites.test.ts).
// A module joins its path from the home with a literal first part, `path.join(serverHome(), '.purplemux', ...)`, as it
// did from `os.homedir()`. Next's build tracer cannot see through the call, so a join such as `<unknown>/stats`
// would match project folders and copy them into .next/standalone; `<unknown>/.purplemux/stats` matches nothing.

const AGENT_USER_ENV = 'PMUX_AGENT_USER';

/** The one reader of PMUX_AGENT_USER: the trimmed value, or undefined when it is unset or blank (S5e r1 F6). */
export const agentUser = (env: Readonly<Record<string, string | undefined>> = process.env): string | undefined => env[AGENT_USER_ENV]?.trim() || undefined;

/** `inner` is `outer` or lies below it, by whole path parts (`/home/ab` is not inside `/home/a`). */
export const isInsideOrSame = (outer: string, inner: string): boolean =>
  inner === outer || inner.startsWith(outer.endsWith(path.sep) ? outer : outer + path.sep);

/** PMUX_AGENT_USER names no usable home: the server refuses to choose one. */
export class AgentHomeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHomeError';
  }
}

/**
 * The home of `user` (a name, or a uid in digits) in passwd text, or null: no line names it, or the home is not a
 * normalized absolute path, or it is `/`.
 */
export const homeInPasswd = (user: string, passwd: string): string | null => {
  const field = /^\d+$/.test(user) ? 2 : 0;
  for (const line of passwd.split('\n')) {
    const fields = line.split(':');
    if (fields.length < 7 || fields[field] !== user) continue;
    const home = fields[5];
    return path.resolve(/* turbopackIgnore: true */ home) === home && home !== path.sep ? home : null;
  }
  return null;
};

/**
 * The agent home for `user` when the server's home is `server`; throws an AgentHomeError rather than guess. The two
 * homes are compared on real paths (`real`), and neither may be inside the other (S5e r1 F4).
 */
export const resolveAgentHome = (user: string, server: string, passwd: string, real: (p: string) => string = (p) => p): string => {
  const home = homeInPasswd(user, passwd);
  if (home === null) throw new AgentHomeError(`${AGENT_USER_ENV}=${user} names no user with a home on this host`);
  const agentReal = real(home);
  const serverReal = real(path.resolve(/* turbopackIgnore: true */ server));
  if (isInsideOrSame(serverReal, agentReal) || isInsideOrSame(agentReal, serverReal)) {
    throw new AgentHomeError(`${AGENT_USER_ENV}=${user}: the agent home must differ from the server home, and neither may hold the other`);
  }
  return home;
};

/** The real path of `p`, or `p` itself when it does not exist yet. */
export const realOrSelf = (p: string): string => {
  try {
    return fs.realpathSync(/* turbopackIgnore: true */ p);
  } catch {
    return p;
  }
};

/**
 * The server's own home, normalized: a HOME with a trailing slash or a `.` part is the same folder, and a read rule
 * that names it must pass the agent tail grammar (S5c-4: tail-grammar.ts takes only normalized absolute paths).
 */
export const serverHome = (): string => path.resolve(/* turbopackIgnore: true */ os.homedir());

const cache: { key?: string; home?: string } = {};

/** The agents' home: the server's home with PMUX_AGENT_USER unset; else that user's home, read once per user. */
export const agentHome = (): string => {
  const user = agentUser();
  const server = serverHome();
  if (!user) return server;
  const key = `${user}\0${server}`;
  if (cache.key !== key || cache.home === undefined) {
    let passwd: string;
    try {
      passwd = fs.readFileSync('/etc/passwd', 'utf-8');
    } catch (error) {
      throw new AgentHomeError(`${AGENT_USER_ENV}=${user}: /etc/passwd cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    cache.home = resolveAgentHome(user, server, passwd, realOrSelf);
    cache.key = key;
  }
  return cache.home;
};

/** The server's state: secrets and stores. A path a request gives for the server to read never lies in it. */
export const serverStateDir = (): string => path.join(serverHome(), '.purplemux');

import { readFileSync } from 'fs';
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

/** The agent home for `user` when the server's home is `server`; throws an AgentHomeError rather than guess. */
export const resolveAgentHome = (user: string, server: string, passwd: string): string => {
  const home = homeInPasswd(user, passwd);
  if (home === null) throw new AgentHomeError(`${AGENT_USER_ENV}=${user} names no user with a home on this host`);
  if (home === path.resolve(/* turbopackIgnore: true */ server)) {
    throw new AgentHomeError(`${AGENT_USER_ENV}=${user} has the server's own home ${home}: its secrets would be the agents'`);
  }
  return home;
};

/** The server's own home. */
export const serverHome = (): string => os.homedir();

const cache: { key?: string; home?: string } = {};

/** The agents' home: the server's home with PMUX_AGENT_USER unset; else that user's home, read once per user. */
export const agentHome = (): string => {
  const user = process.env[AGENT_USER_ENV]?.trim();
  const server = serverHome();
  if (!user) return server;
  const key = `${user}\0${server}`;
  if (cache.key !== key || cache.home === undefined) {
    let passwd: string;
    try {
      passwd = readFileSync('/etc/passwd', 'utf-8');
    } catch (error) {
      throw new AgentHomeError(`${AGENT_USER_ENV}=${user}: /etc/passwd cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`);
    }
    cache.home = resolveAgentHome(user, server, passwd);
    cache.key = key;
  }
  return cache.home;
};

/** The server's state: secrets and stores. A path a request gives for the server to read never lies in it. */
export const serverStateDir = (): string => path.join(serverHome(), '.purplemux');

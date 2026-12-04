import { authPasswordHash, authSessionSecret } from '@/lib/auth-secret-holder';

// Keep credentials out of child environments (S2 hardening). Every child process the server starts, tmux included,
// gets `childEnv(...)`: the environment it was given (or this process's own) without any credential. A tmux server
// copies the environment of the client that starts it into its global environment, so that environment holds none.

/** The names of purplemux credentials an environment may carry. A tab's token reaches its pane through a one-time file. */
export const CREDENTIAL_ENV_NAMES = ['NEXTAUTH_SECRET', 'AUTH_PASSWORD', 'INIT_PASSWORD', 'PMUX_TOKEN', 'PMUX_TAB_TOKEN'] as const;

const NAMES: ReadonlySet<string> = new Set(CREDENTIAL_ENV_NAMES);

/** The values this server holds as credentials now: a variable that carries one is dropped, whatever its name. */
const heldValues = (): Set<string> => {
  const cli = (globalThis as unknown as { __ptCliToken?: string }).__ptCliToken;
  return new Set([authSessionSecret(), authPasswordHash(), cli].filter((v): v is string => typeof v === 'string' && v.length > 0));
};

/**
 * A copy of `env` (default: this process's) without a credential name, and without a variable whose value holds a
 * held credential value anywhere in it (S2 r1 F2: a value can carry another environment as text).
 */
export const childEnv = (env: Readonly<Record<string, string | undefined>> = process.env): NodeJS.ProcessEnv => {
  const values = heldValues();
  const out: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    if (NAMES.has(key) || (value !== undefined && [...values].some((held) => value.includes(held)))) continue;
    out[key] = value;
  }
  return out as NodeJS.ProcessEnv;
};

/** Drop every credential name from this process's own environment (server start, after the credentials are read). */
export const scrubProcessEnv = (): string[] => {
  const removed: string[] = [];
  for (const key of CREDENTIAL_ENV_NAMES) {
    if (key in process.env) {
      delete process.env[key];
      removed.push(key);
    }
  }
  return removed;
};

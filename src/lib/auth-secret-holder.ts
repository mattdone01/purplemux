// The web login's password hash and session key, held in this process's memory only (S2 hardening). They are never
// put in `process.env`: an environment is inherited by every child process and by tmux's global environment. The holder sits on `globalThis` so that the custom server, the request proxy and the
// API routes, which Next may load as separate module instances, read one value.

interface IAuthHeld {
  passwordHash: string | null;
  secret: string | null;
  /** First-run mode: the password came from INIT_PASSWORD and setup has not run yet. */
  init: boolean;
}

const g = globalThis as unknown as { __ptAuthCredentials?: IAuthHeld };

const held = (): IAuthHeld => g.__ptAuthCredentials ?? { passwordHash: null, secret: null, init: false };

/** Set both credentials (server start, setup, a password change). `init` defaults to false. */
export const setAuthCredentials = (input: { passwordHash: string; secret: string; init?: boolean }): void => {
  g.__ptAuthCredentials = { passwordHash: input.passwordHash, secret: input.secret, init: input.init ?? false };
};

/** The stored password hash, or null before any password is set. */
export const authPasswordHash = (): string | null => held().passwordHash;

/** The session signing key, or null before any is set (then no session signs or verifies). */
export const authSessionSecret = (): string | null => held().secret;

export const isAuthInitMode = (): boolean => held().init;

/** Forget both (tests). */
export const clearAuthCredentials = (): void => {
  delete g.__ptAuthCredentials;
};

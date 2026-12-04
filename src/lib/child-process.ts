import * as cp from 'child_process';
import { promisify } from 'util';
import { childEnv } from '@/lib/child-env';

// The one way the server starts a child process (S2 hardening). Each function is the `child_process` one with the
// options' `env` replaced by `childEnv(env)`: the given environment, or this process's, without a credential. A test
// (tests/unit/lib/child-process-sites.test.ts) fails when any other module imports `child_process` itself.

const withChildEnv = (options: unknown): Record<string, unknown> => {
  const given = (options ?? {}) as Record<string, unknown>;
  return { ...given, env: childEnv((given.env as NodeJS.ProcessEnv | undefined) ?? process.env) };
};

const isOptions = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The arguments with the options object in its place: `(file, [args], [options], [callback])`. The options are the
 * first plain object after the file; with none, a new one goes before the callback (or at the end), after the args.
 */
export const injectChildEnv = (args: readonly unknown[]): unknown[] => {
  const out = [...args];
  for (let i = 1; i < out.length; i += 1) {
    const value = out[i];
    if (isOptions(value)) {
      out[i] = withChildEnv(value);
      return out;
    }
    if (typeof value === 'function') {
      out.splice(i, 0, withChildEnv(undefined));
      return out;
    }
    if (value === undefined || value === null) {
      if (Array.isArray(out[i + 1]) || isOptions(out[i + 1])) continue;
      out[i] = withChildEnv(undefined);
      return out;
    }
  }
  out.push(withChildEnv(undefined));
  return out;
};

const execFileImpl = (...args: unknown[]): cp.ChildProcess =>
  (cp.execFile as unknown as (...a: unknown[]) => cp.ChildProcess)(...injectChildEnv(args));

// Promisified at the call, not at load: `promisify(cp.execFile)` keeps Node's `{ stdout, stderr }` result.
Object.defineProperty(execFileImpl, promisify.custom, {
  value: (...args: unknown[]) => (promisify(cp.execFile) as unknown as (...a: unknown[]) => Promise<unknown>)(...injectChildEnv(args)),
});

export const execFile = execFileImpl as unknown as typeof cp.execFile;

export const spawn = ((...args: unknown[]) =>
  (cp.spawn as unknown as (...a: unknown[]) => cp.ChildProcess)(...injectChildEnv(args))) as unknown as typeof cp.spawn;

export type { ChildProcess, ExecFileException, ExecFileOptions, SpawnOptions } from 'child_process';

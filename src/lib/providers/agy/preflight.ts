import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { getShellPath } from '@/lib/preflight';
import { createLogger } from '@/lib/logger';
import { agentPresence } from '@/lib/path-validation';
import { parseSemanticVersion } from '@/lib/process-utils';
import { AGY_AUTH_TOKEN_PATHS, AGY_LOCAL_BIN_DIR, AGY_LOCAL_BIN_PATH } from '@/lib/providers/agy/paths';
import type { IAgyStatus } from '@/types/preflight';

const execFile = promisify(execFileCb);
const CMD_TIMEOUT = 5000;
const TTL_MS = 60_000;

const log = createLogger('agy-preflight');

export { AGY_LOCAL_BIN_DIR, AGY_LOCAL_BIN_PATH };

const g = globalThis as unknown as {
  __ptAgyPreflight?: { result: IAgyStatus; checkedAt: number };
};

export const withAgyBin = (shellPath: string): string =>
  [AGY_LOCAL_BIN_DIR, ...shellPath.split(':').filter((dir) => dir !== AGY_LOCAL_BIN_DIR)].join(':');

const probe = async (): Promise<IAgyStatus> => {
  const env = { PATH: withAgyBin(await getShellPath()) };

  let version: string | null = null;
  try {
    const { stdout } = await execFile('agy', ['--version'], { timeout: CMD_TIMEOUT, env });
    version = parseSemanticVersion(stdout);
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : err }, 'agy --version failed');
    return { installed: false, version: null, binaryPath: null };
  }

  let binaryPath: string | null = null;
  try {
    const { stdout } = await execFile('which', ['agy'], { timeout: CMD_TIMEOUT, env });
    binaryPath = stdout.trim() || null;
  } catch {
    binaryPath = null;
  }

  return { installed: true, version, binaryPath };
};

export const runAgyPreflight = async (force = false): Promise<IAgyStatus> => {
  if (!force && g.__ptAgyPreflight && Date.now() - g.__ptAgyPreflight.checkedAt < TTL_MS) {
    return g.__ptAgyPreflight.result;
  }
  const result = await probe();
  g.__ptAgyPreflight = { result, checkedAt: Date.now() };
  return result;
};

export const invalidateAgyPreflight = (): void => {
  g.__ptAgyPreflight = undefined;
};

/** A stored token under any name agy writes is a login; an unreadable one is unknown unless another name is present. */
export const checkAgyLogin = async (
  authPaths: readonly string[] = AGY_AUTH_TOKEN_PATHS,
): Promise<boolean | { code: string }> => {
  if (process.env.GEMINI_API_KEY) return true;
  const results = await Promise.all(authPaths.map((authPath) => agentPresence(authPath)));
  if (results.some((result) => result === true)) return true;
  return results.find((result): result is { code: string } => typeof result === 'object') ?? false;
};

/**
 * agy keeps its token in a file only when it believes it runs over SSH; otherwise it asks the OS keyring, which a
 * headless host lacks, and reports a signed-out user. A tmux pane carries no SSH variables, so when the login is the
 * file kind the launch names an SSH connection for agy alone.
 */
export const agyNeedsFileTokenStorage = async (
  unifiedTokenPath: string = AGY_AUTH_TOKEN_PATHS[0],
): Promise<boolean> => {
  if (process.env.SSH_CONNECTION) return false;
  return (await agentPresence(unifiedTokenPath)) === true;
};

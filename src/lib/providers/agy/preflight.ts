import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { getShellPath } from '@/lib/preflight';
import { createLogger } from '@/lib/logger';
import { agentPresence } from '@/lib/path-validation';
import { parseSemanticVersion } from '@/lib/process-utils';
import { AGY_AUTH_TOKEN_PATH, AGY_LOCAL_BIN_DIR, AGY_LOCAL_BIN_PATH } from '@/lib/providers/agy/paths';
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

export const checkAgyLogin = async (authPath: string = AGY_AUTH_TOKEN_PATH): Promise<boolean | { code: string }> => {
  if (process.env.GEMINI_API_KEY) return true;
  return agentPresence(authPath);
};

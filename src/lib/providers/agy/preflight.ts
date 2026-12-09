import { execFile as execFileCb } from 'child_process';
import fs from 'fs/promises';
import { promisify } from 'util';
import { createLogger } from '@/lib/logger';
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

const withAgyBin = (shellPath: string): string =>
  shellPath.split(':').includes(AGY_LOCAL_BIN_DIR) ? shellPath : `${AGY_LOCAL_BIN_DIR}:${shellPath}`;

const exists = async (target: string): Promise<boolean> =>
  fs.access(target).then(() => true).catch(() => false);

const probe = async (): Promise<IAgyStatus> => {
  const { getShellPath } = await import('@/lib/preflight');
  const env = { ...process.env, PATH: withAgyBin(await getShellPath()) };

  let version: string | null = null;
  try {
    const { stdout } = await execFile('agy', ['--version'], { timeout: CMD_TIMEOUT, env });
    version = parseSemanticVersion(stdout);
  } catch (err) {
    log.debug({ err: err instanceof Error ? err.message : err }, 'agy --version failed');
    return { installed: false, version: null, binaryPath: null };
  }

  if (await exists(AGY_LOCAL_BIN_PATH)) return { installed: true, version, binaryPath: AGY_LOCAL_BIN_PATH };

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

export const checkAgyLogin = async (authPath: string = AGY_AUTH_TOKEN_PATH): Promise<boolean> => {
  if (process.env.GEMINI_API_KEY) return true;
  return exists(authPath);
};

import fs from 'fs/promises';
import path from 'path';
import crypto from 'crypto';
import { broadcastSync } from '@/lib/sync-server';
import { createLogger } from '@/lib/logger';
import type { TNetworkAccess } from '@/lib/network-access';
import type { TEditorPreset } from '@/lib/editor-url';
import type { TToastPosition } from '@/lib/toast-position';
import { serverHome } from '@/lib/homes';

export type TAgentProvider = 'claude' | 'codex';
export type TGitAskProvider = TAgentProvider;
export type TNoteSummaryProvider = TAgentProvider;

const log = createLogger('config');

export interface IOperatorAccount {
  username: string;
  passwordHash: string;
}

export interface IConfigData {
  authPassword?: string;
  authSecret?: string;
  operators?: IOperatorAccount[];
  appTheme?: string;
  terminalTheme?: { light: string; dark: string };
  customCSS?: string;
  dangerouslySkipPermissions?: boolean;
  claudeShowTerminal?: boolean;
  gitAskProvider?: TGitAskProvider;
  noteSummaryProvider?: TNoteSummaryProvider;
  editorUrl?: string;
  editorPreset?: TEditorPreset;
  notificationsEnabled?: boolean;
  // Default true (ALERTS_ORCHESTRATOR_ONLY_DEFAULT in lib/alert-policy.ts): only
  // the orchestrator tab of an orchestrated workspace raises an alert.
  alertsOrchestratorOnly?: boolean;
  toastOnCompleteEnabled?: boolean;
  toastDuration?: number;
  toastPositionDesktop?: TToastPosition;
  toastPositionMobile?: TToastPosition;
  locale?: string;
  fontSize?: string;
  lineHeight?: string;
  lineHeightCustom?: number;
  terminalKeyBar?: 'auto' | 'always' | 'never';
  systemResourcesEnabled?: boolean;
  /**
   * A shell command printing the host-signal JSON (architecture "Host-signal JSON"), run every 5 min
   * with a 10 s timeout for the Mission Control coordination panel (story 20). Unset = not configured.
   */
  hostSignalCommand?: string;
  /**
   * Addresses and CIDR ranges of other hosts a password sign-in is refused from. Set in config.json
   * only; the config route never writes it. Unset or empty = no other host is refused.
   */
  loginRefusedSources?: string[];
  /**
   * `false` turns off the refusal of a password sign-in from this host itself (loopback, its own addresses, its bridge
   * subnets), for a single-user machine that serves the network and signs in from its own browser. Set in config.json
   * only. Unset = on. The refusal is always off while the server listens on loopback alone.
   */
  loginRefuseLocal?: boolean;
  networkAccess?: TNetworkAccess;
  updatedAt: string;
}

const BASE_DIR = path.join(serverHome(), '.purplemux');
const CONFIG_FILE = path.join(BASE_DIR, 'config.json');

const g = globalThis as unknown as {
  __ptConfigLock?: Promise<void>;
  __ptConfigContentCache?: string;
};
if (!g.__ptConfigLock) g.__ptConfigLock = Promise.resolve();

const withLock = async <T>(fn: () => Promise<T>): Promise<T> => {
  let release: () => void;
  const next = new Promise<void>((r) => {
    release = r;
  });
  const prev = g.__ptConfigLock!;
  g.__ptConfigLock = next;
  await prev;
  try {
    return await fn();
  } finally {
    release!();
  }
};

const emptyConfig = (): IConfigData => ({
  updatedAt: new Date().toISOString(),
});

/**
 * The config a browser may see: never the password hash, the session secret or
 * the host-signal command (story 20: it may carry a path or an argument not meant
 * for the page). The one helper for every place that serves config to a client.
 */
export const clientSafeConfig = (config: IConfigData): {
  safe: Omit<IConfigData, 'authPassword' | 'authSecret' | 'hostSignalCommand' | 'loginRefusedSources' | 'loginRefuseLocal' | 'operators'>;
  hasAuthPassword: boolean;
  operatorUsernames: string[];
} => {
  const {
    authPassword, authSecret: _authSecret, hostSignalCommand: _hostSignalCommand, loginRefusedSources: _loginRefusedSources,
    loginRefuseLocal: _loginRefuseLocal, operators,
    ...safe
  } = config;
  const operatorUsernames = (operators ?? [])
    .map((o) => (typeof o?.username === 'string' ? o.username.trim() : ''))
    .filter(Boolean);
  return { safe, hasAuthPassword: !!authPassword, operatorUsernames };
};

export const readConfig = async (): Promise<IConfigData | null> => {
  try {
    const raw = await fs.readFile(CONFIG_FILE, 'utf-8');
    return JSON.parse(raw) as IConfigData;
  } catch {
    return null;
  }
};

export const writeConfig = async (data: IConfigData): Promise<void> => {
  const { updatedAt: _, ...rest } = data;
  const contentKey = JSON.stringify(rest);
  if (g.__ptConfigContentCache === contentKey) return;

  data.updatedAt = new Date().toISOString();
  const tmpFile = CONFIG_FILE + '.tmp';
  try {
    await fs.writeFile(tmpFile, JSON.stringify(data, null, 2), { mode: 0o600 });
    await fs.rename(tmpFile, CONFIG_FILE);
  } catch (err) {
    await fs.unlink(tmpFile).catch(() => {});
    throw err;
  }

  g.__ptConfigContentCache = contentKey;
  broadcastSync({ type: 'config' });
};

const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_LEN = 16;
const SCRYPT_PREFIX = 'scrypt:';

export const MIN_PASSWORD_LENGTH = 4;

export const isHashedPassword = (value: string | undefined | null): boolean =>
  typeof value === 'string' && value.startsWith(SCRYPT_PREFIX);

export const hashPassword = async (plain: string): Promise<string> => {
  const salt = crypto.randomBytes(SCRYPT_SALT_LEN);
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(plain, salt, SCRYPT_KEYLEN, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return `${SCRYPT_PREFIX}${salt.toString('hex')}:${derived.toString('hex')}`;
};

export const verifyPassword = async (plain: string, stored: string): Promise<boolean> => {
  if (!isHashedPassword(stored)) return false;
  const [, saltHex, hashHex] = stored.split(':');
  const salt = Buffer.from(saltHex, 'hex');
  const expected = Buffer.from(hashHex, 'hex');
  const derived = await new Promise<Buffer>((resolve, reject) => {
    crypto.scrypt(plain, salt, expected.length, (err, key) => {
      if (err) reject(err);
      else resolve(key);
    });
  });
  return crypto.timingSafeEqual(derived, expected);
};

export const getConfig = async (): Promise<IConfigData> => {
  const data = await readConfig();
  return data ?? emptyConfig();
};

export const updateConfig = async (updates: Partial<Omit<IConfigData, 'updatedAt'>>): Promise<void> =>
  withLock(async () => {
    const data = (await readConfig()) ?? emptyConfig();
    Object.assign(data, updates);
    await writeConfig(data);
  });

export const needsSetup = async (): Promise<boolean> => {
  const data = await readConfig();
  return !isHashedPassword(data?.authPassword);
};

export const initConfigStore = async (): Promise<void> => {
  await fs.mkdir(BASE_DIR, { recursive: true });

  const existing = await readConfig();
  if (existing) {
    log.debug('config.json loaded');
    return;
  }

  await writeConfig(emptyConfig());
  log.info('Initial config.json created (onboarding required)');
};

export const getDangerouslySkipPermissions = async (): Promise<boolean> => {
  const data = await readConfig();
  return data?.dangerouslySkipPermissions ?? false;
};

export const generateSecret = (): string =>
  crypto.randomBytes(32).toString('hex');

import {
  readConfig,
  updateConfig,
  hashPassword,
  generateSecret,
  isHashedPassword,
  MIN_PASSWORD_LENGTH,
} from '@/lib/config-store';
import { setAuthCredentials } from '@/lib/auth-secret-holder';
import { createLogger } from '@/lib/logger';

const log = createLogger('auth-credentials');

interface IAuthCredentials {
  password: string;
  secret: string;
  init: boolean;
}

const consumeInitPasswordEnv = (): string | null => {
  const value = process.env.INIT_PASSWORD;
  if (!value) return null;
  if (value.length < MIN_PASSWORD_LENGTH) {
    log.warn(`INIT_PASSWORD ignored: must be at least ${MIN_PASSWORD_LENGTH} characters`);
    delete process.env.INIT_PASSWORD;
    return null;
  }
  return value;
};

/**
 * Read the login credentials at server start into the in-memory holder (`auth-secret-holder.ts`), and return them.
 * INIT_PASSWORD is read once and removed from the environment in every case; first-run mode is the holder's `init`.
 */
export const initAuthCredentials = async (): Promise<IAuthCredentials | null> => {
  const config = await readConfig();

  if (isHashedPassword(config?.authPassword) && config?.authSecret) {
    delete process.env.INIT_PASSWORD;
    setAuthCredentials({ passwordHash: config.authPassword!, secret: config.authSecret });
    return { password: config.authPassword!, secret: config.authSecret, init: false };
  }

  const initPassword = consumeInitPasswordEnv();
  delete process.env.INIT_PASSWORD;
  if (!initPassword) return null;

  const hashed = await hashPassword(initPassword);
  const secret = config?.authSecret ?? generateSecret();

  if (!config?.authSecret) {
    await updateConfig({ authSecret: secret });
  }

  setAuthCredentials({ passwordHash: hashed, secret, init: true });
  return { password: hashed, secret, init: true };
};

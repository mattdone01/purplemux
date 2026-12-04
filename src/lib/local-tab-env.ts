import path from 'path';
import { nanoid } from 'nanoid';
import { agentSide } from '@/lib/agent-side';
import { remoteTabEnvFile } from '@/lib/remote-kit';
import { agentHome } from '@/lib/homes';

// A local pane's credentials reach it the way a remote pane's do (S2 hardening): through a one-time 0600 file that
// the pane's loader sources and deletes, never through argv. So no token shows in the launch command, in
// `ps`, or in tmux's `pane_start_command`.

/** The pane variables that are credentials: they go to the one-time file, the rest stay on the launch command. */
export const PANE_SECRET_KEYS: readonly string[] = ['PMUX_TOKEN', 'PMUX_TAB_TOKEN'];

/** A file the loader never read (its pane did not start) is removed after this long. */
export const LOCAL_TAB_ENV_MAX_AGE_MS = 10 * 60_000;

export const localTabEnvDir = (): string => path.join(agentHome(), '.purplemux', 'tabs');

/** Split a pane's variables into the launch command's and the one-time file's. */
export const splitPaneEnv = (env: Record<string, string>): { argv: Record<string, string>; secret: Record<string, string> } => {
  const argv: Record<string, string> = {};
  const secret: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) (PANE_SECRET_KEYS.includes(key) ? secret : argv)[key] = value;
  return { argv, secret };
};

/** Remove the files older than the limit: a pane that never started leaves its file behind. */
export const sweepLocalTabEnvFiles = async (dir: string = localTabEnvDir(), now: number = Date.now()): Promise<string[]> => {
  const removed: string[] = [];
  const files = agentSide().files;
  const names = (await files.list(dir).catch(() => [])).map((entry) => entry.name);
  for (const name of names.filter((n) => n.endsWith('.env'))) {
    const file = path.join(dir, name);
    const stat = await files.stat(file).catch(() => null);
    if (stat && now - stat.mtimeMs >= LOCAL_TAB_ENV_MAX_AGE_MS && (await files.rm(file, { force: true }).then(() => true, () => false))) {
      removed.push(file);
    }
  }
  return removed;
};

const g = globalThis as unknown as { __ptLocalTabEnvSweep?: ReturnType<typeof setInterval> };

/**
 * The age sweep on a timer too (#202 r1 (4)): a file that no pane read waits for no next create. One timer per process.
 */
export const startLocalTabEnvSweep = (sweep: () => Promise<unknown> = sweepLocalTabEnvFiles): void => {
  if (g.__ptLocalTabEnvSweep) return;
  g.__ptLocalTabEnvSweep = setInterval(() => { void sweep().catch(() => {}); }, LOCAL_TAB_ENV_MAX_AGE_MS);
  g.__ptLocalTabEnvSweep.unref?.();
};

/**
 * Write one pane's credentials to a new file (0600, in a 0700 directory) and return its path for the launch command.
 * The name is the session plus a random part, so a restart never reuses the file of a launch still in flight.
 */
export const writeLocalTabEnvFile = async (session: string, vars: Record<string, string>, dir: string = localTabEnvDir()): Promise<string> => {
  const files = agentSide().files;
  await files.mkdir(dir, { recursive: true, mode: 0o700 });
  await files.chmod(dir, 0o700);
  await sweepLocalTabEnvFiles(dir);
  const file = path.join(dir, `${session.replace(/[^A-Za-z0-9_-]/g, '_')}-${nanoid(12).replace(/[^A-Za-z0-9_-]/g, '_')}.env`);
  await files.write(file, remoteTabEnvFile(vars), { mode: 0o600, exclusive: true });
  return file;
};

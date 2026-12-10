import { execFile as execFileCb } from '@/lib/child-process';
import os from 'os';
import { promisify } from 'util';
import type { IAgentExecError } from '@/lib/agent-side/types';
import type { IRuntimePreflightResult } from '@/types/preflight';
import { defaultShell as resolveDefaultShell, LOGIN_SHELL_BASE_PATH, LOGIN_SHELL_PICK } from '@/lib/shell-env';
import { serviceUserMode } from '@/lib/service-user-mode';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { claudeProvider } from '@/lib/providers/claude';
import { runCodexPreflight, invalidateCodexPreflight } from '@/lib/providers/codex/preflight';
import { checkGrokLogin, invalidateGrokPreflight, runGrokPreflight } from '@/lib/providers/grok/preflight';
import { loginFields } from '@/types/preflight';
import { checkAgyLogin, invalidateAgyPreflight, runAgyPreflight } from '@/lib/providers/agy/preflight';
import { parseSemanticVersion } from '@/lib/process-utils';

const execFile = promisify(execFileCb);
const CMD_TIMEOUT = 5000;

let shellPathCache: string | null = null;
let shellPathPromise: Promise<string> | null = null;

const defaultShell = () => os.userInfo().shell || resolveDefaultShell();

const PROBE_ENV = { DISABLE_AUTO_UPDATE: 'true', ZSH_TMUX_AUTOSTARTED: 'true' };

/**
 * The PATH of a probe that exited 0 after its timeout: an interactive bash ignores the timeout's SIGTERM, then prints
 * the whole PATH and exits 0 (#202 r1 (2)). Only this probe takes a late answer; null when the probe gave none.
 */
const lateShellPath = (err: unknown): string | null => {
  const e = err as IAgentExecError | null;
  const path = e?.exitedZeroAfterTimeout === true ? String(e.stdout ?? '').trim() : '';
  return path === '' ? null : path;
};

/**
 * Service-user mode (later_S8a4_notes item 2): the probe runs on the agent side as the agents' user, so it runs that
 * user's login shell (the side's $SHELL, else its passwd entry), never the server's own shell, and a failed probe gives
 * the PATH floor, never the server's PATH.
 */
const resolveAgentUserShellPath = async (): Promise<string> => {
  try {
    const { stdout } = await execFile('/bin/sh', ['-c', `${LOGIN_SHELL_PICK}exec "\${s:-/bin/sh}" -ilc 'echo -n "$PATH"'`], {
      timeout: CMD_TIMEOUT,
      envBase: 'shell',
      env: PROBE_ENV,
    });
    return stdout.toString().trim();
  } catch (err) {
    return lateShellPath(err) ?? LOGIN_SHELL_BASE_PATH;
  }
};

const resolveShellPathAsync = async (): Promise<string> => {
  if (serviceUserMode()) return resolveAgentUserShellPath();
  const shell = defaultShell();
  try {
    const { stdout } = await execFile(shell, ['-ilc', 'echo -n "$PATH"'], {
      timeout: CMD_TIMEOUT,
      envBase: 'shell',
      env: { SHELL: shell, ...PROBE_ENV },
    });
    return stdout.toString().trim();
  } catch (err) {
    return lateShellPath(err) ?? (PRISTINE_ENV.PATH || '');
  }
};

export const initShellPath = async (): Promise<void> => {
  shellPathCache = await resolveShellPathAsync();
};

export const getShellPath = async (): Promise<string> => {
  if (shellPathCache) return shellPathCache;
  if (!shellPathPromise) {
    shellPathPromise = resolveShellPathAsync().then((result) => {
      shellPathCache = result;
      shellPathPromise = null;
      return result;
    });
  }
  return shellPathPromise;
};
const MIN_TMUX_VERSION = 2.9;

interface IToolStatus {
  installed: boolean;
  version: string | null;
}

interface IPreflightResult {
  tmux: IToolStatus & { compatible: boolean };
  git: IToolStatus;
  brew?: IToolStatus;
  clt?: { installed: boolean };
}

const checkTool = async (
  cmd: string,
  args: string[],
  parseVersion: (stdout: string) => string | null,
): Promise<IToolStatus> => {
  try {
    const resolvedPath = await getShellPath();
    const { stdout } = await execFile(cmd, args, { timeout: CMD_TIMEOUT, env: { PATH: resolvedPath } });
    return { installed: true, version: parseVersion(stdout) };
  } catch {
    return { installed: false, version: null };
  }
};

const isTmuxCompatible = (tool: IToolStatus): boolean =>
  tool.installed && tool.version !== null && parseFloat(tool.version) >= MIN_TMUX_VERSION;

const checkClt = async (): Promise<{ installed: boolean }> => {
  try {
    await execFile('xcode-select', ['-p'], { timeout: CMD_TIMEOUT });
    return { installed: true };
  } catch {
    return { installed: false };
  }
};

export const getPreflightStatus = async (): Promise<IPreflightResult> => {
  shellPathCache = await resolveShellPathAsync();
  const [tmux, git] = await Promise.all([
    checkTool('tmux', ['-V'], parseSemanticVersion),
    checkTool('git', ['--version'], parseSemanticVersion),
  ]);

  const coreReady = isTmuxCompatible(tmux) && git.installed;

  const result: IPreflightResult = {
    tmux: { ...tmux, compatible: isTmuxCompatible(tmux) },
    git,
  };

  if (!coreReady) {
    if (process.platform === 'darwin') {
      const [brew, clt] = await Promise.all([
        checkTool('brew', ['--version'], parseSemanticVersion),
        checkClt(),
      ]);
      result.brew = brew;
      result.clt = clt;
    }
  }

  return result;
};

const RUNTIME_CACHE_TTL = 30_000;
let runtimeCache: { result: IRuntimePreflightResult; checkedAt: number } | null = null;
let inflightRequest: Promise<IRuntimePreflightResult> | null = null;

const PREFLIGHT_CACHE_TTL = 1_000;
let preflightCache: { result: IPreflightResult; checkedAt: number } | null = null;
let preflightInflight: Promise<IPreflightResult> | null = null;

export const getCachedPreflightStatus = async (): Promise<IPreflightResult> => {
  if (preflightCache && Date.now() - preflightCache.checkedAt < PREFLIGHT_CACHE_TTL) {
    return preflightCache.result;
  }
  if (preflightInflight) return preflightInflight;

  preflightInflight = getPreflightStatus()
    .then((result) => {
      preflightCache = { result, checkedAt: Date.now() };
      preflightInflight = null;
      return result;
    })
    .catch((err) => {
      preflightInflight = null;
      throw err;
    });

  return preflightInflight;
};

export const getRuntimePreflightStatus = async (): Promise<IRuntimePreflightResult> => {
  shellPathCache = await resolveShellPathAsync();
  const [tmux, git, claudeFull, codex, grok, grokLoggedIn, agy, agyLoggedIn] = await Promise.all([
    checkTool('tmux', ['-V'], parseSemanticVersion),
    checkTool('git', ['--version'], parseSemanticVersion),
    claudeProvider.preflight(),
    runCodexPreflight(),
    runGrokPreflight(),
    checkGrokLogin(),
    runAgyPreflight(),
    checkAgyLogin(),
  ]);

  return {
    tmux: { ...tmux, compatible: isTmuxCompatible(tmux) },
    git,
    claude: {
      installed: claudeFull.installed,
      version: claudeFull.version,
      binaryPath: claudeFull.binaryPath,
      loggedIn: claudeFull.loggedIn,
      ...(claudeFull.unread ? { unread: claudeFull.unread } : {}),
    },
    codex: {
      installed: codex.installed,
      version: codex.version,
      binaryPath: codex.binaryPath,
    },
    grok: {
      installed: grok.installed,
      version: grok.version,
      binaryPath: grok.binaryPath,
      ...loginFields(grokLoggedIn),
    },
    agy: {
      installed: agy.installed,
      version: agy.version,
      binaryPath: agy.binaryPath,
      ...loginFields(agyLoggedIn),
    },
  };
};

export const getCachedRuntimePreflight = async (): Promise<IRuntimePreflightResult> => {
  if (runtimeCache && Date.now() - runtimeCache.checkedAt < RUNTIME_CACHE_TTL) {
    return runtimeCache.result;
  }
  if (inflightRequest) return inflightRequest;

  inflightRequest = getRuntimePreflightStatus()
    .then((result) => {
      runtimeCache = { result, checkedAt: Date.now() };
      inflightRequest = null;
      return result;
    })
    .catch((err) => {
      inflightRequest = null;
      throw err;
    });

  return inflightRequest;
};

export const invalidateRuntimeCache = (): void => {
  runtimeCache = null;
  inflightRequest = null;
  invalidateCodexPreflight();
  invalidateGrokPreflight();
  invalidateAgyPreflight();
};

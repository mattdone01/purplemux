import type { IRuntimePreflightResult } from '@/types/preflight';

export type TAgentInstallProvider = 'claude' | 'codex' | 'grok' | 'agy';

const isInstalled = (status: IRuntimePreflightResult, provider: TAgentInstallProvider): boolean => {
  if (provider === 'codex') return status.codex.installed;
  if (provider === 'grok') return status.grok.installed;
  if (provider === 'agy') return status.agy.installed;
  return status.claude.installed;
};

/** What stands before a launch of `provider`, by the runtime preflight (null: the preflight could not be fetched). */
export type TAgentInstallBlocker =
  | 'none' | 'preflight-failed' | 'grok-not-logged-in' | 'agy-not-logged-in' | 'codex-missing' | 'grok-missing' | 'agy-missing' | 'claude-path' | 'claude-install';

/**
 * The blocker for `provider`. A check the agent side could not read (S5b2-2d: grok's login null, or claude's binary
 * path unread) is a failed preflight, never "log in", "install" or "fix the PATH": those would act on a home the
 * server could not see.
 */
export const agentInstallBlocker = (status: IRuntimePreflightResult | null, provider: TAgentInstallProvider): TAgentInstallBlocker => {
  if (!status) return 'preflight-failed';
  if (isInstalled(status, provider)) {
    if (provider === 'grok') {
      if (status.grok.loggedIn === null) return 'preflight-failed';
      return status.grok.loggedIn ? 'none' : 'grok-not-logged-in';
    }
    if (provider === 'agy') {
      if (status.agy.loggedIn === null) return 'preflight-failed';
      return status.agy.loggedIn ? 'none' : 'agy-not-logged-in';
    }
    return 'none';
  }
  if (provider === 'codex') return 'codex-missing';
  if (provider === 'grok') return 'grok-missing';
  if (provider === 'agy') return 'agy-missing';
  if (status.claude.unread?.check === 'binaryPath') return 'preflight-failed';
  return status.claude.binaryPath ? 'claude-path' : 'claude-install';
};


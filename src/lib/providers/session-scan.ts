import { listProviders } from '@/lib/providers/registry';
import type { IAgentProvider } from '@/lib/providers/types';
import type { ISessionInfo } from '@/types/timeline';

export interface IProviderSessionScan {
  provider: IAgentProvider | null;
  info: ISessionInfo;
}

const NOT_RUNNING: ISessionInfo = {
  status: 'not-running',
  sessionId: null,
  jsonlPath: null,
  pid: null,
  startedAt: null,
  cwd: null,
};

const NOT_INSTALLED: ISessionInfo = {
  status: 'not-installed',
  sessionId: null,
  jsonlPath: null,
  pid: null,
  startedAt: null,
  cwd: null,
};

export const detectAnyActiveSession = async (
  panePid: number,
  childPids?: number[],
): Promise<IProviderSessionScan> => {
  const providers = listProviders();
  let allNotInstalled = providers.length > 0;
  let unknown = false;

  for (const provider of providers) {
    const info = await provider.detectActiveSession(panePid, childPids);
    if (info.status === 'running') return { provider, info };
    if (info.status !== 'not-installed') allNotInstalled = false;
    if (info.status === 'unknown') unknown = true;
  }

  // S5b2-2d: a provider that could not read its store leaves the pane unknown, never not running.
  if (unknown) return { provider: null, info: { ...NOT_RUNNING, status: 'unknown' } };
  return { provider: null, info: allNotInstalled ? NOT_INSTALLED : NOT_RUNNING };
};

export const isAnyAgentRunning = async (
  panePid: number,
  childPids?: number[],
): Promise<boolean> => {
  for (const provider of listProviders()) {
    if (await provider.isAgentRunning(panePid, childPids)) return true;
  }
  return false;
};

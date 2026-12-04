import { useState, useEffect } from 'react';
import isElectron from '@/hooks/use-is-electron';

export interface ISystemResources {
  cpu: number;
  memory: { used: number };
  /** null: the server could not list the sessions. */
  tmuxSessions: number | null;
}

const getElectronAPI = () =>
  isElectron
    ? (window as unknown as { electronAPI: { getSystemResources: () => Promise<{ cpu: number; memory: { used: number } }> } }).electronAPI
    : null;

type TMetricsReader = () => Promise<{ cpu: number; memory: { used: number } }>;

/** The served session count: a number, or null when the server could not list the sessions (or served no count). */
export const sessionCountOf = (body: unknown): number | null => {
  const count = (body as { count?: unknown } | null)?.count;
  return typeof count === 'number' ? count : null;
};

/** One poll of the status bar: the host metrics and the served session count. */
export const readSystemResources = async (readMetrics: TMetricsReader, fetchJson: (url: string) => Promise<unknown>): Promise<ISystemResources> => {
  const [metrics, tmux] = await Promise.all([readMetrics(), fetchJson('/api/system/tmux-sessions')]);
  return { cpu: metrics.cpu, memory: metrics.memory, tmuxSessions: sessionCountOf(tmux) };
};

const useSystemResources = (intervalMs = 3000) => {
  const [resources, setResources] = useState<ISystemResources | null>(null);

  useEffect(() => {
    const api = getElectronAPI();
    if (!api) return;

    let mounted = true;

    const poll = async () => {
      try {
        const next = await readSystemResources(() => api.getSystemResources(), (url) => fetch(url).then((r) => r.json()));
        if (mounted) setResources(next);
      } catch {
        // ignore
      }
    };

    poll();
    const timer = setInterval(poll, intervalMs);

    return () => {
      mounted = false;
      clearInterval(timer);
    };
  }, [intervalMs]);

  return resources;
};

export default useSystemResources;

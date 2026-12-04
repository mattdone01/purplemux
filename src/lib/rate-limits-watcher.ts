import fsPromises from 'fs/promises';
import path from 'path';
import { agentSide } from '@/lib/agent-side';
import type { IAgentWatch } from '@/lib/agent-side/types';
import { createLogger } from '@/lib/logger';
import { RATE_LIMITS_FILE } from '@/lib/statusline-script';
import type { IRateLimitsCache } from '@/types/status';

const log = createLogger('rate-limits');

const DEBOUNCE_MS = 500;

export type TRateLimitsCallback = (data: IRateLimitsCache) => void;

export const createRateLimitsWatcher = (onChange: TRateLimitsCallback) => {
  let watcher: IAgentWatch | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let lastTs = 0;
  const watchDir = path.dirname(RATE_LIMITS_FILE);
  const watchFilename = path.basename(RATE_LIMITS_FILE);

  const readAndNotify = async () => {
    try {
      const raw = await fsPromises.readFile(RATE_LIMITS_FILE, 'utf-8');
      const data = JSON.parse(raw) as IRateLimitsCache;
      if (data.ts && data.ts !== lastTs) {
        lastTs = data.ts;
        onChange(data);
      }
    } catch {
      // file not yet created or invalid json
    }
  };

  const retry = (why: string) => {
    log.debug(`${watchDir} ${why}, retrying...`);
    stop();
    retryTimer = setTimeout(start, 5_000);
  };

  // S5b2: the watch goes through the agent side (a runner holds it in service-user mode). An event is content-free;
  // the handler re-reads the file.
  const start = () => {
    retryTimer = null;
    readAndNotify();

    const handle = agentSide().watch({ path: watchDir, kind: 'dir', name: watchFilename }, {
      onChange: () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(readAndNotify, DEBOUNCE_MS);
      },
      onLost: () => {
        if (watcher === handle) retry('watch error');
      },
    });
    watcher = handle;
    // Read once when armed: a write before arming sends no event (r2 B).
    handle.ready.then(() => {
      if (watcher === handle) void readAndNotify();
    }, () => {
      if (watcher === handle) retry('not available yet');
    });
  };

  const stop = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (watcher) {
      watcher.close();
      watcher = null;
    }
  };

  return { start, stop };
};

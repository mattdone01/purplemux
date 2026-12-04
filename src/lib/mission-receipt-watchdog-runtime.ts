import { createLogger } from '@/lib/logger';
import { getMissionControlStore } from '@/lib/mission-control-store';
import type { IRoleHolderDeps } from '@/lib/role-holders';
import { MissionReceiptWatchdog, type IReceiptWatchdogDeps } from '@/lib/mission-receipt-watchdog';
import { onMissionReceiverEvent } from '@/lib/mission-receiver-events';

// The server's one receipt watchdog (mc-receipts design §3). `server.ts` starts it after the Mission Control runtime,
// whose start applies the close files first (§8.1). Its other deps load at their first use.

const log = createLogger('mission-receipt-watchdog');

const defaultDeps = (): IReceiptWatchdogDeps => {
  let roles: Promise<{ module: typeof import('@/lib/role-holders'); deps: IRoleHolderDeps }> | null = null;
  const loadRoles = () => (roles ??= import('@/lib/role-holders').then(async (module) => ({ module, deps: await module.defaultRoleHolderDeps() })));
  return {
    now: () => Date.now(),
    store: getMissionControlStore,
    switches: async () => (await import('@/lib/mission-watchdog-config')).readWatchdogSwitches(),
    receivers: async () => (await import('@/lib/mission-receivers')).readReceiverView(),
    role: async (role) => {
      const { module, deps } = await loadRoles();
      return module.resolveRole(deps, role);
    },
    enqueue: async (request) => (await import('@/lib/inbox-store')).enqueueNotice(request),
    inboxItems: async () => (await (await import('@/lib/inbox-store')).readInboxState()).items,
    push: async (draft) => (await import('@/lib/notification-dispatcher')).getNotificationDispatcher().dispatch(draft, {}),
    workspaceName: async (workspaceId) => (await (await import('@/lib/workspace-store')).getWorkspaceById(workspaceId))?.name ?? null,
    deletions: async () => (await import('@/lib/workspace-deletions')).readWorkspaceDeletionsStrict(),
    setInterval: (callback, ms) => setInterval(callback, ms),
    clearInterval: (timer) => clearInterval(timer),
  };
};

const g = globalThis as unknown as { __ptReceiptWatchdog?: MissionReceiptWatchdog; __ptReceiptWatchdogUnlisten?: () => void };

export const getMissionReceiptWatchdog = (): MissionReceiptWatchdog => {
  g.__ptReceiptWatchdog ??= new MissionReceiptWatchdog(defaultDeps());
  return g.__ptReceiptWatchdog;
};

export const startMissionReceiptWatchdog = async (): Promise<void> => {
  const watchdog = getMissionReceiptWatchdog();
  g.__ptReceiptWatchdogUnlisten?.();
  g.__ptReceiptWatchdogUnlisten = onMissionReceiverEvent((event) => watchdog.report(event));
  watchdog.start();
  log.info('receipt watchdog started (tick 15 s)');
};

export const stopMissionReceiptWatchdog = async (): Promise<void> => {
  g.__ptReceiptWatchdogUnlisten?.();
  g.__ptReceiptWatchdogUnlisten = undefined;
  await g.__ptReceiptWatchdog?.stop();
};

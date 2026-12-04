/** Why a tab is told about a restart: it orchestrates its workspace, or it holds a tab-bound lease. */
export type TDeployRecipientReason = 'orchestrator' | `lease ${string}`;

export interface IDeployRecipient {
  workspaceId: string;
  tabId: string;
  reasons: TDeployRecipientReason[];
  /** The inbox item that carries the notice (ADR-0012). */
  itemId: string;
}

export interface IDeployAnnouncement {
  /** `d-<nanoid>`. */
  id: string;
  /** Caller text, ≤ 120 characters: shown by `deploy status`, never typed into a tab. */
  reason: string;
  inMinutes: number;
  createdAt: number;
  restartAt: number;
  by: { workspaceId: string | null; tabId: string | null; admin: boolean };
  recipients: IDeployRecipient[];
  /** Set when the deploy ended with no restart and the tabs already told were told so (`deploy withdraw --no-restart`). */
  noRestart?: IDeployNoRestart;
}

/**
 * How a deploy that announced a restart ended without one (later_deploy_withdraw_notice). `verdict` is typed into the
 * tabs; `detail` (the deploy's own verdict text, ≤ 120 characters) is shown by `deploy status`, never typed. `failed`
 * is a failure before any restart was tried (a first install whose daemon-reload fails, then its rollback's too).
 */
export const DEPLOY_NO_RESTART_VERDICTS = ['refused', 'quiet-timeout', 'lease-held', 'interrupted', 'failed'] as const;
export type TDeployNoRestartVerdict = (typeof DEPLOY_NO_RESTART_VERDICTS)[number];

export interface IDeployNoRestart {
  verdict: TDeployNoRestartVerdict;
  detail: string | null;
  at: number;
  /** The tabs whose restart notice was delivered, or may be on the screen: each was sent the closing line. */
  told: number;
}

export interface IDeployAnnouncementsState {
  announcements: IDeployAnnouncement[];
}

export type TDeployDelivery = 'queued' | 'delivered' | 'held' | 'dropped' | 'pruned';

export interface IDeployRecipientStatus extends Omit<IDeployRecipient, 'itemId'> {
  itemId: string;
  /** The inbox item's state; `pruned` when the inbox no longer has it. */
  state: TDeployDelivery;
  cliState: string | null;
}

export type TDeployErrorCode = 'deploy-invalid' | 'deploy-not-found' | 'forbidden';

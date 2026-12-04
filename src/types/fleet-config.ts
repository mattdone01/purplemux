/**
 * Who changed a fleet value: the admin token, or a workspace's orchestrator tab (ADR-0019), or the server on the owner's
 * Mission Control answer (mc-receipts R7: `role: 'owner-answer'` with the answer's id; no workspace, no tab, not admin).
 */
export interface IFleetConfigSetter {
  workspaceId: string | null;
  tabId: string | null;
  admin: boolean;
  /** Set for a write by the Portfolio Scrum Master's tab (ADR-0045), or by the server on the owner's answer (R7). */
  role?: 'portfolio-scrum-master' | 'owner-answer';
  /** The owner's answer that authorised the write; set only with `role: 'owner-answer'`. */
  answerId?: string;
}

export interface IFleetConfigValue {
  value: string;
  version: number;
  setAt: number;
  setBy: IFleetConfigSetter;
}

export interface IFleetConfigChange {
  key: string;
  /** null: the key was unset before this change. */
  oldValue: string | null;
  /** null: this change unset the key. */
  newValue: string | null;
  version: number;
  at: number;
  by: IFleetConfigSetter;
  /** Why (ADR-0045): required of the Portfolio Scrum Master, optional for the admin token. */
  reason?: string;
}

export interface IFleetConfigState {
  values: Record<string, IFleetConfigValue>;
  /**
   * The last version of every key ever set, unset ones included, so a key set
   * again after an unset never repeats a version an `--expect-version` saw.
   */
  versions: Record<string, number>;
  /** The last FLEET_HISTORY_MAX changes, oldest first. */
  history: IFleetConfigChange[];
}

export type TFleetConfigErrorCode = 'config-invalid' | 'config-not-found' | 'config-version-conflict' | 'forbidden';

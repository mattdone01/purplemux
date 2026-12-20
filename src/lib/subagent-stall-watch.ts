import { formatDuration } from '@/lib/fleet-status';
import { NUDGE_PREFIX } from '@/lib/orchestration';
import type { IStalledSubagent } from '@/lib/providers/claude/background-ledger';
import { AGENT_STALL_WINDOW_MS } from '@/lib/turn-end';

/**
 * Token-efficient subagent stall tracker.
 *
 * Design invariants to prevent context-reload / token bloat:
 * 1. Scans at most once per `SUBAGENT_STALL_SCAN_MS` (2 min) per live tab, never on every poll tick.
 * 2. Strict one-shot latch per `(tabId, agentId, anchorKey)`: a hung tool call is reported AT MOST ONCE,
 *    never re-pinged even if the parent leaves it alone. The latch clears only when the subagent advances
 *    past `anchorKey` or ends.
 * 3. Multiple newly-stalled subagents on the same tab in a single pass collapse into ONE compact alert line.
 * 4. Delivered with wake class `digest` (not window-exempt), so on coordinator tabs it rides inside the
 *    existing 10-min coordinator window and piggybacks on any pending digest — zero extra API turn when
 *    other events are queued, and never interrupting an active turn.
 */

export const SUBAGENT_STALL_CONFIG_KEY = 'watchdog.subagent-stall-minutes';
export const SUBAGENT_STALL_DEFAULT_MS = AGENT_STALL_WINDOW_MS;
export const SUBAGENT_STALL_SCAN_MS = 2 * 60_000;
export const SUBAGENT_STALL_NAMES_MAX = 5;
const SUBAGENT_STALL_MAX_MINUTES = 24 * 60;

/**
 * Parse `watchdog.subagent-stall-minutes`:
 * - `0` / `off` / `false` → `0` (disables subagent stall detection).
 * - positive decimal in `(0, 1440]` → ms.
 * - unset or invalid → `null` (caller falls back to `SUBAGENT_STALL_DEFAULT_MS`).
 */
export const parseSubagentStallMinutes = (value: string | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '0' || trimmed === 'off' || trimmed === 'false') return 0;
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const minutes = Number(trimmed);
  if (!(minutes > 0) || minutes > SUBAGENT_STALL_MAX_MINUTES) return null;
  return Math.round(minutes * 60_000);
};

export interface ISubagentStallSeat {
  workspaceId: string;
  tabId: string;
  tabName: string | null;
}

export interface ISubagentStallAlert {
  seat: ISubagentStallSeat;
  stalled: readonly IStalledSubagent[];
  text: string;
}

const describeWhere = (item: IStalledSubagent): string => {
  if (item.reason === 'tool-call') {
    const tool = item.toolName ?? 'tool';
    return item.toolSummary ? `in ${tool} (${JSON.stringify(item.toolSummary)})` : `in ${tool}`;
  }
  return 'awaiting model response';
};

const describeWho = (item: IStalledSubagent): string => {
  if (item.workflowName) {
    const step = item.label ? ` step ${JSON.stringify(item.label)}` : '';
    return `workflow ${JSON.stringify(item.workflowName)}${step} (${item.agentId}, task ${item.taskId})`;
  }
  return item.label ? `${JSON.stringify(item.label)} (${item.agentId})` : item.agentId;
};

export const formatSubagentStallMessage = (items: readonly IStalledSubagent[]): string => {
  if (items.length === 1) {
    const [item] = items;
    const stopHint = item.workflowName
      ? `TaskStop(task_id=${JSON.stringify(item.taskId)})`
      : `TaskStop(task_id=${JSON.stringify(item.agentId)})`;
    return `${NUDGE_PREFIX} subagent stalled: ${describeWho(item)} — silent ${formatDuration(item.silentMs)} ${describeWhere(item)}. Inspect or stop it with ${stopHint} and re-dispatch a bounded step.`;
  }
  const shown = items.slice(0, SUBAGENT_STALL_NAMES_MAX).map((item) => {
    const where = item.reason === 'tool-call' ? `in ${item.toolName ?? 'tool'}` : 'awaiting API';
    return `${describeWho(item)} (${formatDuration(item.silentMs)} ${where})`;
  });
  const rest = items.length - shown.length;
  const list = rest > 0 ? `${shown.join('; ')}; +${rest} more` : shown.join('; ');
  return `${NUDGE_PREFIX} ${items.length} subagents stalled: ${list}. Inspect or stop hung tasks with TaskStop.`;
};

export class SubagentStallWatch {
  /** tabId -> (agentId -> reported anchorKey). Cleared per agentId once that stall clears. */
  private readonly reported = new Map<string, Map<string, string>>();
  /** Zero-token read model of currently stalled subagents per tab. */
  private readonly active = new Map<string, readonly IStalledSubagent[]>();

  /**
   * Record the current stalled subagents of `seat`. Returns ONE batched alert containing only
   * newly-stalled `(agentId, anchorKey)` episodes, or `null` when nothing new needs reporting.
   */
  observeTab(seat: ISubagentStallSeat, stalled: readonly IStalledSubagent[]): ISubagentStallAlert | null {
    if (stalled.length === 0) {
      this.active.delete(seat.tabId);
      this.reported.delete(seat.tabId);
      return null;
    }

    this.active.set(seat.tabId, [...stalled]);
    const currentByAgent = new Map(stalled.map((item) => [item.agentId, item.anchorKey]));
    let tabReported = this.reported.get(seat.tabId);
    if (tabReported) {
      for (const [agentId, anchorKey] of [...tabReported.entries()]) {
        if (currentByAgent.get(agentId) !== anchorKey) tabReported.delete(agentId);
      }
    }

    const newlyStalled = stalled.filter((item) => tabReported?.get(item.agentId) !== item.anchorKey);
    if (newlyStalled.length === 0) return null;

    if (!tabReported) {
      tabReported = new Map();
      this.reported.set(seat.tabId, tabReported);
    }
    for (const item of newlyStalled) tabReported.set(item.agentId, item.anchorKey);

    return {
      seat,
      stalled: newlyStalled,
      text: formatSubagentStallMessage(newlyStalled),
    };
  }

  /** Zero-token read of currently stalled subagents on `tabId`. */
  stalledForTab(tabId: string): readonly IStalledSubagent[] {
    return this.active.get(tabId) ?? [];
  }

  /** Clear state for tabs that no longer exist. */
  forgetAllBut(live: ReadonlySet<string>): void {
    for (const map of [this.reported, this.active]) {
      for (const tabId of [...map.keys()]) {
        if (!live.has(tabId)) map.delete(tabId);
      }
    }
  }

  /** Clear all tracked stalls (e.g. when detection is disabled via fleet config). */
  clear(): void {
    this.reported.clear();
    this.active.clear();
  }
}

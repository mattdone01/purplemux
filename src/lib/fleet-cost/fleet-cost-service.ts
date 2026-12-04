import fs from 'fs/promises';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { originName } from '@/lib/remote-host';
import { parseFleetCostConfig, HOURS_PER_MONTH, STANDARD_FREE_ON_PUBLIC, type IFleetCostConfig } from '@/lib/fleet-cost/config';
import { readBilled, readPoolBoxes, runAws, type TAwsRunner } from '@/lib/fleet-cost/aws-read';
import { GhActionsReader, parseGhCache } from '@/lib/fleet-cost/gh-read';
import { CYCLE_MS, parseGhBudget, spentBudget } from '@/lib/fleet-cost/gh-budget';
import { agentHostRows, type IAgentTabFact } from '@/lib/fleet-cost/agent-hosts';
import {
  buildHeadline, hostedTotal, isJobActive, isSelfHosted, labelRows, nextIdleSince, poolTotals,
} from '@/lib/fleet-cost/estimate';
import type {
  IAiSpendView, IFleetCostView, IFleetFailure, IFleetRefusal, IGhRepoRow, IRunnerBox, IRunnerPoolView, TFleetSection,
} from '@/types/fleet-cost';
import type { TPoolHostRead } from '@/types/pool';
import type { TGhResult } from '@/lib/gh-api';
import { serverHome } from '@/lib/homes';

// The fleet & cost view's server side (MC-2): one read of the pool and the GitHub jobs every 2 minutes, kept in
// memory; the agent tabs and the AI spend are read when the view is asked for (both are in-memory reads already).

const log = createLogger('fleet-cost');

/** The cycle the GitHub budget is sized for (gh-budget.ts POOL_RESERVE): one place sets it. */
export const FLEET_COST_INTERVAL_MS = CYCLE_MS;
/** Cost Explorer bills each call: whether billed cost is readable is asked at most once a day. */
export const BILLED_READ_INTERVAL_MS = 24 * 3_600_000;
/** A Cost Explorer read that failed (not refused) is asked again after an hour, not a day. */
export const BILLED_RETRY_MS = 3_600_000;

/**
 * Every repo the reader reads: the watched list and the pool repos, once each whatever the letter case (the first
 * spelling stays), as MC-1's `parseWatchedRepos` dedupes (review r2, N3).
 */
export const reposOf = (config: IFleetCostConfig): string[] => {
  const seen = new Set<string>();
  return [...config.ghRepos, ...config.poolRepos].filter((repo) => {
    const key = repo.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
};

export interface IFleetCostDeps {
  now: () => number;
  config: () => Promise<IFleetCostConfig>;
  aws: TAwsRunner;
  gh: (args: string[]) => Promise<TGhResult>;
  agentTabs: () => Promise<IAgentTabFact[]>;
  poolReads: () => Promise<TPoolHostRead[]>;
  localName: () => string;
  aiSpend: (now: number) => Promise<IAiSpendView>;
  loadGhCache: () => Promise<string | null>;
  saveGhCache: (body: string) => Promise<void>;
  /** The GitHub reader's call budget (FC1): its own file, saved before each call and after each answer. */
  loadGhBudget: () => Promise<string | null>;
  saveGhBudget: (body: string) => Promise<void>;
}

type TReadFailure = IFleetRefusal | IFleetFailure;

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err));

export class FleetCostService {
  private readonly gh: GhActionsReader;
  private config: IFleetCostConfig | null = null;
  private configFailure: string | null = null;
  private boxes: { boxes: IRunnerBox[]; readAt: number } | TReadFailure | null = null;
  private billed: IRunnerPoolView['billed'] | null = null;
  private billedAt: number | null = null;
  private ghReadAt: number | null = null;
  /**
   * When the last GitHub pass started. A refresh inside CYCLE_MS of it (a Retry) runs no GitHub pass and serves the
   * last figures, so the pool reserve, sized for one pass a cycle, holds (FC1 review r2, LOW 1). The poller starts each
   * cycle CYCLE_MS after the last one ended, so it never meets this guard.
   */
  private ghStartedAt: number | null = null;
  /** The content key (`contentKey`) of the cache last saved. */
  private savedCache: string | null = null;
  private idleSince: number | null = null;
  private inflight: Promise<void> | null = null;
  private restored = false;
  /** A budget save failed and no later one worked: one warning, not one for each call. */
  private budgetSaveFailing = false;

  constructor(private readonly deps: IFleetCostDeps) {
    this.gh = new GhActionsReader({ gh: deps.gh, now: deps.now, saveBudget: (body) => this.saveBudget(body) });
  }

  /** Saves the budget; one warning while saves fail, and the error goes on to the reader, which then makes no call. */
  private async saveBudget(body: string): Promise<void> {
    try {
      await this.deps.saveGhBudget(body);
      this.budgetSaveFailing = false;
    } catch (err) {
      if (!this.budgetSaveFailing) log.warn(`gh call budget not saved, so no GitHub call runs: ${errorText(err)}`);
      this.budgetSaveFailing = true;
      throw err;
    }
  }

  private async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    const body = await this.deps.loadGhCache().catch(() => null);
    if (body) for (const [repo, state] of parseGhCache(body)) this.gh.restore(repo, state);
    // The budget fails closed: a file that is missing, does not read or is not a saved budget counts the hour as spent.
    const now = this.deps.now();
    const budget = await this.deps.loadGhBudget().catch(() => null);
    const state = budget === null ? null : parseGhBudget(budget, now);
    if (state) {
      this.gh.restoreBudget(state);
      return;
    }
    this.gh.restoreBudget(spentBudget(now));
    log.warn(`gh call budget file ${budget === null ? 'is missing or does not read' : 'is not a saved budget'}: the hour counts as spent`);
    // Saved now, so a restart inside the hour keeps the same hold and does not start a new one.
    await this.saveBudget(this.gh.budgetBody()).catch(() => {});
  }

  /**
   * Pool jobs queued or running in the pool repos; null when no pool repo is set (with why), or when any pool repo did
   * not read this cycle or holds an active run whose jobs are not read (with its row, which the face words: review r1,
   * 3; FC1 review r1, 5).
   */
  private poolJobs(config: IFleetCostConfig): { active: number | null; why: string | null; notRead: IGhRepoRow[] } {
    if (!config.poolRepos.length) return { active: null, why: 'no pool repo is set (cost.gh.pool-repos)', notRead: [] };
    const { repos, jobs } = this.gh.view(config.poolRepos);
    // A repo the last cycle did not list shows its queued and running jobs as they were then: not known now (FC1).
    const notRead = repos.filter((repo) => repo.state !== 'read' || repo.skip !== null || repo.activeRunsUnread > 0);
    if (notRead.length) return { active: null, why: null, notRead };
    return { active: jobs.filter((job) => isSelfHosted(job, config.poolLabels) && isJobActive(job)).length, why: null, notRead: [] };
  }

  /** One read of everything the poller owns; concurrent callers share it. */
  refresh(): Promise<void> {
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        await this.restore();
        let config: IFleetCostConfig;
        try {
          config = await this.deps.config();
          this.config = config;
          this.configFailure = null;
        } catch (err) {
          this.configFailure = `the fleet config is not readable: ${errorText(err)}`;
          return;
        }
        const read = await readPoolBoxes(config, this.deps.aws, this.deps.now);
        this.boxes = read.ok ? { boxes: read.boxes, readAt: this.deps.now() } : read.failure;
        const now = this.deps.now();
        const billedEvery = this.billed?.state === 'failed' ? BILLED_RETRY_MS : BILLED_READ_INTERVAL_MS;
        if (this.billedAt === null || now - this.billedAt >= billedEvery) {
          this.billed = await readBilled(config, this.deps.aws, now);
          this.billedAt = now;
        }
        const ghNow = this.deps.now();
        if (this.ghStartedAt === null || ghNow - this.ghStartedAt >= CYCLE_MS) {
          this.ghStartedAt = ghNow;
          await this.gh.refresh(reposOf(config), config.poolRepos);
          this.ghReadAt = this.deps.now();
        }
        const boxesUp = this.boxes && 'boxes' in this.boxes ? this.boxes.boxes.filter((box) => ['pending', 'running'].includes(box.state)).length : null;
        this.idleSince = nextIdleSince(this.idleSince, boxesUp, this.poolJobs(config).active, this.deps.now());
        const key = this.gh.contentKey();
        if (key !== this.savedCache) {
          await this.deps.saveGhCache(this.gh.serialize()).then(
            () => { this.savedCache = key; },
            (err) => log.warn(`gh cache not saved: ${errorText(err)}`),
          );
        }
      } catch (err) {
        log.warn(`fleet cost refresh failed: ${errorText(err)}`);
      } finally {
        this.inflight = null;
      }
    })();
    return this.inflight;
  }

  private poolSection(now: number): TFleetSection<IRunnerPoolView> {
    if (this.configFailure) return { state: 'failed', reason: this.configFailure, readAt: now };
    if (!this.config || !this.boxes) return { state: 'pending' };
    if (!('boxes' in this.boxes)) return this.boxes;
    const config = this.config;
    return {
      state: 'read',
      readAt: this.boxes.readAt,
      boxes: this.boxes.boxes,
      totals: poolTotals(this.boxes.boxes, config, now),
      basis: {
        instanceUsdPerHour: config.instanceUsdPerHour, ebsGbPerBox: config.ebsGbPerBox,
        gp3UsdPerGbMonth: config.gp3UsdPerGbMonth, hoursPerMonth: HOURS_PER_MONTH,
      },
      billed: this.billed ?? { state: 'failed', reason: 'not read yet', readAt: now },
    };
  }

  private githubSection(now: number): IFleetCostView['github'] {
    if (this.configFailure) return { state: 'failed', reason: this.configFailure, readAt: now, repos: [] };
    if (!this.config || this.ghReadAt === null) return { state: 'pending' };
    const config = this.config;
    const repos = reposOf(config);
    const read = this.gh.view(repos);
    const unread = read.repos.filter((repo) => repo.state !== 'read');
    // No repo has figures and the budget stopped every read (a first start, say): the section says why, as a reason
    // word, and when the next call can run (FC1).
    if (read.repos.length > 0 && read.paused !== null && read.repos.every((repo) => repo.state !== 'read' && repo.skip !== null)) {
      return { state: 'paused', reason: read.paused.reason, until: read.paused.until, readAt: this.ghReadAt };
    }
    // No repo read: the section is a refusal or a failure, never a measurement of nothing (review r1, 3).
    if (read.repos.length === 0 || unread.length === read.repos.length) {
      const reason = read.repos.length ? read.repos.map((repo) => `${repo.repo}: ${repo.reason}`).join('; ') : 'no repository is watched';
      if (read.repos.length && read.repos.every((repo) => repo.state === 'refused')) return { state: 'refused', reason, readAt: this.ghReadAt };
      return { state: 'failed', reason, readAt: this.ghReadAt, repos: read.repos };
    }
    const labels = labelRows(read.jobs, config, now);
    const pool = this.poolJobs(config);
    const since = (windowMs: number): number | null => (read.coverSince !== null && read.coverSince > now - windowMs ? read.coverSince : null);
    return {
      state: 'read',
      readAt: this.ghReadAt,
      repos: read.repos,
      labels,
      poolJobsActive: pool.active,
      poolJobsWhy: pool.why,
      poolJobsNotRead: pool.notRead,
      coverage: {
        since24h: since(24 * 3_600_000),
        since7d: since(7 * 24 * 3_600_000),
        unreadRuns: read.unreadRuns,
        excluded: unread.map((repo) => ({ repo: repo.repo, state: repo.state === 'refused' ? 'refused' as const : 'failed' as const, reason: repo.reason ?? 'not read' })),
        listedThrough: read.listedThrough,
        paused: read.paused,
      },
      totals: { usd24h: hostedTotal(labels, 'usd24h'), usd7d: hostedTotal(labels, 'usd7d') },
      basis: { usdPerMinute: config.ghUsdPerMinute, poolLabels: config.poolLabels, freeOnPublic: [...STANDARD_FREE_ON_PUBLIC] },
    };
  }

  async view(): Promise<IFleetCostView> {
    const now = this.deps.now();
    const pool = this.poolSection(now);
    const github = this.githubSection(now);
    const [agents, ai] = await Promise.all([
      (async (): Promise<IFleetCostView['agents']> => {
        try {
          const [tabs, reads] = await Promise.all([this.deps.agentTabs(), this.deps.poolReads().catch(() => [] as TPoolHostRead[])]);
          return { state: 'read', readAt: now, hosts: agentHostRows(tabs, reads, this.deps.localName()) };
        } catch (err) {
          return { state: 'failed', reason: `agent tabs not read: ${errorText(err)}`, readAt: now };
        }
      })(),
      this.deps.aiSpend(now).then(
        (value): IFleetCostView['ai'] => ({ state: 'read', readAt: now, ...value }),
        (err): IFleetCostView['ai'] => ({ state: 'failed', reason: `AI spend not read: ${errorText(err)}`, readAt: now }),
      ),
    ]);
    const totals = pool.state === 'read' ? pool.totals : null;
    const poolWhy = pool.state === 'read' ? null : pool.state === 'pending' ? 'the runner pool is not read yet' : pool.reason;
    const hosts = agents.state === 'read' ? agents.hosts : null;
    return {
      generatedAt: now,
      headline: buildHeadline({
        totals,
        poolWhy,
        agents: hosts ? { tabs: hosts.reduce((sum, host) => sum + host.tabs, 0), machines: hosts.filter((host) => host.tabs > 0).length } : null,
        idleSince: this.idleSince,
        now,
      }),
      pool,
      github,
      agents,
      ai,
      idleSince: this.idleSince,
    };
  }
}

const GH_CACHE_FILE = path.join(serverHome(), '.purplemux', 'fleet-cost-gh.json');
const GH_BUDGET_FILE = path.join(serverHome(), '.purplemux', 'fleet-cost-gh-budget.json');

/** Write a file whole or not at all: a temporary file, then a rename. */
const writeWhole = async (file: string, body: string): Promise<void> => {
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, body, { mode: 0o600 });
  await fs.rename(tmp, file);
};

const realAgentTabs = async (): Promise<IAgentTabFact[]> => {
  const [{ getWorkspaces }, { collectAllTabs, readLayoutFile, resolveLayoutFile }, { isAgentPanelType, providerIdForPanelType }, { getStatusManager }] = await Promise.all([
    import('@/lib/workspace-store'),
    import('@/lib/layout-store'),
    import('@/lib/agent-panel-types'),
    import('@/lib/status-manager'),
  ]);
  const statuses = getStatusManager().getAllForClient();
  const { workspaces } = await getWorkspaces();
  const facts: IAgentTabFact[] = [];
  for (const workspace of workspaces) {
    const layout = await readLayoutFile(resolveLayoutFile(workspace.id));
    if (!layout) throw new Error(`the layout of workspace ${workspace.name} is not readable`);
    for (const tab of collectAllTabs(layout.root)) {
      if (!isAgentPanelType(tab.panelType)) continue;
      facts.push({
        host: tab.host ?? null,
        providerId: providerIdForPanelType(tab.panelType) ?? null,
        model: tab.agentLaunchConfig?.model ?? null,
        effort: tab.agentLaunchConfig?.effort ?? null,
        cliState: Object.hasOwn(statuses, tab.id) ? statuses[tab.id].cliState : null,
      });
    }
  }
  return facts;
};

const realAiSpend = async (now: number): Promise<IAiSpendView> => {
  const { getSpendView, parseMissionSpendQuery } = await import('@/lib/spend/spend-service');
  const read = async (period: 'today' | '7d') => {
    const parsed = parseMissionSpendQuery({ workspaceId: 'all', period, by: 'workspace' }, now);
    if (!parsed.ok) throw new Error(parsed.error);
    return getSpendView(parsed.query, now);
  };
  const [today, week] = await Promise.all([read('today'), read('7d')]);
  return {
    todayUsd: today.totals.costUsd,
    weekUsd: week.totals.costUsd,
    todayTokens: today.totals.totalTokens,
    weekTokens: week.totals.totalTokens,
    index: week.index.state,
    error: week.index.error ?? null,
  };
};

export const defaultFleetCostDeps = (): IFleetCostDeps => ({
  now: () => Date.now(),
  config: async () => {
    const { readFleetConfig } = await import('@/lib/fleet-config-store');
    return parseFleetCostConfig(await readFleetConfig());
  },
  aws: runAws,
  gh: async (args) => (await import('@/lib/gh-api')).runGhApi(args),
  agentTabs: realAgentTabs,
  poolReads: async () => (await import('@/lib/pool-read')).getPoolReader().snapshot(),
  localName: originName,
  aiSpend: realAiSpend,
  loadGhCache: () => fs.readFile(GH_CACHE_FILE, 'utf-8').catch(() => null),
  saveGhCache: (body) => writeWhole(GH_CACHE_FILE, body),
  loadGhBudget: () => fs.readFile(GH_BUDGET_FILE, 'utf-8').catch(() => null),
  saveGhBudget: (body) => writeWhole(GH_BUDGET_FILE, body),
});

const g = globalThis as unknown as { __ptFleetCost?: FleetCostService; __ptFleetCostPoller?: { timer: NodeJS.Timeout | null } };

export const getFleetCostService = (): FleetCostService => {
  if (!g.__ptFleetCost) g.__ptFleetCost = new FleetCostService(defaultFleetCostDeps());
  return g.__ptFleetCost;
};

/** One poller per process: a read now, then every 2 minutes. */
export const startFleetCostPoller = (service: FleetCostService = getFleetCostService()): void => {
  if (g.__ptFleetCostPoller) return;
  const state: { timer: NodeJS.Timeout | null } = { timer: null };
  g.__ptFleetCostPoller = state;
  const tick = async () => {
    await service.refresh();
    if (g.__ptFleetCostPoller !== state) return;
    state.timer = setTimeout(tick, FLEET_COST_INTERVAL_MS);
    state.timer.unref?.();
  };
  void tick();
};

export const stopFleetCostPoller = (): void => {
  const state = g.__ptFleetCostPoller;
  if (state?.timer) clearTimeout(state.timer);
  g.__ptFleetCostPoller = undefined;
};

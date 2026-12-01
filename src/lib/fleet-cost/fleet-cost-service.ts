import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { createLogger } from '@/lib/logger';
import { originName } from '@/lib/remote-host';
import { parseFleetCostConfig, HOURS_PER_MONTH, type IFleetCostConfig } from '@/lib/fleet-cost/config';
import { readBilled, readPoolBoxes, runAws, type TAwsRunner } from '@/lib/fleet-cost/aws-read';
import { GhActionsReader, parseGhCache } from '@/lib/fleet-cost/gh-read';
import { agentHostRows, type IAgentTabFact } from '@/lib/fleet-cost/agent-hosts';
import {
  buildHeadline, hostedTotal, isSelfHosted, labelRows, nextIdleSince, poolTotals,
} from '@/lib/fleet-cost/estimate';
import type {
  IAiSpendView, IFleetCostView, IFleetFailure, IFleetRefusal, IGhHostedView, IRunnerBox, IRunnerPoolView, TFleetSection,
} from '@/types/fleet-cost';
import type { TPoolHostRead } from '@/types/pool';
import type { TGhResult } from '@/lib/gh-api';

// The fleet & cost view's server side (MC-2): one read of the pool and the GitHub jobs every 2 minutes, kept in
// memory; the agent tabs and the AI spend are read when the view is asked for (both are in-memory reads already).

const log = createLogger('fleet-cost');

export const FLEET_COST_INTERVAL_MS = 2 * 60_000;
/** Cost Explorer bills each call: whether billed cost is readable is asked at most once a day. */
export const BILLED_READ_INTERVAL_MS = 24 * 3_600_000;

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
  private idleSince: number | null = null;
  private inflight: Promise<void> | null = null;
  private restored = false;

  constructor(private readonly deps: IFleetCostDeps) {
    this.gh = new GhActionsReader({ gh: deps.gh, now: deps.now });
  }

  private async restore(): Promise<void> {
    if (this.restored) return;
    this.restored = true;
    const body = await this.deps.loadGhCache().catch(() => null);
    if (body) for (const [repo, state] of parseGhCache(body)) this.gh.restore(repo, state);
  }

  private poolJobsActive(config: IFleetCostConfig): number | null {
    const { repos, jobs } = this.gh.view(config);
    if (!repos.some((repo) => repo.state === 'read')) return null;
    return jobs.filter((job) => isSelfHosted(job, config.poolLabels) && ['in_progress', 'queued', 'waiting', 'pending', 'requested'].includes(job.status)).length;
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
        if (this.billedAt === null || now - this.billedAt >= BILLED_READ_INTERVAL_MS) {
          this.billed = await readBilled(config, this.deps.aws, now);
          this.billedAt = now;
        }
        await this.gh.refresh(config);
        this.ghReadAt = this.deps.now();
        const boxesUp = this.boxes && 'boxes' in this.boxes ? this.boxes.boxes.filter((box) => ['pending', 'running'].includes(box.state)).length : null;
        this.idleSince = nextIdleSince(this.idleSince, boxesUp, this.poolJobsActive(config), this.deps.now());
        await this.deps.saveGhCache(JSON.stringify(this.gh.serialize())).catch((err) => log.warn(`gh cache not saved: ${errorText(err)}`));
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

  private githubSection(now: number): TFleetSection<IGhHostedView> {
    if (this.configFailure) return { state: 'failed', reason: this.configFailure, readAt: now };
    if (!this.config || this.ghReadAt === null) return { state: 'pending' };
    const config = this.config;
    const { repos, jobs } = this.gh.view(config);
    if (repos.length && repos.every((repo) => repo.state === 'refused')) {
      return { state: 'refused', reason: repos.map((repo) => `${repo.repo}: ${repo.reason}`).join('; '), readAt: this.ghReadAt };
    }
    const labels = labelRows(jobs, config, now);
    return {
      state: 'read',
      readAt: this.ghReadAt,
      repos,
      labels,
      poolJobsActive: this.poolJobsActive(config),
      totals: { usd24h: hostedTotal(labels, 'usd24h'), usd7d: hostedTotal(labels, 'usd7d') },
      basis: { usdPerMinute: config.ghUsdPerMinute, poolLabels: config.poolLabels },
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

const GH_CACHE_FILE = path.join(os.homedir(), '.purplemux', 'fleet-cost-gh.json');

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
  saveGhCache: async (body) => {
    const tmp = `${GH_CACHE_FILE}.${process.pid}.tmp`;
    await fs.writeFile(tmp, body, { mode: 0o600 });
    await fs.rename(tmp, GH_CACHE_FILE);
  },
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

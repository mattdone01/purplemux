import { promptTextOf, TYPED_COMPOSER_TEXT } from '@/lib/composer-hold-alarm';
import { paneAsSeen, plainPaneShowsOptionList, readComposer } from '@/lib/composer-readiness';
import { createLogger } from '@/lib/logger';
import type { TPanelType } from '@/types/terminal';

// Owner desk order, item 2, fault 1 (prompt stalls; measured 30 Nov to 4 Dec: 45 incidents, ~1,884 lost seat-minutes).
// A seat at a dialog, or behind a held composer, waited 1.5 to 5 hours: its needs-input nudge reached the lead once, as
// a digest behind the coordinator window, and nothing repeated it or went past the lead. This watch keeps one episode
// per tab while the tab is held, and sends ONE line to its lead at T1 and ONE line to the selected Scrum Master T2 later
// (the owner's push only when no Scrum Master is selected or its tab is gone, or none could be told for 30 min). A
// target gets at most one line per tick, listing every seat due for it (#232 r1 (3)). purplemux never answers,
// dismisses or sends anything in the held tab (lead ruling 4: not even its own line typed before a restart).

const log = createLogger('held-input');

/** T1 (lead ruling 2): the seat's lead hears of a hold this long. G2 measured 5 min as room for a short answer. */
export const HELD_INPUT_LEAD_MS = 5 * 60_000;
/** T2 (lead ruling 2): the selected Scrum Master hears of a hold still open this long after the lead line. */
export const HELD_INPUT_ESCALATE_MS = 20 * 60_000;
/**
 * A lead line that was not typed (a held or failed paste) escalates this long after it, not T2; a lead that was not ready
 * to be typed into is tried again, backing off, for this long.
 */
export const HELD_INPUT_UNDELIVERED_MS = 10 * 60_000;
/** #232 r1 (2): the waits after the 1st, 2nd and 3rd and later failed tries at a target (as the inbox backs off, up to 5 min). */
export const HELD_INPUT_RETRY_MS: readonly number[] = [30_000, 2 * 60_000, 5 * 60_000];
/** #232 r1 (2): with no Scrum Master line typed this long after the first try, the owner push goes out once. */
export const HELD_INPUT_SCRUM_MASTER_GIVE_UP_MS = 30 * 60_000;
/** #232 r1 (3): a line for several seats names this many, then counts the rest. */
export const HELD_INPUT_NAMES_MAX = 5;
/** The scan reads a tab's pane at most this often (lead ruling: at most every 5 min). */
export const HELD_INPUT_SCAN_MS = 5 * 60_000;
/**
 * A held composer reading older than this no longer holds the tab: the inbox retries a line at most every 5 min and
 * the scan reads every 5 min, so two missed readings in a row mean nothing reads a held screen there any more.
 */
export const HELD_INPUT_STALE_MS = 2 * HELD_INPUT_SCAN_MS;

export type THeldWhat = 'needs-input' | 'option-list' | 'composer-text' | 'permission-prompt' | 'held-screen';

export type THeldReading =
  | { held: true; what: THeldWhat; prompt: string | null }
  /** `busy`: the tab works; a held composer reading of it no longer holds it. */
  | { held: false; busy?: boolean };

type THeld = Extract<THeldReading, { held: true }>;

export interface IHeldSeat {
  workspaceId: string;
  tabId: string;
  tabName: string | null;
}

export type IHeldTarget = IHeldSeat;

export type THeldRouteOutcome = 'typed' | 'not-typed' | 'not-ready';

export interface IHeldInputDeps {
  now: () => number;
  /** The seat's lead: its live `reportsTo`, else another enabled orchestrator; null when it has none. */
  leadOf: (seat: IHeldSeat) => Promise<IHeldTarget | null>;
  /** The selected Scrum Master's tab for the seat's workspace, while that tab is live; null when none. */
  scrumMaster: (seat: IHeldSeat) => Promise<IHeldTarget | null>;
  /**
   * One urgent `held-input` line to `to`, for `seats` (one or more). `typed`: it went into the composer. `not-typed`:
   * the paste failed. `not-ready`: the target is not at an empty composer (a dialog of its own, a permission prompt,
   * typed text), so nothing was typed or logged. Either failure, or a throw, is tried again, backing off.
   */
  route: (to: IHeldTarget, text: string, seats: readonly IHeldSeat[]) => Promise<THeldRouteOutcome>;
  /** The owner's push route (SO-6's no-orchestrator route, as G2 used), for `seats` (one or more). */
  push: (seats: readonly IHeldSeat[], text: string) => Promise<void>;
  /** How many inbox lines wait for the seat; null when unknown. */
  stranded?: (seat: IHeldSeat) => Promise<number | null>;
  /** Whether the tab existed when the server started; only such a tab's hold is told as held across the restart. */
  existedAtBoot?: (tabId: string) => boolean;
}

interface ITries {
  /** The first try. */
  first: number;
  tries: number;
  /** No try before this. */
  next: number;
}

type TPushReason = 'no-scrum-master' | 'scrum-master-not-told';

interface IEpisode {
  seat: IHeldSeat;
  since: number;
  state: THeld | null;
  composer: { reading: THeld; at: number } | null;
  acrossRestart: boolean;
  /** Lines the inbox's boot pass held for this tab (typed before the stop, maybe not sent). */
  uncertain: string[];
  /** The lead line: when it was typed, or the first try and the last try when the lead was never ready. */
  lead: { to: IHeldTarget; at: number; typed: boolean; notReadyUntil?: number } | null;
  leadTries: ITries | null;
  /** The lead last tried while it was not ready. */
  leadTarget: IHeldTarget | null;
  /** The T1 step found no lead: the seat's one line goes past the lead. */
  noLead: boolean;
  /** Tries at the Scrum Master (not ready, or not typed), and the last one tried. */
  scrumMasterTries: ITries | null;
  scrumMaster: IHeldTarget | null;
  /** The Scrum Master line was typed, or the owner push went out. */
  escalated: boolean;
}

interface IGroup {
  to: IHeldTarget;
  episodes: IEpisode[];
}

const MIN = 60_000;

const WHAT_WORDS: Readonly<Record<THeldWhat, string>> = {
  'needs-input': 'a question that waits for input',
  'option-list': 'an option list',
  'composer-text': 'text typed in its composer',
  'permission-prompt': 'a permission prompt',
  'held-screen': 'a screen that is not an empty composer',
};

/** The inbox's held refusal (HELD_SCREEN_REASONS) as a reading's `what`. */
export const heldWhatOf = (reason: string, prompt: string | null): THeldWhat => {
  if (reason === 'interactive-prompt-active') return 'option-list';
  if (reason === 'native-prompt-active') return 'permission-prompt';
  if (reason === 'composer-not-ready:needs-input') return 'needs-input';
  if (reason === 'composer-not-empty' && prompt === TYPED_COMPOSER_TEXT) return 'composer-text';
  return 'held-screen';
};

/**
 * One scan reading of a tab that is not busy: an option list or typed text holds it, an empty composer does not, and
 * a screen with no composer line (or no capture) says nothing. Typed text is never read into the reading.
 */
export const scanReadingOf = (panelType: TPanelType | undefined, captured: string | null): THeldReading | null => {
  if (!captured) return null;
  if (plainPaneShowsOptionList(paneAsSeen(panelType, captured))) {
    return { held: true, what: 'option-list', prompt: promptTextOf(panelType, captured) };
  }
  const composer = readComposer(panelType, captured);
  if (composer === 'text') return { held: true, what: 'composer-text', prompt: TYPED_COMPOSER_TEXT };
  return composer === 'empty' ? { held: false } : null;
};

/** The states whose screen the scan reads: a tab that is not busy and not already held by its state. */
export const HELD_INPUT_SCAN_STATES: ReadonlySet<string> = new Set(['idle', 'ready-for-review']);

const LINE_MAX = 120;

/** The last line of the agent's last message, as a person sees it: control characters removed, cut at 120. */
const lastLineOf = (text: string | null | undefined): string | null => {
  const line = (text ?? '').split('\n').map((l) => l.replace(/[\p{C}]/gu, '').trim()).filter((l) => l !== '').pop();
  if (!line) return null;
  const points = [...line];
  return points.length > LINE_MAX ? `${points.slice(0, LINE_MAX - 1).join('')}…` : line;
};

/** A tab's state as a reading: needs-input holds it (a permission prompt, or a question); busy says it works. */
export const stateReadingOf = (entry: { cliState: string; permissionRequest?: unknown; lastAssistantMessage?: string | null }): THeldReading => {
  if (entry.cliState === 'needs-input') {
    return { held: true, what: entry.permissionRequest ? 'permission-prompt' : 'needs-input', prompt: lastLineOf(entry.lastAssistantMessage) };
  }
  return { held: false, busy: entry.cliState === 'busy' };
};

const who = (seat: IHeldSeat): string => (seat.tabName ? `${seat.tabName} (${seat.workspaceId}/${seat.tabId})` : `${seat.workspaceId}/${seat.tabId}`);

/** What holds the seat and its line; typed text is never copied, whatever the reading carried. */
const heldPart = (reading: THeld): string => {
  if (reading.what === 'composer-text') return `${WHAT_WORDS[reading.what]}: ${TYPED_COMPOSER_TEXT}`;
  const line = reading.prompt ? JSON.stringify(reading.prompt) : '(its line is not readable)';
  return `${WHAT_WORDS[reading.what]}: ${line}`;
};

export class HeldInputWatch {
  private readonly episodes = new Map<string, IEpisode>();
  private readonly seenState = new Set<string>();
  private readonly seenComposer = new Set<string>();
  /** Boot-pass ids not yet taken by an episode; cleared when the boot window ends. */
  private readonly uncertain = new Map<string, string[]>();
  /** #232 r2 (2): when each target was last typed a line; none within HELD_INPUT_LEAD_MS of it. */
  private readonly lastLineAt = new Map<string, number>();
  private running = false;

  constructor(private readonly deps: IHeldInputDeps, private readonly options: { bootAt: number }) {}

  /** The tab's state, from the status poll: needs-input holds it; busy also ends a held composer reading. */
  observeState(seat: IHeldSeat, reading: THeldReading): void {
    const restart = this.firstAfterBoot(this.seenState, seat, reading);
    if (reading.held) {
      const episode = this.open(seat);
      episode.state = reading;
      if (restart) episode.acrossRestart = true;
      return;
    }
    const episode = this.episodes.get(seat.tabId);
    if (!episode) return;
    episode.state = null;
    if (reading.busy) episode.composer = null;
  }

  /** One read of the tab's screen: an inbox delivery attempt (G2) or a scan. */
  observeComposer(seat: IHeldSeat, reading: THeldReading): void {
    const restart = this.firstAfterBoot(this.seenComposer, seat, reading);
    if (reading.held) {
      const episode = this.open(seat);
      episode.composer = { reading, at: this.deps.now() };
      if (restart) episode.acrossRestart = true;
      return;
    }
    const episode = this.episodes.get(seat.tabId);
    if (episode) episode.composer = null;
  }

  /** The inbox's boot pass: lines typed to the tab before the stop, which may or may not have been sent. */
  noteUncertain(tabId: string, ids: readonly string[]): void {
    if (ids.length === 0) return;
    const episode = this.episodes.get(tabId);
    if (episode) episode.uncertain.push(...ids);
    else this.uncertain.set(tabId, [...(this.uncertain.get(tabId) ?? []), ...ids]);
  }

  /** Forget every tab not in `live`: a closed tab holds nothing, and its first readings are forgotten with it. */
  forgetAllBut(live: ReadonlySet<string>): void {
    for (const map of [this.episodes, this.uncertain, this.lastLineAt]) {
      for (const tabId of [...map.keys()]) if (!live.has(tabId)) map.delete(tabId);
    }
    for (const seen of [this.seenState, this.seenComposer]) {
      for (const tabId of [...seen]) if (!live.has(tabId)) seen.delete(tabId);
    }
  }

  openEpisodes(): number {
    return this.episodes.size;
  }

  /**
   * One tick: close the episodes nothing holds, plan what each one owes, then send at most one line per target, listing
   * every seat due for it, and at most one owner push. One tick at a time.
   */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.deps.now();
      if (now - this.options.bootAt > HELD_INPUT_SCAN_MS) this.uncertain.clear();
      const leads = new Map<string, IGroup>();
      const scrumMasters = new Map<string, IGroup>();
      const pushes: { episode: IEpisode; reason: TPushReason }[] = [];
      for (const episode of [...this.episodes.values()]) {
        if (!this.reading(episode)) {
          this.close(episode);
          continue;
        }
        try {
          await this.plan(episode, now, leads, scrumMasters, pushes);
        } catch (err) {
          log.warn({ tabId: episode.seat.tabId, err: err instanceof Error ? err.message : String(err) }, 'held-input step failed; the next tick tries again');
        }
      }
      // A target typed a line less than HELD_INPUT_LEAD_MS ago gets none now: its seats stay due and join the next line.
      for (const group of leads.values()) if (this.gapOver(group.to, now)) await this.sendLead(group, now);
      for (const group of scrumMasters.values()) if (this.gapOver(group.to, now)) await this.sendScrumMaster(group, now);
      if (pushes.length > 0) await this.sendPush(pushes, now);
    } finally {
      this.running = false;
    }
  }

  private gapOver(to: IHeldTarget, now: number): boolean {
    const last = this.lastLineAt.get(to.tabId);
    return last === undefined || now - last >= HELD_INPUT_LEAD_MS;
  }

  private firstAfterBoot(seen: Set<string>, seat: IHeldSeat, reading: THeldReading): boolean {
    if (seen.has(seat.tabId)) return false;
    seen.add(seat.tabId);
    return reading.held && this.deps.now() - this.options.bootAt <= HELD_INPUT_SCAN_MS
      && (this.deps.existedAtBoot?.(seat.tabId) ?? true);
  }

  private open(seat: IHeldSeat): IEpisode {
    const known = this.episodes.get(seat.tabId);
    // An episode that nothing holds any more (its composer reading went stale before a tick closed it) is over: a new
    // hold counts T1 from its own start, never from the old one.
    if (known && !this.reading(known)) this.close(known);
    else if (known) {
      // An inbox reading knows no tab name: it keeps the one the status poll gave.
      known.seat = { ...seat, tabName: seat.tabName ?? known.seat.tabName };
      return known;
    }
    const uncertain = this.uncertain.get(seat.tabId) ?? [];
    this.uncertain.delete(seat.tabId);
    const episode: IEpisode = {
      seat, since: this.deps.now(), state: null, composer: null, acrossRestart: false, uncertain, lead: null, leadTries: null,
      leadTarget: null, noLead: false, scrumMasterTries: null, scrumMaster: null, escalated: false,
    };
    this.episodes.set(seat.tabId, episode);
    return episode;
  }

  private close(episode: IEpisode): void {
    this.episodes.delete(episode.seat.tabId);
    if (episode.lead || episode.noLead) {
      log.info({ tabId: episode.seat.tabId, heldMin: Math.round((this.deps.now() - episode.since) / MIN) }, 'held-input episode ended');
    }
  }

  /** What holds the episode now: the state, else a composer reading that is not stale; null when nothing does. */
  private reading(episode: IEpisode): THeld | null {
    if (episode.state) return episode.state;
    const composer = episode.composer;
    return composer && this.deps.now() - composer.at <= HELD_INPUT_STALE_MS ? composer.reading : null;
  }

  /** What the episode owes at `now`: its lead line, its line past the lead, or nothing yet. */
  private async plan(episode: IEpisode, now: number, leads: Map<string, IGroup>, scrumMasters: Map<string, IGroup>,
    pushes: { episode: IEpisode; reason: TPushReason }[]): Promise<void> {
    if (!episode.lead && !episode.noLead) {
      if (now - episode.since < HELD_INPUT_LEAD_MS) return;
      const tries = episode.leadTries;
      if (tries && episode.leadTarget && now - tries.first >= HELD_INPUT_UNDELIVERED_MS) {
        // Never ready to be typed into for the whole bound: the lead counts as not told, and the line goes past it.
        episode.lead = { to: episode.leadTarget, at: tries.first, typed: false, notReadyUntil: now };
        episode.leadTries = null;
      } else {
        if (tries && now < tries.next) return;
        const lead = await this.deps.leadOf(episode.seat);
        if (lead) {
          add(leads, lead, episode);
          return;
        }
        episode.noLead = true;
      }
    }
    if (episode.escalated) return;
    const lead = episode.lead;
    const due = episode.noLead
      || (!!lead && (now - lead.at >= HELD_INPUT_ESCALATE_MS || (!lead.typed && now - lead.at >= HELD_INPUT_UNDELIVERED_MS)));
    if (!due) return;
    const tries = episode.scrumMasterTries;
    if (tries && now - tries.first >= HELD_INPUT_SCRUM_MASTER_GIVE_UP_MS) {
      pushes.push({ episode, reason: 'scrum-master-not-told' });
      return;
    }
    if (tries && now < tries.next) return;
    const scrumMaster = await this.deps.scrumMaster(episode.seat);
    if (scrumMaster) add(scrumMasters, scrumMaster, episode);
    else pushes.push({ episode, reason: 'no-scrum-master' });
  }

  private async sendLead(group: IGroup, now: number): Promise<void> {
    const outcome = await this.route(group, await this.text(group.episodes, now, 'lead'));
    if (outcome === 'typed') this.lastLineAt.set(group.to.tabId, now);
    for (const episode of group.episodes) {
      if (outcome === 'typed' || outcome === 'not-typed') {
        episode.lead = { to: group.to, at: now, typed: outcome === 'typed' };
        episode.leadTries = null;
      } else {
        episode.leadTries = retried(episode.leadTries, now);
        episode.leadTarget = group.to;
      }
    }
    log.warn({ to: group.to.tabId, seats: group.episodes.length, outcome }, 'held-input: lead line');
  }

  private async sendScrumMaster(group: IGroup, now: number): Promise<void> {
    const outcome = await this.route(group, await this.text(group.episodes, now, 'past-lead'));
    if (outcome === 'typed') this.lastLineAt.set(group.to.tabId, now);
    for (const episode of group.episodes) {
      episode.scrumMaster = group.to;
      if (outcome === 'typed') {
        episode.escalated = true;
        episode.scrumMasterTries = null;
      } else {
        // Not ready, or not typed: tried again, backing off; past the give-up bound the owner push goes out instead.
        episode.scrumMasterTries = retried(episode.scrumMasterTries, now);
      }
    }
    log.warn({ to: group.to.tabId, seats: group.episodes.length, outcome }, 'held-input: Scrum Master line');
  }

  private async sendPush(pushes: { episode: IEpisode; reason: TPushReason }[], now: number): Promise<void> {
    const episodes = pushes.map((p) => p.episode);
    try {
      await this.deps.push(episodes.map((e) => e.seat), await this.text(episodes, now, 'past-lead', new Map(pushes.map((p) => [p.episode, p.reason]))));
    } catch (err) {
      log.warn({ seats: episodes.length, err: err instanceof Error ? err.message : String(err) }, 'held-input owner push failed; the next tick tries again');
      return;
    }
    for (const episode of episodes) episode.escalated = true;
    log.warn({ seats: episodes.length, reasons: pushes.map((p) => p.reason) }, 'held-input: owner push');
  }

  /** One route; a throw counts as not ready (tried again, backing off). */
  private async route(group: IGroup, text: string): Promise<THeldRouteOutcome> {
    try {
      return await this.deps.route(group.to, text, group.episodes.map((e) => e.seat));
    } catch (err) {
      log.warn({ to: group.to.tabId, err: err instanceof Error ? err.message : String(err) }, 'held-input line not sent');
      return 'not-ready';
    }
  }

  /** One seat: the whole line. Several: one line naming up to HELD_INPUT_NAMES_MAX of them, and counting the rest. */
  private async text(episodes: readonly IEpisode[], now: number, kind: 'lead' | 'past-lead', reasons?: ReadonlyMap<IEpisode, TPushReason>): Promise<string> {
    const tail = 'purplemux does not answer, dismiss or send anything in it.';
    if (episodes.length === 1) {
      const [episode] = episodes;
      const { seat } = episode;
      return [
        ...(await this.facts(episode, now, kind, reasons?.get(episode))),
        `Read it with: purplemux tab result -w ${seat.workspaceId} ${seat.tabId}, then answer it in that tab or with tab send.`,
        tail,
      ].join(' ');
    }
    const shown = episodes.slice(0, HELD_INPUT_NAMES_MAX);
    // Each named seat carries its own command, and the rest one `tab list` per workspace: no placeholder (#232 r2 nit).
    const clauses = await Promise.all(shown.map(async (e) => [
      ...(await this.facts(e, now, kind, reasons?.get(e), true)),
      `Read it with: purplemux tab result -w ${e.seat.workspaceId} ${e.seat.tabId}.`,
    ].join(' ')));
    const rest = episodes.slice(shown.length);
    const lists = [...new Set(rest.map((e) => e.seat.workspaceId))].map((ws) => `purplemux tab list -w ${ws}`);
    return [
      `[purplemux held-input] ${episodes.length} seats are held.`,
      clauses.map((c, i) => `(${i + 1}) ${c}`).join(' '),
      ...(rest.length > 0
        ? [`And ${rest.length} more held ${rest.length === 1 ? 'seat' : 'seats'}: ${lists.join(', ')} ${lists.length === 1 ? 'shows' : 'show'} each one's state.`]
        : []),
      'Answer each in its tab or with tab send. purplemux does not answer, dismiss or send anything in them.',
    ].join(' ');
  }

  /** The sentences about one seat. `clause`: inside a line for several seats (no line prefix). */
  private async facts(episode: IEpisode, now: number, kind: 'lead' | 'past-lead', reason: TPushReason | undefined, clause = false): Promise<string[]> {
    const { seat } = episode;
    const reading = this.reading(episode);
    const minutes = Math.round((now - episode.since) / MIN);
    const head = `${who(seat)} has waited ${minutes} min at ${reading ? heldPart(reading) : 'a screen no longer read'}.`;
    const parts = [clause ? head : `[purplemux held-input] ${head}`];
    if (episode.acrossRestart) parts.push('It was held when the server started again, so it may be from before the restart.');
    if (episode.uncertain.length > 0) {
      const lines = episode.uncertain.length === 1 ? '1 line' : `${episode.uncertain.length} lines`;
      parts.push(`purplemux typed ${lines} to it before the stop and cannot tell if they were sent (${episode.uncertain.join(', ')}).`);
    }
    if (!clause) {
      const stranded = await this.deps.stranded?.(seat).catch(() => null) ?? null;
      if (stranded) parts.push(`${stranded === 1 ? '1 line waits' : `${stranded} lines wait`} behind it.`);
    }
    if (kind === 'past-lead') {
      const lead = episode.lead;
      if (lead?.notReadyUntil !== undefined) {
        const tried = Math.round((lead.notReadyUntil - lead.at) / MIN);
        // Not ready: its state or screen (a dialog, a permission prompt, typed text) or a rotation hold (#232 r2 nit).
        parts.push(`Its lead ${who(lead.to)} could not be told for ${tried} min: it was never ready to take a line (at a dialog, a permission prompt or typed text, or mid-rotation).`);
      } else if (lead) {
        parts.push(`Its lead ${who(lead.to)} was told ${Math.round((now - lead.at) / MIN)} min ago (${lead.typed ? 'typed' : 'not typed'}).`);
      } else if (episode.noLead) {
        parts.push('It has no lead to tell.');
      }
      if (reason === 'scrum-master-not-told' && episode.scrumMaster && episode.scrumMasterTries) {
        const tried = Math.round((now - episode.scrumMasterTries.first) / MIN);
        parts.push(`The Scrum Master ${who(episode.scrumMaster)} could not be told for ${tried} min.`);
      }
    }
    return parts;
  }
}

const add = (groups: Map<string, IGroup>, to: IHeldTarget, episode: IEpisode): void => {
  const group = groups.get(to.tabId) ?? { to, episodes: [] };
  group.episodes.push(episode);
  groups.set(to.tabId, group);
};

/** One more failed try: the next waits 30 s, then 2 min, then 5 min. */
const retried = (tries: ITries | null, now: number): ITries => {
  const count = (tries?.tries ?? 0) + 1;
  return { first: tries?.first ?? now, tries: count, next: now + HELD_INPUT_RETRY_MS[Math.min(count, HELD_INPUT_RETRY_MS.length) - 1] };
};

/**
 * The owner's push route for a hold past the lead with no Scrum Master to tell: the notification dispatcher's
 * work-stalled alert carrying the line, as G2's composer-held alarm used (SO-6's no-orchestrator route).
 */
export const defaultHeldInputPush = async (seats: readonly IHeldSeat[], text: string): Promise<void> => {
  const [seat] = seats;
  if (!seat) return;
  const [{ alertFor }, { getNotificationDispatcher }, { getWorkspaceById }] = await Promise.all([
    import('@/lib/alert-policy'),
    import('@/lib/notification-dispatcher'),
    import('@/lib/workspace-store'),
  ]);
  const workspace = await getWorkspaceById(seat.workspaceId).catch(() => null);
  await getNotificationDispatcher().dispatch(alertFor({
    kind: 'work-stalled',
    tabId: seat.tabId,
    workspaceId: seat.workspaceId,
    workspaceName: workspace?.name ?? seat.workspaceId,
    tabName: seat.tabName ?? seat.tabId,
    providerId: 'claude',
    isOrchestrator: workspace?.orchestration?.orchestratorTabId === seat.tabId,
    at: Date.now(),
    detail: text,
  }));
};

import { promptTextOf, TYPED_COMPOSER_TEXT } from '@/lib/composer-hold-alarm';
import { paneAsSeen, plainPaneShowsOptionList, readComposer } from '@/lib/composer-readiness';
import { createLogger } from '@/lib/logger';
import type { TPanelType } from '@/types/terminal';

// Owner desk order, item 2, fault 1 (prompt stalls; measured 30 Nov to 4 Dec: 45 incidents, ~1,884 lost seat-minutes).
// A seat at a dialog, or behind a held composer, waited 1.5 to 5 hours: its needs-input nudge reached the lead once, as
// a digest behind the coordinator window, and nothing repeated it or went past the lead. This watch keeps one episode
// per tab while the tab is held, and sends ONE line to its lead at T1 and ONE line to the selected Scrum Master T2 later
// (the owner's push only when no Scrum Master is selected or its tab is gone). purplemux never answers, dismisses or
// sends anything in the held tab (lead ruling 4: not even its own line typed before a restart).

const log = createLogger('held-input');

/** T1 (lead ruling 2): the seat's lead hears of a hold this long. G2 measured 5 min as room for a short answer. */
export const HELD_INPUT_LEAD_MS = 5 * 60_000;
/** T2 (lead ruling 2): the selected Scrum Master hears of a hold still open this long after the lead line. */
export const HELD_INPUT_ESCALATE_MS = 20 * 60_000;
/**
 * A lead line that was not typed (a held or failed paste) escalates this long after it, not T2; a lead that was not ready
 * to be typed into is tried again each tick for this long.
 */
export const HELD_INPUT_UNDELIVERED_MS = 10 * 60_000;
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
   * One urgent `held-input` line to `to`. `typed`: it went into the composer. `not-typed`: it was logged and the paste
   * failed or was held. `not-ready`: the target is not at an empty composer (a dialog of its own, a permission prompt,
   * typed text), so nothing was typed or logged, and the step tries again at the next tick. A throw is the same.
   */
  route: (to: IHeldTarget, text: string, seat: IHeldSeat) => Promise<THeldRouteOutcome>;
  /** The owner's push route (SO-6's no-orchestrator route, as G2 used). */
  push: (seat: IHeldSeat, text: string) => Promise<void>;
  /** How many inbox lines wait for the seat; null when unknown. */
  stranded?: (seat: IHeldSeat) => Promise<number | null>;
}

interface IEpisode {
  seat: IHeldSeat;
  since: number;
  state: THeld | null;
  composer: { reading: THeld; at: number } | null;
  acrossRestart: boolean;
  /** The lead line: when it was typed, or the first try and the last try when the lead was never ready. */
  lead: { to: IHeldTarget; at: number; typed: boolean; notReadyUntil?: number } | null;
  /** The first try at a lead that was not ready, while the step still tries it. */
  leadWaitSince: number | null;
  /** The T1 step ran and found no lead: its one line went past the lead. */
  noLead: boolean;
  escalated: boolean;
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
  private readonly uncertain = new Map<string, string[]>();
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
    this.uncertain.set(tabId, [...(this.uncertain.get(tabId) ?? []), ...ids]);
  }

  /** Forget every tab not in `live`: a closed tab holds nothing. */
  forgetAllBut(live: ReadonlySet<string>): void {
    for (const tabId of [...this.episodes.keys()]) {
      if (!live.has(tabId)) this.episodes.delete(tabId);
    }
  }

  openEpisodes(): number {
    return this.episodes.size;
  }

  /** One step per open episode: close the ones no longer held, send what is due. One tick at a time. */
  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      for (const episode of [...this.episodes.values()]) {
        const reading = this.reading(episode);
        if (!reading) {
          this.close(episode);
          continue;
        }
        try {
          await this.step(episode, reading);
        } catch (err) {
          log.warn({ tabId: episode.seat.tabId, err: err instanceof Error ? err.message : String(err) }, 'held-input line not sent; the next tick tries again');
        }
      }
    } finally {
      this.running = false;
    }
  }

  private firstAfterBoot(seen: Set<string>, seat: IHeldSeat, reading: THeldReading): boolean {
    if (seen.has(seat.tabId)) return false;
    seen.add(seat.tabId);
    return reading.held && this.deps.now() - this.options.bootAt <= HELD_INPUT_SCAN_MS;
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
    const episode: IEpisode = {
      seat, since: this.deps.now(), state: null, composer: null, acrossRestart: false, lead: null, leadWaitSince: null, noLead: false,
      escalated: false,
    };
    this.episodes.set(seat.tabId, episode);
    return episode;
  }

  private close(episode: IEpisode): void {
    this.episodes.delete(episode.seat.tabId);
    if (episode.lead || episode.noLead) {
      this.uncertain.delete(episode.seat.tabId);
      log.info({ tabId: episode.seat.tabId, heldMin: Math.round((this.deps.now() - episode.since) / MIN) }, 'held-input episode ended');
    }
  }

  /** What holds the episode now: the state, else a composer reading that is not stale; null when nothing does. */
  private reading(episode: IEpisode): THeld | null {
    if (episode.state) return episode.state;
    const composer = episode.composer;
    return composer && this.deps.now() - composer.at <= HELD_INPUT_STALE_MS ? composer.reading : null;
  }

  private async step(episode: IEpisode, reading: THeld): Promise<void> {
    const now = this.deps.now();
    if (!episode.lead && !episode.noLead) {
      if (now - episode.since < HELD_INPUT_LEAD_MS) return;
      const lead = await this.deps.leadOf(episode.seat);
      if (!lead) {
        await this.escalate(episode, reading, now, true);
        if (episode.escalated) episode.noLead = true;
        return;
      }
      const outcome = await this.deps.route(lead, await this.text(episode, reading, now, null, false), episode.seat);
      if (outcome === 'not-ready') {
        const waitSince = episode.leadWaitSince ?? now;
        episode.leadWaitSince = waitSince;
        if (now - waitSince < HELD_INPUT_UNDELIVERED_MS) return;
        episode.lead = { to: lead, at: waitSince, typed: false, notReadyUntil: now };
        log.warn({ tabId: episode.seat.tabId, lead: lead.tabId, what: reading.what }, 'held-input: the lead was never ready to be typed into');
        return;
      }
      episode.lead = { to: lead, at: now, typed: outcome === 'typed' };
      log.warn({ tabId: episode.seat.tabId, lead: lead.tabId, outcome, what: reading.what }, 'held-input: the lead is told');
      return;
    }
    if (episode.escalated || !episode.lead) return;
    const since = now - episode.lead.at;
    if (since >= HELD_INPUT_ESCALATE_MS || (!episode.lead.typed && since >= HELD_INPUT_UNDELIVERED_MS)) {
      await this.escalate(episode, reading, now);
    }
  }

  /** The line past the lead: to the selected Scrum Master, else the owner's push. `noLead`: the seat has no lead. */
  private async escalate(episode: IEpisode, reading: THeld, now: number, noLead = false): Promise<void> {
    const text = await this.text(episode, reading, now, episode.lead, noLead);
    const scrumMaster = await this.deps.scrumMaster(episode.seat);
    if (scrumMaster) {
      const outcome = await this.deps.route(scrumMaster, text, episode.seat);
      // A Scrum Master at a dialog of its own is tried again at the next tick; the owner push is not its fallback.
      if (outcome === 'not-ready') return;
      log.warn({ tabId: episode.seat.tabId, to: scrumMaster.tabId, outcome, what: reading.what }, 'held-input: the Scrum Master is told');
    } else {
      await this.deps.push(episode.seat, text);
      log.warn({ tabId: episode.seat.tabId, what: reading.what }, 'held-input: no Scrum Master selected or its tab is gone; the owner push is sent');
    }
    episode.escalated = true;
  }

  private async text(episode: IEpisode, reading: THeld, now: number, lead: IEpisode['lead'], noLead: boolean): Promise<string> {
    const { seat } = episode;
    const minutes = Math.round((now - episode.since) / MIN);
    const parts = [`[purplemux held-input] ${who(seat)} has waited ${minutes} min at ${heldPart(reading)}.`];
    if (episode.acrossRestart) parts.push('It was held when the server started again, so it may be from before the restart.');
    const uncertain = this.uncertain.get(seat.tabId) ?? [];
    if (uncertain.length > 0) {
      const lines = uncertain.length === 1 ? '1 line' : `${uncertain.length} lines`;
      parts.push(`purplemux typed ${lines} to it before the stop and cannot tell if they were sent (${uncertain.join(', ')}).`);
    }
    const stranded = await this.deps.stranded?.(seat).catch(() => null) ?? null;
    if (stranded) parts.push(`${stranded === 1 ? '1 line waits' : `${stranded} lines wait`} behind it.`);
    if (lead?.notReadyUntil !== undefined) {
      const tried = Math.round((lead.notReadyUntil - lead.at) / MIN);
      parts.push(`Its lead ${who(lead.to)} could not be told for ${tried} min: it was not at an empty composer.`);
    } else if (lead) {
      const ago = Math.round((now - lead.at) / MIN);
      parts.push(`Its lead ${who(lead.to)} was told ${ago} min ago (${lead.typed ? 'typed' : 'not typed'}).`);
    } else if (noLead) {
      parts.push('It has no lead to tell.');
    }
    parts.push(`Read it with: purplemux tab result -w ${seat.workspaceId} ${seat.tabId}, then answer it in that tab or with tab send.`);
    parts.push('purplemux does not answer, dismiss or send anything in it.');
    return parts.join(' ');
  }
}

/**
 * The owner's push route for a hold past the lead with no Scrum Master to tell: the notification dispatcher's
 * work-stalled alert carrying the line, as G2's composer-held alarm used (SO-6's no-orchestrator route).
 */
export const defaultHeldInputPush = async (seat: IHeldSeat, text: string): Promise<void> => {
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

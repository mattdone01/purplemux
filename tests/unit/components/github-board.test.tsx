import fs from 'fs';
import path from 'path';
import { renderToStaticMarkup } from 'react-dom/server';
import { SWRConfig } from 'swr';
import { describe, expect, it } from 'vitest';
import GithubBoard, { GITHUB_BOARD_REFRESH_MS, GITHUB_BOARD_URL, GithubBoardContent, niceMax } from '@/components/features/mission-control/github-board';
import type { IGithubBoardContentProps } from '@/components/features/mission-control/github-board';
import {
  OLD_STAT_TEXT, aedtDay, closeTimeText, durationStatText, durationText, inProgressText, medianCellText, inProgressTotal, netText, readAgeText, readErrorLabel, repoStateLabel, waitReasonLabel, windowLabel,
} from '@/components/features/mission-control/github-board-model';
import { windowMetrics } from '@/lib/github-board/metrics';
import type { IGithubBoard, IGithubBoardResponse, IGithubDurationStat, IGithubItemRow, IGithubRepoBoard, IGithubWindowMetrics } from '@/types/github-board';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2026, 11, 1, 22, 45);

/** `count` items that ended an hour ago and took `took` each. */
const ended = (count: number, took: number) => Array.from({ length: count }, (_, k) => ({ start: NOW - HOUR - k - took, end: NOW - HOUR - k }));

/** Each window: 12 opened and 1 closed unmerged pull requests, 10 merged in 4 h each; issues as given (null: turned off). */
const windows = (opened: number | null, closed: number | null) => (['24h', '7d', '30d'] as const).map((w) => windowMetrics(w, NOW, {
  issuesOpened: opened, prsOpened: 12, prsClosedUnmerged: 1,
}, { merged: ended(10, 4 * HOUR), closed: closed === null ? null : ended(closed, HOUR) }));

const repo = (over: Partial<IGithubRepoBoard> = {}): IGithubRepoBoard => ({
  repo: 'NomuPay/treasury-management', state: 'data', reason: null, readAt: NOW, issuesEnabled: true, openIssues: 166, openPrs: 42,
  issuesInProgress: 105, issuesInProgressAtLeast: false,
  windows: windows(329, 265), milestonesMore: 0,
  milestones: [{ title: 'QA validation', url: 'https://github.com/NomuPay/treasury-management/milestone/5', dueOn: NOW - DAY, open: 18, closed: 42, percentDone: 70, overdue: true }],
  ...over,
});

const item = (n: number, over: Partial<IGithubItemRow> = {}): IGithubItemRow => ({
  repo: 'mattdone01/purplemux', number: n, title: `Item ${n}`, url: `https://github.com/mattdone01/purplemux/pull/${n}`, kind: 'pr',
  createdAt: NOW - 2 * DAY, updatedAt: NOW - 30 * HOUR, reasons: [], ...over,
});

const boardOf = (over: Partial<IGithubBoard> = {}): IGithubBoard => ({
  readAt: NOW - 4 * 60_000, readAs: 'mattdone-ai', ownerLogin: 'mattdone01',
  watched: ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile'],
  readCovers: ['NomuPay/treasury-management', 'mattdone01/purplemux-mobile'],
  repos: [repo(), {
    repo: 'mattdone01/purplemux-mobile', state: 'refused', readAt: null, issuesEnabled: null, openIssues: null, openPrs: null, issuesInProgress: null,
    issuesInProgressAtLeast: false, windows: null,
    milestones: null, milestonesMore: 0, reason: 'mattdone-ai cannot read mattdone01/purplemux-mobile: GitHub answered "Could not resolve" (missing, private, or no access)',
  }],
  totals: windows(329, 265), totalsReason: null, totalsExclude: ['mattdone01/purplemux-mobile'],
  waitingForMe: { data: {
    prs: { rows: [item(98, { reasons: ['review-requested', 'assigned'] })], total: 1, truncated: false },
    issues: { rows: [], total: 0, truncated: false },
  }, reason: null },
  noActivity: { data: { rows: [item(55, { updatedAt: NOW - 20 * DAY }), item(3001, { updatedAt: NOW - 30 * HOUR })], total: 15, truncated: true }, reason: null },
  daily: { data: Array.from({ length: 30 }, (_, i) => ({ dayStart: NOW - (29 - i) * DAY, opened: i, closed: 2 * i })), reason: null },
  lastError: null, nextReadAt: NOW + 6 * 60_000, servedAt: NOW,
  ...over,
});

const render = (props: Partial<IGithubBoardContentProps> = {}) => renderToStaticMarkup(
  <GithubBoardContent response={{ board: boardOf(), watchVersion: 3 }} error={null} onRetry={() => {}} onAdd={async () => true}
    onRemove={() => {}} pending={false} changeError={null} selectedWindow="7d" onWindow={() => {}} {...props} />,
);

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('GitHub board words', () => {
  it('every token goes through a label map with a neutral fallback, prototype-safe', () => {
    expect(windowLabel('7d')).toBe('Last 7 days');
    expect(windowLabel('constructor')).toBe('Window not in the label map');
    expect(repoStateLabel('refused')).toBe('Not readable');
    expect(repoStateLabel('toString')).toBe('State not in the label map');
    expect(waitReasonLabel('review-requested')).toBe('review requested');
    expect(waitReasonLabel('__proto__')).toBe('other reason');
    expect(readErrorLabel('rate-limited')).toBe('GitHub rate limit');
    expect(readErrorLabel('hasOwnProperty')).toBe('the read failed');
  });

  it('durations say they are exact and how many they cover; none in the window says so, never 0', () => {
    expect(durationText(30_000)).toBe('<1m');
    expect(durationText(3 * HOUR + 5 * 60_000)).toBe('3h 05m');
    expect(durationStatText({ count: 169, medianMs: 3 * HOUR, p90Ms: 9 * HOUR })).toBe('median 3h 00m · p90 9h 00m (exact: all 169)');
    expect(durationStatText({ count: 0, medianMs: null, p90Ms: null })).toBe('none in the window');
  });

  it('a stat from a version 1 cache file (sampled: no count) is not available, never "exact: all undefined" (review r4)', () => {
    const v1 = { sampleSize: 18, ofTotal: 173, medianMs: 3 * HOUR, p90Ms: 9 * HOUR } as unknown as IGithubDurationStat;
    expect(durationStatText(v1)).toBe(OLD_STAT_TEXT);
    expect(OLD_STAT_TEXT).toBe('not available: from a read before exact durations; the next read replaces it');
    expect(medianCellText(v1)).toBe('—');
    expect(medianCellText({ count: 3, medianMs: HOUR, p90Ms: HOUR })).toBe('1h 00m');
    const old = (w: IGithubWindowMetrics): IGithubWindowMetrics => ({ ...w, timeToMerge: v1, timeToCloseIssue: v1 });
    const t = text(render({ response: { board: boardOf({ repos: [repo({ windows: windows(329, 265).map(old) })], totals: windows(329, 265).map(old) }), watchVersion: 3 } }));
    expect(t).not.toContain('undefined');
    expect(t).toContain(OLD_STAT_TEXT);
  });

  it('the read age: in progress, read with its age in AEDT, stale after a failed read, failed before any read', () => {
    expect(readAgeText({ readAt: null, lastError: null, servedAt: NOW })).toEqual({ text: 'first read of GitHub in progress', stale: false });
    expect(readAgeText({ readAt: NOW - 4 * 60_000, lastError: null, servedAt: NOW })).toEqual({ text: 'read Wed 2 Dec 09:41 AEDT (4m ago)', stale: false });
    const failed = { code: 'timeout', message: 'gh timed out', at: NOW, retryAt: null };
    expect(readAgeText({ readAt: NOW - HOUR, lastError: failed, servedAt: NOW }).text)
      .toBe('read Wed 2 Dec 08:45 AEDT (1h 00m ago); the read at Wed 2 Dec 09:45 AEDT failed: GitHub did not answer in time (gh timed out)');
    expect(readAgeText({ readAt: null, lastError: failed, servedAt: NOW })).toEqual({ text: 'not read: GitHub did not answer in time (gh timed out)', stale: true });
    expect(aedtDay(NOW)).toBe('Wed 2 Dec');
  });

  it('in progress sums the readable repositories, says ≥ for a lower bound, and is not available when none is', () => {
    expect(inProgressTotal([repo(), repo({ issuesInProgress: 4 })])).toBe('109');
    expect(inProgressTotal([repo(), repo({ issuesInProgress: 4, issuesInProgressAtLeast: true })])).toBe('≥ 109');
    expect(inProgressTotal([repo({ state: 'refused', issuesInProgress: null })])).toBeNull();
    expect(inProgressTotal([repo({ issuesEnabled: false, issuesInProgress: null })])).toBeNull();
    expect(inProgressText(repo({ issuesInProgress: 7, issuesInProgressAtLeast: true }))).toBe('≥ 7');
    expect(inProgressText(repo({ issuesInProgress: null }))).toBe('—');
  });

  it('the y axis tops at 1, 2 or 5 times a power of ten', () => {
    expect(niceMax(0)).toBe(1);
    expect(niceMax(7)).toBe(10);
    expect(niceMax(58)).toBe(100);
    expect(niceMax(195)).toBe(200);
    expect(niceMax(400)).toBe(500);
  });
});

describe('the GitHub board view', () => {
  it('loading: skeletons with a screen-reader sentence and the previous-board link, never an empty board', () => {
    const html = render({ response: undefined });
    expect(html).toContain('data-github-board');
    expect(html).toContain('Loading the GitHub board…');
    expect(html).toContain('href="/mission-control?view=legacy-board"');
    expect(html).not.toContain('data-gh-section');
  });

  it('a failed first load is an alert with Retry; a failed refresh keeps the last answer', () => {
    const failed = render({ response: undefined, error: 'HTTP 502' });
    expect(failed).toContain('role="alert"');
    expect(text(failed)).toContain('The GitHub board could not load: HTTP 502.');
    expect(failed).toContain('Retry');
    const kept = render({ error: 'HTTP 502' });
    expect(text(kept)).toContain('Live refresh failed: HTTP 502. Showing the last answer.');
    expect(kept).toContain('data-gh-repo="NomuPay/treasury-management"');
  });

  it('the red flag: a red tile with the numbers and the ratio', () => {
    const html = render();
    expect(html).toMatch(/data-gh-tile="issue-flow" data-tone="red"/);
    expect(text(html)).toContain('Red flag: more issues opened than closed');
    expect(text(html)).toContain('329 opened vs 265 closed — 1.24× · net +64');
    const calm = render({ response: { board: boardOf({ totals: windows(3, 5) }), watchVersion: 3 } });
    expect(calm).toMatch(/data-gh-tile="issue-flow" data-tone="neutral"/);
    expect(text(calm)).toContain('3 opened vs 5 closed — 0.60× · net -2');
  });

  it('the tiles: in progress with its rule, pull requests, and the exact durations with their count', () => {
    const t = text(render());
    expect(t).toContain('Issues in progress (open now) 105 open issues labelled in-progress, in progress or wip, or with an open linked pull request');
    expect(t).toContain('12 opened · 10 merged · 1 closed unmerged');
    expect(t).toContain('median 4h 00m · p90 4h 00m (exact: all 10)');
    expect(t).not.toContain('sample');
    expect(t).toContain('not counted: mattdone01/purplemux-mobile');
  });

  it('a refused repository is a refusal row with the reason, never zeros, and can still be removed', () => {
    const html = render();
    const row = html.slice(html.indexOf('data-gh-repo="mattdone01/purplemux-mobile"'));
    const cells = row.slice(0, row.indexOf('</tr>'));
    expect(cells).toContain('data-gh-repo-state="refused"');
    expect(text(cells)).toContain('Not readable: mattdone-ai cannot read mattdone01/purplemux-mobile: GitHub answered "Could not resolve" (missing, private, or no access)');
    expect(cells).not.toMatch(/>0</);
    expect(cells).toContain('aria-label="Stop watching mattdone01/purplemux-mobile"');
  });

  it('a repository with issues turned off says so in place of its issue figures, and the totals name it (review r1, finding 4)', () => {
    const off = repo({ repo: 'mattdone01/purplemux', issuesEnabled: false, openIssues: null, issuesInProgress: null, milestones: [], windows: windows(null, null) });
    const html = render({ response: { board: boardOf({ repos: [repo(), off] }), watchVersion: 3 } });
    const row = html.slice(html.indexOf('data-gh-repo="mattdone01/purplemux"'));
    const cells = row.slice(0, row.indexOf('</tr>'));
    expect(text(cells)).toContain('Issues are turned off on GitHub');
    expect(text(cells)).not.toContain('0 opened vs 0 closed');
    expect(text(html)).toContain('issues turned off: mattdone01/purplemux');
  });

  it('totals with null issue figures (no repository read has issues on) say not available, never 0 or a flag (MC-1b)', () => {
    const off = repo({ repo: 'mattdone01/purplemux', issuesEnabled: false, openIssues: null, issuesInProgress: null, milestones: [], windows: windows(null, null) });
    const html = render({ response: { board: boardOf({ repos: [off], totals: windows(null, null) }), watchVersion: 3 } });
    expect(html).toMatch(/data-gh-tile="issue-flow" data-tone="neutral"/);
    const flow = text(html.slice(html.indexOf('data-gh-tile="issue-flow"'), html.indexOf('data-gh-tile="in-progress"')));
    expect(flow).toContain('Issues opened vs closed not available: no repository read has issues turned on');
    expect(flow).not.toContain('net');
    const close = text(html.slice(html.indexOf('data-gh-tile="close-time"')));
    expect(close).toContain('Time to close an issue not available: no repository read has issues turned on');
    expect(text(html)).not.toContain('0 opened');
    expect(netText(null)).toBe('—');
    expect(closeTimeText(null)).toBe('not available: no repository read has issues turned on');
  });

  it('a repository row reads the selected window', () => {
    const day = render({ selectedWindow: '24h', response: { board: boardOf({ repos: [repo({ windows: [windowMetrics('24h', NOW, { issuesOpened: 1, prsOpened: 0, prsClosedUnmerged: 0 }, { merged: [], closed: ended(4, HOUR) }), ...windows(9, 1).slice(1)] })] }), watchVersion: 0 } });
    expect(text(day)).toContain('1 opened vs 4 closed — 0.25×');
    expect(day).toMatch(/aria-pressed="true"[^>]*data-gh-window="24h"/);
  });

  it('no totals says why, never zeros', () => {
    const t = text(render({ response: { board: boardOf({ totals: null, totalsReason: 'the watched list changed after the last read; totals return with the next read' }), watchVersion: 3 } }));
    expect(t).toContain('Not available: the watched list changed after the last read; totals return with the next read.');
  });

  it('waiting for me: each row with repo, number, title, reasons, age and a link; an empty list says so', () => {
    const html = render();
    const t = text(html);
    expect(t).toContain('Waiting for mattdone01');
    expect(t).toContain('mattdone01/purplemux #98 Item 98 (review requested, assigned) age 2d 0h');
    expect(html).toContain('href="https://github.com/mattdone01/purplemux/pull/98"');
    expect(t).toContain('No open issue is assigned to mattdone01.');
  });

  it('a section GitHub could not answer says not available with the reason', () => {
    const t = text(render({ response: { board: boardOf({
      waitingForMe: { data: null, reason: 'GitHub could not answer the waiting-for-you searches: timed out' },
      daily: { data: null, reason: 'GitHub could not answer the daily series (d3_o): timed out' },
    }), watchVersion: 3 } }));
    expect(t).toContain('Not available: GitHub could not answer the waiting-for-you searches: timed out.');
    expect(t).toContain('Not available: GitHub could not answer the daily series (d3_o): timed out.');
  });

  it('no activity: idle time per row, over 72 h flagged red, and the cut list says so', () => {
    const html = render();
    const t = text(html);
    expect(t).toContain('15 open pull requests with no update for over 24 h; 1 shown over 72 h · showing 2 of 15.');
    expect(t).toContain('idle 20d 0h (over 72 h)');
    expect(t).toContain('idle 30h 00m');
    expect(html.match(/data-gh-idle-flag/g)).toHaveLength(1);
  });

  it('milestones: due date in AEDT, counts, % done, overdue in red; a repository with none says so', () => {
    const html = render();
    expect(text(html)).toContain('QA validation due Tue 1 Dec · overdue 18 open · 42 closed · 70% done');
    expect(html).toContain('data-gh-milestone-overdue');
    expect(text(render({ response: { board: boardOf({ repos: [repo({ milestones: [] })] }), watchVersion: 0 } }))).toContain('No open milestone.');
  });

  it('the daily chart: two 2 px lines, a legend with totals, end labels, a hover layer and a table view', () => {
    const html = render();
    expect(html.match(/<polyline/g)).toHaveLength(2);
    expect(html).toContain('stroke-width="2"');
    expect(text(html)).toContain('Opened (435 in 30 days)');
    expect(text(html)).toContain('Closed (870 in 30 days)');
    expect(text(html)).toContain('Opened 29');
    expect(text(html)).toContain('Closed 58');
    expect(html.match(/data-gh-day=/g)).toHaveLength(30);
    expect(html).toContain('Table view');
    expect(html).toContain('aria-label="Issues opened and closed per AEDT day, last 30 days: 435 opened, 870 closed."');
  });

  it('the header: what was read, as whom, and when the next read runs; a failed read turns it amber', () => {
    const t = text(render());
    expect(t).toContain('2 watched repositories · read as mattdone-ai · next read Wed 2 Dec 09:51 AEDT');
    expect(t).toContain('read Wed 2 Dec 09:41 AEDT (4m ago)');
    const failed = render({ response: { board: boardOf({ lastError: { code: 'rate-limited', message: 'API rate limit exceeded', at: NOW, retryAt: NOW + HOUR } }), watchVersion: 3 } });
    expect(failed).toMatch(/text-ui-amber[^>]*data-gh-read-age/);
    expect(text(failed)).toContain('GitHub rate limit: the next read waits until Wed 2 Dec 10:45 AEDT.');
  });

  it('add a repository: the form, and a refused change shows the server\'s reason', () => {
    const html = render({ changeError: 'Not added: NomuPay/engineering is already watched' });
    expect(html).toContain('aria-label="Repository to watch"');
    expect(text(html)).toContain('Not added: NomuPay/engineering is already watched');
  });

  it('no wire token reaches the face', () => {
    const t = text(render());
    for (const token of ['review-requested', 'not-read', 'refused', 'rate-limited', '"7d"']) expect(t).not.toContain(token);
  });

  it('polls the server\'s cache every 60 s while visible, and writes only add and remove', () => {
    expect(GITHUB_BOARD_REFRESH_MS).toBe(60_000);
    expect(GITHUB_BOARD_URL).toBe('/api/mission-control/github-board');
    const source = fs.readFileSync(path.resolve(__dirname, '../../../src/components/features/mission-control/github-board.tsx'), 'utf-8');
    expect(source).toMatch(/refreshInterval: GITHUB_BOARD_REFRESH_MS, refreshWhenHidden: false/);
    expect(source.match(/method: '(POST|PUT|PATCH|DELETE)'/g)).toEqual(["method: 'POST'"]);
  });

  it('GithubBoard renders from the SWR cache', () => {
    const response: IGithubBoardResponse = { board: boardOf(), watchVersion: 3 };
    const html = renderToStaticMarkup(<SWRConfig value={{ provider: () => new Map() as never, fallback: { [GITHUB_BOARD_URL]: response } }}><GithubBoard /></SWRConfig>);
    expect(html).toContain('data-gh-repo="NomuPay/treasury-management"');
  });
});

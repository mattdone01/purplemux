import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { parseMounts } from '@/lib/mount-table';

interface ITab {
  tabId: string;
  workspaceId: string;
  name: string;
  panelType?: string;
  cliState?: string | null;
  lastEvent?: { name: string; at?: number } | null;
  busySince?: number | null;
}

interface IMidTurn { workspaceId: string; tabId: string; name: string; busyForS: number | null; reason: string }

interface IWaiting { workspaceId: string; tabId: string; name: string; waitingForS: number | null }

interface IQuietInput {
  tabs: ITab[];
  statuses: Record<string, Record<string, unknown>>;
  ownTabId: string | null;
  ignore: string[];
  now: number;
}

interface IHelpers {
  announceProgress: (status: unknown) => { delivered: number; settled: number; total: number };
  isDeployer: (body: unknown, workspaceId: string, tabId: string) => boolean;
  listShape: (tabs: ITab[]) => 'new' | 'old';
  agentTabs: (tabs: ITab[]) => ITab[];
  midTurnTabs: (input: IQuietInput) => IMidTurn[];
  waitingTabs: (input: IQuietInput) => IWaiting[];
  pickWorkspaceToken: (tabs: ITab[], tokens: Record<string, string>) => { workspaceId: string; token: string } | null;
  backupSqlite: (src: string, dst: string, modulePath: string) => Promise<void>;
  fuseMounts: (text: string) => Array<{ point: string; connection: string }>;
  mountConnections: (text: string) => string[];
}

const requireFromTest = createRequire(import.meta.url);
const helpers = requireFromTest('../../../scripts/deploy-live-helpers.cjs') as IHelpers;

const agent = (tabId: string, extra: Partial<ITab> = {}): ITab => ({
  tabId,
  workspaceId: 'ws-a',
  name: tabId,
  panelType: 'claude-code',
  ...extra,
});

describe('deploy-live helpers: announce progress', () => {
  it('counts delivered, settled (anything not queued) and total; an unreadable body settles nothing', () => {
    const { announceProgress } = helpers;
    expect(announceProgress({ recipients: [{ state: 'delivered' }, { state: 'held' }, { state: 'queued' }, { state: 'pruned' }] }))
      .toEqual({ delivered: 1, settled: 3, total: 4 });
    expect(announceProgress(null)).toEqual({ delivered: 0, settled: 0, total: 0 });
  });
});

describe('deploy-live helpers: the deployer role (token scoping)', () => {
  const held = (workspaceId: string, tabId: string) => ({ roles: [{ role: 'deployer', status: 'held', holder: { workspaceId, tabId, live: true } }] });

  it('names the tab only when the held deployer is exactly that workspace and tab', () => {
    expect(helpers.isDeployer(held('ws-a', 'tab-A'), 'ws-a', 'tab-A')).toBe(true);
    expect(helpers.isDeployer(held('ws-a', 'tab-A'), 'ws-a', 'tab-B')).toBe(false);
    expect(helpers.isDeployer(held('ws-a', 'tab-A'), 'ws-b', 'tab-A')).toBe(false);
    expect(helpers.isDeployer(held('ws-a', 'tab-A'), '', '')).toBe(false);
  });

  it('reads an unheld role, another role, no roles and a body that is not an object as no deployer', () => {
    expect(helpers.isDeployer({ roles: [{ role: 'deployer', status: 'unheld', reason: 'deployer-unset' }] }, 'ws-a', 'tab-A')).toBe(false);
    expect(helpers.isDeployer({ roles: [{ role: 'owner-chat', status: 'held', holder: { workspaceId: 'ws-a', tabId: 'tab-A' } }] }, 'ws-a', 'tab-A')).toBe(false);
    expect(helpers.isDeployer({}, 'ws-a', 'tab-A')).toBe(false);
    expect(helpers.isDeployer(null, 'ws-a', 'tab-A')).toBe(false);
    expect(helpers.isDeployer('roles', 'ws-a', 'tab-A')).toBe(false);
  });
});

describe('deploy-live helpers: list shape', () => {
  it('reads a list whose tabs carry the cliState key as the new shape', () => {
    expect(helpers.listShape([agent('tab-1', { cliState: null })])).toBe('new');
  });

  it('reads the b428f4d1 list (no cliState key) as the old shape', () => {
    expect(helpers.listShape([agent('tab-1')])).toBe('old');
  });

  it('keeps only agent panel types', () => {
    const tabs = [agent('tab-1'), agent('tab-2', { panelType: 'terminal' }), agent('tab-3', { panelType: 'codex-cli' })];
    expect(helpers.agentTabs(tabs).map((t) => t.tabId)).toEqual(['tab-1', 'tab-3']);
  });
});

describe('deploy-live helpers: mid-turn classification', () => {
  const base = { statuses: {}, ownTabId: null, ignore: [] as string[], now: 100_000 };

  it('counts a busy tab whose last event is not stop, with its busy time', () => {
    const tabs = [agent('tab-1', { cliState: 'busy', lastEvent: { name: 'prompt-submit' }, busySince: 40_000 })];
    expect(helpers.midTurnTabs({ ...base, tabs })).toEqual([
      { workspaceId: 'ws-a', tabId: 'tab-1', name: 'tab-1', busyForS: 60, reason: 'busy' },
    ]);
  });

  it('times a busy tab from its current prompt, not from a busySince that spans earlier WAITING turns', () => {
    const tabs = [agent('tab-1', { cliState: 'busy', lastEvent: { name: 'prompt-submit', at: 90_000 }, busySince: 10_000 })];
    expect(helpers.midTurnTabs({ ...base, tabs }).map((t) => t.busyForS)).toEqual([10]);
  });

  it('counts a busy tab with no last event (a restart lost it)', () => {
    const tabs = [agent('tab-1', { cliState: 'busy', lastEvent: null })];
    expect(helpers.midTurnTabs({ ...base, tabs }).map((t) => t.tabId)).toEqual(['tab-1']);
  });

  it('does not count a busy tab whose last event is stop (open background task)', () => {
    const tabs = [agent('tab-1', { cliState: 'busy', lastEvent: { name: 'stop' } })];
    expect(helpers.midTurnTabs({ ...base, tabs })).toEqual([]);
  });

  it('counts a busy tab from a list that carries no lastEvent key (an older server): fail safe', () => {
    const tabs = [agent('tab-1', { cliState: 'busy', busySince: 40_000 })];
    expect(helpers.midTurnTabs({ ...base, tabs })).toEqual([
      { workspaceId: 'ws-a', tabId: 'tab-1', name: 'tab-1', busyForS: 60, reason: 'busy' },
    ]);
    expect(helpers.waitingTabs({ ...base, tabs })).toEqual([]);
  });

  it('a WAITING-only fleet is quiet, and each WAITING tab is listed with the time since its stop', () => {
    const tabs = [
      agent('tab-sm', { cliState: 'busy', lastEvent: { name: 'stop', at: 70_000 }, busySince: 1 }),
      agent('tab-soak', { cliState: 'busy', lastEvent: { name: 'stop' }, workspaceId: 'ws-b' }),
    ];
    expect(helpers.midTurnTabs({ ...base, tabs })).toEqual([]);
    expect(helpers.waitingTabs({ ...base, tabs })).toEqual([
      { workspaceId: 'ws-a', tabId: 'tab-sm', name: 'tab-sm', waitingForS: 30 },
      { workspaceId: 'ws-b', tabId: 'tab-soak', name: 'tab-soak', waitingForS: null },
    ]);
  });

  it('a mix of WAITING and mid-turn tabs blocks on the mid-turn ones only', () => {
    const tabs = [
      agent('tab-w1', { cliState: 'busy', lastEvent: { name: 'stop' } }),
      agent('tab-m1', { cliState: 'busy', lastEvent: { name: 'prompt-submit' } }),
      agent('tab-w2', { cliState: 'busy', lastEvent: { name: 'stop' } }),
      agent('tab-m2', { cliState: 'busy', lastEvent: { name: 'session-start' } }),
      agent('tab-i', { cliState: 'idle', lastEvent: { name: 'stop' } }),
    ];
    expect(helpers.midTurnTabs({ ...base, tabs }).map((t) => t.tabId)).toEqual(['tab-m1', 'tab-m2']);
    expect(helpers.waitingTabs({ ...base, tabs }).map((t) => t.tabId)).toEqual(['tab-w1', 'tab-w2']);
  });

  it('the own tab and every --ignore-tab are left out of the WAITING listing too', () => {
    const waiting = { cliState: 'busy', lastEvent: { name: 'stop' } };
    const tabs = [agent('tab-own', waiting), agent('tab-x', waiting), agent('tab-y', { ...waiting, workspaceId: 'ws-b' })];
    const result = helpers.waitingTabs({ ...base, tabs, ownTabId: 'tab-own', ignore: ['ws-b/tab-y'] });
    expect(result.map((t) => t.tabId)).toEqual(['tab-x']);
  });

  it('old shape lists no WAITING tab: the per-tab status alone cannot prove one', () => {
    const tabs = [agent('tab-1')];
    const statuses = { 'tab-1': { cliState: 'busy', lastEvent: { name: 'stop' } } };
    expect(helpers.waitingTabs({ ...base, tabs, statuses })).toEqual([]);
    expect(helpers.midTurnTabs({ ...base, tabs, statuses }).map((t) => t.tabId)).toEqual(['tab-1']);
  });

  it('does not count idle, terminal or ready tabs', () => {
    const tabs = [
      agent('tab-1', { cliState: 'idle', lastEvent: null }),
      agent('tab-2', { cliState: 'ready-for-review', lastEvent: { name: 'stop' } }),
      agent('tab-3', { panelType: 'terminal', cliState: 'busy', lastEvent: null }),
    ];
    expect(helpers.midTurnTabs({ ...base, tabs })).toEqual([]);
  });

  it('excludes the own tab and every --ignore-tab ws/tab', () => {
    const busy = { cliState: 'busy', lastEvent: { name: 'prompt-submit' } };
    const tabs = [agent('tab-own', busy), agent('tab-x', busy), agent('tab-y', { ...busy, workspaceId: 'ws-b' })];
    const result = helpers.midTurnTabs({ ...base, tabs, ownTabId: 'tab-own', ignore: ['ws-b/tab-y'] });
    expect(result.map((t) => t.tabId)).toEqual(['tab-x']);
  });

  it('an --ignore-tab entry matches workspace and tab together', () => {
    const tabs = [agent('tab-x', { cliState: 'busy', lastEvent: null })];
    expect(helpers.midTurnTabs({ ...base, tabs, ignore: ['ws-other/tab-x'] }).map((t) => t.tabId)).toEqual(['tab-x']);
  });

  it('old shape: reads the per-tab status and counts every busy as mid-turn', () => {
    const tabs = [agent('tab-1'), agent('tab-2'), agent('tab-3')];
    const statuses = {
      'tab-1': { cliState: 'busy' },
      'tab-2': { cliState: 'idle' },
      'tab-3': { cliState: 'busy' },
    };
    const result = helpers.midTurnTabs({ ...base, tabs, statuses, ownTabId: 'tab-3' });
    expect(result).toEqual([{ workspaceId: 'ws-a', tabId: 'tab-1', name: 'tab-1', busyForS: null, reason: 'busy' }]);
  });

  it('old shape: a tab gone since the list is not mid-turn; an unreadable status is', () => {
    const tabs = [agent('tab-1'), agent('tab-2'), agent('tab-3')];
    const statuses = { 'tab-1': { gone: true }, 'tab-2': { error: 'HTTP 500' } };
    const result = helpers.midTurnTabs({ ...base, tabs, statuses });
    expect(result.map((t) => [t.tabId, t.reason])).toEqual([
      ['tab-2', 'status unreadable: HTTP 500'],
      ['tab-3', 'status unreadable: missing'],
    ]);
  });
});

describe('deploy-live helpers: workspace token for the health check', () => {
  it('prefers a workspace that has tabs', () => {
    const tabs = [agent('tab-1', { workspaceId: 'ws-b' })];
    expect(helpers.pickWorkspaceToken(tabs, { 'ws-a': 'ta', 'ws-b': 'tb' })).toEqual({ workspaceId: 'ws-b', token: 'tb' });
  });

  it('falls back to the first token, and to null when there is none', () => {
    expect(helpers.pickWorkspaceToken([], { 'ws-a': 'ta' })).toEqual({ workspaceId: 'ws-a', token: 'ta' });
    expect(helpers.pickWorkspaceToken([], {})).toBeNull();
  });
});

describe('deploy-live helpers: SQLite backup', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('copies rows that still sit in the WAL', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-live-bk-'));
    dirs.push(dir);
    const src = path.join(dir, 'live.sqlite');
    const live = new Database(src);
    live.pragma('journal_mode = WAL');
    live.pragma('wal_autocheckpoint = 0');
    live.exec('CREATE TABLE t (v INTEGER)');
    const insert = live.prepare('INSERT INTO t (v) VALUES (?)');
    for (let i = 0; i < 50; i += 1) insert.run(i);
    expect(fs.statSync(`${src}-wal`).size).toBeGreaterThan(0);

    const dst = path.join(dir, 'backup.sqlite');
    await helpers.backupSqlite(src, dst, requireFromTest.resolve('better-sqlite3'));

    const copy = new Database(dst, { readonly: true });
    expect(copy.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 50 });
    copy.close();
    live.close();
  });
});

describe('fuseMounts (later_restart_hung_mount)', () => {
  // One mount table in both of the kernel's forms (mountinfo for the script, mounts for src/lib/mount-table.ts), with each
  // of the four escapes (a space, a tab, a newline, a backslash), a mount listed twice, fusectl, and types that are not FUSE.
  const MOUNTS: Array<[majorMinor: string, point: string, type: string]> = [
    ['8:1', '/', 'ext4'],
    ['0:61', '/mnt/my\\040far', 'fuse.sshfs'],
    ['0:62', '/mnt/tab\\011here', 'fuse.sshfs'],
    ['0:63', '/mnt/new\\012line', 'fuse'],
    ['8:17', '/mnt/back\\134slash', 'fuseblk'],
    ['0:61', '/mnt/my\\040far', 'fuse.sshfs'],
    ['0:36', '/sys/fs/fuse/connections', 'fusectl'],
    ['0:30', '/tmp', 'tmpfs'],
  ];
  const MOUNTINFO = MOUNTS.map(([dev, point, type], i) => `${30 + i} 1 ${dev} / ${point} rw,relatime shared:${i} - ${type} src rw`).join('\n');
  const PROC_MOUNTS = MOUNTS.map(([, point, type]) => `src ${point} ${type} rw 0 0`).join('\n');

  it('reads mountinfo as src/lib/mount-table.ts reads mounts: the FUSE points, decoded the same, each once, with the connection', () => {
    const isFuse = (type: string) => type === 'fuse' || type === 'fuseblk' || type.startsWith('fuse.');
    const fromMountTable = [...new Set(parseMounts(PROC_MOUNTS).filter((m) => isFuse(m.type)).map((m) => m.point))];
    expect(helpers.fuseMounts(MOUNTINFO).map((m) => m.point)).toEqual(fromMountTable);
    // The connection folder is major<<20|minor: the fuseblk mount on 8:17 is 8388625.
    expect(helpers.fuseMounts(MOUNTINFO)).toEqual([
      { point: '/mnt/my far', connection: '61' },
      { point: '/mnt/tab\there', connection: '62' },
      { point: '/mnt/new\nline', connection: '63' },
      { point: '/mnt/back\\slash', connection: '8388625' },
    ]);
  });

  it('a point mounted twice is its last line: a FUSE mount over another FUSE mount, and a FUSE mount covered by another type', () => {
    const stacked = [
      '30 1 0:61 / /mnt/a rw - fuse.sshfs x rw', '31 1 0:64 / /mnt/a rw - fuse.sshfs y rw',
      '32 1 0:65 / /mnt/b rw - fuse.sshfs z rw', '33 1 0:30 / /mnt/b rw - tmpfs tmpfs rw',
    ].join('\n');
    expect(helpers.fuseMounts(stacked)).toEqual([{ point: '/mnt/a', connection: '64' }]);
  });

  it('every mount of any type names its connection, so a virtiofs or tmpfs mount is never a detached connection', () => {
    expect(helpers.mountConnections(MOUNTINFO)).toEqual(['8388609', '61', '62', '63', '8388625', '36', '30']);
  });

  it('a table with no FUSE mount gives none; fusectl is the control file system, not a mount to probe', () => {
    expect(helpers.fuseMounts('25 1 8:1 / / rw - ext4 /dev/sda1 rw\n34 25 0:36 / /sys/fs/fuse/connections rw - fusectl fusectl rw\n')).toEqual([]);
  });
});

#!/usr/bin/env node
// JSON and SQLite steps of scripts/deploy-live.sh. Pure functions are exported
// for the unit tests; the CLI below is what the shell script calls.

'use strict';

const fs = require('fs');
const path = require('path');

const AGENT_PANEL_TYPES = new Set(['claude-code', 'codex-cli', 'grok-cli', 'agy-cli']);

// b428f4d1 serves GET /api/cli/tabs without `cliState`; later servers always
// carry the key (null when unknown).
const listShape = (tabs) =>
  tabs.some((tab) => Object.prototype.hasOwnProperty.call(tab, 'cliState')) ? 'new' : 'old';

const agentTabs = (tabs) => tabs.filter((tab) => AGENT_PANEL_TYPES.has(tab.panelType));

const isExcluded = (tab, ownTabId, ignore) =>
  tab.tabId === ownTabId || ignore.includes(`${tab.workspaceId}/${tab.tabId}`);

const secondsSince = (at, now) => (typeof at === 'number' ? Math.max(0, Math.round((now - at) / 1000)) : null);

// The working predicate of ADR-0018 and story 38's is_working: busy after a stop is WAITING on
// background work, not mid-turn. A list without lastEvent (an older server) proves no stop.
const isWaiting = (tab) => tab.cliState === 'busy' && tab.lastEvent?.name === 'stop';

// busySince spans a whole chain of WAITING turns; a later prompt starts the current one (as fleet-status).
const turnStart = (tab) => {
  const prompt = tab.lastEvent?.name === 'prompt-submit' && typeof tab.lastEvent.at === 'number' ? tab.lastEvent.at : null;
  const stamps = [tab.busySince, prompt].filter((at) => typeof at === 'number');
  return stamps.length ? Math.max(...stamps) : null;
};

/**
 * Agent tabs that are mid-turn. New shape: `busy` and not WAITING. Old shape: the per-tab status
 * is the only state there is, so every `busy` counts, and a status that could not be read counts too.
 */
const midTurnTabs = ({ tabs, statuses, ownTabId, ignore, now }) => {
  const shape = listShape(tabs);
  const result = [];
  for (const tab of agentTabs(tabs)) {
    if (isExcluded(tab, ownTabId, ignore)) continue;
    const entry = { workspaceId: tab.workspaceId, tabId: tab.tabId, name: tab.name, busyForS: null };
    if (shape === 'new') {
      if (tab.cliState !== 'busy' || isWaiting(tab)) continue;
      result.push({ ...entry, busyForS: secondsSince(turnStart(tab), now), reason: 'busy' });
      continue;
    }
    const status = statuses[tab.tabId];
    if (status?.gone) continue;
    if (!status || status.error) {
      result.push({ ...entry, reason: `status unreadable: ${status?.error ?? 'missing'}` });
      continue;
    }
    if (status.cliState === 'busy') result.push({ ...entry, reason: 'busy' });
  }
  return result;
};

/** New-shape agent tabs the quiet wait treats as quiet only because they are WAITING, for the listing. */
const waitingTabs = ({ tabs, ownTabId, ignore, now }) => {
  if (listShape(tabs) !== 'new') return [];
  return agentTabs(tabs)
    .filter((tab) => !isExcluded(tab, ownTabId, ignore) && isWaiting(tab))
    .map((tab) => ({ workspaceId: tab.workspaceId, tabId: tab.tabId, name: tab.name, waitingForS: secondsSince(tab.lastEvent.at, now) }));
};

const formatSeconds = (s) => (s === null ? 'unknown' : `${s}s`);

const pickWorkspaceToken = (tabs, tokens) => {
  const withTabs = [...new Set(tabs.map((tab) => tab.workspaceId))].find((id) => tokens[id]);
  const workspaceId = withTabs ?? Object.keys(tokens)[0];
  return workspaceId ? { workspaceId, token: tokens[workspaceId] } : null;
};

// The live server keeps most rows in the WAL, so a plain copy of the main file
// loses them; the backup API reads through the WAL.
const backupSqlite = async (src, dst, modulePath) => {
  const Database = require(modulePath);
  const db = new Database(src, { readonly: true, fileMustExist: true });
  try {
    await db.backup(dst);
  } finally {
    db.close();
  }
};

const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf-8'));

const readStatuses = (dir) => {
  const statuses = {};
  if (!dir || !fs.existsSync(dir)) return statuses;
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith('.json')) statuses[name.slice(0, -5)] = readJson(path.join(dir, name));
  }
  return statuses;
};

const readQuietInput = ([file, statusDir, ownTabId, ...ignore]) => ({
  tabs: readJson(file).tabs ?? [],
  statuses: readStatuses(statusDir),
  ownTabId: ownTabId || null,
  ignore,
  now: Date.now(),
});

/**
 * Delivery progress of a `deploy status --json` body: a notice is settled once it is delivered,
 * held (it waits for a person), dropped (its tab closed) or pruned; only queued ones are pending.
 */
const announceProgress = (status) => {
  const recipients = Array.isArray(status?.recipients) ? status.recipients : [];
  const delivered = recipients.filter((r) => r.state === 'delivered').length;
  const settled = recipients.filter((r) => r.state !== 'queued').length;
  return { delivered, settled, total: recipients.length };
};

/** Whether a mount's type is FUSE: `fuse`, `fuseblk` or `fuse.<subtype>`; `fusectl` is the control file system. */
const isFuseType = (type) => type === 'fuse' || type === 'fuseblk' || type.startsWith('fuse.');

/**
 * The name of a device's FUSE connection folder in /sys/fs/fuse/connections: the device number, major<<20|minor, of a
 * mountinfo major:minor field, or '' for a field that is not one.
 */
const connectionOf = (field) => {
  const m = /^(\d+):(\d+)$/.exec(field ?? '');
  return m ? String(Number(m[1]) * 1048576 + Number(m[2])) : '';
};

const decodeMountField = (field) => field.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

/**
 * The FUSE mounts of a `/proc/<pid>/mountinfo` text (later_restart_hung_mount), each point once, with the name of its
 * connection folder (connectionOf). For a point mounted twice, the last line is the one a path reaches. The point is
 * decoded as src/lib/mount-table.ts decodes a mount field: the kernel escapes a space, a tab, a newline and a backslash as
 * three octal digits.
 */
const fuseMounts = (text) => {
  const found = new Map();
  for (const line of text.split('\n')) {
    const fields = line.split(' ');
    const dash = fields.indexOf('-', 6);
    if (dash < 0 || !fields[4]) continue;
    const point = decodeMountField(fields[4]);
    // A later line over the point hides the earlier one, whatever its type: a FUSE one replaces it, another type removes it.
    if (isFuseType(fields[dash + 1] ?? '')) found.set(point, connectionOf(fields[2]));
    else found.delete(point);
  }
  return [...found].map(([point, connection]) => ({ point, connection }));
};

/** The connection names of every mount in a mountinfo text, of any type (virtiofs too): the connections that have a mount. */
const mountConnections = (text) => [...new Set(text.split('\n').map((line) => connectionOf(line.split(' ')[2])).filter((name) => name !== ''))];

/** Whether a roles answer (GET /api/cli/roles?role=deployer) names this tab as the held deployer (token scoping). */
const isDeployer = (body, workspaceId, tabId) => {
  const roles = body && Array.isArray(body.roles) ? body.roles : [];
  const held = roles.find((r) => r && r.role === 'deployer' && r.status === 'held');
  return !!held && !!workspaceId && !!tabId && held.holder?.workspaceId === workspaceId && held.holder?.tabId === tabId;
};

const commands = {
  // shape TABS_JSON -> new|old
  shape: ([file]) => console.log(listShape(readJson(file).tabs ?? [])),
  // agent-tabs TABS_JSON -> "ws<TAB>tab" per agent tab
  'agent-tabs': ([file]) => {
    for (const tab of agentTabs(readJson(file).tabs ?? [])) console.log(`${tab.workspaceId}\t${tab.tabId}`);
  },
  // midturn TABS_JSON STATUS_DIR OWN_TAB [WS/TAB...] -> "ws<TAB>tab<TAB>name<TAB>busy-for<TAB>reason"
  midturn: (args) => {
    for (const row of midTurnTabs(readQuietInput(args))) {
      console.log([row.workspaceId, row.tabId, row.name, formatSeconds(row.busyForS), row.reason].join('\t'));
    }
  },
  // waiting TABS_JSON STATUS_DIR OWN_TAB [WS/TAB...] -> "ws<TAB>tab<TAB>name<TAB>waiting-for"
  waiting: (args) => {
    for (const row of waitingTabs(readQuietInput(args))) {
      console.log([row.workspaceId, row.tabId, row.name, formatSeconds(row.waitingForS)].join('\t'));
    }
  },
  // ws-token TABS_JSON TOKENS_JSON -> "ws<TAB>token" or nothing
  'ws-token': ([tabsFile, tokensFile]) => {
    const tokens = fs.existsSync(tokensFile) ? readJson(tokensFile) : {};
    const picked = pickWorkspaceToken(readJson(tabsFile).tabs ?? [], tokens);
    if (picked) console.log(`${picked.workspaceId}\t${picked.token}`);
  },
  // deployer-is ROLES_FILE WS TAB -> exit 0 when GET /api/cli/roles?role=deployer names that tab as the holder
  'deployer-is': ([file, workspaceId, tabId]) => {
    let body = null;
    try {
      body = readJson(file);
    } catch {
      // not JSON: not the deployer
    }
    if (!isDeployer(body, workspaceId, tabId)) process.exitCode = 1;
  },
  // field JSON_FILE KEY -> the top-level value, or nothing
  field: ([file, key]) => {
    try {
      const value = readJson(file)[key];
      if (value !== undefined && value !== null) console.log(String(value));
    } catch {
      // not JSON: print nothing
    }
  },
  // announce-progress STATUS_JSON -> "delivered settled" (0 0 when unreadable: nothing settled)
  'announce-progress': ([file]) => {
    let status = null;
    try {
      status = readJson(file);
    } catch {
      // unreadable: nothing settled
    }
    const { delivered, settled } = announceProgress(status);
    console.log(`${delivered} ${settled}`);
  },
  // count JSON_FILE KEY -> the length of the top-level array KEY (0 when absent or unreadable)
  count: ([file, key]) => {
    try {
      const value = readJson(file)[key];
      console.log(Array.isArray(value) ? value.length : 0);
    } catch {
      console.log(0);
    }
  },
  // fuse-mounts MOUNTINFO_FILE -> each FUSE mount: its point and its connection's name, each ended by a NUL (a point can
  // hold a newline)
  'fuse-mounts': ([file]) => {
    for (const { point, connection } of fuseMounts(fs.readFileSync(file, 'utf-8'))) process.stdout.write(`${point}\0${connection}\0`);
  },
  // mount-connections MOUNTINFO_FILE -> the connection name of every mount, one per line
  'mount-connections': ([file]) => {
    for (const name of mountConnections(fs.readFileSync(file, 'utf-8'))) console.log(name);
  },
  // backup SRC DST BETTER_SQLITE3_MODULE
  backup: ([src, dst, modulePath]) => backupSqlite(src, dst, modulePath),
};

if (require.main === module) {
  const [name, ...args] = process.argv.slice(2);
  const command = commands[name];
  if (!command) {
    process.stderr.write(`usage: deploy-live-helpers.cjs ${Object.keys(commands).join('|')} ...\n`);
    process.exit(2);
  }
  Promise.resolve()
    .then(() => command(args))
    .catch((err) => {
      process.stderr.write(`${name}: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    });
}

module.exports = { listShape, agentTabs, midTurnTabs, waitingTabs, pickWorkspaceToken, backupSqlite, announceProgress, isDeployer, fuseMounts, mountConnections };

import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  agentSideFiles, bindings, calleeCall, FS_NEUTRAL, fsBindings, fsReadSites, fsUsesOutside, fsWriteCalls, fsWrites, fsWriteSites, FS_MODULES,
  isDeclarationName,
  memberSites, memberUses, READ_CALLS, reexportsFs, siteText, sqliteOpens, WATCH_CALLS, WRITE_CALLS, type IBindings, type TIsFs,
} from './member-scan';

// S5b1 (review r1 F2): every fs write in the WHOLE src tree is accounted for. Service-user mode moves each write to the
// agents' home onto the runner, so a module that writes with fs is either a reviewed server store (the server's own
// state, which stays with the server) or an agent-side write still to move, listed with the part that moves it. The
// modules converted in S5b1 write through agentSide().files and load no fs at all. A new fs write anywhere fails here
// until it is classified. The scanner (`member-scan.ts`, shared with the S5b2 watch and signal guard) tracks every binding form: import, require, import(),
// destructured and aliased names, computed members, `open` with a write flag, and a local module that re-exports fs.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/**
 * Every fs write in src (later_write_sites, #194 r2), as FS_READS lists the reads: each module with each of its sites, by
 * the call and the paths it writes as the source writes them (both of a rename, a copy or a link; an `open` with a write
 * flag). A site on no entry fails, as an entry with no site does, so a new write to a path in the agents' home fails
 * here even in a module that already writes the server's own state. The classes are the reads' (TReadClass): server
 * (the server's own state, which stays with the server in service-user mode; each was reviewed against the S5e
 * inventory, `_output/mc-receipts/S5e-inventory.md`), agent-side (the local side's own code), given (a path its
 * caller gives: the function is in WRITE_HELPERS, and each caller is classed in WRITE_HELPER_CALLS), and S5b2-2d (an
 * agent's file the server still writes with its own fs: none is left, and a new one must move or go here).
 */
const FS_WRITES: Record<string, readonly TReadEntry[]> = {
  'src/lib/agent-side/local-files.ts': [
    ['agent-side', 'LOCAL_AGENT_FILES, the local side of IAgentFiles',
      'chmod(assertAgentPath(target))', 'chmod(tmp)', 'mkdir(assertAgentPath(dir))', 'open(file) with a write flag',
      'rename(assertAgentPath(from), assertAgentPath(to))', 'rename(tmp, file)', 'rm(target)', 'rm(tmp)', 'rmdir(target) ×2',
      'symlink(target, assertAgentPath(link))', 'unlink(file)', 'unlink(target)', 'writeFile(tmp)'],
  ],
  'src/lib/agent-side/runner-socket.ts': [
    ['given', 'placeRunnerSocket: the runner socket its caller gives, and its folder (the mkdir runs only when the folder is absent)',
      'mkdir(folder)', 'unlink(file)'],
  ],
  'src/lib/auth-session-store.ts': [
    ['server', 'auth sessions, a secret',
      'chmodSync(databasePath)', 'mkdirSync(path.dirname(databasePath))'],
  ],
  'src/lib/board-goal-store.ts': [
    ['server', 'workspaces/<ws>/board-goal.json',
      'mkdir(path.dirname(filePath))', 'rename(tmpFile, filePath)', 'unlink(goalPath(wsId))', 'unlink(tmpFile)',
      'writeFile(tmpFile)'],
  ],
  'src/lib/burndown-store.ts': [
    ['server', 'workspaces/<ws>/burndown.json',
      'mkdir(path.dirname(filePath))', 'rename(tmpFile, filePath)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/cli-token.ts': [['server', 'cli-token, a secret', 'mkdirSync(path.dirname(TOKEN_FILE))', 'writeFileSync(TOKEN_FILE)']],
  'src/lib/config-store.ts': [
    ['server', 'config.json',
      'mkdir(BASE_DIR)', 'rename(tmpFile, CONFIG_FILE)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/confine.ts': [
    ['given', 'createChecked: the path its caller gives (the local side, behind createConfined)',
      'open(file) with a write flag', 'unlink(realPath ?? file)'],
  ],
  'src/lib/coordination-audit.ts': [
    ['server', 'audit/',
      'appendFile(file)', 'mkdir(path.dirname(file))', 'rename(`${file}.${i}`, `${file}.${i + 1}`)', 'rename(file, `${file}.1`)',
      'rm(`${file}.${AUDIT_KEEP}`)'],
  ],
  'src/lib/curator-store.ts': [
    ['server', 'curator/',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/deploy-announce.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/event-scope-store.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/fleet-config-store.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/fleet-cost/fleet-cost-service.ts': [['server', 'its JSON', 'rename(tmp, file)', 'writeFile(tmp)']],
  'src/lib/flow-store.ts': [
    ['server', 'workspaces/<ws>/flow.json',
      'link(filePath, aside)', 'mkdir(path.dirname(filePath))', 'rename(tmpFile, filePath)', 'unlink(tmpFile)',
      'writeFile(tmpFile)'],
  ],
  'src/lib/github-board/service.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/grant-store.ts': [
    ['server', 'owner-grants.json, a secret',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/inbox-store.ts': [
    ['server', 'the inbox store',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/keybindings-store.ts': [['server', 'its JSON under .purplemux', 'mkdir(BASE_DIR)', 'writeFile(FILE_PATH)']],
  'src/lib/layout-store.ts': [
    ['given', 'readLayoutFile and writeLayoutFile: the layout file their caller gives, its .bak, its .tmp and its folder',
      'copyFile(filePath, filePath.replace(/\\.json$/, \'.json.bak\'))', 'mkdir(path.dirname(filePath))', 'rename(tmpFile, filePath)',
      'unlink(tmpFile)', 'writeFile(tmpFile)'],
    ['server', 'workspaces/<ws>/: the layout folder of a removed workspace', 'rm(resolveLayoutDir(wsId))'],
  ],
  'src/lib/lease-store.ts': [
    ['server', 'the lease store',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/ledger-store.ts': [['server', 'a SQLite store', 'chmodSync(databasePath)', 'mkdirSync(path.dirname(databasePath))']],
  'src/lib/ledger-token.ts': [
    ['server', 'ledger-tokens.json, a secret',
      'mkdirSync(path.dirname(target))', 'renameSync(tmp, target)', 'writeFileSync(tmp)'],
  ],
  'src/lib/liveness-store.ts': [
    ['server', 'workspaces/<ws>/liveness.json',
      'mkdir(dir)', 'rename(tmpFile, filePath)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/lock.ts': [
    ['server', 'pmux.lock and its takeover guard',
      'link(moved, file)', 'link(temp, file)', 'mkdir(BASE_DIR)', 'open(file) with a write flag', 'rename(file, moved)',
      'rename(moved, file)', 'unlink(moved)', 'unlink(temp)', 'unlinkSync(LOCK_FILE)', 'writeFile(temp)'],
  ],
  'src/lib/message-history-store.ts': [
    ['server', 'workspaces/<ws>/message-history.json',
      'mkdir(dir)', 'rename(tmpFile, filePath)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/mission-attachment-files.ts': [
    ['given', 'writeAttachmentFile and removeAttachmentFile: the attachment root and the stored file their caller gives',
      'mkdirSync(directory)', 'renameSync(temporary, target)', 'rmSync(file)', 'writeFileSync(temporary)'],
  ],
  'src/lib/mission-control-store.ts': [
    ['server', 'a SQLite store',
      'chmodSync(databasePath)', 'mkdirSync(path.dirname(databasePath))'],
  ],
  'src/lib/notes-store.ts': [
    ['server', 'the notes store',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/orchestrator-presence-store.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'rm(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/providers/codex/prompt.ts': [
    ['server', 'workspaces/<ws>/codex-prompt.md: only the server reads it (the #134 r1 ruling F5)',
      'mkdir(path.dirname(filePath))', 'writeFile(filePath)'],
  ],
  'src/lib/push-subscriptions.ts': [
    ['server', 'its JSON under .purplemux',
      'mkdir(BASE_DIR)', 'rename(tmp, SUBS_FILE)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/quick-prompts-store.ts': [['server', 'its JSON under .purplemux', 'mkdir(BASE_DIR)', 'writeFile(FILE_PATH)']],
  'src/lib/rate-limits-cache.ts': [
    ['server', 'the rate-limit cache',
      'mkdir(path.dirname(RATE_LIMITS_FILE))', 'writeFile(RATE_LIMITS_FILE)'],
  ],
  'src/lib/remote-transcript.ts': [
    ['server', 'remote-transcripts/',
      'appendFile(localPath) ×2', 'mkdir(path.dirname(localPath)) ×2', 'rm(path.join(remoteTranscriptRoot(), segment(tabId)))',
      'writeFile(localPath)', 'writeFile(sidecarPath(tabId))'],
  ],
  'src/lib/service-token.ts': [
    ['server', 'the service token, a secret',
      'chmodSync(tmp)', 'mkdirSync(path.dirname(file))', 'renameSync(tmp, file)', 'writeFileSync(tmp)'],
  ],
  'src/lib/session-history.ts': [
    ['server', 'its JSON under .purplemux',
      'copyFile(SESSION_HISTORY_FILE, SESSION_HISTORY_FILE.replace(/\\.json$/, \'.json.bak\'))',
      'rename(tmpFile, SESSION_HISTORY_FILE)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/session-stats.ts': [
    ['server', 'session-stats/',
      'mkdir(SESSION_STATS_DIR)', 'rename(tmp, target)', 'unlink(statsFilePath(sessionId))', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/sidebar-items-store.ts': [['server', 'its JSON under .purplemux', 'mkdir(BASE_DIR)', 'writeFile(FILE_PATH)']],
  'src/lib/spec-queue.ts': [
    ['server', 'spec-queue.md',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/spend/session-tabs-store.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(STORE_FILE))', 'rename(tmp, STORE_FILE)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/spend/spend-index.ts': [
    ['server', 'stats/ (the spend index)',
      'mkdir(STATS_DIR)', 'rename(INDEX_FILE, aside)', 'rename(INDEX_TMP_FILE, INDEX_FILE)', 'unlink(INDEX_TMP_FILE)',
      'writeFile(INDEX_TMP_FILE)'],
  ],
  'src/lib/standing-orders-store.ts': [
    ['server', 'the standing-orders store',
      'mkdir(path.dirname(target))', 'rename(tmp, target)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/standup-store.ts': [
    ['server', 'workspaces/<ws>/standups',
      'mkdir(dir)', 'rename(tmpFile, filePath)', 'unlink(tmpFile)', 'writeFile(tmpFile)'],
  ],
  'src/lib/stats/daily-report-builder.ts': [
    ['server', 'stats/ (its cache)',
      'mkdir(CACHE_DIR)', 'writeFile(path.join(CACHE_DIR, `${report.date}.json`))'],
  ],
  'src/lib/stats/stats-cache.ts': [['server', 'stats/', 'mkdir(CACHE_DIR)', 'writeFile(CACHE_PATH)']],
  'src/lib/tab-token.ts': [
    ['server', 'tab-tokens.json, a secret',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'renameSync(file, aside)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/turn-error-holds.ts': [['server', 'its JSON', 'mkdir(path.dirname(target))', 'rename(tmp, target)', 'writeFile(tmp)']],
  'src/lib/vapid-keys.ts': [
    ['server', 'the push keys, a secret',
      'mkdir(BASE_DIR)', 'rename(tmp, VAPID_FILE)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/watch-store.ts': [
    ['server', 'the watch store',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/workspace-deletions.ts': [
    ['server', 'its JSON',
      'mkdir(path.dirname(file))', 'rename(tmp, file)', 'unlink(tmp)', 'writeFile(tmp)'],
  ],
  'src/lib/workspace-store.ts': [
    ['server', 'workspaces.json and the layout folders (a workspace directory: workspace-directory.ts)',
      'copyFile(WORKSPACES_FILE, WORKSPACES_FILE.replace(/\\.json$/, \'.json.bak\'))',
      'mkdir(path.join(BASE_DIR, \'workspaces\'))', 'mkdir(resolveLayoutDir(wsId)) ×2', 'rename(tmpFile, LEGACY_LAYOUT_FILE)',
      'rename(tmpFile, WORKSPACES_FILE)', 'unlink(tmpFile) ×2', 'writeFile(tmpFile) ×2'],
  ],
  'src/lib/workspace-token.ts': [
    ['server', 'workspace-tokens.json, a secret',
      'fchmodSync(fd)', 'mkdirSync(dir)', 'openSync(tmp) with a write flag', 'renameSync(tmp, TOKENS_FILE)', 'writeSync(fd)'],
  ],
  'src/pages/api/stats/uptime.ts': [['server', 'stats/', 'mkdir(CACHE_DIR)', 'writeFile(CACHE_PATH)']],
};

/** The functions that write a path they are given with fs in the server's own process, by module. */
const WRITE_HELPERS: Record<string, Readonly<Record<string, IReadHelper>>> = {
  'src/lib/agent-side/runner-socket.ts': { placeRunnerSocket: { paths: [0] } },
  'src/lib/confine.ts': { createChecked: { paths: [0] } },
  // readLayoutFile writes too: a damaged file is copied to .bak beside it (a path the derivation does not follow).
  'src/lib/layout-store.ts': {
    readLayoutFile: { paths: [0], serverPath: 'resolveLayoutFile' }, writeLayoutFile: { paths: [1], serverPath: 'resolveLayoutFile' },
  },
  'src/lib/mission-attachment-files.ts': { writeAttachmentFile: { paths: [0] }, removeAttachmentFile: { paths: [0] } },
};

/** Exported functions that the derivation finds to write a path of a parameter, and that are no write helper: each says why. */
const DERIVED_NOT_WRITE_HELPERS: Record<string, string> = {
  publishFlow: 'a workspace id and a time, in a path under workspaces/<ws>/ that the store makes (resolveFlowPath)',
};

/** Every use of a write helper in src, its own module included, classed as FS_WRITES classes a write. */
const WRITE_HELPER_CALLS: Record<string, readonly TReadEntry[]> = {
  'src/lib/agent-side/local-files.ts': [['agent-side', 'the local side makes its confined file', 'createChecked(file)']],
  'src/lib/agent-side/runner-server.ts': [['server', 'the runner socket the server listens on', 'placeRunnerSocket(options.path)']],
  'src/lib/layout-store.ts': [
    ['server', 'workspaces/<ws>/layout.json: filePath is resolveLayoutFile(wsId) in each, or the path writeLayoutFile is given (its callers are listed)',
      'readLayoutFile(filePath) ×13', 'writeLayoutFile(filePath) ×11'],
  ],
  'src/lib/mission-thread-service.ts': [
    ['server', 'mission-attachments/ (attachmentRoot(): defaultAttachmentRoot() under .purplemux, or a test\'s root) and the files the store lists in it',
      'removeAttachmentFile(file)', 'removeAttachmentFile(orphan)', 'writeAttachmentFile(attachmentRoot())'],
  ],
  'src/lib/workspace-store.ts': [
    ['server', 'the legacy layout file and workspaces/<ws>/layout.json',
      'readLayoutFile(LEGACY_LAYOUT_FILE)', 'readLayoutFile(layoutFile)', 'writeLayoutFile(layoutFile) ×2'],
  ],
};

/** The one module that holds an agent-side write: the local side, which runs as the agents' user. */
const AGENT_SIDE_WRITERS = ['src/lib/agent-side/local-files.ts'];

/** The agent-home writers converted in S5b1: no fs module at all. */
const AGENT_ONLY = [
  'src/lib/claude-prompt.ts',
  'src/lib/grok-home.ts',
  'src/lib/hook-floors.ts',
  'src/lib/hook-scripts.ts',
  'src/lib/hook-scripts-install.ts',
  'src/lib/hook-settings.ts',
  'src/lib/hook-spool.ts',
  'src/lib/local-tab-env.ts',
  'src/lib/providers/codex/hook-config.ts',
  'src/lib/providers/grok/hook-config.ts',
  'src/lib/remote-spool.ts',
  'src/lib/seat-host-io.ts',
  'src/lib/uploads-store.ts',
  'src/lib/workspace-prompt-refresh.ts',
  'src/lib/workspace-directory.ts',
  'src/lib/agent-workspace-files.ts',
];

/** Converted in S5b1, and keep a server-side read: they load fs, but none of their fs calls writes. */
const CONVERTED_WITH_READS = [
  'src/lib/workspace-home.ts',
  'src/lib/providers/codex/index.ts',
  'src/lib/tab-role.ts',
  'src/lib/tmux.ts',
  'src/lib/providers/claude/session-detection.ts',
  'src/lib/timeline-server.ts',
];

/**
 * The transcript readers converted to the agent side's `tail` (one ITranscriptSource each): no fs module at all, so no
 * whole-file read and no tail read of their own. S5b2-2a converted the first ten; S5b2-2c the rest, with the readers of
 * other agent-home files (the claude history, a grok summary, the chain-hold list).
 */
const TRANSCRIPT_READERS = [
  'src/lib/transcript-source.ts',
  'src/lib/path-validation.ts',
  'src/lib/session-parser.ts',
  'src/lib/session-parser-codex.ts',
  'src/lib/session-parser-grok.ts',
  'src/lib/providers/claude/runtime-snapshot.ts',
  'src/lib/providers/codex/runtime-snapshot.ts',
  'src/lib/providers/grok/runtime-snapshot.ts',
  'src/pages/api/timeline/entries.ts',
  'src/pages/api/timeline/message-counts.ts',
  // S5b2-2c
  'src/lib/codex-rate-limits-cache.ts',
  'src/lib/codex-session-list.ts',
  'src/lib/curator-sources.ts',
  'src/lib/flag-alerts.ts',
  'src/lib/providers/claude/background-ledger.ts',
  'src/lib/providers/claude/index.ts',
  'src/lib/providers/claude/session-history-stats.ts',
  'src/lib/providers/codex/model-observation.ts',
  'src/lib/providers/codex/session-history-stats.ts',
  'src/lib/providers/codex/session-meta-line.ts',
  'src/lib/providers/grok/index.ts',
  'src/lib/providers/grok/session-store.ts',
  // later_runner_hung_fs: its mount-table read moved to mount-table.ts, so it keeps no fs of its own.
  'src/lib/pulse-fs.ts',
  'src/lib/search-extract.ts',
  'src/lib/session-list.ts',
  'src/lib/stats/grok-usage.ts',
  'src/lib/stats/history-parser.ts',
  'src/lib/stats/jsonl-parser-codex.ts',
  'src/lib/stats/jsonl-parser.ts',
  'src/lib/timeline-history.ts',
  'src/lib/timeline-search.ts',
  'src/pages/api/timeline/history.ts',
  // S5b2-2d
  'src/lib/stats/facets-parser.ts',
  'src/lib/providers/claude/session-detection.ts',
  'src/pages/api/timeline/sessions-v2.ts',
  'src/lib/claude-usage-poller.ts',
  'src/pages/api/status/statusline.ts',
  'src/lib/aws-sso-cache.ts',
  'src/lib/worker-event-validators.ts',
  'src/lib/uploads-store.ts',
  'src/pages/api/uploads/[...path].ts',
  'src/pages/api/layout/file-content.ts',
  // S5b2-2d part 7c-2
  'src/lib/fleet-status-snapshot.ts',
];

/** The part that moves the server's own reads of the agents' files to the agent side: it must be empty before service-user mode. */
const AGENT_HOME_PART = 'S5b2-2d';

/**
 * Whose file a read site reads:
 *   server      the server's own state, the app's own files, or the host's: the read stays with the server;
 *   agent-side  a file behind IAgentSide: the local side's own code, which runs as the agents' user;
 *   given       a path its caller gives: the function is in READ_HELPERS, and each caller is classed in HELPER_CALLS;
 *   S5b2-2d     an agent's file (the agents' home, a transcript, a project folder, a file an agent names) that the
 *               server still reads with its own fs. Service-user mode breaks it, so it is work left.
 */
type TReadClass = 'server' | 'agent-side' | 'given' | typeof AGENT_HOME_PART;

/** One class of read sites in a module: whose files they are, what they are, and each site as `siteText` (`×n`: n of them). */
type TReadEntry = readonly [whose: TReadClass, what: string, ...sites: string[]];

/**
 * Every fs read in src (#194 r1 (1)): each module with each of its sites, by the call and the path as the source writes
 * it. A site on no entry fails, as an entry with no site does. It is exhaustive on purpose: what a path names cannot
 * always be followed to its source (a transcript in a tab's record, a cwd from tmux), so each site is read and classed.
 */
const FS_READS: Record<string, readonly TReadEntry[]> = {
  'src/lib/agent-side/load-local.ts': [['server', 'the app\'s own bundle of the local side', 'existsSync(bundled)']],
  'src/lib/agent-side/local-files.ts': [
    ['agent-side', 'LOCAL_AGENT_FILES, the local side of IAgentFiles',
      'lstat(assertAgentPath(file))', 'lstat(file)', 'lstat(target) ×2', 'open(file)', 'readdir(assertAgentPath(dir))', 'readdir(target)',
      'readlink(assertAgentPath(file))', 'realpath(assertAgentPath(file))',
      'realpath(file)', 'realpath(p) ×2', 'realpath(path.dirname(file))', 'stat(assertAgentPath(file))'],
  ],
  'src/lib/agent-side/local-proc.ts': [
    ['agent-side', '/proc/<pid>/ (agentSide().proc and procFind)',
      'open(file)', 'readFile(file)', 'readdir(dir)', 'readlink(file)', 'stat(file)'],
  ],
  'src/lib/agent-side/runner-socket.ts': [
    ['given', 'the runner socket, its folder and their parents, checked before the server listens on it (placeRunnerSocket)',
      'lstat(ancestor)', 'lstat(file)', 'open(folder)'],
  ],
  'src/lib/agent-side/runner-tmux-view.ts': [
    ['agent-side', '/proc and the tmux socket: the runner\'s start guard (S8a-4, #159)',
      'lstatSync(file)', 'readFileSync(file)', 'readdirSync(folder)', 'readlinkSync(link)'],
  ],
  'src/lib/auth-session-store.ts': [['server', 'auth.sqlite', 'new Database(databasePath)']],
  'src/lib/board-goal-store.ts': [['server', 'workspaces/<ws>/board-goal.json', 'readFile(goalPath(wsId))']],
  'src/lib/burndown-store.ts': [['server', 'workspaces/<ws>/burndown.json', 'readFile(resolveBurndownPath(wsId))']],
  'src/lib/cli-token.ts': [['server', 'cli-token', 'readFileSync(TOKEN_FILE)']],
  'src/lib/config-store.ts': [['server', 'config.json', 'readFile(CONFIG_FILE)']],
  'src/lib/confine.ts': [
    ['given', 'the S10 confined opens and real paths: each caller gives the root and the file',
      'open(file) ×2', 'readlink(`/proc/self/fd/${handle.fd}`)', 'realpath(current)', 'realpath(file)', 'realpath(path.resolve(root)) ×2',
      'realpath(target)', 'stat(real)'],
  ],
  'src/lib/coordination-audit.ts': [['server', 'coordination.jsonl', 'stat(file)']],
  'src/lib/curator-service.ts': [['server', 'curator/eval/', 'readFile(path.join(evalDir(), \'match-standing-order.orders.json\'))']],
  'src/lib/curator-sources.ts': [
    ['server', 'mission-control.sqlite, read only; transcripts through their source', 'new Database(missionControlFile())'],
  ],
  'src/lib/curator-store.ts': [['server', 'curator/', 'readFile(file)']],
  'src/lib/deploy-announce.ts': [['server', 'deploy-announcements.json', 'readFile(file)']],
  'src/lib/event-scope-store.ts': [['server', 'its JSON under .purplemux', 'readFile(file)']],
  'src/lib/fcm-auth.ts': [['given', 'the push service account file', 'readFileSync(filePath)']],
  'src/lib/fleet-config-store.ts': [['server', 'its JSON under .purplemux', 'readFile(file)']],
  'src/lib/fleet-cost/fleet-cost-service.ts': [
    ['server', 'fleet-cost-gh.json and fleet-cost-gh-budget.json', 'readFile(GH_BUDGET_FILE)', 'readFile(GH_CACHE_FILE)'],
  ],
  'src/lib/flow-store.ts': [['server', 'workspaces/<ws>/flow.json', 'open(resolveFlowPath(wsId))', 'stat(filePath)']],
  'src/lib/github-board/service.ts': [['server', 'its cache under .purplemux', 'readFile(this.deps.cacheFile())']],
  'src/lib/grant-http.ts': [['server', 'workspaces/<ws>/layout.json', 'readFile(resolveLayoutFile(id))']],
  'src/lib/grant-store.ts': [['server', 'owner-grants.json', 'readFileSync(file)']],
  'src/lib/homes.ts': [['server', 'the host\'s user table', 'readFileSync(\'/etc/passwd\')'], ['given', 'realOrSelf', 'realpathSync(p)']],
  'src/lib/host-metrics.ts': [
    ['server', '/proc/meminfo, and the filesystems of /, /tmp and the server\'s own folder',
      'readFile(\'/proc/meminfo\')', 'stat(p)', 'statfs(p)'],
  ],
  'src/lib/host-signals.ts': [['given', 'the config file', 'readFile(configFile)']],
  'src/lib/inbox-store.ts': [['server', 'the inbox store', 'readFile(file)']],
  'src/lib/job-file-policy.ts': [
    ['server', 'the host\'s user table', 'readFile(\'/etc/passwd\')'],
    ['given', 'the denied folders a caller gives (deniedReason)', 'realpath(root)'],
  ],
  'src/lib/keybindings-store.ts': [['server', 'its JSON under .purplemux', 'readFile(FILE_PATH)']],
  'src/lib/layout-store.ts': [['given', 'a layout file (readLayoutFile, writeLayoutFile)', 'readFile(filePath)']],
  'src/lib/lease-store.ts': [['server', 'the lease store', 'readFile(file)', 'readFile(leasesFile())']],
  'src/lib/ledger-store.ts': [['server', 'ledger.sqlite', 'new Database(databasePath)']],
  'src/lib/ledger-token.ts': [['server', 'ledger-tokens.json', 'readFileSync(ledgerTokensFile())']],
  'src/lib/liveness-store.ts': [
    ['server', 'workspaces/<ws>/liveness.json', 'readFile(filePath)', 'readFile(resolveLivenessPath(wsId))', 'readdir(WORKSPACES_DIR)'],
  ],
  'src/lib/load-messages.ts': [['server', 'the app\'s own message files', 'readFile(path.join(messagesDir, locale, `${ns}.json`))']],
  'src/lib/lock.ts': [
    ['server', 'pmux.lock, its takeover guard, a moved lock file, and the kernel\'s boot_id (#168, #173)',
      'access(file)', 'lstat(takeoverGuardFile())', 'open(file)', 'readFile(LOCK_FILE)', 'readFile(moved)',
      'readFile(takeoverGuardFile()) ×2', 'readFileSync(BOOT_ID_FILE)', 'readFileSync(LOCK_FILE)'],
  ],
  'src/lib/message-history-store.ts': [['server', 'workspaces/<ws>/message-history.json', 'readFile(filePath)']],
  'src/lib/mission-close-files.ts': [['server', 'mission-closes/', 'readFile(file)', 'readdir(dir)']],
  'src/lib/mission-control-store.ts': [['server', 'mission-control.sqlite', 'new Database(databasePath)']],
  'src/lib/mission-thread-service.ts': [
    ['server', 'a mission attachment the server stored (mission-attachment-files.ts)',
      'createReadStream(stored.path)', 'statSync(stored.path)'],
  ],
  // later_runner_hung_fs: the one owner of "which mount a path is on" (the pulse's sshfs breaker, the runner's lanes).
  'src/lib/mount-table.ts': [
    ['server', 'the host\'s mount table, from the kernel, never from a mount; in the runner, the same table read as the agents\' user',
      'readFileSync(\'/proc/self/mounts\')'],
  ],
  'src/lib/notes-store.ts': [['server', 'the notes store', 'readFile(file)']],
  'src/lib/orchestrator-presence-store.ts': [['server', 'its JSON under .purplemux', 'readFile(file)']],
  'src/lib/portfolio-store.ts': [['server', 'mission-control.sqlite', 'new Database(databasePath)']],
  'src/lib/providers/codex/index.ts': [['server', 'workspaces/<ws>/codex-prompt.md', 'readFile(promptPath)']],
  'src/lib/providers/codex/prompt.ts': [['server', 'workspaces/<ws>/codex-prompt.md', 'readFile(filePath)']],
  'src/lib/push-subscriptions.ts': [['server', 'its JSON under .purplemux', 'readFile(SUBS_FILE)']],
  'src/lib/quick-prompts-store.ts': [['server', 'its JSON under .purplemux', 'readFile(FILE_PATH) ×2']],
  'src/lib/rate-limits-cache.ts': [
    ['server', 'rate-limits.json, the server\'s rate-limit cache (S5b2-2d: it moved to the server home)', 'readFile(RATE_LIMITS_FILE)'],
  ],
  'src/lib/remote-timeouts.ts': [['server', 'the fleet config store', 'stat(file)']],
  'src/lib/remote-transcript.ts': [
    ['server', 'a remote transcript\'s copy and its sidecar, the server\'s own', 'readFile(sidecarPath(tabId))', 'stat(file)'],
  ],
  'src/lib/service-token.ts': [['server', 'the service tokens file', 'readFileSync(tokensFile())']],
  'src/lib/session-history.ts': [['server', 'session-history.json', 'readFile(SESSION_HISTORY_FILE)']],
  'src/lib/session-stats.ts': [
    ['server', 'session-stats/; the transcripts through the agent side',
      'existsSync(SESSION_STATS_DIR)', 'readFile(statsFilePath(sessionId))', 'readdir(SESSION_STATS_DIR)'],
  ],
  'src/lib/sidebar-items-store.ts': [['server', 'its JSON under .purplemux', 'readFile(FILE_PATH)']],
  'src/lib/spec-queue.ts': [['server', 'workspaces/<ws>/spec-queue.md', 'readFile(file)']],
  'src/lib/spend/session-tabs-store.ts': [['server', 'its JSON under .purplemux', 'readFile(STORE_FILE)']],
  'src/lib/spend/spend-index.ts': [['server', 'stats/ (the spend index)', 'readFile(INDEX_FILE)']],
  'src/lib/standing-orders-store.ts': [
    ['server', 'the standing orders and their sequence',
      'access(orderFilePath(entry.name))', 'readFile(file)', 'readFile(orderSeqPath())', 'readdir(path.join(baseDir(), \'workspaces\'))'],
  ],
  'src/lib/standup-store.ts': [
    ['server', 'workspaces/<ws>/standup.json', 'readFile(filePath)', 'readFile(resolveStandupPath(wsId))', 'readdir(WORKSPACES_DIR)'],
  ],
  'src/lib/stats/daily-report-builder.ts': [
    ['server', 'stats/daily-reports/; transcripts through their source',
      'readFile(path.join(CACHE_DIR, `${date}.json`))', 'readFile(path.join(CACHE_DIR, file))', 'readdir(CACHE_DIR)'],
  ],
  'src/lib/stats/stats-cache.ts': [['server', 'stats/cache.json', 'readFile(CACHE_PATH)']],
  'src/lib/tab-lifecycle.ts': [['server', 'workspaces/<ws>/layout.json', 'readFile(resolveLayoutFile(ws.id))']],
  'src/lib/tab-orphans-service.ts': [['server', 'workspaces/<ws>/layout.json', 'readFile(resolveLayoutFile(ws.id))']],
  'src/lib/tab-orphans.ts': [['server', '/proc/uptime', 'readFile(file)']],
  'src/lib/tab-reaper.ts': [['server', 'the server\'s own /proc entry: whether this host has one', 'access(\'/proc/self/environ\')']],
  'src/lib/tab-role.ts': [['server', 'npx in the server\'s own node folder (process.execPath)', 'access(path.join(dir, \'npx\'))']],
  'src/lib/tab-token.ts': [['server', 'the tab tokens file', 'readFileSync(file)']],
  'src/lib/timeline-server.ts': [
    ['server', 'a remote tab\'s copy of its transcript', 'existsSync(copy.jsonlPath)'],
  ],
  'src/lib/tmux.ts': [
    ['server', 'the app\'s own tmux.conf and bin/ files', 'readFile(TMUX_CONFIG_PATH) ×2', 'readFile(path.join(CLI_BIN_DIR, file))'],
  ],
  'src/lib/turn-error-holds.ts': [['server', 'its JSON under .purplemux', 'readFile(this.file())']],
  'src/lib/vapid-keys.ts': [['server', 'vapid keys', 'readFile(VAPID_FILE)']],
  'src/lib/watch-store.ts': [['server', 'the watch store', 'readFile(file)']],
  'src/lib/workspace-deletions.ts': [['server', 'its JSON under .purplemux', 'readFile(file)']],
  'src/lib/workspace-home.ts': [['server', 'workspaces.json (readServerJson); the agent home only through agentSide()', 'readFile(file)']],
  'src/lib/workspace-layout-read.ts': [['server', 'workspaces/<ws>/layout.json', 'readFile(resolveLayoutFile(workspaceId))']],
  'src/lib/workspace-store.ts': [
    ['server', 'workspaces.json and the legacy tabs and layout files',
      'access(LEGACY_LAYOUT_FILE)', 'access(LEGACY_TABS_FILE)', 'access(WORKSPACES_FILE)', 'readFile(LEGACY_TABS_FILE)',
      'readFile(WORKSPACES_FILE) ×3', 'stat(WORKSPACES_FILE)'],
  ],
  'src/lib/workspace-token.ts': [
    ['server', 'workspace-tokens.json and its folder (a durable write)', 'openSync(dir)', 'openSync(tmp)', 'readFileSync(TOKENS_FILE)'],
  ],
  'src/pages/api/stats/cache-status.ts': [['server', 'stats/cache.json', 'access(CACHE_PATH)']],
  'src/pages/api/stats/uptime.ts': [['server', 'stats/ (its uptime cache)', 'readFile(CACHE_PATH)']],
};

/** A function (or an object of calls) that reads a path its caller gives. */
interface IReadHelper {
  /** The arguments that name the path, in a site's text. */
  paths: readonly number[];
  /** A function whose result is a path of the server's: a call straight on it is the server's read and needs no entry. */
  serverPath?: string;
}

/**
 * The functions that read a path they are given with fs in the server's own process (#194 r1 (2)), by module. The
 * local side's own objects are here too: used straight by a server module, they read as the server does.
 */
const READ_HELPERS: Record<string, Readonly<Record<string, IReadHelper>>> = {
  'src/lib/confine.ts': {
    realOfDeepest: { paths: [0] }, confineReal: { paths: [0, 1] }, realpathInside: { paths: [0, 1] },
    openChecked: { paths: [0] }, createChecked: { paths: [0] }, openVerified: { paths: [0, 1] }, openConfined: { paths: [0, 1] },
    readFileConfined: { paths: [0, 1] },
  },
  'src/lib/homes.ts': { realOrSelf: { paths: [0] } },
  'src/lib/job-file-policy.ts': { deniedReason: { paths: [1] } },
  'src/lib/layout-store.ts': {
    readLayoutFile: { paths: [0], serverPath: 'resolveLayoutFile' }, writeLayoutFile: { paths: [1], serverPath: 'resolveLayoutFile' },
  },
  'src/lib/host-signals.ts': { readHostSignalCommand: { paths: [0] } },
  'src/lib/fcm-auth.ts': { loadServiceAccount: { paths: [0] } },
  'src/lib/agent-side/runner-socket.ts': { placeRunnerSocket: { paths: [0] } },
  'src/lib/agent-side/load-local.ts': { loadLocalAgentSide: { paths: [0] } },
  'src/lib/agent-side/local.ts': { LOCAL_AGENT_SIDE: { paths: [] } },
  'src/lib/agent-side/local-files.ts': { LOCAL_AGENT_FILES: { paths: [] }, readRuleJudge: { paths: [0] }, confinedRefusal: { paths: [1] } },
  'src/lib/agent-side/local-proc.ts': { LOCAL_PROC: { paths: [] }, NODE_PROC_IO: { paths: [] }, localProcOn: { paths: [0] } },
  'src/lib/agent-side/runner-tmux-view.ts': { HOST_READS: { paths: [] } },
};

/** The modules that may hold an agent-side site: the local side, the runner that serves it, and the boot that installs it. */
const AGENT_SIDE_READERS = [
  'src/lib/agent-side/boot.ts', 'src/lib/agent-side/local-files.ts', 'src/lib/agent-side/local-proc.ts', 'src/lib/agent-side/local.ts',
  'src/lib/agent-side/runner-tmux-view.ts', 'src/lib/agent-side/runner.ts',
];

/** Every use of a read helper in src, its own module included, classed as FS_READS classes a read. */
const HELPER_CALLS: Record<string, readonly TReadEntry[]> = {
  'src/lib/agent-side/boot.ts': [
    ['agent-side', 'the server installs the local side at boot, behind agentSide()', 'loadLocalAgentSide as a value'],
  ],
  'src/lib/agent-side/local-files.ts': [
    ['agent-side', 'the local side judges and opens its own paths',
      'confinedRefusal(rule)', 'createChecked(file)', 'deniedReason(rule.denied ?? [])', 'openChecked(target)',
      'readRuleJudge(request.rule)', 'realOfDeepest(resolved)'],
  ],
  'src/lib/agent-side/local-proc.ts': [['agent-side', 'LOCAL_PROC is made of it', 'NODE_PROC_IO as a value', 'localProcOn(NODE_PROC_IO)']],
  'src/lib/agent-side/local.ts': [
    ['agent-side', 'the parts of LOCAL_AGENT_SIDE', 'LOCAL_AGENT_FILES as a value', 'LOCAL_PROC as a value ×2'],
  ],
  'src/lib/agent-side/runner-server.ts': [['server', 'the runner socket the server listens on', 'placeRunnerSocket(options.path)']],
  'src/lib/agent-side/runner-tmux-view.ts': [['agent-side', 'the start guard reads the host through it', 'HOST_READS as a value']],
  'src/lib/agent-side/runner.ts': [
    ['agent-side', 'the runner serves the local side, and compares its own home: it runs as the agents\' user',
      'LOCAL_AGENT_SIDE as a value', 'realOrSelf(linkHome)', 'realOrSelf(options.home ?? os.homedir())'],
  ],
  'src/lib/confine.ts': [
    ['given', 'each goes on with what its own caller gives',
      'confineReal(root, ...parts)', 'openChecked(file)', 'openConfined(root, ...parts)', 'openVerified([root], target)',
      'realOfDeepest(resolved)', 'realOfDeepest(target)'],
  ],
  'src/lib/fcm-channel.ts': [['server', 'the push service account file the config names', 'loadServiceAccount(filePath)']],
  'src/lib/handoff-path.ts': [
    ['server', 'the server\'s own state folder, by its real path (realServerState); the agents\' folders go through the agent side (S5b2-2d part 7c-4)',
      'realOfDeepest(resolved)'],
  ],
  'src/lib/homes.ts': [['server', 'the two home folders themselves, compared by real path: no read inside one', 'realOrSelf as a value']],
  'src/lib/host-signals.ts': [['server', 'config.json', 'readHostSignalCommand(path.join(serverHome(), \'.purplemux\', \'config.json\'))']],
  'src/lib/job-file-policy.ts': [
    ['server', 'the folders no job file may be in: the server\'s state, its home and the host\'s',
      'deniedReason(deniedJobRoots(agentUser)) ×2'],
  ],
  'src/lib/layout-store.ts': [
    ['server', 'workspaces/<ws>/layout.json: filePath is resolveLayoutFile(wsId) in each, or the path writeLayoutFile is given (its callers are listed)',
      'readLayoutFile(filePath) ×13', 'writeLayoutFile(filePath) ×11'],
  ],
  'src/lib/lock.ts': [['server', '/proc/<pid> of the lock\'s holder, a server', 'LOCAL_PROC as a value']],
  'src/lib/path-validation.ts': [
    ['server', 'a remote transcript\'s copy, the server\'s own: its source, and its judge in isAllowedJsonlPathReal (#210 r1 (1))',
      'LOCAL_AGENT_FILES as a value ×2'],
    ['server', 'the remote transcript copies folder, the server\'s own (underRemoteCopies)', 'realOrSelf(remote)'],
  ],
  'src/lib/workspace-store.ts': [
    ['server', 'the legacy layout file and workspaces/<ws>/layout.json',
      'readLayoutFile(LEGACY_LAYOUT_FILE)', 'readLayoutFile(layoutFile)', 'writeLayoutFile(layoutFile) ×2'],
  ],
};

/**
 * Exported functions that the derivation finds to read a path of a parameter (deriveReadHelpers), and that are no helper
 * of READ_HELPERS: each says why.
 */
const DERIVED_NOT_HELPERS: Record<string, string> = {
  localEntryOf: 'the app\'s own folder (__dirname); the parameter is for its test',
  generateDailyReport: 'a date, in a file name under stats/daily-reports/',
  readCachedReport: 'a date, in a file name under stats/daily-reports/',
};

/** Modules that read an agent file's bytes through the agent side and keep an fs metadata call: no other fs read. */
const AGENT_READERS_WITH_METADATA: string[] = [];
const METADATA_READ = /^(stat|lstat|access|exists|readdir|realpath|readlink)(Sync)?\(/;

/**
 * S5b2-2c: modules that read transcripts through their source and keep fs for files of their own only. Every fs use in
 * one is a call whose first argument is, as source text, one of `paths`: a whole-file or tail read of a transcript, a
 * listing of an agent folder or a stat of one is a finding. The value names the files.
 */
const TRANSCRIPT_READERS_WITH_SERVER_FILES: Record<string, { paths: string[]; what: string }> = {
  'src/lib/providers/codex/index.ts': { paths: ['promptPath'], what: 'workspaces/<ws>/codex-prompt.md, the server\'s own' },
  'src/lib/spend/spend-index.ts': { paths: ['INDEX_FILE', 'INDEX_TMP_FILE', 'STATS_DIR'], what: 'stats/ (the spend index)' },
  'src/lib/stats/stats-cache.ts': { paths: ['CACHE_PATH', 'CACHE_DIR'], what: 'stats/cache.json' },
  'src/lib/stats/daily-report-builder.ts': {
    paths: ['CACHE_DIR', 'path.join(CACHE_DIR, file)', 'path.join(CACHE_DIR, `${report.date}.json`)',
      'path.join(CACHE_DIR, `${date}.json`)'],
    // The codex child's output file is agent-side, in stats/codex-summary.ts (#170 r1 finding 2).
    what: 'stats/daily-reports/ (its cache)',
  },
  // S5b2-2d part 7b: the expected transcript, its project folder and the resume path are asked of the agent side.
  'src/lib/timeline-server.ts': { paths: ['copy.jsonlPath'], what: 'remote-transcripts/ (a remote tab\'s copy, the server\'s own)' },
};

/**
 * The second check: the names a module imports that give a path in the agents' home (r2 (1)), derived, not listed by
 * hand: `agentHome`, and to a fixed point over every module's top-level declarations, each const or function whose own
 * text uses an agent-home name (imported, by any binding form, or a declaration of the same module). A name a module
 * exports joins the set. The hand floor below names the ones the reviews named, so a regression in the derivation fails
 * the floor test. It follows only what it can, so it never decides the set: FS_READS and HELPER_CALLS do, and the
 * derivation must agree with them where it sees a path.
 *
 * What the two lists do not see (#194 r1 (3)):
 *   1. a value that changes behind an unchanged text: `stat(file)` stays `stat(file)` when `file` becomes another path.
 *      The class of a site is a reviewer's reading of where its path comes from, and a change to that line is reviewed
 *      as any other;
 *   2. a read helper that is new, exported, and reads through a private function or an object that its module lists
 *      already: the derivation sees it only in the forms it follows (a parameter, through `path.*` and variables);
 *   3. a read on an open descriptor or file handle (`handle.read`, `handle.readFile`): its open is the site;
 *   4. a read that is not fs or sqlite in this process: a child process (`git -C <cwd>`, `sh -c`), a native or a
 *      node_modules package that opens a path it is given, and a file under bin/;
 *   5. a module loaded through a computed specifier, `process.getBuiltinModule`, or `createRequire`, which a test holds
 *      to load-local.ts.
 * A straight use of the local side by a server module (LOCAL_AGENT_FILES.stat) is not a limit: it is on HELPER_CALLS.
 */
const AGENT_HOME_FLOOR = [
  'agentHome', 'listClaudeProjectsDirs', 'listWorkspaceClaudeHomes', 'listWorkspaceClaudeHomesOrFail', 'listWorkspaceGrokHomes',
  'workspaceHomeDir', 'agentWorkspaceDir', 'STATUSLINE_SCRIPT_PATH', 'CODEX_SESSIONS_DIR', 'GROK_HOME',
  'GROK_AUTH_PATH', 'GROK_BIN_DIR', 'GROK_HOOK_SCRIPT_PATH', 'HOOK_SPOOL_DIR', 'localTabEnvDir', 'awsConfigFile',
  'evaluatorEvidenceRoot', 'workspacesRoot', 'headlessChromePath',
];

const isLocalSpec = (spec: string): boolean => spec.startsWith('@/') || spec.startsWith('.');

/** The file (as `rel` names it) that a local specifier in the file `from` names, or null. */
type TResolve = (from: string, specifier: string) => string | null;
const resolveRel: TResolve = (from, specifier) => {
  const file = resolveLocal(path.join(ROOT, from), specifier);
  return file === null ? null : rel(file);
};

/** The name a module's default export joins the set under: per module, since every default has the one name. */
const defaultKey = (fileName: string): string => `default@${fileName}`;

/** The names a binding declares: `a`, `{ a, b: c }`, `[a, b]`. */
const boundNames = (name: ts.BindingName): string[] =>
  (ts.isIdentifier(name) ? [name.text] : name.elements.flatMap((el) => (ts.isOmittedExpression(el) ? [] : boundNames(el.name))));

interface IDeclaration { name: string; node: ts.Node; exported: boolean }

/**
 * The top-level declarations of `sf`, each with the node its value is: a const (each name of a destructure), a function,
 * a class (its statics with it), and the default export under `defaultKey`.
 */
const topDeclarations = (sf: ts.SourceFile): IDeclaration[] =>
  sf.statements.flatMap((statement): IDeclaration[] => {
    const modifiers = ts.canHaveModifiers(statement) ? ts.getModifiers(statement) : undefined;
    const exported = !!modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    const isDefault = exported && !!modifiers?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
    if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
      return [
        ...(statement.name ? [{ name: statement.name.text, node: statement, exported: exported && !isDefault }] : []),
        ...(isDefault ? [{ name: defaultKey(sf.fileName), node: statement, exported: true }] : []),
      ];
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      return [{ name: defaultKey(sf.fileName), node: statement.expression, exported: true }];
    }
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap((d) =>
      (d.initializer ? boundNames(d.name).map((name) => ({ name, node: d.initializer as ts.Node, exported })) : []));
  });

/** What an export specifier gives: a name of this module, a name of another module, or another module's namespace. */
type TAliasSource =
  | { kind: 'local'; name: string }
  | { kind: 'module'; file: string | null; name: string }
  | { kind: 'namespace'; file: string | null };
interface IAlias { exported: string; source: TAliasSource }

/**
 * The export lists of `sf`: `export { X }`, `export { X as Y }`, `export { X as Y } from`, `export * as ns from`.
 * `export * from` keeps each name, and the set holds names, so it needs no entry.
 */
const exportAliases = (sf: ts.SourceFile, resolve: TResolve): IAlias[] =>
  sf.statements.flatMap((statement): IAlias[] => {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly || !statement.exportClause) return [];
    const spec = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : null;
    const file = spec !== null && isLocalSpec(spec) ? resolve(sf.fileName, spec) : null;
    if (ts.isNamespaceExport(statement.exportClause)) return [{ exported: statement.exportClause.name.text, source: { kind: 'namespace', file } }];
    return statement.exportClause.elements.filter((el) => !el.isTypeOnly).map((el) => {
      const name = (el.propertyName ?? el.name).text;
      return {
        exported: el.name.text === 'default' ? defaultKey(sf.fileName) : el.name.text,
        source: spec === null ? { kind: 'local', name } : { kind: 'module', file, name },
      };
    });
  });

/** The local names `sf` binds to another module's default export (`import X from`, `import { default as X } from`), by key. */
const defaultImports = (sf: ts.SourceFile, resolve: TResolve): Map<string, string> => {
  const found = new Map<string, string>();
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !isLocalSpec(statement.moduleSpecifier.text)) continue;
    const file = resolve(sf.fileName, statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (file === null || !clause) continue;
    if (clause.name) found.set(clause.name.text, defaultKey(file));
    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const el of clause.namedBindings.elements) if (el.propertyName?.text === 'default') found.set(el.name.text, defaultKey(file));
    }
  }
  return found;
};

/** One module as the derivation reads it. */
interface INameModule {
  sf: ts.SourceFile;
  b: IBindings;
  decls: IDeclaration[];
  aliases: IAlias[];
  defaults: Map<string, string>;
}

const nameModule = (sf: ts.SourceFile, resolve: TResolve): INameModule => ({
  sf,
  b: bindings(sf, { label: 'homes', isModule: isLocalSpec, inner: new Set() }),
  decls: topDeclarations(sf),
  aliases: exportAliases(sf, resolve),
  defaults: defaultImports(sf, resolve),
});

/** Whether `node` uses a name of `names` (through the module's imports, default imports included) or of `local`. */
const usesName = (node: ts.Node, m: INameModule, names: ReadonlySet<string>, local: ReadonlySet<string>): boolean => {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      if (local.has(n.text) || names.has(m.b.named.get(n.text) ?? '') || names.has(m.defaults.get(n.text) ?? '')) found = true;
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && m.b.namespaces.has(n.expression.text) && names.has(n.name.text)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
};

/** `seed` and each declaration of `decls` that uses an agent-home name, to a fixed point. */
const closeOver = (decls: ReadonlyArray<{ name: string; node: ts.Node }>, m: INameModule, names: ReadonlySet<string>, seed: ReadonlySet<string>): Set<string> => {
  const local = new Set(seed);
  for (let more = true; more;) {
    more = false;
    for (const decl of decls) {
      if (local.has(decl.name) || !usesName(decl.node, m, names, local)) continue;
      local.add(decl.name);
      more = true;
    }
  }
  return local;
};

/** The agent-home names, derived over `files` to a fixed point (see AGENT_HOME_FLOOR). */
const deriveAgentHomeNames = (modules: readonly INameModule[]): Set<string> => {
  const names = new Set(['agentHome']);
  const byFile = new Map(modules.map((m) => [m.sf.fileName, m]));
  const gives = (m: INameModule, local: ReadonlySet<string>, source: TAliasSource): boolean => {
    if (source.kind === 'local') {
      return local.has(source.name) || names.has(m.b.named.get(source.name) ?? '') || names.has(m.defaults.get(source.name) ?? '');
    }
    if (source.file === null) return false;
    if (source.kind === 'module') return names.has(source.name === 'default' ? defaultKey(source.file) : source.name);
    const target = byFile.get(source.file);
    return !!target && [...target.decls.filter((d) => d.exported).map((d) => d.name), ...target.aliases.map((a) => a.exported)].some((n) => names.has(n));
  };
  for (let grew = true; grew;) {
    grew = false;
    const join = (name: string) => {
      if (names.has(name)) return;
      names.add(name);
      grew = true;
    };
    for (const m of modules) {
      const local = closeOver(m.decls, m, names, new Set());
      for (const decl of m.decls) if (decl.exported && local.has(decl.name)) join(decl.name);
      for (const alias of m.aliases) if (gives(m, local, alias.source)) join(alias.exported);
    }
  }
  return names;
};

/** Every call in `node`. */
const callsIn = (node: ts.Node): ts.CallExpression[] => {
  const calls: ts.CallExpression[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) calls.push(n);
    ts.forEachChild(n, visit);
  };
  visit(node);
  return calls;
};

/** What the name `id` is bound to where it stands: the nearest parameter or variable of that name, or null (an import, a global). */
const declarationOf = (id: ts.Identifier): ts.ParameterDeclaration | ts.VariableDeclaration | null => {
  for (let scope: ts.Node | undefined = id.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find((p) => boundNames(p.name).includes(id.text));
      if (parameter && ts.isParameter(parameter)) return parameter;
    }
    const lists = ts.isBlock(scope) || ts.isSourceFile(scope) || ts.isCaseOrDefaultClause(scope)
      ? scope.statements.flatMap((st) => (ts.isVariableStatement(st) ? [st.declarationList] : []))
      : (ts.isForStatement(scope) || ts.isForOfStatement(scope)) && scope.initializer && ts.isVariableDeclarationList(scope.initializer)
        ? [scope.initializer] : [];
    const found = lists.flatMap((list) => [...list.declarations]).find((d) => boundNames(d.name).includes(id.text));
    if (found) return found;
  }
  return null;
};

/**
 * Where the path `expr` comes from: the parameters and the other expressions it is built of, through `path.*` calls,
 * templates, `+`, `??`, `||`, a conditional, `await`, casts, and the initializer of a variable in scope. Any other call
 * is an origin of its own: what it returns is not its argument's path.
 */
const pathOrigins = (expr: ts.Expression, seen: Set<ts.Node> = new Set()): ts.Node[] => {
  if (seen.has(expr)) return [];
  seen.add(expr);
  const from = (...parts: readonly ts.Expression[]) => parts.flatMap((part) => pathOrigins(part, seen));
  if (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) || ts.isAwaitExpression(expr)
    || ts.isSatisfiesExpression(expr) || ts.isSpreadElement(expr)) return from(expr.expression);
  if (ts.isConditionalExpression(expr)) return from(expr.whenTrue, expr.whenFalse);
  if (ts.isTemplateExpression(expr)) return from(...expr.templateSpans.map((span) => span.expression));
  if (ts.isBinaryExpression(expr) && [ts.SyntaxKind.PlusToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken]
    .includes(expr.operatorToken.kind)) return from(expr.left, expr.right);
  if (ts.isCallExpression(expr) && ts.isPropertyAccessExpression(expr.expression) && ts.isIdentifier(expr.expression.expression)
    && expr.expression.expression.text === 'path') return from(...expr.arguments);
  if (ts.isIdentifier(expr)) {
    const declaration = declarationOf(expr);
    if (declaration && ts.isParameter(declaration)) return [declaration];
    if (declaration?.initializer && ts.isIdentifier(declaration.name) && !ts.isSourceFile(declaration.parent.parent.parent)) {
      return from(declaration.initializer);
    }
  }
  return [expr];
};

/** The parameters of a function that reach an fs read, by their index. */
type TReadParams = ReadonlySet<number>;

/**
 * A module with its fs read calls, for the helper pass. `paths`, when given, names the arguments each call reaches: a
 * write call's (writtenPaths); without it every argument of an fs call counts, as for the reads.
 */
interface IReadModule extends INameModule {
  reads: ReadonlyMap<ts.CallExpression, string>;
  paths?: ReadonlyMap<ts.CallExpression, ReadonlySet<number>>;
}

/** The read parameters of the function `call` calls: one of `local`, an import, a default import or a namespace member. */
const helperOf = (call: ts.CallExpression, m: INameModule, helpers: ReadonlyMap<string, TReadParams>, local: ReadonlyMap<string, TReadParams>): TReadParams | undefined => {
  const callee = call.expression;
  if (ts.isIdentifier(callee)) {
    return local.get(callee.text) ?? helpers.get(m.b.named.get(callee.text) ?? '') ?? helpers.get(m.defaults.get(callee.text) ?? '');
  }
  if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && m.b.namespaces.has(callee.expression.text)) {
    return helpers.get(callee.name.text);
  }
  return undefined;
};

/**
 * The exported functions that read a path they are given, with the parameters they read: confine.ts
 * `realpathInside(root, target)` reads both. A parameter counts when a path built of it goes to an fs read, or to
 * the read parameter of another such function, to a fixed point over every module.
 */
const deriveReadHelpers = (modules: readonly IReadModule[]): Map<string, TReadParams> => {
  const helpers = new Map<string, Set<number>>();
  const functions = modules.map((m) => ({
    m,
    fns: m.decls.flatMap(({ name, exported, node }) =>
      (ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node)
        ? [{ name, exported, parameters: [...node.parameters] as ts.Node[], calls: callsIn(node).map((call) => ({ call, origins: call.arguments.map((arg) => pathOrigins(arg)) })) }]
        : [])),
  }));
  for (let grew = true; grew;) {
    grew = false;
    for (const { m, fns } of functions) {
      const local = new Map<string, Set<number>>();
      for (let more = true; more;) {
        more = false;
        for (const fn of fns) {
          for (const { call, origins } of fn.calls) {
            const target = m.reads.has(call) ? null : helperOf(call, m, helpers, local);
            if (target === undefined) continue;
            const reaches = target ?? m.paths?.get(call) ?? null;
            for (const origin of origins.filter((_, at) => reaches === null || reaches.has(at)).flat()) {
              const index = fn.parameters.indexOf(origin);
              const reached = local.get(fn.name) ?? new Set<number>();
              if (index < 0 || reached.has(index)) continue;
              local.set(fn.name, reached.add(index));
              more = true;
            }
          }
        }
      }
      const publish = (name: string, reached: TReadParams | undefined) => {
        const known = helpers.get(name) ?? new Set<number>();
        for (const index of reached ?? []) {
          if (known.has(index)) continue;
          helpers.set(name, known.add(index));
          grew = true;
        }
      };
      for (const fn of fns) if (fn.exported) publish(fn.name, local.get(fn.name));
      for (const { exported, source } of m.aliases) {
        if (source.kind === 'local') publish(exported, local.get(source.name) ?? helpers.get(m.b.named.get(source.name) ?? ''));
        if (source.kind === 'module' && source.file !== null) publish(exported, helpers.get(source.name === 'default' ? defaultKey(source.file) : source.name));
      }
    }
  }
  return helpers;
};

/** Whether a path's origin is an agent-home name, a member of one, or what a call of one returns. */
const isHomeOrigin = (origin: ts.Node, m: INameModule, names: ReadonlySet<string>, own: ReadonlySet<string>): boolean => {
  if (ts.isCallExpression(origin)) return isHomeOrigin(origin.expression, m, names, own);
  return (ts.isIdentifier(origin) || ts.isPropertyAccessExpression(origin)) && usesName(origin, m, names, own);
};

/** Each call that hands an agent-home path to a read helper, at a parameter it reads. */
const agentHomeHelperReads = (m: INameModule, helpers: ReadonlyMap<string, TReadParams>, names: ReadonlySet<string>): ts.CallExpression[] => {
  const own = closeOver(m.decls, m, names, new Set());
  const none = new Map<string, TReadParams>();
  return callsIn(m.sf).filter((call) => {
    const target = helperOf(call, m, helpers, none);
    return !!target && call.arguments.some((arg, at) => target.has(at) && pathOrigins(arg).some((origin) => isHomeOrigin(origin, m, names, own)));
  });
};

/** The fs calls of `m` whose path is seen to come from the agents' home, as `siteText`: a read's first argument, a write's `paths`. */
const agentHomeFsReads = (m: IReadModule, names: ReadonlySet<string>): string[] => {
  const own = closeOver(m.decls, m, names, new Set());
  const judged = (call: ts.CallExpression) => call.arguments.filter((_, at) => (m.paths?.get(call) ?? new Set([0])).has(at));
  return [...m.reads].filter(([call]) => judged(call).some((arg) => pathOrigins(arg).some((origin) => isHomeOrigin(origin, m, names, own))))
    .map(([, site]) => site);
};

/** Each fs read call of `sf` (READ_CALLS), with its `siteText`. */
const fsReadCalls = (sf: ts.SourceFile, fsb: IBindings): Map<ts.CallExpression, string> => {
  const calls = new Map<ts.CallExpression, string>();
  memberUses(sf, fsb, READ_CALLS, (use, member) => {
    const call = calleeCall(use);
    if (call) calls.set(call, siteText(sf, use, member));
    return null;
  });
  return calls;
};

/** The calls that read an agent's file through the agent side (S5b2-2a, S5b2-2c): a module that binds one is a reader. */
const SOURCE_READS = new Set(['transcriptSource', 'transcriptSourceWith', 'agentFileSource', 'uploadSource', 'transcriptLines', 'transcriptText', 'readTranscript']);

/**
 * The source reads `sf` reaches in the source modules (transcript-source, path-validation): a name it binds (an import,
 * a require, an import(), a destructure) and a member of a namespace (`import * as pv`, `pv.transcriptSource`; review
 * r1 (1b)). A computed member of a namespace, or a namespace that leaves a member access, can reach any read: it counts
 * as one, named so.
 */
const sourceReads = (sf: ts.SourceFile): string[] => {
  const b = bindings(sf, { label: 'source', isModule: (spec) => /(^|\/)(transcript-source|path-validation)$/.test(spec), inner: new Set() });
  const found = new Set([...b.named.values()].filter((name) => SOURCE_READS.has(name)));
  for (const use of memberUses(sf, b, SOURCE_READS, (_node, member) => (found.add(member), ''))) {
    if (/ a (computed source member|source value)/.test(use)) found.add('a source namespace');
  }
  return [...found].sort();
};

/** The server entry outside src (review r2 (2)): it loads modules and may write too. */
const ENTRIES = ['server.ts'].map((file) => path.join(ROOT, file));

const sourcesUnder = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourcesUnder(full);
    return /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith('.d.ts') ? [full] : [];
  });

const rel = (file: string) => path.relative(ROOT, file);

/** The file a local specifier names (`@/x`, `./x`), or null for a package. */
const resolveLocal = (from: string, specifier: string): string | null => {
  let base: string;
  if (specifier.startsWith('@/')) base = path.join(SRC, specifier.slice(2));
  else if (specifier.startsWith('.')) base = path.resolve(path.dirname(from), specifier);
  else return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts'), path.join(base, 'index.tsx')]) {
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
  }
  return null;
};

interface IScan {
  files: Map<string, ts.SourceFile>;
  reexporters: Set<string>;
  writes: Map<string, string[]>;
  /** Every fs write of each module, as `fsWriteSites` gives it. */
  writeSites: Map<string, string[]>;
  /** Every use of a write helper (WRITE_HELPERS) of each module, as `siteText`. */
  writeHelperUses: Map<string, string[]>;
  /** The derived write helpers, by exported name. */
  derivedWriteHelpers: Map<string, TReadParams>;
  /** The fs writes, and the write helper calls, that the derivation sees an agent-home path in, by module. */
  homeFsWrites: Map<string, string[]>;
  homeHelperWrites: Map<string, string[]>;
  /** Every fs read and sqlite open of each module, as `siteText`. */
  reads: Map<string, string[]>;
  /** Every use of a read helper (READ_HELPERS) of each module, as `siteText`. */
  helperUses: Map<string, string[]>;
  /** The derived agent-home names (deriveAgentHomeNames). */
  agentHomeNames: Set<string>;
  /** The derived read helpers (deriveReadHelpers), by exported name. */
  derivedHelpers: Map<string, TReadParams>;
  /** The helper calls that the derivation sees an agent-home path in, as `siteText`, by module. */
  homeHelperReads: Map<string, string[]>;
  /** The fs reads that the derivation sees an agent-home path in, as `siteText`, by module. */
  homeFsReads: Map<string, string[]>;
  modules: Map<string, string[]>;
  /** The modules that bind a source read (`sourceReads`). */
  readers: Set<string>;
}

/**
 * Whether `sf` holds a string that ends in `/<module>`, as each specifier that loads that module does. The binding passes
 * run only on such a file (the scan's time, #194 r1 (6)).
 */
const namesModule = (sf: ts.SourceFile, module: string): boolean =>
  ['\'', '"', '`'].some((quote) => ['', '.ts', '.tsx', '.js'].some((end) => sf.text.includes(`/${module}${end}${quote}`)));

/** The read helper a module declares: what READ_HELPERS says of one exported name. */
type THelpers = Readonly<Record<string, IReadHelper>>;

/** The site of a use of the helper `name`, or null: a call on the path that `serverPath` makes is the server's read. */
const helperSite = (sf: ts.SourceFile, use: ts.Node, name: string, helper: IReadHelper): string | null => {
  const arg = calleeCall(use)?.arguments[helper.paths[0]];
  if (helper.serverPath && arg && ts.isCallExpression(arg) && arg.expression.getText(sf).split('.').at(-1) === helper.serverPath) return null;
  return siteText(sf, use, name, helper.paths);
};

/**
 * Each use in `sf` of a helper of the module `file`, as `siteText`: through any binding form of an import, an export list
 * that hands it on, and, in `file` itself, each use of its own name.
 */
const helperUsesOf = (sf: ts.SourceFile, file: string, helpers: THelpers, resolve: TResolve = resolveRel): string[] => {
  const names = new Set(Object.keys(helpers));
  if (sf.fileName === file) {
    const sites: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node) && names.has(node.text) && !isDeclarationName(node) && !ts.isExportSpecifier(node.parent)) {
        const site = helperSite(sf, node, node.text, helpers[node.text]);
        if (site !== null) sites.push(site);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    return sites;
  }
  if (!namesModule(sf, path.basename(file).replace(/\.tsx?$/, ''))) return [];
  const isHelperModule = (specifier: string) => isLocalSpec(specifier) && resolve(sf.fileName, specifier) === file;
  const b = bindings(sf, { label: 'helper', isModule: isHelperModule, inner: new Set() });
  const handedOn = sf.statements.flatMap((statement): string[] => {
    if (!ts.isExportDeclaration(statement) || statement.isTypeOnly) return [];
    const clause = statement.exportClause;
    const from = statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier) ? isHelperModule(statement.moduleSpecifier.text) : null;
    if (from === false) return [];
    if (!clause || ts.isNamespaceExport(clause)) return from ? ['export *'] : [];
    return clause.elements.map((el) => (el.propertyName ?? el.name).text)
      .map((name) => (from ? name : b.named.get(name) ?? '')).filter((name) => names.has(name)).map((name) => `export ${name}`);
  });
  const called = memberSites(sf, b, names, (use, name) => (ts.isExportSpecifier(use.parent) ? null : helperSite(sf, use, name, helpers[name])));
  return [...handedOn, ...called];
};

/** The whole tree, parsed once (review r1 F6): the re-exporters to a fixed point, then each file's writes and reads. */
const scanTree = (): IScan => {
  const files = new Map<string, ts.SourceFile>();
  for (const file of [...sourcesUnder(SRC), ...ENTRIES]) {
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    files.set(file, ts.createSourceFile(rel(file), fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, kind));
  }
  const reexporters = new Set<string>();
  const isFsFrom = (from: string): TIsFs => (specifier) => {
    if (FS_MODULES.has(specifier)) return true;
    if (reexporters.size === 0) return false;
    const local = resolveLocal(from, specifier);
    return local !== null && reexporters.has(local);
  };
  const fsb = new Map([...files].map(([file, sf]) => [file, fsBindings(sf, isFsFrom(file))]));
  const bindingsOf = (file: string) => fsb.get(file) as ReturnType<typeof fsBindings>;
  for (let grew = true; grew;) {
    grew = false;
    for (const [file, sf] of files) {
      if (!reexporters.has(file) && reexportsFs(sf, bindingsOf(file))) {
        reexporters.add(file);
        grew = true;
      }
    }
    // A new re-exporter makes its importers load fs.
    if (grew) for (const [file, sf] of files) fsb.set(file, fsBindings(sf, isFsFrom(file)));
  }
  const writes = new Map<string, string[]>();
  const writeSites = new Map<string, string[]>();
  const writeHelperUses = new Map<string, string[]>();
  const writeModules: IReadModule[] = [];
  const reads = new Map<string, string[]>();
  const helperUses = new Map<string, string[]>();
  const modules = new Map<string, string[]>();
  const readers = new Set<string>();
  const readModules: IReadModule[] = [];
  for (const [file, sf] of files) {
    const b = bindingsOf(file);
    const name = rel(file);
    // A file that loads no fs module makes no fs call: the passes over it are skipped (#194 r1).
    const loadsFs = b.modules.length > 0;
    modules.set(name, b.modules);
    const found = loadsFs ? fsWrites(sf, b) : [];
    if (found.length) writes.set(name, found);
    const written = loadsFs ? fsWriteSites(sf, b) : [];
    if (written.length) writeSites.set(name, written);
    const writeUses = Object.entries(WRITE_HELPERS).flatMap(([helper, names]) => helperUsesOf(sf, helper, names));
    if (writeUses.length) writeHelperUses.set(name, writeUses);
    const writeCalls = loadsFs ? fsWriteCalls(sf, b) : new Map();
    const read = [...(loadsFs ? fsReadSites(sf, b) : []), ...sqliteOpens(sf)];
    if (read.length) reads.set(name, read);
    const uses = Object.entries(READ_HELPERS).flatMap(([helper, names]) => helperUsesOf(sf, helper, names));
    if (uses.length) helperUses.set(name, uses);
    if (['transcript-source', 'path-validation'].some((module) => namesModule(sf, module)) && sourceReads(sf).length) readers.add(name);
    const named = nameModule(sf, resolveRel);
    readModules.push({ ...named, reads: loadsFs ? fsReadCalls(sf, b) : new Map() });
    writeModules.push({
      ...named,
      reads: new Map([...writeCalls].map(([call, { site }]) => [call, site])),
      paths: new Map([...writeCalls].map(([call, { paths }]) => [call, paths])),
    });
  }
  const agentHomeNames = deriveAgentHomeNames(readModules);
  const derivedHelpers = deriveReadHelpers(readModules);
  const homeHelperReads = new Map(readModules.flatMap((m): Array<[string, string[]]> => {
    const found = agentHomeHelperReads(m, derivedHelpers, agentHomeNames).map((call) => call.expression.getText(m.sf).split('.').at(-1) as string);
    return found.length ? [[m.sf.fileName, found]] : [];
  }));
  const homeFsReads = new Map(readModules.map((m) => [m.sf.fileName, agentHomeFsReads(m, agentHomeNames)]));
  const derivedWriteHelpers = deriveReadHelpers(writeModules);
  const homeFsWrites = new Map(writeModules.map((m) => [m.sf.fileName, agentHomeFsReads(m, agentHomeNames)]));
  const homeHelperWrites = new Map(writeModules.flatMap((m): Array<[string, string[]]> => {
    const found = agentHomeHelperReads(m, derivedWriteHelpers, agentHomeNames).map((call) => call.expression.getText(m.sf).split('.').at(-1) as string);
    return found.length ? [[m.sf.fileName, found]] : [];
  }));
  return {
    files, reexporters, writes, writeSites, writeHelperUses, derivedWriteHelpers, homeFsWrites, homeHelperWrites, reads, helperUses,
    agentHomeNames, derivedHelpers, homeHelperReads, homeFsReads, modules, readers,
  };
};

let scan: IScan;

/** `sites` sorted, each once, with `×n` for n of it: the form an entry takes. */
const counted = (sites: readonly string[]): string[] => {
  const times = new Map<string, number>();
  for (const site of sites) times.set(site, (times.get(site) ?? 0) + 1);
  return [...times].map(([site, n]) => (n === 1 ? site : `${site} ×${n}`)).sort();
};

const byModule = (sites: ReadonlyMap<string, readonly string[]>): Record<string, string[]> =>
  Object.fromEntries([...sites].map(([file, found]) => [file, counted(found)]).sort(([a], [b]) => (a < b ? -1 : 1)));

const listed = (list: Record<string, readonly TReadEntry[]>): Record<string, string[]> =>
  Object.fromEntries(Object.entries(list).map(([file, entries]) => [file, entries.flatMap(([, , ...sites]) => sites).sort()]));

/** The sites of `file` in both lists that are of one of `classes`. */
const sitesOf = (file: string, ...classes: TReadClass[]): string[] =>
  [...(FS_READS[file] ?? []), ...(HELPER_CALLS[file] ?? [])].filter(([whose]) => classes.includes(whose)).flatMap(([, , ...sites]) => sites);

/** The reads of `found` (each module's sites) that `list` gives neither to S5b2-2d nor to the agent side. */
const misclassed = (found: ReadonlyMap<string, readonly string[]>, list: Record<string, readonly TReadEntry[]>): string[] =>
  [...found].flatMap(([file, sites]) => {
    const agents = new Set((list[file] ?? []).filter(([whose]) => whose === AGENT_HOME_PART || whose === 'agent-side')
      .flatMap(([, , ...texts]) => texts.map((text) => text.replace(/ ×\d+$/, ''))));
    return sites.filter((site) => !agents.has(site)).map((site) => `${file} ${site}`);
  });

const timesOf = (site: string): number => Number(/ ×(\d+)$/.exec(site)?.[1] ?? 1);

/** The S5b2-2d set: each module with the number of its sites, of both lists, that still read an agent's file as the server. */
const agentHomePart = (): Record<string, number> =>
  Object.fromEntries([...new Set([...Object.keys(FS_READS), ...Object.keys(HELPER_CALLS)])].sort()
    .map((file): [string, number] => [file, sitesOf(file, AGENT_HOME_PART).reduce((sum, site) => sum + timesOf(site), 0)])
    .filter(([, count]) => count > 0));


beforeAll(() => {
  scan = scanTree();
}, 120_000);

/** The sites of `file` in the write lists that are of one of `classes`. */
const writeSitesOf = (file: string, ...classes: TReadClass[]): string[] =>
  [...(FS_WRITES[file] ?? []), ...(WRITE_HELPER_CALLS[file] ?? [])].filter(([whose]) => classes.includes(whose)).flatMap(([, , ...sites]) => sites);

describe('every fs write in src is listed by its call and path (S5b1 review r1 F2, later_write_sites)', () => {
  it('each fs write is on FS_WRITES by its call and the paths it writes, and each entry is in the tree', () => {
    expect(byModule(scan.writeSites)).toEqual(listed(FS_WRITES));
  });

  it('each use of a write helper is on WRITE_HELPER_CALLS by its call and path, and each entry is in the tree', () => {
    expect(byModule(scan.writeHelperUses)).toEqual(listed(WRITE_HELPER_CALLS));
  });

  it('the site scan sees every module that the write scan sees', () => {
    expect([...scan.writes.keys()].sort()).toEqual([...scan.writeSites.keys()].sort());
  });

  it('only the local side holds an agent-side write, and no write is left to move (S5b2-2d)', () => {
    const lists = [...Object.keys(FS_WRITES), ...Object.keys(WRITE_HELPER_CALLS)];
    expect([...new Set(lists.filter((file) => writeSitesOf(file, 'agent-side').length > 0))].sort()).toEqual(AGENT_SIDE_WRITERS);
    expect(lists.filter((file) => writeSitesOf(file, AGENT_HOME_PART).length > 0)).toEqual([]);
  });

  it('a module that writes a path it is given names its write helpers, and each helper is an export of its module', () => {
    const given = [...new Set([...Object.keys(FS_WRITES), ...Object.keys(WRITE_HELPER_CALLS)])].filter((file) => writeSitesOf(file, 'given').length > 0);
    expect(given.filter((file) => !(file in WRITE_HELPERS))).toEqual([]);
    const stale = Object.entries(WRITE_HELPERS).flatMap(([file, helpers]) => {
      const exported = new Set(topDeclarations(scan.files.get(path.join(ROOT, file)) as ts.SourceFile).filter((d) => d.exported).map((d) => d.name));
      return Object.keys(helpers).filter((name) => !exported.has(name)).map((name) => `${file} ${name}`);
    });
    expect(stale).toEqual([]);
  });

  it('each exported function that the derivation finds to write a parameter is a write helper, or says why it is none', () => {
    const helpers = new Set(Object.values(WRITE_HELPERS).flatMap((names) => Object.keys(names)));
    expect([...scan.derivedWriteHelpers.keys()].filter((name) => !helpers.has(name) && !(name in DERIVED_NOT_WRITE_HELPERS))).toEqual([]);
    expect(Object.keys(DERIVED_NOT_WRITE_HELPERS).filter((name) => helpers.has(name) || !scan.derivedWriteHelpers.has(name))).toEqual([]);
  });

  it('an fs write of a path that comes from the agents\' home is agent-side, and no write helper is handed one', () => {
    expect(misclassed(scan.homeFsWrites, FS_WRITES)).toEqual([]);
    expect([...scan.homeHelperWrites.keys()]).toEqual([]);
  });

  it('a module whose writes are all the server\'s makes no agent-side file call: a module is one side or the other (S5b1 r2, S5b2)', () => {
    const servers = Object.entries(FS_WRITES).filter(([, entries]) => entries.every(([whose]) => whose === 'server')).map(([file]) => file);
    const mixed = servers.flatMap((file) => agentSideFiles(scan.files.get(path.join(ROOT, file)) as ts.SourceFile));
    expect(mixed).toEqual([]);
  });

  it('scans the server entry too (review r2 (2))', () => {
    expect(scan.modules.has('server.ts')).toBe(true);
  });

  it('no module re-exports fs', () => {
    expect([...scan.reexporters].map(rel)).toEqual([]);
  });

  it.each(AGENT_ONLY)('%s loads no fs module', (file) => {
    expect(scan.modules.get(file)).toEqual([]);
  });

  it.each(CONVERTED_WITH_READS)('%s makes no fs write and is on no write list', (file) => {
    expect(scan.modules.has(file)).toBe(true);
    expect(scan.writes.get(file) ?? []).toEqual([]);
    expect(file in FS_WRITES).toBe(false);
  });
});

describe('every fs read in src is listed with whose file it reads (S5b2-2d, #194 r1)', () => {
  it('each fs read and sqlite open is on FS_READS by its call and path, and each entry is in the tree', () => {
    expect(byModule(scan.reads)).toEqual(listed(FS_READS));
  });

  it('each use of a read helper is on HELPER_CALLS by its call and path, and each entry is in the tree', () => {
    expect(byModule(scan.helperUses)).toEqual(listed(HELPER_CALLS));
  });

  it('each entry says what its files are', () => {
    const blank = [FS_READS, HELPER_CALLS, FS_WRITES, WRITE_HELPER_CALLS].flatMap((list) =>
      Object.entries(list).flatMap(([file, entries]) => entries.filter(([, what]) => what.trim() === '').map(([whose]) => `${file} ${whose}`)));
    expect(blank).toEqual([]);
  });

  it('a site text is of one class in a module, so its count is one class\'s', () => {
    const twice = [FS_READS, HELPER_CALLS, FS_WRITES, WRITE_HELPER_CALLS].flatMap((list) => Object.entries(list).flatMap(([file, entries]) => {
      const texts = entries.flatMap(([, , ...sites]) => sites.map((site) => site.replace(/ ×\d+$/, '')));
      return texts.filter((text, at) => texts.indexOf(text) !== at).map((text) => `${file} ${text}`);
    }));
    expect(twice).toEqual([]);
  });

  it('a module that reads a path it is given names its read helpers, and each helper is an export of its module', () => {
    const given = [...new Set([...Object.keys(FS_READS), ...Object.keys(HELPER_CALLS)])].filter((file) => sitesOf(file, 'given').length > 0);
    expect(given.filter((file) => !(file in READ_HELPERS))).toEqual([]);
    const stale = Object.entries(READ_HELPERS).flatMap(([file, helpers]) => {
      const exported = new Set(topDeclarations(scan.files.get(path.join(ROOT, file)) as ts.SourceFile).filter((d) => d.exported).map((d) => d.name));
      return Object.keys(helpers).filter((name) => !exported.has(name)).map((name) => `${file} ${name}`);
    });
    expect(stale).toEqual([]);
  });

  it('only the agent side\'s own modules hold an agent-side read', () => {
    const files = [...Object.keys(FS_READS), ...Object.keys(HELPER_CALLS)].filter((file) => sitesOf(file, 'agent-side').length > 0);
    expect([...new Set(files)].sort()).toEqual(AGENT_SIDE_READERS);
  });

  // Service-user mode needs this set to be {}: each site reads an agent's file that the server's own user cannot read.
  // The boot refusal belongs to the cut-over (S8); until then the empty set is a deploy gate.
  it(`the ${AGENT_HOME_PART} set: each module with the sites that are left; it must be {} before service-user mode`, () => {
    expect(agentHomePart()).toEqual({});
  });

  it('only load-local.ts makes a require of its own: a module loaded through one is not scanned', () => {
    const makers = [...scan.files.values()].filter((sf) => /\bcreateRequire\b/.test(sf.text)).map((sf) => sf.fileName);
    expect(makers).toEqual(['src/lib/agent-side/load-local.ts']);
  });

  it.each(TRANSCRIPT_READERS)('%s loads no fs module: it reads through its transcript source', (file) => {
    expect(scan.modules.get(file)).toEqual([]);
  });
});

describe('the second check: the read helpers and the agent-home paths that can be followed', () => {
  it('each exported function that the derivation finds to read a parameter is a read helper, or says why it is none', () => {
    const helpers = new Set(Object.values(READ_HELPERS).flatMap((names) => Object.keys(names)));
    expect([...scan.derivedHelpers.keys()].filter((name) => !helpers.has(name) && !(name in DERIVED_NOT_HELPERS))).toEqual([]);
    expect(Object.keys(DERIVED_NOT_HELPERS).filter((name) => helpers.has(name) || !scan.derivedHelpers.has(name))).toEqual([]);
  });

  it(`a call that hands an agent-home path to a read helper is classed ${AGENT_HOME_PART}`, () => {
    // Parts 7a (#196) and 7b (#198) moved the last two such calls (uploads-store.ts, status-manager.ts). A new one fails
    // here until it is listed; the synthetic cases below show that the derivation finds one.
    expect([...scan.homeHelperReads.keys()]).toEqual([]);
    const wrong = [...scan.homeHelperReads].flatMap(([file, names]) =>
      names.filter((name) => !sitesOf(file, AGENT_HOME_PART).some((site) => site.startsWith(`${name}(`))).map((name) => `${file} ${name}`));
    expect(wrong).toEqual([]);
  });

  it(`an fs read of a path that comes from the agents' home is classed ${AGENT_HOME_PART} or agent-side`, () => {
    expect(misclassed(scan.homeFsReads, FS_READS)).toEqual([]);
  });

  it('the derived agent-home names hold every name the reviews named (the floor)', () => {
    expect(AGENT_HOME_FLOOR.filter((name) => !scan.agentHomeNames.has(name))).toEqual([]);
  });

  const sf = (name: string, code: string) => ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
  /** A synthetic module `./x` or `@/lib/x` is the file `x.ts`; nothing is looked up on disk. */
  const synthetic: TResolve = (_from, specifier) => `${path.basename(specifier)}.ts`;
  const HOME = "import { agentHome } from '@/lib/homes'; ";
  const derived = (...files: Array<[name: string, code: string]>) =>
    [...deriveAgentHomeNames(files.map(([name, code]) => nameModule(sf(name, code), synthetic)))].filter((name) => name !== 'agentHome').sort();

  it('the derivation follows a name through consts, functions, aliases and namespaces, and stops at the server home', () => {
    const names = deriveAgentHomeNames([
      sf('a.ts', "import { agentHome as h } from '@/lib/homes'; const BASE = path.join(h(), 'x'); export const A = path.join(BASE, 'a');"
        + " export function aDir() { return BASE; } export const S = path.join(serverHome(), 'y');"),
      sf('b.ts', "import * as a from './a'; export const B = path.join(a.A, 'b'); export const C = 'c';"),
      sf('c.ts', "import { B } from '@/lib/b'; export const D = () => [B];"),
    ].map((file) => nameModule(file, synthetic)));
    expect([...names].sort()).toEqual(['A', 'B', 'D', 'aDir', 'agentHome']);
  });

  // 2d-6: the five forms that #162 r3 (2) named as limits.
  it.each<[form: string, files: Array<[string, string]>, names: string[]]>([
    ['a class static member', [
      ['a.ts', `${HOME}export class Paths { static ROOT = path.join(agentHome(), 'x'); }`],
      ['b.ts', "import { Paths } from './a'; export const B = path.join(Paths.ROOT, 'b');"],
    ], ['B', 'Paths']],
    ['an alias re-export of a module\'s own name', [
      ['a.ts', `${HOME}const ROOT = agentHome(); const OTHER = '/x'; export { ROOT as Y, OTHER as Z };`],
      ['b.ts', "import { Y, Z } from './a'; export const B = [Y]; export const C = [Z];"],
    ], ['B', 'Y']],
    ['an export list with no alias', [['a.ts', `${HOME}const ROOT = agentHome(); export { ROOT };`]], ['ROOT']],
    ['an alias re-export of an imported name', [['a.ts', `${HOME}export { agentHome as Home };`]], ['Home']],
    ['an alias re-export from another module', [
      ['a.ts', `${HOME}export const A = agentHome(); export const S = 's';`], ['b.ts', "export { A as Y, S as Z } from './a';"],
    ], ['A', 'Y']],
    ['export * as ns from a module with an agent-home name, and not from one without', [
      ['a.ts', `${HOME}export const A = agentHome();`], ['c.ts', "export const C = 'c';"],
      ['b.ts', "export * as ns from './a'; export * as plain from './c';"],
      ['d.ts', "import { ns, plain } from './b'; export const D = ns.A; export const E = plain.C;"],
    ], ['A', 'D', 'ns']],
    ['a destructured export', [
      ['a.ts', `${HOME}const dirs = () => ({ a: agentHome(), b: '' }); export const { a, b: c } = dirs(); export const [d] = [agentHome()]; export const { e } = other();`],
    ], ['a', 'c', 'd']],
    ['a default export of an expression', [
      ['a.ts', `${HOME}export default path.join(agentHome(), 'x');`],
      ['b.ts', "import root from './a'; export const B = path.join(root, 'b');"],
      ['c.ts', "import root from './d'; export const C = root;"], ['d.ts', "export default '/srv';"],
    ], ['B', 'default@a.ts']],
    ['a default export of a function, a class and a listed name', [
      ['a.ts', `${HOME}export default function dir() { return agentHome(); }`],
      ['b.ts', `${HOME}export default class { static R = agentHome(); }`],
      ['c.ts', `${HOME}const ROOT = agentHome(); export { ROOT as default };`],
      ['d.ts', "import { default as c } from './c'; export const D = c; export { default as E } from './a';"],
    ], ['D', 'E', 'default@a.ts', 'default@b.ts', 'default@c.ts']],
  ])('the derivation follows %s', (_form, files, names) => {
    expect(derived(...files)).toEqual([...names].sort());
  });

  /** The helper reads of `caller`, with `helper` as the module `./helper`, and any others by name. */
  const helperReadsIn = (caller: string, helper: string, others: Array<[string, string]> = []): string[] => {
    const files = [sf('helper.ts', helper), ...others.map(([name, code]) => sf(name, code)), sf('caller.ts', HOME + caller)];
    const modules = files.map((file): IReadModule => ({ ...nameModule(file, synthetic), reads: fsReadCalls(file, fsBindings(file)) }));
    return agentHomeHelperReads(modules[modules.length - 1], deriveReadHelpers(modules), deriveAgentHomeNames(modules))
      .map((call) => call.expression.getText());
  };
  const REAL = "import fs from 'fs'; export const real = (label: string, p: string) => { const q = path.resolve(p); return fs.realpathSync(q); };";

  it.each<[why: string, caller: string, helper: string, found: string[]]>([
    ['a path passed straight', "import { real } from './helper'; real('x', agentHome());", REAL, ['real']],
    ['a path built in a variable of the caller', "import { real } from './helper'; const f = (n) => { const p = path.join(agentHome(), n); return real('x', p); };", REAL, ['real']],
    ['a module const and a template', "import { real } from './helper'; const ROOT = agentHome(); const f = () => real('x', `${ROOT}/a`);", REAL, ['real']],
    ['a fallback and a cast', "import { real } from './helper'; real('x', (given ?? agentHome()) as string);", REAL, ['real']],
    ['a namespace import', "import * as h from './helper'; h.real('x', agentHome());", REAL, ['h.real']],
    ['a default import', "import real from './helper'; real(agentHome());", "import fs from 'fs'; export default function real(p) { return fs.readFileSync(p); }", ['real']],
    ['an export list', "import { r } from './helper'; r(agentHome());", "import fs from 'fs'; const real = (p) => fs.existsSync(p); export { real as r };", ['r']],
    ['a helper that hands it to a private one', "import { outer } from './helper'; outer(agentHome());",
      "import fs from 'fs'; const inner = (p) => fs.statSync(p); export const outer = (p) => inner(path.join(p, 'x'));", ['outer']],
    ['a parameter the helper does not read', "import { real } from './helper'; real(agentHome(), '/srv');", REAL, []],
    ['a server path', "import { real } from './helper'; real('x', '/srv/x');", REAL, []],
    ['what another call makes of the path', "import { real } from './helper'; real('x', hash(agentHome()));", REAL, []],
    ['what a method of another object makes of the path', "import { real } from './helper'; real('x', digest.of(agentHome()));", REAL, []],
    ['a name shadowed by a parameter', "import { real } from './helper'; const ROOT = agentHome(); const f = (ROOT) => real('x', ROOT);", REAL, []],
    ['a helper that reads nothing', "import { real } from './helper'; real('x', agentHome());", "export const real = (l, p) => path.resolve(p);", []],
  ])('the helper pass judges %s', (_why, caller, helper, found) => {
    expect(helperReadsIn(caller, helper)).toEqual(found);
  });

  /** The agent-home fs reads of `code`, and those of them that are misclassed when `whose` is the class of every read in it. */
  const homeReadsIn = (code: string, whose: TReadClass) => {
    const file = sf('caller.ts', `import fs from 'fs/promises'; ${HOME}${code}`);
    const m: IReadModule = { ...nameModule(file, synthetic), reads: fsReadCalls(file, fsBindings(file)) };
    const found = new Map([['caller.ts', agentHomeFsReads(m, deriveAgentHomeNames([m]))]]);
    return { found: found.get('caller.ts'), wrong: misclassed(found, { 'caller.ts': [[whose, 'x', ...counted([...m.reads.values()])]] }) };
  };

  it.each<[why: string, code: string, found: string[]]>([
    ['a path built in the call', "fs.readFile(path.join(agentHome(), 'a'));", ["readFile(path.join(agentHome(), 'a'))"]],
    ['a module const', 'const ROOT = agentHome(); const f = () => fs.readdir(ROOT);', ['readdir(ROOT)']],
    ['a variable of the function', 'const f = async () => { const p = `${agentHome()}/a`; await fs.stat(p); };', ['stat(p)']],
    ['two reads of one text', 'const ROOT = agentHome(); fs.stat(ROOT); fs.stat(ROOT);', ['stat(ROOT)', 'stat(ROOT)']],
    ['a path of the server, and a home in another argument', "fs.readFile('/srv/x', agentHome()); fs.stat(serverHome());", []],
  ])('an fs read of the agents\' home is the server\'s in no class: %s', (_why, code, found) => {
    const wrong = found.map((site) => `caller.ts ${site}`);
    expect(homeReadsIn(code, 'server')).toEqual({ found, wrong });
    expect(homeReadsIn(code, 'given')).toEqual({ found, wrong });
    expect(homeReadsIn(code, AGENT_HOME_PART)).toEqual({ found, wrong: [] });
    expect(homeReadsIn(code, 'agent-side')).toEqual({ found, wrong: [] });
  });

  it('the helper pass follows a helper through a re-export of another module', () => {
    expect(helperReadsIn("import { inside } from './barrel'; inside('x', agentHome());", REAL, [['barrel.ts', "export { real as inside } from './helper';"]]))
      .toEqual(['inside']);
  });

  /** The write module of `file` (later_write_sites): its write calls, each judged at the arguments it writes. */
  const writeModuleOf = (file: ts.SourceFile): IReadModule => {
    const calls = fsWriteCalls(file, fsBindings(file));
    return {
      ...nameModule(file, synthetic),
      reads: new Map([...calls].map(([call, { site }]) => [call, site])),
      paths: new Map([...calls].map(([call, { paths }]) => [call, paths])),
    };
  };
  const homeWritesIn = (code: string): string[] => {
    const m = writeModuleOf(sf('caller.ts', `import fs from 'fs/promises'; ${HOME}${code}`));
    return agentHomeFsReads(m, deriveAgentHomeNames([m]));
  };

  it.each<[why: string, code: string, found: string[]]>([
    ['a write into the home', "fs.writeFile(path.join(agentHome(), 'a'), data);", ["writeFile(path.join(agentHome(), 'a'))"]],
    ['a rename into the home', "fs.rename('/srv/x', path.join(agentHome(), 'a'));", ["rename('/srv/x', path.join(agentHome(), 'a'))"]],
    ['a rename out of the home: it removes the source', "fs.rename(agentHome(), '/srv/x');", ["rename(agentHome(), '/srv/x')"]],
    ['a copy into the home', "fs.copyFile('/srv/x', agentHome());", ["copyFile('/srv/x', agentHome())"]],
    ['a copy out of the home: its source is only read', "fs.copyFile(agentHome(), '/srv/x');", []],
    ['a symlink whose stored target is in the home', "fs.symlink(agentHome(), '/srv/link');", []],
    ['a home path as the data', "fs.writeFile('/srv/x', agentHome());", []],
    ['an open with a write flag', "fs.open(agentHome(), 'w');", ['open(agentHome()) with a write flag']],
    ['an open to read', "fs.open(agentHome(), 'r');", []],
  ])('an fs write of the agents\' home is found at the paths the call writes: %s', (_why, code, found) => {
    expect(homeWritesIn(code)).toEqual(found);
  });

  it('the write helper pass finds a parameter the helper writes, and not one that is only the data', () => {
    const writeHelpersIn = (code: string) =>
      [...deriveReadHelpers([writeModuleOf(sf('helper.ts', `import fs from 'fs'; ${code}`))])].map(([name, params]) => [name, [...params].sort()]);
    expect(writeHelpersIn('export const put = (data, file) => fs.writeFileSync(file, data);')).toEqual([['put', [1]]]);
    expect(writeHelpersIn("export const put = (data) => fs.writeFileSync('/srv/x', data);")).toEqual([]);
    expect(writeHelpersIn('export const move = (from, to) => fs.renameSync(from, to);')).toEqual([['move', [0, 1]]]);
    expect(writeHelpersIn('export const copy = (from, to) => fs.copyFileSync(from, to);')).toEqual([['copy', [1]]]);
    expect(writeHelpersIn("export const put = (dir) => fs.mkdirSync(path.join(dir, 'x'));")).toEqual([['put', [0]]]);
  });
});

describe('every transcript reader reads a whole file through its source (S5b2-2c, #147 r1 finding 3)', () => {
  const fileOf = (file: string) => scan.files.get(path.join(ROOT, file)) as ts.SourceFile;

  it('each module that reads through a source is on a reader list', () => {
    const listed = new Set([
      ...TRANSCRIPT_READERS, ...Object.keys(TRANSCRIPT_READERS_WITH_SERVER_FILES), ...AGENT_READERS_WITH_METADATA,
    ]);
    expect([...scan.readers].filter((file) => !listed.has(file)).sort()).toEqual([]);
  });

  it('each module that keeps fs beside its source still reads through one (no stale entry), and no module is on two lists', () => {
    const kept = [...Object.keys(TRANSCRIPT_READERS_WITH_SERVER_FILES), ...AGENT_READERS_WITH_METADATA];
    expect(kept.filter((file) => !scan.readers.has(file))).toEqual([]);
    const entries = [...TRANSCRIPT_READERS, ...kept];
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it.each(Object.entries(TRANSCRIPT_READERS_WITH_SERVER_FILES))('%s uses fs only on its own files', (file, { paths }) => {
    expect(scan.modules.get(file)?.length).toBeGreaterThan(0);
    expect(fsUsesOutside(fileOf(file), new Set(paths))).toEqual([]);
  });

  it.each(AGENT_READERS_WITH_METADATA)('%s reads no bytes with fs: metadata only', (file) => {
    expect(scan.reads.get(file)?.length).toBeGreaterThan(0);
    expect((scan.reads.get(file) ?? []).filter((site) => !METADATA_READ.test(site))).toEqual([]);
  });

  it('a whole-file read in a reader is a finding: the guard sees the form it forbids', () => {
    const reader = ts.createSourceFile('r.ts', "import fs from 'fs/promises'; import { transcriptSource } from '@/lib/path-validation';"
      + ' const own = async () => fs.readFile(CACHE_PATH, "utf-8"); const t = async (p) => fs.readFile(p, "utf-8");',
    ts.ScriptTarget.Latest, true);
    expect(sourceReads(reader)).toEqual(['transcriptSource']);
    // A namespace import reaches a read by its member (review r1 (1b)); a computed one, or the namespace passed on, counts.
    const viaNamespace = (code: string) => sourceReads(ts.createSourceFile('n.ts', code, ts.ScriptTarget.Latest, true));
    expect(viaNamespace("import * as pv from '@/lib/path-validation'; pv.transcriptSource(p);")).toEqual(['transcriptSource']);
    expect(viaNamespace("import * as ts from '@/lib/transcript-source'; ts.transcriptLines(s);")).toEqual(['transcriptLines']);
    expect(viaNamespace("import * as pv from '@/lib/path-validation'; pv[name](p);")).toEqual(['a source namespace']);
    expect(viaNamespace("import * as pv from '@/lib/path-validation'; use(pv);")).toEqual(['a source namespace']);
    expect(viaNamespace("import * as pv from '@/lib/path-validation'; pv.isAllowedJsonlPath(p);")).toEqual([]);
    expect(fsReadSites(reader)).toEqual(['readFile(CACHE_PATH)', 'readFile(p)']);
    expect(fsUsesOutside(reader, new Set(['CACHE_PATH']))).toEqual(['r.ts:1 readFile on a path that is not the module\'s own']);
  });
});

describe('the scanner', () => {
  const writesIn = (code: string) => fsWrites(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));

  it.each([
    ['a default import', "import fs from 'fs/promises'; fs.writeFile(a, b);"],
    ['a namespace import and promises', "import * as fs from 'fs'; fs.promises.rm(a);"],
    ['a sync call', "import fs from 'fs'; fs.mkdirSync(a);"],
    ['promises as a named import', "import { promises as p } from 'fs'; p.rename(a, b);"],
    ['an aliased named import', "import { writeFile as w } from 'node:fs/promises'; w(a, b);"],
    // the reviewer's four M1 forms
    ['M1 (1) mkdtemp', "import fs from 'fs/promises'; await fs.mkdtemp('/home/x/.claude/tmp-');"],
    ['M1 (2) a require binding', "const fsx = require('fs'); fsx.writeFileSync(a, b);"],
    ['M1 (3) destructured from fs', "import fs from 'fs/promises'; const { writeFile } = fs; await writeFile(a, b);"],
    ['M1 (4) an alias of a member', "import fs from 'fs/promises'; const w = fs.writeFile; await w(a, b);"],
    ['destructured from require', "const { appendFileSync } = require('node:fs'); appendFileSync(a, b);"],
    ['promises destructured from require', "const { promises: p } = require('fs'); p.unlink(a);"],
    ['a dynamic import', "const fs = await import('fs/promises'); await fs.cp(a, b);"],
    ['require used in place', "require('fs').symlinkSync(a, b);"],
    ['an alias of an alias', "import fs from 'fs'; const p = fs.promises; const q = p; q.link(a, b);"],
    ['an element access', "import fs from 'fs'; fs['truncateSync'](a);"],
    ['a computed member', "import fs from 'fs'; fs[name](a);"],
    ['a member passed as a value', "import fs from 'fs/promises'; await Promise.all(files.map(fs.unlink));"],
    ['call through .call', "import fs from 'fs'; fs.chmodSync.call(null, a, 0o600);"],
    ['open with a write flag', "import fs from 'fs/promises'; await fs.open(a, 'w');"],
    ['openSync with O_CREAT', "import fs from 'fs'; fs.openSync(a, fs.constants.O_WRONLY | fs.constants.O_CREAT);"],
    ['open with an unknown flag', "import fs from 'fs'; fs.openSync(a, flags);"],
    ['a write stream', "import { createWriteStream } from 'fs'; createWriteStream(a);"],
    // review r2 (1): an fs value that leaves a member access
    ['fs inside an object', "import fs from 'fs'; const store = { disk: fs }; store.disk.writeFileSync(a, b);"],
    ['fs as an argument', "import fs from 'fs/promises'; const put = (d: typeof fs) => d.writeFile(a, b); put(fs);"],
    ['fs inside an array', "import fs from 'fs'; const [d] = [fs]; d.rmSync(a);"],
    ['fs returned', "import fs from 'fs'; const disk = () => fs; disk().unlinkSync(a);"],
    ['fs assigned to a property', "import fs from 'fs'; holder.disk = fs;"],
    ['fs as a shorthand property', "import fs from 'fs'; use({ fs });"],
    ['promises as an argument', "import fs from 'fs'; use(fs.promises);"],
    ['require as an argument', "use(require('fs'));"],
    // review r2 (A3): a then callback of a load
    ['a write in import().then', "import('fs/promises').then((m) => m.writeFile(a, b));"],
    ['a destructured write in import().then', "import('fs').then(({ rmSync }) => rmSync(a));"],
    ['import().then with a named callback', "import('fs').then(useFs);"],
  ])('sees %s', (_why, code) => {
    expect(writesIn(code).length).toBeGreaterThan(0);
  });

  it('every write call of the callback, sync and promises forms is a write', () => {
    for (const name of ['mkdtemp', 'copyFile', 'cp', 'rename', 'link', 'symlink', 'truncate', 'appendFile', 'createWriteStream',
      'chmod', 'chown', 'lchown', 'utimes', 'lutimes', 'rm', 'rmdir', 'unlink', 'writeFile', 'mkdir']) {
      for (const call of name === 'createWriteStream' ? [name] : [name, `${name}Sync`]) {
        expect(writesIn(`import fs from 'fs'; fs.${call}(a);`), call).toHaveLength(1);
      }
      if (name !== 'createWriteStream') expect(writesIn(`import fs from 'fs/promises'; fs.${name}(a);`), name).toHaveLength(1);
    }
  });

  const readsIn = (code: string) => fsReadSites(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));

  it.each([
    ['readFile on promises', "import fs from 'fs/promises'; await fs.readFile(p, 'utf-8');", ['readFile(p)']],
    ['a member of fs.promises', "import fs from 'fs'; await fs.promises.readFile(p);", ['readFile(p)']],
    ['a named import', "import { stat } from 'node:fs/promises'; await stat(p);", ['stat(p)']],
    ['an aliased named import', "import { statSync as s } from 'fs'; s(p);", ['statSync(p)']],
    ['a destructured member', "import fs from 'fs'; const { read } = fs; read(fd, buf, 0, 1, 0, cb);", ['read(fd)']],
    ['a member passed as a value', "import fs from 'fs/promises'; await Promise.all(files.map(fs.readFile));", ['readFile as a value']],
    ['import().then', "import('fs/promises').then((m) => m.open(p));", ['open(p)']],
    ['a dynamic import in place', "(await import('fs/promises')).stat(p);", ['stat(p)']],
    ['a dynamic import in Promise.all', "const [{ stat }, b] = await Promise.all([import('fs/promises'), import('./b')]); stat(p);", ['stat(p)']],
    ['a module of Promise.all', "const [f] = await Promise.all([import('fs/promises')]); f.readdir(p);", ['readdir(p)']],
    ['a module of Promise.all that no name takes', 'const all = await Promise.all([import(\'fs/promises\')]); all[0].stat(p);', ['a fs value that leaves a member access']],
    ['require in place', "require('fs').readFileSync(p);", ['readFileSync(p)']],
    ['an optional call', "import fs from 'fs'; fs?.statSync?.(p);", ['statSync(p)']],
    ['a read stream, ranged or not', "import fs from 'fs'; fs.createReadStream(p); fs.createReadStream(q, { start: 1 });", ['createReadStream(p)', 'createReadStream(q)']],
    ['new ReadStream', "import fs from 'fs'; new fs.ReadStream(p);", ['ReadStream(p)']],
    ['openAsBlob', "import fs from 'fs'; fs.openAsBlob(p);", ['openAsBlob(p)']],
    ['glob and globSync', "import fs from 'fs'; fs.globSync(p); fs.promises.glob(q);", ['globSync(p)', 'glob(q)']],
    ['a computed member', "import fs from 'fs'; fs[name](p);", ['a computed fs member']],
    ['fs passed on', "import fs from 'fs'; use(fs);", ['a fs value that leaves a member access']],
    ['two reads of one text', "import fs from 'fs'; fs.statSync(p); fs.statSync(p);", ['statSync(p)', 'statSync(p)']],
    ['a path with a comment and a break', "import fs from 'fs'; fs.statSync(/* note */ path.join(a,\n  b));", ['statSync(path.join(a, b))']],
    ['no call in a type', "import fs from 'fs'; type T = ReturnType<typeof fs.statSync>;", []],
    ['no fs at all', 'agentSide().files.stat(p);', []],
  ])('the read list sees %s', (_why, code, sites) => {
    expect(readsIn(code)).toEqual(sites);
  });

  it('every member of fs is a read, a write, a watch, or reaches no path', () => {
    const known = new Set([...READ_CALLS, ...WRITE_CALLS, ...WATCH_CALLS, ...FS_NEUTRAL]);
    expect([...new Set([...Object.keys(fs), ...Object.keys(fs.promises)])].filter((name) => !known.has(name))).toEqual([]);
  });

  it.each([
    ['better-sqlite3', "import Database from 'better-sqlite3'; new Database(file, { readonly: true });", ['new Database(file)']],
    ['node:sqlite', "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync(file);", ['new Database(file)']],
    ['a namespace', "import * as sqlite from 'node:sqlite'; new sqlite.DatabaseSync(file);", ['new Database(file)']],
    ['a require', "const D = require('better-sqlite3'); new D(file);", ['new Database(file)']],
    ['the class passed on', "import Database from 'better-sqlite3'; open(Database);", ['Database as a value']],
    ['a type only', "import type Database from 'better-sqlite3'; let db: Database.Database;", []],
  ])('the read list sees a sqlite open: %s', (_why, code, sites) => {
    expect(sqliteOpens(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true))).toEqual(sites);
  });

  const HELPERS: THelpers = { real: { paths: [0, 1] }, layout: { paths: [0], serverPath: 'layoutFile' } };
  const usesIn = (code: string, name = 'caller.ts') =>
    helperUsesOf(ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true), 'helper.ts', HELPERS, (_from, specifier) => `${path.basename(specifier)}.ts`);

  it.each([
    ['a named import', "import { real } from './helper'; real(root, file);", ['real(root, file)']],
    ['an alias', "import { real as r } from '@/lib/helper'; r(root, file);", ['real(root, file)']],
    ['a namespace', "import * as h from './helper'; h.real(root, file);", ['real(root, file)']],
    ['a dynamic import in place', "(await import('./helper')).real(root);", ['real(root)']],
    ['a dynamic import in Promise.all', "const [{ a }, { real }] = await Promise.all([import('./a'), import('./helper')]); real(root);", ['real(root)']],
    ['a value in map', "import { real } from './helper'; dirs.map(real);", ['real as a value']],
    ['an optional call', "import { real } from './helper'; real?.(root);", ['real(root)']],
    ['the module passed on', "import * as h from './helper'; use(h);", ['a helper value that leaves a member access']],
    ['a re-export', "export { real } from './helper';", ['export real']],
    ['an export list of an import', "import { real } from './helper'; export { real as inside };", ['export real']],
    ['export * and export * as', "export * from './helper'; export * as h from './helper';", ['export *', 'export *']],
    ['a call on the server\'s own path, left out', "import { layout } from './helper'; layout(layoutFile(ws)); layout(s.layoutFile(ws));", []],
    ['the same helper on another path', "import { layout } from './helper'; layout(file); ws.map(layout);", ['layout(file)', 'layout as a value']],
    ['the same helper on a path that another call makes', "import { layout } from './helper'; layout(agentFile(ws)); layout(layoutFile.of(ws));", ['layout(agentFile(ws))', 'layout(layoutFile.of(ws))']],
    ['another module\'s name', "import { real } from './other'; import x from './helper-list'; real(root);", []],
    ['another name of the module', "import { plain } from './helper'; plain(root);", []],
  ])('the helper list sees %s', (_why, code, sites) => {
    expect(usesIn(code)).toEqual(sites);
  });

  it('the helper list sees a helper used in its own module, and not its declaration or its export', () => {
    expect(usesIn("export const real = (a, b) => fs.realpath(a); export const outer = (p) => real(p, p); const all = { real }; export { real as r };", 'helper.ts'))
      .toEqual(['real(p, p)', 'real as a value']);
  });

  it('the own-files judgement allows a call on a named path only', () => {
    const usesIn = (code: string, paths: string[]) =>
      fsUsesOutside(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true), new Set(paths));
    expect(usesIn("import fs from 'fs/promises'; fs.readFile(CACHE_PATH, 'utf-8'); fs.mkdir(CACHE_DIR, { recursive: true });",
      ['CACHE_PATH', 'CACHE_DIR'])).toEqual([]);
    expect(usesIn("import fs from 'fs/promises'; fs.readdir(projectsRoot);", ['CACHE_DIR'])).toHaveLength(1);
    expect(usesIn("import fs from 'fs/promises'; fs.stat(path.join(CACHE_DIR, f));", ['CACHE_DIR'])).toHaveLength(1);
    expect(usesIn("import fs from 'fs/promises'; files.map(fs.readFile);", ['CACHE_PATH'])).toHaveLength(1);
    expect(usesIn("import fs from 'fs/promises'; fs[op](CACHE_PATH);", ['CACHE_PATH'])).toHaveLength(1);
    expect(usesIn("import fs from 'fs/promises'; use(fs);", ['CACHE_PATH'])).toHaveLength(1);
    expect(usesIn("import { constants } from 'fs'; constants.O_RDONLY;", [])).toEqual([]);
  });

  it('a module binds a source read by import, require or import()', () => {
    const readsIn = (code: string) => sourceReads(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));
    expect(readsIn("import { transcriptSource } from '@/lib/path-validation';")).toEqual(['transcriptSource']);
    expect(readsIn("import { agentFileSource as a } from './path-validation';")).toEqual(['agentFileSource']);
    expect(readsIn("const { transcriptLines } = await import('@/lib/transcript-source');")).toEqual(['transcriptLines']);
    expect(readsIn("import { isAllowedJsonlPath } from '@/lib/path-validation';")).toEqual([]);
    expect(readsIn("import type { ITranscriptSource } from '@/lib/transcript-source';")).toEqual([]);
  });

  it('a write site names its call and the paths it writes (later_write_sites)', () => {
    const sitesIn = (code: string) => fsWriteSites(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));
    expect(sitesIn("import fs from 'fs/promises'; fs.writeFile(a, data); fs.rename(t, f); fs.copyFile(s, d); fs.symlink(t, l);"))
      .toEqual(['writeFile(a)', 'rename(t, f)', 'copyFile(s, d)', 'symlink(t, l)']);
    expect(sitesIn("import fs from 'fs/promises'; fs.open(p, 'w'); fs.open(p, 'r'); fs.open(p); fs.mkdir(path.dirname(f), { recursive: true });"))
      .toEqual(['open(p) with a write flag', 'mkdir(path.dirname(f))']);
    expect(sitesIn("import { writeFile as w } from 'node:fs/promises'; w(a, b);")).toEqual(['writeFile(a)']);
    expect(sitesIn("import fs from 'fs/promises'; fs.readFile(a); fs.stat(a);")).toEqual([]);
  });

  it('a read is no write', () => {
    expect(writesIn("import fs from 'fs/promises'; fs.readFile(a); fs.stat(a); fs.readlink(a); fs.open(a); fs.open(a, 'r');")).toEqual([]);
    expect(writesIn("import fs from 'fs'; fs.openSync(a, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);")).toEqual([]);
    expect(writesIn("import path from 'path'; const writeFile = (x) => x; writeFile(a);")).toEqual([]);
    expect(writesIn("import fs from 'fs'; const p = fs; const { readFileSync } = fs; type T = typeof fs; p.statSync(a);")).toEqual([]);
  });

  it('sees a local module that re-exports fs, and the writes of a module that imports it', () => {
    const forms = [
      "export { default } from 'fs';",
      "export * from 'fs/promises';",
      "import fs from 'fs'; export default fs;",
      "import fs from 'fs'; export { fs };",
      "import fs from 'fs'; export const disk = fs.promises;",
      "import { writeFile } from 'fs/promises'; export { writeFile as put };",
    ];
    for (const code of forms) {
      const sf = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
      expect(reexportsFs(sf, fsBindings(sf)), code).toBe(true);
    }
    const importer = ts.createSourceFile('y.ts', "import disk from '@/lib/disk'; disk.writeFileSync(a, b);", ts.ScriptTarget.Latest, true);
    expect(fsWrites(importer, fsBindings(importer, (spec) => spec === '@/lib/disk'))).toHaveLength(1);
    const plain = ts.createSourceFile('z.ts', "import fs from 'fs'; export const read = () => fs.readFileSync(a);", ts.ScriptTarget.Latest, true);
    expect(reexportsFs(plain, fsBindings(plain))).toBe(false);
  });

  const sideFilesIn = (code: string) => agentSideFiles(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));

  it.each([
    ['a direct call', "import { agentSide } from '@/lib/agent-side'; await agentSide().files.write(a, b);"],
    ['an alias of the side', "import { agentSide } from '@/lib/agent-side'; const side = agentSide(); side.files.mkdir(a);"],
    ['a destructured files', "import { agentSide } from '@/lib/agent-side'; const { files } = agentSide(); files.rm(a);"],
    ['an aliased import', "import { agentSide as s } from '@/lib/agent-side'; s()['files'].write(a, b);"],
    ['a namespace import', "import * as side from './agent-side'; side.agentSide().files.write(a, b);"],
    ['the side as an argument', "import { agentSide } from '@/lib/agent-side'; use(agentSide());"],
  ])('the one-side rule sees %s', (_why, code) => {
    expect(sideFilesIn(code).length).toBeGreaterThan(0);
  });

  it('the one-side rule allows the other agent-side calls', () => {
    expect(sideFilesIn("import { agentSide } from '@/lib/agent-side'; agentSide().watch(r, h); agentSide().signal(s);")).toEqual([]);
    expect(sideFilesIn("const files = { write: (x: string) => x }; files.write('a');")).toEqual([]);
  });
});

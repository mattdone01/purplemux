import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  agentSideFiles, bindings, fsBindings, fsTailReads, fsUsesOutside, fsWholeReads, fsWrites, FS_MODULES, memberUses, reexportsFs,
  TAIL_READ_CALLS, WHOLE_READ_CALLS, type IBindings, type TIsFs,
} from './member-scan';

// S5b1 (review r1 F2): every fs write in the WHOLE src tree is accounted for. Service-user mode moves each write to the
// agents' home onto the runner, so a module that writes with fs is either a reviewed server store (the server's own
// state, which stays with the server) or an agent-side write still to move, listed with the part that moves it. The
// modules converted in S5b1 write through agentSide().files and load no fs at all. A new fs write anywhere fails here
// until it is classified. The scanner (`member-scan.ts`, shared with the S5b2 watch and signal guard) tracks every binding form: import, require, import(),
// destructured and aliased names, computed members, `open` with a write flag, and a local module that re-exports fs.

const ROOT = path.resolve(__dirname, '../../..');
const SRC = path.join(ROOT, 'src');

/** The agent side's own implementation: the fs calls that IAgentFiles stands for. */
const AGENT_SIDE_IMPL: Record<string, string> = {
  'src/lib/agent-side/local-files.ts': 'LOCAL_AGENT_FILES, the local side of IAgentFiles',
  'src/lib/confine.ts': 'createChecked, the S10 confined create behind createConfined',
};

/**
 * The server's own state: these stay with the server in service-user mode. Each was reviewed against the S5e inventory
 * (`_output/mc-receipts/S5e-inventory.md`, server home); the value names what it writes.
 */
const SERVER_STORE: Record<string, string> = {
  'src/lib/agent-side/runner-socket.ts':
    '/run/purplemux, the system unit\'s RuntimeDirectory (the mkdir runs only when the folder is absent), and a socket that a dead server left',
  'src/lib/auth-session-store.ts': 'auth sessions, a secret',
  'src/lib/board-goal-store.ts': 'workspaces/<ws>/board-goal.json',
  'src/lib/burndown-store.ts': 'workspaces/<ws>/burndown.json',
  'src/lib/cli-token.ts': 'cli-token, a secret',
  'src/lib/config-store.ts': 'config.json',
  'src/lib/coordination-audit.ts': 'audit/',
  'src/lib/curator-store.ts': 'curator/',
  'src/lib/deploy-announce.ts': 'its JSON',
  'src/lib/event-scope-store.ts': 'its JSON',
  'src/lib/fleet-config-store.ts': 'its JSON',
  'src/lib/fleet-cost/fleet-cost-service.ts': 'its JSON',
  'src/lib/flow-store.ts': 'workspaces/<ws>/flow.json',
  'src/lib/github-board/service.ts': 'its JSON',
  'src/lib/grant-store.ts': 'owner-grants.json, a secret',
  'src/lib/inbox-store.ts': 'the inbox store',
  'src/lib/keybindings-store.ts': 'its JSON under .purplemux',
  'src/lib/layout-store.ts': 'workspaces/<ws>/layout.json',
  'src/lib/lease-store.ts': 'the lease store',
  'src/lib/ledger-store.ts': 'a SQLite store',
  'src/lib/ledger-token.ts': 'ledger-tokens.json, a secret',
  'src/lib/liveness-store.ts': 'workspaces/<ws>/liveness.json',
  'src/lib/lock.ts': 'pmux.lock and its takeover guard',
  'src/lib/message-history-store.ts': 'workspaces/<ws>/message-history.json',
  'src/lib/mission-attachment-files.ts': 'mission-attachments/',
  'src/lib/mission-control-store.ts': 'a SQLite store',
  'src/lib/notes-store.ts': 'the notes store',
  'src/lib/orchestrator-presence-store.ts': 'its JSON',
  'src/lib/providers/codex/prompt.ts': 'workspaces/<ws>/codex-prompt.md: only the server reads it (the #134 r1 ruling F5)',
  'src/lib/push-subscriptions.ts': 'its JSON under .purplemux',
  'src/lib/quick-prompts-store.ts': 'its JSON under .purplemux',
  'src/lib/rate-limits-cache.ts': 'the rate-limit cache',
  'src/lib/remote-transcript.ts': 'remote-transcripts/',
  'src/lib/service-token.ts': 'the service token, a secret',
  'src/lib/session-history.ts': 'its JSON under .purplemux',
  'src/lib/session-stats.ts': 'session-stats/',
  'src/lib/sidebar-items-store.ts': 'its JSON under .purplemux',
  'src/lib/spec-queue.ts': 'spec-queue.md',
  'src/lib/spend/session-tabs-store.ts': 'its JSON',
  'src/lib/spend/spend-index.ts': 'stats/ (the spend index)',
  'src/lib/standing-orders-store.ts': 'the standing-orders store',
  'src/lib/standup-store.ts': 'workspaces/<ws>/standups',
  'src/lib/stats/daily-report-builder.ts': 'stats/ (its cache)',
  'src/lib/stats/stats-cache.ts': 'stats/',
  'src/lib/tab-token.ts': 'tab-tokens.json, a secret',
  'src/lib/turn-error-holds.ts': 'its JSON',
  'src/lib/vapid-keys.ts': 'the push keys, a secret',
  'src/lib/watch-store.ts': 'the watch store',
  'src/lib/workspace-deletions.ts': 'its JSON',
  'src/lib/workspace-store.ts': 'workspaces.json and the layout folders (a workspace directory: workspace-directory.ts)',
  'src/lib/workspace-token.ts': 'workspace-tokens.json, a secret',
  'src/pages/api/stats/uptime.ts': 'stats/',
};

/**
 * Writes to the agents' home not yet on agentSide().files, each with the part that moves it (S5b2, S5e). It is empty at
 * S5b1: the review r1 F1 sites moved here. A new agent-home write goes on it with its owning part, or moves now.
 */
const AGENT_PENDING: Record<string, string> = {};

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
];

/**
 * A read list entry: the number of tail-form read sites the module holds (#147 review r1 (2): a new read inside a listed
 * module fails, as a stale one does), and what it reads.
 */
type TReads = [sites: number, what: string];

/**
 * S5b2-2a: tail-form reads (an fs open, a read on its descriptor, a read stream) that stay with the server: its own
 * files. A store is on this list too, by its own line: a place on the write list does not excuse a read, since a store
 * can also read an agent's file (spend-index does). The value names what it reads.
 */
const SERVER_TAIL_READS: Record<string, TReads> = {
  'src/lib/agent-side/runner-socket.ts': [1, '/run/purplemux, opened to check its mode (and to set it on a folder this start made)'],
  'src/lib/flow-store.ts': [1, 'workspaces/<ws>/flow.json'],
  'src/lib/lock.ts': [1, 'pmux.lock or its takeover guard, made by an exclusive open where the filesystem offers no link()'],
  'src/lib/mission-thread-service.ts': [1, 'a mission attachment the server stored (mission-attachment-files.ts)'],
  'src/lib/pulse-fs.ts': [1, 'the pulse reads, server-only (the S5b2-2 brief)'],
  'src/lib/workspace-token.ts': [2, 'workspace-tokens.json and its folder (a durable write)'],
};

/**
 * S5b2-2b: the agent side's own tail-form reads that are no file call of IAgentFiles: the bounded cmdline and environ
 * reads behind `proc` and `procFind`.
 */
const AGENT_SIDE_READS: Record<string, TReads> = {
  'src/lib/agent-side/local-proc.ts': [1, 'the first bytes of /proc/<pid>/cmdline and environ (agentSide().proc)'],
};

/**
 * Tail-form reads of the agents' home not yet on the agent side, each with the part that moves it. S5b2-2c moved the
 * last of them (the stats, spend and session-list readers, the chain-hold list, a worker's evidence): it stays empty. A
 * new agent-home read moves to the agent side now; this list takes no entry.
 */
const AGENT_TAIL_READS_PENDING: Record<string, TReads> = {};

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
};

/**
 * S5b2-2c: modules that read an agent file's bytes through the agent side and keep an fs metadata call on an agent path
 * (an existence check, a real path, a kind) for the part that moves metadata reads. They read no bytes with fs: no
 * whole-file read and no tail read. Each entry holds exactly its fs read sites (r3 (1)).
 */
const AGENT_READERS_WITH_METADATA: Record<string, TReads> = {
  // #179 r1 (2): the subscribe asks the agent side whether a transcript exists; these stay for S5b2-2d: the expected
  // transcript and its project folder while a session starts, the resume path, and a remote tab's copy (the server's).
  'src/lib/timeline-server.ts': [7, 'existsSync of a transcript path or its project folder'],
  'src/lib/worker-event-validators.ts': [2, 'realpath and stat of the evidence a worker names'],
};

/**
 * S5b2-2c r1 (1): whole-file fs reads (`readFile`, `readFileSync`, a read stream with no range) that stay with the
 * server: its own files, its own config, the host's files. As for the tail reads, each entry holds exactly its listed
 * sites: a new whole-file read anywhere in src fails until it is classified here, on the agent side, or as pending.
 */
const SERVER_WHOLE_READS: Record<string, TReads> = {
  'src/lib/board-goal-store.ts': [1, 'workspaces/<ws>/board-goal.json'],
  'src/lib/burndown-store.ts': [1, 'workspaces/<ws>/burndown.json'],
  'src/lib/cli-token.ts': [1, 'cli-token'],
  'src/lib/config-store.ts': [1, 'config.json'],
  'src/lib/curator-service.ts': [1, 'curator/eval/'],
  'src/lib/curator-store.ts': [1, 'curator/'],
  'src/lib/deploy-announce.ts': [1, 'deploy-announcements.json'],
  'src/lib/event-scope-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/fcm-auth.ts': [1, 'the push service account file the config names'],
  'src/lib/fleet-config-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/fleet-cost/fleet-cost-service.ts': [2, 'fleet-cost-gh.json and fleet-cost-gh-budget.json'],
  'src/lib/github-board/service.ts': [1, 'its cache under .purplemux'],
  'src/lib/grant-http.ts': [1, 'workspaces/<ws>/layout.json'],
  'src/lib/grant-store.ts': [1, 'owner-grants.json'],
  'src/lib/homes.ts': [1, '/etc/passwd'],
  'src/lib/host-metrics.ts': [1, '/proc/meminfo'],
  'src/lib/host-signals.ts': [1, 'config.json'],
  'src/lib/inbox-store.ts': [1, 'the inbox store'],
  'src/lib/job-file-policy.ts': [1, '/etc/passwd'],
  'src/lib/keybindings-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/layout-store.ts': [1, 'workspaces/<ws>/layout.json'],
  'src/lib/lease-store.ts': [2, 'the lease store'],
  'src/lib/ledger-token.ts': [1, 'ledger-tokens.json'],
  'src/lib/liveness-store.ts': [2, 'workspaces/<ws>/liveness.json'],
  'src/lib/load-messages.ts': [1, 'the app\'s own message files'],
  'src/lib/lock.ts': [6, 'pmux.lock, the kernel boot_id (#168), and the takeover guard and a moved file whose content is checked before removal (#173)'],
  'src/lib/message-history-store.ts': [1, 'workspaces/<ws>/message-history.json'],
  'src/lib/mission-close-files.ts': [1, 'mission-closes/'],
  'src/lib/mission-thread-service.ts': [1, 'a mission attachment the server stored'],
  'src/lib/notes-store.ts': [1, 'the notes store'],
  'src/lib/orchestrator-presence-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/providers/codex/index.ts': [1, 'workspaces/<ws>/codex-prompt.md'],
  'src/lib/providers/codex/prompt.ts': [1, 'workspaces/<ws>/codex-prompt.md'],
  'src/lib/pulse-fs.ts': [2, '/proc/mounts and the pulse reads, server-only (the S5b2-2 brief)'],
  'src/lib/push-subscriptions.ts': [1, 'its JSON under .purplemux'],
  'src/lib/quick-prompts-store.ts': [2, 'its JSON under .purplemux'],
  'src/lib/remote-transcript.ts': [1, 'a remote transcript\'s sidecar, the server\'s copy'],
  'src/lib/service-token.ts': [1, 'the service tokens file'],
  'src/lib/session-history.ts': [1, 'session-history.json'],
  'src/lib/session-stats.ts': [1, 'session-stats/ (its per-session stats)'],
  'src/lib/sidebar-items-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/spec-queue.ts': [1, 'workspaces/<ws>/spec-queue.md'],
  'src/lib/spend/session-tabs-store.ts': [1, 'its JSON under .purplemux'],
  'src/lib/spend/spend-index.ts': [1, 'stats/ (the spend index)'],
  'src/lib/standing-orders-store.ts': [2, 'the standing orders and their sequence'],
  'src/lib/standup-store.ts': [2, 'workspaces/<ws>/standup.json'],
  'src/lib/stats/daily-report-builder.ts': [2, 'stats/daily-reports/'],
  'src/lib/stats/stats-cache.ts': [1, 'stats/cache.json'],
  'src/lib/tab-lifecycle.ts': [1, 'workspaces/<ws>/layout.json'],
  'src/lib/tab-orphans-service.ts': [1, 'workspaces/<ws>/layout.json'],
  'src/lib/tab-orphans.ts': [1, '/proc/uptime'],
  'src/lib/tab-token.ts': [1, 'the tab tokens file'],
  'src/lib/tmux.ts': [3, 'the app\'s own tmux.conf and bin/ files'],
  'src/lib/turn-error-holds.ts': [1, 'its JSON under .purplemux'],
  'src/lib/vapid-keys.ts': [1, 'vapid keys'],
  'src/lib/watch-store.ts': [1, 'the watch store'],
  'src/lib/workspace-deletions.ts': [1, 'its JSON under .purplemux'],
  'src/lib/workspace-home.ts': [1, 'workspaces.json (readServerJson)'],
  'src/lib/workspace-layout-read.ts': [1, 'workspaces/<ws>/layout.json'],
  'src/lib/workspace-store.ts': [4, 'workspaces.json and the legacy tabs file'],
  'src/lib/workspace-token.ts': [1, 'workspace-tokens.json'],
  'src/pages/api/stats/uptime.ts': [1, 'stats/ (its uptime cache)'],
};

/** The agent side's own whole-file reads: the /proc files behind `proc` and `procFind` (S5b2-2b). */
const AGENT_SIDE_WHOLE_READS: Record<string, TReads> = {
  'src/lib/agent-side/local-proc.ts': [1, '/proc/<pid>/stat and status (agentSide().proc)'],
  'src/lib/agent-side/runner-tmux-view.ts': [1, '/proc/self/uid_map and /proc/net/unix: the runner\'s start guard (S8a-4, #159)'],
};

/** The fs calls that read a file's facts or a folder: with the whole-file and tail reads, every fs read. */
const METADATA_READ_CALLS = new Set([
  'stat', 'statSync', 'lstat', 'lstatSync', 'fstat', 'fstatSync', 'readdir', 'readdirSync', 'opendir', 'opendirSync',
  'realpath', 'realpathSync', 'access', 'accessSync', 'exists', 'existsSync', 'readlink', 'readlinkSync', 'statfs', 'statfsSync',
]);
const ANY_READ_CALLS: ReadonlySet<string> = new Set([...WHOLE_READ_CALLS, ...TAIL_READ_CALLS, ...METADATA_READ_CALLS]);

/** The part that moves the direct agent-home reads to the agent side: a GATES item, before service-user mode. */
const AGENT_HOME_PART = 'S5b2-2d';

/**
 * S5b2-2c r1 (1c): modules that still read the agents' home directly with fs. 2c moved the transcript reads; 2d moves
 * these. Each entry holds exactly its fs read sites of every kind (whole-file, tail, facts, folder), so a new read in
 * one fails, as a stale entry does. The list must be empty before service-user mode.
 */
const AGENT_HOME_READS_PENDING: Record<string, [sites: number, what: string, part: typeof AGENT_HOME_PART]> = {
  'src/lib/aws-sso-cache.ts': [2, '~/.aws/config and the SSO token cache', AGENT_HOME_PART],
  'src/lib/claude-usage-poller.ts': [1, '~/.claude/.credentials.json', AGENT_HOME_PART],
  'src/lib/providers/claude/session-detection.ts': [6, '~/.claude/sessions/*.json (the pid files)', AGENT_HOME_PART],
  'src/lib/session-resolver.ts': [4, 'the stat and listing of transcript folders under the agent home', AGENT_HOME_PART],
  'src/pages/api/status/statusline.ts': [1, '~/.claude/settings.json and a project\'s .claude settings', AGENT_HOME_PART],
  // Found by the whole-read accounting beside the seven the review named:
  'src/lib/rate-limits-cache.ts': [1, '~/.purplemux/rate-limits.json (statusline-script.ts: agentHome)', AGENT_HOME_PART],
  'src/lib/rate-limits-watcher.ts': [1, '~/.purplemux/rate-limits.json, on each change', AGENT_HOME_PART],
  'src/lib/server-port.ts': [1, '~/.purplemux/port under the agent home', AGENT_HOME_PART],
  'src/lib/workspace-trust.ts': [6, 'a workspace checkout\'s .git file and commondir', AGENT_HOME_PART],
  // Found by the agent-home namers check (facts and folders, no bytes):
  'src/lib/providers/claude/preflight.ts': [2, 'the claude binary and ~/.claude, by access', AGENT_HOME_PART],
  'src/lib/providers/codex/session-detection.ts': [5, '~/.codex and its session folders, by stat, readdir and access', AGENT_HOME_PART],
  // The transcript folders of listClaudeProjectsDirs, listed and stat'ed with fs (and, in session-stats, its own
  // session-stats/ files, counted here with them):
  // r2 (1), found by the derived names:
  'src/lib/status-manager.ts': [3, 'a tab\'s persisted and cwd-derived transcript paths, by access (and a remote tab\'s copy, the server\'s)', AGENT_HOME_PART],
  'src/pages/api/timeline/sessions-v2.ts': [1, 'a claude transcript\'s stat (its last activity)', AGENT_HOME_PART],
  'src/lib/providers/grok/preflight.ts': [1, '~/.grok/bin and auth.json, by access', AGENT_HOME_PART],
  'src/lib/providers/codex/launch-lifecycle.ts': [1, 'a codex transcript\'s stat (the resume boundary)', AGENT_HOME_PART],
  'src/pages/api/cli/tabs/index.ts': [1, 'the stat of a cwd the request names, for a local tab', AGENT_HOME_PART],
  // r2 (3): a party record is written by an agent (the /party skill writes it under mission.opener.records-root); the
  // server never writes one, so its read (lstat, realpath, the O_NOFOLLOW readFile) moves with the agent reads.
  'src/lib/mission-owner-gate.ts': [3, 'a party record under mission.opener.records-root: lstat, realpath, readFile', AGENT_HOME_PART],
};

/**
 * Modules that name `agentHome` and read with fs, but read only the server's files or the host's: each says why. A
 * module that names the agent home and reads with fs is on this list, on the pending list, or the agent side. Each
 * entry holds exactly its fs read sites of every kind (r3 (1)): a new read in one, of a server file or not, fails.
 */
const AGENT_HOME_NAMED_SERVER_READS: Record<string, TReads> = {
  'src/lib/layout-store.ts': [1, 'it reads workspaces/<ws>/layout.json; agentWorkspaceDir only names a path'],
  'src/lib/providers/codex/index.ts': [1, 'it reads workspaces/<ws>/codex-prompt.md; the agent home only through agentSide()'],
  'src/lib/spend/spend-index.ts': [1, 'it reads stats/ (its index); transcripts through their source'],
  'src/lib/curator-service.ts': [1, 'it reads curator/eval/ (the server\'s); transcripts through curator-sources'],
  'src/lib/tab-orphans-service.ts': [1, 'it reads workspaces/<ws>/layout.json'],
  'src/lib/tab-token.ts': [1, 'it reads tab-tokens.json under the server home'],
  'src/lib/tmux.ts': [3, 'it reads the app\'s own tmux.conf and bin/ files'],
  'src/pages/api/stats/uptime.ts': [1, 'it reads its stats/ cache; transcripts through the stats parsers'],
  'src/lib/stats/stats-cache.ts': [1, 'it reads stats/cache.json; transcripts and their folders through the agent side'],
  'src/lib/stats/daily-report-builder.ts': [3, 'it reads stats/daily-reports/; transcripts through their source'],
  'src/lib/tab-role.ts': [1, 'it checks the server\'s own node folder (process.execPath) for npx'],
  'src/lib/workspace-home.ts': [1, 'it reads workspaces.json (readServerJson); the agent home only through agentSide()'],
  'src/lib/workspace-store.ts': [8, 'it reads workspaces.json and the legacy tabs file; agentHome only names a default directory'],
  // S5b2-2d: the transcripts through the stats cache's listing (collectJsonlFiles), on the agent side.
  'src/lib/session-stats.ts': [3, 'it reads session-stats/ (the server\'s); the transcripts through the agent side'],
  'src/pages/api/stats/cache-status.ts': [1, 'it checks stats/cache.json (the server\'s); the transcripts through the agent side'],
};

/**
 * The names a module imports that give a path in the agents' home (r2 (1)), derived, not listed by hand: `agentHome`,
 * and to a fixed point over every module's top-level declarations, each const or function whose own text uses an
 * agent-home name (imported, by any binding form, or a declaration of the same module), such as
 * `GROK_HOME = path.join(agentHome(), '.grok')` and then `GROK_AUTH_PATH = path.join(GROK_HOME, ...)`. A name a module
 * exports joins the set. The hand floor below names the ones the reviews named, so a regression in the derivation
 * fails the floor test. Limits (r3 (2)): the pass does not follow
 *   1. a class's static member (`static ROOT = path.join(agentHome(), ...)`);
 *   2. an alias re-export (`export { X as Y }`, `export * from`);
 *   3. a destructured export (`export const { a, b } = dirs()`);
 *   4. a default export;
 *   5. a path passed to a generic helper (confine.ts `realpathInsideSync`, called from status-manager.ts), which reads
 *      it in a module that names no agent-home path.
 * The exhaustive whole-file list still covers a whole-file read on any of these paths. Following them is S5b2-2d.
 */
const AGENT_HOME_FLOOR = [
  'agentHome', 'listClaudeProjectsDirs', 'listWorkspaceClaudeHomes', 'listWorkspaceClaudeHomesOrFail', 'listWorkspaceGrokHomes',
  'workspaceHomeDir', 'agentWorkspaceDir', 'RATE_LIMITS_FILE', 'STATUSLINE_SCRIPT_PATH', 'CODEX_SESSIONS_DIR', 'GROK_HOME',
  'GROK_AUTH_PATH', 'GROK_BIN_DIR', 'GROK_HOOK_SCRIPT_PATH', 'HOOK_SPOOL_DIR', 'localTabEnvDir', 'awsConfigFile',
  'evaluatorEvidenceRoot', 'workspacesRoot', 'headlessChromePath',
];

const isLocalSpec = (spec: string): boolean => spec.startsWith('@/') || spec.startsWith('.');

/** The top-level declarations of `sf`: each const or function name, with the node its value is. */
const topDeclarations = (sf: ts.SourceFile): Array<{ name: string; node: ts.Node; exported: boolean }> =>
  sf.statements.flatMap((statement) => {
    const exported = !!ts.getModifiers(statement as ts.HasModifiers)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
    if (ts.isFunctionDeclaration(statement) && statement.name) return [{ name: statement.name.text, node: statement, exported }];
    if (!ts.isVariableStatement(statement)) return [];
    return statement.declarationList.declarations.flatMap((d) =>
      (ts.isIdentifier(d.name) && d.initializer ? [{ name: d.name.text, node: d.initializer as ts.Node, exported }] : []));
  });

/** Whether `node` uses a name of `imported` (through `b`'s import bindings) or of `local` (this module's own). */
const usesName = (sf: ts.SourceFile, node: ts.Node, b: IBindings, imported: ReadonlySet<string>, local: ReadonlySet<string>): boolean => {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n)) {
      const member = b.named.get(n.text);
      if ((member !== undefined && imported.has(member)) || local.has(n.text)) found = true;
    }
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && b.namespaces.has(n.expression.text) && imported.has(n.name.text)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found && sf !== undefined;
};

/** The agent-home names, derived over `files` to a fixed point (see AGENT_HOME_FLOOR). */
const deriveAgentHomeNames = (files: Iterable<ts.SourceFile>): Set<string> => {
  const names = new Set(['agentHome']);
  const parsed = [...files].map((sf) => ({
    sf, b: bindings(sf, { label: 'homes', isModule: isLocalSpec, inner: new Set() }), decls: topDeclarations(sf),
  }));
  for (let grew = true; grew;) {
    grew = false;
    for (const { sf, b, decls } of parsed) {
      const local = new Set<string>();
      for (let more = true; more;) {
        more = false;
        for (const decl of decls) {
          if (local.has(decl.name) || !usesName(sf, decl.node, b, names, local)) continue;
          local.add(decl.name);
          more = true;
          if (decl.exported && !names.has(decl.name)) {
            names.add(decl.name);
            grew = true;
          }
        }
      }
    }
  }
  return names;
};

/** Whether `sf` imports a name of `names` from a local module, by any binding form. */
const namesAgentHome = (sf: ts.SourceFile, names: ReadonlySet<string>): boolean => {
  const b: IBindings = bindings(sf, { label: 'homes', isModule: isLocalSpec, inner: new Set() });
  return memberUses(sf, b, names).some((use) => !/ a (computed homes member|homes value)/.test(use));
};

/** The calls that read an agent's file through the agent side (S5b2-2a, S5b2-2c): a module that binds one is a reader. */
const SOURCE_READS = new Set(['transcriptSource', 'transcriptSourceWith', 'agentFileSource', 'transcriptLines', 'transcriptText', 'readTranscript']);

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
  tailReads: Map<string, string[]>;
  wholeReads: Map<string, string[]>;
  /** Every fs read of each module (ANY_READ_CALLS): whole-file, tail, facts and folders. */
  anyReads: Map<string, string[]>;
  /** The derived agent-home names (deriveAgentHomeNames). */
  agentHomeNames: Set<string>;
  /** The modules that import one. */
  agentHomeNamers: Set<string>;
  modules: Map<string, string[]>;
  /** The modules that bind a source read (`sourceReads`). */
  readers: Set<string>;
}

/** The whole tree, parsed once (review r1 F6): the re-exporters to a fixed point, then each file's writes. */
const scanTree = (): IScan => {
  const files = new Map<string, ts.SourceFile>();
  for (const file of [...sourcesUnder(SRC), ...ENTRIES]) {
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    files.set(file, ts.createSourceFile(rel(file), fs.readFileSync(file, 'utf-8'), ts.ScriptTarget.Latest, true, kind));
  }
  const reexporters = new Set<string>();
  const isFsFrom = (from: string): TIsFs => (specifier) => {
    if (FS_MODULES.has(specifier)) return true;
    const local = resolveLocal(from, specifier);
    return local !== null && reexporters.has(local);
  };
  for (let grew = true; grew;) {
    grew = false;
    for (const [file, sf] of files) {
      if (!reexporters.has(file) && reexportsFs(sf, fsBindings(sf, isFsFrom(file)))) {
        reexporters.add(file);
        grew = true;
      }
    }
  }
  const writes = new Map<string, string[]>();
  const tailReads = new Map<string, string[]>();
  const wholeReads = new Map<string, string[]>();
  const modules = new Map<string, string[]>();
  const readers = new Set<string>();
  const anyReads = new Map<string, string[]>();
  const agentHomeNamers = new Set<string>();
  for (const [file, sf] of files) {
    const fsb = fsBindings(sf, isFsFrom(file));
    modules.set(rel(file), fsb.modules);
    const found = fsWrites(sf, fsb);
    if (found.length) writes.set(rel(file), found);
    const reads = fsTailReads(sf, fsb);
    if (reads.length) tailReads.set(rel(file), reads);
    const whole = fsWholeReads(sf, fsb);
    if (whole.length) wholeReads.set(rel(file), whole);
    if (sourceReads(sf).length) readers.add(rel(file));
    const any = memberUses(sf, fsb, ANY_READ_CALLS);
    if (any.length) anyReads.set(rel(file), any);
  }
  const agentHomeNames = deriveAgentHomeNames(files.values());
  for (const [file, sf] of files) if (namesAgentHome(sf, agentHomeNames)) agentHomeNamers.add(rel(file));
  return { files, reexporters, writes, tailReads, wholeReads, anyReads, agentHomeNames, agentHomeNamers, modules, readers };
};

let scan: IScan;

beforeAll(() => {
  scan = scanTree();
}, 120_000);

describe('every fs write in src is accounted for (S5b1 review r1 F2)', () => {
  it('each module that writes with fs is a server store, an agent write still to move, or the agent side itself', () => {
    const listed = new Set([...Object.keys(AGENT_SIDE_IMPL), ...Object.keys(SERVER_STORE), ...Object.keys(AGENT_PENDING)]);
    const unlisted = [...scan.writes.entries()].filter(([file]) => !listed.has(file)).map(([, found]) => found);
    expect(unlisted).toEqual([]);
  });

  it('each listed module still writes (no stale entry), and no module is on two lists', () => {
    const entries = [...Object.keys(AGENT_SIDE_IMPL), ...Object.keys(SERVER_STORE), ...Object.keys(AGENT_PENDING)];
    expect(entries.filter((file) => !scan.writes.has(file))).toEqual([]);
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it('scans the server entry too (review r2 (2))', () => {
    expect(scan.modules.has('server.ts')).toBe(true);
  });

  it('a server store makes no agent-side file call: a module is one side or the other (S5b1 r2, S5b2)', () => {
    const mixed = Object.keys(SERVER_STORE).flatMap((file) => agentSideFiles(scan.files.get(path.join(ROOT, file)) as ts.SourceFile));
    expect(mixed).toEqual([]);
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
  });
});

describe('every tail-form fs read in src is accounted for (S5b2-2a)', () => {
  const lists = () => [
    ...Object.keys(AGENT_SIDE_IMPL), ...Object.keys(AGENT_SIDE_READS), ...Object.keys(SERVER_TAIL_READS),
    ...Object.keys(AGENT_TAIL_READS_PENDING),
  ];

  it('each module that opens, reads from a descriptor or streams a file is the agent side, the server, or listed to move', () => {
    const listed = new Set(lists());
    expect([...scan.tailReads.entries()].filter(([file]) => !listed.has(file)).map(([, found]) => found)).toEqual([]);
  });

  it('each read list entry holds exactly its listed read sites (none stale, none added), and no module is on two lists', () => {
    const listed = { ...AGENT_SIDE_READS, ...SERVER_TAIL_READS, ...AGENT_TAIL_READS_PENDING };
    const counted = Object.fromEntries(Object.keys(listed).map((file) => [file, scan.tailReads.get(file)?.length ?? 0]));
    expect(counted).toEqual(Object.fromEntries(Object.entries(listed).map(([file, [sites]]) => [file, sites])));
    const entries = lists();
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it('the agent side itself still reads so: the guard sees the form it allows', () => {
    expect(scan.tailReads.get('src/lib/agent-side/local-files.ts')?.length).toBeGreaterThan(0);
  });

  it.each(TRANSCRIPT_READERS)('%s loads no fs module: it reads through its transcript source', (file) => {
    expect(scan.modules.get(file)).toEqual([]);
  });

  it('no agent-home read is pending: every one moved to the agent side (S5b2-2c)', () => {
    expect(AGENT_TAIL_READS_PENDING).toEqual({});
  });
});

describe('every whole-file fs read in src is accounted for (S5b2-2c r1 (1))', () => {
  const lists = () => [
    ...Object.keys(SERVER_WHOLE_READS), ...Object.keys(AGENT_SIDE_WHOLE_READS), ...Object.keys(AGENT_HOME_READS_PENDING),
  ];

  it('each module that reads a whole file is the server (its own files), the agent side, or a pending agent-home read', () => {
    const listed = new Set(lists());
    expect([...scan.wholeReads.entries()].filter(([file]) => !listed.has(file)).map(([, found]) => found)).toEqual([]);
  });

  it('each server and agent-side entry holds exactly its whole-file read sites, and no module is on two lists', () => {
    const listed = { ...SERVER_WHOLE_READS, ...AGENT_SIDE_WHOLE_READS };
    const counted = Object.fromEntries(Object.keys(listed).map((file) => [file, scan.wholeReads.get(file)?.length ?? 0]));
    expect(counted).toEqual(Object.fromEntries(Object.entries(listed).map(([file, [sites]]) => [file, sites])));
    const entries = lists();
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it(`each pending agent-home entry holds exactly its fs read sites of every kind, and names ${AGENT_HOME_PART}`, () => {
    const counted = Object.fromEntries(Object.keys(AGENT_HOME_READS_PENDING).map((file) => [file, scan.anyReads.get(file)?.length ?? 0]));
    expect(counted).toEqual(Object.fromEntries(Object.entries(AGENT_HOME_READS_PENDING).map(([file, [sites]]) => [file, sites])));
    expect(Object.values(AGENT_HOME_READS_PENDING).filter(([sites, , part]) => sites === 0 || part !== AGENT_HOME_PART)).toEqual([]);
  });

  it('each reasoned entry (server reads that name the agent home, metadata readers) holds exactly its fs read sites', () => {
    const listed = { ...AGENT_HOME_NAMED_SERVER_READS, ...AGENT_READERS_WITH_METADATA };
    const counted = Object.fromEntries(Object.keys(listed).map((file) => [file, scan.anyReads.get(file)?.length ?? 0]));
    expect(counted).toEqual(Object.fromEntries(Object.entries(listed).map(([file, [sites]]) => [file, sites])));
    const entries = [...Object.keys(AGENT_HOME_NAMED_SERVER_READS), ...Object.keys(AGENT_READERS_WITH_METADATA), ...Object.keys(AGENT_HOME_READS_PENDING)];
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it('a module that names the agent home and reads with fs is pending, the agent side, or says why it reads the server\'s', () => {
    const listed = new Set([
      ...Object.keys(AGENT_HOME_READS_PENDING), ...Object.keys(AGENT_HOME_NAMED_SERVER_READS), ...Object.keys(AGENT_SIDE_IMPL),
      ...Object.keys(AGENT_SIDE_WHOLE_READS), ...Object.keys(AGENT_SIDE_READS), ...Object.keys(AGENT_READERS_WITH_METADATA),
    ]);
    const unlisted = [...scan.agentHomeNamers].filter((file) => scan.anyReads.has(file) && !listed.has(file));
    expect(unlisted.map((file) => scan.anyReads.get(file))).toEqual([]);
    const stale = Object.keys(AGENT_HOME_NAMED_SERVER_READS).filter((file) => !scan.agentHomeNamers.has(file) || !scan.anyReads.has(file));
    expect(stale).toEqual([]);
  });

  it('the guard sees each whole-file form: readFile, readFileSync, an unranged read stream; a ranged one is a tail read', () => {
    const sf = ts.createSourceFile('w.ts', "import * as fs from 'fs'; import { readFileSync as r } from 'node:fs';"
      + " fs.readFile(a, () => {}); r(b); fs.promises.readFile(c); fs.createReadStream(d); fs.createReadStream(e, { start: 1 });",
    ts.ScriptTarget.Latest, true);
    expect(fsWholeReads(sf).map((use) => use.split(' ').slice(1).join(' '))).toEqual(['readFile', 'r (readFileSync)', 'readFile', 'createReadStream']);
    expect(fsTailReads(sf)).toHaveLength(2);
  });

  it('the derived agent-home names hold every name the reviews named (the floor)', () => {
    expect(AGENT_HOME_FLOOR.filter((name) => !scan.agentHomeNames.has(name))).toEqual([]);
  });

  it('the derivation follows a name through consts, functions, aliases and namespaces, and stops at the server home', () => {
    const sf = (name: string, code: string) => ts.createSourceFile(name, code, ts.ScriptTarget.Latest, true);
    const names = deriveAgentHomeNames([
      sf('a.ts', "import { agentHome as h } from '@/lib/homes'; const BASE = path.join(h(), 'x'); export const A = path.join(BASE, 'a');"
        + " export function aDir() { return BASE; } export const S = path.join(serverHome(), 'y');"),
      sf('b.ts', "import * as a from './a'; export const B = path.join(a.A, 'b'); export const C = 'c';"),
      sf('c.ts', "import { B } from '@/lib/b'; export const D = () => [B];"),
    ]);
    expect([...names].sort()).toEqual(['A', 'B', 'D', 'aDir', 'agentHome']);
  });

  it('the guard sees a module that names the agent home by any binding form', () => {
    const named = (code: string) => namesAgentHome(ts.createSourceFile('h.ts', code, ts.ScriptTarget.Latest, true), new Set(AGENT_HOME_FLOOR));
    expect(named("import { agentHome } from '@/lib/homes'; const d = agentHome();")).toBe(true);
    expect(named("import * as homes from '@/lib/homes'; const d = homes.agentHome();")).toBe(true);
    expect(named("import { agentHome as h } from '../homes'; h();")).toBe(true);
    expect(named("import { serverHome } from '@/lib/homes'; serverHome();")).toBe(false);
    expect(named("import { listClaudeProjectsDirs } from '@/lib/workspace-home'; listClaudeProjectsDirs();")).toBe(true);
    expect(named("import { RATE_LIMITS_FILE as f } from './statusline-script'; read(f);")).toBe(true);
  });
});

describe('every transcript reader reads a whole file through its source (S5b2-2c, #147 r1 finding 3)', () => {
  const fileOf = (file: string) => scan.files.get(path.join(ROOT, file)) as ts.SourceFile;

  it('each module that reads through a source is on a reader list', () => {
    const listed = new Set([
      ...TRANSCRIPT_READERS, ...Object.keys(TRANSCRIPT_READERS_WITH_SERVER_FILES), ...Object.keys(AGENT_READERS_WITH_METADATA),
    ]);
    expect([...scan.readers].filter((file) => !listed.has(file)).sort()).toEqual([]);
  });

  it('each module that keeps fs beside its source still reads through one (no stale entry), and no module is on two lists', () => {
    const kept = [...Object.keys(TRANSCRIPT_READERS_WITH_SERVER_FILES), ...Object.keys(AGENT_READERS_WITH_METADATA)];
    expect(kept.filter((file) => !scan.readers.has(file))).toEqual([]);
    const entries = [...TRANSCRIPT_READERS, ...kept];
    expect(entries.filter((file, index) => entries.indexOf(file) !== index)).toEqual([]);
  });

  it.each(Object.entries(TRANSCRIPT_READERS_WITH_SERVER_FILES))('%s uses fs only on its own files', (file, { paths }) => {
    expect(scan.modules.get(file)?.length).toBeGreaterThan(0);
    expect(fsUsesOutside(fileOf(file), new Set(paths))).toEqual([]);
  });

  it.each(Object.keys(AGENT_READERS_WITH_METADATA))('%s reads no bytes with fs: no whole-file read, no tail read', (file) => {
    expect(scan.modules.get(file)?.length).toBeGreaterThan(0);
    expect([...(scan.wholeReads.get(file) ?? []), ...(scan.tailReads.get(file) ?? [])]).toEqual([]);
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
    expect(fsWholeReads(reader)).toHaveLength(2);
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

  const tailReadsIn = (code: string) => fsTailReads(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));

  it.each([
    ['a read open', "import fs from 'fs/promises'; await fs.open(a, 'r');"],
    ['an open with no flag', "import fs from 'fs/promises'; await fs.open(a);"],
    ['openSync and readSync', "import fs from 'fs'; const fd = fs.openSync(a, 'r'); fs.readSync(fd, buf);"],
    ['a read stream', "import { createReadStream } from 'fs'; createReadStream(a);"],
    ['an aliased read stream', "import { createReadStream as rs } from 'node:fs'; rs(a);"],
    ['a destructured read', "import fs from 'fs'; const { read } = fs; read(fd, buf, 0, 1, 0, cb);"],
    ['readv on promises', "import fs from 'fs'; fs.promises.readv;"],
    ['open in import().then', "import('fs/promises').then((m) => m.open(a));"],
  ])('the tail-read rule sees %s', (_why, code) => {
    expect(tailReadsIn(code).length).toBeGreaterThan(0);
  });

  it('the tail-read rule leaves whole-file and metadata reads to their own part', () => {
    expect(tailReadsIn("import fs from 'fs/promises'; fs.readFile(a); fs.stat(a); fs.readdir(a); fs.realpath(a);")).toEqual([]);
    expect(tailReadsIn("import { agentSide } from '@/lib/agent-side'; agentSide().files.tail(a, r);")).toEqual([]);
  });

  const wholeReadsIn = (code: string) => fsWholeReads(ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true));

  it.each([
    ['readFile on promises', "import fs from 'fs/promises'; await fs.readFile(p, 'utf-8');"],
    ['readFile on fs.promises', "import fs from 'fs'; await fs.promises.readFile(p);"],
    ['readFileSync', "import fs from 'fs'; fs.readFileSync(p, 'utf-8');"],
    ['a named readFile', "import { readFile } from 'node:fs/promises'; await readFile(p);"],
    ['an aliased readFileSync', "import { readFileSync as r } from 'fs'; r(p);"],
    ['a destructured readFile', "import fs from 'fs/promises'; const { readFile } = fs; await readFile(p);"],
    ['readFile passed as a value', "import fs from 'fs/promises'; await Promise.all(files.map(fs.readFile));"],
    ['readFile in import().then', "import('fs/promises').then((m) => m.readFile(p));"],
    ['readFile through require', "require('fs').readFileSync(p);"],
    ['a read stream with no options', "import { createReadStream } from 'fs'; createReadStream(p);"],
    ['a read stream with an encoding only', "import fs from 'fs'; fs.createReadStream(p, { encoding: 'utf-8' });"],
    ['a read stream with an encoding string', "import fs from 'fs'; fs.createReadStream(p, 'utf-8');"],
    ['a read stream with options in a name', "import fs from 'fs'; fs.createReadStream(p, options);"],
  ])('the whole-file rule sees %s', (_why, code) => {
    expect(wholeReadsIn(code).length).toBeGreaterThan(0);
  });

  it('the whole-file rule leaves a ranged stream, a tail and metadata to their own rules', () => {
    expect(wholeReadsIn("import fs from 'fs'; fs.createReadStream(p, { encoding: 'utf-8', start });")).toEqual([]);
    expect(wholeReadsIn("import fs from 'fs'; fs.createReadStream(p, { end: 10 });")).toEqual([]);
    expect(wholeReadsIn("import fs from 'fs/promises'; fs.open(p); fs.stat(p); fs.readdir(p); fs.realpath(p);")).toEqual([]);
    expect(wholeReadsIn("import { transcriptText } from '@/lib/transcript-source'; await transcriptText(source);")).toEqual([]);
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

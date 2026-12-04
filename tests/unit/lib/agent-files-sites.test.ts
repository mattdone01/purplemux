import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { beforeAll, describe, expect, it } from 'vitest';
import {
  agentSideFiles, bindings, fsBindings, fsTailReads, fsUsesOutside, fsWholeReads, fsWrites, FS_MODULES, reexportsFs, type TIsFs,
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
  'src/lib/lock.ts': 'pmux.lock',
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
  'src/lib/flow-store.ts': [1, 'workspaces/<ws>/flow.json'],
  'src/lib/lock.ts': [1, 'pmux.lock (an exclusive create)'],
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
      'path.join(CACHE_DIR, `${date}.json`)', 'outputPath'],
    // outputPath: the temporary file in os.tmpdir() that the codex child writes its answer to, read once and removed.
    what: 'stats/daily-reports/ (its cache), and the summary child\'s output file',
  },
};

/**
 * S5b2-2c: modules that read an agent file's bytes through the agent side and keep an fs metadata call on an agent path
 * (an existence check, a real path, a kind) for the part that moves metadata reads. They read no bytes with fs: no
 * whole-file read and no tail read.
 */
const AGENT_READERS_WITH_METADATA: Record<string, string> = {
  'src/lib/timeline-server.ts': 'existsSync of a transcript path, for its watch',
  'src/lib/worker-event-validators.ts': 'realpath and stat of the evidence a worker names',
};

/** The calls that read an agent's file through the agent side (S5b2-2a, S5b2-2c): a module that binds one is a reader. */
const SOURCE_READS = new Set(['transcriptSource', 'transcriptSourceWith', 'agentFileSource', 'transcriptLines', 'transcriptText', 'readTranscript']);

/** The names `sf` binds from the source modules (transcript-source, path-validation): imports, requires, import(). */
const sourceReads = (sf: ts.SourceFile): string[] => {
  const b = bindings(sf, { label: 'source', isModule: (spec) => /(^|\/)(transcript-source|path-validation)$/.test(spec), inner: new Set() });
  return [...new Set(b.named.values())].filter((name) => SOURCE_READS.has(name));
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
  }
  return { files, reexporters, writes, tailReads, wholeReads, modules, readers };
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

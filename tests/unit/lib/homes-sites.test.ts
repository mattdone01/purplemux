import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// The S5e inventory (design §2.4): each module that builds a path in a home names the home it means. The server home
// holds secrets and stores; the agent home holds what the agents read and write. With PMUX_AGENT_USER unset both are
// os.homedir(), so this table is the only thing that keeps a store from landing in the agents' home once the flag is
// set. A change to a row is a decision about where a file lives, never a side effect.

const ROOT = path.resolve(__dirname, '../../..');

const SERVER = ['serverHome'];
const AGENT = ['agentHome'];
const BOTH = ['agentHome', 'serverHome'];

/** Each file, and the names it imports from '@/lib/homes'. */
const HOMES_BY_FILE: Record<string, string[]> = {
  // Server: secrets and stores.
  'src/lib/lock.ts': SERVER,
  'src/lib/remote-transcript.ts': SERVER,
  'src/lib/quick-prompts-store.ts': SERVER,
  'src/lib/keybindings-store.ts': SERVER,
  'src/lib/sidebar-items-store.ts': SERVER,
  'src/lib/session-history.ts': SERVER,
  'src/lib/config-store.ts': SERVER,
  'src/lib/push-subscriptions.ts': SERVER,
  'src/lib/deploy-announce.ts': SERVER,
  'src/lib/fleet-config-store.ts': SERVER,
  'src/lib/turn-error-holds.ts': SERVER,
  'src/lib/event-scope-store.ts': SERVER,
  'src/lib/orchestrator-presence-store.ts': SERVER,
  'src/lib/workspace-deletions.ts': SERVER,
  'src/lib/github-board/service.ts': SERVER,
  'src/lib/fleet-cost/fleet-cost-service.ts': SERVER,
  'src/lib/spend/session-tabs-store.ts': SERVER,
  'src/lib/notes-store.ts': SERVER,
  'src/lib/watch-store.ts': SERVER,
  'src/lib/inbox-store.ts': SERVER,
  'src/lib/lease-store.ts': SERVER,
  'src/lib/standing-orders-store.ts': SERVER,
  'src/lib/logger.ts': SERVER,
  'src/lib/coordination-audit.ts': SERVER,
  'src/lib/tab-start-bound.ts': SERVER,
  'src/lib/tab-token.ts': SERVER,
  'src/lib/workspace-token.ts': SERVER,
  'src/lib/service-token.ts': SERVER,
  'src/lib/cli-token.ts': SERVER,
  'src/lib/vapid-keys.ts': SERVER,
  'src/lib/auth-session-store.ts': SERVER,
  'src/lib/grant-store.ts': SERVER,
  'src/lib/ledger-token.ts': SERVER,
  'src/lib/portfolio-store.ts': SERVER,
  'src/lib/mission-control-store.ts': SERVER,
  'src/lib/ledger-store.ts': SERVER,
  'src/lib/curator-store.ts': SERVER,
  'src/lib/mission-close-files.ts': SERVER,
  'src/lib/mission-attachment-files.ts': SERVER,
  'src/lib/session-stats.ts': SERVER,
  'src/lib/rate-limits-cache.ts': SERVER,
  'src/lib/stats/stats-cache.ts': SERVER,
  'src/lib/standup-store.ts': SERVER,
  'src/lib/liveness-store.ts': SERVER,
  'src/lib/spec-queue.ts': SERVER,
  'src/lib/host-signals.ts': SERVER,
  'src/lib/host-metrics.ts': SERVER,
  'src/pages/api/stats/cache-status.ts': SERVER,
  'src/pages/api/stats/uptime.ts': SERVER,
  'src/lib/job-file-policy.ts': SERVER,
  // Agent home: hooks, port, spools, prompts, claude-home, uploads, tab env files, the agents' CLI homes.
  'src/lib/local-tab-env.ts': AGENT,
  'src/lib/hook-settings.ts': AGENT,
  'src/lib/statusline-script.ts': AGENT,
  'src/lib/hook-spool.ts': AGENT,
  'src/lib/uploads-store.ts': AGENT,
  'src/lib/grok-home.ts': AGENT,
  'src/lib/handoff-path.ts': AGENT,
  'src/lib/tab-role.ts': AGENT,
  // A lost tab cwd falls back to the agents' home in service-user mode (later_S8a4_notes item 2).
  'src/lib/tmux.ts': AGENT,
  // A pane's Node compile cache, on disk in the agents' home (later_tab_node_compile_cache).
  'src/lib/shell-env.ts': AGENT,
  'src/lib/providers/grok/paths.ts': AGENT,
  'src/lib/providers/agy/paths.ts': AGENT,
  'src/lib/providers/codex/index.ts': AGENT,
  'src/lib/codex-session-list.ts': AGENT,
  'src/lib/session-list.ts': AGENT,
  'src/lib/session-resolver.ts': AGENT,
  'src/lib/providers/claude/session-detection.ts': AGENT,
  'src/lib/providers/claude/preflight.ts': AGENT,
  'src/lib/providers/codex/session-detection.ts': AGENT,
  'src/lib/providers/codex/hook-config.ts': AGENT,
  // The diff view's whole file: a repo top that is the agents' home keeps the session cwd as the read root (#209 r1 (5)).
  'src/pages/api/layout/file-content.ts': AGENT,
  'src/lib/stats/history-parser.ts': AGENT,
  'src/lib/stats/facets-parser.ts': AGENT,
  'src/lib/stats/jsonl-parser-codex.ts': AGENT,
  'src/lib/claude-usage-poller.ts': AGENT,
  'src/lib/aws-sso-cache.ts': AGENT,
  'src/pages/api/status/statusline.ts': AGENT,
  'src/pages/api/workspace/index.ts': AGENT,
  'src/pages/index.tsx': AGENT,
  // Both: the line comment in each file's row of S5e-inventory.md names which path is which.
  'src/lib/layout-store.ts': BOTH,
  'src/lib/path-validation.ts': BOTH,
  'src/lib/curator-sources.ts': BOTH,
  'src/lib/spend/spend-index.ts': BOTH,
  'src/lib/stats/daily-report-builder.ts': BOTH,
  // codex writes its summary file in the agent home (#170 r1 finding 2).
  'src/lib/stats/codex-summary.ts': AGENT,
  'src/lib/workspace-home.ts': BOTH,
  'src/lib/workspace-store.ts': BOTH,
};

/**
 * Where a home may still be read directly in code (comment lines aside), and how often: `os.homedir()`,
 * `process.env.HOME` and `os.userInfo().homedir` (S5e r1 F2). PRISTINE_ENV.HOME is the agent side's, and S5c's.
 */
const HOMEDIR_ALLOWED: Record<string, number> = {
  // The definition of serverHome.
  'src/lib/homes.ts': 1,
  // The text of codex-launcher.js, which runs as the agent: its home is the agent home.
  'src/lib/providers/codex/index.ts': 1,
  // The runner's own home (S5b2-2d): the runner process runs as the agent, so its home is the agent home, the only
  // linkHome it reads with.
  'src/lib/agent-side/runner.ts': 1,
};

const walk = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return walk(full);
    return /\.(ts|tsx)$/.test(entry.name) ? [full] : [];
  });

const sourceFiles = (): string[] =>
  [...walk(path.join(ROOT, 'src')), path.join(ROOT, 'server.ts')].map((file) => path.relative(ROOT, file));

const read = (rel: string): string => fs.readFileSync(path.join(ROOT, rel), 'utf-8');

/** The names that give a home; `agentUser` and `isInsideOrSame` give none. */
const HOME_NAMES = new Set(['agentHome', 'serverHome', 'serverStateDir']);

const homesImport = (source: string): string[] => {
  const match = source.match(/import \{([^}]*)\} from '@\/lib\/homes';/);
  const names = match ? match[1].split(',').map((name) => name.trim().split(/\s+as\s+/)[0]).filter(Boolean) : [];
  return names.map((name) => (name === 'serverStateDir' ? 'serverHome' : name)).filter((name) => HOME_NAMES.has(name)).filter((name, i, all) => all.indexOf(name) === i).sort();
};

describe('every path in a home names its home (S5e)', () => {
  it('no module calls os.homedir() outside the allowed sites', () => {
    const found: Record<string, number> = {};
    for (const rel of sourceFiles()) {
      const code = read(rel).split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      const count = (code.match(/\bhomedir\(\)|\bprocess\.env\.HOME\b|\bprocess\.env\[['"]HOME['"]\]|\buserInfo\(\)\.homedir\b/g) ?? []).length;
      if (count > 0) found[rel] = count;
    }
    expect(found).toEqual(HOMEDIR_ALLOWED);
  });

  it('each module in the inventory imports the home the inventory names', () => {
    const actual = Object.fromEntries(Object.keys(HOMES_BY_FILE).map((rel) => [rel, homesImport(read(rel))]));
    const expected = Object.fromEntries(Object.entries(HOMES_BY_FILE).map(([rel, names]) => [rel, [...names].sort()]));
    expect(actual).toEqual(expected);
  });

  it('a path joined from a home starts with a literal part, so the build tracer cannot match project folders', () => {
    // Next cannot see through serverHome() or agentHome(): `path.join(serverHome(), dir)` becomes the pattern
    // `<anything>/<dir>`, and a `stats` or `tabs` there copied src/ folders into .next/standalone (S5e).
    const loose: string[] = [];
    for (const rel of sourceFiles()) {
      for (const match of read(rel).matchAll(/\.join\(\s*(serverHome|agentHome)\(\)\s*(,\s*([^\s)][^,)]*))?\)?/g)) {
        if (!match[3] || !/^['"`]/.test(match[3])) loose.push(`${rel}: ${match[0]}`);
      }
    }
    expect(loose).toEqual([]);
  });

  it('no module outside the inventory imports a home, except the re-export in confine.ts', () => {
    const outside = sourceFiles().filter(
      (rel) => !(rel in HOMES_BY_FILE) && rel !== 'src/lib/homes.ts' && (homesImport(read(rel)).length > 0 || /export \{[^}]*\} from '@\/lib\/homes'/.test(read(rel))),
    );
    expect(outside).toEqual(['src/lib/confine.ts']);
  });
});

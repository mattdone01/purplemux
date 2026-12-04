import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

// The S5e inventory (design §2.4): each module that builds a path in a home names the home it means. The server home
// holds secrets and stores; the agent home holds what the agents read and write. With PMUX_AGENT_USER unset both are
// os.homedir(), so this table is the only thing that keeps a store from landing in the agents' home once the flag is
// set. A change to a row is a decision about where a file lives, never a side effect.

const ROOT = path.resolve(__dirname, '../../..');

const SERVER = ['serverStateDir'];
const AGENT = ['agentStateDir'];
const AGENT_HOME = ['agentHome'];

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
  'src/lib/stats/stats-cache.ts': SERVER,
  'src/lib/standup-store.ts': SERVER,
  'src/lib/liveness-store.ts': SERVER,
  'src/lib/spec-queue.ts': SERVER,
  'src/lib/host-signals.ts': SERVER,
  'src/lib/host-metrics.ts': SERVER,
  'src/pages/api/stats/cache-status.ts': SERVER,
  'src/pages/api/stats/uptime.ts': SERVER,
  'src/lib/job-file-policy.ts': ['serverHome'],
  // Agent home: hooks, port, spools, prompts, claude-home, uploads, tab env files, the agents' CLI homes.
  'src/lib/local-tab-env.ts': AGENT,
  'src/lib/hook-settings.ts': AGENT,
  'src/lib/statusline-script.ts': AGENT,
  'src/lib/server-port.ts': AGENT,
  'src/lib/hook-spool.ts': AGENT,
  'src/lib/uploads-store.ts': AGENT,
  'src/lib/grok-home.ts': AGENT,
  'src/lib/handoff-path.ts': AGENT,
  'src/lib/tab-role.ts': ['agentHome', 'agentStateDir'],
  'src/lib/providers/grok/paths.ts': ['agentHome', 'agentStateDir'],
  'src/lib/providers/codex/index.ts': ['agentHome', 'agentStateDir'],
  'src/lib/codex-session-list.ts': AGENT_HOME,
  'src/lib/session-resolver.ts': AGENT_HOME,
  'src/lib/providers/claude/session-detection.ts': AGENT_HOME,
  'src/lib/providers/claude/preflight.ts': AGENT_HOME,
  'src/lib/providers/codex/session-detection.ts': AGENT_HOME,
  'src/lib/providers/codex/hook-config.ts': AGENT_HOME,
  'src/lib/stats/history-parser.ts': AGENT_HOME,
  'src/lib/stats/facets-parser.ts': AGENT_HOME,
  'src/lib/stats/jsonl-parser-codex.ts': AGENT_HOME,
  'src/lib/stats/stats-cache-parser.ts': AGENT_HOME,
  'src/lib/claude-usage-poller.ts': AGENT_HOME,
  'src/lib/aws-sso-cache.ts': AGENT_HOME,
  'src/pages/api/status/statusline.ts': AGENT_HOME,
  'src/pages/api/workspace/index.ts': AGENT_HOME,
  'src/pages/index.tsx': AGENT_HOME,
  // Both: the line comment in each file's row of S5e-inventory.md names which path is which.
  'src/lib/layout-store.ts': ['agentStateDir', 'serverStateDir'],
  'src/lib/path-validation.ts': ['agentHome', 'agentStateDir', 'serverStateDir'],
  'src/lib/curator-sources.ts': ['agentStateDir', 'serverStateDir'],
  'src/lib/spend/spend-index.ts': ['agentStateDir', 'serverStateDir'],
  'src/lib/stats/daily-report-builder.ts': ['agentHome', 'serverStateDir'],
  'src/lib/workspace-home.ts': ['agentHome', 'agentStateDir', 'serverStateDir'],
  'src/lib/workspace-store.ts': ['agentHome', 'serverStateDir'],
};

/** Where `os.homedir()` may still stand in code (comment lines aside), and how often. */
const HOMEDIR_ALLOWED: Record<string, number> = {
  // The definition of serverHome.
  'src/lib/homes.ts': 1,
  // The text of codex-launcher.js, which runs as the agent: its home is the agent home.
  'src/lib/providers/codex/index.ts': 1,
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

const homesImport = (source: string): string[] => {
  const match = source.match(/import \{([^}]*)\} from '@\/lib\/homes';/);
  return match ? match[1].split(',').map((name) => name.trim()).filter(Boolean).sort() : [];
};

describe('every path in a home names its home (S5e)', () => {
  it('no module calls os.homedir() outside the allowed sites', () => {
    const found: Record<string, number> = {};
    for (const rel of sourceFiles()) {
      const code = read(rel).split('\n').filter((line) => !/^\s*(\/\/|\*|\/\*)/.test(line)).join('\n');
      const count = (code.match(/\bhomedir\(\)/g) ?? []).length;
      if (count > 0) found[rel] = count;
    }
    expect(found).toEqual(HOMEDIR_ALLOWED);
  });

  it('each module in the inventory imports the home the inventory names', () => {
    const actual = Object.fromEntries(Object.keys(HOMES_BY_FILE).map((rel) => [rel, homesImport(read(rel))]));
    const expected = Object.fromEntries(Object.entries(HOMES_BY_FILE).map(([rel, names]) => [rel, [...names].sort()]));
    expect(actual).toEqual(expected);
  });

  it('no module outside the inventory imports a home, except the re-export in confine.ts', () => {
    const outside = sourceFiles().filter(
      (rel) => !(rel in HOMES_BY_FILE) && rel !== 'src/lib/homes.ts' && /from '@\/lib\/homes'/.test(read(rel)),
    );
    expect(outside).toEqual(['src/lib/confine.ts']);
  });
});

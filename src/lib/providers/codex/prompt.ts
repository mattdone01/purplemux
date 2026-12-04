import fs from 'fs/promises';
import path from 'path';
import { agentWorkspaceDir } from '@/lib/layout-store';
import type { IWorkspace } from '@/types/terminal';

export const getCodexPromptPath = (workspaceId: string): string =>
  path.join(agentWorkspaceDir(workspaceId), 'codex-prompt.md');

export const sanitizeForTomlTripleQuote = (s: string): string =>
  s.replace(/'''/g, "' ''");

export const toTomlBasicString = (s: string): string => JSON.stringify(s);

const buildBody = (ws: IWorkspace): string => {
  const raw = `# purplemux context

You are running inside a purplemux workspace tab via OpenAI Codex CLI.

- **Workspace ID**: \`${ws.id}\`

Use \`purplemux workspaces\` if you need the workspace name or directories.

## purplemux CLI

The \`purplemux\` CLI lets you inspect and control other tabs in this workspace.
It reads the port from \`~/.purplemux/port\` and this tab's own token from
\`PMUX_TAB_TOKEN\`, so no environment setup is needed.

### Commands

\`\`\`bash
purplemux workspaces                                # list all workspaces
purplemux tab list -w ${ws.id}                        # list tabs in this workspace
purplemux tab create -w ${ws.id} [-n NAME] [-t TYPE]  # create a tab (type: terminal | claude-code | codex-cli | agent-sessions | web-browser | diff)
                    [--reports-to TAB_ID]              # its watchdog nudges go to TAB_ID, not the workspace orchestrator
                    [--report-on MARKERS]              # forward only these end lines, e.g. DONE,BLOCKED,NEEDS-DECISION (default: all five)
purplemux tab send -w ${ws.id} TAB_ID CONTENT...      # send input to a tab
purplemux tab status -w ${ws.id} TAB_ID               # tab status
purplemux tab result -w ${ws.id} TAB_ID               # capture current pane content
purplemux tab close -w ${ws.id} TAB_ID                # close a tab
purplemux tab bg add -w ${ws.id} TAB_ID --pid N --notify self  # wake TAB_ID itself when pid N exits
purplemux standup report -w ${ws.id} --json '{...}'   # post a standup tick — the human-readable progress digest
purplemux standup show -w ${ws.id}                    # latest standup + history
purplemux lease check NAME                            # exact name; exit 0 you hold it, 3 another does, 7 nobody
purplemux lease acquire NAME [--ttl 45m] [--epic S]   # e.g. merge:owner/repo, epic:SLUG; exit 3 + stderr lease-held = held elsewhere
purplemux lease release NAME                          # release what you hold; lease list shows every holder
purplemux inbox list -w ${ws.id}                        # server notices queued or held for this workspace's tabs
purplemux note list --open --to-me                     # notes for you: run at turn start, then note show ID / note ack ID
purplemux note send --to-epic SLUG --subject T -f FILE # local to the holder; cross-workspace coordinator-to-coordinator; body pulled, never typed
purplemux watch pr OWNER/REPO#N --until merged         # one inbox line when it holds (also closed, head-moved, checks-settled)
purplemux watch lease NAME --until free                # wait for a lease without a polling loop; watch list / watch clear ID
\`\`\`

At turn start, run \`purplemux note list --open --to-me\` and ack each note you applied (\`purplemux note ack ID --comment ...\`).
To wait for GitHub state or a lease, use \`purplemux watch\`, not a shell poller: it survives your turn, ends with your tab, and tells you once.

The watchdog reads the LAST line of your turn: \`DONE:\`, \`BLOCKED:\`, \`NEEDS-DECISION:\`,
\`READY-TO-MERGE:\` or \`CHECKPOINTED:\` reaches your orchestrator verbatim. A turn that ends with no such line while
your background shells, agents or registered jobs still run is WAITING: no nudge until they finish.

Exit codes: 4 means the target tab is gone (\`tab-not-found\`, \`session-not-running\`,
\`target-changed\`) — never retry it. 5 (agent not ready) and 6 (server unreachable) may be
retried a bounded number of times. \`purplemux help\` lists all eight.

For the full HTTP API reference (including endpoint paths and payloads),
run:

\`\`\`bash
purplemux api-guide
\`\`\`

### When to use

- Delegate work to another tab when a task benefits from isolation
  (long-running builds, different project context, parallel exploration).
- Poll \`status\` and read \`result\` to verify delegated work.
- Prefer small, scoped tabs over cramming everything into one session.

### Tab type notes

- **\`web-browser\` tabs**: Electron webviews, not tmux. The \`alive\` field in
  \`tab list\` / \`tab status\` is always \`false\` for these — that is the normal
  value, not a sign the tab is dead. Do not gate actions on \`alive\`. Use the
  browser-specific HTTP endpoints (\`/browser/url\`, \`/browser/screenshot\`, …;
  see \`purplemux api-guide\`) directly.
- **\`terminal\` / \`claude-code\` / \`codex-cli\` tabs**: run inside tmux, so
  \`alive\` is a valid liveness signal.
`;
  return sanitizeForTomlTripleQuote(raw);
};

export const writeCodexPromptFile = async (ws: IWorkspace): Promise<void> => {
  const filePath = getCodexPromptPath(ws.id);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const body = buildBody(ws);
  try {
    const existing = await fs.readFile(filePath, 'utf-8');
    if (existing === body) return;
  } catch {
    // missing — write below
  }
  await fs.writeFile(filePath, body, 'utf-8');
};

import path from 'path';
import { describe, expect, it, vi } from 'vitest';

// Service-user mode with two homes (S5e, design §2.4): every exported path lands in the home its class names. The
// server home is /srv-home and the agent home is /agent-home, so a path in the wrong one fails here.

vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  serverHome: () => '/srv-home',
  agentHome: () => '/agent-home',
  serverStateDir: () => '/srv-home/.purplemux',
  agentUser: () => 'agent',
}));

const S = '/srv-home/.purplemux';
const A = '/agent-home/.purplemux';

describe('the server home holds the secrets and the stores', () => {
  it.each([
    ['ledger-tokens.json (the lead\'s addition)', async () => (await import('@/lib/ledger-token')).ledgerTokensFile(), `${S}/ledger-tokens.json`],
    ['owner-grants.json (the lead\'s addition)', async () => (await import('@/lib/grant-store')).ownerGrantsFile(), `${S}/owner-grants.json`],
    ['grants.json', async () => (await import('@/lib/grant-store')).grantsFile(), `${S}/grants.json`],
    ['notes.json', async () => (await import('@/lib/notes-store')).notesFile(), `${S}/notes.json`],
    ['watches.json', async () => (await import('@/lib/watch-store')).watchesFile(), `${S}/watches.json`],
    ['inbox.json', async () => (await import('@/lib/inbox-store')).inboxFile(), `${S}/inbox.json`],
    ['leases.json', async () => (await import('@/lib/lease-store')).leasesFile(), `${S}/leases.json`],
    ['fleet-config.json', async () => (await import('@/lib/fleet-config-store')).fleetConfigFile(), `${S}/fleet-config.json`],
    ['the audit file', async () => (await import('@/lib/coordination-audit')).auditFile(), `${S}/audit/coordination.jsonl`],
    ['remote-transcripts/', async () => (await import('@/lib/remote-transcript')).remoteTranscriptRoot(), `${S}/remote-transcripts`],
    ['mission-closes/', async () => (await import('@/lib/mission-close-files')).missionClosesDir(), `${S}/mission-closes`],
    ['mission-attachments/', async () => (await import('@/lib/mission-attachment-files')).defaultAttachmentRoot(), `${S}/mission-attachments`],
    ['curator/', async () => (await import('@/lib/curator-store')).curatorDir(), `${S}/curator`],
    ['mission-control.sqlite (curator read)', async () => (await import('@/lib/curator-sources')).missionControlFile(), `${S}/mission-control.sqlite`],
    ['a workspace layout', async () => (await import('@/lib/layout-store')).resolveLayoutFile('ws-a1'), `${S}/workspaces/ws-a1/layout.json`],
    ['codex-prompt.md (the server reads it and passes its text as an argument)', async () => (await import('@/lib/providers/codex/prompt')).getCodexPromptPath('ws-a1'), `${S}/workspaces/ws-a1/codex-prompt.md`],
    ['the spec queue', async () => (await import('@/lib/spec-queue')).specQueuePath('ws-a1'), `${S}/workspaces/ws-a1/spec-queue.md`],
    ['the S10 state folder', async () => (await import('@/lib/confine')).serverStateDir(), S],
    // Each path pinned on its own (S5e r1 F3): the import table cannot see a join that swaps the home.
    ['workspaces.json (workspace-home)', async () => (await import('@/lib/workspace-home')).WORKSPACES_FILE, `${S}/workspaces.json`],
    ['workspaces.json (workspace-store)', async () => (await import('@/lib/workspace-store')).WORKSPACES_FILE, `${S}/workspaces.json`],
    ['the workspace store folder', async () => (await import('@/lib/workspace-store')).BASE_DIR, S],
    ['the spend index stats', async () => (await import('@/lib/spend/spend-index')).STATS_DIR, `${S}/stats`],
    ['the daily report cache', async () => (await import('@/lib/stats/daily-report-builder')).CACHE_DIR, `${S}/stats/daily-reports`],
    ['the remote transcript copies', async () => (await import('@/lib/path-validation')).REMOTE_TRANSCRIPTS_DIR, `${S}/remote-transcripts`],
  ])('%s', async (_name, get, expected) => {
    expect(await get()).toBe(expected);
  });
});

describe('the agent home holds what the agents read and write', () => {
  it.each([
    ['the one-time tab env files', async () => (await import('@/lib/local-tab-env')).localTabEnvDir(), `${A}/tabs`],
    ['hooks.json', async () => (await import('@/lib/hook-settings')).HOOK_SETTINGS_PATH, `${A}/hooks.json`],
    ['codex-hook.sh', async () => (await import('@/lib/hook-settings')).CODEX_HOOK_SCRIPT_PATH, `${A}/codex-hook.sh`],
    ['grok-hook.sh', async () => (await import('@/lib/hook-settings')).GROK_HOOK_SCRIPT_PATH, `${A}/grok-hook.sh`],
    ['codex-launcher.js', async () => (await import('@/lib/providers/codex/index')).CODEX_LAUNCHER_SCRIPT, `${A}/codex-launcher.js`],
    ['the hook spool', async () => (await import('@/lib/hook-spool')).HOOK_SPOOL_DIR, `${A}/hook-spool`],
    ['the evaluator evidence', async () => (await import('@/lib/tab-role')).evaluatorEvidenceRoot(), `${A}/evaluator`],
    ['claude-prompt.md', async () => (await import('@/lib/claude-prompt')).getClaudePromptPath('ws-a1'), `${A}/workspaces/ws-a1/claude-prompt.md`],
    ['the seats folder', async () => (await import('@/lib/handoff-path')).seatsDir('ws-a1'), `${A}/workspaces/ws-a1/seats`],
    ['the transcripts the curator reads', async () => (await import('@/lib/curator-sources')).workspacesRoot(), `${A}/workspaces`],
    ['the codex sessions', async () => (await import('@/lib/path-validation')).CODEX_SESSIONS_DIR, '/agent-home/.codex/sessions'],
    ['the agents\' AWS config', async () => (await import('@/lib/aws-sso-cache')).awsConfigFile(), '/agent-home/.aws/config'],
  ])('%s', async (_name, get, expected) => {
    expect(await get()).toBe(expected);
  });

  it('a workspace transcript is judged in the agent home, a remote copy in the server home', async () => {
    const { isAllowedJsonlPath, isGrokJsonlPath, isCodexJsonlPath } = await import('@/lib/path-validation');
    expect(isGrokJsonlPath(path.join(A, 'workspaces/ws-a1/grok-home/sessions/x/updates.jsonl'))).toBe(true);
    expect(isGrokJsonlPath(path.join(S, 'workspaces/ws-a1/grok-home/sessions/x/updates.jsonl'))).toBe(false);
    expect(isCodexJsonlPath('/agent-home/.codex/sessions/2026/12/04/r.jsonl')).toBe(true);
    expect(isCodexJsonlPath('/srv-home/.codex/sessions/2026/12/04/r.jsonl')).toBe(false);
    expect(isAllowedJsonlPath(path.join(A, 'workspaces/ws-a1/claude-home/projects/p/s.jsonl'))).toBe(true);
    expect(isAllowedJsonlPath(path.join(S, 'workspaces/ws-a1/claude-home/projects/p/s.jsonl'))).toBe(false);
    expect(isAllowedJsonlPath(path.join(S, 'remote-transcripts/host/s.jsonl'))).toBe(true);
    expect(isAllowedJsonlPath(path.join(A, 'remote-transcripts/host/s.jsonl'))).toBe(false);
  });
});

describe('the S10 deny list follows the server home', () => {
  it('refuses the server state, and the whole server home with an agent user', async () => {
    const { deniedJobRoots } = await import('@/lib/job-file-policy');
    // '' is no agent user (a blank value is unset); undefined would read the mocked agentUser().
    expect(deniedJobRoots('')).toContain(S);
    expect(deniedJobRoots('')).not.toContain('/srv-home');
    expect(deniedJobRoots()).toContain('/srv-home');
    expect(deniedJobRoots('mdone')).toContain('/srv-home');
    expect(deniedJobRoots('mdone')).not.toContain('/agent-home');
  });
});

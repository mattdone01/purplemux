import { describe, expect, it } from 'vitest';
import { buildRemoteClaudeCommand, remoteKitPath, remotePromptRelative } from '@/lib/remote-kit';
import { buildRemoteClaudeLaunch } from '@/lib/claude-command';
import { shQuote } from '@/lib/remote-host';
import { claudeInstalledCommand } from '@/lib/remote-resume-runtime';

// ADR-0052: the remote resume line is the kit's own launch line with `--resume <id>`: the remote host's claude
// (the kit's bin first on PATH), its hooks and prompt, and the tab's pins.

const SID = '01a008c1-bb96-71d1-9769-b63ff478fd9f';

describe('the remote resume line', () => {
  it('runs the remote host\'s claude with --resume, the kit\'s settings and prompt, and the pins', () => {
    const line = buildRemoteClaudeCommand({ workspaceId: 'ws-a', model: 'claude-opus-5-5', effort: 'high', skipPermissions: true, resumeSessionId: SID });
    const launch = line.slice(line.indexOf('; ') + 2);
    expect(launch).toBe([
      `PATH=${remoteKitPath('bin')}:"$PATH"`, 'claude', '--resume', SID, '--settings', remoteKitPath('hooks.json'),
      '--append-system-prompt-file', remoteKitPath(remotePromptRelative('ws-a')),
      '--model', 'claude-opus-5-5', '--effort', 'high', '--dangerously-skip-permissions',
    ].join(' '));
    // No path of this host reaches the line: every path is under the remote user's $HOME, none is absolute, and
    // none names this server's data directory.
    expect(line).not.toMatch(/["\s=]\/|\.purplemux\//);
  });

  it('a fresh launch carries no --resume', () => {
    expect(buildRemoteClaudeCommand({ workspaceId: 'ws-a' })).not.toContain('--resume');
  });

  it('refuses a session id that is not a UUID, so nothing else reaches the typed line', async () => {
    for (const bad of ['x; rm -rf ~', `${SID} --x`, '', 'not-a-uuid']) {
      expect(() => buildRemoteClaudeCommand({ workspaceId: 'ws-a', resumeSessionId: bad }), bad).toThrow('Invalid session ID format');
      await expect(buildRemoteClaudeLaunch('ws-a', { resumeSessionId: bad }), bad).rejects.toThrow('Invalid session ID format');
    }
  });

  it('the install probe runs claude\'s lookup in the login shell with the kit\'s bin first', () => {
    expect(claudeInstalledCommand(remoteKitPath('bin'), shQuote)).toBe(
      `"\${SHELL:-/bin/sh}" -l -c ${shQuote(`PATH=${remoteKitPath('bin')}:"$PATH" command -v claude >/dev/null 2>&1`)}`,
    );
  });
});

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const callerPaths = [
  'src/components/features/workspace/pane-container.tsx',
  'src/components/features/mobile/mobile-surface-view.tsx',
];

const between = (source: string, start: string, end: string): string => {
  const startAt = source.indexOf(start);
  return source.slice(startAt, source.indexOf(end, startAt + start.length));
};

describe.each(callerPaths)('%s managed Codex launches', (callerPath) => {
  const source = fs.readFileSync(path.join(ROOT, callerPath), 'utf8');

  it('submits direct launches through the server lifecycle', () => {
    const body = between(source, 'const handleNewCodexSession', 'const handleNewGrokSession');

    expect(body).toContain('prepareCodexLaunch(null)');
    expect(body).toContain('continueCodexBrowserLaunch(intent)');
    expect(body).not.toContain('sendStdin');
    expect(body).not.toContain('markAgentLaunch');
    expect(source.match(/continueCodexBrowserLaunch\(intent\)/g)).toHaveLength(5);
  });

  it('gives the shared launch the live refs, and sends nothing for codex itself', () => {
    const actions = between(source, 'const codexActions = useMemo', ']);');
    for (const line of [
      'pane: readPane,',
      'title: () => lastTitleRef.current,',
      'agentRuns: (tabId) => useTabStore.getState().tabs[tabId]?.agentProcess === true,',
      'send: sendStdin,',
      "pressEnter: (intent) => sendWebPrompt(intent, ''),",
      'submit: submitCodexBrowserLaunch,',
    ]) expect(actions).toContain(line);
    expect(between(source, 'const continueCodexBrowserLaunch', ');\n')).toContain('launchCodex(intent, codexActions)');
    expect(source).not.toContain("'/quit");
    expect(source).not.toContain('intent.command');
  });

  it('awaits non-Codex launch persistence and checks the connected target before terminal input', () => {
    const marker = between(source, 'const markAgentLaunch', 'const showAgentStarting');
    expect(marker).toContain('return fetch(');
    expect(marker).toContain('response.ok');
    expect(marker).toContain("panelType: options?.panelType ?? 'claude-code'");
    const grok = between(source, 'const handleNewGrokSession', 'const handleNewClaudeFromSessionList');
    expect(grok.indexOf('await markAgentLaunch')).toBeLessThan(grok.indexOf('sendStdin('));
    expect(grok).toContain('connectedSessionRef.current !== sessionName');
    // A waiting claude command: claude-launch.test.ts proves the record, then the compare, then the send.
    expect(source).toContain('relaunchWaitingAgent(claudeActions, { record: true })');
  });

  it('keeps no codex launch of its own: the shared list gives it, its failure is shown, and Retry prepares it again', () => {
    const actions = between(source, 'const claudeActions = useMemo', ']);');
    expect(actions).toMatch(/submitCodex: async \(intent\) => \{\s+await submitCodexBrowserLaunch\(intent\)\.catch\(\(\) => toast\.error\(tt?\('codexLaunchFailed'\)\)\);/);
    expect(actions).toMatch(/if \(pending\.codex\) void retryCodex\(pending\.codex, codexActions\)\.catch\(\(\) => toast\.error\(tt?\('codexLaunchFailed'\)\)\);/);
    expect(source).not.toContain('new Map<string, ICodexBrowserLaunchIntent>');
  });

  it('closes the tab whose session ended, and moves on only as sessionEndStep says', () => {
    const body = between(source, 'const handleSessionEnded = ', '}, [');
    expect(body).toContain('sessionEndStep(tabsRef.current, activeTabIdRef.current, sessionName)');
    expect(body).toMatch(/if \(step\.showTabId\) \w+\(paneId, step\.showTabId\);/);
    expect(body).toMatch(/await \w+\(paneId, step\.closeTabId\);/);
    expect(body.match(/activeTabIdRef/g)).toHaveLength(1);
  });
});

describe('the image drop of a terminal', () => {
  it('reads the live pane of the panel', () => {
    const source = fs.readFileSync(path.join(ROOT, callerPaths[0]), 'utf8');
    expect(between(source, '} = useFileDrop({', '});')).toContain('pane: readPane,');
  });
});

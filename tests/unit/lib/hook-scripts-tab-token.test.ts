import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Token scoping: the status hook and the statusline script send the tab's own PMUX_TAB_TOKEN, on fd 3 and never on the
// command line, and read the host token file only when the variable is unset (the old path, kept until S6).

describe('the status scripts send the tab token', () => {
  let dir: string;
  let home: string;
  let bin: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-hook-tab-token-'));
    home = path.join(dir, 'home');
    bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(home, '.purplemux'), { recursive: true });
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(home, '.purplemux', 'port'), '8022');
    // The fake curl keeps its argv and the headers it reads from fd 3.
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh\nprintf '%s\\n' "$@" > '${dir}/argv'\ncat <&3 > '${dir}/headers' 2>/dev/null\ncat > /dev/null\nprintf 204\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\necho pt-ws-A-pane-a-tab-1\n', { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const run = (content: string, args: string[], env: Record<string, string>, stdin = '{}') => {
    const script = path.join(dir, 'script.sh');
    fs.writeFileSync(script, content);
    const r = spawnSync('sh', [script, ...args], { input: stdin, env: { NODE_ENV: 'test', HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env }, encoding: 'utf-8' });
    expect(r.status).toBe(0);
    const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf-8') : '');
    return { argv: read('argv'), headers: read('headers') };
  };

  const hostFile = () => fs.writeFileSync(path.join(home, '.purplemux', 'cli-token'), 'host-file-token');

  it('status-hook.sh prefers PMUX_TAB_TOKEN over the host token file, and keeps it off argv', async () => {
    const { HOOK_SCRIPT_CONTENT } = await import('@/lib/hook-scripts');
    hostFile();
    const { argv, headers } = run(HOOK_SCRIPT_CONTENT, ['prompt-submit'], { PMUX_TAB_TOKEN: 'tab-own-token' });
    expect(argv).toContain('/api/status/hook');
    expect(headers).toContain('x-pmux-token: tab-own-token');
    expect(headers).not.toContain('host-file-token');
    expect(argv).not.toContain('tab-own-token');
  });

  it('status-hook.sh reads the host token file when the variable is unset (the old path)', async () => {
    const { HOOK_SCRIPT_CONTENT } = await import('@/lib/hook-scripts');
    hostFile();
    const { headers } = run(HOOK_SCRIPT_CONTENT, ['prompt-submit'], {});
    expect(headers).toContain('x-pmux-token: host-file-token');
  });

  it('statusline.sh sends PMUX_TAB_TOKEN on fd 3 and the tmux session in the query', async () => {
    const { STATUSLINE_SCRIPT_CONTENT } = await import('@/lib/statusline-script');
    hostFile();
    const { argv, headers } = run(STATUSLINE_SCRIPT_CONTENT, [], { PMUX_TAB_TOKEN: 'tab-own-token' }, '{"session_id":"s"}');
    expect(argv).toContain('http://localhost:8022/api/status/statusline?session=pt-ws-A-pane-a-tab-1');
    expect(argv).toContain('@/dev/fd/3');
    expect(argv).not.toContain('tab-own-token');
    expect(headers.trim()).toBe('x-pmux-token: tab-own-token');
  });

  it('statusline.sh falls back to the host token file, and sends nothing with no token at all', async () => {
    const { STATUSLINE_SCRIPT_CONTENT } = await import('@/lib/statusline-script');
    hostFile();
    expect(run(STATUSLINE_SCRIPT_CONTENT, [], {}).headers.trim()).toBe('x-pmux-token: host-file-token');
    fs.rmSync(path.join(home, '.purplemux', 'cli-token'));
    fs.rmSync(path.join(dir, 'headers'));
    fs.rmSync(path.join(dir, 'argv'));
    expect(run(STATUSLINE_SCRIPT_CONTENT, [], {})).toEqual({ argv: '', headers: '' });
  });

  it('statusline.sh drops a session name with a character outside [A-Za-z0-9_.-]', async () => {
    const { STATUSLINE_SCRIPT_CONTENT } = await import('@/lib/statusline-script');
    fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\necho "pt-a&admin=1"\n', { mode: 0o755 });
    const { argv } = run(STATUSLINE_SCRIPT_CONTENT, [], { PMUX_TAB_TOKEN: 'tab-own-token' });
    expect(argv).toContain('/api/status/statusline?session=\n');
  });
});

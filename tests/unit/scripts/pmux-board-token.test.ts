import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// orchestration/pmux-board.sh (token scoping): the tab's own PMUX_TAB_TOKEN, then PMUX_TOKEN, then the host token
// file (the old path); the token reaches curl on stdin, never on its command line.

const SCRIPT = path.resolve(__dirname, '../../../orchestration/pmux-board.sh');

describe('orchestration/pmux-board.sh', () => {
  let dir: string;
  let home: string;
  let bin: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pmux-board-sh-'));
    home = path.join(dir, 'home');
    bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(home, '.purplemux'), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(home, '.purplemux', 'port'), '8022');
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
printf '%s\\n' "$*" >> '${dir}/argv'
hdr=""
[ "$3" = "@-" ] && hdr=$(cat)
printf '%s | %s\\n' "$4" "$hdr" >> '${dir}/headers'
case "$4" in
  */tabs|*/tabs\\?*) echo '{"tabs":[{"tabId":"tab-1","workspaceId":"ws-a","panelType":"terminal","name":"one"}]}' ;;
  */status*) echo '{"cliState":"idle","alive":true}' ;;
  */result*) echo '{"content":"last line"}' ;;
esac
`, { mode: 0o755 });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const asEnv = (env: Record<string, string | undefined>) => env as NodeJS.ProcessEnv;
  const run = (env: Record<string, string>) => {
    const r = spawnSync('bash', [SCRIPT, '-w', 'ws-a'], {
      env: asEnv({ HOME: home, PATH: `${bin}:/usr/bin:/bin`, ...env }), encoding: 'utf-8',
    });
    const read = (name: string) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf-8') : '');
    return { status: r.status, out: r.stdout, err: r.stderr, argv: read('argv'), headers: read('headers') };
  };

  it('sends PMUX_TAB_TOKEN on stdin for every call, before PMUX_TOKEN and the host file, never on argv', () => {
    fs.writeFileSync(path.join(home, '.purplemux', 'cli-token'), 'host-file-token');
    const r = run({ PMUX_TAB_TOKEN: 'tab-own-token', PMUX_TOKEN: 'workspace-token' });
    expect(r.status).toBe(0);
    expect(r.out).toContain('tab-1');
    expect(r.out).toContain('last line');
    const lines = r.headers.trim().split('\n');
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => l.endsWith('| x-pmux-token: tab-own-token'))).toBe(true);
    expect(r.argv).not.toMatch(/tab-own-token|workspace-token|host-file-token/);
  });

  it('takes PMUX_TOKEN with no tab token, and the host file with neither (the old path)', () => {
    fs.writeFileSync(path.join(home, '.purplemux', 'cli-token'), 'host-file-token');
    expect(run({ PMUX_TOKEN: 'workspace-token' }).headers).toContain('x-pmux-token: workspace-token');
    fs.rmSync(path.join(dir, 'headers'));
    expect(run({}).headers).toContain('x-pmux-token: host-file-token');
  });

  it('exits 3 and calls nothing with no token at all', () => {
    const r = run({});
    expect(r.status).toBe(3);
    expect(r.err).toContain('run it inside a purplemux tab');
    expect(r.argv).toBe('');
  });
});

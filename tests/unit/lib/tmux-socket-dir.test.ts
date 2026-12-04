import os from 'os';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { agentTmuxSocketDir, ownTmuxSocketDir } from '@/lib/tmux-socket-dir';
import { deniedJobRoots } from '@/lib/job-file-policy';
import { localTmuxSocketPath } from '@/lib/tmux';

// later_S8a4_notes item (2): in service-user mode the agents' tmux runs as the agents' uid, through the runner, which
// refuses a non-empty TMUX_TMPDIR (S8a-4). Its socket folder is /tmp/tmux-<agent uid>, never one built from the
// server's own uid or TMUX_TMPDIR.

describe('agentTmuxSocketDir', () => {
  it('in service-user mode is /tmp/tmux-<agent uid>, whatever TMUX_TMPDIR the server has', () => {
    expect(agentTmuxSocketDir({ PMUX_AGENT_UID: '2001', TMUX_TMPDIR: '/srv/tmux' }, 998)).toBe('/tmp/tmux-2001');
    expect(agentTmuxSocketDir({ PMUX_AGENT_UID: ' 2001 ' }, 998)).toBe('/tmp/tmux-2001');
  });

  it('with no usable agent uid is the server\'s own folder: its TMUX_TMPDIR, else /tmp, and its own uid', () => {
    expect(agentTmuxSocketDir({}, 1000)).toBe('/tmp/tmux-1000');
    expect(agentTmuxSocketDir({ TMUX_TMPDIR: '' }, 1000)).toBe('/tmp/tmux-1000');
    expect(agentTmuxSocketDir({ TMUX_TMPDIR: '/srv/tmux' }, 1000)).toBe('/srv/tmux/tmux-1000');
    // The runner gate's refusals: not a uid, the server's own uid.
    expect(agentTmuxSocketDir({ PMUX_AGENT_UID: 'abc', TMUX_TMPDIR: '/srv/tmux' }, 1000)).toBe('/srv/tmux/tmux-1000');
    expect(agentTmuxSocketDir({ PMUX_AGENT_UID: '1000', TMUX_TMPDIR: '/srv/tmux' }, 1000)).toBe('/srv/tmux/tmux-1000');
    expect(agentTmuxSocketDir({ PMUX_AGENT_UID: '' }, 1000)).toBe('/tmp/tmux-1000');
  });

  it('ownTmuxSocketDir is always the server\'s own folder', () => {
    expect(ownTmuxSocketDir({ PMUX_AGENT_UID: '2001', TMUX_TMPDIR: '/srv/tmux' }, 998)).toBe('/srv/tmux/tmux-998');
    expect(ownTmuxSocketDir({}, 998)).toBe('/tmp/tmux-998');
  });
});

describe('the sites that name the agents\' tmux socket folder', () => {
  afterEach(() => vi.unstubAllEnvs());
  const own = os.userInfo().uid;
  const agent = own + 1;

  it('the local socket fallback (tmux.ts) names the agents\' folder in service-user mode', () => {
    vi.stubEnv('TMUX_TMPDIR', '/srv/tmux');
    vi.stubEnv('PMUX_AGENT_UID', String(agent));
    expect(localTmuxSocketPath()).toBe(`/tmp/tmux-${agent}/purple`);
    vi.stubEnv('PMUX_AGENT_UID', '');
    expect(localTmuxSocketPath()).toBe(`/srv/tmux/tmux-${own}/purple`);
  });

  it('a job file may not be in the agents\' tmux folder, nor in the server\'s own (service-user mode)', () => {
    vi.stubEnv('TMUX_TMPDIR', '/srv/tmux');
    vi.stubEnv('PMUX_AGENT_UID', String(agent));
    const roots = deniedJobRoots('agentuser');
    expect(roots).toContain(`/tmp/tmux-${agent}`);
    expect(roots).toContain(`/srv/tmux/tmux-${own}`);
  });

  it('single-user mode denies the server\'s own tmux folder once, as before', () => {
    vi.stubEnv('TMUX_TMPDIR', '/srv/tmux');
    vi.stubEnv('PMUX_AGENT_UID', '');
    const roots = deniedJobRoots('');
    expect(roots.filter((root) => root.includes('tmux-'))).toEqual([`/srv/tmux/tmux-${own}`]);
  });
});

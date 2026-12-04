import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHomeError, agentHome, agentStateDir, homeInPasswd, resolveAgentHome, serverHome, serverStateDir } from '@/lib/homes';
import { serverStateDir as confineServerStateDir } from '@/lib/confine';

const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  '# a comment line',
  'short:x:7',
  'mdone:x:1000:1000:M:/home/mdone:/bin/bash',
  'purplemux:x:998:998::/var/lib/purplemux:/usr/sbin/nologin',
  'rel:x:1001:1001::home/rel:/bin/sh',
  'dots:x:1002:1002::/home/../etc:/bin/sh',
  'slash:x:1003:1003::/home/slash/:/bin/sh',
  'top:x:1004:1004::/:/bin/sh',
  'empty:x:1005:1005:::/bin/sh',
].join('\n');

describe('homeInPasswd', () => {
  it('finds a home by name and by uid', () => {
    expect(homeInPasswd('mdone', PASSWD)).toBe('/home/mdone');
    expect(homeInPasswd('1000', PASSWD)).toBe('/home/mdone');
    expect(homeInPasswd('0', PASSWD)).toBe('/root');
  });

  it('is null for a user no line names, and for a uid given as a name', () => {
    expect(homeInPasswd('nobody-here', PASSWD)).toBeNull();
    expect(homeInPasswd('7', PASSWD)).toBeNull();
    expect(homeInPasswd('x', PASSWD)).toBeNull();
  });

  it.each(['rel', 'dots', 'slash', 'top', 'empty'])('refuses the home of %s: not a normalized absolute path, or /', (user) => {
    expect(homeInPasswd(user, PASSWD)).toBeNull();
  });
});

describe('resolveAgentHome', () => {
  it('is the agent user\'s home', () => {
    expect(resolveAgentHome('mdone', '/var/lib/purplemux', PASSWD)).toBe('/home/mdone');
  });

  it('fails closed when the user has no home here', () => {
    expect(() => resolveAgentHome('ghost', '/var/lib/purplemux', PASSWD)).toThrow(AgentHomeError);
    expect(() => resolveAgentHome('ghost', '/var/lib/purplemux', PASSWD)).toThrow(/PMUX_AGENT_USER=ghost/);
  });

  it('fails closed when the agent home is the server\'s own home', () => {
    expect(() => resolveAgentHome('purplemux', '/var/lib/purplemux', PASSWD)).toThrow(/the server's own home/);
    expect(() => resolveAgentHome('mdone', '/home/mdone', PASSWD)).toThrow(AgentHomeError);
  });
});

describe('serverHome and agentHome', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('are one home, os.homedir(), with PMUX_AGENT_USER unset', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    vi.spyOn(os, 'homedir').mockReturnValue('/tmp/one-home');
    expect(serverHome()).toBe('/tmp/one-home');
    expect(agentHome()).toBe('/tmp/one-home');
    expect(serverStateDir()).toBe(path.join('/tmp/one-home', '.purplemux'));
    expect(agentStateDir()).toBe(path.join('/tmp/one-home', '.purplemux'));
  });

  it('follow os.homedir() at each call', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    const home = vi.spyOn(os, 'homedir').mockReturnValue('/tmp/a');
    expect(serverStateDir()).toBe('/tmp/a/.purplemux');
    home.mockReturnValue('/tmp/b');
    expect(serverStateDir()).toBe('/tmp/b/.purplemux');
    expect(agentStateDir()).toBe('/tmp/b/.purplemux');
  });

  it('split under PMUX_AGENT_USER: the agent home comes from /etc/passwd', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/var/lib/purplemux-test');
    vi.stubEnv('PMUX_AGENT_USER', 'root');
    expect(serverHome()).toBe('/var/lib/purplemux-test');
    expect(agentHome()).toBe('/root');
    expect(agentStateDir()).toBe('/root/.purplemux');
    expect(serverStateDir()).toBe('/var/lib/purplemux-test/.purplemux');
    vi.stubEnv('PMUX_AGENT_USER', ' 0 ');
    expect(agentHome()).toBe('/root');
  });

  it('fail closed under PMUX_AGENT_USER when the user is unknown or shares the server home', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('/root');
    vi.stubEnv('PMUX_AGENT_USER', 'root');
    expect(() => agentHome()).toThrow(AgentHomeError);
    vi.stubEnv('PMUX_AGENT_USER', 'no-such-user-s5e');
    expect(() => agentStateDir()).toThrow(/no-such-user-s5e/);
  });

  it('confine keeps serverStateDir as the same function', () => {
    expect(confineServerStateDir).toBe(serverStateDir);
  });
});

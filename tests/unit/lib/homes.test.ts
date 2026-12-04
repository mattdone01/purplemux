import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentHomeError, agentHome, agentUser, homeInPasswd, isInsideOrSame, resolveAgentHome, serverHome, serverStateDir } from '@/lib/homes';
import { deniedJobRoots, agentUid } from '@/lib/job-file-policy';
import { serviceUserMode } from '@/lib/service-user-mode';
import { serverStateDir as confineServerStateDir } from '@/lib/confine';
import { readRuleError } from '@/lib/agent-side/tail-grammar';

const PASSWD = [
  'root:x:0:0:root:/root:/bin/bash',
  '# a comment line',
  'short:x:7',
  'pmuxagent:x:1000:1000:M:/home/pmuxagent:/bin/bash',
  'purplemux:x:998:998::/var/lib/purplemux:/usr/sbin/nologin',
  'rel:x:1001:1001::home/rel:/bin/sh',
  'dots:x:1002:1002::/home/../etc:/bin/sh',
  'slash:x:1003:1003::/home/slash/:/bin/sh',
  'top:x:1004:1004::/:/bin/sh',
  'empty:x:1005:1005:::/bin/sh',
].join('\n');

describe('homeInPasswd', () => {
  it('finds a home by name and by uid', () => {
    expect(homeInPasswd('pmuxagent', PASSWD)).toBe('/home/pmuxagent');
    expect(homeInPasswd('1000', PASSWD)).toBe('/home/pmuxagent');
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
    expect(resolveAgentHome('pmuxagent', '/var/lib/purplemux', PASSWD)).toBe('/home/pmuxagent');
  });

  it('fails closed when the user has no home here', () => {
    expect(() => resolveAgentHome('ghost', '/var/lib/purplemux', PASSWD)).toThrow(AgentHomeError);
    expect(() => resolveAgentHome('ghost', '/var/lib/purplemux', PASSWD)).toThrow(/PMUX_AGENT_USER=ghost/);
  });

  it('fails closed when the agent home is the server\'s own home, in neutral words', () => {
    expect(() => resolveAgentHome('purplemux', '/var/lib/purplemux', PASSWD)).toThrow(/the agent home must differ from the server home/);
    expect(() => resolveAgentHome('pmuxagent', '/home/pmuxagent', PASSWD)).toThrow(AgentHomeError);
  });

  it('fails closed when either home is inside the other (S5e r1 F4)', () => {
    const nested = 'a:x:1000:1000::/var/lib/purplemux/agents:/bin/sh\nb:x:1001:1001::/home/b:/bin/sh\nc:x:1002:1002::/home/bc:/bin/sh\n';
    expect(() => resolveAgentHome('a', '/var/lib/purplemux', nested)).toThrow(AgentHomeError);
    expect(() => resolveAgentHome('b', '/home/b/srv', nested)).toThrow(AgentHomeError);
    // By whole path parts: /home/bc is not inside /home/b.
    expect(resolveAgentHome('c', '/home/b', nested)).toBe('/home/bc');
  });

  it('compares the real paths: a link that makes the homes one is refused', () => {
    const real = (p: string) => (p === '/home/linked' ? '/var/lib/purplemux' : p);
    const linked = 'l:x:1000:1000::/home/linked:/bin/sh\n';
    expect(() => resolveAgentHome('l', '/var/lib/purplemux', linked, real)).toThrow(AgentHomeError);
    expect(resolveAgentHome('l', '/var/lib/purplemux', linked)).toBe('/home/linked');
  });
});

describe('isInsideOrSame', () => {
  it('is true for the folder and below it, by whole parts', () => {
    expect(isInsideOrSame('/a/b', '/a/b')).toBe(true);
    expect(isInsideOrSame('/a/b', '/a/b/c')).toBe(true);
    expect(isInsideOrSame('/a/b', '/a/bc')).toBe(false);
    expect(isInsideOrSame('/a/b/', '/a/b/c')).toBe(true);
    expect(isInsideOrSame('/', '/a')).toBe(true);
  });
});

describe('one reader of PMUX_AGENT_USER (S5e r1 F6)', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('trims the value; a blank value is unset in every reader', async () => {
    expect(agentUser({ PMUX_AGENT_USER: ' pmuxagent ' })).toBe('pmuxagent');
    for (const blank of ['', '   ']) {
      vi.stubEnv('PMUX_AGENT_USER', blank);
      expect(agentUser()).toBeUndefined();
      expect(serviceUserMode()).toBe(false);
      expect(deniedJobRoots()).not.toContain(serverHome());
      expect(await agentUid()).toBeUndefined();
      expect(deniedJobRoots(blank)).not.toContain(serverHome());
      expect(await agentUid(blank)).toBeUndefined();
    }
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
  });

  it('is normalized, so a read rule that names it passes the tail grammar (S5c-4)', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    vi.spyOn(os, 'homedir').mockReturnValue('/tmp/one-home/./');
    expect(serverHome()).toBe('/tmp/one-home');
    expect(readRuleError({ root: serverStateDir(), denied: [serverHome()], allowed: [agentHome()] })).toBeNull();
    expect(readRuleError({ root: '/tmp/one-home', denied: ['/tmp/one-home/./'] })).toBe('bad rule denied');
  });

  it('follow os.homedir() at each call', () => {
    vi.stubEnv('PMUX_AGENT_USER', '');
    const home = vi.spyOn(os, 'homedir').mockReturnValue('/tmp/a');
    expect(serverStateDir()).toBe('/tmp/a/.purplemux');
    home.mockReturnValue('/tmp/b');
    expect(serverStateDir()).toBe('/tmp/b/.purplemux');
    expect(agentHome()).toBe('/tmp/b');
  });

  /** The host's /etc/passwd is never read here (S5e r1 F7): every read gets this text. */
  const stubPasswd = (text: string) => {
    const real = fs.readFileSync;
    return vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) =>
      file === '/etc/passwd' ? text : (real as (...a: unknown[]) => unknown)(file, ...rest)) as typeof fs.readFileSync);
  };

  it('split under PMUX_AGENT_USER: the agent home comes from /etc/passwd', () => {
    const read = stubPasswd(PASSWD);
    vi.spyOn(os, 'homedir').mockReturnValue('/var/lib/purplemux-test');
    vi.stubEnv('PMUX_AGENT_USER', 'pmuxagent');
    expect(serverHome()).toBe('/var/lib/purplemux-test');
    expect(agentHome()).toBe('/home/pmuxagent');
    expect(serverStateDir()).toBe('/var/lib/purplemux-test/.purplemux');
    vi.stubEnv('PMUX_AGENT_USER', ' 1000 ');
    expect(agentHome()).toBe('/home/pmuxagent');
    expect(read).toHaveBeenCalledWith('/etc/passwd', 'utf-8');
  });

  it('fail closed under PMUX_AGENT_USER when the user is unknown or shares the server home', () => {
    stubPasswd(PASSWD);
    vi.spyOn(os, 'homedir').mockReturnValue('/var/lib/purplemux');
    vi.stubEnv('PMUX_AGENT_USER', 'purplemux');
    expect(() => agentHome()).toThrow(AgentHomeError);
    vi.stubEnv('PMUX_AGENT_USER', 'no-such-user-s5e');
    expect(() => agentHome()).toThrow(/no-such-user-s5e/);
  });

  it('fails closed when /etc/passwd cannot be read', () => {
    vi.spyOn(fs, 'readFileSync').mockImplementation(() => {
      throw Object.assign(new Error('denied'), { code: 'EACCES' });
    });
    vi.spyOn(os, 'homedir').mockReturnValue('/var/lib/purplemux-read');
    vi.stubEnv('PMUX_AGENT_USER', 'pmuxagent');
    expect(() => agentHome()).toThrow(/EACCES/);
  });

  it('confine keeps serverStateDir as the same function', () => {
    expect(confineServerStateDir).toBe(serverStateDir);
  });
});

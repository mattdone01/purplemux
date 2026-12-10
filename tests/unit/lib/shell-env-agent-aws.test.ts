import { spawnSync } from 'child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The agent AWS keys: a pane takes AWS_CONFIG_FILE, AWS_SHARED_CREDENTIALS_FILE and AWS_EC2_METADATA_DISABLED from the
// server's own env, so a pane that names no AWS profile cannot reach a person's [default]. Only a key the server sets
// is passed; no other AWS key is; the tab's env cannot override them; a service-user pane takes none.

const SERVER_ENV = vi.hoisted((): Record<string, string | undefined> => ({}));
vi.mock('@/lib/pristine-env', () => ({ PRISTINE_ENV: SERVER_ENV }));
vi.mock('@/lib/homes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/homes')>()),
  agentHome: () => '/home/agent',
}));

const { buildShellLaunchCommand, buildRemoteShellLaunchCommand, buildRemoteLoginShellCommand } = await import('@/lib/shell-env');

const AGENT = {
  AWS_CONFIG_FILE: '/srv/agent-aws/config',
  AWS_SHARED_CREDENTIALS_FILE: '/dev/null',
  AWS_EC2_METADATA_DISABLED: 'true',
};
const EXTRA = { PMUX_TAB_ID: 'tab-A', PMUX_WORKSPACE_ID: 'ws-a' };
const ENV_FILE = '/home/u/.purplemux/tab-env/pt-ws-a-p-tab-A';

/** Every builder a pane or a remote command starts through, in single-user mode. */
const builders: [string, () => string][] = [
  ['local', () => buildShellLaunchCommand(EXTRA)],
  ['local with an env file', () => buildShellLaunchCommand(EXTRA, ENV_FILE)],
  ['remote', () => buildRemoteShellLaunchCommand(EXTRA)],
  ['remote with an env file', () => buildRemoteShellLaunchCommand(EXTRA, '"$HOME/.purplemux/tab-env/x"')],
  ['remote login command', () => buildRemoteLoginShellCommand('true')],
];

/** `KEY='value'` pairs of the AWS keys a command names. */
const awsOf = (command: string): Record<string, string> =>
  Object.fromEntries([...command.matchAll(/\b(AWS_[A-Z0-9_]+)='([^']*)'/g)].map((m) => [m[1], m[2]]));

beforeEach(() => {
  for (const key of Object.keys(SERVER_ENV)) delete SERVER_ENV[key];
  Object.assign(SERVER_ENV, { HOME: '/home/u', SHELL: '/bin/bash', PATH: '/usr/bin:/bin' });
  vi.stubEnv('PMUX_AGENT_USER', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('a pane takes the server\'s agent AWS keys', () => {
  it.each(builders)('%s: names all three when the server sets them', (_name, build) => {
    Object.assign(SERVER_ENV, AGENT);
    expect(awsOf(build())).toEqual(AGENT);
  });

  it.each(builders)('%s: names none when the server sets none, and an empty value is no value', (_name, build) => {
    expect(build()).not.toContain('AWS_');
    Object.assign(SERVER_ENV, { AWS_CONFIG_FILE: '', AWS_SHARED_CREDENTIALS_FILE: '', AWS_EC2_METADATA_DISABLED: '' });
    expect(build()).not.toContain('AWS_');
  });

  it.each(builders)('%s: passes no other AWS key, a profile or a credential', (_name, build) => {
    Object.assign(SERVER_ENV, AGENT, {
      AWS_PROFILE: 'owner-sso', AWS_DEFAULT_PROFILE: 'owner-sso', AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE', AWS_SESSION_TOKEN: 'x',
    });
    expect(Object.keys(awsOf(build())).sort()).toEqual(Object.keys(AGENT).sort());
  });

  it('the tab\'s env cannot point a pane at another config', () => {
    Object.assign(SERVER_ENV, AGENT);
    const tab = { ...EXTRA, AWS_CONFIG_FILE: '/home/u/.aws/config', AWS_SHARED_CREDENTIALS_FILE: '/home/u/x' };
    expect(awsOf(buildShellLaunchCommand(tab))).toEqual(AGENT);
    expect(awsOf(buildRemoteShellLaunchCommand(tab))).toEqual(AGENT);
  });

  it('a service-user pane takes none: no value of the server\'s env reaches it', () => {
    vi.stubEnv('PMUX_AGENT_USER', 'agent');
    Object.assign(SERVER_ENV, AGENT);
    expect(buildShellLaunchCommand(EXTRA, ENV_FILE)).not.toContain('AWS_');
  });

  it('the pane\'s shell gets them: the local command run through sh', () => {
    Object.assign(SERVER_ENV, AGENT);
    const command = buildShellLaunchCommand({}).replace(`'/bin/bash' -l`, '/usr/bin/env');
    const tmuxSide: NodeJS.ProcessEnv = { PATH: '/usr/bin:/bin', NODE_ENV: 'test' };
    const run = spawnSync('/bin/sh', ['-c', command], { encoding: 'utf-8', env: tmuxSide });
    const lines = run.stdout.split('\n');
    for (const [key, value] of Object.entries(AGENT)) expect(lines).toContain(`${key}=${value}`);
    expect(lines.filter((line) => line.startsWith('AWS_')).length).toBe(3);
  });
});

describe('the server\'s own AWS config read stays the home path', () => {
  // The keys a pane takes name a config the server must not read: its sign-in state comes from the home config only.
  it('awsConfigFile() ignores AWS_CONFIG_FILE in the server env and the pristine env', async () => {
    Object.assign(SERVER_ENV, AGENT);
    vi.stubEnv('AWS_CONFIG_FILE', AGENT.AWS_CONFIG_FILE);
    const { awsConfigFile } = await import('@/lib/aws-sso-cache');
    expect(awsConfigFile()).toBe('/home/agent/.aws/config');
  });
});

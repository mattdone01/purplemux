import { AGENT_HOME_CWD, agentSide, isAgentSideDown, readAgentProc } from '@/lib/agent-side';
import { noteLocalTmuxMissing, unanswered, unansweredFor } from '@/lib/unanswered-side';
import { execFile as execFileCb } from '@/lib/child-process';
import fs from 'fs/promises';
import { promisify } from 'util';
import os from 'os';
import path from 'path';
import { nanoid } from 'nanoid';
import { PRISTINE_ENV } from '@/lib/pristine-env';
import { buildRemoteShellLaunchCommand, buildShellLaunchCommand } from '@/lib/shell-env';
import { splitPaneEnv, writeLocalTabEnvFile } from '@/lib/local-tab-env';
import { ensureWorkspaceGrokHome } from '@/lib/grok-home';
import { writeGrokHookFile } from '@/lib/providers/grok/hook-config';
import { GROK_HOOK_SCRIPT_PATH } from '@/lib/providers/grok/paths';
import { ensureWorkspaceClaudeHome, workspaceDirectories, workspaceIdFromSessionName } from '@/lib/workspace-home';
import { nearestWorkspaceDirectory } from '@/lib/workspace-trust';
import { getWorkspaceToken } from '@/lib/workspace-token';
import { serviceUserMode } from '@/lib/service-user-mode';
import { agentTmuxSocketDir } from '@/lib/tmux-socket-dir';
import { agentHome } from '@/lib/homes';
import { ensureTabToken, type ITabIdentity } from '@/lib/tab-token';
import { createLogger } from '@/lib/logger';
import {
  DEFAULT_TERMINAL_COLS,
  DEFAULT_TERMINAL_ROWS,
  MIN_USABLE_COLS,
  MIN_USABLE_ROWS,
} from '@/lib/terminal-size';
import { isLinux } from '@/lib/platform';
import { TMUX_SOCKET } from '@/lib/tmux-socket';
import { getProcessArgs, readChildPids, type TStrictRuntimeObservation } from '@/lib/process-utils';
import { PASTE_END, PASTE_START, TYPED_CHUNK_GAP_MS, planTypedInput } from '@/lib/typed-input';
import { defaultReaperDeps, REAP_UNREAD_LOG, reapTabForClose, type IReapResult } from '@/lib/tab-reaper';
import { appendCoordinationAudit } from '@/lib/coordination-audit';
import {
  earliestStart, markSessionStartsBoot, recordedSessionStart, recordSessionStarts, SESSION_CREATED_SLACK_MS, sessionStartsSince,
  tabStartBound, ticksOfWallMs, type ISessionLiveStarts,
} from '@/lib/tab-start-bound';
import { hostBootMs } from '@/lib/lock';
import { defaultOrphanScanDeps, liveTmuxProcesses, type IOrphanHostFacts, type IPaneRoot, type TLocalTreeRead } from '@/lib/tab-orphans';
import {
  REMOTE_SESSION_EXISTS_EXIT,
  RemoteHostError,
  describeRemoteFailure,
  isSshFailure,
  isTmuxAbsence,
  isTmuxServerExit,
  remoteKillIfTagged,
  parseRemoteReap,
  reapCommand,
  readRemoteHosts,
  remoteTmuxCommand,
  REMOTE_PROVIDER_SCRIPT,
  REMOTE_CAPTURE_SCRIPT,
  parseRemoteCaptures,
  REMOTE_REAP_SCRIPT,
  REMOTE_ORPHAN_REAP_SCRIPT,
  REMOTE_ORPHAN_SCAN_SCRIPT,
  orphanReapCommand,
  orphanScanCommand,
  parseRemoteOrphanReap,
  parseRemoteOrphanScan,
  type IRemoteOrphanReap,
  parseRemoteProviderObservation,
  remoteSocketName,
  resolveCallbackUrl,
  shQuote,
  runSsh,
} from '@/lib/remote-host';
import { remoteBudget, remoteTimeoutMs } from '@/lib/remote-timeouts';
import {
  REMOTE_KIT_BROKEN_EXIT,
  REMOTE_CWD_FALLBACK_NOTE,
  REMOTE_CWD_MISSING_EXIT,
  RemoteCwdMissingError,
  RemoteKitBrokenError,
  buildRemoteCreateScript,
  buildRemoteKitProbeScript,
  buildRemoteConfigScript,
  buildRemotePromptScript,
  readRemoteCliModules,
  remoteKitFiles,
  remoteKitPath,
  remoteKitProbeFailureLine,
  remoteTabEnvFile,
  remoteTabEnvRelative,
  type IRemoteTrustTarget,
} from '@/lib/remote-kit';
import { knownRemoteHosts, remoteHostsInUse, sessionHostOf } from '@/lib/session-host';

const log = createLogger('terminal');

const execFile = promisify(execFileCb);

const TMUX_CONFIG_PATH = path.join(process.env.__PMUX_APP_DIR_UNPACKED || process.env.__PMUX_APP_DIR || process.cwd(), 'src', 'config', 'tmux.conf');
const CLI_BIN_DIR = path.join(process.env.__PMUX_APP_DIR_UNPACKED || process.env.__PMUX_APP_DIR || process.cwd(), 'bin');
const CMD_TIMEOUT = 5000;
/** A remote close waits out the reap script's 3 s grace and settle on top of the ssh round trip. */
const REMOTE_REAP_TIMEOUT = 20_000;

/**
 * One tmux call for a session, wherever it runs (ADR-0022): the local `purple`
 * socket, or `ssh <host> tmux -L pmux-<origin>` with the same arguments.
 */
const runTmux = async (sessionName: string, args: string[]): Promise<{ stdout: string; stderr: string }> => {
  const host = await sessionHostOf(sessionName);
  if (host) return runSsh(host, remoteTmuxCommand(args), { timeoutMs: CMD_TIMEOUT });
  return execFile('tmux', ['-L', TMUX_SOCKET, ...args], { timeout: CMD_TIMEOUT });
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** How often `askLocalTmux` asks again when the tmux server ended during the call, and the wait before each. */
export const TMUX_ASK_AGAIN = 3;
export const TMUX_ASK_AGAIN_MS = 50;

/**
 * One read of this host's tmux: its output, or why there is none. One rule for every side (later_local_presence_unknown):
 * only tmux's own word is `absent` (no such session, no server). A timeout, a full runner, no agent side, a socket folder
 * that refuses, or a tmux that does not start is `unknown`. A server that ended during the call is asked again, because
 * the next call tells; when that stays the answer, it is `unknown`.
 */
const askLocalTmux = async (args: string[]): Promise<{ stdout: string } | 'absent' | 'unknown'> => {
  for (let asked = 0; ; asked++) {
    try {
      const { stdout } = await execFile('tmux', ['-L', TMUX_SOCKET, ...args], { timeout: CMD_TIMEOUT });
      noteLocalTmuxMissing(false);
      return { stdout };
    } catch (err) {
      noteLocalTmuxMissing((err as { code?: unknown }).code === 'ENOENT');
      if (isTmuxAbsence(err)) return 'absent';
      if (!isTmuxServerExit(err) || asked >= TMUX_ASK_AGAIN) return 'unknown';
    }
    await sleep(TMUX_ASK_AGAIN_MS);
  }
};

/**
 * A list read: tmux lists at least one session or pane whenever its server runs (the server ends with its last session),
 * so an exit 0 with nothing on stdout is no list. A client ended by an outside SIGTERM exits so (#202 r1 (3)).
 */
const askLocalTmuxList = async (args: string[]): Promise<{ stdout: string } | 'absent' | 'unknown'> => {
  const read = await askLocalTmux(args);
  return typeof read !== 'string' && read.stdout.trim() === '' ? 'unknown' : read;
};

const localPresence = async (target: string): Promise<TSessionPresence> => {
  const read = await askLocalTmux(['has-session', '-t', target]);
  return typeof read === 'string' ? read : 'present';
};

/**
 * This server's `pt-` sessions, or null when the list is unknown (`askLocalTmux`). tmux's own "no server" is an empty
 * list. A caller that would create, adopt, revoke or close on the list does nothing on null.
 */
export const listSessions = async (): Promise<string[] | null> => {
  const read = await askLocalTmuxList(['ls', '-F', '#{session_name}']);
  if (read === 'unknown') return null;
  if (read === 'absent') return [];
  return read.stdout
    .trim()
    .split('\n')
    .map((line) => line.trim())
    .filter((name) => name.startsWith('pt-'));
};

/**
 * The workspace token reaches a pane only where the pane gets no tab token (no identity, or the mint failed), so such
 * a pane keeps its workspace scope; a pane with its tab token needs none. In service-user mode no pane gets one.
 *
 * The token is minted for every pane all the same, as before token scoping: a shell outside a tab (`-w WS`) and the
 * acceptance gate read it from `workspace-tokens.json` for a workspace mutation, which the admin token may not make.
 */
export const paneWorkspaceToken = (wsId: string, tab: Record<string, string>): Record<string, string> => {
  const token = getWorkspaceToken(wsId);
  return tab.PMUX_TAB_TOKEN || serviceUserMode() ? {} : { PMUX_TOKEN: token };
};

/**
 * Per-workspace environment for a pane's login shell.
 *
 * CLAUDE_CONFIG_DIR and GROK_HOME give the workspace its own session store per
 * agent, so two workspaces launched from the same directory no longer share
 * conversation history or resume lists. PMUX_TAB_TOKEN names the tab and confines
 * the CLI in this pane to its own workspace; PMUX_TOKEN only stands in for it
 * when the pane gets no tab token (`paneWorkspaceToken`).
 *
 * The grok hook file is written here as well as at boot: a workspace created
 * after the server started has no home yet, and a pane that launched without
 * hooks would report no work state at all.
 */
const workspaceEnv = async (sessionName: string, identity?: ITabIdentity, cwd?: string): Promise<Record<string, string>> => {
  const wsId = workspaceIdFromSessionName(sessionName);
  if (!wsId) return {};
  try {
    const [claudeHome, grokHome] = await Promise.all([
      ensureWorkspaceClaudeHome(wsId, cwd),
      ensureWorkspaceGrokHome(wsId),
    ]);
    await writeGrokHookFile(grokHome, GROK_HOOK_SCRIPT_PATH).catch((err) => {
      log.warn(`grok hook install for ${wsId} failed: ${err instanceof Error ? err.message : err}`);
    });
    const tab = await tabEnv(sessionName, identity);
    return {
      CLAUDE_CONFIG_DIR: claudeHome,
      GROK_HOME: grokHome,
      ...paneWorkspaceToken(wsId, tab),
      ...tab,
    };
  } catch (err) {
    // A pane that starts without isolation is far better than a pane that does
    // not start, but this must be visible — it is a silent loss of a guarantee.
    log.error(`workspace env for ${wsId} failed, launching unscoped: ${err instanceof Error ? err.message : err}`);
    return {};
  }
};

/**
 * The tab's own identity (ADR-0010). The caller names the tab because every
 * caller creates the session BEFORE the tab reaches the layout, so the layout
 * cannot answer yet. A failure here costs the tab its verified identity, not
 * its workspace scope: the pane gets `PMUX_TOKEN` in its place (`paneWorkspaceToken`).
 */
const tabEnv = async (sessionName: string, identity?: ITabIdentity): Promise<Record<string, string>> => {
  if (!identity) return {};
  try {
    return {
      PMUX_TAB_TOKEN: await ensureTabToken(identity, sessionName),
      PMUX_TAB_ID: identity.tabId,
      PMUX_WORKSPACE_ID: identity.workspaceId,
    };
  } catch (err) {
    log.error(`tab token for ${identity.tabId} failed, launching without tab identity: ${err instanceof Error ? err.message : err}`);
    return {};
  }
};

/**
 * What a remote create pre-trusts (D14, ruling R-05), or null for nothing. Compared here as plain paths only to pick
 * the workspace directory and to match the named cwd; the seed receives the cwd unresolved, as tmux does, and
 * resolves symlinks and checks the containment on the host.
 *
 * - The cwd inside a workspace directory: the D14 seed with that directory.
 * - The cwd the creator named (`trustCwd`, set once at create from `tab create --cwd`, vel-PMX-FU): `--named` with
 *   every workspace directory, so D14 is tried first and the named rule (the cwd only) applies outside them.
 *
 * A failed read of the workspace costs the D14 half, never the launch and never the named half.
 */
export const remoteTrustTarget = async (
  name: string,
  identity: ITabIdentity | undefined,
  cwd: string | undefined,
  trustCwd?: string,
): Promise<IRemoteTrustTarget | null> => {
  if (!cwd || !path.posix.isAbsolute(cwd)) return null;
  const resolved = path.posix.resolve(cwd);
  const named = !!trustCwd && path.posix.isAbsolute(trustCwd) && path.posix.resolve(trustCwd) === resolved;
  const wsId = identity?.workspaceId ?? workspaceIdFromSessionName(name);
  let directories: string[] = [];
  if (wsId) {
    try {
      directories = (await workspaceDirectories(wsId)).filter((dir) => path.posix.isAbsolute(dir)).map((dir) => path.posix.resolve(dir));
    } catch (err) {
      log.warn(`remote pre-trust for ${name}: workspace directories unreadable${named ? '; the named cwd only' : '; skipped'}: ${err instanceof Error ? err.message : err}`);
    }
  }
  const workspaceDirectory = nearestWorkspaceDirectory(resolved, directories);
  // The seed gets the cwd exactly as tmux does and resolves it with realpath on the host (review r2 CONFIRM): a lexical
  // resolve here turns "<link>/.." into the link's parent, a directory the pane never runs in.
  if (named) return { cwd, workspaceDirectories: workspaceDirectory ? [workspaceDirectory] : directories, named: true };
  return workspaceDirectory ? { cwd, workspaceDirectories: [workspaceDirectory], named: false } : null;
};

const kitBroken = (host: string, line: string): RemoteKitBrokenError => {
  const err = new RemoteKitBrokenError(host, line);
  log.error(err.message);
  return err;
};

const kitProbeFailure = (host: string, err: unknown): RemoteKitBrokenError =>
  kitBroken(host, remoteKitProbeFailureLine(String((err as { stderr?: unknown }).stderr ?? '')));

/**
 * This server's CLI for a remote kit: `bin/cli.js` and every module it requires (story 36). One that cannot be read
 * refuses the create before anything reaches the host (story 12 AC 3), naming the module.
 */
const readRemoteKitCli = async (host: string): Promise<Record<string, string>> => {
  let unreadable: string | null = null;
  const cli = await readRemoteCliModules((file) => fs.readFile(path.join(CLI_BIN_DIR, file), 'utf-8').catch((err: unknown) => {
    unreadable ??= `bin/${file}: ${(err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err))}`;
    throw err;
  }));
  if (cli === null) throw kitBroken(host, `this server could not read its CLI to ship it: ${unreadable ?? 'bin/cli.js'}`);
  return cli;
};

/**
 * Probe a remote tab's kit without touching its session (story 12 review r1, finding 3): ship the CLI the create
 * would ship and run the kit probe. A restart calls it before it kills the old session, so a broken kit leaves the
 * tab alive. Throws `RemoteKitBrokenError` (the probe failed or ran out of time on the host), `RemoteHostError` (ssh
 * failed or timed out), or an Error for any other exit. A local session has no kit: it returns at once.
 */
export const probeRemoteKit = async (name: string): Promise<void> => {
  const host = await sessionHostOf(name);
  if (!host) return;
  const script = buildRemoteKitProbeScript(remoteKitFiles({ tmuxConf: '', cli: await readRemoteKitCli(host), prompt: null }));
  try {
    await runSsh(host, 'sh -s', { timeoutMs: CMD_TIMEOUT * 2, input: script });
  } catch (err) {
    if ((err as { code?: unknown }).code === REMOTE_KIT_BROKEN_EXIT) throw kitProbeFailure(host, err);
    if (isSshFailure(err)) throw new RemoteHostError(host, `remote host ${host} did not answer over ssh (${describeRemoteFailure(err)}); nothing was killed`);
    throw new Error(`the kit probe for ${name} on ${host} failed (${describeRemoteFailure(err)}); nothing was killed`);
  }
};

/** The hosts whose tmux server got this process's tmux.conf. */
const remoteConfigSent = new Set<string>();

/**
 * Before the first attach to `host` after this server started: write this version's tmux.conf into the host's kit and
 * re-read it into the host's tmux server, which may have outlived the restart with an older config (S11 r1: the copy
 * rules and `set-clipboard off`). Fails open with a warning: the attach goes on, and the next attach tries again.
 */
export const refreshRemoteConfig = async (host: string): Promise<void> => {
  if (remoteConfigSent.has(host)) return;
  remoteConfigSent.add(host);
  try {
    const conf = await fs.readFile(TMUX_CONFIG_PATH, 'utf-8');
    await runSsh(host, 'sh -s', { timeoutMs: CMD_TIMEOUT * 2, input: buildRemoteConfigScript(conf) });
  } catch (err) {
    remoteConfigSent.delete(host);
    log.warn({ host, failure: describeRemoteFailure(err) }, 'tmux.conf not re-read on the remote host; the next attach tries again');
  }
};

/**
 * Rewrite one workspace's prompt copy in the kit on `host` (D32): the next Claude launch there loads `prompt`. One
 * `ssh … sh -s` run, the content on stdin; no session is started or touched. Throws an Error that names the host.
 */
export const pushRemotePrompt = async (host: string, workspaceId: string, prompt: string): Promise<void> => {
  try {
    await runSsh(host, 'sh -s', { timeoutMs: CMD_TIMEOUT * 2, input: buildRemotePromptScript(workspaceId, prompt) });
  } catch (err) {
    throw new Error(`the prompt copy of ${workspaceId} on ${host} was not written (${describeRemoteFailure(err)})`);
  }
};

/**
 * A remote tab's session (ADR-0022 §8; slice b). One `ssh … sh -s` run writes
 * the kit (tmux.conf, the Claude hook and hooks.json, this server's CLI, the
 * workspace prompt) and the tab's one-shot env file, then starts the session.
 * The pane gets the reap marker, `PMUX_URL` (the host's own callback URL) and, through the env file only, its
 * own tab token: never the workspace token, never a claude or grok home. The kit's `callback-url` gets the same URL,
 * for the hook of every tab on the host.
 */
/**
 * What a create tells its caller: `cwdFallback` when a remote host lacked the cwd and the pane started in HOME
 * (a revival, ADR-0052). A local create resolves the cwd before it starts, so it is always false.
 */
export interface ICreatedSession {
  cwdFallback: boolean;
}

const createRemoteSession = async (
  host: string,
  name: string,
  cols: number,
  rows: number,
  cwd: string | undefined,
  identity: ITabIdentity | undefined,
  trustCwd: string | undefined,
  revival: boolean,
): Promise<ICreatedSession> => {
  const env: Record<string, string> = {};
  let tabEnv: { tabId: string; content: string } | undefined;
  let callbackUrl: string | undefined;
  if (identity) {
    env.PMUX_TAB_ID = identity.tabId;
    env.PMUX_WORKSPACE_ID = identity.workspaceId;
    callbackUrl = await resolveCallbackUrl(host);
    env.PMUX_URL = callbackUrl;
    tabEnv = { tabId: identity.tabId, content: remoteTabEnvFile({ PMUX_TAB_TOKEN: await ensureTabToken(identity, name) }) };
  }
  const { getClaudePromptPath, writeClaudePromptFile } = await import('@/lib/claude-prompt');
  // The kit copies the prompt file now, so it carries the standing orders active at this create (ADR-0041).
  if (identity) {
    await writeClaudePromptFile({ id: identity.workspaceId }).catch((err) => log.error(
      `claude prompt for ${identity.workspaceId} not rewritten before remote create; the kit gets the last file written: ${err instanceof Error ? err.message : err}`));
  }
  const [tmuxConf, cli, prompt] = await Promise.all([
    fs.readFile(TMUX_CONFIG_PATH, 'utf-8'),
    readRemoteKitCli(host),
    identity ? agentSide().files.read(getClaudePromptPath(identity.workspaceId)).catch(() => null) : Promise.resolve(null),
  ]);
  const launch = buildRemoteShellLaunchCommand(env, tabEnv ? remoteKitPath(remoteTabEnvRelative(tabEnv.tabId)) : undefined);
  const trust = await remoteTrustTarget(name, identity, cwd, trustCwd);
  const nonce = nanoid(16);
  const script = buildRemoteCreateScript({
    nonce,
    files: remoteKitFiles({ tmuxConf, cli, workspaceId: identity?.workspaceId, prompt, tabEnv, callbackUrl }),
    session: name,
    cols,
    rows,
    cwd,
    launch,
    ...(trust ? { trust } : {}),
    // A fresh create of a named cwd refuses a cwd the host lacks; a revival keeps the HOME fallback (review r4).
    cwdMissing: trust?.named && !revival ? 'refuse' : 'home',
  });
  let cwdFallback = false;
  try {
    const { stderr } = await runSsh(host, 'sh -s', { timeoutMs: CMD_TIMEOUT * 2, input: script });
    const fallback = stderr.split('\n').find((line) => line.startsWith('pmux: cwd ') && line.endsWith(REMOTE_CWD_FALLBACK_NOTE));
    if (fallback) log.warn(`remote ${revival ? 'revival' : 'create'} of ${name} on ${host}: ${fallback.slice('pmux: '.length)}`);
    cwdFallback = fallback !== undefined;
  } catch (err) {
    // The guard runs before any file is written: a name that exists leaves everything as it was.
    if ((err as { code?: unknown }).code === REMOTE_SESSION_EXISTS_EXIT) {
      throw new Error(`remote session ${name} already exists on ${host}; it was left as it is`);
    }
    // The session may exist although the call failed (a later step, a lost answer). Only a session
    // that carries this call's nonce is killed: never a live one of the same name (review r1, B2);
    // and the token's env file goes too.
    const cleanup = [
      remoteKillIfTagged(name, nonce),
      ...(tabEnv ? [`rm -f ${remoteKitPath(remoteTabEnvRelative(tabEnv.tabId))}`] : []),
    ].join('; ');
    await runSsh(host, cleanup, { timeoutMs: CMD_TIMEOUT }).catch(() => {});
    // The kit probe runs before new-session (story 12): no session and no agent started.
    if ((err as { code?: unknown }).code === REMOTE_KIT_BROKEN_EXIT) throw kitProbeFailure(host, err);
    // The named cwd is resolved on the host before any file is written (vel-PMX-FU): nothing to clean up but the above.
    if ((err as { code?: unknown }).code === REMOTE_CWD_MISSING_EXIT && cwd) throw new RemoteCwdMissingError(host, cwd);
    if (isSshFailure(err)) throw new RemoteHostError(host, `remote host ${host} did not answer over ssh (${describeRemoteFailure(err)})`);
    throw new Error(`remote session ${name} on ${host} was not created (${describeRemoteFailure(err)})`);
  }
  log.debug(`remote tmux session created: ${name} on ${host} (cols: ${cols}, rows: ${rows})`);
  return { cwdFallback };
};

export const createSession = async (
  name: string,
  cols: number,
  rows: number,
  cwd?: string,
  identity?: ITabIdentity,
  /**
   * A remote tab's creator-named cwd, for the pre-trust (vel-PMX-FU), and whether this recreates an existing tab
   * (a revival keeps the HOME fallback for a cwd the host lost); ignored for a local session.
   */
  opts?: { trustCwd?: string; revival?: boolean },
): Promise<ICreatedSession> => {
  const host = await sessionHostOf(name);
  if (host) return createRemoteSession(host, name, cols, rows, cwd, identity, opts?.trustCwd, !!opts?.revival);
  // tmux 서버 global env cache를 우회하기 위해 `env -i $SHELL -l`을 명령으로 직접 넘긴다.
  // execFile의 env 옵션은 tmux 서버가 이미 떠있는 경우 무시되므로 의존하지 않는다.
  // The pane's credentials go through a one-time file, never the command line (S2 hardening).
  const { argv, secret } = splitPaneEnv(await workspaceEnv(name, identity, cwd));
  const envFile = Object.keys(secret).length > 0 ? await writeLocalTabEnvFile(name, secret) : undefined;
  const shellCmd = buildShellLaunchCommand(argv, envFile);
  try {
    await execFile(
      'tmux',
      [
        '-u',
        '-L', TMUX_SOCKET,
        '-f', TMUX_CONFIG_PATH,
        'new-session', '-d',
        '-s', name,
        '-x', String(cols),
        '-y', String(rows),
        shellCmd,
      ],
      {
        timeout: CMD_TIMEOUT,
        cwd: cwd || AGENT_HOME_CWD,
      },
    );
  } catch (err) {
    // The call can fail after the pane started (a timeout, a lost answer): then the pane's loader reads and removes
    // the file, so it stays. Only a session that tmux says is not there loses its file (S2 r1 F5); an unknown one may
    // still start, and the age sweep takes a file that nothing read. A name that already existed (tmux: "duplicate
    // session") started no pane of this call, so its file goes too (S2 r2).
    const duplicate = /duplicate session/.test(String((err as { stderr?: unknown }).stderr ?? (err as Error).message ?? ''));
    const presence = duplicate ? 'present' : await localPresence(`=${name}`);
    if (envFile && (duplicate || presence === 'absent')) await agentSide().files.rm(envFile, { force: true }).catch(() => {});
    // A new-session that timed out may still have made the session, as a slow tmux does (#202 r1 (1)): tmux's own word
    // then decides. Made is a success; not there is the failure; unknown is its own error, never either of them.
    if (duplicate || !isTimedOut(err) || presence === 'absent') throw err;
    if (presence === 'unknown') throw new SessionCreateUnknownError(name);
  }
  await applyConfig();
  await recordCreatedSessionStart(name);
  log.debug(`tmux session created: ${name} (cols: ${cols}, rows: ${rows})`);
  return { cwdFallback: false };
};

/** One pane line of `list-panes`: `<session_name>\t<pane_pid>\t<session_created>`. */
const PANE_START_FORMAT = '#{session_name}\t#{pane_pid}\t#{session_created}';

interface IPaneStartLine {
  session: string;
  pid: number;
  /** session_created: whole seconds since the epoch. */
  createdSec: number | null;
}

const paneStartLines = (stdout: string): IPaneStartLine[] =>
  stdout.split('\n').flatMap((line) => {
    const [session, pidText, createdText] = line.split('\t');
    const pid = Number(pidText);
    if (!session || !Number.isSafeInteger(pid) || pid <= 1) return [];
    const createdSec = Number(createdText);
    return [{ session, pid, createdSec: Number.isSafeInteger(createdSec) && createdSec > 0 ? createdSec : null }];
  });

/** What the panes of one session tell of its start: the oldest pane start read, and session_created as ticks. */
const liveStartsOf = async (lines: readonly IPaneStartLine[]): Promise<ISessionLiveStarts> => {
  const starts = await Promise.all(lines.map(async ({ pid }) => (await readAgentProc({ pid, fields: ['startTime'] })).startTime ?? null));
  const createdSec = lines.find((line) => line.createdSec !== null)?.createdSec ?? null;
  return {
    oldestPane: earliestStart(...starts),
    created: createdSec === null ? null : ticksOfWallMs(createdSec * 1000, SESSION_CREATED_SLACK_MS),
  };
};

/**
 * The start of a local session that lives: one `list-panes -s` read (every pane of every window, not the active pane
 * only: a split or a new window starts later), then each pane's start time through the agent side. Nothing is known
 * when tmux does not answer.
 */
export const sessionLiveStarts = async (name: string): Promise<ISessionLiveStarts> => {
  const read = await askLocalTmux(['list-panes', '-s', '-t', `=${name}`, '-F', PANE_START_FORMAT]);
  if (typeof read === 'string') return { oldestPane: null, created: null };
  return liveStartsOf(paneStartLines(read.stdout).filter((line) => line.session === name));
};

/**
 * The record of a session just made (#223 r2): its pane shell's start, else session_created as ticks. A record that
 * cannot be made leaves the bound to the fallbacks (tab-start-bound.ts); the create never fails for it.
 */
const recordCreatedSessionStart = async (name: string): Promise<void> => {
  try {
    const live = await sessionLiveStarts(name);
    const start = live.oldestPane ?? live.created;
    if (start !== null) await recordSessionStarts(new Map([[name, start]]));
  } catch (err) {
    log.warn({ session: name, err: err instanceof Error ? err.message : String(err) }, 'session start not recorded');
  }
};

/**
 * The backfill after the boot (#223 r2 (iv)): a record for each local session that lives and has none, for a session
 * made before this code. One `list-panes -a` read for all sessions; it writes only missing records. The bound of a
 * long-lived session is the earliest of its oldest pane and session_created: its first pane may have ended.
 */
export const backfillSessionStarts = async (): Promise<number> => {
  // The store's first write in this boot is the bound of a tab time from before the boot (#223 r3 (1)).
  await markSessionStartsBoot();
  const read = await askLocalTmux(['list-panes', '-a', '-F', PANE_START_FORMAT]);
  if (typeof read === 'string') return 0;
  const bySession = new Map<string, IPaneStartLine[]>();
  for (const line of paneStartLines(read.stdout)) {
    if (recordedSessionStart(line.session) !== null) continue;
    bySession.set(line.session, [...(bySession.get(line.session) ?? []), line]);
  }
  const starts = new Map<string, string>();
  for (const [session, lines] of bySession) {
    const live = await liveStartsOf(lines);
    const start = earliestStart(live.oldestPane, live.created);
    if (start !== null) starts.set(session, start);
  }
  if (starts.size > 0) await recordSessionStarts(starts, { onlyMissing: true });
  return starts.size;
};

/** A call that reached its timeout: Node's kill (`killed`), or the agent side's own ETIMEDOUT. */
const isTimedOut = (err: unknown): boolean => {
  const e = err as { killed?: unknown; code?: unknown } | null;
  return !!e && (e.killed === true || e.code === 'ETIMEDOUT');
};

/** A local create that timed out, and the session's presence after it is unknown: it may still start. */
export class SessionCreateUnknownError extends Error {
  constructor(readonly sessionName: string) {
    super(`the create of ${sessionName} timed out, and ${unanswered()} after it; the session may still start`);
    this.name = 'SessionCreateUnknownError';
  }
}

export interface IKillSessionOptions {
  /** The tab the session belongs to: its processes are reaped first (ADR-0016, story 16). */
  tabId?: string;
  /**
   * The tab's `createdAt`, else its `lastRestartAt` (tab-start-bound.ts `tabSinceMs`): the start bound of the marker
   * scan when the session has no record and is gone (#223 r2).
   */
  tabSinceMs?: number;
  /** Skip the environment-marker scan and signal only the pane group (today's behaviour). */
  keepProcesses?: boolean;
}

/**
 * The tmux server's pid: never a tab's process, whatever environment it inherited. Read by `askLocalTmux`, the one
 * reader of tmux's own words (#212 r2 (1), (2)): null only on tmux's word that there is no server (`TMUX_ABSENCE`: no
 * socket, or a socket no server answers); a server that ended during the call is asked again (#202's rule); any other
 * failure, or an answer that is no pid, is `unknown` (#212 r1 (3)): then the reaper's protected set is unknown, and the
 * reaper signals nothing. A socket file deleted under a live server also reads as no server, and that server leaves the
 * set: no kill path reaches it, as it is no pane's descendant and carries no tab marker (the server scrubs its own).
 */
export const getTmuxServerPid = async (): Promise<number | null | 'unknown'> => {
  const read = await askLocalTmux(['display-message', '-p', '#{pid}']);
  if (read === 'absent') return null;
  if (read === 'unknown') return 'unknown';
  const pid = parseInt(read.stdout.trim(), 10);
  return Number.isInteger(pid) && pid > 1 ? pid : 'unknown';
};

/**
 * Close a remote tab's session with one reap script run on its host (ADR-0022
 * §9). An ssh failure throws: dropping the tab would leave its session running
 * where nobody sees it.
 */
const killRemoteSession = async (host: string, name: string, opts: IKillSessionOptions): Promise<IReapResult> => {
  let stdout: string;
  try {
    ({ stdout } = await runSsh(host, reapCommand(name, opts.tabId, !!opts.keepProcesses), {
      timeoutMs: REMOTE_REAP_TIMEOUT,
      input: REMOTE_REAP_SCRIPT,
    }));
  } catch (err) {
    // A host taken out of remote.hosts is a deliberate way out for a host that is gone for good.
    const registered = await readRemoteHosts().catch(() => null);
    if (registered && !registered.includes(host)) {
      log.warn({ host, session: name, failure: describeRemoteFailure(err) }, 'unregistered remote host did not answer; tab closed without a reap');
      if (opts.tabId) await appendCoordinationAudit({ event: 'tab-reap-skipped', tabId: opts.tabId, session: name, host, reason: 'host-unregistered-and-unreachable' });
      return { reaper: 'remote-skipped', envMarker: 'unknown', killed: [], survivors: [], unknown: [] };
    }
    throw new RemoteHostError(host, `could not close ${name} on ${host} (${describeRemoteFailure(err)}). The session may still run there; retry when the host answers, or remove ${host} from remote.hosts to drop the tab without a reap`);
  }
  const reap = parseRemoteReap(stdout);
  if (reap.sessionUnknown) log.warn({ host, session: name }, 'remote tmux session state unknown after the reap');
  else if (!reap.sessionGone) log.warn({ host, session: name }, 'remote tmux session still present after the reap');
  // An unread reap is logged and audited as the local one is (tab-reaper reapTabForClose, #220 r1 (2)).
  if (reap.unread) log.warn({ host, session: name, tabId: opts.tabId, unread: reap.unread }, REAP_UNREAD_LOG[reap.unread]);
  if (opts.tabId && (reap.killed.length > 0 || reap.survivors.length > 0 || reap.unread)) {
    await appendCoordinationAudit({
      event: 'tab-reap',
      tabId: opts.tabId,
      session: name,
      host,
      keepProcesses: !!opts.keepProcesses,
      killed: reap.killed,
      survivors: reap.survivors,
      ...(reap.unread ? { unread: reap.unread } : {}),
    });
  }
  return reap;
};

/**
 * Close a session for the orphan reap (G3). A named host: the reap script runs there, whatever the session-host
 * register says (a deleted workspace's sessions are already forgotten by it). Null: `killSession`, which still asks
 * the register; a session the register names no host for (every session of a deleted workspace) closes on this host.
 */
export const killSessionOnHost = async (host: string | null, name: string, opts: IKillSessionOptions = {}): Promise<IReapResult | null> =>
  (host ? killRemoteSession(host, name, opts) : killSession(name, opts));

/**
 * Kill a tab's tmux session. With a `tabId`, the tab's processes — every pane
 * descendant and every process carrying `PMUX_TAB_ID=<tabId>` — are reaped
 * first, while the environ scan still sees them; the result is returned and
 * every kill is audited. The marker outlives the session, so a tab whose
 * session already ended (its shell exited: the UI closes it itself) is still
 * reaped by the marker scan.
 */
export const killSession = async (name: string, opts: IKillSessionOptions = {}): Promise<IReapResult | null> => {
  const host = await sessionHostOf(name);
  if (host) return killRemoteSession(host, name, opts);
  // An unknown presence throws (RemoteHostError): the close is refused and the tab kept, never read as gone.
  let alive: boolean;
  try {
    alive = await hasSessionOrUnreachable(name);
  } catch (err) {
    if (err instanceof RemoteHostError) throw new RemoteHostError(err.host, `${err.message}; nothing was closed`, true);
    throw err;
  }
  if (!alive && !opts.tabId) return null;

  log.debug(`killSession start: ${name} (session ${alive ? 'alive' : 'gone'})`);
  const panePid = alive ? await getSessionPanePid(name) : null;
  let reap: IReapResult | null = null;
  if (opts.tabId) {
    // The marker scan's start bound (#223 r2): the session's record, its panes, else the tab's own start time.
    const bound = opts.keepProcesses
      ? null
      : await tabStartBound(
        { session: name, alive, ...(opts.tabSinceMs === undefined ? {} : { tabSinceMs: opts.tabSinceMs }) },
        { recorded: recordedSessionStart, liveStarts: sessionLiveStarts, ticksOf: ticksOfWallMs, bootMs: hostBootMs, since: sessionStartsSince },
      );
    reap = await reapTabForClose(
      defaultReaperDeps({ descendants: getDescendantPids, tmuxServerPid: getTmuxServerPid }),
      appendCoordinationAudit,
      {
        tabId: opts.tabId, session: name, sessionAlive: alive, panePid, keepProcesses: opts.keepProcesses,
        ...(bound ? { startedAfter: bound.startedAfter, startBound: bound.source } : {}),
      },
    );
    if (reap.unread) log.warn({ tabId: opts.tabId, unread: reap.unread }, REAP_UNREAD_LOG[reap.unread]);
    if (reap.killed.length > 0 || reap.survivors.length > 0 || reap.unknown.length > 0) {
      log.info({
        tabId: opts.tabId, killed: reap.killed.map((p) => p.pid), survivors: reap.survivors.map((p) => p.pid),
        unknown: reap.unknown.map((p) => p.pid),
      }, 'tab processes reaped');
    }
  }
  if (!alive) return reap;
  if (panePid) {
    // S5b2: the agent side sends the pane's group signal (a runner in service-user mode); a gone group rejects.
    log.debug(`SIGTERM → process group ${panePid}: ${name}`);
    await agentSide().signal({ pid: panePid, signal: 'SIGTERM', group: true }).catch(() => {});
  }

  try {
    await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'kill-session', '-t', name],
      { timeout: CMD_TIMEOUT },
    );
  } catch {
    // kill-session failed, will verify below
  }

  for (let i = 0; i < 5; i++) {
    if (!(await hasSessionOrUnreachable(name))) {
      log.debug(`killSession done (SIGTERM): ${name}`);
      return reap;
    }
    await sleep(200);
  }

  // Still alive — escalate to SIGKILL
  log.warn(`session survived SIGTERM, escalating to SIGKILL: ${name}`);
  if (panePid) {
    log.debug(`SIGKILL → process group ${panePid}: ${name}`);
    await agentSide().signal({ pid: panePid, signal: 'SIGKILL', group: true }).catch(() => {});
  }
  try {
    await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'kill-session', '-t', name],
      { timeout: CMD_TIMEOUT },
    );
  } catch {
    // already gone
  }

  for (let i = 0; i < 3; i++) {
    if (!(await hasSessionOrUnreachable(name))) {
      log.debug(`killSession done (SIGKILL): ${name}`);
      return reap;
    }
    await sleep(200);
  }

  log.warn(`tmux session still alive after kill: ${name}`);
  return reap;
};

/**
 * `preferred`, or its nearest parent that exists on the agent side; else a home. The pane starts on the agent side, so
 * in service-user mode the home is the agents' (`agentHome`, which throws rather than guess), never the server's HOME
 * (later_S8a4_notes item 2). In single-user mode it is the server's HOME, as before.
 */
export const resolveExistingDir = async (preferred?: string): Promise<string> => {
  const fallback = (): string => (serviceUserMode() ? agentHome() : PRISTINE_ENV.HOME || '/');
  if (!preferred) return fallback();
  // S5b1 r2 (3): a saved tab cwd is user text ('/a//b'); the agent side takes only a normalized path.
  let candidate = path.resolve(preferred);
  while (true) {
    try {
      const stat = await agentSide().files.stat(candidate);
      if (stat.kind === 'dir') return candidate;
    } catch (err) {
      // An agent side that is down says nothing of the folder: no walk up, never the home (#170 r1 nit 4).
      if (isAgentSideDown(err)) throw err;
      // Else the folder is not there: walk up.
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) return fallback();
    candidate = parent;
  }
};

/**
 * false: the session is absent, or its presence is unknown (an agent side or a host that did not answer). It is "not
 * usable now", never proof of absence: a site that creates, revives, reaps or confirms a reap reads `sessionPresence` or
 * `hasSessionOrUnreachable` (S5d r1 gate; tests/unit/lib/has-session-sites.test.ts lists the plain readers).
 */
export const hasSession = async (name: string): Promise<boolean> => {
  try {
    await runTmux(name, ['has-session', '-t', name]);
    return true;
  } catch {
    return false;
  }
};

export type TSessionPresence = 'present' | 'absent' | 'unknown';

/**
 * Whether a session exists, with a third answer for a tmux that did not say
 * (ADR-0022, review r1 B1/B2): only tmux's own "no such session" or "no server"
 * is absence, on a remote host and on this one (`askLocalTmux`), with a runner or
 * without. ssh, the runner or tmux failing or timing out is `unknown`. So a
 * terminal retries (4001) and never reads such a fault as a closed tab.
 */
export const sessionPresence = async (name: string, opts: ISessionPresenceOptions = {}): Promise<TSessionPresence> => {
  const host = await sessionHostOf(name);
  return host ? remoteSessionPresence(host, name, opts.reuseHostUnknown === true) : localPresence(name);
};

export interface ISessionPresenceOptions {
  /**
   * A remote session: take the host's recent `unknown` (REMOTE_PRESENCE_UNKNOWN_MS) without a probe, and wait for a
   * probe of the host already running before this one starts (later_presence_cache). Only a read whose `unknown` just
   * means "try again later" opts in: the terminal's attach and its lost attach. A local session ignores it.
   */
  reuseHostUnknown?: boolean;
}

/**
 * How long a remote host's `unknown` presence is reused by the reads that opt in (later_presence_cache). N tabs of a
 * gone host each retry their attach every 16 s, on one schedule, so each round was N ssh calls of up to CMD_TIMEOUT.
 * With this, a round is one call, and a host that is back is seen at most this much later.
 */
export const REMOTE_PRESENCE_UNKNOWN_MS = 10_000;

/** A read that waits for a running probe of its host waits at most the probe's own budget plus this (#187 r1 (5)). */
export const REMOTE_PRESENCE_WAIT_GRACE_MS = 1_000;

interface IRemotePresenceState {
  /** How many probes of the host tmux answered (present or absent), whatever their order. */
  answered: number;
  /** When (Date.now) the newest `unknown` opened the window; null: no window. */
  unknown: number | null;
  /** The probe of the host now running; it settles after this state holds its answer. */
  running: Promise<TSessionPresence> | null;
}

const gPresence = globalThis as unknown as { __ptRemotePresence?: Map<string, IRemotePresenceState> };
if (!gPresence.__ptRemotePresence) gPresence.__ptRemotePresence = new Map();
const remotePresenceStates = gPresence.__ptRemotePresence;

/**
 * Whether the host's window is open now. A clock that stepped back before the window opened ends it (#187 r1 (2)):
 * the window is open only from its start, for REMOTE_PRESENCE_UNKNOWN_MS.
 */
const hostUnknownNow = (state: IRemotePresenceState): boolean => {
  if (state.unknown === null) return false;
  const elapsed = Date.now() - state.unknown;
  return elapsed >= 0 && elapsed < REMOTE_PRESENCE_UNKNOWN_MS;
};

/**
 * Records a probe's answer for its host. `answeredAtStart` is the host's answer count when the probe started. Probes
 * overlap and settle in any order, so an `unknown` opens the window only if tmux answered no probe of the host while
 * this one ran: one dropped connection in a burst never holds a host that answered (#187 r1 (1), r2 (1)). Any answer
 * of tmux that arrives ends the window.
 */
const recordPresence = (state: IRemotePresenceState, answeredAtStart: number, presence: TSessionPresence): void => {
  if (presence === 'unknown') {
    if (state.answered === answeredAtStart) state.unknown = Date.now();
    return;
  }
  state.answered += 1;
  state.unknown = null;
};

/** The running probe's answer, or `unknown` once the bound passes (#187 r1 (5)). The timer never holds the process. */
const waitBounded = (running: Promise<TSessionPresence>, boundMs: number): Promise<TSessionPresence | 'timeout'> => {
  let timer: NodeJS.Timeout | undefined;
  const bound = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(() => resolve('timeout'), boundMs);
    timer.unref?.();
  });
  return Promise.race([running, bound]).finally(() => clearTimeout(timer));
};

/**
 * One remote presence probe. Every probe records its answer for the host (recordPresence). Only a read that opts in
 * takes a reused `unknown`; the reads that create, revive, reap or refuse a send always probe. Only `unknown` is
 * reused, never present or absent: those are per session.
 */
const remoteSessionPresence = async (host: string, name: string, reuseHostUnknown: boolean): Promise<TSessionPresence> => {
  let state = remotePresenceStates.get(host);
  if (!state) {
    state = { answered: 0, unknown: null, running: null };
    remotePresenceStates.set(host, state);
  }
  if (reuseHostUnknown) {
    if (hostUnknownNow(state)) return 'unknown';
    // One round of waiting at most, bounded by the probe's own budget: its answer is in the state when it settles.
    const waitedOn = state.running;
    if (waitedOn) {
      const bound = remoteBudget(CMD_TIMEOUT, await remoteTimeoutMs(host)).timeoutMs + REMOTE_PRESENCE_WAIT_GRACE_MS;
      if ((await waitBounded(waitedOn, bound)) === 'timeout') {
        // A probe that never ends must not hold the host: the next read starts its own (#187 r2 (2)). Its late answer
        // is still recorded.
        if (state.running === waitedOn) state.running = null;
        return 'unknown';
      }
      if (hostUnknownNow(state)) return 'unknown';
    }
  }
  const held = state;
  const answeredAtStart = held.answered;
  const running = (async (): Promise<TSessionPresence> => {
    let presence: TSessionPresence;
    try {
      await runSsh(host, remoteTmuxCommand(['has-session', '-t', `=${name}`]), { timeoutMs: CMD_TIMEOUT });
      presence = 'present';
    } catch (err) {
      presence = isTmuxAbsence(err) ? 'absent' : 'unknown';
    }
    recordPresence(held, answeredAtStart, presence);
    return presence;
  })();
  held.running = running;
  try {
    return await running;
  } finally {
    if (held.running === running) held.running = null;
  }
};

/**
 * `hasSession` for a decision that must not read an unanswered remote host as a
 * dead tab (send, status, result, restart): `unknown` throws `RemoteHostError`.
 */
export const hasSessionOrUnreachable = async (name: string): Promise<boolean> => {
  const presence = await sessionPresence(name);
  if (presence === 'unknown') {
    const host = await sessionHostOf(name);
    if (!host) throw new RemoteHostError('unknown', unansweredFor(name));
    throw new RemoteHostError(host, `remote host ${host} did not answer over ssh; ${name} may still run there`);
  }
  return presence === 'present';
};

/**
 * The provider process of a remote tab, with strict identity (ADR-0021 on
 * another host): the pane's id and pid and the provider's pid and start time,
 * read on the host by one script. ssh failing is `unknown`, never `absent`.
 */
export const observeRemoteProviderProcess = async (
  sessionName: string,
  provider: 'claude' | 'codex' | 'grok' | 'agy',
): Promise<TStrictRuntimeObservation> => {
  const host = await sessionHostOf(sessionName);
  if (!host) return { state: 'unknown', reason: 'not a remote session' };
  let stdout: string;
  try {
    ({ stdout } = await runSsh(host, ['sh', '-s', '--', remoteSocketName(), sessionName, provider].map(shQuote).join(' '), {
      timeoutMs: CMD_TIMEOUT,
      input: REMOTE_PROVIDER_SCRIPT,
    }));
  } catch (err) {
    return { state: 'unknown', reason: `remote host ${host} did not answer (${describeRemoteFailure(err)})`, sshFailed: true };
  }
  const observed = parseRemoteProviderObservation(stdout);
  if (observed.state !== 'present') return observed;
  return { state: 'present', identity: `remote:${host}:${sessionName}:${observed.paneId}:${observed.panePid}:${observed.pid}:${observed.start}:${provider}` };
};

/** This server's tmux socket path, or null when its tmux server is not running. */
export const getTmuxSocketPath = async (): Promise<string | null> => {
  try {
    const { stdout } = await execFile('tmux', ['-L', TMUX_SOCKET, 'display-message', '-p', '#{socket_path}'], { timeout: CMD_TIMEOUT });
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

type TTmuxExec = (args: string[]) => Promise<{ stdout: string }>;

const tmuxExec: TTmuxExec = (args) => execFile('tmux', ['-L', TMUX_SOCKET, ...args], { timeout: CMD_TIMEOUT });

type TTmuxRead = { ok: true; stdout: string } | { ok: false; absent: boolean; reason: string };

const readTmux = async (exec: TTmuxExec, args: string[]): Promise<TTmuxRead> => {
  try {
    return { ok: true, stdout: (await exec(args)).stdout };
  } catch (err) {
    if (isTmuxAbsence(err)) return { ok: false, absent: true, reason: 'no tmux server' };
    const e = err as { killed?: boolean };
    return { ok: false, absent: false, reason: e.killed ? `tmux ${args[0]} timed out` : `tmux ${args[0]} failed (${describeRemoteFailure(err)})` };
  }
};

/**
 * The socket a tmux started with `-L purple` uses when no server answers to say where it is: in the agents' tmux
 * folder (`tmux-socket-dir.ts`), never the server's own in service-user mode.
 */
export const localTmuxSocketPath = (): string => path.join(agentTmuxSocketDir(process.env, os.userInfo().uid), TMUX_SOCKET);

/** The agent user's tmux processes that name the local socket, read through the agent side; null when it cannot read them. */
const liveLocalTmux = async (): Promise<number[] | null> => {
  if (!isLinux) return null;
  const deps = defaultOrphanScanDeps(defaultReaperDeps({ descendants: getDescendantPids, tmuxServerPid: async () => null }));
  return liveTmuxProcesses(deps, TMUX_SOCKET, localTmuxSocketPath());
};

/**
 * This server's tmux server pid and every pane root, read for the orphan sweep. "No server" is tmux's own answer
 * (`TMUX_ABSENCE`) AND no tmux process of this user still naming the socket: a socket file deleted under a live
 * server reads as "no server" while its seats run. Any other failure, a timeout, or a live server behind a missing
 * socket is `unreadable`, never an empty list (it would leave every live seat unheld, and reapable).
 */
export const readLocalTree = async (
  exec: TTmuxExec = tmuxExec,
  liveTmux: () => Promise<number[] | null> = liveLocalTmux,
): Promise<TLocalTreeRead> => {
  const noServer = async (): Promise<TLocalTreeRead> => {
    const live = await liveTmux();
    if (live === null) return { readable: false, reason: 'no tmux server answered, and the process table cannot be read to prove none runs' };
    if (live.length > 0) return { readable: false, reason: `socket gone, server alive (pid ${live.join(' ')})` };
    return { readable: true, serverPid: null, panes: [] };
  };
  const server = await readTmux(exec, ['display-message', '-p', '#{pid}']);
  if (!server.ok) return server.absent ? noServer() : { readable: false, reason: server.reason };
  const serverPid = Number(server.stdout.trim());
  if (!Number.isInteger(serverPid) || serverPid <= 1) return { readable: false, reason: 'tmux server pid unreadable' };
  const listed = await readTmux(exec, ['list-panes', '-a', '-F', '#{pane_pid} #{session_created} #{session_name}']);
  if (!listed.ok) return listed.absent ? noServer() : { readable: false, reason: listed.reason };
  const now = Date.now();
  const panes: IPaneRoot[] = [];
  for (const line of listed.stdout.split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^(\d+) (\d+) (.+)$/);
    if (!m || Number(m[1]) <= 1) return { readable: false, reason: 'tmux list-panes printed a line it should not' };
    panes.push({ session: m[3], panePid: Number(m[1]), ageMs: Math.max(0, now - Number(m[2]) * 1000) });
  }
  return { readable: true, serverPid, panes };
};

/** A remote scan reads every process of the user once and runs no longer than a close's reap. */
const REMOTE_ORPHAN_TIMEOUT = 20_000;

/** The orphan facts of a remote host (one script run). Throws `RemoteHostError` when the host does not answer. */
export const scanRemoteOrphans = async (host: string, callbackUrl: string): Promise<IOrphanHostFacts | 'unavailable'> => {
  let stdout: string;
  try {
    ({ stdout } = await runSsh(host, orphanScanCommand(callbackUrl), { timeoutMs: REMOTE_ORPHAN_TIMEOUT, input: REMOTE_ORPHAN_SCAN_SCRIPT }));
  } catch (err) {
    throw new RemoteHostError(host, `the orphan scan on ${host} did not answer (${describeRemoteFailure(err)})`);
  }
  const facts = parseRemoteOrphanScan(stdout);
  if (!facts) throw new RemoteHostError(host, `the orphan scan on ${host} ended before its last line`);
  return facts;
};

/** Signal chosen orphans on a remote host; the script checks each pid again before it signals it. */
export const reapRemoteOrphans = async (host: string, targets: ReadonlyArray<{ pid: number; start: string }>): Promise<IRemoteOrphanReap> => {
  let stdout: string;
  try {
    ({ stdout } = await runSsh(host, orphanReapCommand(targets), { timeoutMs: REMOTE_ORPHAN_TIMEOUT, input: REMOTE_ORPHAN_REAP_SCRIPT }));
  } catch (err) {
    throw new RemoteHostError(host, `the orphan reap on ${host} did not answer (${describeRemoteFailure(err)}); its outcome is unknown`);
  }
  const reap = parseRemoteOrphanReap(stdout);
  if (!reap) throw new RemoteHostError(host, `the orphan reap on ${host} ended before its last line; its outcome is unknown`);
  return reap;
};

/**
 * The visible content of several panes on one remote host, in one ssh (vel-PMX-FU): the readiness probe's capture
 * for remote tabs, batched so the poll never asks for it one tab at a time. Throws when ssh fails or the run did
 * not finish; a pane tmux could not capture maps to null.
 */
export const captureRemotePanes = async (host: string, sessions: readonly string[]): Promise<Map<string, string | null>> => {
  const nonce = `pmux-cap-${nanoid(12)}`;
  const { stdout } = await runSsh(host, ['sh', '-s', '--', remoteSocketName(), nonce, ...sessions].map(shQuote).join(' '), {
    timeoutMs: CMD_TIMEOUT,
    input: REMOTE_CAPTURE_SCRIPT,
  });
  const parsed = parseRemoteCaptures(stdout, nonce);
  if (!parsed) throw new Error(`remote capture on ${host} ended before its last pane`);
  return parsed;
};

/**
 * Every remote host of these sessions answers, checked before a close of
 * several tabs touches any of them (review r1, B3): a host that does not answer
 * refuses the whole close. A host taken out of remote.hosts is skipped; its
 * tabs then close without a reap (§9).
 */
export const assertRemoteHostsAnswer = async (sessionNames: readonly string[]): Promise<void> => {
  const hosts = new Set<string>();
  for (const name of sessionNames) {
    const host = await sessionHostOf(name);
    if (host) hosts.add(host);
  }
  if (hosts.size === 0) return;
  const registered = await readRemoteHosts().catch(() => null);
  for (const host of hosts) {
    if (registered && !registered.includes(host)) continue;
    try {
      await runSsh(host, 'true', { timeoutMs: CMD_TIMEOUT });
    } catch (err) {
      throw new RemoteHostError(host, `remote host ${host} did not answer over ssh (${describeRemoteFailure(err)}); nothing was closed`);
    }
  }
};

/**
 * Every local session in `sessionNames` has a known presence (#152 r1 (4)): one unknown refuses the whole close before
 * any kill, as `assertRemoteHostsAnswer` does for a remote host. Remote sessions are that function's.
 */
export const assertLocalSessionsKnown = async (sessionNames: readonly string[]): Promise<void> => {
  for (const name of sessionNames) {
    if (await sessionHostOf(name)) continue;
    if ((await sessionPresence(name)) === 'unknown') {
      throw new RemoteHostError('unknown', `${unansweredFor(name)}; nothing was closed`, true);
    }
  }
};

// tmux auto-cleans dead sessions when remain-on-exit is not set, no extra handling needed
export const cleanDeadSessions = async (): Promise<void> => {};

export const scanSessions = async (): Promise<void> => {
  await cleanDeadSessions();
  const sessions = await listSessions();
  if (sessions === null) {
    log.warn(`tmux session scan: the session list is unknown (${unanswered()})`);
    return;
  }
  for (const name of sessions) log.debug(`existing tmux session found: ${name}`);
};

const readShellCwd = async (pid: number): Promise<string | null> => {
  // A cwd the agent side cannot read is null: the caller falls back to tmux's pane_current_path.
  if (isLinux) return (await readAgentProc({ pid, fields: ['cwd'] })).cwd ?? null;
  try {
    const { stdout } = await execFile('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: CMD_TIMEOUT });
    const line = stdout.split('\n').find((l) => l.startsWith('n/'));
    return line ? line.slice(1) : null;
  } catch {
    return null;
  }
};

/**
 * The session's cwd as a directory on THIS host. A remote session has none
 * (ADR-0022 §7): its path names another machine's tree, and the git, diff and
 * sync routes would read or push the local checkout that shares the path.
 */
export const getSessionCwd = async (sessionName: string): Promise<string | null> => {
  if (await sessionHostOf(sessionName)) return null;
  const shellPid = await getSessionPanePid(sessionName);
  if (shellPid) {
    const cwd = await readShellCwd(shellPid);
    if (cwd) return cwd;
  }
  try {
    const { stdout } = await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'display-message', '-p', '-t', sessionName, '#{pane_current_path}'],
      { timeout: CMD_TIMEOUT },
    );
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

/** The pane pid on THIS host; null for a remote session, whose pid names another host's process (ADR-0022 §6). */
export const getSessionPanePid = async (sessionName: string): Promise<number | null> => {
  if (await sessionHostOf(sessionName)) return null;
  try {
    const { stdout } = await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'display-message', '-p', '-t', sessionName, '#{pane_pid}'],
      { timeout: CMD_TIMEOUT },
    );
    const pid = parseInt(stdout.trim(), 10);
    return Number.isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
};

export const applyConfig = async (): Promise<void> => {
  try {
    await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'source-file', TMUX_CONFIG_PATH],
      { timeout: CMD_TIMEOUT },
    );
  } catch {
    // Server not running yet, config will be applied on first session
  }
};

export const defaultSessionName = (): string =>
  `pt-${nanoid(6)}-${nanoid(6)}-${nanoid(6)}`;

export const workspaceSessionName = (wsId: string, paneId: string, tabId: string): string =>
  `pt-${wsId}-${paneId}-${tabId}`;

export const getPaneCurrentCommand = async (
  sessionName: string,
): Promise<string | null> => {
  try {
    const { stdout } = await runTmux(sessionName, ['list-panes', '-t', sessionName, '-F', '#{pane_current_command}']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

/**
 * A remote pane's foreground command for a decision to type (ADR-0052): an ssh that failed or timed out throws
 * `RemoteHostError`, so the host is retried; never a null that reads as "not a shell". Any other failure (the session
 * went) is null.
 */
export const remotePaneCommand = async (sessionName: string): Promise<string | null> => {
  const host = await sessionHostOf(sessionName);
  try {
    const { stdout } = await runTmux(sessionName, ['list-panes', '-t', sessionName, '-F', '#{pane_current_command}']);
    return stdout.trim() || null;
  } catch (err) {
    if (host && isSshFailure(err)) throw new RemoteHostError(host, `remote host ${host} did not answer (${describeRemoteFailure(err)})`);
    return null;
  }
};

export interface IPaneInfo {
  command: string;
  path: string;
  /** The pane pid on THIS host; 0 for a remote pane (ADR-0022 §6). */
  pid: number;
  windowActivity: number;
  /** The remote host that runs this pane; absent for a local one. */
  host?: string;
  /**
   * A remote pane's own pid as tmux printed it, an opaque identity for the process-proof cache (vel-D61). Never
   * a process id on this host (ADR-0022 §6): nothing reads /proc or signals with it.
   */
  paneRef?: string;
  /** A remote pane's title, read in the same scan, so the poll never asks for it over ssh one tab at a time. */
  title?: string;
}

// The title is last: it is free text and may hold a tab.
const ALL_PANES_FORMAT = '#{session_name}\t#{pane_current_command}\t#{pane_current_path}\t#{pane_pid}\t#{window_activity}\t#{pane_title}';

const parsePanes = (stdout: string, host?: string): Map<string, IPaneInfo> => {
  const result = new Map<string, IPaneInfo>();
  for (const line of stdout.trim().split('\n')) {
    if (!line) continue;
    const [session, command, path, pidStr, activityStr, ...titleParts] = line.split('\t');
    if (!session || !command) continue;
    if (host && !session.startsWith('pt-')) continue;
    const pid = parseInt(pidStr, 10);
    const windowActivity = parseInt(activityStr, 10);
    result.set(session, {
      command,
      path: path || '',
      pid: host || Number.isNaN(pid) ? 0 : pid,
      windowActivity: Number.isNaN(windowActivity) ? 0 : windowActivity,
      ...(host ? { host, paneRef: pidStr ?? '', ...(titleParts.length > 0 ? { title: titleParts.join('\t').trim() } : {}) } : {}),
    });
  }
  return result;
};

/** This host's panes; null when the list is unknown (`askLocalTmux`). tmux's own "no server" is an empty map. */
const localPanes = async (): Promise<Map<string, IPaneInfo> | null> => {
  const read = await askLocalTmuxList(['list-panes', '-a', '-F', ALL_PANES_FORMAT]);
  if (read === 'unknown') return null;
  return read === 'absent' ? new Map() : parsePanes(read.stdout);
};

/** After a host fails to answer a pane scan, the scans skip it this long (review r1 nit 2). */
const REMOTE_SCAN_BACKOFF_MS = 30_000;

const gScan = globalThis as unknown as { __ptRemoteScanBackoff?: Map<string, number> };
if (!gScan.__ptRemoteScanBackoff) gScan.__ptRemoteScanBackoff = new Map();
const scanBackoff = gScan.__ptRemoteScanBackoff;

/** The host failed to answer a scan or a proof less than 30 s ago (ADR-0049 §6): callers skip it, no ssh. */
export const remoteHostBackedOff = (host: string): boolean => (scanBackoff.get(host) ?? 0) > Date.now();

/** A host that did not answer an off-poll proof backs off as a failed scan does, so a 5 s retry never ssh's it each pass. */
export const backOffRemoteHost = (host: string): void => {
  scanBackoff.set(host, Date.now() + REMOTE_SCAN_BACKOFF_MS);
};

interface IRemoteScan {
  panes: Map<string, IPaneInfo>;
  /** tmux on the host answered (with panes, or with "no server"): a session missing from it is gone. */
  answered: boolean;
}

/**
 * The last line of a remote scan that ran to its end. tmux prints it only after a list that exited 0, so a read
 * that ssh ended early (the pool read's "no @end marker", 2026-11-13) is a failed read, never a host without panes.
 */
export const REMOTE_SCAN_END = '@pmux-scan-end';

const remoteScanCommand = (): string =>
  `${remoteTmuxCommand(['list-panes', '-a', '-F', ALL_PANES_FORMAT])} && echo ${REMOTE_SCAN_END}`;

/** The panes of a scan that ran to its end marker; null when the read ended before it. */
export const parseRemoteScan = (stdout: string, host: string): Map<string, IPaneInfo> | null => {
  const lines = stdout.trimEnd().split('\n');
  if (lines.at(-1)?.trim() !== REMOTE_SCAN_END) return null;
  return parsePanes(lines.slice(0, -1).join('\n'), host);
};

/** A host that does not answer contributes nothing: its tabs read as not running, never as local. */
const remotePanes = async (host: string): Promise<IRemoteScan> => {
  if ((scanBackoff.get(host) ?? 0) > Date.now()) return { panes: new Map(), answered: false };
  try {
    const { stdout } = await runSsh(host, remoteScanCommand(), { timeoutMs: CMD_TIMEOUT });
    const panes = parseRemoteScan(stdout, host);
    if (!panes) {
      scanBackoff.set(host, Date.now() + REMOTE_SCAN_BACKOFF_MS);
      log.warn({ host, bytes: stdout.length }, 'remote pane scan ended early (no end marker); host unknown, skipped for 30 s');
      return { panes: new Map(), answered: false };
    }
    scanBackoff.delete(host);
    return { panes, answered: true };
  } catch (err) {
    if (isTmuxAbsence(err)) {
      scanBackoff.delete(host);
      return { panes: new Map(), answered: true };
    }
    scanBackoff.set(host, Date.now() + REMOTE_SCAN_BACKOFF_MS);
    log.warn({ host, failure: describeRemoteFailure(err) }, 'remote pane scan failed; host skipped for 30 s');
    return { panes: new Map(), answered: false };
  }
};

/**
 * The pane map, carrying the remote hosts THIS scan read (review r3 B1, r4):
 * a remote session missing from an answered host is gone; missing from a host
 * not read (a failure, the backoff) is unknown. Per scan, so two concurrent
 * scans never read each other's answer.
 */
export interface IPaneMap extends Map<string, IPaneInfo> {
  answeredRemoteHosts?: ReadonlySet<string>;
  /** This host's pane list is unknown (S5d r1 gate): a local session missing from the map is unknown, not gone. */
  localUnknown?: boolean;
}

/**
 * Whether this scan could not read the session's pane: no pane, and its host (this one, or a remote one) did not
 * answer. A caller keeps the last known pane state for it, and never reads it as gone. Every reader of
 * `getAllPanesInfo` asks it (tests/unit/lib/pane-scan-sites.test.ts).
 */
export const paneUnread = (panes: IPaneMap, tab: { sessionName: string; host?: string | null }): boolean => {
  if (panes.has(tab.sessionName)) return false;
  return tab.host ? !panes.answeredRemoteHosts?.has(tab.host) : panes.localUnknown === true;
};

export const getAllPanesInfo = async (): Promise<IPaneMap> => {
  // Only hosts that own a tab are asked: a registered host with none costs nothing.
  const hosts = await remoteHostsInUse().catch(() => knownRemoteHosts());
  const [listed, ...remote] = await Promise.all([localPanes(), ...hosts.map(remotePanes)]);
  const local = listed ?? new Map<string, IPaneInfo>();
  const answered = new Set<string>();
  remote.forEach((scan, i) => {
    if (scan.answered) answered.add(hosts[i]);
    for (const [session, info] of scan.panes) if (!local.has(session)) local.set(session, info);
  });
  return Object.assign(local, { answeredRemoteHosts: answered, ...(listed === null ? { localUnknown: true } : {}) });
};

export const SAFE_SHELLS = new Set(['bash', 'zsh', 'fish', 'sh', 'dash']);

export const checkTerminalProcess = async (
  tmuxSession: string,
): Promise<{ isSafe: boolean; processName: string }> => {
  const command = await getPaneCurrentCommand(tmuxSession);
  if (!command) {
    return { isSafe: false, processName: 'unknown' };
  }
  return {
    isSafe: SAFE_SHELLS.has(command),
    processName: command,
  };
};

export const getPaneTitle = async (sessionName: string): Promise<string | null> => {
  try {
    const { stdout } = await runTmux(sessionName, ['display-message', '-p', '-t', sessionName, '#{pane_title}']);
    return stdout.trim() || null;
  } catch {
    return null;
  }
};

export const exitCopyMode = async (sessionName: string): Promise<void> => {
  await runTmux(sessionName, ['copy-mode', '-q', '-t', sessionName]).catch(() => {});
};

/** Every paste-buffer name on the tmux server that runs the session. */
export const listPasteBuffers = async (sessionName: string): Promise<string[]> => {
  const { stdout } = await runTmux(sessionName, ['list-buffers', '-F', '#{buffer_name}']);
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
};

/** One paste buffer's text, unchanged (`save-buffer` to stdout writes it raw). */
export const readPasteBuffer = async (sessionName: string, bufferName: string): Promise<string> => {
  const { stdout } = await runTmux(sessionName, ['save-buffer', '-b', bufferName, '-']);
  return stdout;
};

export const deletePasteBuffer = async (sessionName: string, bufferName: string): Promise<void> => {
  await runTmux(sessionName, ['delete-buffer', '-b', bufferName]);
};

/**
 * Send a bare Escape. Both agent CLIs read it as "stop this turn, keep the
 * session", which is what makes a mid-turn correction possible without an
 * agent-side control API.
 */
export const sendEscape = async (sessionName: string): Promise<void> => {
  await exitCopyMode(sessionName);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, 'Escape']);
};

export const sendKeys = async (
  sessionName: string,
  command: string,
): Promise<void> => {
  await exitCopyMode(sessionName);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, command, 'Enter']);
};

// Send text and Enter as two separate tmux invocations split by 50ms.
// Codex (and possibly other TUIs) interprets a single send-keys "cmd Enter"
// burst as a paste containing a literal newline. Splitting forces the agent
// to commit text first, then receive Enter as a discrete keypress.
export const sendKeysSeparated = async (
  sessionName: string,
  text: string,
): Promise<void> => {
  await exitCopyMode(sessionName);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, text]);
  await sleep(50);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, 'Enter']);
};

export const sendRawKeys = async (
  sessionName: string,
  keys: string,
): Promise<void> => {
  await exitCopyMode(sessionName);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, keys]);
};

/**
 * Send text via bracketed paste mode WITHOUT submitting it. The agent TUI keeps
 * it in the composer, so the operator (or a later Enter) decides when it goes.
 */
export const sendBracketedPasteText = async (
  sessionName: string,
  content: string,
): Promise<void> => {
  await exitCopyMode(sessionName);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, '-l', '--', `${PASTE_START}${content}${PASTE_END}`]);
};

/**
 * Send text as keystrokes WITHOUT submitting it — see `typed-input.ts` for why
 * a Claude Code composer must not receive its prompt as a paste.
 */
export const sendTypedText = async (
  sessionName: string,
  content: string,
): Promise<void> => {
  await exitCopyMode(sessionName);
  for (const step of planTypedInput(content)) {
    const keys = step.kind === 'newline' ? ['C-j'] : ['-l', '--', step.text];
    await runTmux(sessionName, ['send-keys', '-t', sessionName, ...keys]);
    await sleep(TYPED_CHUNK_GAP_MS);
  }
};

/** Press Enter once: the retry for a composer that kept its text (L37). */
export const pressEnter = async (sessionName: string): Promise<void> => {
  await runTmux(sessionName, ['send-keys', '-t', sessionName, 'Enter']);
};

/** Press Enter twice (handles Claude Code long input confirmation) */
export const submitComposer = async (sessionName: string): Promise<void> => {
  await runTmux(sessionName, ['send-keys', '-t', sessionName, 'Enter']);
  await sleep(600);
  await runTmux(sessionName, ['send-keys', '-t', sessionName, 'Enter']);
};

/** Send text via bracketed paste mode and submit it */
export const sendBracketedPaste = async (
  sessionName: string,
  content: string,
): Promise<void> => {
  await sendBracketedPasteText(sessionName, content);
  await submitComposer(sessionName);
};


export interface IPaneDetailInfo {
  cwd: string | null;
  command: string | null;
  pid: number | null;
  width: number | null;
  height: number | null;
  sessionCreated: number | null;
}

export const getPaneDetailInfo = async (
  sessionName: string,
): Promise<IPaneDetailInfo> => {
  try {
    const remote = !!(await sessionHostOf(sessionName));
    const { stdout } = await runTmux(sessionName, [
      'display-message', '-p', '-t', sessionName,
      '#{pane_current_path}\t#{pane_current_command}\t#{pane_pid}\t#{pane_width}\t#{pane_height}\t#{session_created}',
    ]);
    const [cwdStr, command, pidStr, widthStr, heightStr, createdStr] = stdout.trim().split('\t');
    return {
      cwd: cwdStr || null,
      command: command || null,
      pid: !remote && pidStr ? parseInt(pidStr, 10) || null : null,
      width: widthStr ? parseInt(widthStr, 10) || null : null,
      height: heightStr ? parseInt(heightStr, 10) || null : null,
      sessionCreated: createdStr ? parseInt(createdStr, 10) || null : null,
    };
  } catch {
    return { cwd: null, command: null, pid: null, width: null, height: null, sessionCreated: null };
  }
};

const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'perl', 'deno', 'bun']);

const cleanCommandLine = (raw: string): string => {
  const parts = raw.split(/\s+/);
  if (parts.length === 0) return raw;

  parts[0] = path.basename(parts[0]);

  if (INTERPRETERS.has(parts[0]) && parts.length > 1) {
    const scriptName = path.basename(parts[1]).replace(/\.(c|m)?js$/, '');
    parts.splice(0, 2, scriptName);
  }

  return parts.join(' ');
};

export const killServer = async (): Promise<void> => {
  try {
    await execFile(
      'tmux',
      ['-L', TMUX_SOCKET, 'kill-server'],
      { timeout: CMD_TIMEOUT },
    );
    log.debug('tmux server killed');
  } catch {
    // Server may not be running
  }
};

/** A TUI's horizontal box rule — `────────` in any of the dash characters. */
const COMPOSER_RULE = /^\s*[─━—\-_]{8,}\s*$/;

/**
 * The pane lines that belong to the input box, which is the region between the
 * LAST two box rules a TUI drew.
 *
 * Bottom-of-pane proximity is not enough on its own. An agent that queues a
 * prompt arriving mid-turn echoes it a line or two ABOVE its input box —
 * `❯ <the message>` with the marker and everything — and the box below still
 * holds only a placeholder. Read by proximity, that echo is indistinguishable
 * from a stranded paste; read by region, it is plainly outside the composer.
 *
 * Falls back to the bottom of the pane for a TUI that draws no rules at all.
 */
const composerRegion = (lines: string[]): string[] => {
  const rules: number[] = [];
  for (let i = lines.length - 1; i >= 0 && rules.length < 2; i -= 1) {
    if (COMPOSER_RULE.test(lines[i])) rules.push(i);
  }
  if (rules.length < 2) return lines.slice(-8);
  const [bottom, top] = rules;
  return lines.slice(top + 1, bottom);
};

/**
 * Whether `content` is still sitting UNSUBMITTED in the composer of
 * `sessionName`, best-effort.
 *
 * `sendBracketedPaste` pastes and then presses Enter, but an agent TUI that is
 * mid-turn can swallow that Enter: the text stays in the composer and the send
 * reports success. What the operator sees later is a line they did not type
 * waiting in a worker's input box — and the next Enter from ANY source submits
 * it. That is how a stray `commit this` reaches a worker that was told never to
 * run git.
 *
 * Detection is deliberately narrow. It looks only inside the input box (see
 * {@link composerRegion}), and only at lines carrying a composer marker (`>`,
 * `❯`, or the box edge), so neither a transcript echo above nor a queued-message
 * echo just outside the box reads as pending. It answers false when it cannot
 * tell — a capture failure is not evidence of a stranded paste.
 */
export const isPaneShowingPendingContent = (pane: string, content: string): boolean => {
  // The first line is what a multi-line paste leaves visible on the prompt row.
  const needle = content.trim().split('\n')[0].trim().slice(0, 40);
  if (needle.length < 3) return false;
  return composerRegion(pane.split('\n'))
    .some((line) => /[>❯│|]/.test(line) && line.includes(needle));
};

const squash = (text: string): string => text.replace(/\s+/g, '');

/**
 * Whether the WHOLE first line of `content` sits unsubmitted in the input box
 * (review r1 finding 5). Every watchdog nudge starts
 * `[orchestrator-watchdog] worker tab-… (…)`, so the 40-character needle of
 * {@link isPaneShowingPendingContent} also matches a DIFFERENT stranded nudge
 * from the same worker. Here the box's lines are joined without their marker
 * and edge characters, and whitespace is ignored on both sides, so a line the
 * TUI wrapped still matches and a different line never does. With no drawn
 * box (fewer than two rules), one marker line must hold the whole line.
 */
export const isPaneShowingPendingLine = (pane: string, content: string): boolean => {
  const needle = squash(content.trim().split('\n')[0]);
  if (needle.length < 3) return false;
  const lines = pane.split('\n');
  const rules = lines.filter((line) => COMPOSER_RULE.test(line)).length;
  if (rules < 2) {
    return lines.slice(-8).some((line) => /[>❯│|]/.test(line) && squash(line).includes(needle));
  }
  const box = composerRegion(lines).map((line) => line.replace(/^[\s│|]*(?:[❯>][\s\u00a0]?)?/, '').replace(/[\s│|]*$/, ''));
  return squash(box.join('')).includes(needle);
};

/**
 * What the input box holds, read against one line we typed (PMUX-NOTE-DELIVERY round 2). Whitespace is ignored, so a
 * wrapped line still reads whole, but nothing else is: `exact` is the line and nothing more; `with-other-text` is the
 * line plus text before, after or around it; `other-text` is text that does not hold the whole line (a person typed
 * inside it, or the line is gone and their draft is there); `empty` is an empty box. With no drawn box (fewer than two
 * rules) only one marker line can be read: `exact` or `with-other-text` when it holds the line, else `unknown`.
 */
export type TComposerHolds = 'exact' | 'with-other-text' | 'other-text' | 'empty' | 'unknown';

const stripBoxLine = (line: string): string => line.replace(/^[\s│|]*(?:[❯>][\s\u00a0]?)?/, '').replace(/[\s│|]*$/, '');

export const composerHolds = (pane: string, content: string): TComposerHolds => {
  const needle = squash(content.trim().split('\n')[0]);
  const lines = pane.split('\n');
  if (lines.filter((line) => COMPOSER_RULE.test(line)).length < 2) {
    const marked = lines.slice(-8).filter((line) => /[>❯│|]/.test(line) && squash(line).includes(needle));
    if (needle.length < 3 || marked.length === 0) return 'unknown';
    return squash(stripBoxLine(marked[marked.length - 1])) === needle ? 'exact' : 'with-other-text';
  }
  const box = squash(composerRegion(lines).map(stripBoxLine).join(''));
  if (box === '') return 'empty';
  if (box === needle) return 'exact';
  return needle.length >= 3 && box.includes(needle) ? 'with-other-text' : 'other-text';
};

/** The capture behind {@link isPaneShowingPendingLine}; false when the pane cannot be read. */
export const isLinePendingInComposer = async (sessionName: string, content: string): Promise<boolean> => {
  const pane = await capturePaneContent(sessionName);
  if (!pane) return false;
  return isPaneShowingPendingLine(pane, content);
};

export const isContentPendingInComposer = async (
  sessionName: string,
  content: string,
): Promise<boolean> => {
  const pane = await capturePaneContent(sessionName);
  if (!pane) return false;
  return isPaneShowingPendingContent(pane, content);
};

export interface ICaptureOptions {
  /** Keep the SGR escapes (`-e`), so a reader can tell dim suggestion text from typed text. */
  escapes?: boolean;
}

export const capturePaneContent = async (sessionName: string, opts: ICaptureOptions = {}): Promise<string | null> => {
  try {
    const { stdout } = await runTmux(sessionName, ['capture-pane', '-p', ...(opts.escapes ? ['-e'] : []), '-t', sessionName]);
    return stdout;
  } catch {
    return null;
  }
};

/** The visible pane with its SGR escapes (`-e`) and wrapped lines joined (`-J`). */
export const capturePaneContentAnsi = async (sessionName: string): Promise<string | null> => {
  try {
    const { stdout } = await runTmux(sessionName, ['capture-pane', '-p', '-e', '-J', '-t', sessionName]);
    return stdout;
  } catch {
    return null;
  }
};

export const capturePaneContentWithHistory = async (
  sessionName: string,
  historyLines: number,
  opts: ICaptureOptions = {},
): Promise<string | null> => {
  try {
    const { stdout } = await runTmux(sessionName, ['capture-pane', '-p', ...(opts.escapes ? ['-e'] : []), '-S', `-${historyLines}`, '-t', sessionName]);
    return stdout;
  } catch {
    return null;
  }
};

/**
 * Permanently restores an unattached tmux window that was previously crushed below a usable
 * agent composer height (for example 205x1 from a collapsed panel). Leaves attached or already
 * usable windows untouched; unsets `window-size` afterward so future browser attaches still resize.
 */
export const healCollapsedDetachedPane = async (sessionName: string): Promise<boolean> => {
  try {
    const { stdout } = await runTmux(sessionName, [
      'display-message', '-p', '-t', sessionName, '#{session_attached} #{pane_width} #{pane_height}',
    ]);
    const parts = stdout.trim().split(/\s+/);
    const attached = parseInt(parts[0] ?? '', 10);
    const width = parseInt(parts[1] ?? '', 10);
    const height = parseInt(parts[2] ?? '', 10);
    if (!Number.isFinite(attached) || !Number.isFinite(width) || !Number.isFinite(height)) return false;
    if (attached > 0) return false;
    if (width >= MIN_USABLE_COLS && height >= MIN_USABLE_ROWS) return false;

    const targetCols = width >= MIN_USABLE_COLS ? width : DEFAULT_TERMINAL_COLS;
    const targetRows = height >= MIN_USABLE_ROWS ? height : DEFAULT_TERMINAL_ROWS;
    await runTmux(sessionName, ['resize-window', '-t', sessionName, '-x', String(targetCols), '-y', String(targetRows)]);
    await runTmux(sessionName, ['set-window-option', '-u', '-t', sessionName, 'window-size']).catch(() => {});
    log.info({ sessionName, from: `${width}x${height}`, to: `${targetCols}x${targetRows}` }, 'healed collapsed detached pane');
    return true;
  } catch {
    return false;
  }
};

/**
 * Every descendant of `rootPid`, level by level; null when a list of children could not be read (later_reap_protected_set).
 * A part of the tree is never the tree: a reap would take a process it missed for none, and the reaper's protected set
 * (the server's own descendants) would miss one. A process that ends during the walk has no children ([]).
 */
export const getDescendantPids = async (rootPid: number): Promise<number[] | null> => {
  const seen = new Set<number>([rootPid]);
  const all: number[] = [];
  let frontier = [rootPid];
  while (frontier.length > 0) {
    const lists = await Promise.all(frontier.map((pid) => readChildPids(pid)));
    if (lists.some((list) => list === null)) return null;
    frontier = (lists as number[][]).flat().filter((pid) => !seen.has(pid) && seen.add(pid));
    all.push(...frontier);
  }
  return all;
};

const getListeningPortsLinux = async (pids: number[]): Promise<number[]> => {
  try {
    const pidSet = new Set(pids);
    const { stdout } = await execFile('ss', ['-tlnp'], { timeout: CMD_TIMEOUT });
    const ports = new Set<number>();
    for (const line of stdout.split('\n')) {
      const pidMatch = line.match(/pid=(\d+)/g);
      if (!pidMatch) continue;
      const hasPid = pidMatch.some((m) => pidSet.has(parseInt(m.replace('pid=', ''), 10)));
      if (!hasPid) continue;
      const portMatch = line.match(/:(\d+)\s/);
      if (portMatch) ports.add(parseInt(portMatch[1], 10));
    }
    return [...ports].sort((a, b) => a - b);
  } catch {
    return [];
  }
};

export const getListeningPorts = async (shellPid: number): Promise<number[]> => {
  // A walk that could not be read shows no ports, as a failed `ss` does: the terminal status is a display only, and the
  // next poll reads again. Nothing is signalled on it.
  const pids = await getDescendantPids(shellPid);
  if (!pids || pids.length === 0) return [];

  if (isLinux) return getListeningPortsLinux(pids);

  try {
    const { stdout } = await execFile(
      'lsof',
      ['-a', '-p', pids.join(','), '-i', '-sTCP:LISTEN', '-P', '-Fn'],
      { timeout: CMD_TIMEOUT },
    );
    const ports = new Set<number>();
    for (const line of stdout.split('\n')) {
      if (line.startsWith('n')) {
        const match = line.match(/:(\d+)$/);
        if (match) ports.add(parseInt(match[1], 10));
      }
    }
    return [...ports].sort((a, b) => a - b);
  } catch {
    return [];
  }
};

export const getLastCommand = async (sessionName: string): Promise<string | null> => {
  const shellPid = await getSessionPanePid(sessionName);
  if (!shellPid) return null;

  try {
    const { stdout: pgrepOut } = await execFile(
      'pgrep', ['-n', '-P', String(shellPid)],
      { timeout: CMD_TIMEOUT },
    );
    const childPid = pgrepOut.trim();
    if (!childPid) return null;

    const args = await getProcessArgs(childPid, { timeoutMs: CMD_TIMEOUT });
    if (!args) return null;

    return cleanCommandLine(args);
  } catch {
    return null;
  }
};

/** Exact target lookup; only tmux's explicit exact-target absence is positive absence. */
export const observeSessionStrict = async (sessionName: string): Promise<
  | { state: 'present'; panePid: number; identity: string }
  | { state: 'absent' | 'unknown'; reason: string }
> => {
  try {
    const host = await sessionHostOf(sessionName);
    const { stdout } = await runTmux(sessionName, ['list-panes', '-t', `=${sessionName}`, '-F', '#{session_name}\t#{pane_id}\t#{pane_pid}']);
    // Its pid names another host's process: there is no local identity to prove (ADR-0022 §6).
    if (host) return { state: 'unknown', reason: `session runs on remote host ${host}; no local process identity` };
    const lines = stdout.trim().split('\n');
    const [name, pane, pid] = lines[0].split('\t');
    if (lines.length !== 1 || name !== sessionName || !pane || !/^\d+$/.test(pid) || Number(pid) <= 0) return { state: 'unknown', reason: 'session identity changed or is ambiguous' };
    return { state: 'present', panePid: Number(pid), identity: `${name}:${pane}:${pid}` };
  } catch (error) {
    // On a remote host the closed session can be the server's last: tmux then answers "no server
    // running on" (review r3 B2). Any of tmux's own absence lines, never an ssh failure, is absence.
    if (await sessionHostOf(sessionName)) {
      return isTmuxAbsence(error)
        ? { state: 'absent', reason: 'tmux on the remote host reported the session or its server absent' }
        : { state: 'unknown', reason: 'remote host did not answer or did not prove session absence' };
    }
    const failure = error as { code?: unknown; stderr?: string; killed?: boolean; signal?: unknown };
    const diagnostic = failure.stderr?.trim();
    if (failure.code === 1 && !failure.killed && !failure.signal
      && (diagnostic === `can't find session: ${sessionName}` || diagnostic === `can't find window: ${sessionName}`)) {
      return { state: 'absent', reason: 'tmux positively reported the exact target absent' };
    }
    return { state: 'unknown', reason: 'tmux unavailable, timed out, or did not prove session absence' };
  }
};

/**
 * A tab gone from the layout is closed only when no session of it survives.
 * Its pane is unknown, so every `pt-<ws>-<pane>-<tab>` session is a match;
 * only a readable listing (or tmux's explicit no-server reply) proves absence.
 */
export const observeTabSessionsStrict = async (wsId: string, tabId: string): Promise<
  | { state: 'absent' | 'unknown'; reason: string }
  | { state: 'present'; sessions: string[] }
> => {
  let names: string[];
  try {
    const { stdout } = await execFile('tmux', ['-L', TMUX_SOCKET, 'ls', '-F', '#{session_name}'], { timeout: CMD_TIMEOUT });
    names = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  } catch (error) {
    const failure = error as { code?: unknown; stderr?: string; killed?: boolean; signal?: unknown };
    if (failure.code === 1 && !failure.killed && !failure.signal && failure.stderr?.trim().startsWith('no server running on ')) {
      return { state: 'absent', reason: 'tmux positively reported no server' };
    }
    return { state: 'unknown', reason: 'tmux unavailable, timed out, or did not list sessions' };
  }
  const sessions = names.filter((name) => name.startsWith(`pt-${wsId}-`) && name.endsWith(`-${tabId}`));
  return sessions.length
    ? { state: 'present', sessions }
    : { state: 'absent', reason: 'no tmux session of the tab survives' };
};

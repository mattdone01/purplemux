import path from 'path';
import { runnerGateUid } from '@/lib/agent-side/runner-server';

type TEnv = Readonly<Record<string, string | undefined>>;

/**
 * The uid tmux runs as: the agents' uid in service-user mode (PMUX_AGENT_UID, the uid the runner gate holds the runner
 * to), else the server's own.
 */
export const tmuxUidOf = (agentUid: string | undefined, ownUid: number): number => {
  const gate = runnerGateUid(agentUid, ownUid);
  return 'uid' in gate ? gate.uid : ownUid;
};

/** The folder of a tmux socket that the server itself runs tmux for: its TMUX_TMPDIR (else /tmp) and its own uid. */
export const ownTmuxSocketDir = (env: TEnv, ownUid: number): string => path.join(env.TMUX_TMPDIR || '/tmp', `tmux-${ownUid}`);

/**
 * The folder of the agents' tmux socket (later_S8a4_notes item 2). In service-user mode (PMUX_AGENT_UID names the
 * agents' uid, read as the runner gate reads it) the runner runs tmux as that uid, and it refuses a non-empty
 * TMUX_TMPDIR (S8a-4): the folder is /tmp/tmux-<agent uid>, never one built from the server's uid or TMUX_TMPDIR.
 * With no usable agent uid the server runs tmux itself, so the folder is its own.
 */
export const agentTmuxSocketDir = (env: TEnv, ownUid: number): string => {
  const uid = tmuxUidOf(env.PMUX_AGENT_UID, ownUid);
  return uid === ownUid ? ownTmuxSocketDir(env, ownUid) : path.join('/tmp', `tmux-${uid}`);
};

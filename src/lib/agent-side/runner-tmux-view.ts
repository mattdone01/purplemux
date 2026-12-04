// The runner's start guard (S8a-4 ruling): the runner runs every tmux command with its own environment, and tmux finds
// its server in `${TMUX_TMPDIR:-/tmp}/tmux-<uid>/purple`. The live tmux server of a host listens under /tmp (measured
// on mdserver1: /tmp/tmux-1000/purple), and the unit leaves TMUX_TMPDIR unset. A runner that looked in another folder
// would find no server: each session would read as gone, and its tab would close with 1000. It refuses to start
// instead, with exit 3, which the unit does not restart; the web side then retries its terminals (4001).
//
// The ruling's second step, a stat of /tmp beside the user manager's view (/proc/<ppid>/root/tmp), is not taken: that
// view is closed to the agents' own uid (EACCES on mdserver1, ptrace_scope 1). A private /tmp is PF13's to refuse.

/** The exit code of a runner that refuses to start: the unit's RestartPreventExitStatus. */
export const RUNNER_REFUSED_EXIT = 3;

export interface IRunnerTmuxViewProblem {
  reason: string;
  measured: string;
  expected: string;
}

/** Why the runner must not start, or null. tmux reads an empty TMUX_TMPDIR as unset, so an empty value passes. */
export const runnerTmuxViewProblem = (env: Readonly<Record<string, string | undefined>>): IRunnerTmuxViewProblem | null => {
  const value = env.TMUX_TMPDIR;
  if (value === undefined || value === '') return null;
  return {
    reason: 'TMUX_TMPDIR is set, so tmux would look for its server outside /tmp, where the live one listens',
    measured: `TMUX_TMPDIR=${value}`,
    expected: 'TMUX_TMPDIR unset (the unit has UnsetEnvironment=TMUX_TMPDIR)',
  };
};

import './src/lib/pristine-env';
import { startRunner } from './src/lib/agent-side/runner';
import { RUNNER_SOCKET_PATH } from './src/lib/agent-side/runner-server';
import { RUNNER_REFUSED_EXIT, runnerStartProblem } from './src/lib/agent-side/runner-tmux-view';

// The runner's entry (service-user mode, S5c): it runs as the agents' user, dials the server's socket, and runs what
// the server asks on this process's local agent side. Its log lines go to stderr, one JSON object each.

const log = (event: string, fields: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
};

// Before the first dial: a runner that would look for tmux in another folder or another /tmp than the live server's
// refuses (S8a-4: TMUX_TMPDIR, a sandbox, then the live server's own view). A listener that is not the agents' server
// gives a note.
const view = runnerStartProblem(process.env, process.getuid?.() ?? -1, { note: (note) => log('runner-tmux-view-note', { note }) });
if (view) {
  log('runner-tmux-view-refused', { ...view });
  process.exit(RUNNER_REFUSED_EXIT);
}

const runner = startRunner({ socketPath: process.env.PMUX_RUNNER_SOCKET || RUNNER_SOCKET_PATH, log });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    runner.stop();
    process.exit(0);
  });
}

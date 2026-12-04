import './src/lib/pristine-env';
import { startRunner } from './src/lib/agent-side/runner';
import { RUNNER_SOCKET_PATH } from './src/lib/agent-side/runner-server';

// The runner's entry (service-user mode, S5c): it runs as the agents' user, dials the server's socket, and runs what
// the server asks on this process's local agent side. Its log lines go to stderr, one JSON object each.

const log = (event: string, fields: Record<string, unknown>): void => {
  process.stderr.write(`${JSON.stringify({ time: new Date().toISOString(), event, ...fields })}\n`);
};

const runner = startRunner({ socketPath: process.env.PMUX_RUNNER_SOCKET || RUNNER_SOCKET_PATH, log });

for (const signal of ['SIGTERM', 'SIGINT'] as const) {
  process.once(signal, () => {
    runner.stop();
    process.exit(0);
  });
}

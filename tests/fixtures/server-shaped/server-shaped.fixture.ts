// A process shaped like the single-user server (later_local_hung_fs): the agent side booted as server.ts boots it
// (bootAgentSide: the local side in this process, in the server's lanes; reportServerThreadpool as at the server's
// start), the pool this process started with, and a state file of its own. Commands on stdin, one per line; every
// answer, the lanes' log lines and a heartbeat every 250 ms on stdout. tests/unit/agent-side/local-hung-mount.test.ts runs it.
import fs from 'fs';
import readline from 'readline';
import { agentSide } from '@/lib/agent-side';
import { bootAgentSide, reportServerThreadpool, serverProcessLanes } from '@/lib/agent-side/boot';
import { loadLocalAgentSide } from '@/lib/agent-side/load-local';

const say = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

const log = (event: string, fields: Record<string, unknown>): void => say(`log ${event} ${JSON.stringify(fields)}`);
bootAgentSide(process.env, loadLocalAgentSide, (env) => serverProcessLanes(env, log));
reportServerThreadpool(log);
setInterval(() => say(`beat ${Date.now()}`), 250);

const run = (label: string, call: Promise<unknown>): void => {
  const started = Date.now();
  call.then(
    () => say(`answer ${label} ok ${Date.now() - started}`),
    (error: { code?: string }) => say(`answer ${label} ${error?.code ?? 'error'} ${Date.now() - started}`),
  );
};

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const [command, target, label] = line.split(' ');
  if (command === 'stat') run(label, agentSide().files.stat(target));
  if (command === 'own') run(label, fs.promises.readFile(target));
  if (command === 'watch') {
    const watch = agentSide().watch({ path: target, kind: 'dir' }, { onChange: () => {} });
    run(label, watch.ready.finally(() => watch.close()));
  }
  if (command === 'exec') run(label, agentSide().exec({ file: '/bin/true', args: [], timeoutMs: 3_000, maxBuffer: 1024 }));
});
say('ready');

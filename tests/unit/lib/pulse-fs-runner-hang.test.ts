import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setAgentSide } from '@/lib/agent-side';
import { LOCAL_AGENT_SIDE } from '@/lib/agent-side/local';
import { configurePulseFsForTests, pulseFs, pulseFsInFlight, resetPulseFsForTests } from '@/lib/pulse-fs';

// Review probe: emulate the runner. A call on the hung mount never ends in the runner (a threadpool thread stays
// blocked); the server-side client (runner-side.ts submit) rejects it ETIMEDOUT at its answer deadline (FILE_ANSWER_MS).
const RUNNER_DEADLINE_MS = 400;
let runnerHeld = 0;

const runnerLike = (mount: string): void => {
  const files = LOCAL_AGENT_SIDE.files;
  const wrap = (name: 'stat' | 'list' | 'tail' | 'realpath') => ((file: string, ...rest: unknown[]) => {
    if (!path.resolve(file).startsWith(mount)) return (files[name] as (...a: unknown[]) => Promise<unknown>)(file, ...rest);
    runnerHeld += 1; // the runner's op on the hung mount: it never returns
    // As runner-side.ts abandons it: ETIMEDOUT with `held`, which settles only at a late answer or the end of the
    // connection; neither comes here.
    return new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('no answer from the runner'), {
      code: 'ETIMEDOUT', held: new Promise<void>(() => {}),
    })), RUNNER_DEADLINE_MS));
  });
  setAgentSide({ ...LOCAL_AGENT_SIDE, files: { ...files, stat: wrap('stat'), list: wrap('list'), tail: wrap('tail'), realpath: wrap('realpath') } as typeof files });
};

afterEach(() => { resetPulseFsForTests(); setAgentSide(null); });

describe('review: a hung mount behind the runner', () => {
  it('keeps the calls the runner still holds at the guarded bound (2)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rev-hang-'));
    const mount = path.join(root, 'mount');
    fs.mkdirSync(mount);
    configurePulseFsForTests({ mounts: [mount], callTimeoutMs: 100 });
    runnerLike(mount);
    const errors = new Map<string, number>();
    const until = performance.now() + 3000;
    while (performance.now() < until) {
      void pulseFs.stat(path.join(mount, 'x')).catch((e: Error) => errors.set(e.name, (errors.get(e.name) ?? 0) + 1));
      await new Promise((r) => setTimeout(r, 20));
    }
    console.log('runnerHeld', runnerHeld, 'clientInFlight', pulseFsInFlight(), Object.fromEntries(errors));
    expect(runnerHeld).toBeLessThanOrEqual(2);
  }, 10_000);
});

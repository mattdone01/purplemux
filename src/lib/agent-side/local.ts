import * as cp from 'child_process';
import * as pty from 'node-pty';
import { StringDecoder } from 'string_decoder';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { LOCAL_PROC } from '@/lib/agent-side/local-proc';
import { localSignal, localWatch } from '@/lib/agent-side/local-watch';
import { childEnv } from '@/lib/child-env';
import { agentCwdOf, agentEnvOf, agentHomeCwd } from '@/lib/agent-side/env';
import type {
  IAgentExecError,
  IAgentExecRequest,
  IAgentExecResult,
  IAgentProcess,
  IAgentProcessRequest,
  IAgentPty,
  IAgentPtyRequest,
  IAgentSide,
} from '@/lib/agent-side/types';

// The local agent side: the server's own process runs the command, as before S5. This is the only server module that
// loads child_process or node-pty (tests/unit/lib/child-process-sites.test.ts). Every child gets `childEnv(...)`: the
// side's own environment with the request's changes, without a credential (S2; agent-side/env.ts).

const timedOutError = (timeoutMs: number, signal: NodeJS.Signals): IAgentExecError =>
  Object.assign(new Error(`Command timed out after ${timeoutMs} ms`), { code: 'ETIMEDOUT', killed: true, signal }) as IAgentExecError;

const exec = (request: IAgentExecRequest): Promise<IAgentExecResult> =>
  new Promise((resolve, reject) => {
    const encoding = request.encoding === 'buffer' ? 'buffer' : 'utf-8';
    const child = cp.execFile(
      request.file,
      [...request.args],
      {
        cwd: agentCwdOf(request.cwd),
        env: childEnv(agentEnvOf(request.envBase, request.env)),
        timeout: request.timeoutMs,
        maxBuffer: request.maxBuffer,
        encoding,
      },
      (error: cp.ExecFileException | null, stdout: string | Buffer, stderr: string | Buffer) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }) as IAgentExecError);
          return;
        }
        // The timeout's SIGTERM went out, and the child exited 0 on it, as a tmux client does. Node calls that a success.
        // A call that reached its timeout is never an answer: it fails here as it does in execBounded.
        if (child.killed) {
          reject(Object.assign(timedOutError(request.timeoutMs, 'SIGTERM'), { stdout, stderr, exitedZeroAfterTimeout: true }));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
    child.stdin?.on('error', () => {});
    child.stdin?.end(request.input ?? '');
  });

/**
 * The runner's exec (review r1 F1). The child leads its own process group (spawn `detached`; execFile does not pass that
 * option on). At the timeout the group gets SIGTERM; a group still there `graceMs` later gets SIGKILL, the pipes are
 * dropped, and the call rejects ETIMEDOUT at once. So a child that ignores SIGTERM, or a grandchild that holds a pipe,
 * cannot keep the call open. Output past maxBuffer ends the group too, as execFile does for its child. The server's own
 * exec is `exec` above: it signals its child only, and waits for it.
 */
export const execBounded = (request: IAgentExecRequest, graceMs: number): Promise<IAgentExecResult> =>
  new Promise((resolve, reject) => {
    const text = request.encoding !== 'buffer';
    const bytes: [Buffer[], Buffer[]] = [[], []];
    const sizes = [0, 0];
    const texts = ['', ''];
    const decoders = [new StringDecoder('utf8'), new StringDecoder('utf8')];
    let overflow: IAgentExecError | null = null;
    let timedOutWith: NodeJS.Signals | null = null;
    let settled = false;
    const output = (): IAgentExecResult => (text
      ? { stdout: texts[0], stderr: texts[1] }
      : { stdout: Buffer.concat(bytes[0]), stderr: Buffer.concat(bytes[1]) });
    const finish = (error: IAgentExecError | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(term);
      clearTimeout(kill);
      if (error) reject(Object.assign(error, output()));
      else resolve(output());
    };
    const child = cp.spawn(request.file, [...request.args], {
      cwd: agentCwdOf(request.cwd),
      env: childEnv(agentEnvOf(request.envBase, request.env)),
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const group = (signal: NodeJS.Signals): void => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        // ESRCH: the group has already gone.
      }
    };
    // As execFile: text counts its bytes against maxBuffer, and the overflow cuts the chunk at that many characters.
    const takeText = (index: 0 | 1, decoded: string): void => {
      if (overflow || !decoded) return;
      const length = Buffer.byteLength(decoded, 'utf-8');
      sizes[index] += length;
      if (sizes[index] <= request.maxBuffer) {
        texts[index] += decoded;
        return;
      }
      texts[index] += decoded.slice(0, request.maxBuffer - (sizes[index] - length));
      overflowed(index);
    };
    const overflowed = (index: 0 | 1): void => {
      overflow = Object.assign(new RangeError(`${index === 0 ? 'stdout' : 'stderr'} maxBuffer length exceeded`), {
        code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
      }) as IAgentExecError;
      group('SIGTERM');
    };
    const take = (index: 0 | 1) => (chunk: Buffer): void => {
      if (overflow) return;
      if (text) {
        takeText(index, decoders[index].write(chunk));
        return;
      }
      const room = request.maxBuffer - sizes[index];
      bytes[index].push(chunk.subarray(0, room));
      sizes[index] += Math.min(room, chunk.length);
      if (chunk.length > room) overflowed(index);
    };
    child.stdout?.on('data', take(0));
    child.stderr?.on('data', take(1));
    child.on('error', (error) => finish(error as IAgentExecError));
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (text) for (const index of [0, 1] as const) takeText(index, decoders[index].end());
      if (timedOutWith) finish(timedOutError(request.timeoutMs, timedOutWith));
      // As execFile: an overflow reports neither `killed` nor `signal`, so no caller reads it as a timeout.
      else if (overflow) finish(overflow);
      else if (code === 0 && signal === null) finish(null);
      else {
        const failed = new Error(`Command failed: ${[request.file, ...request.args].join(' ')}`.slice(0, 4096));
        finish(Object.assign(failed, { code, killed: false, signal }) as IAgentExecError);
      }
    });
    const term = setTimeout(() => {
      timedOutWith = 'SIGTERM';
      group('SIGTERM');
    }, request.timeoutMs);
    const kill = setTimeout(() => {
      timedOutWith = 'SIGKILL';
      group('SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
      finish(timedOutError(request.timeoutMs, 'SIGKILL'));
    }, request.timeoutMs + graceMs);
    child.stdin?.on('error', () => {});
    child.stdin?.end(request.input ?? '');
  });

const processOf = (request: IAgentProcessRequest): IAgentProcess => {
  const child = cp.spawn(request.file, [...request.args], {
    cwd: agentCwdOf(request.cwd),
    env: childEnv(agentEnvOf(request.envBase, request.env)),
    detached: request.detached ?? false,
    stdio: [request.stdin ?? 'pipe', 'pipe', 'pipe'],
  });
  return {
    get pid() {
      return child.pid;
    },
    onStdout: (listener) => {
      child.stdout?.on('data', listener);
    },
    onStderr: (listener) => {
      child.stderr?.on('data', listener);
    },
    onExit: (listener) => {
      child.on('close', listener);
    },
    onError: (listener) => {
      child.on('error', listener);
      child.stdin?.on('error', listener);
    },
    write: (data) => {
      child.stdin?.write(data);
    },
    end: () => {
      child.stdin?.end();
    },
    signal: (signal) => {
      if (!child.pid) return;
      try {
        if (request.detached) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        // ESRCH: the child or its group has already exited.
      }
    },
    release: () => {
      child.stdout?.destroy();
      child.stderr?.destroy();
    },
    pause: () => {
      child.stdout?.pause();
      child.stderr?.pause();
    },
    resume: () => {
      child.stdout?.resume();
      child.stderr?.resume();
    },
  };
};

const ptyOf = (request: IAgentPtyRequest): IAgentPty => {
  const term = pty.spawn(request.file, [...request.args], {
    name: request.name ?? 'xterm-256color',
    cols: request.cols,
    rows: request.rows,
    cwd: request.cwd ?? agentHomeCwd(),
    env: childEnv(agentEnvOf(request.envBase, request.env)),
  });
  return {
    get pid() {
      return term.pid;
    },
    onData: (listener) => term.onData(listener),
    onExit: (listener) => term.onExit(listener),
    write: (data) => term.write(data),
    resize: (cols, rows) => term.resize(cols, rows),
    pause: () => term.pause(),
    resume: () => term.resume(),
    kill: (signal) => term.kill(signal),
    destroy: () => {
      const destroyable = term as pty.IPty & { destroy?: () => void };
      if (typeof destroyable.destroy === 'function') destroyable.destroy();
      else term.kill();
    },
  };
};

export const LOCAL_AGENT_SIDE: IAgentSide = {
  kind: 'local',
  isLive: () => true,
  exec,
  process: processOf,
  pty: ptyOf,
  files: LOCAL_AGENT_FILES,
  watch: localWatch,
  signal: localSignal,
  proc: LOCAL_PROC.proc,
  procFind: LOCAL_PROC.procFind,
};

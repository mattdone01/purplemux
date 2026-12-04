import * as cp from 'child_process';
import * as pty from 'node-pty';
import { childEnv } from '@/lib/child-env';
import { agentCwdOf, agentEnvOf, agentHomeCwd, sendAgentSignal } from '@/lib/agent-side/env';
import type {
  IAgentExecError,
  IAgentExecRequest,
  IAgentExecResult,
  IAgentProcess,
  IAgentProcessRequest,
  IAgentPty,
  IAgentPtyRequest,
  IAgentSide,
  IAgentSignalRequest,
} from '@/lib/agent-side/types';

// The local agent side: the server's own process runs the command, as before S5. This is the only server module that
// loads child_process or node-pty (tests/unit/lib/child-process-sites.test.ts). Every child gets `childEnv(...)`: the
// side's own environment with the request's changes, without a credential (S2; agent-side/env.ts).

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
        resolve({ stdout, stderr });
      },
    );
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

const signal = async (request: IAgentSignalRequest): Promise<void> => {
  sendAgentSignal(request);
};

export const LOCAL_AGENT_SIDE: IAgentSide = {
  kind: 'local',
  exec,
  process: processOf,
  pty: ptyOf,
  signal,
};

import * as cp from 'child_process';
import * as pty from 'node-pty';
import { LOCAL_AGENT_FILES } from '@/lib/agent-side/local-files';
import { localSignal, localWatch } from '@/lib/agent-side/local-watch';
import { childEnv } from '@/lib/child-env';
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
// given environment, or this process's, without a credential (S2).

const exec = (request: IAgentExecRequest): Promise<IAgentExecResult> =>
  new Promise((resolve, reject) => {
    const encoding = request.encoding === 'buffer' ? 'buffer' : 'utf-8';
    const child = cp.execFile(
      request.file,
      [...request.args],
      {
        cwd: request.cwd,
        env: childEnv(request.env ?? process.env),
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
    cwd: request.cwd,
    env: childEnv(request.env ?? process.env),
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
  };
};

const ptyOf = (request: IAgentPtyRequest): IAgentPty => {
  const term = pty.spawn(request.file, [...request.args], {
    name: request.name ?? 'xterm-256color',
    cols: request.cols,
    rows: request.rows,
    cwd: request.cwd,
    env: childEnv(request.env ?? process.env),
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
  exec,
  process: processOf,
  pty: ptyOf,
  files: LOCAL_AGENT_FILES,
  watch: localWatch,
  signal: localSignal,
};

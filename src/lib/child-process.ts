import { promisify } from 'util';
import { agentSide } from '@/lib/agent-side';
import type { IAgentExecError, IAgentExecRequest } from '@/lib/agent-side/types';

// The server's `execFile`, with Node's call forms, on the agent side (S5a). Every command the server runs goes through
// `agentSide().exec`: the local side today (S2: `childEnv` drops the credentials there), a runner in service-user mode.
// The call returns nothing: a caller that needs stdin passes `input` to `agentSide().exec` itself
// (tests/unit/lib/child-process-sites.test.ts refuses a use of the returned value).

type TExecCallback = (error: IAgentExecError | null, stdout: string | Buffer, stderr: string | Buffer) => void;

interface IExecFileOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
  maxBuffer?: number;
  encoding?: BufferEncoding | 'buffer' | null;
}

const isOptions = (value: unknown): value is IExecFileOptions => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The request and the callback of one call, in any of Node's forms: `(file, [args], [options], [callback])`, where a
 * missing part may also be passed as undefined or null.
 */
export const execRequestOf = (args: readonly unknown[]): { request: IAgentExecRequest; callback: TExecCallback | null } => {
  const [file, ...rest] = args;
  const callback = typeof rest.at(-1) === 'function' ? (rest.pop() as TExecCallback) : null;
  const argv = rest.find((value): value is readonly unknown[] => Array.isArray(value)) ?? [];
  const options = rest.find(isOptions) ?? {};
  return {
    callback,
    request: {
      file: String(file),
      args: argv.map(String),
      cwd: options.cwd,
      env: options.env,
      timeoutMs: options.timeout,
      maxBuffer: options.maxBuffer,
      encoding: options.encoding === 'buffer' || options.encoding === null ? 'buffer' : 'utf-8',
    },
  };
};

const execFileImpl = (...args: unknown[]): void => {
  const { request, callback } = execRequestOf(args);
  agentSide().exec(request).then(
    ({ stdout, stderr }) => callback?.(null, stdout, stderr),
    (error: IAgentExecError) => callback?.(error, error.stdout ?? '', error.stderr ?? ''),
  );
};

// `promisify(execFile)` answers `{ stdout, stderr }`, as Node's does.
Object.defineProperty(execFileImpl, promisify.custom, {
  value: (...args: unknown[]) => agentSide().exec(execRequestOf(args).request),
});

/** Node's `execFile` call forms; the return value is not a child process (see above). */
export const execFile = execFileImpl as unknown as typeof import('child_process').execFile;

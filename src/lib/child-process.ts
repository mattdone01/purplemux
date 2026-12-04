import { promisify } from 'util';
import { agentSide } from '@/lib/agent-side';
import type { IAgentExecError, IAgentExecRequest, TAgentEnv, TAgentEnvBase } from '@/lib/agent-side/types';

// The server's `execFile`, with Node's call forms, on the agent side (S5a). Every command the server runs goes through
// `agentSide().exec`: the local side today (S2: `childEnv` drops the credentials there), a runner in service-user mode.
// The call returns nothing: a caller that needs stdin passes `input` to `agentSide().exec` itself
// (tests/unit/lib/child-process-sites.test.ts refuses a use of the returned value).

/** Node's default `maxBuffer` for execFile: a call that names none keeps this bound (S5a r1 F1). */
export const DEFAULT_MAX_BUFFER = 1024 * 1024;

type TExecCallback = (error: IAgentExecError | null, stdout: string | Buffer, stderr: string | Buffer) => void;
type TTextCallback = (error: IAgentExecError | null, stdout: string, stderr: string) => void;
type TBytesCallback = (error: IAgentExecError | null, stdout: Buffer, stderr: Buffer) => void;
type TArgs = readonly string[] | null | undefined;

/**
 * The options this facade reads; tsc refuses any other, so none is dropped without a word. `env` is a set of changes
 * on top of `envBase` (S5a r1 F3), and `timeout` is required: every caller names its bound.
 */
export interface IExecFileOptions {
  cwd?: string;
  envBase?: TAgentEnvBase;
  env?: TAgentEnv;
  timeout: number;
  maxBuffer?: number;
  encoding?: 'utf8' | 'utf-8' | 'buffer' | null;
}
type TBytesOptions = IExecFileOptions & { encoding: 'buffer' | null };
type TTextOptions = IExecFileOptions & { encoding?: 'utf8' | 'utf-8' };

/**
 * Node's execFile call forms, each returning void: the facade starts no child this process holds, so `.stdin` or
 * `.kill()` on the result is a type error (S5a r1 F4). `promisify(execFile)` answers `{ stdout, stderr }`.
 */
export interface IExecFileFacade {
  (file: string, options: TBytesOptions, callback: TBytesCallback): void;
  (file: string, options: TTextOptions, callback: TTextCallback): void;
  (file: string, args: TArgs, options: TBytesOptions, callback: TBytesCallback): void;
  (file: string, args: TArgs, options: TTextOptions, callback?: TTextCallback): void;
  __promisify__: {
    (file: string, args: TArgs, options: TBytesOptions): Promise<{ stdout: Buffer; stderr: Buffer }>;
    (file: string, args: TArgs, options: TTextOptions): Promise<{ stdout: string; stderr: string }>;
  };
}

const isOptions = (value: unknown): value is Partial<IExecFileOptions> => !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The request and the callback of one call, in any of Node's forms: `(file, [args], [options], [callback])`, where a
 * missing part may also be passed as undefined or null.
 */
export const execRequestOf = (args: readonly unknown[]): { request: IAgentExecRequest; callback: TExecCallback | null } => {
  const [file, ...rest] = args;
  const callback = typeof rest.at(-1) === 'function' ? (rest.pop() as TExecCallback) : null;
  const argv = rest.find((value): value is readonly unknown[] => Array.isArray(value)) ?? [];
  const options = rest.find(isOptions) ?? {};
  // tsc requires the bound; a call that still has none (plain JS, a cast) is a defect, not a command without a limit.
  if (typeof options.timeout !== 'number' || !(options.timeout > 0)) {
    throw new TypeError(`execFile ${String(file)}: a timeout in ms is required (S5a r1 F3)`);
  }
  return {
    callback,
    request: {
      file: String(file),
      args: argv.map(String),
      cwd: options.cwd,
      envBase: options.envBase,
      env: options.env,
      timeoutMs: options.timeout,
      maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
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

/** Node's `execFile` call forms; it returns nothing (see IExecFileFacade). */
export const execFile = execFileImpl as unknown as IExecFileFacade;

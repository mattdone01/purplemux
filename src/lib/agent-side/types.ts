// The agent side (S5, design §2.3): everything the server does as the agents' Unix user. With PMUX_AGENT_USER unset it
// is the local side, the same calls the server made before; in service-user mode a runner process does them (S5c).

/** A child's environment, before `childEnv` drops the credentials. */
export type TAgentEnv = Readonly<Record<string, string | undefined>>;

/** One command run to its end: argv, never a shell line (a caller that wants a shell passes `sh -c` itself). */
export interface IAgentExecRequest {
  file: string;
  args: readonly string[];
  cwd?: string;
  /** The child's environment before `childEnv` drops the credentials; this process's own when absent. */
  env?: TAgentEnv;
  /** Written to stdin, which is then closed. Without it stdin is closed at once. */
  input?: string | Buffer;
  timeoutMs?: number;
  /** The most bytes of stdout or stderr; past it the child is killed and the call rejects. Every caller names one. */
  maxBuffer: number;
  /** 'buffer' returns stdout and stderr as bytes. Default 'utf-8'. */
  encoding?: 'utf-8' | 'buffer';
}

export interface IAgentExecResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
}

/** The error an exec rejects with: Node's execFile error shape, so callers read `code`, `signal`, `killed` as before. */
export interface IAgentExecError extends Error {
  code?: number | string | null;
  signal?: NodeJS.Signals | null;
  killed?: boolean;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

/** A child with piped stdio that the caller reads as it runs. */
export interface IAgentProcessRequest {
  file: string;
  args: readonly string[];
  cwd?: string;
  env?: TAgentEnv;
  /** Its own process group: `signal` then reaches the group. */
  detached?: boolean;
  /** 'ignore' gives the child no stdin. Default 'pipe'. */
  stdin?: 'pipe' | 'ignore';
}

export interface IAgentProcess {
  readonly pid: number | undefined;
  onStdout(listener: (chunk: Buffer) => void): void;
  onStderr(listener: (chunk: Buffer) => void): void;
  /** Called once, when the child ended and its stdio closed. */
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
  /** A start failure (ENOENT) or a stdio error. */
  onError(listener: (error: Error) => void): void;
  write(data: string | Buffer): void;
  end(): void;
  /** Sends `signal` to the child, or to its whole group when it was started detached. */
  signal(signal: NodeJS.Signals): void;
  /** Drops this side's ends of stdout and stderr: a grandchild that holds them cannot keep the call open. */
  release(): void;
}

/** A command on a terminal: a web terminal's attach, the install shell. */
export interface IAgentPtyRequest {
  file: string;
  args: readonly string[];
  cols: number;
  rows: number;
  cwd: string;
  env?: TAgentEnv;
  /** TERM for the terminal. Default 'xterm-256color'. */
  name?: string;
}

export interface IAgentDisposable {
  dispose(): void;
}

/** The part of node-pty's IPty that the server uses. */
export interface IAgentPty {
  readonly pid: number;
  onData(listener: (data: string) => void): IAgentDisposable;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): IAgentDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  pause(): void;
  resume(): void;
  kill(signal?: string): void;
  /** Ends the terminal and frees its descriptors (node-pty's `destroy`). */
  destroy(): void;
}

export type TAgentFileKind = 'file' | 'dir' | 'symlink' | 'other';

export interface IAgentStat {
  kind: TAgentFileKind;
  size: number;
  /** The permission bits (`mode & 0o7777`). */
  mode: number;
  mtimeMs: number;
}

export interface IAgentDirEntry {
  name: string;
  kind: TAgentFileKind;
}

export interface IAgentWriteOptions {
  /** The mode of a new file. An atomic write sets it on the file it puts in place. */
  mode?: number;
  /** Write a temporary beside the file, then rename it over: a reader sees the old file or the new one, never a part. */
  atomic?: boolean;
  /** Create only: refuse (EEXIST) a file that exists. Not with `atomic`. */
  exclusive?: boolean;
}

/**
 * The files in the agents' home (design §2.3). Every path is absolute; a call rejects with the errno error fs gives
 * (`code` ENOENT, EEXIST, ...), so a caller's checks of `code` keep their meaning on both sides. The caller keeps its own
 * path checks (S10's `segment` and `confine`); the side adds only the absolute-path rule.
 */
export interface IAgentFiles {
  /** A text file's content (UTF-8). */
  read(file: string): Promise<string>;
  write(file: string, data: string | Buffer, options?: IAgentWriteOptions): Promise<void>;
  /** Follows a link unless `follow` is false (lstat). */
  stat(file: string, options?: { follow?: boolean }): Promise<IAgentStat>;
  /** The names in a directory, each with its own kind (a link is a link). */
  list(dir: string): Promise<IAgentDirEntry[]>;
  /** `dir`: remove an empty directory only (rmdir). `force`: a missing path is not an error. */
  rm(target: string, options?: { recursive?: boolean; force?: boolean; dir?: boolean }): Promise<void>;
  mkdir(dir: string, options?: { recursive?: boolean; mode?: number }): Promise<void>;
  /** Makes `link` point at `target`; the target is stored as given. */
  symlink(target: string, link: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  chmod(target: string, mode: number): Promise<void>;
}

export interface IAgentSide {
  readonly kind: 'local' | 'runner';
  exec(request: IAgentExecRequest): Promise<IAgentExecResult>;
  process(request: IAgentProcessRequest): IAgentProcess;
  pty(request: IAgentPtyRequest): IAgentPty;
  readonly files: IAgentFiles;
}

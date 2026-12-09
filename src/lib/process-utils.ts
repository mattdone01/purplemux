import { readAgentProc } from '@/lib/agent-side';
import type { IAgentExecError } from '@/lib/agent-side/types';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { isLinux } from '@/lib/platform';

const execFile = promisify(execFileCb);

/** The bound of one ps, pgrep or lsof call that names none of its own (S5a r1 F3). */
export const PROCESS_READ_TIMEOUT_MS = 5_000;

/**
 * `ps` and `pgrep` found no process: exit 1 and nothing on stderr. A command that failed to start (a library it cannot
 * load) can exit 1 too, for a process that runs, and it says why on stderr (#188 r2 (5)).
 */
const foundNone = (err: IAgentExecError, stderr: string): boolean =>
  err.code === 1 && !err.killed && stderr.trim() === '';

/**
 * Whether `pid` runs, with a third answer (S5b2-2d): only `ps`'s own "no such process" is `gone`. Any other failure (a
 * timeout, no `ps`, an error text) leaves it unknown.
 */
export const processState = (pid: number): Promise<'running' | 'gone' | 'unknown'> =>
  new Promise((resolve) => {
    execFileCb('ps', ['-p', String(pid)], { timeout: PROCESS_READ_TIMEOUT_MS }, (err, _stdout, stderr) => {
      if (!err) resolve('running');
      else resolve(foundNone(err, stderr) ? 'gone' : 'unknown');
    });
  });

/**
 * A process's children from the kernel, without spawning a process: each thread's
 * `/proc/<pid>/task/<tid>/children`, unioned, because a child belongs to the thread that forked
 * it (a Codex or node parent forks from worker threads). The agent side reads them (S5b2-2b).
 * Ascending, like `pgrep -P`. `[]` for a process that is gone; `null` when the kernel exposes no
 * children lists (CONFIG_PROC_CHILDREN off), the side cannot read them, or one thread's list was not
 * read (later_children_partial_read: never a list with a thread left out), so the caller falls back
 * to `pgrep`.
 *
 * Measured 2026-09-29 (load ~140): a walk of a 437-node tree took 68 ms this way and 80.6 s with
 * one `pgrep -P` per node, and the Codex hook's process proof runs such a walk under its tab lock.
 */
export const readProcChildren = async (pid: number): Promise<number[] | null> => {
  const read = await readAgentProc({ pid, fields: ['children'] });
  return read.gone ? [] : read.children ?? null;
};

/**
 * A process's children; `null` when neither the kernel nor `pgrep` could say (#188 r2 (1)). The one reader: a caller
 * decides what unknown means, and never reads it as no children (S5b2-2d 4c, agent-process-unknown-sites.test.ts).
 */
export const readChildPids = async (parentPid: number): Promise<number[] | null> => {
  if (isLinux) {
    const children = await readProcChildren(parentPid);
    if (children) return children;
  }
  try {
    const { stdout } = await execFile('pgrep', ['-P', String(parentPid)], { timeout: PROCESS_READ_TIMEOUT_MS });
    return stdout.trim().split('\n').map((s) => parseInt(s, 10)).filter((n) => !Number.isNaN(n));
  } catch (err) {
    const error = err as IAgentExecError;
    return foundNone(error, String(error.stderr ?? '')) ? [] : null;
  }
};

export const getProcessCwd = async (pid: number): Promise<string | null> => {
  if (isLinux) return (await readAgentProc({ pid, fields: ['cwd'] })).cwd ?? null;
  try {
    const { stdout } = await execFile('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { timeout: PROCESS_READ_TIMEOUT_MS });
    const line = stdout.split('\n').find((l) => l.startsWith('n/'));
    return line ? line.slice(1) : null;
  } catch {
    return null;
  }
};

export const parseSemanticVersion = (stdout: string): string | null =>
  stdout.trim().match(/(\d+\.\d+[\d.]*)/)?.[1] ?? null;

export const getProcessArgs = async (
  pid: number | string,
  options?: { timeoutMs?: number },
): Promise<string | null> => {
  try {
    const { stdout } = await execFile(
      'ps', ['-p', String(pid), '-o', 'args='],
      { timeout: options?.timeoutMs || PROCESS_READ_TIMEOUT_MS },
    );
    return stdout.trim();
  } catch {
    return null;
  }
};

/**
 * A process's exact argv tokens where the host exposes them: a process proof must not parse ps text. `[]` for a process
 * that is gone or has none (a zombie); null when it could not be read (later_codex_unread_proof: the codex proof tells
 * the two apart).
 */
export const getProcessArgv = async (pid: number): Promise<string[] | null> => {
  if (!isLinux) return null;
  const read = await readAgentProc({ pid, fields: ['argv'] });
  return read.gone ? [] : read.argv ?? null;
};

export const getProcessStartTimeMs = async (
  pid: number | string,
  options?: { timeoutMs?: number },
): Promise<number | null> => {
  try {
    const { stdout } = await execFile(
      'ps', ['-p', String(pid), '-o', 'lstart='],
      { timeout: options?.timeoutMs || PROCESS_READ_TIMEOUT_MS },
    );
    const parsed = Date.parse(stdout.trim().replace(/\s+/g, ' '));
    return Number.isFinite(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

export type TStrictRuntimeObservation =
  | { state: 'present'; identity: string }
  | { state: 'absent'; reason: string }
  | { state: 'unknown'; reason: string; /** A remote proof: ssh itself failed or timed out, not an on-host doubt (ADR-0049 §6). */ sshFailed?: true };

export type TAgentProvider = 'claude' | 'codex' | 'grok' | 'agy';

const AGENT_PROVIDERS: readonly TAgentProvider[] = ['claude', 'codex', 'grok', 'agy'];

/** A provider's executable or `comm`, or its node/bun entrypoint (ADR-0021 strict identity). */
export const matchesProviderProcess = (provider: TAgentProvider, argv: readonly string[], comm: string): boolean => {
  const executable = argv[0]?.split('/').pop();
  const entrypoint = argv[1] ?? '';
  return executable === provider || comm === provider
    || (['node', 'bun'].includes(executable ?? '') && (entrypoint.endsWith(`/${provider}.js`)
      || provider === 'claude' && entrypoint.includes('/@anthropic-ai/claude-code/')
      || provider === 'codex' && entrypoint.includes('/@openai/codex/')
      || provider === 'grok' && entrypoint.includes('/grok-cli/')));
};

/** The agent provider a process runs, or null when it is none of them. */
export const agentProviderOf = (argv: readonly string[], comm: string): TAgentProvider | null =>
  AGENT_PROVIDERS.find((provider) => matchesProviderProcess(provider, argv, comm)) ?? null;

/** Bounded process inventory: errors and unreadable argv are uncertainty, never death. */
export const observeProviderProcess = async (rootPid: number, provider: TAgentProvider): Promise<TStrictRuntimeObservation> => {
  if (!isLinux) return { state: 'unknown', reason: 'strict process identity unavailable on this platform' };
  try {
    const { stdout } = await execFile('ps', ['-eo', 'pid=,ppid=,comm='], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
    const rows = stdout.trim().split('\n').map((line) => /^(\d+)\s+(\d+)\s+(.+)$/.exec(line.trim()));
    if (rows.some((row) => !row)) return { state: 'unknown', reason: 'invalid process inventory' };
    const processes = rows.map((row) => ({ pid: Number(row![1]), parent: Number(row![2]), command: row![3] }));
    if (!processes.some((process) => process.pid === rootPid)) return { state: 'unknown', reason: 'pane process changed during observation' };
    const descendants = new Set([rootPid]);
    for (let changed = true; changed;) {
      changed = false;
      for (const process of processes) if (descendants.has(process.parent) && !descendants.has(process.pid)) { descendants.add(process.pid); changed = true; }
      if (descendants.size > 512) return { state: 'unknown', reason: 'process inventory bound exceeded' };
    }
    for (const entry of processes.filter((candidate) => descendants.has(candidate.pid))) {
      // One read of the agent side: argv and the start time of the same process.
      const read = await readAgentProc({ pid: entry.pid, fields: ['argv', 'startTime'] });
      if (read.gone || !read.argv?.length) return { state: 'unknown', reason: 'process identity unreadable or changed' };
      if (matchesProviderProcess(provider, read.argv, entry.command)) {
        if (!read.startTime) return { state: 'unknown', reason: 'process start identity unavailable' };
        return { state: 'present', identity: `${entry.pid}:${read.startTime}:${provider}` };
      }
    }
    return { state: 'absent', reason: `strict process inventory contains no ${provider} provider` };
  } catch {
    return { state: 'unknown', reason: 'process inventory failed or timed out' };
  }
};

/** A fresh background-job observation; permissions and unsupported hosts stay unknown. */
export const observeProcessExistence = async (pid: number): Promise<TStrictRuntimeObservation> => {
  if (!isLinux || !Number.isSafeInteger(pid) || pid <= 0) return { state: 'unknown', reason: 'process identity unavailable' };
  // A read the agent side cannot make is unknown, never absent.
  const read = await readAgentProc({ pid, fields: ['state', 'startTime'] });
  if (read.gone) return { state: 'absent', reason: 'process absent' };
  if (!read.state || !read.startTime) return { state: 'unknown', reason: 'process identity unreadable' };
  if (read.state === 'Z' || read.state === 'X') return { state: 'absent', reason: 'process exited' };
  return { state: 'present', identity: `${pid}:${read.startTime}` };
};

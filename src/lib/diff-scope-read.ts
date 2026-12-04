import fsp from 'fs/promises';
import path from 'path';
import { promisify } from 'util';
import { agentSide } from '@/lib/agent-side';
import { execFile as execFileCb } from '@/lib/child-process';
import { diffScope, type IScopeFolders, type TDiffScope } from '@/lib/diff-scope';
import { agentReadLimits } from '@/lib/path-validation';

/**
 * later_diff_denied_folders: the scope of one repo for the diff views (diff-scope.ts), read once per request. git runs
 * through the agent side as every command does (child-process.ts); the cwd's real path is the agent side's, as the file
 * view reads it (file-content.ts worktreeRoot), and the server's own fs never reads the agents' folders.
 */

const execFile = promisify(execFileCb);
const CMD_TIMEOUT = 10000;

/**
 * Each folder by its name, by the real path the server resolves (the server's state, which the agents' user may not
 * resolve) and by the real path the agent side resolves (the folder git names the top by). One at a time: one file
 * call holds at most one runner pool thread (#219 r1 (2)). A path that cannot be resolved is kept by its name.
 */
const eachForm = async (folders: readonly string[] | undefined): Promise<string[]> => {
  const out: string[] = [];
  for (const folder of folders ?? []) {
    const named = path.resolve(/* turbopackIgnore: true */ folder);
    out.push(named, await fsp.realpath(named).catch(() => named), await agentSide().files.realpath(named).catch(() => named));
  }
  return out;
};

/** The read rule's folders (path-validation.ts `agentReadLimits`: the one owner of the list), in every form. */
export const scopeFolders = async (): Promise<IScopeFolders> => {
  const limits = agentReadLimits();
  return { denied: await eachForm(limits.denied), allowed: await eachForm(limits.allowed) };
};

export interface IRepoScope {
  top: string;
  scope: TDiffScope;
}

/**
 * The repo's top (git prints its real path) and the scope. Rejects when git names no top, git prints something that is
 * not one absolute normal path, or the cwd's real path cannot be read: the caller answers a read failure, never a guess.
 */
export const readDiffScope = async (cwd: string): Promise<IRepoScope> => {
  const { stdout } = await execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: CMD_TIMEOUT });
  const top = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (!path.isAbsolute(top) || top.includes('\0') || top.includes('\n') || path.normalize(top) !== top) {
    throw new Error('git named no repo top');
  }
  const realCwd = await agentSide().files.realpath(cwd);
  return { top, scope: diffScope(top, realCwd, await scopeFolders(), await ignoresCase(top)) };
};

/** core.ignorecase of the repo (#226 r1 (4)): unset is false (git exits 1); any other failure rejects. */
const ignoresCase = async (top: string): Promise<boolean> => {
  try {
    const { stdout } = await execFile('git', ['-C', top, 'config', '--type=bool', '--get', 'core.ignorecase'], { timeout: CMD_TIMEOUT });
    return stdout === 'true\n';
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return false;
    throw error;
  }
};

/**
 * The options on every diff the panel runs (#226 r1 (3)): repo config adds no content. A submodule shows its commit ids
 * only (`diff.submodule=diff` would diff its worktree, which can be any folder), and no external diff or textconv driver
 * runs (either can print any file).
 */
export const PLAIN_DIFF = ['--submodule=short', '--no-ext-diff', '--no-textconv'] as const;

/** git's arguments for one run of a scope: the run's pathspecs after `--`, or the arguments alone (the whole repo). */
export const withRun = (args: readonly string[], run: readonly string[]): string[] => (run.length === 0 ? [...args] : [...args, '--', ...run]);

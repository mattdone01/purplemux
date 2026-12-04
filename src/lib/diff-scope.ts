import path from 'path';
import { isInsideOrSame } from '@/lib/homes';

/**
 * later_diff_denied_folders: what the diff views (the local diff, its change hash, the history diff, the file view's ref
 * side) may read of one repo, by the file view's own read rule (#209; path-validation.ts `agentReadLimits`). A file in a
 * denied folder (the server's state folder, and with an agent user the server's home) is left out, unless an allowed
 * folder (in a single-user install, the workspaces folder) holds it, the same judgement the agent side makes on a read.
 *
 * - The cwd's real path outside the top (git names a top elsewhere when `core.worktree` points there): `outside`, as the
 *   file view refuses it.
 * - The top in a denied folder and in no allowed one: `denied-repo`.
 * - Otherwise git runs once per pathspec run: the whole tree from the top less each denied folder under the top, then each
 *   allowed folder inside a left-out one (less the denied folders inside it). `withheld` says the answer left files out.
 *
 * Pure: the caller gives the top (git prints its real path), the cwd's real path, and each folder by its name and its
 * real path. The face's words for a refusal are in diff-scope-view.ts (client-safe).
 */

export type TDiffRefusal = 'outside' | 'denied-repo';

/** The folders of the read rule, each listed by its name and by its real path. */
export interface IScopeFolders {
  denied: readonly string[];
  allowed: readonly string[];
}

export interface IDiffScope {
  /** One git run per entry; an empty entry is a run with no pathspec (the whole repo, as before). */
  runs: string[][];
  withheld: boolean;
  /** The denied folders under the top that the runs leave out, and the allowed folders in them that a run reads again. */
  excluded: string[];
  reread: string[];
  /** The left-out paths as one run: each excluded folder, less the re-read ones (the history's withheld listing). */
  hidden: string[];
}

export type TDiffScope = { refused: TDiffRefusal } | IDiffScope;

const strictlyInside = (outer: string, inner: string): boolean => inner !== outer && isInsideOrSame(outer, inner);

const unique = (list: readonly string[]): string[] => [...new Set(list.map((entry) => path.resolve(entry)))];

/**
 * One folder as a pathspec. Every one carries `icase`, and scopeHides compares without case (#226 r1 (4), r2): a repo
 * sets its own core.ignorecase, so the scope never asks it. On a case-sensitive file system this leaves out at most a
 * folder that differs from a denied one only in case, never more.
 */
const pathspec = (top: string, folder: string, magic: string): string => `:(${magic},icase)${path.relative(top, folder)}`;

/** `file` is in a denied folder and in no allowed one: the agent side's judgement of a read (local-files.ts deniedJudge). */
const deniedBy = (folders: IScopeFolders, file: string): boolean =>
  folders.denied.some((root) => isInsideOrSame(root, file)) && !folders.allowed.some((root) => isInsideOrSame(root, file));

export const diffScope = (top: string, realCwd: string, folders: IScopeFolders): TDiffScope => {
  if (!isInsideOrSame(top, realCwd)) return { refused: 'outside' };
  if (deniedBy(folders, top)) return { refused: 'denied-repo' };
  const excluded = unique(folders.denied.filter((root) => strictlyInside(top, root)));
  if (excluded.length === 0) return { runs: [[]], withheld: false, excluded: [], reread: [], hidden: [] };
  const reread = unique(folders.allowed.filter((root) => strictlyInside(top, root) && excluded.some((denied) => isInsideOrSame(denied, root))));
  const exclude = (roots: readonly string[]) => roots.map((root) => pathspec(top, root, 'top,literal,exclude'));
  const runs = [[':(top)', ...exclude(excluded)]];
  if (reread.length > 0) {
    const inside = excluded.filter((denied) => reread.some((allowed) => strictlyInside(allowed, denied)));
    runs.push([...reread.map((root) => pathspec(top, root, 'top,literal')), ...exclude(inside)]);
  }
  const hidden = [...excluded.map((root) => pathspec(top, root, 'top,literal')), ...exclude(reread)];
  return { runs, withheld: true, excluded, reread, hidden };
};

/** Whether the scope left `file` (an absolute path in the repo) out: the file view's ref side refuses such a path. */
export const scopeHides = (scope: IDiffScope, file: string): boolean => {
  const fold = (entry: string) => entry.toLowerCase();
  return deniedBy({ denied: scope.excluded.map(fold), allowed: scope.reread.map(fold) }, fold(path.resolve(file)));
};

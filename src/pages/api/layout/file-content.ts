import type { NextApiRequest, NextApiResponse } from 'next';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { dirname, isAbsolute, normalize, resolve, sep } from 'path';
import { agentSide } from '@/lib/agent-side';
import { AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentExecError } from '@/lib/agent-side/types';
import { confinementReason, isPathConfinementError, type TConfineRefusal } from '@/lib/confine';
import {
  FILE_CONTENT_MAX_BYTES,
  type IFileContentUnavailable,
  type TFileContentErrorCode,
  type TFileContentReason,
} from '@/lib/file-content-view';
import { agentHome } from '@/lib/homes';
import { agentFileSource, isAbsentPath } from '@/lib/path-validation';
import { failureCode } from '@/lib/transcript-source';
import { getSessionCwd, hasSession } from '@/lib/tmux';
import { createLogger } from '@/lib/logger';
import { scopeHides } from '@/lib/diff-scope';
import { readDiffScope, type IRepoScope } from '@/lib/diff-scope-read';

const execFile = promisify(execFileCb);
const log = createLogger('file-content');

const CMD_TIMEOUT = 10_000;
const MAX_BYTES = FILE_CONTENT_MAX_BYTES;
const WORKTREE = 'WORKTREE';
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_\-/.^~]{0,200}$/;
/** git's words are read only for "not in the ref"; LC_ALL=C keeps them fixed. */
const GIT_ENV = { LC_ALL: 'C' };

/**
 * One side of the diff. `unavailable` is the reason the side's whole file is not shown (S5d: unread is never an empty
 * file; a file over the limit is a failure, never a cut text); its content is then ''. A reason is a key the client
 * maps to its words (file-content-view.ts), never a sentence and never git's own words (#209 r1 (1)).
 */
interface ISideResult {
  content: string;
  truncated: boolean;
  binary: boolean;
  unavailable: IFileContentUnavailable | null;
}

const EMPTY_SIDE: ISideResult = { content: '', truncated: false, binary: false, unavailable: null };
const failed = (reason: TFileContentReason): ISideResult => ({ ...EMPTY_SIDE, unavailable: { reason } });
const readFailed = (error: unknown): ISideResult => ({ ...EMPTY_SIDE, unavailable: { reason: 'read-failed', code: failureCode(error) } });
const tooLarge = (size: number | null): ISideResult => ({
  ...EMPTY_SIDE,
  truncated: true,
  unavailable: size === null ? { reason: 'too-large' } : { reason: 'too-large', size },
});

/** A refused or failed request: the `error` text stays for a reader of the body, and `code` is what the face maps. */
const refuse = (res: NextApiResponse, status: number, code: TFileContentErrorCode, error: string) =>
  res.status(status).json({ error, code });

const sanitizeRepoPath = (p: string | undefined | string[]): string | null => {
  if (!p || Array.isArray(p)) return null;
  if (p === '/dev/null') return null;
  if (p.includes('\0')) return null;
  if (p.startsWith('/')) return null;

  let depth = 0;
  for (const part of p.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      depth -= 1;
      if (depth < 0) return null;
    } else {
      depth += 1;
    }
  }
  return p;
};

const sanitizeRef = (r: string | string[] | undefined, fallback: string): string | null => {
  const v = Array.isArray(r) ? r[0] : r;
  if (!v) return fallback;
  if (v === WORKTREE) return WORKTREE;
  if (!REF_RE.test(v)) return null;
  return v;
};

const fromBuffer = (buf: Buffer): ISideResult => {
  if (buf.length > MAX_BYTES) return tooLarge(buf.length);
  if (buf.includes(0)) return { ...EMPTY_SIDE, binary: true };
  return { ...EMPTY_SIDE, content: buf.toString('utf8') };
};

/** git's words when the path is not in the ref (LC_ALL=C): `does not exist in 'REF'`, `exists on disk, but not in 'REF'`. */
const NOT_IN_REF = /\b(does not exist in|exists on disk, but not in) '/;

/**
 * Why a git command gave no file. The diff names the path in the ref, so a path that is not there now is a change,
 * not ''. A command that did not end, or could not run, is a read failure with its code; an exit is git's refusal.
 */
export const gitShowFailure = (error: unknown): ISideResult => {
  const err = error as IAgentExecError;
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return tooLarge(null);
  if (err.code === 'ETIMEDOUT' || err.killed) return { ...EMPTY_SIDE, unavailable: { reason: 'read-failed', code: 'ETIMEDOUT' } };
  if (typeof err.code === 'number') {
    const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf-8') : String(err.stderr ?? '');
    return failed(NOT_IN_REF.test(stderr) ? 'not-in-ref' : 'git-failed');
  }
  return readFailed(error);
};

/** `git cat-file -s` prints the size and a newline; anything else is not an answer. */
const SIZE_RE = /^(\d{1,15})\n?$/;

/**
 * The ref side: `git cat-file -s` first, so a blob over the limit is refused with its size and never sent (#209 r1 (3));
 * then `git show`, bounded the same way in case the ref moved between the two.
 */
const readFromRef = async (cwd: string, ref: string, relPath: string): Promise<ISideResult> => {
  const spec = `${ref}:${relPath}`;
  try {
    const { stdout: sizeOut } = await execFile('git', ['-C', cwd, 'cat-file', '-s', spec], { timeout: CMD_TIMEOUT, env: GIT_ENV });
    const size = SIZE_RE.exec(sizeOut);
    if (!size) return failed('git-failed');
    if (Number(size[1]) > MAX_BYTES) return tooLarge(Number(size[1]));
    const { stdout } = await execFile(
      'git',
      ['-C', cwd, 'show', spec],
      { timeout: CMD_TIMEOUT, maxBuffer: MAX_BYTES + 1024, encoding: 'buffer', env: GIT_ENV },
    );
    return fromBuffer(stdout);
  } catch (error) {
    return gitShowFailure(error);
  }
};

/** The reason key of a refusal of the read rule; any other refusal is the rule's own (outside the root). */
const REFUSAL_REASONS: Partial<Record<TConfineRefusal, TFileContentReason>> = {
  'not-a-file': 'refused-not-file',
  'symlink-escape': 'refused-link-out',
  'outside-root': 'refused-outside',
};

/** Why a worktree file was not read: never '' for a file that is there (S5d). */
export const worktreeFailure = (error: unknown): ISideResult => {
  if (isAbsentPath(error)) return failed('gone');
  if (isPathConfinementError(error)) {
    const reason = confinementReason(error);
    return failed(reason !== null && Object.hasOwn(REFUSAL_REASONS, reason) ? REFUSAL_REASONS[reason] as TFileContentReason : 'refused-outside');
  }
  if (failureCode(error) === AGENT_FILE_REPLACED) return failed('changed');
  return readFailed(error);
};

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * A link in the last part, shown as its text, which is what git stores for it (review r1 F6). Its folder must be inside
 * the root on real paths, as the agents' user resolves them.
 */
const readLinkText = async (root: string, resolved: string): Promise<ISideResult> => {
  const files = agentSide().files;
  const [realRoot, realDir] = await Promise.all([files.realpath(root), files.realpath(dirname(resolved))]);
  if (!isInsideOrSame(realRoot, realDir)) return failed('refused-link-out');
  return fromBuffer(Buffer.from(await files.readlink(resolved), 'utf-8'));
};

/**
 * A file's whole text through the agent side, under a read rule rooted at the worktree root (`agentFileSource` with
 * `within`): the opened file's real path must be strictly inside the root's, a link in the last part is refused, and the
 * server's state is never read. The first tail states the size: past the limit the read stops there. Every later tail
 * reads the same pinned file and must see the same size and mtime, with bytes, so the text is one version of the file
 * (as the pulse's whole read, #204 r1 (2)). At most two 512 KiB tails.
 */
const readFileText = async (root: string, resolved: string): Promise<ISideResult> => {
  const source = agentFileSource(resolved, { within: root });
  const first = await source.tail(0, Math.min(AGENT_TAIL_MAX_BYTES, MAX_BYTES + 1));
  if (first.size > MAX_BYTES) return tooLarge(first.size);
  const parts = [first.data];
  let end = first.end;
  while (end < first.size) {
    const next = await source.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
    if (next.size !== first.size || next.mtimeMs !== first.mtimeMs || next.data.length === 0) return failed('changed');
    parts.push(next.data);
    end = next.end;
  }
  return fromBuffer(Buffer.concat(parts));
};

/**
 * Where the worktree side reads. The diff names paths from the repo top, so the side resolves them there, and reads under
 * a rule rooted there (#209 r1 (5), the lead's option (b), widened at r2):
 * 1. The top comes from the agent side (`git rev-parse --show-toplevel`). If it cannot be read, the side is unavailable:
 *    the cwd is never taken in its place by guess.
 * 2. The cwd's real path must be inside the top, else the side is unavailable: git names a top that does not hold the cwd
 *    when `core.worktree` points elsewhere.
 * 3. The rule keeps its denied folders under the wider root: agentFileSource adds them to every root.
 * 4. If the agents' home (its real path) is the top or inside it, which covers /, the root stays the session's cwd (its
 *    real path), and a file outside it is refused with its own reason (`refused-wide-repo`).
 */
type TWorktreeRoot = { top: string; root: string; wide: boolean } | { failure: ISideResult };

const worktreeRoot = async (cwd: string): Promise<TWorktreeRoot> => {
  let top: string;
  try {
    const { stdout } = await execFile('git', ['-C', cwd, 'rev-parse', '--show-toplevel'], { timeout: CMD_TIMEOUT, env: GIT_ENV });
    top = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  } catch (error) {
    return { failure: gitShowFailure(error) };
  }
  // git prints one absolute, normal path; anything else is not an answer, and never a root.
  if (!isAbsolute(top) || top.includes('\0') || top.includes('\n') || normalize(top) !== top) return { failure: failed('git-failed') };
  try {
    // git prints the top's real path, so the cwd and the home are compared by their real paths.
    const files = agentSide().files;
    const [realCwd, realHome] = await Promise.all([files.realpath(cwd), files.realpath(agentHome())]);
    if (!isInsideOrSame(top, realCwd)) return { failure: failed('refused-outside') };
    return isInsideOrSame(top, realHome) ? { top, root: realCwd, wide: true } : { top, root: top, wide: false };
  } catch (error) {
    return { failure: worktreeFailure(error) };
  }
};

/**
 * The worktree side: the file under the worktree root, read by the agents' user through the agent side (S5b2-2d part
 * 7c-3), so a link cannot lead out (S10). A file that is there and cannot be read gives its reason, never ''.
 */
const readFromWorktree = async (where: TWorktreeRoot, relPath: string): Promise<ISideResult> => {
  if ('failure' in where) return where.failure;
  const resolved = resolve(where.top, relPath);
  if (!isInsideOrSame(where.root, resolved)) return failed(where.wide ? 'refused-wide-repo' : 'refused-outside');
  try {
    const info = await agentSide().files.stat(resolved, { follow: false });
    return info.kind === 'symlink' ? await readLinkText(where.root, resolved) : await readFileText(where.root, resolved);
  } catch (error) {
    return worktreeFailure(error);
  }
};

type TRefScope = IRepoScope | { failure: ISideResult };

/** The diff views' scope of the repo (diff-scope.ts), for the ref sides; a scope that cannot be read gives its reason. */
const refScope = async (cwd: string): Promise<TRefScope> => {
  try {
    return await readDiffScope(cwd);
  } catch (error) {
    return { failure: isAbsentPath(error) || isPathConfinementError(error) ? worktreeFailure(error) : gitShowFailure(error) };
  }
};

/**
 * A ref side reads a committed blob by its path from the repo top (`REF:path`), under the diff views' scope
 * (later_diff_denied_folders): a repo the scope refuses, or a path in a folder it leaves out, is `refused-outside`, the
 * reason the read rule gives a path outside the root or in a denied folder alike. The history diff leaves such a file out.
 */
const readRefInScope = async (cwd: string, scopeOf: () => Promise<TRefScope>, ref: string, relPath: string): Promise<ISideResult> => {
  const repo = await scopeOf();
  if ('failure' in repo) return repo.failure;
  if ('refused' in repo.scope || scopeHides(repo.scope, resolve(repo.top, relPath))) return failed('refused-outside');
  return readFromRef(cwd, ref, relPath);
};

interface ISideReads {
  where: () => Promise<TWorktreeRoot>;
  scope: () => Promise<TRefScope>;
}

const loadSide = (cwd: string, reads: ISideReads, ref: string, relPath: string | null): Promise<ISideResult> => {
  if (!relPath) return Promise.resolve(EMPTY_SIDE);
  return ref === WORKTREE ? reads.where().then((root) => readFromWorktree(root, relPath)) : readRefInScope(cwd, reads.scope, ref, relPath);
};

/** One read per request, and only when a side needs it: the worktree root for a worktree side, the scope for a ref side. */
const once = <T,>(read: () => Promise<T>): (() => Promise<T>) => {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= read();
    return pending;
  };
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return refuse(res, 405, 'bad-request', 'Method not allowed');
  }

  const session = typeof req.query.session === 'string' ? req.query.session : undefined;
  if (!session) return refuse(res, 400, 'bad-request', 'session parameter required');

  const oldPath = sanitizeRepoPath(req.query.oldPath);
  const newPath = sanitizeRepoPath(req.query.newPath);
  const oldRef = sanitizeRef(req.query.oldRef, 'HEAD');
  const newRef = sanitizeRef(req.query.newRef, WORKTREE);

  if (!oldRef || !newRef) return refuse(res, 400, 'bad-request', 'Invalid ref');
  if (!oldPath && !newPath) return refuse(res, 400, 'bad-request', 'oldPath or newPath required');

  if (!(await hasSession(session))) return refuse(res, 404, 'session-not-found', 'Session not found');

  const cwd = await getSessionCwd(session);
  if (!cwd) return refuse(res, 500, 'no-cwd', 'Failed to get CWD');

  const reads: ISideReads = { where: once(() => worktreeRoot(cwd)), scope: once(() => refScope(cwd)) };
  try {
    const [oldSide, newSide] = await Promise.all([
      loadSide(cwd, reads, oldRef, oldPath),
      loadSide(cwd, reads, newRef, newPath),
    ]);

    const truncated = oldSide.truncated || newSide.truncated;
    const binary = oldSide.binary || newSide.binary;
    const unavailable = { old: oldSide.unavailable, new: newSide.unavailable };
    // Both sides or neither: a diff with one whole file and one missing would show the missing side as empty.
    const shown = !truncated && !binary && unavailable.old === null && unavailable.new === null;

    return res.status(200).json({
      oldContent: shown ? oldSide.content : '',
      newContent: shown ? newSide.content : '',
      truncated,
      binary,
      unavailable,
    });
  } catch (err) {
    log.error(`file-content failed: ${err instanceof Error ? err.message : err}`);
    return refuse(res, 500, 'failed', 'Failed to get file content');
  }
};

export default handler;

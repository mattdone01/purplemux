import type { NextApiRequest, NextApiResponse } from 'next';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { dirname, resolve, sep } from 'path';
import { agentSide } from '@/lib/agent-side';
import { AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentExecError } from '@/lib/agent-side/types';
import { confinementReason, isPathConfinementError, type TConfineRefusal } from '@/lib/confine';
import { agentFileSource, isAbsentPath } from '@/lib/path-validation';
import { failureCode } from '@/lib/transcript-source';
import { getSessionCwd, hasSession } from '@/lib/tmux';
import { createLogger } from '@/lib/logger';

const execFile = promisify(execFileCb);
const log = createLogger('file-content');

const CMD_TIMEOUT = 10_000;
export const FILE_CONTENT_MAX_BYTES = 1_000_000;
const MAX_BYTES = FILE_CONTENT_MAX_BYTES;
const WORKTREE = 'WORKTREE';
const REF_RE = /^[A-Za-z0-9][A-Za-z0-9_\-/.^~]{0,200}$/;

/**
 * One side of the diff. `unavailable` is the reason the side's whole file is not shown (S5d: unread is never an empty
 * file; a file over the limit is a failure, never a cut text); its content is then ''.
 */
interface ISideResult {
  content: string;
  truncated: boolean;
  binary: boolean;
  unavailable: string | null;
}

const EMPTY_SIDE: ISideResult = { content: '', truncated: false, binary: false, unavailable: null };
const failed = (unavailable: string): ISideResult => ({ ...EMPTY_SIDE, unavailable });
const tooLarge = (size: number | null): ISideResult => ({
  ...EMPTY_SIDE,
  truncated: true,
  unavailable: size === null ? `over the ${MAX_BYTES}-byte limit` : `${size} bytes, over the ${MAX_BYTES}-byte limit`,
});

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

const firstLine = (text: string): string => text.split('\n').find((line) => line.trim() !== '')?.trim().slice(0, 200) ?? '';

/** Why `git show` gave no file. The diff names the path in the ref, so a path that is not there now is a change, not ''. */
export const gitShowFailure = (ref: string, error: unknown): ISideResult => {
  const err = error as IAgentExecError;
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return tooLarge(null);
  if (err.code === 'ETIMEDOUT' || err.killed) return failed(`git show did not end in ${CMD_TIMEOUT / 1000} s`);
  const stderr = Buffer.isBuffer(err.stderr) ? err.stderr.toString('utf-8') : String(err.stderr ?? '');
  if (typeof err.code === 'number') {
    if (NOT_IN_REF.test(stderr)) return failed(`not in ${ref} now: the history changed after the diff was read`);
    return failed(`git show failed: ${firstLine(stderr) || `exit ${err.code}`}`);
  }
  return failed(`git show could not run (${failureCode(error)})`);
};

const readFromRef = async (cwd: string, ref: string, relPath: string): Promise<ISideResult> => {
  try {
    const { stdout } = await execFile(
      'git',
      ['-C', cwd, 'show', `${ref}:${relPath}`],
      { timeout: CMD_TIMEOUT, maxBuffer: MAX_BYTES + 1024, encoding: 'buffer', env: { LC_ALL: 'C' } },
    );
    return fromBuffer(stdout);
  } catch (error) {
    return gitShowFailure(ref, error);
  }
};

/** The words for a refusal of the read rule, by its reason; any other reason reads as the rule's own refusal. */
const REFUSAL_WORDS: Partial<Record<TConfineRefusal, string>> = {
  'not-a-file': 'not a regular file',
  'symlink-escape': 'a link that leads out of the session folder',
  'outside-root': 'outside the session folder, or in a folder no read may reach',
};

/** Why a worktree file was not read: never '' for a file that is there (S5d). */
export const worktreeFailure = (error: unknown): ISideResult => {
  if (isAbsentPath(error)) return failed('not there now: the worktree changed after the diff was read');
  if (isPathConfinementError(error)) {
    const reason = confinementReason(error);
    const words = reason !== null && Object.hasOwn(REFUSAL_WORDS, reason) ? REFUSAL_WORDS[reason] : undefined;
    return failed(`refused: ${words ?? 'outside the read rule of the session folder'}`);
  }
  const code = failureCode(error);
  if (code === AGENT_FILE_REPLACED) return failed('replaced while it was read');
  return failed(`cannot be read (${code})`);
};

const isInsideOrSame = (root: string, target: string): boolean =>
  target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * A link in the last part, shown as its text, which is what git stores for it (review r1 F6). Its folder must be inside
 * the session's cwd on real paths, as the agents' user resolves them.
 */
const readLinkText = async (cwd: string, resolved: string): Promise<ISideResult> => {
  const files = agentSide().files;
  const [realCwd, realDir] = await Promise.all([files.realpath(cwd), files.realpath(dirname(resolved))]);
  if (!isInsideOrSame(realCwd, realDir)) return failed('refused: the link\'s folder leads out of the session folder');
  return fromBuffer(Buffer.from(await files.readlink(resolved), 'utf-8'));
};

/**
 * A file's whole text through the agent side, under a read rule rooted at the session's cwd (`agentFileSource` with
 * `within`): the opened file's real path must be strictly inside the cwd's, a link in the last part is refused, and the
 * server's state is never read. The first tail states the size: past the limit the read stops there. Every later tail
 * reads the same pinned file and must see the same size and mtime, with bytes, so the text is one version of the file
 * (as the pulse's whole read, #204 r1 (2)). At most two 512 KiB tails.
 */
const readFileText = async (cwd: string, resolved: string): Promise<ISideResult> => {
  const source = agentFileSource(resolved, { within: cwd });
  const first = await source.tail(0, Math.min(AGENT_TAIL_MAX_BYTES, MAX_BYTES + 1));
  if (first.size > MAX_BYTES) return tooLarge(first.size);
  const parts = [first.data];
  let end = first.end;
  while (end < first.size) {
    const next = await source.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
    if (next.size !== first.size || next.mtimeMs !== first.mtimeMs || next.data.length === 0) return failed('changed while it was read');
    parts.push(next.data);
    end = next.end;
  }
  return fromBuffer(Buffer.concat(parts));
};

/**
 * The worktree side: the file under the session's cwd, read by the agents' user through the agent side (S5b2-2d part
 * 7c-3), so a link cannot lead out (S10). A file that is there and cannot be read gives its reason, never ''.
 */
const readFromWorktree = async (cwd: string, relPath: string): Promise<ISideResult> => {
  const resolved = resolve(cwd, relPath);
  if (!isInsideOrSame(cwd, resolved)) return failed('refused: outside the session folder');
  try {
    const info = await agentSide().files.stat(resolved, { follow: false });
    return info.kind === 'symlink' ? await readLinkText(cwd, resolved) : await readFileText(cwd, resolved);
  } catch (error) {
    return worktreeFailure(error);
  }
};

const loadSide = (cwd: string, ref: string, relPath: string | null): Promise<ISideResult> => {
  if (!relPath) return Promise.resolve(EMPTY_SIDE);
  return ref === WORKTREE ? readFromWorktree(cwd, relPath) : readFromRef(cwd, ref, relPath);
};

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const session = typeof req.query.session === 'string' ? req.query.session : undefined;
  if (!session) return res.status(400).json({ error: 'session parameter required' });

  const oldPath = sanitizeRepoPath(req.query.oldPath);
  const newPath = sanitizeRepoPath(req.query.newPath);
  const oldRef = sanitizeRef(req.query.oldRef, 'HEAD');
  const newRef = sanitizeRef(req.query.newRef, WORKTREE);

  if (!oldRef || !newRef) return res.status(400).json({ error: 'Invalid ref' });
  if (!oldPath && !newPath) return res.status(400).json({ error: 'oldPath or newPath required' });

  if (!(await hasSession(session))) return res.status(404).json({ error: 'Session not found' });

  const cwd = await getSessionCwd(session);
  if (!cwd) return res.status(500).json({ error: 'Failed to get CWD' });

  try {
    const [oldSide, newSide] = await Promise.all([
      loadSide(cwd, oldRef, oldPath),
      loadSide(cwd, newRef, newPath),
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
    return res.status(500).json({ error: 'Failed to get file content' });
  }
};

export default handler;

import type { NextApiRequest, NextApiResponse } from 'next';
import { createHash } from 'crypto';
import { execFile as execFileCb } from '@/lib/child-process';
import { promisify } from 'util';
import { dirname, isAbsolute, normalize, resolve, sep } from 'path';
import { agentSide } from '@/lib/agent-side';
import { MAX_FRAME_BYTES } from '@/lib/agent-side/protocol';
import { execRequestFits } from '@/lib/agent-side/runner-side';
import { AGENT_FILE_REPLACED, AGENT_TAIL_MAX_BYTES, type IAgentExecError } from '@/lib/agent-side/types';
import { confinementReason, isPathConfinementError, type TConfineRefusal } from '@/lib/confine';
import {
  FILE_CONTENT_MAX_BYTES,
  type IFileContentUnavailable,
  type TFileContentErrorCode,
  type TFileContentReason,
} from '@/lib/file-content-view';
import { FULL_ID_RE, idLengthOf, isZeroId } from '@/lib/git-blob-id';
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

/** A path the request named that is not one: the request is refused (400), never read as a side with no path. */
const INVALID_PATH = Symbol('invalid-path');

/**
 * A side's path, from the repo top, as the diff names it: no side for none or `/dev/null`; otherwise each part is a name.
 * A `.`, `..` or empty part is refused (#226 r1 (1)): git reads a `./` path from the cwd while the rule judges it from the
 * top, and a diff never names one.
 */
const sanitizeRepoPath = (p: string | undefined | string[]): string | null | typeof INVALID_PATH => {
  if (p === undefined || p === '') return null;
  if (Array.isArray(p)) return INVALID_PATH;
  if (p === '/dev/null') return null;
  if (p.includes('\0') || p.startsWith('/')) return INVALID_PATH;
  return p.split('/').some((part) => part === '' || part === '.' || part === '..') ? INVALID_PATH : p;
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

/**
 * A side's blob id as the client sent it (later_diff_blob_ids): none (the route reads as before the ids), the all-zero id
 * (no such side: never a lookup), or a full id. Anything else, or two values, refuses the request.
 */
type TBlobParam = { kind: 'none' } | { kind: 'zero' } | { kind: 'id'; id: string };
const NO_BLOB: TBlobParam = { kind: 'none' };

const blobParam = (value: string | string[] | undefined): TBlobParam | null => {
  if (value === undefined) return NO_BLOB;
  if (typeof value !== 'string' || !FULL_ID_RE.test(value)) return null;
  return isZeroId(value) ? { kind: 'zero' } : { kind: 'id', id: value };
};

/**
 * A ref side whose id cannot be the side's blob: an object that is not a blob, or, for a fixed ref, not the blob the ref
 * holds at the path. The request is refused, never read.
 */
const NOT_A_BLOB = Symbol('not-a-blob');
type TSide = ISideResult | typeof NOT_A_BLOB;

/** The repo's object format, as the hash of a blob id. */
type TIdAlg = 'sha1' | 'sha256';
/** A side's id with the hash that names it. */
interface IBlobId { id: string; alg: TIdAlg }

/**
 * The id git gives these bytes as a blob, with no filter: the hash of `blob <size>\0` and the bytes (#222 r1 (1)). The
 * route reads the worktree bytes once and hashes them here first: no exec and no frame, whatever their size.
 */
const rawBlobId = (bytes: Buffer, alg: TIdAlg): string =>
  createHash(alg).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

/** Room in one runner frame for everything of a hash request but its stdin (keys, the id, the env, the args). */
const EXEC_FRAME_RESERVE = 64 * 1024;
/**
 * The most bytes the filtered hash gets on stdin (#222 r1 (2)): its stdin goes to the runner as base64 in one frame of at
 * most MAX_FRAME_BYTES. Over it, and before any call, `execRequestFits` asks the runner side's own frame check.
 */
export const FILTERED_HASH_MAX_BYTES = Math.floor((MAX_FRAME_BYTES - EXEC_FRAME_RESERVE) / 4) * 3;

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
const readFromRef = async (top: string, ref: string, relPath: string): Promise<ISideResult> => {
  const spec = `${ref}:${relPath}`;
  try {
    const { stdout: sizeOut } = await execFile('git', ['-C', top, 'cat-file', '-s', spec], { timeout: CMD_TIMEOUT, env: GIT_ENV });
    const size = SIZE_RE.exec(sizeOut);
    if (!size) return failed('git-failed');
    if (Number(size[1]) > MAX_BYTES) return tooLarge(Number(size[1]));
    const { stdout } = await execFile(
      'git',
      ['-C', top, 'show', spec],
      { timeout: CMD_TIMEOUT, maxBuffer: MAX_BYTES + 1024, encoding: 'buffer', env: GIT_ENV },
    );
    return fromBuffer(stdout);
  } catch (error) {
    return gitShowFailure(error);
  }
};

/** One line on stdin, one line out: the object's type and size, or `<id> missing`. */
const BATCH_CHECK = '--batch-check=%(objecttype) %(objectsize)';
const CHECKED_RE = /^([a-z]+) (\d{1,15})\n$/;
/** The most bytes of a one-line git answer (a type and a size, or an id). */
const LINE_MAX = 4096;

/**
 * The blob that `spec` (`<ref>:<path>`, or `:0:<path>` for the index) names, or null when it names none there: git exits 1
 * with no word under `--verify --quiet`. Any other failure rejects, for the caller's reason.
 */
const blobAt = async (top: string, spec: string): Promise<string | null> => {
  try {
    const { stdout } = await execFile('git', ['-C', top, 'rev-parse', '--verify', '--quiet', spec], { timeout: CMD_TIMEOUT, env: GIT_ENV });
    return stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  } catch (error) {
    if ((error as IAgentExecError).code === 1) return null;
    throw error;
  }
};

/**
 * Whether the id is the blob at the same path in the named ref, or, for a symbolic ref (the local diff's HEAD), in the
 * index too (the lead's ruling on #226, which replaces #222 r1 (4)): an id paired with another path (a blob the scope
 * leaves out, or one that lives only in history) is never read.
 */
const idAtPath = async (top: string, ref: string, relPath: string, id: string): Promise<boolean> => {
  // The index spec names stage 0 itself (`:0:`), so a path that starts with a stage number stays a name (#226 r1, P4).
  const specs = FULL_ID_RE.test(ref) ? [`${ref}:${relPath}`] : [`${ref}:${relPath}`, `:0:${relPath}`];
  for (const spec of specs) {
    if ((await blobAt(top, spec)) === id) return true;
  }
  return false;
};

/**
 * A ref side whose id is at none of its paths. A fixed ref (a full commit id, as the history view sends) names one blob
 * at the path for good, so another id is a bad request (400). A symbolic ref (HEAD) moved since the diff, or the id is
 * not this path's: `changed-since-diff` (Refresh diff). Neither reads anything: not the id, not `REF:path`.
 */
const idNotAtPath = (ref: string): TSide => (FULL_ID_RE.test(ref) ? NOT_A_BLOB : failed('changed-since-diff'));

/**
 * A ref side by the blob id the diff named (later_diff_blob_ids), read only when the id is at its path (idAtPath). One
 * batch check gives the type and the size, so an id that is not a blob is refused and a blob over the limit is refused
 * with its size; neither is read. Then `git cat-file blob`, bounded as `git show` is. An id git does not have is
 * `not-in-ref`.
 */
const readBlob = async (top: string, ref: string, relPath: string, id: string): Promise<TSide> => {
  try {
    if (!(await idAtPath(top, ref, relPath, id))) return idNotAtPath(ref);
    const { stdout: checkOut } = await agentSide().exec({
      file: 'git', args: ['-C', top, 'cat-file', BATCH_CHECK], input: `${id}\n`, env: GIT_ENV, timeoutMs: CMD_TIMEOUT, maxBuffer: LINE_MAX,
    });
    const check = String(checkOut);
    if (check === `${id} missing\n`) return failed('not-in-ref');
    const checked = CHECKED_RE.exec(check);
    if (!checked) return failed('git-failed');
    if (checked[1] !== 'blob') return NOT_A_BLOB;
    if (Number(checked[2]) > MAX_BYTES) return tooLarge(Number(checked[2]));
    const { stdout } = await execFile(
      'git',
      ['-C', top, 'cat-file', 'blob', id],
      { timeout: CMD_TIMEOUT, maxBuffer: MAX_BYTES + 1024, encoding: 'buffer', env: GIT_ENV },
    );
    return fromBuffer(stdout);
  } catch (error) {
    return gitShowFailure(error);
  }
};

/**
 * The filtered compare, for a file whose raw bytes are not the blob (later_diff_blob_ids, the lead's (3)): git hashes the
 * same bytes, given on stdin through the agent side, so the file is never opened a second time and the compare is of the
 * text shown. `--path` applies the repo's clean filters for that path, as `git diff` does for a file whose blob is clean
 * (an eol rule is no change). Null: shown. A request that does not fit one runner frame is not made, and the side reads
 * as without ids (#222 r1 (2)): never a failure that a Retry cannot help.
 */
const filteredVerdict = async (top: string, relPath: string, bytes: Buffer, blob: string): Promise<ISideResult | null> => {
  const request = {
    file: 'git',
    args: ['-C', top, 'hash-object', '--stdin', `--path=${relPath}`],
    input: bytes,
    env: GIT_ENV,
    timeoutMs: CMD_TIMEOUT,
    maxBuffer: LINE_MAX,
  };
  if (bytes.length > FILTERED_HASH_MAX_BYTES || !execRequestFits(request)) return null;
  try {
    const { stdout } = await agentSide().exec(request);
    const out = String(stdout);
    const id = out.endsWith('\n') ? out.slice(0, -1) : out;
    if (!FULL_ID_RE.test(id)) return failed('git-failed');
    return id === blob ? null : failed('changed-since-diff');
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
const readLinkBytes = async (root: string, resolved: string): Promise<Buffer | ISideResult> => {
  const files = agentSide().files;
  const [realRoot, realDir] = await Promise.all([files.realpath(root), files.realpath(dirname(resolved))]);
  if (!isInsideOrSame(realRoot, realDir)) return failed('refused-link-out');
  return Buffer.from(await files.readlink(resolved), 'utf-8');
};

/**
 * A file's whole text through the agent side, under a read rule rooted at the worktree root (`agentFileSource` with
 * `within`): the opened file's real path must be strictly inside the root's, a link in the last part is refused, and the
 * server's state is never read. The first tail states the size: past the limit the read stops there. Every later tail
 * reads the same pinned file and must see the same size and mtime, with bytes, so the text is one version of the file
 * (as the pulse's whole read, #204 r1 (2)). At most two 512 KiB tails.
 */
const readFileBytes = async (root: string, resolved: string): Promise<Buffer | ISideResult> => {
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
  return Buffer.concat(parts);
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
 * 7c-3), so a link cannot lead out (S10). A file that is there and cannot be read gives its reason, never ''. With the
 * blob id the diff named, the bytes of that one read are shown only when they are that blob (later_diff_blob_ids): their
 * raw hash first (git keeps a blob's CRLF as it is, so a raw match is the blob whatever the filters say, #222 r1 (1)),
 * then, for a file, git's filtered hash. A link's text is stored as it is: no raw match is a change.
 */
const readFromWorktree = async (where: TWorktreeRoot, relPath: string, blob: IBlobId | null): Promise<ISideResult> => {
  if ('failure' in where) return where.failure;
  const resolved = resolve(where.top, relPath);
  if (!isInsideOrSame(where.root, resolved)) return failed(where.wide ? 'refused-wide-repo' : 'refused-outside');
  let bytes: Buffer;
  let link: boolean;
  try {
    const info = await agentSide().files.stat(resolved, { follow: false });
    link = info.kind === 'symlink';
    const read = link ? await readLinkBytes(where.root, resolved) : await readFileBytes(where.root, resolved);
    if (!Buffer.isBuffer(read)) return read;
    bytes = read;
  } catch (error) {
    return worktreeFailure(error);
  }
  const side = fromBuffer(bytes);
  // A side that is not shown (over the limit, binary) is not compared: its text never reaches the face.
  if (blob === null || side.unavailable !== null || side.binary) return side;
  if (rawBlobId(bytes, blob.alg) === blob.id) return side;
  if (link) return failed('changed-since-diff');
  return (await filteredVerdict(where.top, relPath, bytes, blob.id)) ?? side;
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
 * The id length of the repo's object format (40 for SHA-1, 64 for SHA-256), read only when a side has an id. A length
 * that cannot be read leaves those sides unavailable: an id is never read by guess.
 */
const readIdAlg = async (cwd: string): Promise<TIdAlg | ISideResult> => {
  try {
    const { stdout } = await execFile('git', ['-C', cwd, 'rev-parse', '--show-object-format'], { timeout: CMD_TIMEOUT, env: GIT_ENV });
    const format = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
    return idLengthOf(format) === null ? failed('git-failed') : format as TIdAlg;
  } catch (error) {
    return gitShowFailure(error);
  }
};

/**
 * A ref side reads a committed blob, by its path from the repo top (`REF:path`) or by its id, under the diff views' scope
 * (later_diff_denied_folders): a repo the scope refuses, or a path in a folder it leaves out, is `refused-outside`, the
 * reason the read rule gives a path outside the root or in a denied folder alike, and nothing is read, the id included.
 * The history diff leaves such a file out.
 */
const readRefInScope = async (scopeOf: () => Promise<TRefScope>, relPath: string, read: (top: string) => Promise<TSide>): Promise<TSide> => {
  const repo = await scopeOf();
  if ('failure' in repo) return repo.failure;
  if ('refused' in repo.scope || scopeHides(repo.scope, resolve(repo.top, relPath))) return failed('refused-outside');
  return read(repo.top);
};

interface ISideReads {
  where: () => Promise<TWorktreeRoot>;
  scope: () => Promise<TRefScope>;
}

/**
 * One side. The path rule runs first, as before the ids: a side with no path (or one the rule refused) is no side, and its
 * id is never looked up. The all-zero id is no such side. A side with an id reads by it; one without reads as before.
 */
const loadSide = (
  cwd: string,
  reads: ISideReads,
  ref: string,
  relPath: string | null,
  blob: TBlobParam,
  idAlg: TIdAlg | ISideResult | null,
): Promise<TSide> => {
  if (!relPath || blob.kind === 'zero') return Promise.resolve(EMPTY_SIDE);
  if (blob.kind === 'none') {
    return ref === WORKTREE
      ? reads.where().then((root) => readFromWorktree(root, relPath, null))
      : readRefInScope(reads.scope, relPath, (top) => readFromRef(top, ref, relPath));
  }
  // A side with an id has its hash: the repo's object format was read, or the side is unavailable with its reason.
  if (idAlg === null || typeof idAlg !== 'string') return Promise.resolve(idAlg ?? failed('git-failed'));
  const { id } = blob;
  if (ref === WORKTREE) return reads.where().then((root) => readFromWorktree(root, relPath, { id, alg: idAlg }));
  return readRefInScope(reads.scope, relPath, (top) => readBlob(top, ref, relPath, id));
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

  const oldParamPath = sanitizeRepoPath(req.query.oldPath);
  const newParamPath = sanitizeRepoPath(req.query.newPath);
  if (oldParamPath === INVALID_PATH || newParamPath === INVALID_PATH) return refuse(res, 400, 'bad-request', 'Invalid path');
  const oldPath = oldParamPath;
  const newPath = newParamPath;
  const oldRef = sanitizeRef(req.query.oldRef, 'HEAD');
  const newRef = sanitizeRef(req.query.newRef, WORKTREE);

  if (!oldRef || !newRef) return refuse(res, 400, 'bad-request', 'Invalid ref');
  if (!oldPath && !newPath) return refuse(res, 400, 'bad-request', 'oldPath or newPath required');

  // The blob ids are client input (later_diff_blob_ids, the lead's (1)): full lower-case hex, one value per side. A side
  // with no path keeps no id: the path rule decides first.
  const oldParam = blobParam(req.query.oldBlob);
  const newParam = blobParam(req.query.newBlob);
  if (!oldParam || !newParam) return refuse(res, 400, 'bad-request', 'Invalid blob id');
  const oldBlob = oldPath ? oldParam : NO_BLOB;
  const newBlob = newPath ? newParam : NO_BLOB;

  if (!(await hasSession(session))) return refuse(res, 404, 'session-not-found', 'Session not found');

  const cwd = await getSessionCwd(session);
  if (!cwd) return refuse(res, 500, 'no-cwd', 'Failed to get CWD');

  const reads: ISideReads = { where: once(() => worktreeRoot(cwd)), scope: once(() => refScope(cwd)) };
  try {
    // An id must be of the repo's own length; the length is read once, and only when a side has an id.
    const ids = [oldBlob, newBlob].flatMap((blob) => (blob.kind === 'id' ? [blob.id] : []));
    const idAlg = ids.length > 0 ? await readIdAlg(cwd) : null;
    if (typeof idAlg === 'string' && ids.some((id) => id.length !== idLengthOf(idAlg))) {
      return refuse(res, 400, 'bad-request', 'Invalid blob id');
    }
    const [oldSide, newSide] = await Promise.all([
      loadSide(cwd, reads, oldRef, oldPath, oldBlob, idAlg),
      loadSide(cwd, reads, newRef, newPath, newBlob, idAlg),
    ]);
    if (oldSide === NOT_A_BLOB || newSide === NOT_A_BLOB) return refuse(res, 400, 'bad-request', 'Not a blob id');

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

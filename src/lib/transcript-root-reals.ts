import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { agentUser } from '@/lib/homes';

/**
 * The real paths of the fixed transcript roots (S5b2-2d part 7c-2, consult ruling (a)), as the agents' user resolves them,
 * for path-validation's synchronous checks. A path names a transcript by its words, or by the root's real path through a
 * linked folder (a linked ~/.codex: S10 review r1 F7, #147 r1 (4)); this cache holds that real path, so the server never
 * resolves an agent root with its own fs. It decides only which paths get a read rule: the rule's root stays the words
 * root, and the agent side judges every read on the opened file against the root's real path at that moment.
 *
 * Each entry is `real` (the root's real path), `absent` (ENOENT or ENOTDIR: only the words count) or `unknown` (not asked
 * yet, refused, failed or late: only the words count). A failed or late refresh keeps the last entry; only an answer, or
 * an absent root, replaces it. The holder is on globalThis: the standalone bundle loads its own copy of this module.
 * An entry is kept per agent user and root: a changed PMUX_AGENT_USER never reuses the real path another user resolved.
 */
export type TRootReal = { state: 'real'; path: string } | { state: 'absent' } | { state: 'unknown' };

/** One refresh's end: the entry after it, and whether the answer came too late to be used. */
interface IRootRealAsk {
  entry: TRootReal;
  late: boolean;
}

interface IRootRealHolder {
  entries: Map<string, TRootReal>;
  inFlight: Map<string, Promise<IRootRealAsk>>;
  askedAt: Map<string, number>;
}

const globalHolder = globalThis as unknown as { __pmuxTranscriptRootReals?: IRootRealHolder };

const holder = (): IRootRealHolder =>
  (globalHolder.__pmuxTranscriptRootReals ??= { entries: new Map(), inFlight: new Map(), askedAt: new Map() });

/** How long one refresh waits for the agent side. A later answer is not used. */
export const ROOT_REAL_TIMEOUT_MS = 1_000;
/** The least time between two refreshes of one root that a request (not a hook) starts. */
export const ROOT_REFRESH_INTERVAL_MS = 5_000;

const UNKNOWN: TRootReal = { state: 'unknown' };

/** An absolute, resolved path that is not a filesystem root: anything else would make every path "under" it. */
const isUsableRealPath = (value: unknown): value is string =>
  typeof value === 'string' && path.isAbsolute(value) && path.resolve(value) === value && value !== path.parse(value).root;

/** The key of `root` for the agent user as it is now. */
const keyOf = (root: string): string => `${agentUser() ?? ''}\u0000${root}`;

const isAbsentCode = (error: unknown): boolean => {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
};

/** The entry of `root` (a words root, as path-validation names it). */
export const rootReal = (root: string): TRootReal => holder().entries.get(keyOf(root)) ?? UNKNOWN;

/** The real path of `root` when it is known, else null: only the words count. */
export const knownRootRealPath = (root: string): string | null => {
  const entry = rootReal(root);
  return entry.state === 'real' ? entry.path : null;
};

/** Records the real path of `root` that an agent-side call resolved (the codex hook's place check). */
export const noteRootReal = (root: string, real: unknown): void => {
  holder().entries.set(keyOf(root), isUsableRealPath(real) ? { state: 'real', path: real } : UNKNOWN);
};

/** One question to the agent side for the real path of `root`, shared while it runs. It never rejects. */
const ask = (root: string): Promise<IRootRealAsk> => {
  const state = holder();
  const key = keyOf(root);
  const running = state.inFlight.get(key);
  if (running) return running;
  state.askedAt.set(key, Date.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<'late'>((resolve) => { timer = setTimeout(() => resolve('late'), ROOT_REAL_TIMEOUT_MS); });
  const asked = Promise.resolve()
    .then(() => agentSide().files.realpath(root))
    .then((real) => ({ real }), (error: unknown) => ({ error }));
  const run = Promise.race([asked, late]).then((answer): IRootRealAsk => {
    if (answer !== 'late') {
      if ('real' in answer) state.entries.set(key, isUsableRealPath(answer.real) ? { state: 'real', path: answer.real } : UNKNOWN);
      else if (isAbsentCode(answer.error)) state.entries.set(key, { state: 'absent' });
    }
    return { entry: state.entries.get(key) ?? UNKNOWN, late: answer === 'late' };
  }).finally(() => {
    clearTimeout(timer);
    state.inFlight.delete(key);
  });
  state.inFlight.set(key, run);
  return run;
};

/**
 * Asks the agent side for the real path of `root`, at most once at a time, and waits at most ROOT_REAL_TIMEOUT_MS. It
 * never rejects: it answers the entry as it is after the answer, or as it was before a failure or a late answer.
 */
export const refreshRootReal = (root: string): Promise<TRootReal> => ask(root).then((done) => done.entry);

/**
 * The boot's fill: asks for each root and waits for all, each at most ROOT_REAL_TIMEOUT_MS. A root whose answer came
 * late is asked once more in the background, not awaited (#210 r1 (4)): a slow side at boot does not leave the root to
 * the first request that misses. It never rejects.
 */
export const fillRootReals = async (roots: readonly string[]): Promise<void> => {
  const asks = await Promise.all(roots.map((root) => ask(root)));
  roots.forEach((root, index) => {
    if (asks[index].late) void refreshRootReal(root);
  });
};

/** `refreshRootReal`, unless one was asked within ROOT_REFRESH_INTERVAL_MS: a request a client sends cannot repeat it. */
export const refreshRootRealSoon = (root: string): Promise<TRootReal> => {
  const key = keyOf(root);
  const askedAt = holder().askedAt.get(key);
  if (askedAt !== undefined && Date.now() - askedAt < ROOT_REFRESH_INTERVAL_MS) {
    const running = holder().inFlight.get(key);
    return running ? running.then((done) => done.entry) : Promise.resolve(rootReal(root));
  }
  return refreshRootReal(root);
};

/** Forgets every entry (tests). */
export const resetRootReals = (): void => {
  globalHolder.__pmuxTranscriptRootReals = undefined;
};

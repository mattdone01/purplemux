import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { CODEX_SESSIONS_DIR } from '@/lib/path-validation';
import { noteRootReal } from '@/lib/transcript-root-reals';

/** The codes of a path that can have no real path: nothing there to resolve, a loop, or a name too long. Any other is unread. */
const NO_REAL_PATH: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);

type TTranscriptPlace = 'inside' | 'outside' | 'unread';

/**
 * How long a replayed hook's check may take. One call over the runner can take 30 s. A live hook's check takes what is
 * left of its request's one deadline instead (CODEX_HOOK_DEADLINE_MS, 1.5 s): the hook script's POST is cut at 2 s, and
 * an event cut after the connect is never spooled.
 */
export const TRANSCRIPT_PLACE_TIMEOUT_MS = 500;

/**
 * Where the transcript a Codex hook names lies, on real paths the agent side resolves (S5b2-2d; S10 review r1 F7):
 * `inside` ~/.codex/sessions, `outside` it (a link out of it included), or `unread` when the agent side could not
 * resolve it in time. A file not written yet is judged through its deepest existing folder.
 */
export const codexTranscriptPlace = async (file: string, deadline?: number): Promise<TTranscriptPlace> => {
  if (file.includes('\0')) return 'outside';
  const bound = deadline === undefined ? TRANSCRIPT_PLACE_TIMEOUT_MS : Math.max(0, deadline - performance.now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  const late = new Promise<TTranscriptPlace>((resolve) => { timer = setTimeout(() => resolve('unread'), bound); });
  return Promise.race([resolvePlace(file, () => ended), late]).finally(() => {
    ended = true;
    clearTimeout(timer);
  });
};

const resolvePlace = async (file: string, ended: () => boolean): Promise<TTranscriptPlace> => {
  const { files } = agentSide();
  try {
    const root = await files.realpath(CODEX_SESSIONS_DIR);
    // path-validation's words check reads it (S5b2-2d part 7c-2); an answer after the race ended is not stored (#210 r1 (6))
    if (!ended()) noteRootReal(CODEX_SESSIONS_DIR, root);
    const tail: string[] = [];
    let current = path.resolve(file);
    for (;;) {
      try {
        const real = path.join(await files.realpath(current), ...tail);
        return real.startsWith(root + path.sep) ? 'inside' : 'outside';
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || path.dirname(current) === current) throw error;
        tail.unshift(path.basename(current));
        current = path.dirname(current);
      }
    }
  } catch (error) {
    return NO_REAL_PATH.has((error as NodeJS.ErrnoException).code) ? 'outside' : 'unread';
  }
};

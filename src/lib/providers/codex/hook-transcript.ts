import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { CODEX_SESSIONS_DIR } from '@/lib/path-validation';

/** The codes of a path that can have no real path: nothing there to resolve, a loop, or a name too long. Any other is unread. */
const NO_REAL_PATH: ReadonlySet<unknown> = new Set(['ENOENT', 'ENOTDIR', 'ELOOP', 'ENAMETOOLONG']);

/**
 * Where the transcript a Codex hook names lies, on real paths the agent side resolves (S5b2-2d; S10 review r1 F7):
 * `inside` ~/.codex/sessions, `outside` it (a link out of it included), or `unread` when the agent side could not
 * resolve it. A file not written yet is judged through its deepest existing folder.
 */
export const codexTranscriptPlace = async (file: string): Promise<'inside' | 'outside' | 'unread'> => {
  if (file.includes('\0')) return 'outside';
  const { files } = agentSide();
  try {
    const root = await files.realpath(CODEX_SESSIONS_DIR);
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

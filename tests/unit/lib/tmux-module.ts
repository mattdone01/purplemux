import path from 'path';
import type { IValueSpec } from './member-scan';

// Which import specifiers load src/lib/tmux.ts (#163 r1 N2). A site scan matched '@/lib/tmux' and the text './tmux';
// the text matched a './tmux' beside any file and missed '../lib/tmux'. A specifier is now resolved against the
// importing file's folder (or the '@/' alias, tsconfig "@/*" -> "./src/*") and compared to the file itself.

const ROOT = path.resolve(__dirname, '../../..');
const TMUX = path.join(ROOT, 'src', 'lib', 'tmux');
const EXTENSION = /\.(ts|tsx|js|mjs|cjs)$/;

/** The file `specifier` names from `importer` (a path from the repo root), with no extension; null for a package. */
export const resolveSpecifier = (importer: string, specifier: string): string | null => {
  if (specifier.startsWith('@/')) return path.join(ROOT, 'src', specifier.slice(2)).replace(EXTENSION, '');
  if (specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')) {
    return path.resolve(ROOT, path.dirname(importer), specifier).replace(EXTENSION, '');
  }
  return null;
};

/** Whether `specifier`, imported by `importer`, loads src/lib/tmux.ts. */
export const isTmuxModule = (importer: string, specifier: string): boolean => resolveSpecifier(importer, specifier) === TMUX;

/** The member-scan spec of the tmux module, for one importing file. */
export const tmuxSpec = (importer: string): IValueSpec => ({
  label: 'tmux',
  isModule: (specifier) => isTmuxModule(importer, specifier),
  inner: new Set(['default']),
});

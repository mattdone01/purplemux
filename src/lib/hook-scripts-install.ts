import path from 'path';
import { agentSide } from '@/lib/agent-side';
import { HOOK_SCRIPT_FILES, writeScriptAtomic } from '@/lib/hook-scripts';

/**
 * Write every hook script into one directory, for `scripts/install-hook-scripts.ts`
 * (ADR-0020). No Next route may import this module: Turbopack could not scope
 * this installer's `path.join(dir, name)`, so it traced the whole project into
 * `.next/standalone` (measured at 8cf238e2; `scripts/post-build.js` is the guard
 * for any other path that does the same). That trace put a copy of `server.ts` beside the standalone
 * `server.js`, and tsx then loaded the copy in place of the Next server.
 */

export interface IInstalledHookScript {
  path: string;
  changed: boolean;
}

/** Write every hook script into `dir` (`~/.purplemux` on a live install). */
export const installHookScripts = async (dir: string): Promise<IInstalledHookScript[]> => {
  await agentSide().files.mkdir(dir, { recursive: true });
  const installed: IInstalledHookScript[] = [];
  for (const file of HOOK_SCRIPT_FILES) {
    const target = path.join(dir, file.name);
    installed.push({ path: target, changed: await writeScriptAtomic(target, file.content, file.mode) });
  }
  return installed;
};

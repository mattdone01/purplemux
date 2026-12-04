import fs from 'fs';
import { createRequire } from 'module';
import path from 'path';
import type { IAgentSide } from '@/lib/agent-side/types';

// The one run-time loader of the local agent side (S5d consult ruling (A)). No bundler follows a required path that
// is not a literal, so the server's builds hold no child_process or node-pty site: the local side ships as its own
// entry, dist/agent-local.js, beside the server's bundle. From the source tree (tsx), it is local.ts itself. A lock
// (tests/unit/lib/child-process-sites.test.ts) allows a computed require only here and in server.ts.

/** The local side's own entry, beside the bundle that loads it. */
export const LOCAL_ENTRY = 'agent-local.js';

/** The file that holds the local side: the bundle's entry beside `dir`, else local.ts (run by tsx from the source). */
export const localEntryOf = (dir: string): string => {
  const bundled = path.join(dir, LOCAL_ENTRY);
  return fs.existsSync(bundled) ? bundled : path.join(dir, 'local.ts');
};

export const loadLocalAgentSide = (dir: string = __dirname): IAgentSide => {
  const file = localEntryOf(dir);
  const loaded = createRequire(__filename)(file) as { LOCAL_AGENT_SIDE?: IAgentSide };
  const side = loaded.LOCAL_AGENT_SIDE;
  if (side?.kind !== 'local') throw new Error(`${file} holds no local agent side`);
  return side;
};

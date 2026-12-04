import { execFile as execFileCb } from '@/lib/child-process';
import path from 'path';
import { agentPresence } from '@/lib/path-validation';
import { promisify } from 'util';
import { getShellPath } from '@/lib/preflight';
import { parseSemanticVersion } from '@/lib/process-utils';
import type { IAgentPreflight } from '@/lib/providers/types';
import { agentHome } from '@/lib/homes';

const execFile = promisify(execFileCb);
const CMD_TIMEOUT = 5000;

const CLAUDE_KNOWN_DIRS = [path.join(agentHome(), '.local', 'bin')];

/** The known folder that holds a claude binary, null when none does, or the code of a stat the side could not make. */
const findClaudeBinary = async (): Promise<string | null | { code: string }> => {
  for (const dir of CLAUDE_KNOWN_DIRS) {
    const presence = await agentPresence(path.join(dir, 'claude'));
    if (presence === true) return dir;
    if (presence !== false) return presence;
  }
  return null;
};

export const runClaudePreflight = async (): Promise<IAgentPreflight> => {
  const resolvedPath = await getShellPath();
  let installed = false;
  let version: string | null = null;
  try {
    const { stdout } = await execFile('claude', ['--version'], {
      timeout: CMD_TIMEOUT,
      env: { PATH: resolvedPath },
    });
    installed = true;
    version = parseSemanticVersion(stdout);
  } catch {
    installed = false;
  }

  // Through the agent side (S5b2-2d; the 2d-4 consult ruling): a check it could not read is unknown (loggedIn null, and
  // `unread` names it), never "not installed" or "not logged in". An unknown binary path leaves the login unasked.
  const binary = installed ? null : await findClaudeBinary();
  if (binary !== null && typeof binary === 'object') {
    return { installed, version, binaryPath: null, loggedIn: null, unread: { check: 'binaryPath', code: binary.code } };
  }
  if (!installed && binary === null) return { installed, version, binaryPath: null, loggedIn: false };
  const login = await agentPresence(path.join(agentHome(), '.claude'));
  if (typeof login === 'object') return { installed, version, binaryPath: binary, loggedIn: null, unread: { check: 'loggedIn', code: login.code } };
  return { installed, version, binaryPath: binary, loggedIn: login };
};

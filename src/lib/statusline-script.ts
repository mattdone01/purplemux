import path from 'path';
import { agentHome } from '@/lib/homes';

const BASE_DIR = path.join(agentHome(), '.purplemux');
export const STATUSLINE_SCRIPT_PATH = path.join(BASE_DIR, 'statusline.sh');
export const RATE_LIMITS_FILE = path.join(BASE_DIR, 'rate-limits.json');

/**
 * Claude runs this with its status JSON on stdin. The token is the tab's own `PMUX_TAB_TOKEN`, sent with the tab's tmux
 * session, which the route checks; the host token file is read only when the variable is unset. The token reaches curl
 * on fd 3 from a here-document, never on its command line (`/proc/<pid>/cmdline` is readable by every process of the
 * user). tmux is bounded by `timeout` where coreutils has it.
 */
export const STATUSLINE_SCRIPT_CONTENT = `#!/bin/sh
PORT_FILE="$HOME/.purplemux/port"
TOKEN_FILE="$HOME/.purplemux/cli-token"
[ -f "$PORT_FILE" ] || exit 0
PORT=$(cat "$PORT_FILE")
TOKEN="\${PMUX_TAB_TOKEN:-}"
[ -z "$TOKEN" ] && [ -f "$TOKEN_FILE" ] && TOKEN=$(cat "$TOKEN_FILE")
[ -n "$TOKEN" ] || exit 0
STATUS_TIMEOUT=""
command -v timeout >/dev/null 2>&1 && STATUS_TIMEOUT="timeout 1"
SESSION=$($STATUS_TIMEOUT tmux display-message -p '#{session_name}' 2>/dev/null) || SESSION=""
case "$SESSION" in *[!A-Za-z0-9_.-]*) SESSION="" ;; esac
curl -sf --max-time 2 -X POST \\
  -H 'Content-Type: application/json' \\
  -H @/dev/fd/3 \\
  --data-binary @- \\
  "http://localhost:\${PORT}/api/status/statusline?session=\${SESSION}" 2>/dev/null 3<<STATUS_HEADERS || exit 0
x-pmux-token: \${TOKEN}
STATUS_HEADERS
`;

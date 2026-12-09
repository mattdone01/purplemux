import { agentSide } from '@/lib/agent-side';
import { AGENT_LIST_MAX_ENTRIES } from '@/lib/agent-side/types';
import { STATUSLINE_SCRIPT_CONTENT } from '@/lib/statusline-script';

/**
 * The hook scripts the server installs into `~/.purplemux/`. Pure: no logger,
 * no server state, so `scripts/install-hook-scripts.ts` can render a release's
 * scripts before that release's server starts (ADR-0020).
 *
 * Next routes import this module, so Turbopack traces every file operation in
 * it. The directory installer (`path.join(dir, name)` over the script list)
 * was a path the trace could not scope, and it took the whole project into
 * `.next/standalone`; it lives in `hook-scripts-install.ts`. Not every
 * argument-built path does this (hook-spool.ts and hook-floors.ts build some and
 * trace cleanly): the guard is `scripts/post-build.js`, which refuses a
 * whole-project standalone tree whatever caused it.
 */

export const HOOK_SPOOL_DIRNAME = 'hook-spool';

/**
 * The prefix of the fingerprint `spool_hook` writes for the token a refused POST sent (later_drain_preboot_auth): the
 * drain hashes the same text (`hookAuthFingerprint`, hook-spool.ts). Plain text: it goes into a printf format.
 */
export const HOOK_AUTH_FP_PREFIX = 'purplemux-hook-fp:';

/** The kit file beside a remote hook that holds this server's callback URL for the host (PMUX-REMOTE-URL). */
export const REMOTE_HOOK_URL_FILE = 'callback-url';
/**
 * The most entries a hook leaves in its spool folder (S5c-2 later list, #146 r2). At this count or more, the hook writes
 * no event: it adds one byte to the drop marker and returns. A quarter of the drain's list bound
 * (AGENT_LIST_MAX_ENTRIES), so a full spool still lists with room for the pulled remote events, temporaries, bad/ and the
 * floors file. Past the bound the newest events are the ones lost, so what is left is a stale tail: a drain that finds
 * the drop marker replays none of the local events (#156 r1 (1)), as after a long outage, and the poll recovers each
 * tab's state. Counting stops at the bound: `find | head` prints at most this many names (find itself reads the folder
 * in batches, so somewhat more entries; about 0.05 s at 32k on ext4), never a whole-folder list in the hook.
 */
export const HOOK_SPOOL_WRITER_MAX = AGENT_LIST_MAX_ENTRIES / 4;
/**
 * The drop marker in the spool folder: one byte for each event a hook did not write past HOOK_SPOOL_WRITER_MAX. The
 * drain counts its size as dropped events, logs it once, removes it, and then replays no local event of that pass. A dot
 * name, so no listing reads it as an event. A remote hook's marker stays on its host: the pull reads events only.
 */
export const HOOK_SPOOL_DROPPED_FILENAME = '.writer-dropped';
/** The marker stops growing at this size: its count then reads "at least". */
export const HOOK_SPOOL_DROPPED_MAX_BYTES = 1024 * 1024;
/** A body longer than this (a Write's content, a long Bash output) is spooled as metadata only. */
export const HOOK_SPOOL_MAX_BODY = 256 * 1024;
/**
 * The most one hook POST may take, connect included. A hook runs on the agent's critical
 * path: Codex waits for it on every tool call, with no timeout of its own, and Claude kills
 * a hook at `CLAUDE_HOOK_TIMEOUT_SECONDS`. Measured 2026-09-29, an unbounded POST held every
 * Codex tool call for minutes. The bound stays under Claude's timeout with room for the
 * script's own start-up, so a stalled server ends in curl's timeout, not Claude's kill. The
 * POST stays synchronous because the server applies live events in arrival order; a detached
 * PostToolUse could land after the Stop and mark a finished turn busy again.
 */
export const HOOK_MAX_TIME_SECONDS = 2;
/** The `timeout` hook-settings.ts gives Claude's hooks (post-tool: 2). */
export const CLAUDE_HOOK_TIMEOUT_SECONDS = 3;
/**
 * F6 (F10 steps 1-2): the Stop hook waits for the server's decision, which it takes within 1 s. tmux (1 s) plus the
 * POST (STOP_HOOK_MAX_TIME_SECONDS) fit inside this, so a slow server ends in curl's timeout, never Claude's kill.
 */
export const CLAUDE_STOP_HOOK_TIMEOUT_SECONDS = 5;
export const STOP_HOOK_MAX_TIME_SECONDS = 3;
/**
 * Bound on a `tmux display-message` in a hook: a wedged tmux server must not stall the agent
 * either. When it fires, SESSION is empty and the event is lost (the route needs a session), so
 * it sits far above a slow answer: measured 2026-09-29 at load 137, median 8 ms, p90 29 ms, max
 * 107 ms over 40 calls. It cannot grow much: tmux plus the POST must fit Claude's 3 s timeout.
 */
export const HOOK_TMUX_TIMEOUT_SECONDS = 1;

/**
 * Shared shell functions. `post_hook TARGET BODY [curl options]` POSTs one
 * event; when it is not proven delivered, the event goes to `hook-spool/` as one
 * JSON file, written to a dot-named temporary and renamed, which the next
 * server replays in time order.
 *
 * The rule (PMUX-REMOTE-URL r4): spool every event that is not proven delivered, unless the server may have
 * applied it. Delivered is curl exit 0 with a 2xx code. Never spooled, because the request reached the server
 * and a replay could repeat it on a tab whose floor that server never persisted: curl 28 with a non-zero
 * `time_connect` (the timeout fired after the connect), 52 (empty reply) and 56 (receive failure), as when a
 * server cut the connection while it exited. Everything else spools:
 *
 * - no URL or port, no token, or no curl on the host (the POST is skipped);
 * - a curl exit before any request left the host (3, 5, 6, 7, 28 with a zero `time_connect`, 35, 60), curl
 *   127, and any exit this rule does not name;
 * - an empty code, and every non-2xx answer: the hook route answers 3xx, 4xx and 5xx only before it applies
 *   anything (a redirect, 405, 400, 403, a missing tmuxSession, a failure), so a replay cannot repeat an event.
 *   The drain does not replay a 401 or 403 (`0:401`, `0:403`): the route refused the token, and a replay would apply
 *   what it refused (token scoping). One exception (later_drain_preboot_auth, ADR-0020 decision 5): an event an older
 *   server refused before this server's boot, whose `fp` (the tab token's fingerprint, below) is valid now for the
 *   session the event applies to.
 *
 * Each rule came from a lost tab: 2026-11-09, a remote callback name did not resolve (curl 6, nothing spooled);
 * PMUX-REMOTE-URL r3, a callback URL that ended in `/` answered 308 to `//api/status/hook`; r4, a host with no
 * curl exited 127. None of them matched a spool case, and every event of the tab was lost.
 *
 * Only purplemux sessions (`pt-*`) spool, because the Codex hook is global and
 * also fires outside purplemux. `SPOOL_SKIP_EVENT` names a hook event never
 * spooled: Codex PreToolUse, one per tool call. It is not stateless (the receiver maps it to
 * prompt-submit and applies its session metadata, hook-payload.ts), but the PostToolUse that
 * follows each one carries the same transition and metadata and IS spooled, so a replay of the
 * PreToolUse adds nothing. A
 * body over `HOOK_SPOOL_MAX_BODY` is spooled as metadata only (`body: null`,
 * `bodyDropped`, `bodyLength`). Nothing retries: the hook stays one round trip,
 * bounded by `HOOK_MAX_TIME_SECONDS`. The token reaches curl on fd 3 from a
 * here-document, never on its command line: `/proc/<pid>/cmdline` is readable
 * by every process of the user, and a reap audit records a process's args
 * (ADR-0022 review r3).
 */
const SPOOL_FUNCTIONS = `json_escape() {
  printf '%s' "$1" | sed 's/\\\\/\\\\\\\\/g; s/"/\\\\"/g'
}

spool_hook() {
  [ "\${EVENT:-}" = "poll" ] && return 0
  case "$SESSION" in pt-*) ;; *) return 0 ;; esac
  if [ -n "\${SPOOL_SKIP_EVENT:-}" ] \\
    && printf '%s' "$2" | grep -q "\\"hook_event_name\\"[[:space:]]*:[[:space:]]*\\"\${SPOOL_SKIP_EVENT}\\""; then
    return 0
  fi
  SPOOL_BODY="\${2:-null}"
  SPOOL_META=""
  SPOOL_WHY=$(printf '%s' "\${3:-}" | tr -cd 'a-z0-9:-' | cut -c1-32)
  [ -n "$SPOOL_WHY" ] && SPOOL_META=",\\"why\\":\\"$SPOOL_WHY\\""
  # A POST the route refused on the tab's own token: that token's fingerprint, never the token (later_drain_preboot_auth).
  # The host token file's is never written: the drain never replays it. printf is a shell builtin, so the token never
  # reaches a command line.
  case "$SPOOL_WHY" in
    0:401|0:403)
      if [ -n "\${PMUX_TAB_TOKEN:-}" ]; then
        SPOOL_FP=$(printf '${HOOK_AUTH_FP_PREFIX}%s' "\${PMUX_TAB_TOKEN}" | { sha256sum 2>/dev/null || shasum -a 256 2>/dev/null; } | cut -c1-32)
        case "$SPOOL_FP" in *[!0-9a-f]*|'') ;; *) [ \${#SPOOL_FP} -eq 32 ] && SPOOL_META="$SPOOL_META,\\"fp\\":\\"$SPOOL_FP\\"" ;; esac
      fi
      ;;
  esac
  if [ \${#SPOOL_BODY} -gt ${HOOK_SPOOL_MAX_BODY} ]; then
    SPOOL_META="$SPOOL_META,\\"bodyDropped\\":true,\\"bodyLength\\":\${#SPOOL_BODY}"
    SPOOL_BODY="null"
  fi
  SPOOL_DIR="\${HOOK_SPOOL_DIR:-$HOME/.purplemux/${HOOK_SPOOL_DIRNAME}}"
  mkdir -p -m 700 "$SPOOL_DIR" 2>/dev/null || return 0
  # The spool bound: count at most ${HOOK_SPOOL_WRITER_MAX} entries, then stop reading. At the bound, the event is dropped
  # with one byte on the marker (up to its own bound); the hook never waits. With no find, nothing is counted.
  SPOOL_COUNT=$(find "$SPOOL_DIR/" -mindepth 1 -maxdepth 1 2>/dev/null | head -n ${HOOK_SPOOL_WRITER_MAX} | wc -l | tr -cd '0-9')
  if [ "\${SPOOL_COUNT:-0}" -ge ${HOOK_SPOOL_WRITER_MAX} ]; then
    SPOOL_MARK="$SPOOL_DIR/${HOOK_SPOOL_DROPPED_FILENAME}"
    SPOOL_MARKED=$( { wc -c < "$SPOOL_MARK"; } 2>/dev/null | tr -cd '0-9')
    [ "\${SPOOL_MARKED:-0}" -lt ${HOOK_SPOOL_DROPPED_MAX_BYTES} ] && { printf x >> "$SPOOL_MARK"; } 2>/dev/null
    return 0
  fi
  SPOOL_RAND=$(od -An -N4 -tx1 /dev/urandom 2>/dev/null | tr -d ' \\n')
  SPOOL_NAME="\${AT}-$$-\${SPOOL_RAND:-0}"
  SPOOL_TMP="$SPOOL_DIR/.\${SPOOL_NAME}.tmp"
  if { printf '{"v":1,"at":%s,"session":"%s","query":"%s"%s,"body":' "$AT" "$(json_escape "$SESSION")" "$(json_escape "$1")" "$SPOOL_META"
       printf '%s' "$SPOOL_BODY"
       printf '}\\n'; } > "$SPOOL_TMP" 2>/dev/null; then
    mv -f "$SPOOL_TMP" "$SPOOL_DIR/\${SPOOL_NAME}.json" 2>/dev/null || rm -f "$SPOOL_TMP"
  else
    rm -f "$SPOOL_TMP"
  fi
  return 0
}

post_hook() {
  case "$1" in *\\?*) HOOK_TARGET="$1&occurredAt=$AT" ;; *) HOOK_TARGET="$1?occurredAt=$AT" ;; esac
  HOOK_BODY="$2"
  shift 2
  case "$HOOK_TARGET" in *\\?*) HOOK_QUERY="\${HOOK_TARGET#*\\?}" ;; *) HOOK_QUERY="" ;; esac
  HOOK_SKIP=""
  [ -z "\${HOOK_BASE_URL:-$PORT}" ] && HOOK_SKIP="no-url"
  [ -z "$HOOK_SKIP" ] && [ -z "$TOKEN" ] && HOOK_SKIP="no-token"
  [ -z "$HOOK_SKIP" ] && ! command -v curl >/dev/null 2>&1 && HOOK_SKIP="no-curl"
  if [ -n "$HOOK_SKIP" ]; then
    spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_SKIP"
    return 0
  fi
  HOOK_RESULT=$(printf '%s' "$HOOK_BODY" | curl -s -X POST -o /dev/null -w '%{http_code} %{time_connect}' \\
    --connect-timeout 1 --max-time ${HOOK_MAX_TIME_SECONDS} "$@" -H 'Content-Type: application/json' -H @/dev/fd/3 \\
    --data-binary @- "\${HOOK_BASE_URL:-http://localhost:\${PORT}}\${HOOK_TARGET}" 2>/dev/null 3<<HOOK_HEADERS
x-pmux-token: \${TOKEN}
HOOK_HEADERS
)
  HOOK_RC=$?
  HOOK_HTTP="\${HOOK_RESULT%% *}"
  case "$HOOK_RC:$HOOK_HTTP" in
    0:2[0-9][0-9]|52:*|56:*) ;;
    28:*) case "\${HOOK_RESULT#* }" in *[1-9]*) ;; *) spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_RC:$HOOK_HTTP" ;; esac ;;
    *) spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_RC:$HOOK_HTTP" ;;
  esac
  return 0
}

# post_stop TARGET BODY: post_hook for the Claude stop (F6) with the stop's own bound, under the same spool rule. It
# prints nothing: no stop is held, so no answer is ever handed to Claude (party ruling SIMPLIFY).
post_stop() {
  case "$1" in *\\?*) HOOK_TARGET="$1&occurredAt=$AT" ;; *) HOOK_TARGET="$1?occurredAt=$AT" ;; esac
  HOOK_BODY="$2"
  case "$HOOK_TARGET" in *\\?*) HOOK_QUERY="\${HOOK_TARGET#*\\?}" ;; *) HOOK_QUERY="" ;; esac
  HOOK_SKIP=""
  [ -z "\${HOOK_BASE_URL:-$PORT}" ] && HOOK_SKIP="no-url"
  [ -z "$HOOK_SKIP" ] && [ -z "$TOKEN" ] && HOOK_SKIP="no-token"
  [ -z "$HOOK_SKIP" ] && ! command -v curl >/dev/null 2>&1 && HOOK_SKIP="no-curl"
  if [ -n "$HOOK_SKIP" ]; then
    spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_SKIP"
    return 0
  fi
  HOOK_OUT=$(printf '%s' "$HOOK_BODY" | curl -s -X POST -w '\\n%{http_code} %{time_connect}' \\
    --connect-timeout 1 --max-time ${STOP_HOOK_MAX_TIME_SECONDS} -H 'Content-Type: application/json' -H @/dev/fd/3 \\
    --data-binary @- "\${HOOK_BASE_URL:-http://localhost:\${PORT}}\${HOOK_TARGET}" 2>/dev/null 3<<HOOK_HEADERS
x-pmux-token: \${TOKEN}
HOOK_HEADERS
)
  HOOK_RC=$?
  HOOK_NL=$(printf '\\n_'); HOOK_NL="\${HOOK_NL%_}"
  HOOK_RESULT="\${HOOK_OUT##*$HOOK_NL}"
  HOOK_HTTP="\${HOOK_RESULT%% *}"
  case "$HOOK_RC:$HOOK_HTTP" in
    0:2[0-9][0-9]|52:*|56:*) ;;
    28:*) case "\${HOOK_RESULT#* }" in *[1-9]*) ;; *) spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_RC:$HOOK_HTTP" ;; esac ;;
    *) spool_hook "$HOOK_QUERY" "$HOOK_BODY" "$HOOK_RC:$HOOK_HTTP" ;;
  esac
  return 0
}`;

/**
 * The prologue every script shares. The token is the tab's own `PMUX_TAB_TOKEN`, which the server accepts for that
 * tab's session only; the host token file is read only when the variable is unset. The event time is taken first, so a
 * spooled event carries when it happened, not when the POST gave up. It is
 * `%s%N` cut to milliseconds, never `%3N`: uutils `date` (Ubuntu 26.04)
 * prints `%3N` as untruncated, unpadded nanoseconds. A `date` without `%N`
 * (BSD) falls back to whole seconds.
 */
const PROLOGUE = `PORT_FILE="$HOME/.purplemux/port"
TOKEN_FILE="$HOME/.purplemux/cli-token"
AT=$(date +%s%N 2>/dev/null)
case "$AT" in *[!0-9]*) AT="" ;; esac
if [ \${#AT} -eq 19 ]; then AT="\${AT%??????}"; else AT=$(( $(date +%s) * 1000 )); fi
PORT=""
TOKEN=""
SPOOL_SKIP_EVENT=""
HOOK_SPOOL_DIR=""
HOOK_BASE_URL=""
[ -f "$PORT_FILE" ] && PORT=$(cat "$PORT_FILE")
# The tab's own token, for its own session; the host token file only where no tab token is set (old tabs, and the
# global Codex hook outside purplemux).
TOKEN="\${PMUX_TAB_TOKEN:-}"
[ -z "$TOKEN" ] && [ -f "$TOKEN_FILE" ] && TOKEN=$(cat "$TOKEN_FILE")
# \`timeout\` bounds tmux where coreutils has it (Linux); elsewhere tmux runs unbounded, as before.
HOOK_TIMEOUT=""
command -v timeout >/dev/null 2>&1 && HOOK_TIMEOUT="timeout ${HOOK_TMUX_TIMEOUT_SECONDS}"
SESSION=$($HOOK_TIMEOUT tmux display-message -p '#{session_name}' 2>/dev/null) || SESSION=""`;

export const HOOK_SCRIPT_CONTENT = `#!/bin/sh
EVENT="\${1:-poll}"
${PROLOGUE}

${SPOOL_FUNCTIONS}

# Tool activity feeds the signal engine, not the work-state machine. Forward the
# raw hook JSON so the server parses it — sed cannot survive a command string
# containing quotes. Detached, because this fires on every mutating tool call
# and no edit should wait on the round trip.
if [ "$EVENT" = "post-tool" ]; then
  BODY=$(cat)
  [ -n "$BODY" ] || exit 0
  # The background job drops the caller's stdin/stdout/stderr for good: a job that still held
  # them kept Claude waiting for its whole POST (measured 2 s against a stalled server).
  ( exec </dev/null >/dev/null 2>&1; post_hook "/api/status/hook?kind=tool&session=\${SESSION}" "$BODY" ) &
  exit 0
fi

# The Claude stop (F6, F10 steps 1-2): the hook's own JSON (session_id, last_assistant_message, hook_event_name) goes
# to the server. Nothing is printed, whatever the answer: the stop always goes through. A body over the spool limit is
# sent as {}.
if [ "$EVENT" = "stop" ]; then
  BODY=$(cat)
  [ -n "$BODY" ] && [ \${#BODY} -le ${HOOK_SPOOL_MAX_BODY} ] || BODY="{}"
  post_stop "/api/status/hook?kind=stop&session=\${SESSION}" "$BODY" >/dev/null
  exit 0
fi

# The three events that may carry the session's messaging address (ADR-0050) read the hook's JSON once.
HOOK_INPUT=""
case "$EVENT" in session-start|prompt-submit|notification) HOOK_INPUT=$(cat) ;; esac

NOTIFICATION_TYPE=""
if [ "$EVENT" = "notification" ]; then
  NOTIFICATION_TYPE=$(printf '%s\n' "$HOOK_INPUT" | sed -n 's/.*"notification_type"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p')
fi

# SessionStart names why the session (re)started; after an auto-compaction it is
# "compact", which is not a turn end (L30). Only a plain word is forwarded.
SOURCE=""
if [ "$EVENT" = "session-start" ]; then
  SOURCE=$(printf '%s\n' "$HOOK_INPUT" | sed -n 's/.*"source"[[:space:]]*:[[:space:]]*"\\([a-z]*\\)".*/\\1/p' | head -n 1)
fi

# The session's messaging socket (ADR-0050, S1): a Claude seat's SendMessage address, which the server stores for
# \`purplemux tab address\`. Only a path of the grammar ^/[A-Za-z0-9._/-]{1,106}\\.sock$ is forwarded, and the
# permission mode only as a plain word. The session's messaging token is never read.
SOCKET=""
PERMISSION_MODE=""
case "$EVENT" in session-start|prompt-submit|notification)
  SOCKET="\${CLAUDE_CODE_MESSAGING_SOCKET:-}"
  case "$SOCKET" in /?*.sock) ;; *) SOCKET="" ;; esac
  case "$SOCKET" in *[!A-Za-z0-9._/-]*) SOCKET="" ;; esac
  [ \${#SOCKET} -ge 7 ] && [ \${#SOCKET} -le 112 ] || SOCKET=""
  PERMISSION_MODE=$(printf '%s\n' "$HOOK_INPUT" | sed -n 's/.*"permission_mode"[[:space:]]*:[[:space:]]*"\\([A-Za-z]\\{1,32\\}\\)".*/\\1/p' | head -n 1)
  ;;
esac
# A message another session sent by SendMessage also fires UserPromptSubmit, with the prompt wrapped in
# <cross-session-message …> (measured on Claude Code 2.1.329). It is no turn a send started (ADR-0050, D8).
CROSS_SESSION=""
if [ "$EVENT" = "prompt-submit" ]; then
  case "$HOOK_INPUT" in *'"prompt":"<cross-session-message from='*) CROSS_SESSION="true" ;; esac
fi

PAYLOAD="{\\"event\\":\\"\${EVENT}\\",\\"session\\":\\"\${SESSION}\\""
if [ -n "$NOTIFICATION_TYPE" ]; then
  PAYLOAD="\${PAYLOAD},\\"notificationType\\":\\"\${NOTIFICATION_TYPE}\\""
fi
if [ -n "$SOURCE" ]; then
  PAYLOAD="\${PAYLOAD},\\"source\\":\\"\${SOURCE}\\""
fi
if [ -n "$SOCKET" ]; then
  PAYLOAD="\${PAYLOAD},\\"socket\\":\\"\${SOCKET}\\""
fi
if [ -n "$PERMISSION_MODE" ]; then
  PAYLOAD="\${PAYLOAD},\\"permissionMode\\":\\"\${PERMISSION_MODE}\\""
fi
if [ -n "$CROSS_SESSION" ]; then
  PAYLOAD="\${PAYLOAD},\\"crossSession\\":true"
fi
PAYLOAD="\${PAYLOAD}}"

post_hook "/api/status/hook" "$PAYLOAD"

# A tab created before tab tokens has no PMUX_TAB_ID (story 36). At a session
# start, Claude hands this hook a file whose exports reach every later Bash
# command; ask for the tab's hook-time identity with the pane's own workspace
# token and the exact pane's session, and write it there. Never verified.
if [ "$EVENT" = "session-start" ] && [ -n "$PORT" ] && [ -z "\${PMUX_TAB_ID:-}" ] && [ -n "\${PMUX_TOKEN:-}" ] \\
  && [ -n "\${CLAUDE_ENV_FILE:-}" ] && [ -n "\${TMUX_PANE:-}" ]; then
  PANE_SESSION=$($HOOK_TIMEOUT tmux display-message -p -t "$TMUX_PANE" '#{session_name}' 2>/dev/null) || PANE_SESSION=""
  if [ -n "$PANE_SESSION" ]; then
    IDENT=$(curl -s --max-time 2 -X POST -H 'Content-Type: application/json' -H @/dev/fd/3 \\
      -d "{\\"session\\":\\"\${PANE_SESSION}\\"}" "http://localhost:\${PORT}/api/cli/tab-identity" 2>/dev/null 3<<HOOK_HEADERS
x-pmux-token: \${PMUX_TOKEN}
HOOK_HEADERS
)
    ID_TAB=$(printf '%s' "$IDENT" | sed -n 's/.*"tabId"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9_-]*\\)".*/\\1/p')
    ID_WS=$(printf '%s' "$IDENT" | sed -n 's/.*"workspaceId"[[:space:]]*:[[:space:]]*"\\([A-Za-z0-9_-]*\\)".*/\\1/p')
    ID_TOKEN=$(printf '%s' "$IDENT" | sed -n 's/.*"token"[[:space:]]*:[[:space:]]*"\\([0-9a-f]\\{64\\}\\)".*/\\1/p')
    if [ -n "$ID_TAB" ] && [ -n "$ID_WS" ] && [ -n "$ID_TOKEN" ]; then
      # Guarded: a session the server recreates carries its own launch identity, which wins
      # over a stale env file sourced again on resume.
      printf '[ -n "\${PMUX_TAB_ID:-}" ] || { export PMUX_TAB_ID=%s; export PMUX_WORKSPACE_ID=%s; export PMUX_TAB_TOKEN=%s; }\\n' "$ID_TAB" "$ID_WS" "$ID_TOKEN" >> "$CLAUDE_ENV_FILE"
    fi
  fi
fi
exit 0
`;

export const CODEX_HOOK_SCRIPT_CONTENT = `#!/usr/bin/env bash
set -u
${PROLOGUE}
GENERATION="\${PURPLEMUX_CODEX_GENERATION:-}"
SPOOL_SKIP_EVENT="PreToolUse"

${SPOOL_FUNCTIONS}

BODY=$(cat)
post_hook "/api/status/hook?provider=codex&tmuxSession=\${SESSION}&generation=\${GENERATION}" "$BODY"
exit 0
`;

/**
 * Grok Build pipes the hook payload as JSON on stdin. The body is forwarded
 * verbatim and the route reads its camelCase fields — `hookEventName` included,
 * so the event needs no query parameter of its own.
 *
 * The POST is detached and time-boxed: a `Stop` hook runs on the turn's
 * critical path, `PostToolUse` fires on every mutating tool call, and neither
 * may wait on the round trip. Always exits 0, because a non-zero exit from a
 * `Stop` hook would block grok from finishing its turn.
 */
export const GROK_HOOK_SCRIPT_CONTENT = `#!/bin/sh
${PROLOGUE}
[ -n "$SESSION" ] || exit 0

${SPOOL_FUNCTIONS}

BODY=$(cat)
[ -z "$BODY" ] && BODY='{}'

( exec </dev/null >/dev/null 2>&1; post_hook "/api/status/hook?provider=grok&tmuxSession=\${SESSION}" "$BODY" ) &
exit 0
`;

/**
 * Antigravity CLI parses hook stdout strictly as protojson (`hooks.md`).
 * `Stop` expects `{"decision": "..."}` (anything other than `"continue"` allows
 * stopping); other events accept `{}`. The POST runs detached so hooks never
 * stall the agent turn.
 */
export const AGY_HOOK_SCRIPT_CONTENT = `#!/bin/sh
${PROLOGUE}
if [ -z "$SESSION" ]; then
  printf '{}\\n'
  exit 0
fi

${SPOOL_FUNCTIONS}

BODY=$(cat)
[ -z "$BODY" ] && BODY='{}'

( exec </dev/null >/dev/null 2>&1; post_hook "/api/status/hook?provider=agy&tmuxSession=\${SESSION}" "$BODY" ) &
case "$BODY" in
  *'"hookEventName"'*'"Stop"'*) printf '{"decision":"allow"}\\n' ;;
  *) printf '{}\\n' ;;
esac
exit 0
`;

/**
 * The Claude hook of a REMOTE tab (ADR-0022, slice b), installed on the remote
 * host beside the hooks.json that names it. It posts the raw hook JSON to this
 * server's callback URL with the tab's own token (`PMUX_TAB_TOKEN`, from the
 * pane's environment); the server reads the session id and transcript path from
 * the body. The URL is the kit's `callback-url` file, which every create on the
 * host rewrites (PMUX-REMOTE-URL), else the pane's `PMUX_URL`: an `http(s)://`
 * line of URL characters only, never anything the event carries, with any
 * trailing `/` dropped (a `//api/...` target answers 308). An event no
 * server answers spools beside the script, and the server pulls that spool over
 * ssh. The event name is one fixed word from hooks.json; anything else exits.
 */
export const REMOTE_HOOK_SCRIPT_CONTENT = `#!/bin/sh
EVENT="\${1:-}"
AT=$(date +%s%N 2>/dev/null)
case "$AT" in *[!0-9]*) AT="" ;; esac
if [ \${#AT} -eq 19 ]; then AT="\${AT%??????}"; else AT=$(( $(date +%s) * 1000 )); fi
PORT=""
TOKEN="\${PMUX_TAB_TOKEN:-}"
HOOK_KIT_DIR="$(cd "$(dirname "$0")" && pwd)"
HOOK_BASE_URL=""
[ -f "$HOOK_KIT_DIR/${REMOTE_HOOK_URL_FILE}" ] && IFS= read -r HOOK_BASE_URL < "$HOOK_KIT_DIR/${REMOTE_HOOK_URL_FILE}"
while [ "\${HOOK_BASE_URL%/}" != "$HOOK_BASE_URL" ]; do HOOK_BASE_URL="\${HOOK_BASE_URL%/}"; done
case "$HOOK_BASE_URL" in http://?*|https://?*) ;; *) HOOK_BASE_URL="" ;; esac
case "$HOOK_BASE_URL" in *[!]A-Za-z0-9.:/_[-]*) HOOK_BASE_URL="" ;; esac
if [ -z "$HOOK_BASE_URL" ]; then
  HOOK_BASE_URL="\${PMUX_URL:-}"
  while [ "\${HOOK_BASE_URL%/}" != "$HOOK_BASE_URL" ]; do HOOK_BASE_URL="\${HOOK_BASE_URL%/}"; done
fi
HOOK_SPOOL_DIR="$HOOK_KIT_DIR/${HOOK_SPOOL_DIRNAME}"
SPOOL_SKIP_EVENT=""
HOOK_TIMEOUT=""
command -v timeout >/dev/null 2>&1 && HOOK_TIMEOUT="timeout ${HOOK_TMUX_TIMEOUT_SECONDS}"
SESSION=$($HOOK_TIMEOUT tmux display-message -p '#{session_name}' 2>/dev/null) || SESSION=""

${SPOOL_FUNCTIONS}

case "$EVENT" in
  session-start|prompt-submit|notification|stop|pre-compact|post-compact|post-tool) ;;
  *) exit 0 ;;
esac
case "$SESSION" in pt-*) ;; *) exit 0 ;; esac
BODY=$(cat)
[ -n "$BODY" ] || BODY='{}'
TARGET="/api/status/hook?remote=claude&event=\${EVENT}&session=\${SESSION}"
if [ "$EVENT" = "post-tool" ]; then
  ( exec </dev/null >/dev/null 2>&1; post_hook "\${TARGET}&kind=tool" "$BODY" ) &
  exit 0
fi
post_hook "$TARGET" "$BODY"
exit 0
`;

export interface IHookScriptFile {
  name: string;
  content: string;
  mode: number;
}

export const HOOK_SCRIPT_FILES: readonly IHookScriptFile[] = [
  { name: 'status-hook.sh', content: HOOK_SCRIPT_CONTENT, mode: 0o755 },
  { name: 'statusline.sh', content: STATUSLINE_SCRIPT_CONTENT, mode: 0o755 },
  { name: 'codex-hook.sh', content: CODEX_HOOK_SCRIPT_CONTENT, mode: 0o700 },
  { name: 'grok-hook.sh', content: GROK_HOOK_SCRIPT_CONTENT, mode: 0o700 },
  { name: 'agy-hook.sh', content: AGY_HOOK_SCRIPT_CONTENT, mode: 0o700 },
];

/**
 * Replace a script in one rename. `sh` reads a script as it runs it, so a hook
 * that starts during a plain rewrite can execute half of the old file and half
 * of the new one. Returns whether the file changed.
 */
export const writeScriptAtomic = async (target: string, content: string, mode: number): Promise<boolean> => {
  const files = agentSide().files;
  try {
    if ((await files.read(target)) === content) return false;
  } catch {
    // absent or unreadable: write it
  }
  await files.write(target, content, { mode, atomic: true });
  return true;
};

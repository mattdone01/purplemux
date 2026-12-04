#!/usr/bin/env bash
# busy-restart's stand-in for `systemctl --user` (c_deploy_busy_fleet), copied to <scratch>/bin/systemctl and given to
# deploy-live.sh as DEPLOY_SYSTEMCTL. It runs the scratch server only: `releases/current` of the scratch HOME, started
# as the live unit starts it (`node_modules/.bin/tsx server.ts`, NODE_ENV=production) in the scratch environment, in a
# process group of its own. It never calls the real systemctl.
#   start | stop | restart   the scratch server; a stop sends SIGTERM to the group, SIGKILL after 90 s, as systemd's default
#   show -p MainPID --value  the running server's pid, or 0
#   daemon-reload, anything else   nothing
# A restart marks the stop gap (<scratch>/ctl/gap) and waits, at most 10 s, for the cut tab's stop to be sent in it.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/../proof.env"
S="$PROOF_SCRATCH"
[[ "$HOME" == "$S/home" ]] || { echo "busy-restart fake systemctl: HOME=$HOME is not the scratch home" >&2; exit 97; }
PIDFILE="$S/ledger/server.pid"
log() { echo "$(date +%s%3N) $*" >>"$S/ledger/systemctl.log"; }
[[ "${1:-}" == --user ]] && shift
cmd="${1:-}"
(($#)) && shift
log "$cmd $*"

running_pid() {
  local pid
  pid="$(cat "$PIDFILE" 2>/dev/null)"
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && echo "$pid"
}

stop_server() {
  local pid waited=0
  pid="$(running_pid)" || return 0
  kill -TERM -- "-$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null
  while kill -0 -- "-$pid" 2>/dev/null && ((waited < 900)); do sleep 0.1; waited=$((waited + 1)); done
  if kill -0 -- "-$pid" 2>/dev/null; then kill -KILL -- "-$pid" 2>/dev/null; log "SIGKILL after 90 s"; fi
  log "stopped $pid after $((waited / 10)).$((waited % 10)) s"
  : >"$PIDFILE"
}

start_server() {
  local dir pid
  dir="$(readlink -f "$S/home/.purplemux/releases/current")"
  [[ -n "$dir" && -x "$dir/node_modules/.bin/tsx" ]] || { log "no built release at current"; return 1; }
  (
    cd "$dir" || exit 1
    exec setsid env -i \
      PATH="$S/bin:$PROOF_NODE_DIR:/usr/local/bin:/usr/bin:/bin" HOME="$S/home" TMUX_TMPDIR="$PROOF_TMUX_DIR" \
      TMPDIR="$S/tmp" PORT="$PROOF_PORT" HOST=localhost NODE_ENV=production LANG=C.UTF-8 TERM=xterm-256color \
      USER="$PROOF_USER" SHELL=/bin/bash "$dir/node_modules/.bin/tsx" server.ts
  ) >>"$S/ledger/server.log" 2>&1 </dev/null 9>&- &
  pid=$!
  echo "$pid" >"$PIDFILE"
  log "started $pid in $dir"
}

case "$cmd" in
  start) running_pid >/dev/null || start_server ;;
  stop) stop_server ;;
  restart)
    : >"$S/ctl/gap"
    for _ in $(seq 1 100); do [[ -f "$S/ctl/cut-sent" || ! -f "$S/ctl/cut-tab" ]] && break; sleep 0.1; done
    log "gap open; cut sent: $([[ -f "$S/ctl/cut-sent" ]] && echo yes || echo no)"
    stop_server
    start_server
    ;;
  show) running_pid || echo 0 ;;
  *) ;;
esac
exit 0

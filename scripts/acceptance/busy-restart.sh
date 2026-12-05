#!/usr/bin/env bash
# busy-restart.sh — show, on an isolated instance, that deploy-live.sh's forced restart completes with a busy fleet
# (c_deploy_busy_fleet).
#
#   busy-restart.sh --from SHA --to SHA [--busy N] [--keep] [--check-only] [--fetch URL]
#
# It builds FROM as the running release of a scratch HOME, starts it, and gives it a fleet: N busy tabs (a turn that
# does not end), a tab whose turn end with a DONE line is cut in the stop gap (it reports to a scratch orchestrator
# tab), a WAITING tab with a registered background job, and an idle tab. Each busy tab gets two queued `tab send`
# messages. Then it runs TO's own deploy-live.sh with --force-after-timeout against that scratch HOME, and reports:
# the deploy's verdict, the sessions and pane processes kept, every hook event by sequence (delivered live, spooled
# and replayed, cut at the stop), the spool drained, each queued message typed once, the cut end line's forward to the
# orchestrator, the waiting tab's wake, and the run's peak inode use.
#
# Never live: every path (HOME, PMUX_HOME, the releases, the repository, the drop-in, the unit file, the CLI link, the
# fake systemctl, TMPDIR) is inside one scratch root, the tmux sockets in a short folder of their own, and the port is
# not the live one. It checks each before it starts and prints what it checked (never a token). It never runs
# `systemctl`: deploy-live.sh gets a fake one (busy-restart/fake-systemctl.sh) that runs the scratch server only.
# --check-only prints the checks and stops. The scratch is removed at the end unless --keep.
#
# Where: the scratch root is ${PROOF_ROOT:-${XDG_CACHE_HOME:-$HOME/.cache}/pmx-isolated}, never a tmpfs, and it must
# have at least PROOF_MIN_FREE_INODES_PCT (15) % free inodes and PROOF_MIN_FREE_GIB (10) GiB. Every pnpm install runs
# with the store at ${PROOF_STORE_DIR:-`pnpm store path`}, which must not be a tmpfs either: a project on a file
# system without a store makes pnpm create one at that file system's root.
# Inputs: PROOF_REPO_SRC (default: this checkout's repository), PROOF_TMUX_PARENT (/tmp), PROOF_POLL_S (5).
#
# Exit: 0 every check passed; 1 a check failed (the report says which); 2 refused before anything started.

set -uo pipefail

HERE="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
KIT="$HERE/busy-restart"
FROM="" TO="" BUSY=6 KEEP=0 CHECK_ONLY=0 FETCH=""
while (($#)); do
  case "$1" in
    --from) FROM="${2:-}"; shift 2 ;;
    --to) TO="${2:-}"; shift 2 ;;
    --busy) BUSY="${2:-}"; shift 2 ;;
    --keep) KEEP=1; shift ;;
    --check-only) CHECK_ONLY=1; shift ;;
    --fetch) FETCH="${2:-}"; shift 2 ;;
    *) echo "usage: busy-restart.sh --from SHA --to SHA [--busy N] [--keep] [--check-only] [--fetch URL]" >&2; exit 2 ;;
  esac
done
[[ -n "$FROM" && -n "$TO" && "$BUSY" =~ ^[1-8]$ ]] \
  || { echo "usage: busy-restart.sh --from SHA --to SHA [--busy N] [--keep] [--check-only] [--fetch URL]" >&2; exit 2; }

refuse() {
  echo "REFUSED $1" >&2
  echo "  measured: $2" >&2
  echo "  expected: $3" >&2
  exit 2
}
check() { printf 'CHECK %-14s %s\n' "$1" "$2"; }

NODE="$(command -v node || true)"
[[ -n "$NODE" ]] || refuse NODE-MISSING "no node on PATH" "node"
REAL_CURL="$(command -v curl || true)"
[[ -n "$REAL_CURL" ]] || refuse CURL-MISSING "no curl on PATH" "curl"
PNPM="$(command -v pnpm || true)"
[[ -n "$PNPM" ]] || refuse PNPM-MISSING "no pnpm on PATH" "pnpm"
LIVE_HOME="$HOME"
LIVE_PORT="$(head -n 1 "$LIVE_HOME/.purplemux/port" 2>/dev/null || true)"

fs_type() { stat -f -c %T "$1" 2>/dev/null || echo unknown; }
# The file system type, by an injected reader in tests.
fstype_of() { if [[ -n "${PROOF_FSTYPE_OF:-}" ]]; then "$PROOF_FSTYPE_OF" "$1"; else fs_type "$1"; fi; }
on_memory() { [[ "$(fstype_of "$1")" =~ ^(tmpfs|ramfs)$ ]]; }

# ---- where: a disk root with room ----
PARENT="${PROOF_ROOT:-${XDG_CACHE_HOME:-$LIVE_HOME/.cache}/pmx-isolated}"
mkdir -p "$PARENT" || refuse ROOT "cannot create $PARENT" "a scratch root"
PARENT="$(cd "$PARENT" && pwd -P)"
on_memory "$PARENT" && refuse ROOT-ON-TMPFS "$PARENT is on $(fstype_of "$PARENT")" "a scratch root on a disk (PROOF_ROOT)"
read -r inodes ifree < <(df -Pi "$PARENT" | awk 'NR==2 { print $2, $4 }')
free_pct=$((inodes > 0 ? ifree * 100 / inodes : 0))
((free_pct >= ${PROOF_MIN_FREE_INODES_PCT:-15})) \
  || refuse ROOT-INODES "$free_pct% inodes free on $PARENT ($ifree of $inodes)" "at least ${PROOF_MIN_FREE_INODES_PCT:-15}%"
free_gib="$(df -Pk "$PARENT" | awk 'NR==2 { print int($4 / 1048576) }')"
((free_gib >= ${PROOF_MIN_FREE_GIB:-10})) || refuse ROOT-SPACE "$free_gib GiB free on $PARENT" "at least ${PROOF_MIN_FREE_GIB:-10} GiB"
STORE="${PROOF_STORE_DIR:-$(pnpm store path 2>/dev/null)}"
[[ -n "$STORE" ]] || refuse STORE "no pnpm store path" "PROOF_STORE_DIR or pnpm store path"
mkdir -p "$STORE" && STORE="$(cd "$STORE" && pwd -P)"
on_memory "$STORE" && refuse STORE-ON-TMPFS "$STORE is on $(fstype_of "$STORE")" "a pnpm store on a disk (PROOF_STORE_DIR)"

# ---- the scratch ----
S="$(mktemp -d "$PARENT/pmxr.XXXXXX")" || refuse SCRATCH "mktemp failed under $PARENT" "a scratch directory"
T="$(mktemp -d "${PROOF_TMUX_PARENT:-/tmp}/pmxt.XXXXXX")" || { rm -rf "$S"; refuse TMUX-DIR "mktemp failed" "a tmux socket folder"; }
SH="$S/home" PH="$S/home/.purplemux"
RELEASES="$PH/releases" REPO="$S/repo" BIN="$S/bin"
DROPIN="$SH/.config/systemd/user/purplemux.service.d/50-mission-control.conf"
UNIT="$SH/.config/systemd/user/purplemux.service"
CLI_LINK="$SH/.local/bin/purplemux"
SOCK="$T/tmux-$(id -u)/purple"
mkdir -p "$PH" "$RELEASES" "$BIN" "$S/ctl" "$S/ledger/spool" "$S/tmp" "$S/acc" "$S/work/a" "$S/work/b" "$SH/.claude" \
  "$(dirname "$DROPIN")" "$(dirname "$CLI_LINK")"

SERVER_UP=0
cleanup() {
  local rc=$?
  trap '' INT TERM HUP
  if ((SERVER_UP)); then HOME="$SH" "$BIN/systemctl" --user stop purplemux.service >/dev/null 2>&1; fi
  [[ -S "$SOCK" ]] && env -u TMUX TMUX_TMPDIR="$T" tmux -L purple kill-server 2>/dev/null
  # Whatever still runs with the scratch HOME: the stubs, their jobs, a shell.
  local p
  for p in $(grep -l -z -x -F "HOME=$SH" /proc/[0-9]*/environ 2>/dev/null | sed -e 's#^/proc/##' -e 's#/environ$##'); do
    kill -TERM "$p" 2>/dev/null
  done
  if ((KEEP)); then
    echo "KEPT scratch=$S tmux=$T"
  else
    [[ -d "$REPO" ]] && git -C "$REPO" worktree prune 2>/dev/null
    chmod -R u+w "$S" 2>/dev/null
    rm -rf "$S" "$T"
  fi
  exit "$rc"
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

# The port: a free one in 18000-18999 that is not the live one.
PORT=""
for _ in $(seq 1 50); do
  candidate=$((18000 + RANDOM % 1000))
  [[ "$candidate" != "$LIVE_PORT" ]] && ! "$REAL_CURL" -s -m 2 -o /dev/null "http://127.0.0.1:$candidate/" 2>/dev/null && { PORT="$candidate"; break; }
done
[[ -n "$PORT" ]] || refuse NO-FREE-PORT "50 ports in 18000-18999 answered" "a free port"

cat >"$S/proof.env" <<EOF
PROOF_SCRATCH='$S'
PROOF_TMUX_DIR='$T'
PROOF_PORT='$PORT'
PROOF_NODE_DIR='$(dirname "$NODE")'
PROOF_REAL_CURL='$REAL_CURL'
PROOF_USER='$(id -un)'
PROOF_UNIT='$UNIT'
PROOF_DROPIN='$DROPIN'
EOF
install -m 755 "$KIT/fake-systemctl.sh" "$BIN/systemctl"
install -m 755 "$KIT/curl-tap.sh" "$BIN/curl"
install -m 755 "$KIT/stub-claude.cjs" "$BIN/claude"
printf '#!/bin/sh\ntail -n 80 "%s/ledger/server.log"\n' "$S" >"$BIN/journalctl" && chmod 755 "$BIN/journalctl"
# A pane's shell reads the scratch HOME's own start files, not the server's PATH: they put the stand-ins and node first,
# so the pane's `claude` is the stub (a node script) and its hooks' `curl` is the tap.
printf 'export PATH="%s:%s:$PATH"\n' "$BIN" "$(dirname "$NODE")" >"$SH/.bashrc"
printf '[ -f "$HOME/.bashrc" ] && . "$HOME/.bashrc"\n' >"$SH/.profile"

# ---- never live: each path inside the scratch, the port not the live one ----
inside() { local real; real="$(readlink -m "$2")"; [[ "$real" == "$S/"* ]] || refuse NOT-SCRATCH "$1=$real" "a path inside $S"; check "$1" "$real (inside the scratch)"; }
echo "ROOT $PARENT (fs $(fstype_of "$PARENT"), $free_pct% inodes free, $free_gib GiB free)"
check SCRATCH "$S"
inside HOME "$SH"
inside PMUX_HOME "$PH"
inside RELEASES "$RELEASES"
inside DEPLOY_REPO "$REPO"
inside DEPLOY_DROPIN "$DROPIN"
inside DEPLOY_UNIT "$UNIT"
inside DEPLOY_CLI "$CLI_LINK"
inside SYSTEMCTL "$BIN/systemctl"
inside JOURNALCTL "$BIN/journalctl"
inside TMPDIR "$S/tmp"
inside ACCEPT_ROOT "$S/acc"
grep -q '^# busy-restart.s stand-in for `systemctl --user`' "$BIN/systemctl" \
  || refuse SYSTEMCTL-NOT-FAKE "$BIN/systemctl is not the fake" "busy-restart/fake-systemctl.sh"
check SYSTEMCTL-FAKE "yes ($BIN/systemctl runs the scratch server only)"
[[ "$(readlink -m "$T")" == "${PROOF_TMUX_PARENT:-/tmp}"/pmxt.* ]] || refuse TMUX-DIR "$T" "a pmxt.* folder"
((${#SOCK} <= 100)) || refuse SOCKET-PATH-LONG "$SOCK is ${#SOCK} bytes" "at most 100"
check TMUX_TMPDIR "$T (sockets only; $SOCK)"
[[ "$PORT" != "$LIVE_PORT" ]] || refuse LIVE-PORT "port $PORT" "a port other than the live ${LIVE_PORT:-<none>}"
check PORT "$PORT (live: ${LIVE_PORT:-none})"
on_memory "$STORE" && refuse STORE-ON-TMPFS "$STORE" "a disk store"
check PNPM_STORE "$STORE (fs $(fstype_of "$STORE"))"
check LIVE_HOME "$LIVE_HOME (never written)"
if ((CHECK_ONLY)); then echo "CHECK-ONLY: nothing started"; exit 0; fi

# ---- the peak inode use, sampled every 2 s from here to the end ----
base_used="$(df -Pi "$PARENT" | awk 'NR==2 { print $3 }')"
(
  peak=0
  while [[ -d "$S/ledger" ]]; do
    used="$(df -Pi "$PARENT" | awk 'NR==2 { print $3 }')"
    ((used - base_used > peak)) && peak=$((used - base_used)) && echo "$peak" >"$S/ledger/inode-peak"
    sleep 2
  done
) &
SAMPLER=$!

step() { echo "STEP $(date -u +%H:%M:%SZ) $*"; }

# ---- the repository and the FROM release ----
SRC="${PROOF_REPO_SRC:-$(git -C "$HERE" rev-parse --show-toplevel)}"
step "clone $SRC (shared) into the scratch"
git clone -q --shared --no-checkout "$SRC" "$REPO" || refuse CLONE "git clone of $SRC failed" "a shared clone"
[[ -n "$FETCH" ]] && git -C "$REPO" fetch -q "$FETCH" main
FROM="$(git -C "$REPO" rev-parse --verify --quiet "$FROM^{commit}")" || refuse FROM "no commit $FROM in $SRC" "a commit (--fetch URL)"
TO="$(git -C "$REPO" rev-parse --verify --quiet "$TO^{commit}")" || refuse TO "no commit $TO in $SRC" "a commit (--fetch URL)"
check FROM "$FROM"
check TO "$TO"
FROM_DIR="$RELEASES/${FROM:0:12}"
scratch_env_early=(env -i PATH="$BIN:/usr/bin:/bin" HOME="$SH")
step "build the FROM release ${FROM:0:12} (pnpm store $STORE)"
git -C "$REPO" worktree add -q --detach "$FROM_DIR" "$FROM" || exit 1
if ! (cd "$FROM_DIR" && env -u NODE_ENV npm_config_store_dir="$STORE" pnpm install --frozen-lockfile --prefer-offline \
  && env -u NODE_ENV npm_config_store_dir="$STORE" pnpm build) >"$S/ledger/build-from.log" 2>&1; then
  tail -n 20 "$S/ledger/build-from.log" >&2
  echo "FAIL build-from"
  exit 1
fi
ln -sfn "$FROM_DIR" "$RELEASES/current"
printf '[Service]\nWorkingDirectory=%s\nExecStart=\nExecStart=%s/node_modules/.bin/tsx server.ts\n' "$RELEASES/current" "$RELEASES/current" >"$DROPIN"
printf '[Service]\nWorkingDirectory=%s\nExecStart=%s/node_modules/.bin/tsx server.ts\n' "$RELEASES/current" "$RELEASES/current" >"$UNIT"
ln -sfn "$RELEASES/current/bin/purplemux.js" "$CLI_LINK"
# The unit as systemd would have loaded it before the deploy.
"${scratch_env_early[@]}" "$BIN/systemctl" --user daemon-reload
# A deploy that checks out TO's own script, as the live deploy runs the primary checkout's.
git -C "$REPO" worktree add -q --detach "$S/deployer" "$TO" || exit 1

# The scratch environment for every call below: nothing of this shell's own reaches it.
scratch_env=(env -i PATH="$BIN:$(dirname "$NODE"):$(dirname "$PNPM"):/usr/local/bin:/usr/bin:/bin" HOME="$SH" TMUX_TMPDIR="$T" TMPDIR="$S/tmp"
  LANG=C.UTF-8 TERM=xterm-256color USER="$(id -un)" npm_config_store_dir="$STORE")
cli() { "${scratch_env[@]}" node "$CLI_LINK" "$@"; }
api() { "${scratch_env[@]}" "$REAL_CURL" -sS -m 20 "$@"; }

step "start the FROM server on port $PORT"
"${scratch_env[@]}" "$BIN/systemctl" --user start purplemux.service
SERVER_UP=1
for _ in $(seq 1 120); do
  api "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"app":"purplemux"' && break
  sleep 1
done
api "http://127.0.0.1:$PORT/api/health" 2>/dev/null | grep -q '"app":"purplemux"' || { tail -n 30 "$S/ledger/server.log" >&2; echo "FAIL start-from"; exit 1; }

step "a human session and a workspace"
password="proof-$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
api -o /dev/null -H 'Content-Type: application/json' -d "{\"authPassword\":\"$password\"}" "http://127.0.0.1:$PORT/api/auth/setup" || exit 1
api -o /dev/null -c "$S/cookies" -H 'Content-Type: application/json' -d "{\"password\":\"$password\"}" "http://127.0.0.1:$PORT/api/auth/login" || exit 1
# Two workspaces: a workspace holds at most 8 agent tabs (the fleet's WIP cap), and the fleet is 5 + BUSY.
workspace() {
  api -X POST -b "$S/cookies" -H "Origin: http://127.0.0.1:$PORT" -H 'Content-Type: application/json' \
    -d "{\"directory\":\"$S/work/$1\",\"name\":\"proof-$1\"}" "http://127.0.0.1:$PORT/api/workspace" \
    | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).id||"")}catch{}})'
}
WS="$(workspace a)"
WS_B="$(workspace b)"
[[ -n "$WS" && -n "$WS_B" ]] || { echo "FAIL workspace"; exit 1; }
check WORKSPACES "$WS $WS_B"

# tab WS NAME ROLE [create flags...] -> its tab id; the stub reads its role from ctl/<tab>.role.
declare -A TABS=() TAB_WS=()
tab() {
  local ws="$1" name="$2" role="$3" id
  shift 3
  id="$(cli tab create -w "$ws" -n "$name" -t claude-code "$@" 2>>"$S/ledger/cli.err" \
    | grep -o 'tab-[A-Za-z0-9_-]*' | head -n 1)"
  [[ -n "$id" ]] || { echo "FAIL tab create $name: $(tail -n 2 "$S/ledger/cli.err")"; exit 1; }
  echo "$role" >"$S/ctl/$id.role"
  TABS[$name]="$id"
  TAB_WS[$name]="$ws"
  echo "$name $id $role" >>"$S/ledger/tabs.txt"
}
step "the fleet: an orchestrator, $BUSY busy tabs, a cut tab, a waiting tab, an idle tab"
tab "$WS" orch recorder
tab "$WS" cut cut --reports-to "${TABS[orch]}"
echo "${TABS[cut]}" >"$S/ctl/cut-tab"
tab "$WS" waiting waiting
tab "$WS" idle recorder
for i in $(seq 1 "$BUSY"); do
  if ((i <= BUSY / 2)); then tab "$WS" "busy-$i" busy; else tab "$WS_B" "busy-$i" busy; fi
done

# The fleet as the deploy sees it: both workspaces' tab lists, through the scratch CLI (the same shape as
# GET /api/cli/tabs). Every busy tab and the cut tab mid-turn, the waiting tab WAITING.
tabs_json() {
  cli tab list -w "$WS" >"$S/tmp/tabs-a.json" 2>/dev/null
  cli tab list -w "$WS_B" >"$S/tmp/tabs-b.json" 2>/dev/null
  node -e 'const fs=require("fs");const tabs=[];for(const f of process.argv.slice(1)){try{tabs.push(...(JSON.parse(fs.readFileSync(f,"utf8")).tabs||[]))}catch{}}process.stdout.write(JSON.stringify({tabs}))' \
    "$S/tmp/tabs-a.json" "$S/tmp/tabs-b.json"
}
step "wait until the fleet is mid-turn"
want=$((BUSY + 1))
for _ in $(seq 1 120); do
  tabs_json >"$S/ledger/tabs-before.json"
  mid="$(node "$KIT/report.cjs" midturn "$S/ledger/tabs-before.json")"
  [[ "$mid" == "$want "* ]] && break
  sleep 2
done
echo "FLEET mid-turn/waiting: $mid (want $want mid-turn, 1 waiting)"
[[ "$mid" == "$want "* ]] || { echo "FAIL fleet: the deploy would prove nothing without the tabs mid-turn"; exit 1; }

step "queue two messages to each busy tab"
for i in $(seq 1 "$BUSY"); do
  for k in 1 2; do cli tab send -w "${TAB_WS[busy-$i]}" "${TABS[busy-$i]}" "proof-msg busy-$i $k" >>"$S/ledger/send.log" 2>&1; done
done

# Every file the hooks spool, kept as it appears (the new server deletes it when it applies it).
(
  shopt -s nullglob
  while [[ -d "$S/ledger" ]]; do
    for f in "$PH"/hook-spool/*.json "$PH"/hook-spool/bad/*.json; do
      [[ -e "$S/ledger/spool/${f##*/}" ]] || cp -p "$f" "$S/ledger/spool/" 2>/dev/null
    done
    sleep 0.05
  done
) &
WATCHER=$!

step "deploy-live.sh $TO --force-after-timeout (TO's own script, the scratch HOME)"
tmux_before="$(env -u TMUX TMUX_TMPDIR="$T" tmux -L purple list-sessions -F '#{session_name}' 2>/dev/null | sort)"
"${scratch_env[@]}" DEPLOY_REPO="$REPO" DEPLOY_DROPIN="$DROPIN" DEPLOY_UNIT_FILE="$UNIT" DEPLOY_CLI_LINK="$CLI_LINK" \
  DEPLOY_SYSTEMCTL="$BIN/systemctl" DEPLOY_JOURNALCTL="$BIN/journalctl" DEPLOY_POLL_S="${PROOF_POLL_S:-5}" \
  ACCEPT_SCRATCH_PARENT="$S/acc" \
  bash "$S/deployer/scripts/deploy-live.sh" "$TO" --quiet-timeout 30 --force-after-timeout --outside-tab \
  >"$S/ledger/deploy.out" 2>"$S/ledger/deploy.err"
echo "$?" >"$S/ledger/deploy.rc"
step "deploy exit $(cat "$S/ledger/deploy.rc")"
tmux_after="$(env -u TMUX TMUX_TMPDIR="$T" tmux -L purple list-sessions -F '#{session_name}' 2>/dev/null | sort)"
echo "$tmux_before" >"$S/ledger/tmux-before.txt"
echo "$tmux_after" >"$S/ledger/tmux-after.txt"

step "wait for the spool to drain"
for _ in $(seq 1 60); do
  shopt -s nullglob
  left=("$PH"/hook-spool/*.json)
  shopt -u nullglob
  ((${#left[@]} == 0)) && break
  sleep 1
done
sleep 5

step "the cut end line: wait for its forward to the orchestrator (at most 120 s)"
for _ in $(seq 1 60); do grep -q 'proof cut turn end' "$S/ledger/typed-${TABS[orch]}.log" 2>/dev/null && break; sleep 2; done

step "the waiting tab: its job ends now; wait for the wake (at most 120 s)"
kill "$(cat "$S/ctl/${TABS[waiting]}.jobpid")" 2>/dev/null
echo "$(date +%s%3N)" >"$S/ctl/job-ended"
for _ in $(seq 1 60); do [[ -s "$S/ledger/typed-${TABS[waiting]}.log" ]] && break; sleep 2; done

step "end the busy turns; wait for the queued messages (at most 180 s)"
date +%s%3N >"$S/ctl/turns-ended"
for i in $(seq 1 "$BUSY"); do : >"$S/ctl/${TABS[busy-$i]}.stop"; done
for _ in $(seq 1 90); do
  done_tabs=0
  for i in $(seq 1 "$BUSY"); do
    [[ "$(grep -c 'proof-msg' "$S/ledger/typed-${TABS[busy-$i]}.log" 2>/dev/null)" -ge 2 ]] && done_tabs=$((done_tabs + 1))
  done
  ((done_tabs == BUSY)) && break
  sleep 2
done
sleep 10
# The last events (the turn ends, the answers) may spool and drain at a later poll: wait for it before the report.
for _ in $(seq 1 60); do
  shopt -s nullglob
  left=("$PH"/hook-spool/*.json)
  shopt -u nullglob
  ((${#left[@]} == 0)) && break
  sleep 1
done
tabs_json >"$S/ledger/tabs-after.json"

kill "$WATCHER" "$SAMPLER" 2>/dev/null
wait "$WATCHER" "$SAMPLER" 2>/dev/null
# A hook that fired as the turns ended may spool after the wait above: the report reads the spool once it is empty.
for _ in $(seq 1 30); do
  shopt -s nullglob
  left=("$PH"/hook-spool/*.json)
  shopt -u nullglob
  ((${#left[@]} == 0)) && break
  sleep 1
done
echo "$(df -Pi "$PARENT" | awk 'NR==2 { print $3 }')" >"$S/ledger/inode-end"
node "$KIT/report.cjs" report "$S" "$BUSY" "$base_used"

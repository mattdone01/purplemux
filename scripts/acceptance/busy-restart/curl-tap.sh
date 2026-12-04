#!/usr/bin/env bash
# busy-restart's curl tap (c_deploy_busy_fleet), copied to <scratch>/bin/curl. Every curl a scratch pane's hook script
# runs passes through it unchanged, and it writes one line per call from a tab to <scratch>/ledger/tap.log: the time,
# the tab, the event (a post-tool event's sequence number, or the work-state event, or the route), the curl exit and
# curl's output (the HTTP code). A call outside a tab is passed through and not written.
#
# One call is not passed through: the cut tab's stop, in the deploy's stop gap. It is answered as curl exit 52, which
# the hook reads as a connection the old server cut while it exited: no spool, the event is lost (ADR-0020). The
# request is never sent, the worst case of a cut, so the report names it as made by the tap.
set -u
HERE="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=/dev/null
source "$HERE/../proof.env"
[[ "$HOME" == "$PROOF_SCRATCH/home" ]] || { echo "busy-restart curl tap: HOME=$HOME is not the scratch home" >&2; exit 97; }
want_body=0
for arg in "$@"; do [[ "$arg" == "@-" ]] && want_body=1; done
url="${*: -1}"
body=""
if ((want_body)); then
  body="$(cat; printf x)"
  body="${body%x}"
fi
if [[ "$url" == *kind=stop* ]]; then
  mark="stop"
elif [[ "$body" == *'pmux-seq '* ]]; then
  mark="$(grep -o 'pmux-seq [^"]*' <<<"$body" | head -n 1)"
elif [[ "$body" == *'"event":"'* ]]; then
  mark="$(grep -o '"event":"[a-z-]*"' <<<"$body" | head -n 1 | cut -d'"' -f4)"
else
  mark="${url##*/}"
fi
tab="${PMUX_TAB_ID:-}"
log() { [[ -n "$tab" ]] && echo "$(date +%s%3N) $tab $mark rc=$1 out=$2" >>"$PROOF_SCRATCH/ledger/tap.log"; }
if [[ -n "$tab" && "$url" == *kind=stop* && -f "$PROOF_SCRATCH/ctl/gap" && ! -f "$PROOF_SCRATCH/ctl/cut-done" \
  && "$(cat "$PROOF_SCRATCH/ctl/cut-tab" 2>/dev/null)" == "$tab" ]]; then
  : >"$PROOF_SCRATCH/ctl/cut-done"
  log 52 simulated-cut
  exit 52
fi
if ((want_body)); then
  out="$(printf '%s' "$body" | "$PROOF_REAL_CURL" "$@")"
else
  out="$("$PROOF_REAL_CURL" "$@")"
fi
rc=$?
printf '%s' "$out"
log "$rc" "$(tr '\n' ' ' <<<"$out" | tail -c 60)"
exit "$rc"

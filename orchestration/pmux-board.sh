#!/usr/bin/env bash
# pmux-board — one-glance status board for purplemux agent tabs.
#
# Shows every tab's cliState plus the last non-blank line of its pane, so you
# can see at a terminal what each agent is actually doing without opening the UI.
#
# Usage:
#   pmux-board.sh [-w WS_ID]        one shot; without -w, every workspace the token reads (a tab or
#                                   workspace token: its own workspace; the host token file: all of them)
#   watch -n 5 pmux-board.sh -w WS  live board
# Requires: jq, curl, a running purplemux.
#
# Token (token scoping): this tab's own PMUX_TAB_TOKEN, else PMUX_TOKEN; run it inside a purplemux tab. The token
# reaches curl on stdin, never on its command line. With no token in the environment it reads the host token file,
# the old path, which the server counts per route.
set -u

WS=""
while getopts "w:" opt; do case "$opt" in w) WS="$OPTARG" ;; *) exit 2 ;; esac; done
command -v jq >/dev/null || { echo "pmux-board: jq is required" >&2; exit 1; }

PORT="${PMUX_PORT:-$(cat "$HOME/.purplemux/port")}" || exit 1
TOKEN="${PMUX_TAB_TOKEN:-${PMUX_TOKEN:-}}"
[ -n "$TOKEN" ] || TOKEN=$(cat "$HOME/.purplemux/cli-token" 2>/dev/null) || true
[ -n "$TOKEN" ] || { echo "pmux-board: no PMUX_TAB_TOKEN or PMUX_TOKEN: run it inside a purplemux tab" >&2; exit 3; }
API="http://localhost:${PORT}/api/cli"
Q=""; [ -n "$WS" ] && Q="?workspaceId=${WS}"

# GET PATH: the header goes in on stdin.
get() { printf 'x-pmux-token: %s\n' "$TOKEN" | curl -s -H @- "${API}$1"; }

printf '%-12s %-11s %-22s %-16s %s\n' "TAB" "TYPE" "NAME" "STATE" "LAST PANE LINE"
printf '%-12s %-11s %-22s %-16s %s\n' "---" "----" "----" "-----" "--------------"

get "/tabs${Q}" |
  jq -r '.tabs[] | [.tabId,.workspaceId,.panelType,.name] | @tsv' |
while IFS=$'\t' read -r TAB TWS TYPE NAME; do
  S=$(get "/tabs/${TAB}/status?workspaceId=${TWS}")
  STATE=$(jq -r '.cliState // "-"' <<<"$S")
  ALIVE=$(jq -r '.alive' <<<"$S")
  [ "$ALIVE" = "true" ] || STATE="dead"
  LAST=""
  if [ "$TYPE" = "claude-code" ] || [ "$TYPE" = "codex-cli" ] || [ "$TYPE" = "terminal" ]; then
    LAST=$(get "/tabs/${TAB}/result?workspaceId=${TWS}" |
      jq -r '.content // ""' | grep -v '^[[:space:]]*$' | tail -1 | cut -c1-90)
  fi
  printf '%-12s %-11s %-22s %-16s %s\n' "$TAB" "$TYPE" "${NAME:0:22}" "$STATE" "$LAST"
done

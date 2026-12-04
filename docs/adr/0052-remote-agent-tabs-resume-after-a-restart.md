# ADR-0052: Remote agent tabs resume after a restart

## Status
Accepted (2026-12-04). Supersedes ADR-0022 §13 where it says that the boot auto-resume skips a remote tab and that a
remote agent is launched by `tab create --host` only. Amends ADR-0028 §4: a remote agent restarts with its session,
not fresh only.

## Context
After a restart of the server, `auto-resume.ts` skipped every tab with a `host`. Its resume line is this host's own
launch command, and its session check reads an ssh failure as absence. So each remote agent seat came back only when
its lead ran `tab restart`, and that started a new conversation with no memory of the last one.

The pieces for a remote resume exist already:

- the remote kit's launch line (`buildRemoteClaudeCommand`): the remote host's `claude`, the kit's hooks and prompt,
  and the tab's pins, as `tab create --host` types it;
- the remote session's presence with three answers (`sessionPresence`: present, absent, unknown);
- the strict observation of the claude process in the remote pane (`observeRemoteProviderProcess`);
- the revival of a remote session with its identity and tab token (`restartTabSessionUnguarded`);
- the session id of a remote tab, which its hook posts and the layout keeps (`agentState.sessionId`).

## Decision
1. **The resume line.** A remote tab resumes with the kit's launch line plus `--resume <id>`. The id must be a UUID,
   as for a local resume. `launchAgentInTab` builds it for any remote resume (`buildResumeLaunchCommand`), so the boot
   resume and `tab restart` type the same line. A role tab is refused, as at create (ADR-0040).
2. **A phase of its own.** The remote resume runs after the local resume, outside the workspace mapping guard. It
   starts after the status manager holds the tabs and the first hook spool drain applied a spooled session id (at
   most 10 s). It is never awaited by the boot, and the tmux reset route never runs it.
3. **From served state, per tab, under the tab's dispatch lock:**

   | The tab | Act |
   |---|---|
   | session present, claude present | nothing is typed: `live` (one read: no install check, no kit check) |
   | session present, claude absent, a shell in the foreground | claude's install is checked and the kit prepared; then claude and the pane's command are read again, and the resume is typed at once |
   | session present, another process in the foreground | nothing is typed: `skipped`, the process named |
   | session absent | claude's install on the host is checked, the session revived, the shell awaited (at most 10 s), then the resume typed |
   | no answer over ssh, in any read (the pane's command included) | nothing is created or typed: `retrying` |

   The ssh work comes before the pane reads that decide the typing, and the line follows them at once, as on the
   local path. In a revived pane, tmux names the foreground `env`, then `sh`, then the login shell. The line is typed
   at the first shell: it relies on typed input being held in the terminal until the login shell reads it, as a local
   pane's launch already does.

   Inside the lock, from the tab as the layout holds it then: a tab with no session id, a role, or a session id that
   another tab also holds (the layouts read again) is skipped before any ssh call. A tab that another path launched
   since this server started (a restart, an orchestrator's respawn) is skipped, so a second line never lands in a new
   agent. A launch stamp or a restart from before the start counts for nothing: a `priorUnknown` stamp is never
   cleared, and it must not keep a seat away for good. A revival whose host lost the tab's directory keeps the session in HOME and types
   nothing: a session resumes in the directory it ran in. `resumed` is claimed only when claude shows in the pane
   within 15 s of the line; otherwise `failed`.
4. **One host at a time per host.** The tabs of a host run one after another; hosts run in parallel. The first
   silence stops the host's pass, so a silent host costs one ssh timeout, not one per tab.
5. **The retry.** A silent host gets one timer: 30 s, 1, 2 and 5 min, then every 5 min. Each retry reads the layouts
   again. After 24 h of silence its tabs read `skipped`, and the retries stop.
6. **On the tab.** Each outcome goes to the log and to an in-memory record per tab, served as `remoteResume` in
   `tab status` (the 503 answer included) and in the fleet row. A launch, a restart or a close clears it.
7. **`tab restart`.** A remote tab resumes its session as a local one does. `resumeSkipped: 'remote'` is no longer
   sent; it stays in the type for an older client. A host that started the revived pane in HOME gives `cwd-lost`.

## Consequences
- After a restart of the server, a live remote agent keeps running with no keys typed, and a remote agent whose host
  also restarted comes back with its conversation.
- After a restart of the remote host only, no boot pass runs on this server. The way back is a restart of the tab
  (`tab restart`, or an orchestrator's respawn), which now resumes the session.
- A shell in a remote agent tab's pane receives the resume line, as a local one does. The strict observation must
  read the agent absent first; an unreadable process table types nothing.
- The local resume does not change. Two local tabs that hold one session id are still both resumed; only the remote
  phase checks for that.

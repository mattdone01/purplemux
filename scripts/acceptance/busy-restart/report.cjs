#!/usr/bin/env node
'use strict';

// busy-restart's report (c_deploy_busy_fleet): reads the scratch ledgers and prints one RESULT line per check and a
// VERDICT. A check that does not hold prints FAIL with what it measured; the desk's two named cases print LIMIT when
// they do not hold (a known limit, not a failure of the run).
//   report.cjs midturn TABS_JSON           -> "<mid-turn count> <waiting count>", by deploy-live's own rule
//   report.cjs report SCRATCH BUSY BASE    -> the report

const fs = require('fs');
const path = require('path');

const read = (file, fallback = '') => {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
};
const lines = (file) => read(file).split('\n').filter(Boolean);
const tabsOf = (file) => {
  try {
    const body = JSON.parse(read(file, '{}'));
    return Array.isArray(body.tabs) ? body.tabs : [];
  } catch {
    return [];
  }
};

// deploy-live-helpers.cjs: mid-turn is busy with a last event other than stop; busy after a stop is WAITING.
const isWaiting = (tab) => tab.cliState === 'busy' && tab.lastEvent?.name === 'stop';
const isMidTurn = (tab) => tab.cliState === 'busy' && !isWaiting(tab);

if (process.argv[2] === 'midturn') {
  const tabs = tabsOf(process.argv[3]);
  process.stdout.write(`${tabs.filter(isMidTurn).length} ${tabs.filter(isWaiting).length}\n`);
  process.exit(0);
}

const [, , mode, scratch, busyArg, baseArg] = process.argv;
if (mode !== 'report' || !scratch) {
  process.stderr.write('usage: report.cjs midturn TABS_JSON | report SCRATCH BUSY BASE_INODES\n');
  process.exit(2);
}
const L = (name) => path.join(scratch, 'ledger', name);
const busy = Number(busyArg);
const results = [];
const result = (state, name, text) => {
  results.push(state);
  process.stdout.write(`RESULT ${state.padEnd(5)} ${name}: ${text}\n`);
};

// ---- the tabs ----
const tabs = lines(L('tabs.txt')).map((line) => {
  const [name, id, role] = line.split(' ');
  return { name, id, role };
});
const byName = Object.fromEntries(tabs.map((t) => [t.name, t]));
const nameOf = Object.fromEntries(tabs.map((t) => [t.id, t.name]));

// ---- the deploy ----
const deployOut = read(L('deploy.out'));
const field = (key) => (deployOut.match(new RegExp(`^${key}=(.*)$`, 'm')) || [])[1] ?? '';
const rc = read(L('deploy.rc')).trim();
const quiet = field('QUIET');
const deployed = rc === '0' && field('VERDICT') === 'deployed';
result(deployed && /^forced after timeout/.test(quiet) ? 'PASS' : 'FAIL', 'deploy',
  `exit ${rc} VERDICT=${field('VERDICT')} QUIET=${quiet} SESSIONS=${field('SESSIONS')} HEALTH=${field('HEALTH')} ANNOUNCED=${field('ANNOUNCED') || '-'}`);
const midBefore = (quiet.match(/\((\d+) mid-turn/) || [])[1];
result(midBefore === String(busy + 1) ? 'PASS' : 'FAIL', 'busy at the restart', `${midBefore ?? '?'} mid-turn tabs forced (want ${busy + 1})`);

// ---- sessions and pane processes ----
const before = lines(L('tmux-before.txt'));
const after = new Set(lines(L('tmux-after.txt')));
const missing = before.filter((s) => !after.has(s));
const stubs = tabs.map((t) => ({ ...t, pid: read(L(`stub-${t.id}.pid`)).trim() }));
const gone = stubs.filter((t) => !t.pid || !fs.existsSync(`/proc/${t.pid}`) || !read(`/proc/${t.pid}/cmdline`).includes('claude'));
result(missing.length === 0 && gone.length === 0 && before.length > 0 ? 'PASS' : 'FAIL', 'sessions kept',
  `${before.length - missing.length}/${before.length} tmux sessions after the restart; ${stubs.length - gone.length}/${stubs.length} agent processes the same pid${gone.length ? ` (gone: ${gone.map((t) => t.name).join(', ')})` : ''}`);

// ---- every hook event, by sequence ----
// tap.log: "<ms> <tab> <mark...> rc=<n> out=<curl output>"; a post-tool mark is "pmux-seq <tab> <n>".
const taps = lines(L('tap.log')).map((line) => {
  const m = line.match(/^(\d+) (\S+) (.*) rc=(\d+) out=(.*)$/);
  return m ? { at: Number(m[1]), tab: m[2], mark: m[3], rc: Number(m[4]), out: m[5].trim() } : null;
}).filter(Boolean);
const delivered = (t) => t.rc === 0 && /^2\d\d\b/.test(t.out);
const cut = (t) => t.rc === 52 || t.rc === 56;
// A 401 or 403 is spooled (why 0:401, 0:403). A drain before later_drain_preboot_auth never replays it: it is lost. A drain
// with it replays an older server's refusal when the token is valid now, and says so; then the event counts as replayed.
const refused = (t) => t.rc === 0 && /^40[13]\b/.test(t.out);
const drainText = read(L('server.log')).replace(/\x1b\[[0-9;]*m/g, '');
const drainRefused = [...drainText.matchAll(/hook spool drain: .*?(\d+) refused/g)].reduce((sum, m) => sum + Number(m[1]), 0);
const drainReplaysRefused = /refused on a token this server accepts, replayed/.test(drainText) && drainRefused === 0;
// curl 28 after the connect (a time_connect above 0): the request reached the server, so the hook does not spool it, and
// whether the server applied it is unknown (ADR-0020). It is counted on its own, never as lost or as delivered.
const timedOut = (t) => t.rc === 28 && Number((t.out.split(' ')[1] ?? '0')) > 0;
const spoolFiles = fs.readdirSync(L('spool')).filter((f) => f.endsWith('.json'));
const spooled = spoolFiles.map((f) => read(path.join(L('spool'), f)));
const emitted = [];
for (const t of tabs) {
  for (const line of lines(L(`stub-${t.id}.log`))) {
    const m = line.match(/^\d+ hook post-tool seq (\d+)$/);
    if (m) emitted.push({ tab: t.id, seq: Number(m[1]) });
  }
}
const counts = { live: 0, replayed: 0, replayedAfter403: 0, cut: 0, refused: 0, unknown: 0, lost: 0, twice: 0 };
const lostList = [];
const refusedList = [];
for (const e of emitted) {
  const mark = `pmux-seq ${e.tab} ${e.seq}`;
  const sent = taps.filter((t) => t.mark === mark);
  const inSpool = spooled.filter((body) => body.includes(`${mark}\\"`) || body.includes(`${mark}"`)).length;
  const live = sent.some(delivered);
  if (live && inSpool > 0) counts.twice += 1;
  if (live) counts.live += 1;
  else if (sent.some(refused) && inSpool > 0 && drainReplaysRefused) { counts.replayed += 1; counts.replayedAfter403 += 1; }
  else if (sent.some(refused)) { counts.refused += 1; refusedList.push(`${nameOf[e.tab]}#${e.seq} at ${sent.find(refused).at}`); }
  else if (inSpool > 0) counts.replayed += 1;
  else if (sent.some(cut)) counts.cut += 1;
  else if (sent.some(timedOut)) counts.unknown += 1;
  else { counts.lost += 1; lostList.push(`${nameOf[e.tab]}#${e.seq}`); }
}
result(counts.twice === 0 && counts.lost === 0 && counts.refused === 0 ? 'PASS' : 'FAIL', 'post-tool events by sequence',
  `${emitted.length} sent: ${counts.live} delivered live, ${counts.replayed} spooled and replayed`
  + `${counts.replayedAfter403 ? ` (${counts.replayedAfter403} of them answered 403 by the old server, replayed by the new one)` : ''}, ${counts.cut} cut at the stop, `
  + `${counts.refused} answered 401/403 and so never replayed${refusedList.length ? ` (${refusedList.slice(0, 8).join(', ')})` : ''}, `
  + `${counts.unknown} timed out after the connect (outcome unknown, not spooled by design), `
  + `${counts.lost} lost otherwise${lostList.length ? ` (${lostList.slice(0, 8).join(', ')})` : ''}, ${counts.twice} both live and spooled`);
const stateTaps = taps.filter((t) => !t.mark.startsWith('pmux-seq'));
const stateSpooled = spooled.filter((body) => !body.includes('pmux-seq')).length;
result('INFO', 'work-state events', `${stateTaps.filter(delivered).length} delivered live, ${stateSpooled} spooled, ${stateTaps.filter(cut).length} cut (the tap's one included)`);

// ---- the spool drained ----
const home = path.join(scratch, 'home', '.purplemux', 'hook-spool');
// The spool's own files are dot files (`.floors.json`, a temporary): an event file is not.
const left = fs.existsSync(home) ? fs.readdirSync(home).filter((f) => f.endsWith('.json') && !f.startsWith('.')) : [];
const bad = fs.existsSync(path.join(home, 'bad')) ? fs.readdirSync(path.join(home, 'bad')) : [];
const drainLines = lines(L('server.log')).filter((line) => /hook spool|spooled hook|replay/i.test(line)).slice(-6);
result(left.length === 0 && bad.length === 0 ? 'PASS' : 'FAIL', 'spool drained',
  `${spoolFiles.length} files spooled in the gap; ${left.length} left, ${bad.length} in bad/`);
for (const line of drainLines) process.stdout.write(`  server: ${line.slice(0, 220)}\n`);

// ---- each queued message typed once, after the turn ended ----
const turnsEnded = Number(read(path.join(scratch, 'ctl', 'turns-ended')).trim()) || 0;
const msgFaults = [];
let typedOnce = 0;
for (let i = 1; i <= busy; i += 1) {
  const t = byName[`busy-${i}`];
  const typed = lines(L(`typed-${t?.id}.log`));
  for (const k of [1, 2]) {
    const hits = typed.filter((line) => line.includes(`proof-msg busy-${i} ${k}`));
    const early = hits.filter((line) => Number(line.split(' ')[0]) < turnsEnded);
    if (hits.length === 1 && early.length === 0) typedOnce += 1;
    else msgFaults.push(`busy-${i} msg ${k}: typed ${hits.length}x${early.length ? `, ${early.length} before its turn ended` : ''}`);
  }
}
result(msgFaults.length === 0 ? 'PASS' : 'FAIL', 'queued messages', `${typedOnce}/${busy * 2} typed exactly once, after the turn ended${msgFaults.length ? `; ${msgFaults.join('; ')}` : ''}`);

// ---- the desk's case 1: the cut turn end's line reaches the orchestrator once ----
const cutTab = byName.cut;
const simulated = taps.filter((t) => t.tab === cutTab?.id && t.out === 'simulated-cut').length;
const forwards = lines(L(`typed-${byName.orch?.id}.log`)).filter((line) => line.includes(`proof cut turn end ${cutTab?.id}`)).length;
result(forwards === 1 ? 'PASS' : 'LIMIT', 'cut turn end forwarded',
  `the cut tab's DONE stop was cut by the tap ${simulated}x (curl exit 52, never sent); its end line reached the orchestrator ${forwards}x (want 1)`);

// ---- the desk's case 2: the WAITING tab's job ends after the restart, and the tab is woken ----
const jobEnded = Number(read(path.join(scratch, 'ctl', 'job-ended')).trim()) || 0;
// A wake names the job; the inbox's extra Enter after a paste is an empty line, not a second wake.
const wakes = lines(L(`typed-${byName.waiting?.id}.log`)).filter((line) => Number(line.split(' ')[0]) >= jobEnded && line.includes('proof-job'));
result(wakes.length === 1 ? 'PASS' : 'LIMIT', 'waiting tab woken',
  `the job ended after the restart; the tab was woken ${wakes.length}x (want 1)${wakes[0] ? `: ${wakes[0].replace(/^\d+ /, '').slice(0, 120)}` : ''}`);

// ---- the states after ----
const afterTabs = Object.fromEntries(tabsOf(L('tabs-after.json')).map((t) => [t.tabId, t]));
const stateOf = (t) => {
  const a = afterTabs[t?.id];
  return a ? `${a.cliState}${a.lastEvent?.name ? `/${a.lastEvent.name}` : ''}` : 'absent';
};
const stuck = tabs.filter((t) => t.role === 'busy' && afterTabs[t.id]?.cliState === 'busy' && !isWaiting(afterTabs[t.id]));
result(stuck.length === 0 ? 'PASS' : 'FAIL', 'states after',
  tabs.map((t) => `${t.name}=${stateOf(t)}`).join(' '));

// ---- the peak inode use ----
const peak = Number(read(L('inode-peak')).trim()) || 0;
const end = Number(read(L('inode-end')).trim()) || 0;
result('INFO', 'peak inode use', `${peak} inodes over the start on the scratch root (${end - Number(baseArg)} at the end, before the scratch is removed)`);

const failed = results.filter((s) => s === 'FAIL').length;
const limits = results.filter((s) => s === 'LIMIT').length;
process.stdout.write(`VERDICT ${failed ? 'FAIL' : 'PASS'} (${failed} failed, ${limits} known limits)\n`);
process.exit(failed ? 1 : 0);

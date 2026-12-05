#!/usr/bin/env node
'use strict';

// busy-restart's stand-in for `claude` (c_deploy_busy_fleet). It is copied to <scratch>/bin/claude, so its process
// args end in `claude`, as purplemux's agent detection reads them. It keeps Claude's own files (the session pid file,
// the transcript) and fires the server's own installed hook script, `~/.purplemux/status-hook.sh`, with the JSON
// Claude would send. It never runs a model. Its role comes from <scratch>/ctl/<tab>.role:
//   busy       a turn that does not end: prompt-submit, then a post-tool event every second, each with a sequence
//              number, until <scratch>/ctl/<tab>.stop exists; then a stop with no end line.
//   cut        busy until the deploy's stop gap (<scratch>/ctl/gap), then a turn end with a DONE line, written to the
//              transcript and sent as the stop that the curl tap cuts.
//   waiting    a turn that starts a background job, registers it (`tab bg add --notify self`) and ends on a stop:
//              WAITING while the job lives.
//   recorder   no turn of its own.
// After its turn every role records each line typed into it (<scratch>/ledger/typed-<tab>.log) and answers it as a
// short turn of its own: prompt-submit, a reply, stop. While it waits for input it draws Claude's empty composer, a `❯`
// line between two rules: the inbox types only into a pane whose screen shows one (composer-readiness.ts).

const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');
const readline = require('readline');

if (process.argv.includes('--version')) {
  process.stdout.write('2.1.330 (Claude Code, busy-restart stand-in)\n');
  process.exit(0);
}

const HOME = process.env.HOME;
const SCRATCH = path.dirname(HOME);
const TAB = process.env.PMUX_TAB_ID || 'no-tab';
const WS = process.env.PMUX_WORKSPACE_ID || '';
const CTL = path.join(SCRATCH, 'ctl');
const LEDGER = path.join(SCRATCH, 'ledger');
const HOOK = path.join(HOME, '.purplemux', 'status-hook.sh');
const CLI = path.join(HOME, '.local', 'bin', 'purplemux');
const session = crypto.randomUUID();
const cwd = process.cwd();

const stamp = () => Date.now();
const note = (line) => fs.appendFileSync(path.join(LEDGER, `stub-${TAB}.log`), `${stamp()} ${line}\n`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Claude's own files: the session pid file the server reads, and the transcript.
fs.mkdirSync(path.join(HOME, '.claude', 'sessions'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.claude', 'sessions', `${process.pid}.json`),
  JSON.stringify({ pid: process.pid, sessionId: session, cwd, startedAt: Date.now() }));
const projectDir = path.join(HOME, '.claude', 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
fs.mkdirSync(projectDir, { recursive: true });
const transcript = path.join(projectDir, `${session}.jsonl`);
let parent = null;
const record = (entry) => {
  const uuid = crypto.randomUUID();
  fs.appendFileSync(transcript, `${JSON.stringify({ ...entry, uuid, parentUuid: parent, sessionId: session, cwd, timestamp: new Date().toISOString() })}\n`);
  parent = uuid;
};
const userTurn = (text) => record({ type: 'user', message: { role: 'user', content: text } });
const toolCall = (command) => record({
  type: 'assistant',
  message: { role: 'assistant', stop_reason: 'tool_use', content: [{ type: 'tool_use', id: `toolu_${crypto.randomUUID()}`, name: 'Bash', input: { command } }] },
});
const reply = (text) => record({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });

/** Fires the server's hook script as Claude does: the event name as its argument, the hook JSON on stdin. */
const hook = (event, eventName, extra, mark) => {
  note(`hook ${event} ${mark}`);
  const body = { session_id: session, transcript_path: transcript, cwd, hook_event_name: eventName, ...extra };
  const run = cp.spawnSync('sh', [HOOK, event], { input: JSON.stringify(body), timeout: 30_000, stdio: ['pipe', 'ignore', 'ignore'] });
  note(`hook-done ${event} ${mark} rc=${run.status}`);
};

const startTurn = (text) => {
  userTurn(text);
  hook('prompt-submit', 'UserPromptSubmit', { prompt: text }, `prompt ${text}`);
};

const endTurn = (text, mark) => {
  reply(text);
  hook('stop', 'Stop', { last_assistant_message: text, stop_hook_active: false }, mark);
};

/** A post-tool event with its sequence number, in the command, where the tap and the spool show it. */
let seq = 0;
const work = () => {
  seq += 1;
  const command = `pmux-seq ${TAB} ${seq}`;
  show(`⏺ Bash(${command})`);
  toolCall(command);
  hook('post-tool', 'PostToolUse', { tool_name: 'Bash', tool_input: { command }, tool_response: { stdout: '' } }, `seq ${seq}`);
};

const exists = (name) => fs.existsSync(path.join(CTL, name));

/** What the pane shows: a line of work, or the empty composer with the cursor after its `❯ `, as Claude draws it. */
const show = (line) => process.stdout.write(`${line}\n`);
const RULE = '─'.repeat(40);
const composer = () => process.stdout.write(`\n${RULE}\n❯ \n${RULE}\x1b[1A\x1b[3G`);

const roleOf = async () => {
  for (let i = 0; i < 600; i += 1) {
    try {
      return fs.readFileSync(path.join(CTL, `${TAB}.role`), 'utf8').trim();
    } catch {
      await sleep(100);
    }
  }
  return 'recorder';
};

/** Each typed line: recorded, then answered as a short turn. */
const recordTyped = () => {
  const lines = readline.createInterface({ input: process.stdin });
  composer();
  lines.on('line', (line) => {
    fs.appendFileSync(path.join(LEDGER, `typed-${TAB}.log`), `${stamp()} ${line}\n`);
    if (line.trim() === '') {
      composer();
      return;
    }
    show('');
    startTurn(line);
    show('⏺ Noted.');
    endTurn('Noted.', 'stop answer');
    composer();
  });
};

const main = async () => {
  fs.writeFileSync(path.join(LEDGER, `stub-${TAB}.pid`), `${process.pid}\n`);
  const role = await roleOf();
  note(`start role=${role} session=${session}`);
  hook('session-start', 'SessionStart', { source: 'startup' }, 'session-start');
  if (role === 'busy' || role === 'cut') {
    startTurn(`proof turn of ${TAB}`);
    while (!(role === 'busy' ? exists(`${TAB}.stop`) : exists('gap'))) {
      work();
      await sleep(1000);
    }
    if (role === 'busy') {
      endTurn('Turn finished.', 'stop plain');
    } else {
      endTurn(`DONE: proof cut turn end ${TAB}`, 'stop cut');
      fs.writeFileSync(path.join(CTL, 'cut-sent'), `${stamp()}\n`);
    }
  } else if (role === 'waiting') {
    startTurn(`proof waiting turn of ${TAB}`);
    const job = cp.spawn('sleep', ['3600'], { detached: true, stdio: 'ignore' });
    job.unref();
    fs.writeFileSync(path.join(CTL, `${TAB}.jobpid`), `${job.pid}\n`);
    const added = cp.spawnSync('node', [CLI, 'tab', 'bg', 'add', '-w', WS, TAB, '--pid', String(job.pid), '--label', 'proof-job', '--notify', 'self'], { encoding: 'utf8', timeout: 30_000 });
    note(`bg-add rc=${added.status} ${(added.stdout || '').trim()} ${(added.stderr || '').trim()}`.slice(0, 400));
    endTurn('Waiting on the background job.', 'stop waiting');
  }
  note('recording');
  recordTyped();
};

main().catch((error) => {
  note(`error ${error && error.stack ? error.stack.split('\n')[0] : error}`);
});

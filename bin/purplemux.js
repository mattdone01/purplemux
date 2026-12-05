#!/usr/bin/env node

// CLI 진입점에서는 부모 shell의 env를 이미 상속받은 상태라
// Electron의 login shell resolve 로직이 재동작할 필요가 없다.
process.env.PURPLEMUX_CLI = '1';

// The server's threadpool (src/lib/agent-side/thread-budgets.ts, SERVER_THREADPOOL_SIZE): libuv reads it when the pool
// first runs, so it is set before the first require, and only for a start of the server (a CLI command keeps the
// default pool). A value the caller set stays.
if ((!process.argv[2] || process.argv[2] === 'start') && process.env.UV_THREADPOOL_SIZE === undefined) {
  process.env.UV_THREADPOOL_SIZE = '64';
}

if (!process.env.__PMUX_PRISTINE_ENV) {
  process.env.__PMUX_PRISTINE_ENV = JSON.stringify(process.env);
}

const path = require('path');

const { CLI_COMMANDS } = require('./cli-commands.js');

import('update-notifier')
  .then(({ default: updateNotifier }) => {
    updateNotifier({ pkg: require('../package.json') }).notify();
  })
  .catch(() => {});

const cmd = process.argv[2];

if (cmd && CLI_COMMANDS.has(cmd)) {
  require('./cli.js').run();
} else if (!cmd || cmd === 'start') {
  process.env.NODE_ENV = process.env.NODE_ENV || 'production';
  process.env.__PMUX_APP_DIR = path.resolve(__dirname, '..');
  require('../dist/server.js');
} else {
  // A usage error (exit 2) under the CLI exit-code contract (ADR-0016).
  process.stderr.write(`error: unknown command: ${cmd}. Run 'purplemux help' for usage. (usage error — fix the command)\n`);
  process.exit(2);
}

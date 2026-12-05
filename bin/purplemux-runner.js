#!/usr/bin/env node
// The runner of service-user mode (S5c): a process of the agents' user that serves the server's agent side. It is
// started by the install (S8), never by hand. PMUX_RUNNER_SOCKET overrides the socket path for a test.
'use strict';

// The runner's threadpool (src/lib/agent-side/thread-budgets.ts, RUNNER_THREADPOOL_SIZE): set before the first require,
// so before anything can use the pool, which libuv sizes once, at its first use. A value given by the caller is kept;
// the runner logs runner-threadpool-small when it is under what the budgets need.
if (process.env.UV_THREADPOOL_SIZE === undefined) process.env.UV_THREADPOOL_SIZE = '128';

require('../dist/runner.js');

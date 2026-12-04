#!/usr/bin/env node
// The runner of service-user mode (S5c): a process of the agents' user that serves the server's agent side. It is
// started by the install (S8), never by hand. PMUX_RUNNER_SOCKET overrides the socket path for a test.
'use strict';

require('../dist/runner.js');

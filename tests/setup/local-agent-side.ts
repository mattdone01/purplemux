import { beforeEach } from 'vitest';
import { setAgentSide } from '@/lib/agent-side';

// The server installs its agent side at start (src/lib/agent-side/boot.ts; S5d consult ruling (A)). A test runs no
// server, so each test starts with the local side in place, as single-user mode has it. The import runs before each
// test, after the test file's own vi.mock calls, so a test that mocks node-pty or child_process gets a local side that
// uses the mock. A test that wants another side sets it in its own beforeEach or in the test.
beforeEach(async () => {
  setAgentSide((await import('@/lib/agent-side/local')).LOCAL_AGENT_SIDE);
});

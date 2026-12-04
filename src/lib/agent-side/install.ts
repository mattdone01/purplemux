import { bootAgentSide } from '@/lib/agent-side/boot';

// Run at import: server.ts imports this module second, after pristine-env, so the agent side is in place before any
// module runs a command at its own import (S5d consult ruling (A)).
bootAgentSide();

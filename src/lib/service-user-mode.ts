import { agentUser } from '@/lib/homes';

/**
 * Service-user mode: the server runs under a Unix user of its own and drives the agents' user, named by
 * `PMUX_AGENT_USER`. Unset, the server and its agents share one user, as in a single-user install.
 */
export const serviceUserMode = (env: NodeJS.ProcessEnv = process.env): boolean => agentUser(env) !== undefined;

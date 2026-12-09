import type { NextApiRequest, NextApiResponse } from 'next';
import { agyProvider } from '@/lib/providers/agy';
import { checkAgentAvailabilityForPanelType, toAgentAvailabilityError } from '@/lib/agent-availability';
import { createLogger } from '@/lib/logger';

const log = createLogger('agy-launch-command');

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const body = req.body as { resumeSessionId?: unknown; model?: unknown; effort?: unknown } | undefined;
  const resumeSessionId = typeof body?.resumeSessionId === 'string' && body.resumeSessionId.trim()
    ? body.resumeSessionId.trim()
    : null;
  const model = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : undefined;
  const effort = typeof body?.effort === 'string' && body.effort.trim() ? body.effort.trim() : undefined;

  try {
    const availability = await checkAgentAvailabilityForPanelType(agyProvider.panelType);
    if (!availability.ok) {
      return res.status(availability.status).json(toAgentAvailabilityError(availability));
    }
    const command = resumeSessionId
      ? await agyProvider.buildResumeCommand(resumeSessionId, { model, effort })
      : await agyProvider.buildLaunchCommand({ model, effort });
    return res.status(200).json({ command });
  } catch (err) {
    log.error(`agy launch command build failed: ${err instanceof Error ? err.message : err}`);
    return res.status(500).json({ error: 'Failed to build Antigravity launch command' });
  }
};

export default handler;

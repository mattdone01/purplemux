import type { NextApiRequest, NextApiResponse } from 'next';
import { bodyOf, requireCaller, requireMethod } from '@/lib/lease-http';
import { isMissionControlError } from '@/lib/mission-control-errors';

/**
 * POST { key, value } — a launch-verified tab asks the owner to grant a role key (mc-receipts R7). The server opens a
 * `confirm` item that quotes the exact key and value; the owner's Yes in the owner's own web or phone session makes the server
 * write the key as itself. `value: null` unsets it. The key is on a fixed allow-list: `mission.opener.owner-chat`.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!requireMethod(req, res, 'POST')) return;
  const caller = await requireCaller(req, res);
  if (!caller) return;
  const body = bodyOf(req);
  const { isRoleGrantError, openRoleGrant, roleGrantDeps } = await import('@/lib/role-grant-service');
  try {
    const result = await openRoleGrant(await roleGrantDeps(), caller, { key: body.key, value: Object.hasOwn(body, 'value') ? body.value : undefined });
    return res.status(201).json(result);
  } catch (err) {
    if (isRoleGrantError(err)) return res.status(err.status).json({ error: err.message, code: err.code });
    // The item's own refusal (the question validator, a lost run binding) keeps its Mission Control code.
    if (isMissionControlError(err)) return res.status(err.status).json({ error: err.message, code: err.code });
    throw err;
  }
};

export default handler;

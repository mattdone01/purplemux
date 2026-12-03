import type { NextApiRequest, NextApiResponse } from 'next';
import { defaultAddressLookupDeps, lookupAddress } from '@/lib/address-lookup';
import { remoteHostUnreachableBody } from '@/lib/cli-error';
import { requireCaller, requireMethod } from '@/lib/lease-http';
import { RemoteHostError } from '@/lib/remote-host';
import { answerRoleAddress } from '@/lib/role-http';
import { defaultRoleHolderDeps } from '@/lib/role-holders';

/**
 * GET ?role=&workspaceId= — the SendMessage address of the tab that holds the role now (mc-receipts R2), through the
 * walls and the audit of `tab address` (ADR-0050). Nobody holds the role: 409 `role-unheld`.
 */
const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (!requireMethod(req, res, 'GET')) return;
  const caller = await requireCaller(req, res);
  if (!caller) return;
  try {
    const lookupDeps = await defaultAddressLookupDeps();
    const answer = await answerRoleAddress(await defaultRoleHolderDeps(), (target) => lookupAddress(lookupDeps, caller, target), caller, req.query);
    return res.status(answer.status).json(answer.body);
  } catch (err) {
    if (err instanceof RemoteHostError && !res.headersSent) return res.status(503).json(remoteHostUnreachableBody(err));
    throw err;
  }
};

export default handler;

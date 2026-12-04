import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import type { NextApiRequest, NextApiResponse } from 'next';
import { resolveCliScope } from '@/lib/workspace-token';

/**
 * GET /api/cli/quick-prompts?name=NAME — one saved quick prompt, by name: `{ name, prompt, enabled }` (token scoping,
 * S6c: the status push reads it here, not from the file). The admin token, or a service token with the `quick-prompt`
 * route; a tab reads its prompts in the web view. A file that does not read is 503, never an empty answer; a name no
 * saved prompt has is 404. The saved (custom) prompts only, as the status push reads them.
 */
const isName = (name: string): boolean =>
  name.length >= 1 && name.length <= 100 && ![...name].some((ch) => ch.charCodeAt(0) < 0x20);

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }
  const scope = resolveCliScope(req, { response: res });
  if (!scope) return res.status(401).json({ error: 'CLI token required', code: 'unauthorized' });
  if (scope.type !== 'admin' && scope.type !== 'service') {
    return res.status(403).json({ error: 'quick prompts are read with the admin token or a service token', code: 'forbidden' });
  }
  const name = typeof req.query.name === 'string' ? req.query.name : '';
  if (!isName(name)) return res.status(400).json({ error: 'name is required (1 to 100 characters)', code: 'invalid' });
  let saved: unknown;
  try {
    saved = JSON.parse(await fs.readFile(path.join(os.homedir(), '.purplemux', 'quick-prompts.json'), 'utf-8'));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return res.status(404).json({ error: `no quick prompt named ${JSON.stringify(name)}`, code: 'not-found' });
    }
    return res.status(503).json({ error: `the quick prompts do not read (${(err as Error).name})`, code: 'quick-prompts-unavailable' });
  }
  const custom = saved && typeof saved === 'object' && !Array.isArray(saved) ? (saved as { custom?: unknown }).custom : undefined;
  if (!Array.isArray(custom)) {
    return res.status(503).json({ error: 'the quick prompts file holds no list of saved prompts', code: 'quick-prompts-unavailable' });
  }
  const entry = custom.find((c): c is Record<string, unknown> => !!c && typeof c === 'object' && (c as { name?: unknown }).name === name);
  if (!entry) return res.status(404).json({ error: `no quick prompt named ${JSON.stringify(name)}`, code: 'not-found' });
  return res.status(200).json({
    name,
    prompt: typeof entry.prompt === 'string' ? entry.prompt : null,
    enabled: entry.enabled !== false,
  });
};

export default handler;

import type { NextApiRequest, NextApiResponse } from 'next';
import { readSavedQuickPrompt } from '@/lib/quick-prompts-store';
import { resolveCliScope } from '@/lib/workspace-token';

/**
 * GET /api/cli/quick-prompts?name=NAME — one saved quick prompt, by name: `{ name, prompt, enabled }` (token scoping,
 * S6c: the status push reads it here, not from the file). The admin token, or a service token with the `quick-prompt`
 * route; a tab reads its prompts in the web view. A file that does not read, or an entry with no text, is 503, never an
 * empty answer; a name no saved prompt has is 404. The saved (custom) prompts only, as the status push reads them.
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
  const read = await readSavedQuickPrompt(name);
  if (read.kind === 'absent') return res.status(404).json({ error: `no quick prompt named ${JSON.stringify(name)}`, code: 'not-found' });
  if (read.kind === 'unreadable') return res.status(503).json({ error: read.reason, code: 'quick-prompts-unavailable' });
  const { entry } = read;
  // A saved prompt without text is a damaged entry, not an empty prompt: refused, as a file that does not read is.
  if (typeof entry.prompt !== 'string') {
    return res.status(503).json({ error: `the quick prompt ${JSON.stringify(name)} holds no text`, code: 'quick-prompts-unavailable' });
  }
  return res.status(200).json({ name, prompt: entry.prompt, enabled: entry.enabled !== false });
};

export default handler;

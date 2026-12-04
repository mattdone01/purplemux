import type { NextApiRequest, NextApiResponse } from 'next';
import fs from 'fs/promises';
import path from 'path';
import { countCodexJsonlFiles } from '@/lib/stats/jsonl-parser-codex';
import { collectJsonlFiles } from '@/lib/stats/stats-cache';
import { serverHome } from '@/lib/homes';

const CACHE_PATH = path.join(serverHome(), '.purplemux', 'stats', 'cache.json');

/**
 * The main Claude transcripts, listed by the agent side (S5b2-2d), as the stats cache lists them. A listing the side
 * cannot make rejects: the route never shows a failed listing as no files.
 */
const countJsonlFiles = async (): Promise<number> => (await collectJsonlFiles()).length;

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method-not-allowed' });
  }

  const [claudeFileCount, codexFileCount] = await Promise.all([
    countJsonlFiles(),
    countCodexJsonlFiles(),
  ]);
  const fileCount = claudeFileCount + codexFileCount;

  try {
    await fs.access(CACHE_PATH);
    return res.status(200).json({ exists: true, fileCount });
  } catch {
    return res.status(200).json({ exists: false, fileCount });
  }
};

export default handler;

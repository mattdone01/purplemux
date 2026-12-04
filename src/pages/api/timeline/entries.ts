import type { NextApiRequest, NextApiResponse } from 'next';
import { readEntriesBefore } from '@/lib/session-parser';
import { readCodexEntriesBefore } from '@/lib/session-parser-codex';
import { readGrokEntriesBefore } from '@/lib/session-parser-grok';
import { isPathConfinementError } from '@/lib/confine';
import { isAllowedJsonlPathReal, isCodexJsonlPath, isGrokJsonlPath, withVerifiedTranscript } from '@/lib/path-validation';

const DEFAULT_LIMIT = 256;

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const jsonlPath = typeof req.query.jsonlPath === 'string' ? req.query.jsonlPath : '';
  if (!jsonlPath) {
    return res.status(400).json({ error: 'jsonlPath parameter required' });
  }

  if (!(await isAllowedJsonlPathReal(jsonlPath))) {
    return res.status(403).json({ error: 'Path not allowed' });
  }

  const beforeByte = parseInt(req.query.beforeByte as string, 10);
  if (isNaN(beforeByte) || beforeByte < 0) {
    return res.status(400).json({ error: 'beforeByte parameter required' });
  }

  const limit = parseInt(req.query.limit as string, 10) || DEFAULT_LIMIT;
  const untilByteParam = parseInt(req.query.untilByte as string, 10);
  const untilByte = Number.isFinite(untilByteParam) && untilByteParam >= 0
    ? untilByteParam
    : undefined;

  // `beforeByte` is a cursor into the entry stream, not necessarily a byte
  // offset: grok numbers entries by update ordinal, so the same parameter names
  // the oldest seq the client already holds.
  const isCodex = isCodexJsonlPath(jsonlPath);
  // S10: the bytes are read through the verified descriptor; the request's path only names the session.
  const read = (ioPath: string) => {
    if (isCodex) return readCodexEntriesBefore(jsonlPath, beforeByte, limit, untilByte, ioPath);
    if (isGrokJsonlPath(jsonlPath)) return readGrokEntriesBefore(jsonlPath, beforeByte, limit, ioPath);
    return readEntriesBefore(ioPath, beforeByte, limit);
  };
  let result;
  try {
    result = await withVerifiedTranscript(jsonlPath, read);
  } catch (err) {
    if (isPathConfinementError(err)) return res.status(403).json({ error: 'Path not allowed' });
    // A transcript not written yet reads as empty, as the readers answer for it; nothing is read by the request's path.
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return res.status(200).json({ entries: [], startByteOffset: 0, hasMore: false, replaceEntries: isCodex });
  }

  return res.status(200).json({
    entries: result.entries,
    startByteOffset: result.startByteOffset,
    hasMore: result.hasMore,
    replaceEntries: isCodex,
  });
};

export default handler;

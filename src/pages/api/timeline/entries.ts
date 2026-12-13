import type { NextApiRequest, NextApiResponse } from 'next';
import { readEntriesBefore } from '@/lib/session-parser';
import { readCodexEntriesBefore } from '@/lib/session-parser-codex';
import { readGrokEntriesBefore } from '@/lib/session-parser-grok';
import { readAgyEntriesBefore } from '@/lib/session-parser-agy';
import { isAgyJsonlPath, isAllowedJsonlPathReal, isCodexJsonlPath, isGrokJsonlPath, transcriptSource } from '@/lib/path-validation';
import { READ_FAILED } from '@/lib/timeline-read-failure';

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
  // S10, S5b2-2a: every read is a tail of one pinned file, judged on each opened descriptor. A reader answers a missing
  // file as empty; a refused tail (another file, or one the rule refuses) is answered 403. Any other failed read is an
  // unknown read (later_timeline_empty_on_error): 503 with its code, which the client retries, never an empty page.
  const source = transcriptSource(jsonlPath);
  let result;
  if (isCodex) result = await readCodexEntriesBefore(source, beforeByte, limit, untilByte);
  else if (isGrokJsonlPath(jsonlPath)) result = await readGrokEntriesBefore(source, beforeByte, limit);
  else if (isAgyJsonlPath(jsonlPath)) result = await readAgyEntriesBefore(source, beforeByte, limit);
  else result = await readEntriesBefore(source, beforeByte, limit);
  if (source.refused) return res.status(403).json({ error: 'Path not allowed' });
  if (source.failure) return res.status(503).json({ error: READ_FAILED, code: source.failure });

  return res.status(200).json({
    entries: result.entries,
    startByteOffset: result.startByteOffset,
    hasMore: result.hasMore,
    replaceEntries: isCodex,
  });
};

export default handler;

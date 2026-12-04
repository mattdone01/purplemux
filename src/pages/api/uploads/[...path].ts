import { pipeline } from 'stream/promises';
import type { NextApiRequest, NextApiResponse } from 'next';
import { AGENT_TAIL_MAX_BYTES, type IAgentTail } from '@/lib/agent-side/types';
import { isPathConfinementError } from '@/lib/confine';
import { createLogger } from '@/lib/logger';
import { READ_FAILED, type IReadFailedBody } from '@/lib/timeline-read-failure';
import { failureCode, isAbsentRead, type ITranscriptSource } from '@/lib/transcript-source';
import { getImageMimeForPath, resolveUploadImagePath, uploadImageSource } from '@/lib/uploads-store';

const log = createLogger('uploads');

export const config = {
  api: {
    responseLimit: false,
  },
};

/**
 * The upload's bytes up to the size the first tail saw, which is the Content-Length sent. Each later tail must see the
 * file the first one saw: the pin refuses another file, and a size or an mtime that differs is a file written in place
 * (#196 r1 (4)). Either ends the stream with an error, so the client sees a broken transfer, never a short or a mixed
 * image as a whole one. A write that keeps the size within the mtime's own step is not seen.
 */
async function* uploadBytes(source: ITranscriptSource, first: IAgentTail): AsyncGenerator<Buffer> {
  if (first.data.length > 0) yield first.data;
  let end = first.end;
  while (end < first.size) {
    const more = await source.tail(end, Math.min(AGENT_TAIL_MAX_BYTES, first.size - end));
    if (more.size !== first.size || more.mtimeMs !== first.mtimeMs) throw new Error(`the upload changed at ${end} of ${first.size} bytes`);
    if (more.data.length === 0) throw new Error(`the upload ended at ${end} of ${first.size} bytes`);
    yield more.data;
    end = more.end;
  }
}

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const parts = Array.isArray(req.query.path)
    ? req.query.path
    : typeof req.query.path === 'string'
      ? [req.query.path]
      : [];
  const filePath = resolveUploadImagePath(parts);
  if (!filePath) return res.status(403).json({ error: 'Path not allowed' });

  const mime = getImageMimeForPath(filePath);
  if (!mime) return res.status(415).json({ error: 'Unsupported image type' });

  // The agents' home holds the uploads, so the agent side reads them (S5b2-2d part 7a), in bounded tails of one pinned file.
  const source = uploadImageSource(filePath);
  let first: IAgentTail;
  try {
    first = await source.tail(0, AGENT_TAIL_MAX_BYTES);
  } catch (err) {
    if (isPathConfinementError(err)) return res.status(403).json({ error: 'Path not allowed' });
    if (isAbsentRead(source, err)) return res.status(404).json({ error: 'Not found' });
    // Any other failure says nothing about the file: an error with its code, never a 404.
    const body: IReadFailedBody = { error: READ_FAILED, code: failureCode(err) };
    log.error(`serve upload failed (${body.code}): ${err instanceof Error ? err.message : err}`);
    return res.status(503).json(body);
  }

  res.setHeader('Content-Type', mime);
  res.setHeader('Content-Length', String(first.size));
  res.setHeader('Cache-Control', 'private, max-age=86400');
  try {
    await pipeline(uploadBytes(source, first), res);
  } catch (err) {
    // The head is sent: pipeline destroyed the response, so the client sees the transfer fail.
    log.warn(`an upload was not sent whole (${failureCode(err)}): ${err instanceof Error ? err.message : err}`);
  }
};

export default handler;

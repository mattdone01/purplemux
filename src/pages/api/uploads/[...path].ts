import { pipeline } from 'stream/promises';
import type { NextApiRequest, NextApiResponse } from 'next';
import { isPathConfinementError } from '@/lib/confine';
import { getImageMimeForPath, openUploadImage, resolveUploadImagePath } from '@/lib/uploads-store';
import { createLogger } from '@/lib/logger';

const log = createLogger('uploads');

export const config = {
  api: {
    responseLimit: false,
  },
};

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

  try {
    const handle = await openUploadImage(parts);
    try {
      const info = await handle.stat();
      if (!info.isFile()) return res.status(404).json({ error: 'Not found' });

      res.setHeader('Content-Type', mime);
      res.setHeader('Content-Length', String(info.size));
      res.setHeader('Cache-Control', 'private, max-age=86400');
      await pipeline(handle.createReadStream({ autoClose: false }), res);
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (isPathConfinementError(err)) return res.status(403).json({ error: 'Path not allowed' });
    const code = typeof err === 'object' && err !== null && 'code' in err ? String(err.code) : '';
    if (code === 'ENOENT') return res.status(404).json({ error: 'Not found' });
    log.error(`serve upload failed: ${err instanceof Error ? err.message : err}`);
    return res.status(500).json({ error: 'Failed to serve upload' });
  }
};

export default handler;

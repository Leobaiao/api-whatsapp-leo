import fs from 'node:fs/promises';
import { Router, type Response } from 'express';
import { GatewayRepository } from '../db/repositories.js';
import { getSignedS3DownloadUrl, verifyMediaSignature } from '../wa/media.js';

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function serveMediaById(repo: GatewayRepository, fileId: string, res: Response): Promise<void> {
  const media = await repo.getMediaPathById(fileId);
  if (!media) {
    res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
    return;
  }

  if (media.media_storage === 's3') {
    const s3Url = await getSignedS3DownloadUrl(media.media_path, 300);
    res.redirect(302, s3Url);
    return;
  }

  const content = await fs.readFile(media.media_path).catch(() => null);
  if (!content) {
    res.status(404).json({ error: 'MEDIA_FILE_MISSING' });
    return;
  }

  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (media.media_mime) {
    res.setHeader('Content-Type', media.media_mime);
  }
  if (media.media_filename) {
    res.setHeader('Content-Disposition', `inline; filename="${media.media_filename.replace(/"/g, '')}"`);
  }
  res.send(content);
}

export function createMediaRouter(repo: GatewayRepository): Router {
  const router = Router();

  // URL pública e permanente por UUID para instâncias AltAPI (§4.1 / §5)
  router.get('/p/:fileWithExt', async (req, res, next) => {
    try {
      const fileId = req.params.fileWithExt.split('.')[0] ?? '';
      if (!UUID_REGEX.test(fileId)) {
        res.status(404).json({ error: 'MEDIA_NOT_FOUND' });
        return;
      }
      await serveMediaById(repo, fileId, res);
    } catch (err) {
      next(err);
    }
  });

  // URL assinada com expiração (Z-API / /lab)
  router.get('/:fileId', async (req, res, next) => {
    try {
      const { fileId } = req.params;
      const exp = typeof req.query.exp === 'string' ? req.query.exp : '';
      const sig = typeof req.query.sig === 'string' ? req.query.sig : '';

      if (!UUID_REGEX.test(fileId) || !exp || !sig || !verifyMediaSignature(fileId, exp, sig)) {
        res.status(403).json({ error: 'INVALID_OR_EXPIRED_MEDIA_SIGNATURE' });
        return;
      }

      await serveMediaById(repo, fileId, res);
    } catch (err) {
      next(err);
    }
  });

  return router;
}

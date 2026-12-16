import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { getEnv } from '../config/env.js';
import { signHmacSha256, verifyHmacSha256 } from '../db/crypto.js';

const MIME_EXTENSIONS: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/ogg; codecs=opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'video/mp4': 'mp4',
  'application/pdf': 'pdf',
  'application/octet-stream': 'bin',
};

let cachedS3: S3Client | null = null;

function getS3Client(): S3Client {
  if (!cachedS3) {
    const env = getEnv();
    cachedS3 = new S3Client({
      region: env.S3_REGION,
      ...(env.S3_ENDPOINT ? { endpoint: env.S3_ENDPOINT, forcePathStyle: true } : {}),
      ...(env.S3_ACCESS_KEY_ID && env.S3_SECRET_ACCESS_KEY
        ? {
            credentials: {
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
            },
          }
        : {}),
    });
  }
  return cachedS3;
}

function getMediaSigningSecret(): string {
  const env = getEnv();
  return env.MEDIA_SIGNING_SECRET ?? env.SESSION_SECRET_KEY;
}

export function extensionFromMime(mimeType?: string | null, originalFilename?: string | null): string {
  if (originalFilename) {
    const ext = path.extname(originalFilename).replace(/[^a-zA-Z0-9]/g, '').toLowerCase();
    if (ext) return ext;
  }
  if (mimeType) {
    const normalized = mimeType.split(';')[0].trim().toLowerCase();
    if (MIME_EXTENSIONS[mimeType.toLowerCase()]) return MIME_EXTENSIONS[mimeType.toLowerCase()];
    if (MIME_EXTENSIONS[normalized]) return MIME_EXTENSIONS[normalized];
  }
  return 'bin';
}

export async function saveInboundMedia(params: {
  instanceId: string;
  buffer: Buffer;
  mimeType?: string | null;
  fileName?: string | null;
  permanentPublic?: boolean;
}): Promise<{
  mediaId: string;
  filePath: string;
  storage: 'local' | 's3';
  mimeType: string;
  fileName: string;
  size: number;
  url: string;
}> {
  const env = getEnv();
  const mediaId = crypto.randomUUID();
  const ext = extensionFromMime(params.mimeType, params.fileName);
  const mimeType = params.mimeType ?? 'application/octet-stream';
  const fileName = params.fileName ?? `${mediaId}.${ext}`;
  const size = params.buffer.byteLength;
  const ttlSeconds = env.RETENTION_DAYS * 86_400;
  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  const url = params.permanentPublic
    ? `${base}/media/p/${mediaId}.${ext}`
    : signMediaUrl(mediaId, ttlSeconds);

  if (env.MEDIA_STORAGE === 's3' && env.S3_BUCKET) {
    const key = `${env.S3_PREFIX.replace(/\/+$/, '')}/${params.instanceId}/${mediaId}.${ext}`;
    await getS3Client().send(
      new PutObjectCommand({
        Bucket: env.S3_BUCKET,
        Key: key,
        Body: params.buffer,
        ContentType: mimeType,
      })
    );
    return { mediaId, filePath: key, storage: 's3', mimeType, fileName, size, url };
  }

  const instanceDir = path.resolve(env.MEDIA_DIR, params.instanceId);
  await fs.mkdir(instanceDir, { recursive: true });
  const filePath = path.join(instanceDir, `${mediaId}.${ext}`);
  await fs.writeFile(filePath, params.buffer);

  return { mediaId, filePath, storage: 'local', mimeType, fileName, size, url };
}

export async function getSignedS3DownloadUrl(key: string, expiresInSeconds = 300): Promise<string> {
  const env = getEnv();
  if (!env.S3_BUCKET) {
    throw new Error('S3_BUCKET não configurado');
  }
  return getSignedUrl(
    getS3Client(),
    new GetObjectCommand({ Bucket: env.S3_BUCKET, Key: key }),
    { expiresIn: expiresInSeconds }
  );
}

export async function deleteStoredMediaFiles(
  items: Array<{ media_path: string; media_storage?: string | null }>
): Promise<void> {
  const env = getEnv();
  for (const item of items) {
    if (!item.media_path) continue;
    if (item.media_storage === 's3' && env.S3_BUCKET) {
      await getS3Client()
        .send(new DeleteObjectCommand({ Bucket: env.S3_BUCKET, Key: item.media_path }))
        .catch(() => undefined);
    } else {
      await fs.unlink(item.media_path).catch(() => undefined);
    }
  }
}

export function signMediaUrl(mediaId: string, ttlSeconds = 30 * 86_400): string {
  const env = getEnv();
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${mediaId}:${exp}`;
  const sig = signHmacSha256(getMediaSigningSecret(), payload);
  const base = env.PUBLIC_BASE_URL.replace(/\/+$/, '');
  return `${base}/media/${mediaId}?exp=${exp}&sig=${sig}`;
}

export function verifyMediaSignature(mediaId: string, expRaw: string, sigRaw: string): boolean {
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${mediaId}:${exp}`;
  return verifyHmacSha256(getMediaSigningSecret(), payload, sigRaw);
}

const MAX_OUTBOUND_BYTES = 25 * 1024 * 1024;

export async function resolveOutboundMedia(source: string): Promise<{ buffer: Buffer; mimeType?: string }> {
  if (source.startsWith('http://') || source.startsWith('https://')) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    try {
      const res = await fetch(source, { signal: controller.signal });
      if (!res.ok) {
        throw new Error(`Falha ao baixar mídia da URL: HTTP ${res.status}`);
      }
      const arr = await res.arrayBuffer();
      if (arr.byteLength > MAX_OUTBOUND_BYTES) {
        throw new Error('Arquivo de mídia excede o limite de 25 MB');
      }
      return {
        buffer: Buffer.from(arr),
        mimeType: res.headers.get('content-type') ?? undefined,
      };
    } finally {
      clearTimeout(timeout);
    }
  }

  const dataUrlMatch = /^data:([^;]+);base64,(.+)$/s.exec(source);
  if (dataUrlMatch) {
    const buf = Buffer.from(dataUrlMatch[2], 'base64');
    if (buf.byteLength > MAX_OUTBOUND_BYTES) {
      throw new Error('Arquivo de mídia excede o limite de 25 MB');
    }
    return { buffer: buf, mimeType: dataUrlMatch[1] };
  }

  const buf = Buffer.from(source, 'base64');
  if (buf.byteLength === 0) {
    throw new Error('Conteúdo de mídia inválido (esperado URL ou base64)');
  }
  if (buf.byteLength > MAX_OUTBOUND_BYTES) {
    throw new Error('Arquivo de mídia excede o limite de 25 MB');
  }
  return { buffer: buf };
}

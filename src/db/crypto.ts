import crypto from 'node:crypto';
import { getEnv } from '../config/env.js';

const ALGORITHM = 'aes-256-gcm';

function resolveKey(secretKeyHex?: string): Buffer {
  const hex = secretKeyHex ?? getEnv().SESSION_SECRET_KEY;
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error('SESSION_SECRET_KEY inválida: esperados 64 caracteres hexadecimais (32 bytes)');
  }
  return Buffer.from(hex, 'hex');
}

export interface EncryptedPayload {
  encryptedData: string;
  iv: string;
  authTag: string;
}

export function encrypt(plainText: string, secretKeyHex?: string): EncryptedPayload {
  const key = resolveKey(secretKeyHex);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv(ALGORITHM, key, iv);
  let encrypted = cipher.update(plainText, 'utf8', 'hex');
  encrypted += cipher.final('hex');
  const authTag = cipher.getAuthTag().toString('hex');
  return {
    encryptedData: encrypted,
    iv: iv.toString('hex'),
    authTag,
  };
}

export function decrypt(
  encryptedData: string,
  ivHex: string,
  authTagHex: string,
  secretKeyHex?: string
): string {
  const key = resolveKey(secretKeyHex);
  const decipher = crypto.createDecipheriv(ALGORITHM, key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(authTagHex, 'hex'));
  let decrypted = decipher.update(encryptedData, 'hex', 'utf8');
  decrypted += decipher.final('utf8');
  return decrypted;
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

export function generateToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Compara duas strings em tempo constante via digest SHA-256, evitando vazamento de tamanho.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export function signHmacSha256(secret: string, payload: string | Buffer): string {
  return crypto.createHmac('sha256', secret).update(payload).digest('hex');
}

export function verifyHmacSha256(secret: string, payload: string | Buffer, hexSignature: string): boolean {
  const expected = signHmacSha256(secret, payload);
  return constantTimeEqual(expected, hexSignature.toLowerCase());
}

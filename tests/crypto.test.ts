import { beforeEach, describe, expect, it } from 'vitest';
import { resetEnvCache } from '../src/config/env.js';
import {
  constantTimeEqual,
  decrypt,
  encrypt,
  hashToken,
  signHmacSha256,
  verifyHmacSha256,
} from '../src/db/crypto.js';
import { maskPhone, redactTokenInPath } from '../src/utils/logger.js';
import { signMediaUrl, verifyMediaSignature } from '../src/wa/media.js';

const TEST_SECRET_HEX = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

describe('crypto, assinaturas e mascaramento', () => {
  beforeEach(() => {
    resetEnvCache();
    process.env.DATABASE_URL = 'postgres://test:test@localhost:5432/test';
    process.env.ADMIN_TOKEN = 'test-admin-token-min-16-chars';
    process.env.CLIENT_TOKEN = 'test-client-token-min-16-chars';
    process.env.SESSION_SECRET_KEY = TEST_SECRET_HEX;
    process.env.PUBLIC_BASE_URL = 'https://wa-teste.altdesk.com.br';
  });

  it('criptografa e descriptografa com AES-256-GCM', () => {
    const payload = JSON.stringify({ creds: { me: '5511999999999@s.whatsapp.net' }, noiseKey: 'abc' });
    const enc = encrypt(payload, TEST_SECRET_HEX);
    expect(enc.iv).toHaveLength(24);
    expect(enc.authTag).toHaveLength(32);

    const dec = decrypt(enc.encryptedData, enc.iv, enc.authTag, TEST_SECRET_HEX);
    expect(dec).toBe(payload);
  });

  it('falha ao descriptografar se authTag for adulterada', () => {
    const enc = encrypt('dados-sensiveis', TEST_SECRET_HEX);
    const tamperedTag = (enc.authTag[0] === 'a' ? 'b' : 'a') + enc.authTag.slice(1);
    expect(() => decrypt(enc.encryptedData, enc.iv, tamperedTag, TEST_SECRET_HEX)).toThrow();
  });

  it('compara strings em tempo constante e gera hash SHA-256 consistente', () => {
    expect(constantTimeEqual('segredo-123', 'segredo-123')).toBe(true);
    expect(constantTimeEqual('segredo-123', 'segredo-124')).toBe(false);
    expect(constantTimeEqual('curto', 'muito-mais-longo')).toBe(false);
    expect(hashToken('abc')).toHaveLength(64);
  });

  it('valida assinatura HMAC SHA-256 de webhooks e URLs de mídia', () => {
    const body = JSON.stringify({ event: 'message.received', text: 'oi' });
    const sig = signHmacSha256('whsec_teste', body);
    expect(verifyHmacSha256('whsec_teste', body, sig)).toBe(true);
    expect(verifyHmacSha256('whsec_errado', body, sig)).toBe(false);

    const mediaId = '11111111-1111-1111-1111-111111111111';
    const signedUrl = signMediaUrl(mediaId, 3600);
    const parsed = new URL(signedUrl);
    const exp = parsed.searchParams.get('exp')!;
    const mediaSig = parsed.searchParams.get('sig')!;

    expect(verifyMediaSignature(mediaId, exp, mediaSig)).toBe(true);
    expect(verifyMediaSignature(mediaId, '1000', mediaSig)).toBe(false);
  });

  it('mascara telefones e oculta tokens de URLs para logs (§11)', () => {
    expect(maskPhone('5511999991234')).toBe('55119****1234');
    expect(redactTokenInPath('/instances/123/token/super-secreto/send-text')).toBe(
      '/instances/123/token/[REDACTED]/send-text'
    );
  });
});

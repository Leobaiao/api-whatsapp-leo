import pino from 'pino';

/**
 * Mascara números de telefone conforme seção 11: 5511999991234 -> 55119****1234.
 */
export function maskPhone(phone: string | null | undefined): string {
  if (!phone) return '';
  const digits = phone.replace(/\D/g, '');
  if (digits.length <= 6) {
    return '***';
  }
  const head = digits.slice(0, Math.min(5, digits.length - 4));
  const tail = digits.slice(-4);
  return `${head}****${tail}`;
}

export function redactTokenInPath(urlPath: string): string {
  return urlPath.replace(/(\/instances\/[^/]+\/token\/)[^/]+/gi, '$1[REDACTED]');
}

export const logger = pino({
  level: process.env.LOG_LEVEL || 'info',
  redact: {
    paths: [
      'req.headers["admin-token"]',
      'req.headers["client-token"]',
      'req.headers.authorization',
      'token',
      'adminToken',
      'clientToken',
      'webhookSecret',
      'message',
      'body',
    ],
    censor: '[REDACTED]',
  },
});

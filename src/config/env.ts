import { z } from 'zod';

const boolFlag = z
  .enum(['true', 'false', '1', '0'])
  .optional()
  .transform((v) => v === 'true' || v === '1');

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  PUBLIC_BASE_URL: z.string().url().default('http://localhost:3000'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL é obrigatória'),
  ADMIN_TOKEN: z.string().min(16, 'ADMIN_TOKEN deve ter no mínimo 16 caracteres'),
  CLIENT_TOKEN: z.string().min(16, 'CLIENT_TOKEN deve ter no mínimo 16 caracteres'),
  SESSION_SECRET_KEY: z
    .string()
    .regex(/^[0-9a-fA-F]{64}$/, 'SESSION_SECRET_KEY deve conter exatamente 64 caracteres hex (32 bytes)'),
  MEDIA_SIGNING_SECRET: z.string().min(16).optional(),
  MEDIA_STORAGE: z.enum(['local', 's3']).default('local'),
  MEDIA_DIR: z.string().min(1).default('./data/media'),
  RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(30),
  S3_BUCKET: z.string().optional(),
  S3_REGION: z.string().default('us-east-1'),
  S3_ENDPOINT: z.string().optional(),
  S3_ACCESS_KEY_ID: z.string().optional(),
  S3_SECRET_ACCESS_KEY: z.string().optional(),
  S3_PREFIX: z.string().default('wa-media'),
  ENABLE_LAB: boolFlag,
  MULTI_WORKER: boolFlag,
  WORKER_ID: z.string().min(1).default('worker-1'),
  WORKER_LOCK_TTL_SECONDS: z.coerce.number().int().min(10).max(300).default(30),
  DAILY_TEST_ENABLED: boolFlag,
  DAILY_TEST_CRON_HOUR: z.coerce.number().int().min(0).max(23).default(7),
  DAILY_TEST_INSTANCE_A_ID: z.string().optional(),
  DAILY_TEST_TARGET_PHONE: z.string().optional(),
  DAILY_TEST_ALERT_PHONES: z.string().optional(),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
});

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | null = null;

export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Configuração de ambiente inválida: ${details}`);
  }
  return parsed.data;
}

export function getEnv(): Env {
  if (!cachedEnv) {
    cachedEnv = loadEnv();
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}

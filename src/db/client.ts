import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { getEnv } from '../config/env.js';
import { logger } from '../utils/logger.js';

const { Pool } = pg;

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;

let pool: pg.Pool | null = null;

export function getPool(): pg.Pool {
  if (!pool) {
    const env = getEnv();
    pool = new Pool({
      connectionString: env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30_000,
    });
    pool.on('error', (err) => {
      logger.error({ err }, 'Erro inesperado no pool do Postgres');
    });
  }
  return pool;
}

export async function closePool(): Promise<void> {
  if (pool) {
    await pool.end();
    pool = null;
  }
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>, targetPool = getPool()): Promise<T> {
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function runMigrations(targetPool = getPool()): Promise<void> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const candidatePaths = [
    path.join(__dirname, 'migrations.sql'),
    path.join(process.cwd(), 'src', 'db', 'migrations.sql'),
    path.join(process.cwd(), 'dist', 'db', 'migrations.sql'),
  ];
  const sqlPath = candidatePaths.find((p) => fs.existsSync(p));
  if (!sqlPath) {
    throw new Error('Arquivo migrations.sql não encontrado');
  }
  const sql = fs.readFileSync(sqlPath, 'utf8');
  await targetPool.query(sql);
  logger.info('Migrações do Postgres aplicadas com sucesso');
}

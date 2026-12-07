import {
  BufferJSON,
  initAuthCreds,
  proto,
  type AuthenticationCreds,
  type AuthenticationState,
  type SignalDataSet,
  type SignalDataTypeMap,
} from '@whiskeysockets/baileys';
import { getPool, withTransaction, type DbPool } from '../db/client.js';
import { decrypt, encrypt } from '../db/crypto.js';

interface SessionRow {
  key_id: string;
  encrypted_data: string;
  iv: string;
  auth_tag: string;
}

export async function usePostgresAuthState(
  instanceId: string,
  pool: DbPool = getPool(),
  secretKeyHex?: string
): Promise<{ state: AuthenticationState; saveCreds: () => Promise<void> }> {
  const readData = async (keyId: string): Promise<unknown | null> => {
    const { rows } = await pool.query<SessionRow>(
      `SELECT key_id, encrypted_data, iv, auth_tag
       FROM wa_sessions
       WHERE instance_id = $1 AND key_id = $2`,
      [instanceId, keyId]
    );
    const row = rows[0];
    if (!row) return null;
    const plain = decrypt(row.encrypted_data, row.iv, row.auth_tag, secretKeyHex);
    return JSON.parse(plain, BufferJSON.reviver);
  };

  const writeData = async (keyId: string, value: unknown): Promise<void> => {
    const serialized = JSON.stringify(value, BufferJSON.replacer);
    const { encryptedData, iv, authTag } = encrypt(serialized, secretKeyHex);
    await pool.query(
      `INSERT INTO wa_sessions (instance_id, key_id, encrypted_data, iv, auth_tag, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (instance_id, key_id)
       DO UPDATE SET encrypted_data = EXCLUDED.encrypted_data,
                     iv = EXCLUDED.iv,
                     auth_tag = EXCLUDED.auth_tag,
                     updated_at = NOW()`,
      [instanceId, keyId, encryptedData, iv, authTag]
    );
  };

  const existingCreds = (await readData('creds')) as AuthenticationCreds | null;
  const creds: AuthenticationCreds = existingCreds ?? initAuthCreds();
  if (!existingCreds) {
    await writeData('creds', creds);
  }

  return {
    state: {
      creds,
      keys: {
        get: async <T extends keyof SignalDataTypeMap>(type: T, ids: string[]) => {
          const result: { [id: string]: SignalDataTypeMap[T] } = {};
          if (ids.length === 0) return result;

          const keyIds = ids.map((id) => `${String(type)}-${id}`);
          const { rows } = await pool.query<SessionRow>(
            `SELECT key_id, encrypted_data, iv, auth_tag
             FROM wa_sessions
             WHERE instance_id = $1 AND key_id = ANY($2::text[])`,
            [instanceId, keyIds]
          );

          const prefix = `${String(type)}-`;
          for (const row of rows) {
            const id = row.key_id.slice(prefix.length);
            const plain = decrypt(row.encrypted_data, row.iv, row.auth_tag, secretKeyHex);
            let parsed = JSON.parse(plain, BufferJSON.reviver);
            if (type === 'app-state-sync-key' && parsed) {
              const appStateCls = proto.Message?.AppStateSyncKeyData;
              if (appStateCls && typeof appStateCls.create === 'function') {
                parsed = appStateCls.create(parsed);
              }
            }
            result[id] = parsed as SignalDataTypeMap[T];
          }
          return result;
        },
        set: async (data: SignalDataSet) => {
          await withTransaction(async (client) => {
            for (const category of Object.keys(data) as Array<keyof SignalDataTypeMap>) {
              const entries = data[category];
              if (!entries) continue;
              for (const id of Object.keys(entries)) {
                const value = entries[id];
                const keyId = `${String(category)}-${id}`;
                if (value === null || value === undefined) {
                  await client.query(
                    `DELETE FROM wa_sessions WHERE instance_id = $1 AND key_id = $2`,
                    [instanceId, keyId]
                  );
                } else {
                  const serialized = JSON.stringify(value, BufferJSON.replacer);
                  const { encryptedData, iv, authTag } = encrypt(serialized, secretKeyHex);
                  await client.query(
                    `INSERT INTO wa_sessions (instance_id, key_id, encrypted_data, iv, auth_tag, updated_at)
                     VALUES ($1, $2, $3, $4, $5, NOW())
                     ON CONFLICT (instance_id, key_id)
                     DO UPDATE SET encrypted_data = EXCLUDED.encrypted_data,
                                   iv = EXCLUDED.iv,
                                   auth_tag = EXCLUDED.auth_tag,
                                   updated_at = NOW()`,
                    [instanceId, keyId, encryptedData, iv, authTag]
                  );
                }
              }
            }
          }, pool);
        },
      },
    },
    saveCreds: async () => {
      await writeData('creds', creds);
    },
  };
}

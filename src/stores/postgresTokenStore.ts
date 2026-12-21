import type { CRMVendor } from "../types";
import type { CRMTokenRecord, CRMTokenStore } from "./index";
import {
  createLeaseRefreshLock,
  type CRMRefreshLockOptions,
} from "./refreshLock";
import { fromJsonb } from "./jsonb";
import { tolerateConcurrentSetup } from "./schemaSetup";

export type PostgresQueryRunner = <T = unknown>(
  sql: string,
  params?: unknown[],
) => Promise<T[]>;

export type CreatePostgresCRMTokenStoreOptions = {
  query: PostgresQueryRunner;
  tableName?: string;
  autoMigrate?: boolean;
  /** The refresh lock's lease, kept in `<tableName>_locks`. */
  refreshLock?: CRMRefreshLockOptions;
};

const ensureSchema = async (
  query: PostgresQueryRunner,
  table: string,
): Promise<void> => {
  await query(`
    CREATE TABLE IF NOT EXISTS ${table} (
      user_id TEXT NOT NULL,
      vendor TEXT NOT NULL,
      record_json JSONB NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      PRIMARY KEY (user_id, vendor)
    )
  `);
  await query(
    `CREATE INDEX IF NOT EXISTS idx_${table}_vendor ON ${table}(vendor)`,
  );
  await query(`
    CREATE TABLE IF NOT EXISTS ${table}_locks (
      lock_key TEXT PRIMARY KEY,
      holder TEXT NOT NULL,
      expires_at BIGINT NOT NULL
    )
  `);
};

export const createPostgresCRMTokenStore = async (
  options: CreatePostgresCRMTokenStoreOptions,
): Promise<CRMTokenStore> => {
  const table = options.tableName ?? "crm_tokens";
  if (options.autoMigrate !== false) {
    await ensureSchema(tolerateConcurrentSetup(options.query), table);
  }
  const query = options.query;
  // Taking a free or expired lease is one atomic upsert: the row comes back
  // only when this holder got it.
  const withRefreshLock = createLeaseRefreshLock(
    {
      async acquire(key, holder, ttlMs) {
        const now = Date.now();
        const rows = await query<{ holder: string }>(
          `INSERT INTO ${table}_locks (lock_key, holder, expires_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (lock_key) DO UPDATE SET
             holder = EXCLUDED.holder,
             expires_at = EXCLUDED.expires_at
           WHERE ${table}_locks.expires_at <= $4
           RETURNING holder`,
          [key, holder, now + ttlMs, now],
        );
        return rows[0]?.holder === holder;
      },
      async release(key, holder) {
        await query(
          `DELETE FROM ${table}_locks WHERE lock_key = $1 AND holder = $2`,
          [key, holder],
        );
      },
    },
    options.refreshLock,
  );

  return {
    async get(userId, vendor) {
      const rows = await query<{ record_json: CRMTokenRecord }>(
        `SELECT record_json FROM ${table} WHERE user_id = $1 AND vendor = $2`,
        [userId, vendor],
      );
      const row = rows[0];
      return row ? fromJsonb<CRMTokenRecord>(row.record_json) : null;
    },
    async listUsersForVendor(vendor) {
      const rows = await query<{ user_id: string }>(
        `SELECT user_id FROM ${table} WHERE vendor = $1`,
        [vendor],
      );
      return rows.map((r) => r.user_id);
    },
    async listVendorsForUser(userId) {
      const rows = await query<{ vendor: string }>(
        `SELECT vendor FROM ${table} WHERE user_id = $1`,
        [userId],
      );
      return rows.map((r) => r.vendor as CRMVendor);
    },
    async put(record) {
      await query(
        `INSERT INTO ${table} (user_id, vendor, record_json, created_at, updated_at)
         VALUES ($1, $2, $3::text::jsonb, $4, $5)
         ON CONFLICT (user_id, vendor) DO UPDATE SET
           record_json = EXCLUDED.record_json,
           updated_at = EXCLUDED.updated_at`,
        [
          record.userId,
          record.vendor,
          JSON.stringify(record),
          record.createdAt,
          record.updatedAt,
        ],
      );
    },
    async remove(userId, vendor) {
      const rows = await query<{ count: string }>(
        `WITH deleted AS (
           DELETE FROM ${table}
           WHERE user_id = $1 AND vendor = $2
           RETURNING 1
         )
         SELECT COUNT(*)::text AS count FROM deleted`,
        [userId, vendor],
      );
      return Number(rows[0]?.count ?? "0") > 0;
    },
    withRefreshLock,
  };
};

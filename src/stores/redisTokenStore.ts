import type { CRMVendor } from "../types";
import type { CRMTokenRecord, CRMTokenStore } from "./index";
import {
  createLeaseRefreshLock,
  type CRMRefreshLockOptions,
} from "./refreshLock";

export type RedisLikeClient = {
  get(key: string): Promise<string | null> | string | null;
  /**
   * The refresh lock sets with `"PX", ms, "NX"` after the value, as ioredis
   * and Bun's `RedisClient` take them, and expects `"OK"` or `null` back.
   * Wrap a client that takes options another way (node-redis takes an
   * object).
   */
  set(
    key: string,
    value: string,
    ...options: Array<number | string>
  ): Promise<unknown> | unknown;
  del(key: string): Promise<number> | number;
  sadd(key: string, member: string): Promise<unknown> | unknown;
  srem(key: string, member: string): Promise<unknown> | unknown;
  smembers(key: string): Promise<string[]> | string[];
};

export type CreateRedisCRMTokenStoreOptions = {
  client: RedisLikeClient;
  keyPrefix?: string;
  /** The refresh lock's lease, kept under `<keyPrefix>:refresh-lock:`. */
  refreshLock?: CRMRefreshLockOptions;
};

const tokenKey = (prefix: string, userId: string, vendor: CRMVendor) =>
  `${prefix}:tkn:${userId}:${vendor}`;
const userVendorsKey = (prefix: string, userId: string) =>
  `${prefix}:user-vendors:${userId}`;
const vendorUsersKey = (prefix: string, vendor: CRMVendor) =>
  `${prefix}:vendor-users:${vendor}`;

export const createRedisCRMTokenStore = (
  options: CreateRedisCRMTokenStoreOptions,
): CRMTokenStore => {
  const prefix = options.keyPrefix ?? "crm";
  const client = options.client;
  const lockKey = (key: string) => `${prefix}:refresh-lock:${key}`;
  const withRefreshLock = createLeaseRefreshLock(
    {
      async acquire(key, holder, ttlMs) {
        const reply = await client.set(lockKey(key), holder, "PX", ttlMs, "NX");
        if (reply === "OK") return true;
        if (reply === null || reply === undefined) return false;
        throw new Error(
          `The Redis client answered SET ... PX NX with ${typeof reply}, not "OK" or null; wrap it so the refresh lock can tell whether it got the lease`,
        );
      },
      // Compare, then delete: the lease outlives the refresh by a wide
      // margin, so it can't change hands between the two.
      async release(key, holder) {
        if ((await client.get(lockKey(key))) === holder)
          await client.del(lockKey(key));
      },
    },
    options.refreshLock,
  );

  return {
    async get(userId, vendor) {
      const raw = await client.get(tokenKey(prefix, userId, vendor));
      if (!raw) return null;
      return JSON.parse(raw) as CRMTokenRecord;
    },
    async listUsersForVendor(vendor) {
      const members = await client.smembers(vendorUsersKey(prefix, vendor));
      return members;
    },
    async listVendorsForUser(userId) {
      const members = await client.smembers(userVendorsKey(prefix, userId));
      return members as CRMVendor[];
    },
    async put(record) {
      await client.set(
        tokenKey(prefix, record.userId, record.vendor),
        JSON.stringify(record),
      );
      await client.sadd(userVendorsKey(prefix, record.userId), record.vendor);
      await client.sadd(vendorUsersKey(prefix, record.vendor), record.userId);
    },
    async remove(userId, vendor) {
      const removed = await client.del(tokenKey(prefix, userId, vendor));
      await client.srem(userVendorsKey(prefix, userId), vendor);
      await client.srem(vendorUsersKey(prefix, vendor), userId);
      return Number(removed) > 0;
    },
    withRefreshLock,
  };
};

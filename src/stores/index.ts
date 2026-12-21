import type { CRMVendor } from "../types";

export type CRMVendorTokenContext = {
  instanceUrl?: string;
  apiDomain?: string;
  region?: string;
  subAccountId?: string;
};

export type CRMTokenRecord = {
  userId: string;
  vendor: CRMVendor;
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  scopes?: string[];
  context?: CRMVendorTokenContext;
  createdAt: number;
  updatedAt: number;
};

export type CRMTokenStore = {
  get(userId: string, vendor: CRMVendor): Promise<CRMTokenRecord | null>;
  put(record: CRMTokenRecord): Promise<void>;
  remove(userId: string, vendor: CRMVendor): Promise<boolean>;
  listVendorsForUser(userId: string): Promise<CRMVendor[]>;
  listUsersForVendor?(vendor: CRMVendor): Promise<string[]>;
  /**
   * Run `task` holding this connection's refresh lock, so only one process
   * refreshes a token at a time. Some CRMs void the old refresh token on each
   * refresh: two processes refreshing at once would leave one holding a
   * voided token, and the person would have to reconnect. Optional; every
   * store here has it.
   */
  withRefreshLock?<Result>(
    userId: string,
    vendor: CRMVendor,
    task: () => Promise<Result>,
  ): Promise<Result>;
};

export {
  CRMRefreshLockTimeoutError,
  createLeaseRefreshLock,
  type CRMRefreshLease,
  type CRMRefreshLockOptions,
} from "./refreshLock";

export { createInMemoryCRMTokenStore } from "./inMemoryTokenStore";
export type { CreateInMemoryCRMTokenStoreOptions } from "./inMemoryTokenStore";
export { createRedisCRMTokenStore } from "./redisTokenStore";
export type {
  CreateRedisCRMTokenStoreOptions,
  RedisLikeClient,
} from "./redisTokenStore";
export { createSqliteCRMTokenStore } from "./sqliteTokenStore";
export type {
  CreateSqliteCRMTokenStoreOptions,
  SqliteLikeDatabase,
  SqliteLikeStatement,
} from "./sqliteTokenStore";
export { createPostgresCRMTokenStore } from "./postgresTokenStore";
export type {
  CreatePostgresCRMTokenStoreOptions,
  PostgresQueryRunner,
} from "./postgresTokenStore";
export { createInMemoryCRMLocalEntityStore } from "./localEntityStore";
export type {
  CreateInMemoryCRMLocalEntityStoreOptions,
  CRMLocalEntityOrigin,
  CRMLocalEntityRecord,
  CRMLocalEntityStore,
} from "./localEntityStore";
export { createSqliteCRMLocalEntityStore } from "./sqliteLocalEntityStore";
export type { CreateSqliteCRMLocalEntityStoreOptions } from "./sqliteLocalEntityStore";
export { createPostgresCRMLocalEntityStore } from "./postgresLocalEntityStore";
export type { CreatePostgresCRMLocalEntityStoreOptions } from "./postgresLocalEntityStore";
export { createRedisCRMLocalEntityStore } from "./redisLocalEntityStore";
export type { CreateRedisCRMLocalEntityStoreOptions } from "./redisLocalEntityStore";

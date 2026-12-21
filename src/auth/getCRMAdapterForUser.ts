import {
  recordCRMFailure,
  recordCRMProblem,
  recordCRMSuccess,
  refreshFailureKind,
  watchCRMAdapter,
  watchCRMCalls,
} from "../healthLog";
import {
  CRMRefreshLockTimeoutError,
  type CRMTokenStore,
  type CRMTokenRecord,
  type CRMVendorTokenContext,
} from "../stores";
import type {
  CRMAdapter,
  CRMAdapterFactory,
  CRMAdapterFactoryInput,
  CRMVendor,
} from "../types";

export type CRMRefreshOAuthInput = {
  vendor: CRMVendor;
  refreshToken: string;
  currentRecord: CRMTokenRecord;
};

export type CRMRefreshedToken = {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  context?: CRMVendorTokenContext;
};

export type CRMRefreshOAuth = (
  input: CRMRefreshOAuthInput,
) => Promise<CRMRefreshedToken>;

export type GetCRMAdapterForUserOptions = {
  userId: string;
  vendor: CRMVendor;
  tokenStore: CRMTokenStore;
  adapters: Partial<Record<CRMVendor, CRMAdapterFactory>>;
  refreshOAuth?: CRMRefreshOAuth;
  refreshSkewMs?: number;
  now?: () => number;
};

export type ResolvedCRMAdapter = {
  adapter: CRMAdapter;
  /** The token the adapter was built with. */
  record: CRMTokenRecord;
};

/* One refresh per connection at a time in this process, whichever runtime or
 * caller asks, keyed by the store the caller passed. */
const inFlight = new WeakMap<
  CRMTokenStore,
  Map<string, Promise<CRMTokenRecord>>
>();

const shareRefresh = (
  store: CRMTokenStore,
  key: string,
  run: () => Promise<CRMTokenRecord>,
) => {
  const running =
    inFlight.get(store) ?? new Map<string, Promise<CRMTokenRecord>>();
  inFlight.set(store, running);
  const existing = running.get(key);
  if (existing) return existing;
  const started = run().finally(() => {
    running.delete(key);
  });
  running.set(key, started);
  return started;
};

export const getCRMAdapterForUser = async (
  options: GetCRMAdapterForUserOptions,
): Promise<CRMAdapter> => (await resolveCRMAdapter(options)).adapter;

/**
 * Build a person's adapter, refreshing the token first when it is near its
 * expiry or, with `refusedAccessToken`, when the CRM refused that token. The
 * refresh holds the store's refresh lock and reads the token again under it,
 * so a token another process already refreshed is used, not refreshed again.
 */
export const resolveCRMAdapter = async (
  options: GetCRMAdapterForUserOptions & { refusedAccessToken?: string },
): Promise<ResolvedCRMAdapter> => {
  const now = options.now ?? (() => Date.now());
  const skew = options.refreshSkewMs ?? 60_000;
  const factory = options.adapters[options.vendor];
  if (!factory) {
    throw new Error(`No CRM adapter registered for vendor: ${options.vendor}`);
  }
  // The token store, refreshes and the adapter are recorded for
  // `@absolutejs/crm/health`.
  const tokenStore = watchCRMCalls("storage", "tokens", options.tokenStore);
  const initial = await tokenStore.get(options.userId, options.vendor);
  if (!initial) {
    throw new Error(
      `No token stored for user=${options.userId} vendor=${options.vendor}; complete OAuth flow first`,
    );
  }
  const refreshOAuth = options.refreshOAuth;
  const wanted = (candidate: CRMTokenRecord) =>
    refreshOAuth !== undefined &&
    candidate.refreshToken !== undefined &&
    (options.refusedAccessToken !== undefined
      ? candidate.accessToken === options.refusedAccessToken
      : candidate.expiresAt !== undefined &&
        candidate.expiresAt - skew <= now());

  const key = `${options.vendor}:refresh`;
  const refresh = async (): Promise<CRMTokenRecord> => {
    const latest =
      (await tokenStore.get(options.userId, options.vendor)) ?? initial;
    if (!refreshOAuth || !latest.refreshToken || !wanted(latest)) return latest;
    let refreshed: CRMRefreshedToken;
    try {
      refreshed = await refreshOAuth({
        currentRecord: latest,
        refreshToken: latest.refreshToken,
        vendor: options.vendor,
      });
      // Saving a refresh without a token would break the connection.
      const accessToken: unknown = refreshed.accessToken;
      if (typeof accessToken !== "string" || accessToken === "") {
        recordCRMProblem("tokens", key, "invalid");
        throw new CRMRefreshFailure(
          new Error(
            `The ${options.vendor} refresh answered without an access token; the stored token is kept`,
          ),
        );
      }
      recordCRMSuccess("tokens", key);
    } catch (error) {
      if (error instanceof CRMRefreshFailure) throw error;
      recordCRMFailure("tokens", key, error, refreshFailureKind(error));
      throw new CRMRefreshFailure(error);
    }
    const mergedContext: CRMVendorTokenContext | undefined =
      refreshed.context || latest.context
        ? {
            ...(latest.context ?? {}),
            ...(refreshed.context ?? {}),
          }
        : undefined;
    const next: CRMTokenRecord = {
      ...latest,
      accessToken: refreshed.accessToken,
      updatedAt: now(),
      ...(mergedContext !== undefined ? { context: mergedContext } : {}),
      ...(refreshed.refreshToken !== undefined
        ? { refreshToken: refreshed.refreshToken }
        : {}),
      ...(refreshed.expiresAt !== undefined
        ? { expiresAt: refreshed.expiresAt }
        : {}),
    };
    await tokenStore.put(next);
    return next;
  };

  let record: CRMTokenRecord = initial;
  if (wanted(initial)) {
    // The lock is the caller's store itself, so taking it isn't recorded as
    // a store call; a refresh failing under it is recorded once, as a refresh.
    const lock = options.tokenStore.withRefreshLock?.bind(options.tokenStore);
    try {
      record = await shareRefresh(
        options.tokenStore,
        `${options.userId}::${options.vendor}`,
        () =>
          lock ? lock(options.userId, options.vendor, refresh) : refresh(),
      );
    } catch (error) {
      if (error instanceof CRMRefreshFailure) throw error.cause;
      recordCRMFailure(
        "tokens",
        `${options.vendor}:lock`,
        error,
        error instanceof CRMRefreshLockTimeoutError ? "timeout" : undefined,
      );
      throw error;
    }
  }

  const factoryInput: CRMAdapterFactoryInput = {
    accessToken: record.accessToken,
    onTokenRefresh: async (next) => {
      const current = record;
      const updated: CRMTokenRecord = {
        accessToken: next.accessToken,
        createdAt: current.createdAt,
        updatedAt: now(),
        userId: current.userId,
        vendor: current.vendor,
        ...(current.context !== undefined ? { context: current.context } : {}),
        ...(current.scopes !== undefined ? { scopes: current.scopes } : {}),
        ...(next.refreshToken !== undefined
          ? { refreshToken: next.refreshToken }
          : current.refreshToken !== undefined
            ? { refreshToken: current.refreshToken }
            : {}),
        ...(next.expiresAt !== undefined
          ? { expiresAt: next.expiresAt }
          : current.expiresAt !== undefined
            ? { expiresAt: current.expiresAt }
            : {}),
      };
      await tokenStore.put(updated);
      record = updated;
    },
    ...(record.refreshToken !== undefined
      ? { refreshToken: record.refreshToken }
      : {}),
    ...(record.expiresAt !== undefined ? { expiresAt: record.expiresAt } : {}),
    ...(record.context?.instanceUrl !== undefined
      ? { instanceUrl: record.context.instanceUrl }
      : {}),
    ...(record.context?.apiDomain !== undefined
      ? { apiDomain: record.context.apiDomain }
      : {}),
    ...(record.context?.region !== undefined
      ? { region: record.context.region }
      : {}),
    ...(record.context?.subAccountId !== undefined
      ? { subAccountId: record.context.subAccountId }
      : {}),
  };
  return { adapter: watchCRMAdapter(await factory(factoryInput)), record };
};

/* Carries a refresh's own error past the lock, so it isn't recorded twice. */
class CRMRefreshFailure extends Error {
  override readonly cause: unknown;
  constructor(cause: unknown) {
    super("CRM token refresh failed");
    this.cause = cause;
  }
}

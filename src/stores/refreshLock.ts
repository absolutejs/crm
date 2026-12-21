import type { CRMVendor } from "../types";

/**
 * A lease: a lock that expires on its own, so a process that dies holding it
 * can't block refreshes for longer than `ttlMs`.
 */
export type CRMRefreshLease = {
  /** Take the lease for `holder` if it is free or has expired. */
  acquire(key: string, holder: string, ttlMs: number): Promise<boolean>;
  /** Give the lease up, if `holder` still has it. */
  release(key: string, holder: string): Promise<void>;
};

export type CRMRefreshLockOptions = {
  /** How long a lease lasts if its holder never gives it up. Default 30 s. */
  ttlMs?: number;
  /** How long to wait for another process's refresh. Default 30 s. */
  waitMs?: number;
};

/** Another process held the refresh lock for longer than `waitMs`. */
export class CRMRefreshLockTimeoutError extends Error {
  override readonly name = "CRMRefreshLockTimeoutError";
  constructor(vendor: CRMVendor, waitMs: number) {
    super(
      `Timed out after ${waitMs} ms waiting for another refresh of a ${vendor} connection`,
    );
  }
}

const RETRY_MS = 200;
const DEFAULT_TTL_MS = 30_000;

export const refreshLockKey = (userId: string, vendor: CRMVendor) =>
  `${userId}::${vendor}`;

const pause = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Run tasks for one key one at a time in this process, so they queue on a
 * promise rather than retrying a lease against each other.
 */
export const createLocalRefreshLock = () => {
  const tails = new Map<string, Promise<unknown>>();
  return <Result>(key: string, task: () => Promise<Result>) => {
    const previous = tails.get(key) ?? Promise.resolve();
    const run = previous.then(task, task);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    tails.set(key, tail);
    void tail.then(() => {
      if (tails.get(key) === tail) tails.delete(key);
    });
    return run;
  };
};

/**
 * Run `task` holding a lease shared by every process, after any task for the
 * same key in this process. Waiting retries the lease every 200 ms until
 * `waitMs`, a bounded wait for one refresh, not a background loop.
 */
export const createLeaseRefreshLock = (
  lease: CRMRefreshLease,
  options: CRMRefreshLockOptions = {},
) => {
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const waitMs = options.waitMs ?? ttlMs;
  const local = createLocalRefreshLock();
  return <Result>(
    userId: string,
    vendor: CRMVendor,
    task: () => Promise<Result>,
  ): Promise<Result> => {
    const key = refreshLockKey(userId, vendor);
    return local(key, async () => {
      const holder = crypto.randomUUID();
      const deadline = Date.now() + waitMs;
      while (!(await lease.acquire(key, holder, ttlMs))) {
        if (Date.now() >= deadline)
          throw new CRMRefreshLockTimeoutError(vendor, waitMs);
        await pause(RETRY_MS);
      }
      try {
        return await task();
      } finally {
        // A lease that can't be given up expires after `ttlMs`; the task's
        // own outcome matters more than that.
        await lease.release(key, holder).catch(() => undefined);
      }
    });
  };
};

import { Database } from "bun:sqlite";
import { SQL } from "bun";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  CRMRefreshLockTimeoutError,
  createCRMOAuthHandler,
  createCRMRuntime,
  createInMemoryCRMSyncQueue,
  createInMemoryCRMTokenStore,
  createPipedriveCRMAdapter,
  createPostgresCRMLocalEntityStore,
  createPostgresCRMSyncQueue,
  createPostgresCRMTokenStore,
  createRedisCRMTokenStore,
  createSqliteCRMTokenStore,
  getCRMAdapterForUser,
  type CRMHttpClient,
  type CRMRefreshOAuth,
  type CRMTokenRecord,
  type CRMTokenStore,
  type RedisLikeClient,
} from "../src";
import { clearCRMHealthLog, createCRMHealthChecks } from "../src/health";

beforeEach(() => clearCRMHealthLog());

const tokensCheck = async () => {
  const check = createCRMHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === "crm_tokens",
  );
  if (!check) throw new Error("no crm_tokens check");
  return check.check();
};

/* Pipedrive answering 401 to any token but the ones it accepts. */
const pipedriveAccepting = (accepted: ReadonlySet<string>) => {
  const seen: string[] = [];
  const http: CRMHttpClient = async <T>(request: {
    headers?: Record<string, string>;
  }) => {
    const token = (request.headers?.Authorization ?? "").replace("Bearer ", "");
    seen.push(token);
    const ok = accepted.has(token);
    return {
      data: (ok ? { data: { id: 7, name: "Alex" } } : {}) as T,
      ok,
      status: ok ? 200 : 401,
    };
  };
  return {
    adapters: {
      pipedrive: (input: { accessToken: string }) =>
        createPipedriveCRMAdapter({
          ...input,
          apiDomain: "https://example.pipedrive.com",
          httpClient: http,
        }),
    },
    seen,
  };
};

const record = (overrides: Partial<CRMTokenRecord> = {}): CRMTokenRecord => ({
  accessToken: "old",
  createdAt: 0,
  refreshToken: "refresh-1",
  updatedAt: 0,
  userId: "u1",
  vendor: "pipedrive",
  ...overrides,
});

/* A refresh that hands out new-1, new-2… and voids the refresh token used. */
const rotatingRefresh = (delayMs = 0) => {
  const calls: string[] = [];
  let valid = "refresh-1";
  const refreshOAuth: CRMRefreshOAuth = async ({ refreshToken }) => {
    calls.push(refreshToken);
    await Bun.sleep(delayMs);
    if (refreshToken !== valid)
      throw Object.assign(new Error("invalid_grant"), { status: 400 });
    valid = `refresh-${calls.length + 1}`;
    return {
      accessToken: `new-${calls.length}`,
      expiresAt: Date.now() + 3_600_000,
      refreshToken: valid,
    };
  };
  return { calls, refreshOAuth };
};

describe("runtime token refresh", () => {
  test("an expiring token is refreshed before the call, once, and the adapter rebuilt", async () => {
    const tokenStore = createInMemoryCRMTokenStore({
      seed: [record({ expiresAt: Date.now() + 10_000 })],
    });
    const crm = pipedriveAccepting(new Set(["new-1"]));
    const refresh = rotatingRefresh();
    const runtime = createCRMRuntime({
      adapters: crm.adapters,
      refreshOAuth: refresh.refreshOAuth,
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore,
    });
    await runtime.getContact("u1", "pipedrive", "7");
    await runtime.getContact("u1", "pipedrive", "7");
    expect(refresh.calls).toEqual(["refresh-1"]);
    expect(crm.seen).toEqual(["new-1", "new-1"]);
    expect((await tokenStore.get("u1", "pipedrive"))?.accessToken).toBe(
      "new-1",
    );
  });

  test("a refused token is refreshed and the call made once more", async () => {
    const tokenStore = createInMemoryCRMTokenStore({ seed: [record()] });
    const crm = pipedriveAccepting(new Set(["new-1"]));
    const refresh = rotatingRefresh();
    const runtime = createCRMRuntime({
      adapters: crm.adapters,
      refreshOAuth: refresh.refreshOAuth,
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore,
    });
    const contact = await runtime.getContact("u1", "pipedrive", "7");
    expect(contact).not.toBeNull();
    expect(crm.seen).toEqual(["old", "new-1"]);
    expect(refresh.calls).toEqual(["refresh-1"]);
  });

  test("a token refused again after its refresh goes to the caller, with no second refresh", async () => {
    const tokenStore = createInMemoryCRMTokenStore({ seed: [record()] });
    const crm = pipedriveAccepting(new Set());
    const refresh = rotatingRefresh();
    const runtime = createCRMRuntime({
      adapters: crm.adapters,
      refreshOAuth: refresh.refreshOAuth,
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore,
    });
    await expect(runtime.getContact("u1", "pipedrive", "7")).rejects.toThrow(
      "401",
    );
    expect(crm.seen).toEqual(["old", "new-1"]);
    expect(refresh.calls).toEqual(["refresh-1"]);
  });

  test("without refreshOAuth nothing is refreshed or retried", async () => {
    const tokenStore = createInMemoryCRMTokenStore({ seed: [record()] });
    const crm = pipedriveAccepting(new Set());
    const runtime = createCRMRuntime({
      adapters: crm.adapters,
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore,
    });
    await expect(runtime.getContact("u1", "pipedrive", "7")).rejects.toThrow(
      "401",
    );
    expect(crm.seen).toEqual(["old"]);
  });

  test("two runtimes sharing a store refresh a rotating token once, not twice", async () => {
    const tokenStore = createInMemoryCRMTokenStore({ seed: [record()] });
    const crm = pipedriveAccepting(new Set(["new-1"]));
    const refresh = rotatingRefresh(20);
    const make = () =>
      createCRMRuntime({
        adapters: crm.adapters,
        refreshOAuth: refresh.refreshOAuth,
        syncQueue: createInMemoryCRMSyncQueue(),
        tokenStore,
      });
    const [one, two] = [make(), make()];
    await Promise.all([
      one.getContact("u1", "pipedrive", "7"),
      two.getContact("u1", "pipedrive", "7"),
      one.getContact("u1", "pipedrive", "7"),
    ]);
    expect(refresh.calls).toEqual(["refresh-1"]);
    expect((await tokenStore.get("u1", "pipedrive"))?.refreshToken).toBe(
      "refresh-2",
    );
  });

  test("a refresh that answers without a token keeps the stored one", async () => {
    const tokenStore = createInMemoryCRMTokenStore({
      seed: [record({ expiresAt: 0 })],
    });
    const crm = pipedriveAccepting(new Set(["old"]));
    await expect(
      getCRMAdapterForUser({
        adapters: crm.adapters,
        refreshOAuth: async () => ({ accessToken: "" }),
        tokenStore,
        userId: "u1",
        vendor: "pipedrive",
      }),
    ).rejects.toThrow("answered without an access token");
    expect((await tokenStore.get("u1", "pipedrive"))?.accessToken).toBe("old");
    expect((await tokensCheck()).status).not.toBe("pass");
  });
});

/* Separate store instances on one database stand in for separate processes:
 * they share no memory, only the lease. */
const racesAcrossProcesses = async (stores: CRMTokenStore[]) => {
  await stores[0]?.put(record({ expiresAt: 0 }));
  const crm = pipedriveAccepting(new Set(["new-1"]));
  const refresh = rotatingRefresh(30);
  const adapters = await Promise.all(
    stores.map((tokenStore) =>
      getCRMAdapterForUser({
        adapters: crm.adapters,
        refreshOAuth: refresh.refreshOAuth,
        tokenStore,
        userId: "u1",
        vendor: "pipedrive",
      }),
    ),
  );
  expect(adapters).toHaveLength(stores.length);
  expect(refresh.calls).toEqual(["refresh-1"]);
  expect((await stores[1]?.get("u1", "pipedrive"))?.refreshToken).toBe(
    "refresh-2",
  );
};

describe("the refresh lock", () => {
  test("SQLite: processes on one database refresh once", async () => {
    const db = new Database(":memory:");
    await racesAcrossProcesses([
      createSqliteCRMTokenStore({ db }),
      createSqliteCRMTokenStore({ db }),
      createSqliteCRMTokenStore({ db }),
    ]);
  });

  test("SQLite: a lease left by a dead process expires; a held one times out", async () => {
    const db = new Database(":memory:");
    const store = createSqliteCRMTokenStore({
      db,
      refreshLock: { waitMs: 300 },
    });
    db.run(
      "INSERT INTO crm_tokens_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)",
      ["u1::pipedrive", "dead", Date.now() - 1],
    );
    expect(
      await store.withRefreshLock?.("u1", "pipedrive", async () => "ran"),
    ).toBe("ran");
    db.run(
      "INSERT INTO crm_tokens_locks (lock_key, holder, expires_at) VALUES (?, ?, ?)",
      ["u1::pipedrive", "alive", Date.now() + 60_000],
    );
    await store.put(record({ expiresAt: 0 }));
    await expect(
      getCRMAdapterForUser({
        adapters: pipedriveAccepting(new Set()).adapters,
        refreshOAuth: rotatingRefresh().refreshOAuth,
        tokenStore: store,
        userId: "u1",
        vendor: "pipedrive",
      }),
    ).rejects.toBeInstanceOf(CRMRefreshLockTimeoutError);
    const result = await tokensCheck();
    expect(result.status).toBe("warn");
    expect(result.observed?.failing).toEqual(["pipedrive:lock"]);
  });

  test("Redis: SET PX NX takes the lease; release only gives up its own", async () => {
    const data = new Map<string, string>();
    const sets = new Map<string, Set<string>>();
    const client: RedisLikeClient = {
      del: (key) => Number(data.delete(key)),
      get: (key) => data.get(key) ?? null,
      sadd: (key, member) =>
        sets.set(key, (sets.get(key) ?? new Set()).add(member)),
      set: (key, value, ...options) => {
        if (options.includes("NX") && data.has(key)) return null;
        data.set(key, value);
        return "OK";
      },
      smembers: (key) => [...(sets.get(key) ?? [])],
      srem: (key, member) => sets.get(key)?.delete(member),
    };
    await racesAcrossProcesses([
      createRedisCRMTokenStore({ client }),
      createRedisCRMTokenStore({ client }),
    ]);
    expect([...data.keys()].some((key) => key.includes("refresh-lock"))).toBe(
      false,
    );
    const odd = createRedisCRMTokenStore({
      client: { ...client, set: () => 1 },
    });
    await expect(
      odd.withRefreshLock?.("u1", "pipedrive", async () => "ran"),
    ).rejects.toThrow('not "OK" or null');
  });

  const postgresUrl = process.env.CRM_TEST_POSTGRES_URL;
  const sql = postgresUrl ? new SQL(postgresUrl) : null;
  afterAll(async () => {
    await sql?.close();
  });
  test.skipIf(!sql)(
    "Postgres: processes on one database refresh once (CRM_TEST_POSTGRES_URL)",
    async () => {
      if (!sql) return;
      const query = <T>(text: string, params: unknown[] = []) =>
        sql.unsafe(text, params) as Promise<T[]>;
      const tableName = `crm_tokens_${crypto.randomUUID().slice(0, 8)}`;
      // Started at once, as processes booting together on a fresh database.
      const stores = await Promise.all(
        [0, 1, 2].map(() => createPostgresCRMTokenStore({ query, tableName })),
      );
      try {
        await racesAcrossProcesses(stores);
        const left = await query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM ${tableName}_locks`,
        );
        expect(left[0]?.count).toBe("0");
      } finally {
        await query(`DROP TABLE ${tableName}, ${tableName}_locks`);
      }
    },
  );
});

describe("Postgres stores keep JSON as JSON (CRM_TEST_POSTGRES_URL)", () => {
  const postgresUrl = process.env.CRM_TEST_POSTGRES_URL;
  const sql = postgresUrl ? new SQL(postgresUrl) : null;
  afterAll(async () => {
    await sql?.close();
  });
  test.skipIf(!sql)(
    "tokens, queued jobs and local entities read back as objects, and rows saved as strings are read too",
    async () => {
      if (!sql) return;
      const query = <T>(text: string, params: unknown[] = []) =>
        sql.unsafe(text, params) as Promise<T[]>;
      const suffix = crypto.randomUUID().slice(0, 8);
      const tokens = `crm_tokens_${suffix}`;
      const jobs = `crm_jobs_${suffix}`;
      const changes = `crm_changes_${suffix}`;
      const entities = `crm_entities_${suffix}`;
      try {
        const tokenStore = await createPostgresCRMTokenStore({
          query,
          tableName: tokens,
        });
        await tokenStore.put(record({ expiresAt: 5 }));
        expect(await tokenStore.get("u1", "pipedrive")).toMatchObject({
          accessToken: "old",
          expiresAt: 5,
        });
        const [stored] = await query<{ kind: string }>(
          `SELECT jsonb_typeof(record_json) AS kind FROM ${tokens}`,
        );
        expect(stored?.kind).toBe("object");
        // A row saved by an earlier version, as a JSON string.
        await query(`UPDATE ${tokens} SET record_json = to_jsonb($1::text)`, [
          JSON.stringify(record({ accessToken: "legacy" })),
        ]);
        expect((await tokenStore.get("u1", "pipedrive"))?.accessToken).toBe(
          "legacy",
        );

        const [queue] = await Promise.all(
          [0, 1, 2].map(() =>
            createPostgresCRMSyncQueue({
              changesTable: changes,
              jobsTable: jobs,
              query,
            }),
          ),
        );
        if (!queue) throw new Error("no queue");
        await queue.enqueue({
          idempotencyKey: "u1::pipedrive::contact::a",
          kind: "outbound.create",
          maxAttempts: 3,
          notBeforeMs: 0,
          payload: {
            entity: { emails: [], firstName: "Alex", phones: [] },
            entityType: "contact",
          },
          userId: "u1",
          vendor: "pipedrive",
        });
        const [job] = await queue.list({ status: "pending" });
        expect(job?.payload.entityType).toBe("contact");

        const [localStore] = await Promise.all(
          [0, 1, 2].map(() =>
            createPostgresCRMLocalEntityStore({ query, tableName: entities }),
          ),
        );
        if (!localStore) throw new Error("no local store");
        await localStore.put({
          data: { firstName: "Alex" },
          entityId: "c1",
          entityType: "contact",
          localUpdatedAt: 1,
          origin: "local",
          vendor: "pipedrive",
        });
        expect(
          (await localStore.get("pipedrive", "contact", "c1"))?.data,
        ).toEqual({ firstName: "Alex" });
      } finally {
        await query(
          `DROP TABLE IF EXISTS ${tokens}, ${tokens}_locks, ${jobs}, ${changes}, ${entities}`,
        );
      }
    },
  );
});

describe("saving a connection", () => {
  test("a token response without an access token isn't saved", async () => {
    const tokenStore = createInMemoryCRMTokenStore();
    const handler = createCRMOAuthHandler({
      tokenStore,
      vendors: { pipedrive: {} },
    });
    await expect(
      handler.persist({
        tokenResponse: { access_token: "" },
        userId: "u1",
        vendor: "pipedrive",
      }),
    ).rejects.toThrow("has no access_token");
    expect(await tokenStore.get("u1", "pipedrive")).toBeNull();
    expect((await tokensCheck()).observed?.failing).toEqual([
      "pipedrive:connect",
    ]);
    await handler.persist({
      tokenResponse: {
        access_token: "token",
        api_domain: "https://example.pipedrive.com",
      },
      userId: "u1",
      vendor: "pipedrive",
    });
    expect((await tokenStore.get("u1", "pipedrive"))?.accessToken).toBe(
      "token",
    );
  });
});

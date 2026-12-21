import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createCRMOutboundWorker } from "../src/sync";
import {
  createCRMReconciler,
  createCRMRuntime,
  createCRMWebhookReceiver,
  createInMemoryCRMLocalEntityStore,
  createInMemoryCRMSyncQueue,
  createInMemoryCRMTokenStore,
  createPipedriveCRMAdapter,
  getCRMAdapterForUser,
  type CRMHttpClient,
  type CRMLocalEntityStore,
} from "../src";
import {
  clearCRMHealthLog,
  createCRMHealthChecks,
  type CRMHealthCheckName,
  type CRMHealthOptions,
} from "../src/health";

beforeEach(() => clearCRMHealthLog());
afterEach(() => clearCRMHealthLog());

const run = async (
  name: CRMHealthCheckName,
  options: CRMHealthOptions = {},
) => {
  const check = createCRMHealthChecks({ graceMs: 0, ...options }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

const answering =
  (status: number): CRMHttpClient =>
  async <T>() => ({ data: {} as T, ok: status < 400, status });

const SIGNED = JSON.stringify({ event: "contact.updated" });

const connected = async () => {
  const tokenStore = createInMemoryCRMTokenStore();
  await tokenStore.put({
    accessToken: "token",
    createdAt: 0,
    updatedAt: 0,
    userId: "u1",
    vendor: "pipedrive",
  });
  return tokenStore;
};

const pipedrive = (status: number) => ({
  pipedrive: (input: { accessToken: string }) =>
    createPipedriveCRMAdapter({
      ...input,
      apiDomain: "https://example.pipedrive.com",
      httpClient: answering(status),
    }),
});

describe("CRM health", () => {
  test("quiet is never broken: with nothing recorded, every check passes", async () => {
    const checks = createCRMHealthChecks({ graceMs: 0 });
    expect(checks.map((check) => check.name)).toEqual([
      "crm_vendor",
      "crm_outbound",
      "crm_inbound",
      "crm_tokens",
      "crm_storage",
    ]);
    for (const check of checks) {
      expect((await check.check()).status).toBe("pass");
      expect(check.describe?.source).toBe("@absolutejs/crm");
    }
  });

  test("a CRM that can't be reached fails three in a row, through the runtime", async () => {
    const runtime = createCRMRuntime({
      adapters: pipedrive(503),
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore: await connected(),
    });
    for (let index = 0; index < 3; index += 1)
      await expect(
        runtime.createContact("u1", "pipedrive", {
          emails: [],
          firstName: "Alex",
          phones: [],
        }),
      ).rejects.toThrow("503");
    const result = await run("crm_vendor");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Calling a CRM failed 3 times in a row: it can't be reached",
    );
    expect(result.observed?.failing).toEqual(["pipedrive:createContact"]);
    // The token store answered each time.
    expect((await run("crm_storage")).observed?.successes).toBeGreaterThan(0);
  });

  test("a refused token is one person's connection: it warns, never fails", async () => {
    const runtime = createCRMRuntime({
      adapters: pipedrive(401),
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore: await connected(),
    });
    for (let index = 0; index < 5; index += 1)
      await expect(
        runtime.createContact("u1", "pipedrive", {
          emails: [],
          firstName: "Alex",
          phones: [],
        }),
      ).rejects.toThrow();
    const result = await run("crm_vendor");
    expect(result.status).toBe("warn");
    expect(result.message).toContain("a connection to renew");
  });

  test("a change given up on after every retry shows on outbound sync, with the queue", async () => {
    const syncQueue = createInMemoryCRMSyncQueue();
    const adapter = await createPipedriveCRMAdapter({
      accessToken: "token",
      apiDomain: "https://example.pipedrive.com",
      httpClient: answering(503),
    });
    const worker = createCRMOutboundWorker({
      resolveAdapter: async () => adapter,
      syncQueue,
    });
    await syncQueue.enqueue({
      idempotencyKey: "u1::pipedrive::contact::a",
      kind: "outbound.create",
      maxAttempts: 1,
      notBeforeMs: 0,
      payload: {
        entity: { emails: [], firstName: "Alex", phones: [] },
        entityType: "contact",
      },
      userId: "u1",
      vendor: "pipedrive",
    });
    expect((await worker.processPending())[0]?.action).toBe("failed");
    const result = await run("crm_outbound", { queue: { syncQueue } });
    expect(result.status).toBe("warn");
    expect(result.message).toContain(
      "1 change was given up on after every retry and waits for a person",
    );
    expect(result.observed?.deadLetters).toBe(1);
    expect(result.observed?.failing).toEqual([
      "pipedrive:outbound.create",
      "pipedrive:dead-letter",
    ]);
  });

  test("a due change nobody drains warns that the worker may not be running", async () => {
    const syncQueue = createInMemoryCRMSyncQueue();
    await syncQueue.enqueue({
      idempotencyKey: "u1::pipedrive::contact::b",
      kind: "outbound.update",
      maxAttempts: 3,
      notBeforeMs: Date.now() - 60 * 60 * 1000,
      payload: { entity: { id: "c1" }, entityType: "contact" },
      userId: "u1",
      vendor: "pipedrive",
    });
    const result = await run("crm_outbound", { queue: { syncQueue } });
    expect(result.status).toBe("warn");
    expect(result.message).toBe(
      "1 change has waited more than 15 min (is the worker running?)",
    );
    // An unreadable queue says so instead of passing.
    const unreadable = await run("crm_outbound", {
      queue: {
        syncQueue: {
          list: async () => {
            throw new Error("connection terminated");
          },
        },
      },
    });
    expect(unreadable.message).toBe("The sync queue couldn't be read");
  });

  test("an inbound change that keeps failing no longer blocks the ones behind it", async () => {
    const syncQueue = createInMemoryCRMSyncQueue();
    const memory = createInMemoryCRMLocalEntityStore();
    const localStore: CRMLocalEntityStore = {
      ...memory,
      get: (vendor, entityType, entityId) =>
        entityId === "bad"
          ? Promise.reject(new Error("connection terminated"))
          : memory.get(vendor, entityType, entityId),
    };
    const reconciler = createCRMReconciler({ localStore, syncQueue });
    for (const id of ["bad", "good"])
      await syncQueue.enqueue({
        idempotencyKey: `u1::pipedrive::contact::${id}`,
        kind: "inbound.change",
        maxAttempts: 1,
        notBeforeMs: 0,
        payload: { entity: { firstName: "Alex" }, entityType: "contact" },
        resultEntityId: id,
        userId: "u1",
        vendor: "pipedrive",
      });
    const results = await reconciler.processPending();
    expect(results).toHaveLength(1);
    expect(await memory.get("pipedrive", "contact", "good")).not.toBeNull();
    expect(await syncQueue.list({ status: "dead-letter" })).toHaveLength(1);
    const result = await run("crm_inbound", { queue: { syncQueue } });
    expect(result.status).toBe("warn");
    expect(result.message).toContain("1 change was given up on");
    expect(result.observed?.failing).toEqual([
      "pipedrive:reconcile",
      "pipedrive:dead-letter",
    ]);
  });

  test("webhooks that stop verifying fail three in a row; one forged doesn't count", async () => {
    const receiver = createCRMWebhookReceiver({
      onChangeEvent: () => undefined,
      vendors: [
        {
          normalize: () => [],
          vendor: "hubspot",
          verify: ({ rawBody }) => rawBody === SIGNED,
        },
      ],
    });
    const send = (rawBody: string) =>
      receiver.handle({ headers: {}, rawBody, vendor: "hubspot" });
    expect((await send(SIGNED)).ok).toBe(true);
    expect(await send("forged")).toEqual({
      ok: false,
      reason: "signature-invalid",
    });
    expect((await run("crm_inbound")).status).toBe("pass");
    await send("forged");
    await send("forged");
    const result = await run("crm_inbound");
    expect(result.status).toBe("fail");
    expect(result.message).toBe(
      "Receiving a CRM change failed 3 times in a row: signatures don't match (is the stored webhook secret current?)",
    );
  });

  test("refresh: a person's expired grant warns; the app's refused client secret fails at once", async () => {
    const tokenStore = createInMemoryCRMTokenStore();
    await tokenStore.put({
      accessToken: "old",
      createdAt: 0,
      expiresAt: 0,
      refreshToken: "refresh",
      updatedAt: 0,
      userId: "u1",
      vendor: "pipedrive",
    });
    const refreshWith = (error: Error) =>
      getCRMAdapterForUser({
        adapters: pipedrive(200),
        refreshOAuth: async () => {
          throw error;
        },
        tokenStore,
        userId: "u1",
        vendor: "pipedrive",
      });
    await expect(
      refreshWith(Object.assign(new Error("invalid_grant"), { status: 400 })),
    ).rejects.toThrow();
    expect((await run("crm_tokens")).status).toBe("warn");
    await expect(
      refreshWith(Object.assign(new Error("invalid_client"), { status: 401 })),
    ).rejects.toThrow();
    const refused = await run("crm_tokens");
    expect(refused.status).toBe("fail");
    expect(refused.message).toBe(
      "Saving or refreshing a CRM connection failed: the CRM refuses the app's client ID and secret, so no connection can refresh",
    );
  });

  test("a person who never connected doesn't count", async () => {
    const runtime = createCRMRuntime({
      adapters: pipedrive(200),
      syncQueue: createInMemoryCRMSyncQueue(),
      tokenStore: createInMemoryCRMTokenStore(),
    });
    await expect(
      runtime.getContact("nobody", "pipedrive", "c1"),
    ).rejects.toThrow("complete OAuth flow first");
    for (const name of ["crm_vendor", "crm_storage"] as const)
      expect((await run(name)).status).toBe("pass");
  });
});

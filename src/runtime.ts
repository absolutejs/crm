import type {
  CRMAccount,
  CRMActivity,
  CRMAdapter,
  CRMAdapterFactory,
  CRMContact,
  CRMDeal,
  CRMEntityType,
  CRMLead,
  CRMListOptions,
  CRMListResult,
  CRMNote,
  CRMPipeline,
  CRMTask,
  CRMVendor,
} from "./types";
import type {
  CRMLocalEntityRecord,
  CRMLocalEntityStore,
  CRMTokenRecord,
  CRMTokenStore,
} from "./stores";
import type {
  CRMChangeEvent,
  CRMOutboundLocalMirror,
  CRMReconcileConflictResolver,
  CRMReconciler,
  CRMSyncEntityPayload,
  CRMSyncJob,
  CRMSyncQueue,
} from "./sync";
import { createCRMOutboundWorker, createCRMReconciler } from "./sync";
import { crmFailureKind, watchCRMCalls } from "./healthLog";
import {
  resolveCRMAdapter,
  type CRMRefreshOAuth,
} from "./auth/getCRMAdapterForUser";

export type CRMConflictResolution<T> =
  | { winner: "local"; entity: T }
  | { winner: "remote"; entity: T }
  | { winner: "merged"; entity: T };

export type CRMConflictResolver = <T>(input: {
  local: T;
  remote: T;
  vendor: CRMVendor;
  entityType: "contact" | "lead" | "deal" | "account";
}) => CRMConflictResolution<T> | Promise<CRMConflictResolution<T>>;

export type CRMRuntimeOptions = {
  tokenStore: CRMTokenStore;
  syncQueue: CRMSyncQueue;
  adapters: Partial<Record<CRMVendor, CRMAdapterFactory>>;
  conflictResolver?: CRMConflictResolver;
  now?: () => number;
  localEntityStore?: CRMLocalEntityStore;
  reconcileResolver?: CRMReconcileConflictResolver;
  echoSuppressionWindowMs?: number;
  /**
   * Refresh a person's token when it nears expiry or the CRM refuses it
   * (`createCRMRefreshOAuth`). Without it, adapters use the stored token as
   * it is.
   */
  refreshOAuth?: CRMRefreshOAuth;
  /** How long before expiry a token is refreshed. Default 60 s. */
  refreshSkewMs?: number;
};

export type CRMRuntimeChangeListener = (
  event:
    | { type: "outbound"; job: CRMSyncJob }
    | { type: "inbound"; change: CRMChangeEvent },
) => void;

const remoteWinsResolver: CRMConflictResolver = ({ remote }) => ({
  entity: remote,
  winner: "remote",
});

export const createCRMRuntime = (options: CRMRuntimeOptions) => {
  const now = options.now ?? (() => Date.now());
  const resolver = options.conflictResolver ?? remoteWinsResolver;
  const listeners = new Set<CRMRuntimeChangeListener>();
  const adapterCache = new Map<
    string,
    { adapter: CRMAdapter; record: CRMTokenRecord }
  >();
  // The stores and every adapter are recorded for `@absolutejs/crm/health`.
  const tokenStore = watchCRMCalls("storage", "tokens", options.tokenStore);
  const syncQueue = watchCRMCalls("storage", "queue", options.syncQueue);
  const localEntityStore =
    options.localEntityStore &&
    watchCRMCalls("storage", "local", options.localEntityStore);

  const adapterKey = (userId: string, vendor: CRMVendor) =>
    `${userId}::${vendor}`;

  type CachedAdapter = { adapter: CRMAdapter; record: CRMTokenRecord };
  const skew = options.refreshSkewMs ?? 60_000;

  const resolve = async (
    userId: string,
    vendor: CRMVendor,
    refusedAccessToken?: string,
  ): Promise<CachedAdapter> => {
    const resolved = await resolveCRMAdapter({
      adapters: options.adapters,
      now,
      refreshSkewMs: skew,
      tokenStore,
      userId,
      vendor,
      ...(options.refreshOAuth ? { refreshOAuth: options.refreshOAuth } : {}),
      ...(refusedAccessToken !== undefined ? { refusedAccessToken } : {}),
    });
    adapterCache.set(adapterKey(userId, vendor), resolved);
    return resolved;
  };

  /* A cached adapter whose token nears expiry is built again, refreshing the
   * token first. */
  const current = async (userId: string, vendor: CRMVendor) => {
    const cached = adapterCache.get(adapterKey(userId, vendor));
    const expiring =
      cached?.record.expiresAt !== undefined &&
      cached.record.expiresAt - skew <= now() &&
      options.refreshOAuth !== undefined;
    return cached && !expiring ? cached : resolve(userId, vendor);
  };

  /*
   * Every call goes to the person's current adapter. When the CRM refuses the
   * token (revoked early, or a CRM that never said when it expires), the
   * token is refreshed and the call made once more: a refused token means the
   * CRM never ran the request, so the retry can't duplicate a write.
   */
  const adapterFor = async (
    userId: string,
    vendor: CRMVendor,
  ): Promise<CRMAdapter> => {
    const first = await current(userId, vendor);
    return new Proxy(first.adapter, {
      get: (_target, property) => {
        const value: unknown = Reflect.get(first.adapter, property);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const used = await current(userId, vendor);
          const call = (adapter: CRMAdapter): unknown => {
            const method: unknown = Reflect.get(adapter, property);
            if (typeof method !== "function")
              throw new Error(`${vendor} adapter has no ${String(property)}`);
            return Reflect.apply(method, adapter, args);
          };
          try {
            return await call(used.adapter);
          } catch (error) {
            if (
              !options.refreshOAuth ||
              used.record.refreshToken === undefined ||
              crmFailureKind(error) !== "credentials"
            )
              throw error;
            const renewed = await resolve(
              userId,
              vendor,
              used.record.accessToken,
            );
            if (renewed.record.accessToken === used.record.accessToken)
              throw error;
            return call(renewed.adapter);
          }
        };
      },
    });
  };

  const invalidateAdapter = (userId: string, vendor: CRMVendor) => {
    adapterCache.delete(adapterKey(userId, vendor));
  };

  const notifyOutbound = (job: CRMSyncJob) => {
    for (const listener of listeners) listener({ job, type: "outbound" });
  };
  const notifyInbound = (change: CRMChangeEvent) => {
    for (const listener of listeners) listener({ change, type: "inbound" });
  };

  syncQueue.subscribe?.((job) => {
    if (job.status === "completed" || job.status === "dead-letter") {
      notifyOutbound(job);
    }
  });

  const reconciler: CRMReconciler | null = localEntityStore
    ? createCRMReconciler({
        localStore: localEntityStore,
        syncQueue: syncQueue,
        ...(options.reconcileResolver !== undefined
          ? { conflictResolver: options.reconcileResolver }
          : {}),
        ...(options.echoSuppressionWindowMs !== undefined
          ? { echoSuppressionWindowMs: options.echoSuppressionWindowMs }
          : {}),
        now,
      })
    : null;

  const writeLocalEntityFromOutbound = async (
    vendor: CRMVendor,
    entityType: CRMEntityType,
    entityId: string,
    data: Record<string, unknown>,
  ) => {
    if (!localEntityStore) return;
    const record: CRMLocalEntityRecord = {
      data,
      entityId,
      entityType,
      localUpdatedAt: now(),
      origin: "app",
      vendor,
      vendorUpdatedAt: now(),
    };
    await localEntityStore.put(record);
  };

  const removeLocalEntity = async (
    vendor: CRMVendor,
    entityType: CRMEntityType,
    entityId: string,
  ) => {
    if (!localEntityStore) return;
    await localEntityStore.remove(vendor, entityType, entityId);
  };

  const mirrorLocalEntity = async (mirror: CRMOutboundLocalMirror) => {
    if (mirror.op === "remove") {
      await removeLocalEntity(
        mirror.vendor,
        mirror.entityType,
        mirror.entityId,
      );
      return;
    }
    await writeLocalEntityFromOutbound(
      mirror.vendor,
      mirror.entityType,
      mirror.entityId,
      mirror.data,
    );
  };

  const outboundWorker = createCRMOutboundWorker({
    mirrorLocalEntity,
    now,
    resolveAdapter: adapterFor,
    syncQueue: syncQueue,
  });

  // Build a correctly-narrowed delete payload (entity carries only the id) for
  // the outbound queue without resorting to a cast.
  const deletePayload = (
    entityType: CRMEntityType,
    entityId: string,
  ): CRMSyncEntityPayload => {
    switch (entityType) {
      case "contact":
        return { entity: { id: entityId }, entityType: "contact" };
      case "lead":
        return { entity: { id: entityId }, entityType: "lead" };
      case "deal":
        return { entity: { id: entityId }, entityType: "deal" };
      case "account":
        return { entity: { id: entityId }, entityType: "account" };
      case "activity":
        return { entity: { id: entityId }, entityType: "activity" };
      case "note":
        return { entity: { id: entityId }, entityType: "note" };
      case "task":
        return { entity: { id: entityId }, entityType: "task" };
    }
  };

  return {
    adapterFor,
    async createContact(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMContact, "id" | "vendor">,
    ): Promise<CRMContact> {
      const adapter = await adapterFor(userId, vendor);
      const contact = await adapter.createContact(input);
      await writeLocalEntityFromOutbound(
        vendor,
        "contact",
        contact.id,
        contact,
      );
      return contact;
    },
    async createDeal(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMDeal, "id" | "vendor">,
    ): Promise<CRMDeal> {
      const adapter = await adapterFor(userId, vendor);
      const deal = await adapter.createDeal(input);
      await writeLocalEntityFromOutbound(vendor, "deal", deal.id, deal);
      return deal;
    },
    async createLead(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMLead, "id" | "vendor">,
    ): Promise<CRMLead> {
      const adapter = await adapterFor(userId, vendor);
      const lead = await adapter.createLead(input);
      await writeLocalEntityFromOutbound(vendor, "lead", lead.id, lead);
      return lead;
    },
    async enqueueOutboundCreate(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMContact, "id" | "vendor">,
    ) {
      return syncQueue.enqueue({
        idempotencyKey: `${userId}::${vendor}::contact::${input.emails[0]?.address ?? input.phones[0]?.number ?? Math.random()}`,
        kind: "outbound.create",
        maxAttempts: 3,
        notBeforeMs: now(),
        payload: { entity: input, entityType: "contact" },
        userId,
        vendor,
      });
    },
    async enqueueOutboundUpdate(
      userId: string,
      vendor: CRMVendor,
      payload: CRMSyncEntityPayload,
      enqueueOptions?: { idempotencyKey?: string; maxAttempts?: number },
    ) {
      const entityId = payload.entity.id;
      return syncQueue.enqueue({
        idempotencyKey:
          enqueueOptions?.idempotencyKey ??
          `${userId}::${vendor}::${payload.entityType}::update::${entityId ?? Math.random()}::${now()}`,
        kind: "outbound.update",
        maxAttempts: enqueueOptions?.maxAttempts ?? 3,
        notBeforeMs: now(),
        payload,
        userId,
        vendor,
      });
    },
    async enqueueOutboundDelete(
      userId: string,
      vendor: CRMVendor,
      entityType: CRMEntityType,
      entityId: string,
      enqueueOptions?: { idempotencyKey?: string; maxAttempts?: number },
    ) {
      return syncQueue.enqueue({
        idempotencyKey:
          enqueueOptions?.idempotencyKey ??
          `${userId}::${vendor}::${entityType}::delete::${entityId}`,
        kind: "outbound.delete",
        maxAttempts: enqueueOptions?.maxAttempts ?? 3,
        notBeforeMs: now(),
        payload: deletePayload(entityType, entityId),
        userId,
        vendor,
      });
    },
    async enqueueOutboundLogActivity(
      userId: string,
      vendor: CRMVendor,
      activity: Omit<CRMActivity, "id" | "vendor">,
      enqueueOptions?: { idempotencyKey?: string; maxAttempts?: number },
    ) {
      return syncQueue.enqueue({
        idempotencyKey:
          enqueueOptions?.idempotencyKey ??
          `${userId}::${vendor}::activity::${now()}::${Math.random()}`,
        kind: "outbound.log-activity",
        maxAttempts: enqueueOptions?.maxAttempts ?? 3,
        notBeforeMs: now(),
        payload: { entity: activity, entityType: "activity" },
        userId,
        vendor,
      });
    },
    outboundWorker,
    async processOutboundJobs(limit?: number) {
      return outboundWorker.processPending(limit);
    },

    // --- Contacts (read / search / update / delete) ---
    async getContact(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMContact | null> {
      return (await adapterFor(userId, vendor)).getContact(id);
    },
    async listContacts(
      userId: string,
      vendor: CRMVendor,
      opts?: CRMListOptions,
    ): Promise<CRMListResult<CRMContact>> {
      return (await adapterFor(userId, vendor)).listContacts(opts);
    },
    async searchContacts(
      userId: string,
      vendor: CRMVendor,
      query: string,
      limit?: number,
    ): Promise<CRMContact[]> {
      return (await adapterFor(userId, vendor)).searchContacts(query, limit);
    },
    async lookupContactByEmail(
      userId: string,
      vendor: CRMVendor,
      email: string,
    ): Promise<CRMContact | null> {
      return (await adapterFor(userId, vendor)).lookupContactByEmail(email);
    },
    async lookupContactByPhone(
      userId: string,
      vendor: CRMVendor,
      phone: string,
    ): Promise<CRMContact | null> {
      return (await adapterFor(userId, vendor)).lookupContactByPhone(phone);
    },
    async updateContact(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMContact, "id" | "vendor">>,
    ): Promise<CRMContact> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateContact(id, patch);
      await writeLocalEntityFromOutbound(
        vendor,
        "contact",
        updated.id,
        updated,
      );
      return updated;
    },
    async deleteContact(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteContact(id);
      await removeLocalEntity(vendor, "contact", id);
    },

    // --- Leads (read / update / delete / convert) ---
    async getLead(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMLead | null> {
      return (await adapterFor(userId, vendor)).getLead(id);
    },
    async listLeads(
      userId: string,
      vendor: CRMVendor,
      opts?: CRMListOptions,
    ): Promise<CRMListResult<CRMLead>> {
      return (await adapterFor(userId, vendor)).listLeads(opts);
    },
    async updateLead(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMLead, "id" | "vendor">>,
    ): Promise<CRMLead> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateLead(id, patch);
      await writeLocalEntityFromOutbound(vendor, "lead", updated.id, updated);
      return updated;
    },
    async deleteLead(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteLead(id);
      await removeLocalEntity(vendor, "lead", id);
    },
    async convertLead(
      userId: string,
      vendor: CRMVendor,
      leadId: string,
      conversionOptions?: { dealAmount?: number; dealTitle?: string },
    ): Promise<{ contact: CRMContact; deal?: CRMDeal }> {
      const adapter = await adapterFor(userId, vendor);
      if (!adapter.convertLead) {
        throw new Error(
          `${vendor} adapter does not support lead conversion (capabilities.supportsLeadConversion is false)`,
        );
      }
      return adapter.convertLead(leadId, conversionOptions);
    },

    // --- Deals (read / update / delete) ---
    async getDeal(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMDeal | null> {
      return (await adapterFor(userId, vendor)).getDeal(id);
    },
    async listDeals(
      userId: string,
      vendor: CRMVendor,
      opts?: CRMListOptions,
    ): Promise<CRMListResult<CRMDeal>> {
      return (await adapterFor(userId, vendor)).listDeals(opts);
    },
    async updateDeal(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMDeal, "id" | "vendor">>,
    ): Promise<CRMDeal> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateDeal(id, patch);
      await writeLocalEntityFromOutbound(vendor, "deal", updated.id, updated);
      return updated;
    },
    async deleteDeal(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteDeal(id);
      await removeLocalEntity(vendor, "deal", id);
    },

    // --- Accounts (full CRUD) ---
    async getAccount(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMAccount | null> {
      return (await adapterFor(userId, vendor)).getAccount(id);
    },
    async listAccounts(
      userId: string,
      vendor: CRMVendor,
      opts?: CRMListOptions,
    ): Promise<CRMListResult<CRMAccount>> {
      return (await adapterFor(userId, vendor)).listAccounts(opts);
    },
    async createAccount(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMAccount, "id" | "vendor">,
    ): Promise<CRMAccount> {
      const created = await (
        await adapterFor(userId, vendor)
      ).createAccount(input);
      await writeLocalEntityFromOutbound(
        vendor,
        "account",
        created.id,
        created,
      );
      return created;
    },
    async updateAccount(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMAccount, "id" | "vendor">>,
    ): Promise<CRMAccount> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateAccount(id, patch);
      await writeLocalEntityFromOutbound(
        vendor,
        "account",
        updated.id,
        updated,
      );
      return updated;
    },
    async deleteAccount(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteAccount(id);
      await removeLocalEntity(vendor, "account", id);
    },

    // --- Activities ---
    async getActivity(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMActivity | null> {
      return (await adapterFor(userId, vendor)).getActivity(id);
    },
    async logActivity(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMActivity, "id" | "vendor">,
    ): Promise<CRMActivity> {
      const created = await (
        await adapterFor(userId, vendor)
      ).logActivity(input);
      await writeLocalEntityFromOutbound(
        vendor,
        "activity",
        created.id,
        created,
      );
      return created;
    },
    async updateActivity(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMActivity, "id" | "vendor">>,
    ): Promise<CRMActivity> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateActivity(id, patch);
      await writeLocalEntityFromOutbound(
        vendor,
        "activity",
        updated.id,
        updated,
      );
      return updated;
    },

    // --- Notes ---
    async getNote(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMNote | null> {
      return (await adapterFor(userId, vendor)).getNote(id);
    },
    async addNote(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMNote, "id" | "vendor">,
    ): Promise<CRMNote> {
      const created = await (await adapterFor(userId, vendor)).addNote(input);
      await writeLocalEntityFromOutbound(vendor, "note", created.id, created);
      return created;
    },
    async updateNote(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMNote, "id" | "vendor">>,
    ): Promise<CRMNote> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateNote(id, patch);
      await writeLocalEntityFromOutbound(vendor, "note", updated.id, updated);
      return updated;
    },
    async deleteNote(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteNote(id);
      await removeLocalEntity(vendor, "note", id);
    },

    // --- Tasks ---
    async getTask(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMTask | null> {
      return (await adapterFor(userId, vendor)).getTask(id);
    },
    async createTask(
      userId: string,
      vendor: CRMVendor,
      input: Omit<CRMTask, "id" | "vendor">,
    ): Promise<CRMTask> {
      const created = await (
        await adapterFor(userId, vendor)
      ).createTask(input);
      await writeLocalEntityFromOutbound(vendor, "task", created.id, created);
      return created;
    },
    async updateTask(
      userId: string,
      vendor: CRMVendor,
      id: string,
      patch: Partial<Omit<CRMTask, "id" | "vendor">>,
    ): Promise<CRMTask> {
      const updated = await (
        await adapterFor(userId, vendor)
      ).updateTask(id, patch);
      await writeLocalEntityFromOutbound(vendor, "task", updated.id, updated);
      return updated;
    },
    async deleteTask(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<void> {
      await (await adapterFor(userId, vendor)).deleteTask(id);
      await removeLocalEntity(vendor, "task", id);
    },

    // --- Pipelines ---
    async getPipeline(
      userId: string,
      vendor: CRMVendor,
      id: string,
    ): Promise<CRMPipeline | null> {
      return (await adapterFor(userId, vendor)).getPipeline(id);
    },
    async listPipelines(
      userId: string,
      vendor: CRMVendor,
    ): Promise<CRMPipeline[]> {
      return (await adapterFor(userId, vendor)).listPipelines();
    },
    get isBidirectional() {
      return localEntityStore !== undefined;
    },
    invalidateAdapter,
    localEntityStore: localEntityStore ?? null,
    async processInboundChanges(limit?: number) {
      if (!reconciler) {
        throw new Error(
          "CRM runtime is not configured for inbound sync — pass localEntityStore in createCRMRuntime options to activate bidirectional sync",
        );
      }
      return reconciler.processPending(limit);
    },
    reconciler,
    async recordInboundChange(event: CRMChangeEvent) {
      await syncQueue.recordChange(event);
      notifyInbound(event);
      if (reconciler) {
        await reconciler.reconcileChange(event);
      }
    },
    resolver,
    subscribe(listener: CRMRuntimeChangeListener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    syncQueue,
    tokenStore,
  };
};

export type CRMRuntime = ReturnType<typeof createCRMRuntime>;

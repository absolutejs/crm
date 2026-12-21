import type { CRMLocalEntityRecord, CRMLocalEntityStore } from "../stores";
import type { CRMEntityType, CRMVendor } from "../types";
import type {
  CRMChangeEvent,
  CRMSyncJob,
  CRMSyncJobKind,
  CRMSyncQueue,
} from "./index";
import { recordCRMFailure, watchCRM } from "../healthLog";

export type CRMReconcileConflictResolution = {
  winner: "local" | "remote" | "merged";
  resolved: Record<string, unknown>;
  rationale?: string;
};

export type CRMReconcileConflictResolverInput = {
  vendor: CRMVendor;
  entityType: CRMEntityType;
  entityId: string;
  local: CRMLocalEntityRecord | null;
  remote: { data: Record<string, unknown>; receivedAtMs: number };
};

export type CRMReconcileConflictResolver = (
  input: CRMReconcileConflictResolverInput,
) => CRMReconcileConflictResolution | Promise<CRMReconcileConflictResolution>;

export const remoteWinsReconcileResolver: CRMReconcileConflictResolver = ({
  remote,
}) => ({
  rationale: "remote-wins default policy",
  resolved: remote.data,
  winner: "remote",
});

export const lastWriteWinsReconcileResolver: CRMReconcileConflictResolver = ({
  local,
  remote,
}) => {
  const localTs = local?.vendorUpdatedAt ?? local?.localUpdatedAt ?? 0;
  if (localTs > remote.receivedAtMs) {
    return {
      rationale: `local wrote at ${localTs} which is newer than remote ${remote.receivedAtMs}`,
      resolved: local?.data ?? {},
      winner: "local",
    };
  }
  return {
    rationale: `remote received at ${remote.receivedAtMs} is newer`,
    resolved: remote.data,
    winner: "remote",
  };
};

export type CRMReconcileResult =
  | {
      action: "applied";
      record: CRMLocalEntityRecord;
      resolution: CRMReconcileConflictResolution;
    }
  | {
      action: "skipped-echo";
      reason: string;
    }
  | {
      action: "deleted";
      vendor: CRMVendor;
      entityType: CRMEntityType;
      entityId: string;
    };

export type CRMReconcilerEvent =
  | {
      type: "applied";
      result: Extract<CRMReconcileResult, { action: "applied" }>;
    }
  | { type: "skipped-echo"; entityId: string; reason: string }
  | { type: "deleted"; entityId: string; vendor: CRMVendor };

export type CreateCRMReconcilerOptions = {
  localStore: CRMLocalEntityStore;
  syncQueue: CRMSyncQueue;
  conflictResolver?: CRMReconcileConflictResolver;
  echoSuppressionWindowMs?: number;
  now?: () => number;
};

export const createCRMReconciler = (options: CreateCRMReconcilerOptions) => {
  const now = options.now ?? (() => Date.now());
  const resolver = options.conflictResolver ?? remoteWinsReconcileResolver;
  const echoWindow = options.echoSuppressionWindowMs ?? 5_000;
  const listeners = new Set<(event: CRMReconcilerEvent) => void>();

  const emit = (event: CRMReconcilerEvent) => {
    for (const listener of listeners) listener(event);
  };

  // Recorded for `@absolutejs/crm/health`.
  const reconcileChange = (
    event: CRMChangeEvent,
  ): Promise<CRMReconcileResult> =>
    watchCRM("inbound", `${event.vendor}:reconcile`, () =>
      reconcileOnce(event),
    );

  const reconcileOnce = async (
    event: CRMChangeEvent,
  ): Promise<CRMReconcileResult> => {
    if (event.op === "delete") {
      await options.localStore.remove(
        event.vendor,
        event.entityType,
        event.entityId,
      );
      emit({ entityId: event.entityId, type: "deleted", vendor: event.vendor });
      return {
        action: "deleted",
        entityId: event.entityId,
        entityType: event.entityType,
        vendor: event.vendor,
      };
    }

    const local = await options.localStore.get(
      event.vendor,
      event.entityType,
      event.entityId,
    );

    if (
      local &&
      local.origin === "app" &&
      now() - local.localUpdatedAt <= echoWindow
    ) {
      const reason = `local wrote ${now() - local.localUpdatedAt}ms ago (≤ echo window ${echoWindow}ms)`;
      emit({ entityId: event.entityId, reason, type: "skipped-echo" });
      return { action: "skipped-echo", reason };
    }

    const resolution = await resolver({
      entityId: event.entityId,
      entityType: event.entityType,
      local,
      remote: {
        data: event.payload ?? {},
        receivedAtMs: event.receivedAtMs,
      },
      vendor: event.vendor,
    });

    const next: CRMLocalEntityRecord = {
      data: resolution.resolved,
      entityId: event.entityId,
      entityType: event.entityType,
      lastReconciledAt: now(),
      localUpdatedAt: now(),
      origin: "reconciled",
      vendor: event.vendor,
      vendorUpdatedAt: event.receivedAtMs,
    };
    await options.localStore.put(next);
    const stored = await options.localStore.get(
      event.vendor,
      event.entityType,
      event.entityId,
    );
    const result: Extract<CRMReconcileResult, { action: "applied" }> = {
      action: "applied",
      record: stored ?? next,
      resolution,
    };
    emit({ result, type: "applied" });
    return result;
  };

  // Lease each due change, as the outbound worker does: one that fails is
  // marked failed and retried on backoff until it dead-letters, so it can't
  // block the changes queued behind it.
  const processPending = async (limit = 50): Promise<CRMReconcileResult[]> => {
    const out: CRMReconcileResult[] = [];
    for (let i = 0; i < limit; i += 1) {
      const job = await options.syncQueue.claimNext(now(), INBOUND_JOB_KINDS);
      if (!job) break;
      const change = jobToChangeEvent(job);
      if (!change) {
        await options.syncQueue.markCompleted(job.id);
        continue;
      }
      try {
        out.push(await reconcileChange(change));
        await options.syncQueue.markCompleted(job.id);
      } catch (error) {
        if (job.attempts >= job.maxAttempts)
          recordCRMFailure("inbound", `${job.vendor}:dead-letter`, error);
        await options.syncQueue.markFailed(
          job.id,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return out;
  };

  return {
    processPending,
    reconcileChange,
    subscribe(listener: (event: CRMReconcilerEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
};

const INBOUND_JOB_KINDS: readonly CRMSyncJobKind[] = ["inbound.change"];

const jobToChangeEvent = (job: CRMSyncJob): CRMChangeEvent | null => {
  if (job.kind !== "inbound.change") return null;
  return {
    entityId: job.resultEntityId ?? job.idempotencyKey.split("::").at(-1) ?? "",
    entityType: job.payload.entityType,
    id: job.id,
    op: "update",
    payload: job.payload.entity as Record<string, unknown>,
    receivedAtMs: job.enqueuedAtMs,
    vendor: job.vendor,
    ...(job.userId ? { userId: job.userId } : {}),
  };
};

export type CRMReconciler = ReturnType<typeof createCRMReconciler>;

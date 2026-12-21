/**
 * `@absolutejs/crm/health` — the health checks of the CRM package, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createCRMHealthChecks({ queue: { syncQueue } }),
 *   });
 *
 * Nothing to wire: `createCRMRuntime`, `getCRMAdapterForUser`, the outbound
 * worker, the reconciler and the webhook receiver record what they do. Wrap an
 * adapter you build yourself with `watchCRMAdapter`. Each person connects
 * their own CRM, so a refused token or missing permission warns rather than
 * fails. No message holds a contact, deal, person or token.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import type { CRMSyncJob, CRMSyncQueue } from "./sync";
import {
  crmCounts,
  crmHealthEvents,
  type CRMFailureKind,
  type CRMHealthEvent,
  type CRMHealthSeries,
} from "./healthLog";

export {
  clearCRMHealthLog,
  watchCRMAdapter,
  type CRMHealthEvent,
} from "./healthLog";

export type CRMHealthCheckName =
  "crm_vendor" | "crm_outbound" | "crm_inbound" | "crm_tokens" | "crm_storage";

export type CRMHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Read the sync queue too, so dead letters and changes left waiting show
   *  whichever process handled them. */
  queue?: {
    syncQueue: Pick<CRMSyncQueue, "list">;
    /** How long a due change may wait, or a leased one run. Default 15 min. */
    staleAfterMs?: number;
  };
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly CRMHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<CRMHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/crm";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
const DEFAULT_STALE_MS = 15 * MINUTE;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* The app's refused client ID and secret stops every refresh: one is enough. */
const LASTING: readonly CRMHealthEvent["kind"][] = ["client"];
/* One person's connection: warn, never fail. */
const ONE_ACCOUNT: readonly CRMHealthEvent["kind"][] = [
  "credentials",
  "permission",
];
const REASONS: Partial<Record<CRMFailureKind, string>> = {
  busy: ": the CRM is rate limiting",
  client:
    ": the CRM refuses the app's client ID and secret, so no connection can refresh",
  credentials: ": the CRM refuses the account's token (a connection to renew)",
  down: ": it can't be reached",
  invalid: ": what arrives can't be read",
  permission: ": the account doesn't grant the permission",
  rejected: ": the CRM refuses the request",
  signature: ": signatures don't match (is the stored webhook secret current?)",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const perAccount = (events: readonly CRMHealthEvent[]): HealthStatus =>
  events.length > 0 && events.every((event) => ONE_ACCOUNT.includes(event.kind))
    ? "warn"
    : "fail";

const failuresInRow = (events: readonly CRMHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly CRMHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

const isInbound = (job: CRMSyncJob) => job.kind === "inbound.change";
const isOutbound = (job: CRMSyncJob) => job.kind.startsWith("outbound.");

export const createCRMHealthChecks = (options: CRMHealthOptions = {}) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const staleAfterMs = options.queue?.staleAfterMs ?? DEFAULT_STALE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;
  const staleWords = `${Math.round(staleAfterMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: CRMHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: CRMHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: CRMFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = crmHealthEvents(series).filter((event) => event.at >= since);
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = crmCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        perAccount(longest.row),
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken)
      return verdict(perAccount(broken.failures), message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  /* What the queue holds for one direction: changes given up on, due ones
   * left waiting, and leases nobody finished. */
  const audit = async (
    result: CheckResult,
    belongs: (job: CRMSyncJob) => boolean,
  ): Promise<CheckResult> => {
    const queue = options.queue?.syncQueue;
    if (!queue) return result;
    const at = now();
    let jobs: {
      dead: CRMSyncJob[];
      flight: CRMSyncJob[];
      pending: CRMSyncJob[];
    };
    try {
      const [dead, pending, flight] = await Promise.all([
        queue.list({ status: "dead-letter" }),
        queue.list({ status: "pending" }),
        queue.list({ status: "in-flight" }),
      ]);
      jobs = {
        dead: dead.filter(belongs),
        flight: flight.filter(belongs),
        pending: pending.filter(belongs),
      };
    } catch {
      return verdict(
        result.status === "fail" ? "fail" : "warn",
        result.status === "pass"
          ? "The sync queue couldn't be read"
          : `${result.message}; the sync queue couldn't be read`,
        { ...result.observed, queueReadable: false },
      );
    }
    const waiting = jobs.pending.filter(
      (job) => job.notBeforeMs < at - staleAfterMs,
    ).length;
    const stuck = jobs.flight.filter(
      (job) => (job.startedAtMs ?? job.enqueuedAtMs) < at - staleAfterMs,
    ).length;
    const observed = {
      ...result.observed,
      deadLetters: jobs.dead.length,
      leasedTooLong: stuck,
      waitingTooLong: waiting,
    };
    const findings = [
      jobs.dead.length > 0 &&
        `${plural(jobs.dead.length, "change was", "changes were")} given up on after every retry and ${jobs.dead.length === 1 ? "waits" : "wait"} for a person`,
      waiting > 0 &&
        `${plural(waiting, "change has", "changes have")} waited more than ${staleWords} (is the worker running?)`,
      stuck > 0 &&
        `${plural(stuck, "change was", "changes were")} leased more than ${staleWords} ago and never finished`,
    ].filter((part) => typeof part === "string");
    if (findings.length === 0) return { ...result, observed };
    if (result.status !== "pass")
      return verdict(
        result.status,
        `${result.message}; ${findings.join("; ")}`,
        observed,
      );
    const [first = "", ...rest] = findings;
    return verdict(
      "warn",
      [first.charAt(0).toUpperCase() + first.slice(1), ...rest].join("; "),
      observed,
    );
  };

  add(
    "crm_vendor",
    {
      impact: "partial_outage",
      summary:
        "Calls to the connected CRMs (HubSpot, Salesforce, Pipedrive and the rest) fail, so contacts, deals and activity can't be read or written.",
      title: "CRM APIs",
    },
    () =>
      judge("vendor", {
        failed: "Calling a CRM failed",
        working: "The CRMs answer",
      }),
  );

  add(
    "crm_outbound",
    {
      summary:
        "Changes queued for the CRMs can't be written. Read with the queue, it also shows changes given up on after every retry, due ones left waiting and leases nobody finished.",
      title: "Outbound sync",
    },
    () =>
      audit(
        judge("outbound", {
          failed: "Writing a queued change to a CRM failed",
          working: "Queued changes reach the CRMs",
        }),
        isOutbound,
      ),
  );

  add(
    "crm_inbound",
    {
      summary:
        "Webhooks from the CRMs stop verifying (an out-of-date webhook secret) or can't be read, or changes can't be applied locally. One forged request doesn't count. Read with the queue, it also shows inbound changes given up on or left waiting.",
      title: "Inbound changes",
    },
    () =>
      audit(
        judge(
          "inbound",
          {
            failed: "Receiving a CRM change failed",
            working: "CRM changes arrive and apply",
          },
          { quiet: "signature" },
        ),
        isInbound,
      ),
  );

  add(
    "crm_tokens",
    {
      summary:
        "New CRM connections can't be saved (the CRM's answer has no token), or connections can't refresh. The CRM refusing the app's client ID and secret fails at once; a person's refused refresh token, or a wait for another process's refresh that runs out, warns.",
      title: "CRM connections",
    },
    () =>
      judge("tokens", {
        failed: "Saving or refreshing a CRM connection failed",
        working: "CRM connections refresh",
      }),
  );

  add(
    "crm_storage",
    {
      impact: "partial_outage",
      summary:
        "The token store, sync queue or local entity store fails, so connections can't be loaded and changes can't be queued or mirrored.",
      title: "CRM storage",
    },
    () =>
      judge("storage", {
        failed: "The CRM storage failed",
        working: "The CRM storage answers",
      }),
  );

  return checks;
};

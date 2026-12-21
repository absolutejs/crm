// What the CRM package saw while the app ran, for the checks in
// `@absolutejs/crm/health`: calls to CRM vendors, outbound sync jobs, inbound
// webhooks and reconciliation, token refreshes, and the token, queue and
// local entity stores.
//
// The log is per process and lives on `globalThis` under a registered symbol,
// so every bundled entry point shares one log. Only vendor and method names
// and outcome kinds are kept: never a contact, deal, person or token.

export type CRMHealthSeries =
  "inbound" | "outbound" | "storage" | "tokens" | "vendor";

export type CRMFailureKind =
  | "busy"
  | "client"
  | "credentials"
  | "down"
  | "error"
  | "invalid"
  | "permission"
  | "rejected"
  | "signature"
  | "timeout";

export type CRMHealthEvent = {
  at: number;
  key: string;
  kind: CRMFailureKind | "success";
  ok: boolean;
};

export type CRMHealthCounts = { failed: number; ok: number };

type CRMHealthLog = {
  counts: Map<string, Map<number, CRMHealthCounts>>;
  lastSuccess: Map<string, number>;
  series: Map<CRMHealthSeries, CRMHealthEvent[]>;
};

const MINUTE = 60_000;
const RETENTION_MS = 60 * MINUTE;
const MAX_EVENTS = 500;
const MAX_KEYS = 1_000;
const SUCCESS_SPACING_MS = 1_000;
const STATE = Symbol.for("@absolutejs/crm/health-log");

const isLog = (value: unknown): value is CRMHealthLog =>
  value instanceof Object &&
  Reflect.get(value, "series") instanceof Map &&
  Reflect.get(value, "lastSuccess") instanceof Map;

const sharedLog = () => {
  const existing: unknown = Reflect.get(globalThis, STATE);
  if (isLog(existing)) return existing;
  const fresh: CRMHealthLog = {
    counts: new Map(),
    lastSuccess: new Map(),
    series: new Map(),
  };
  Reflect.set(globalThis, STATE, fresh);
  return fresh;
};

const log = sharedLog();

const capped = <Key>(entries: {
  size: number;
  delete: (key: Key) => boolean;
  keys: () => Iterable<Key>;
}) => {
  for (const key of entries.keys()) {
    if (entries.size <= MAX_KEYS) return;
    entries.delete(key);
  }
};

const count = (name: string, added: Partial<CRMHealthCounts>, when: number) => {
  let minutes = log.counts.get(name);
  if (!minutes) {
    minutes = new Map();
    log.counts.set(name, minutes);
    capped(log.counts);
  }
  const minute = Math.floor(when / MINUTE) * MINUTE;
  let counts = minutes.get(minute);
  if (!counts) {
    counts = { failed: 0, ok: 0 };
    minutes.set(minute, counts);
    for (const at of minutes.keys())
      if (at < when - RETENTION_MS) minutes.delete(at);
  }
  counts.failed += added.failed ?? 0;
  counts.ok += added.ok ?? 0;
};

const append = (series: CRMHealthSeries, event: CRMHealthEvent) => {
  const events = log.series.get(series) ?? [];
  events.push(event);
  if (events.length >= MAX_EVENTS * 2) events.splice(0, MAX_EVENTS);
  log.series.set(series, events);
};

/** Success events are spaced a second apart, but the first one after a failure
 *  is always kept: "in a row" must mean nothing worked in between. */
export const recordCRMSuccess = (
  series: CRMHealthSeries,
  key: string,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { ok: 1 }, when);
  const last = log.lastSuccess.get(name);
  if (last !== undefined && when - last < SUCCESS_SPACING_MS) return;
  log.lastSuccess.set(name, when);
  capped(log.lastSuccess);
  append(series, { at: when, key, kind: "success", ok: true });
};

export const recordCRMProblem = (
  series: CRMHealthSeries,
  key: string,
  kind: CRMFailureKind,
  when = Date.now(),
) => {
  const name = `${series}:${key}`;
  count(name, { failed: 1 }, when);
  log.lastSuccess.delete(name);
  append(series, { at: when, key, kind, ok: false });
};

const read = (value: unknown, name: string): unknown =>
  value instanceof Object ? Reflect.get(value, name) : undefined;

const MAX_CAUSES = 5;
const causesOf = (error: unknown) => {
  const chain: unknown[] = [];
  for (
    let link = error;
    link instanceof Object &&
    chain.length < MAX_CAUSES &&
    !chain.includes(link);
    link = read(link, "cause")
  )
    chain.push(link);
  return chain;
};

/* The app's own setup or a person who never connected: not a failure. */
const REFUSED =
  /^No token stored for user|^No CRM adapter registered|^No CRM OAuth refresh helper configured/u;

const statusOf = (error: unknown) => {
  for (const name of ["status", "statusCode", "code", "httpStatus"]) {
    const value = Number(read(error, name));
    if (Number.isInteger(value) && value >= 100 && value < 600) return value;
  }
  const response = read(error, "response");
  const nested = Number(
    read(response, "status") ?? read(response, "statusCode"),
  );
  return Number.isInteger(nested) ? nested : Number.NaN;
};

const kindOf = (error: unknown): CRMFailureKind | "refused" => {
  const message = read(error, "message");
  if (typeof message === "string" && REFUSED.test(message)) return "refused";
  const text = [
    read(error, "name"),
    read(error, "code"),
    read(error, "errorCode"),
    message,
  ]
    .filter((part) => typeof part === "string")
    .join(" ");
  const status = statusOf(error);
  // Salesforce (jsforce) names its failures rather than numbering them.
  if (
    /INVALID_SESSION_ID|invalid_grant|expired access|unauthori[sz]ed/iu.test(
      text,
    ) ||
    status === 401
  )
    return "credentials";
  if (
    /INSUFFICIENT_ACCESS|API_DISABLED_FOR_ORG|forbidden/iu.test(text) ||
    status === 403
  )
    return "permission";
  if (
    /REQUEST_LIMIT_EXCEEDED|rate.?limit|too many requests/iu.test(text) ||
    status === 429
  )
    return "busy";
  if (
    /TimeoutError|ETIMEDOUT|timed? ?out/iu.test(text) ||
    status === 408 ||
    status === 504
  )
    return "timeout";
  if (
    (status >= 500 && status < 600) ||
    /ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|EPIPE|fetch failed|unable to connect|SERVER_UNAVAILABLE/iu.test(
      text,
    )
  )
    return "down";
  if (status >= 400 && status < 500) return "rejected";
  return "error";
};

/** The first cause that says more than "it failed". */
export const crmFailureKind = (error: unknown): CRMFailureKind | "refused" =>
  causesOf(error)
    .map(kindOf)
    .find((kind) => kind !== "error") ?? "error";

export const recordCRMFailure = (
  series: CRMHealthSeries,
  key: string,
  error: unknown,
  kind: CRMFailureKind | "refused" = crmFailureKind(error),
) => {
  if (kind === "refused") recordCRMSuccess(series, key);
  else recordCRMProblem(series, key, kind);
};

/** Run something and record how it went. */
export const watchCRM = async <Result>(
  series: CRMHealthSeries,
  key: string,
  run: () => Promise<Result> | Result,
): Promise<Result> => {
  try {
    const result = await run();
    recordCRMSuccess(series, key);
    return result;
  } catch (error) {
    recordCRMFailure(series, key, error);
    throw error;
  }
};

/* A token endpoint logs in with the app's client ID and secret, so a refused
 * login there is the app's configuration; a refused grant is one person's. */
export const refreshFailureKind = (
  error: unknown,
): CRMFailureKind | "refused" => {
  const text = String(read(error, "message") ?? "");
  if (/invalid_client|unauthorized_client|client authentication/iu.test(text))
    return "client";
  const kind = crmFailureKind(error);
  if (kind === "rejected") return "credentials";
  if (kind === "credentials" && statusOf(error) === 401) return "client";
  return kind;
};

export const crmCounts = (
  series: CRMHealthSeries,
  key: string,
  since: number,
) => {
  const total: CRMHealthCounts = { failed: 0, ok: 0 };
  for (const [minute, counts] of log.counts.get(`${series}:${key}`) ?? []) {
    if (minute + MINUTE <= since) continue;
    total.failed += counts.failed;
    total.ok += counts.ok;
  }
  return total;
};

export const crmHealthEvents = (series: CRMHealthSeries) => {
  const oldest = Date.now() - RETENTION_MS;
  return (log.series.get(series) ?? []).filter((event) => event.at >= oldest);
};

/** Forget everything recorded, for tests. */
export const clearCRMHealthLog = () => {
  log.counts.clear();
  log.lastSuccess.clear();
  log.series.clear();
};

const WATCHED = Symbol.for("@absolutejs/crm/watched");

const isThenable = (value: unknown): value is PromiseLike<unknown> =>
  value instanceof Object && typeof Reflect.get(value, "then") === "function";

/**
 * Record every method call on an object in a series, keyed by `prefix` and the
 * method. Methods run on the object itself, so private fields keep working;
 * wrapping twice records once.
 */
export const watchCRMCalls = <Target extends object>(
  series: CRMHealthSeries,
  prefix: string,
  target: Target,
): Target => {
  if (Reflect.get(target, WATCHED) === true) return target;
  /* The proxy stands on an empty object that inherits from the dependency,
   * not on the dependency itself: a frozen store's methods are
   * non-configurable, and a proxy must return those exactly as they are. */
  const stand: Target = Object.create(target);
  return new Proxy(stand, {
    get: (_stand, property) => {
      const object = target;
      if (property === WATCHED) return true;
      const value: unknown = Reflect.get(object, property, object);
      if (typeof value !== "function" || typeof property !== "string")
        return value;
      const key = `${prefix}:${property}`;
      return (...args: unknown[]) => {
        let result: unknown;
        try {
          result = Reflect.apply(value, object, args);
        } catch (error) {
          recordCRMFailure(series, key, error);
          throw error;
        }
        if (!isThenable(result)) return result;
        return Promise.resolve(result).then(
          (resolved) => {
            recordCRMSuccess(series, key);
            return resolved;
          },
          (error: unknown) => {
            recordCRMFailure(series, key, error);
            throw error;
          },
        );
      };
    },
  });
};

/** Record every call to a CRM adapter, keyed by its vendor and the method. */
export const watchCRMAdapter = <Adapter extends { readonly vendor: string }>(
  adapter: Adapter,
): Adapter => watchCRMCalls("vendor", adapter.vendor, adapter);

// Read only literal options and imported calls. Never run a CRM operation.
const from = "@absolutejs/crm";
const names = [
  "Attio",
  "Close",
  "GoHighLevel",
  "HubSpot",
  "Monday",
  "Pipedrive",
  "Salesforce",
  "Zoho",
];
const vendors = names.map((n) => n.toLowerCase());
const entities = [
  "contact",
  "lead",
  "deal",
  "account",
  "activity",
  "note",
  "task",
];
const jobs = [
  "outbound.create",
  "outbound.update",
  "outbound.delete",
  "outbound.log-activity",
  "inbound.change",
  "reconcile.conflict",
];
const statuses = [
  "pending",
  "in-flight",
  "completed",
  "failed",
  "dead-letter",
  "cancelled",
];
const methods = [
  "enqueue",
  "claimNext",
  "markCompleted",
  "markFailed",
  "cancel",
  "list",
  "recordChange",
  "subscribe",
];
const targets = [
  ...names.flatMap((n) =>
    ["Adapter", "RefreshOAuth", "WebhookConfig"].map((s) => ({
      from,
      name: "create" + n + "CRM" + s,
    })),
  ),
  ...["InMemory", "Postgres", "Sqlite", "Redis"].flatMap((n) =>
    ["TokenStore", "LocalEntityStore", "SyncQueue"].map((s) => ({
      from,
      name: "create" + n + "CRM" + s,
      methods: s === "SyncQueue" && n !== "Postgres" ? methods : [],
    })),
  ),
  {
    from,
    name: "createCRMRuntime",
    methods: [
      "processInboundChanges",
      "recordInboundChange",
      "subscribe",
      "getContact",
      "listContacts",
    ],
  },
  {
    from,
    name: "createCRMReconciler",
    methods: ["processPending", "reconcileChange", "subscribe"],
  },
  {
    from,
    name: "createCRMWebhookReceiver",
    methods: ["handle", "register", "vendors"],
  },
  {
    from,
    name: "createCRMOAuthHandler",
    methods: ["persist", "fromAbsoluteAuthCallback"],
  },
  ...[
    "createCRMRefreshOAuth",
    "createVoiceLeadCapturePathway",
    "createVoiceCRMBridge",
    "createPermissiveCRMWebhookVerifier",
    "exportCRMContacts",
  ].map((name) => ({ from, name })),
  { from: from + "/health", name: "createCRMHealthChecks" },
];
const text = (v) => typeof v === "string" && v.trim().length > 0;
const count = (v) => Number.isSafeInteger(v) && v >= 0;
const vendor = (v) => vendors.includes(v);
function inspectCrm(r, { absent, unknown }) {
  const { call, get, pending, errors, warnings, prod } = r;
  const api = call.name;
  const arg = (i, key) => call.argumentLiteral(i, key);
  function check(v, label, test, optional = false) {
    if (v === unknown) pending.add(label);
    else if (!(optional && v === absent) && !test(v))
      errors.add("Check " + label);
  }
  function limit(k, min = 1) {
    if (r.structured(k)) errors.add("Provide an integer for " + k);
    else r.limit(k, min);
  }
  function list(key, mode = "list") {
    const rows = call.members(key, mode);
    if (rows) return rows;
    if (get(key) === unknown && !r.structured(key)) pending.add(key);
    else if (
      (mode === "list" && call.isArray(key)) ||
      (mode === "registry" && call.objectLiteral(key))
    )
      pending.add(key);
    else errors.add("Check " + key);
    return [];
  }
  function storage(key, suffix) {
    const f = call.factory(key);
    if (f?.from === from && f.name.endsWith(suffix)) return;
    r.methods(
      key,
      ...(suffix === "SyncQueue"
        ? methods.slice(0, -1)
        : suffix === "TokenStore"
          ? ["get", "put", "remove", "listVendorsForUser"]
          : ["get", "put", "remove", "list"]),
    );
  }
  function change() {
    for (const k of ["id", "entityId"]) r.text(k);
    check(get("vendor"), "change vendor", vendor);
    check(get("entityType"), "entityType", (v) => entities.includes(v));
    check(get("op"), "change operation", (v) =>
      ["create", "update", "delete"].includes(v),
    );
    check(get("receivedAtMs"), "receivedAtMs", count);
  }
  if (call.method) {
    switch (call.method) {
      case "enqueue":
        r.text("idempotencyKey");
        r.text("userId");
        check(get("vendor"), "vendor", vendor);
        check(get("kind"), "job kind", (v) => jobs.includes(v));
        check(get("status"), "status", (v) => statuses.includes(v), true);
        if (r.object("payload")) {
          check(get("payload.entityType"), "payload.entityType", (v) =>
            entities.includes(v),
          );
          r.object("payload.entity");
        }
        limit("maxAttempts");
        limit("attempts", 0);
        limit("notBeforeMs", 0);
        limit("enqueuedAtMs", 0);
        if (
          count(get("attempts")) &&
          count(get("maxAttempts")) &&
          get("attempts") >= get("maxAttempts")
        )
          warnings.add("Review exhausted job attempts");
        break;
      case "claimNext":
        check(arg(0), "claim time", count, true);
        break;
      case "cancel":
      case "markCompleted":
      case "markFailed":
        check(arg(0), "job ID", text);
        if (call.method === "markFailed") {
          check(arg(1), "failure message", text);
          check(arg(2, "retryAtMs"), "retryAtMs", count, true);
        }
        if (call.method === "markCompleted")
          check(arg(1), "result ID", text, true);
        break;
      case "list":
        if (arg(0) !== absent && r.object("$self")) {
          check(get("status"), "status", (v) => statuses.includes(v), true);
          check(get("vendor"), "vendor", vendor, true);
          r.optionalText("userId");
        }
        break;
      case "recordChange":
      case "recordInboundChange":
      case "reconcileChange":
        change();
        break;
      case "subscribe":
        check(call.argumentCallback(0), "listener", (v) => v === true);
        break;
      case "processInboundChanges":
      case "processPending":
        if (
          call.method === "processInboundChanges" &&
          call.receiverLiteral("localEntityStore") === absent
        )
          errors.add(
            "Configure localEntityStore before processing inbound changes",
          );
        check(arg(0), "batch limit", (v) => count(v) && v > 0, true);
        break;
      case "getContact":
      case "listContacts":
        check(arg(0), "user ID", text);
        check(arg(1), "vendor", vendor);
        if (call.method === "getContact") check(arg(2), "contact ID", text);
        break;
      case "vendors":
        if (arg(0) !== absent) errors.add("Call vendors without arguments");
        break;
      case "handle":
        check(get("vendor"), "vendor", vendor);
        r.text("rawBody");
        r.object("headers");
        break;
      case "register":
        check(get("vendor"), "vendor", vendor);
        r.callback("verify");
        r.callback("normalize");
        break;
      case "persist":
      case "fromAbsoluteAuthCallback":
        r.text("userId");
        if (call.method === "persist") check(get("vendor"), "vendor", vendor);
        else r.text("authProvider");
        r.text("tokenResponse.access_token");
        limit("tokenResponse.expires_in");
        break;
    }
    return;
  }
  if (api === "createPermissiveCRMWebhookVerifier") {
    if (prod)
      errors.add(
        "Use a vendor verifier in production. The permissive verifier accepts every request",
      );
    return;
  }
  if (api === "exportCRMContacts") {
    if (r.object("$self")) {
      r.callback("lookupContactByEmail");
      r.callback("createContact");
    }
    check(
      arg(2, "concurrency"),
      "export concurrency from 1 to 10",
      (v) => count(v) && v >= 1 && v <= 10,
      true,
    );
    return;
  }
  if (api === "createVoiceLeadCapturePathway") {
    const required = ["firstName", "lastName", "email", "phone"],
      optional = ["company", "jobTitle", "source", "notes"];
    const seen = new Set();
    for (const [k, defaults] of [
      ["requiredFields", required],
      ["optionalFields", optional],
    ]) {
      const fields =
        get(k) === absent
          ? defaults
          : list(k).map((item) => item.literal("$self"));
      for (const field of fields) {
        check(field, k, (v) => required.includes(v) || optional.includes(v));
        if (typeof field === "string" && seen.has(field))
          errors.add(
            "Use unique voice fields across requiredFields and optionalFields",
          );
        seen.add(field);
      }
    }
    if (!seen.size && !pending.size)
      errors.add("Choose at least one lead capture field");
    for (const k of ["id", "label", "toolId", "greeting", "closing", "vendor"])
      r.optionalText(k);
    return;
  }
  if (api === "createVoiceCRMBridge") {
    r.methods(
      "adapter",
      "addNote",
      "createLead",
      "createTask",
      "logActivity",
      "lookupContactByEmail",
      "lookupContactByPhone",
    );
    return;
  }
  if (api === "createCRMHealthChecks") {
    r.callback("now", true);
    limit("windowMs");
    limit("graceMs", 0);
    limit("failAfter");
    if (get("queue") !== absent && r.object("queue")) {
      limit("queue.staleAfterMs");
      if (!call.factory("queue.syncQueue"))
        r.methods("queue.syncQueue", "list");
    }
    if (get("exclude") !== absent)
      for (const item of list("exclude"))
        check(item.literal("$self"), "health exclusion", (v) =>
          [
            "crm_vendor",
            "crm_outbound",
            "crm_inbound",
            "crm_tokens",
            "crm_storage",
          ].includes(v),
        );
    return;
  }
  if (api.endsWith("CRMAdapter")) {
    if (api === "createGoHighLevelCRMAdapter" && get("agency") !== absent) {
      if (r.object("agency"))
        for (const k of ["companyToken", "companyId", "locationId", "appId"])
          r.text("agency." + k);
    } else {
      r.text("accessToken");
      r.callback("onTokenRefresh", true);
      if (prod && text(get("accessToken")))
        warnings.add("Load CRM tokens from server configuration");
      if (api === "createGoHighLevelCRMAdapter") r.text("subAccountId");
    }
    if (api === "createMondayCRMAdapter") {
      r.text("contactsBoardId");
      r.optionalText("dealsBoardId");
    }
    if (api === "createPipedriveCRMAdapter") r.required("apiDomain");
    if (api === "createSalesforceCRMAdapter" && get("connection") === absent)
      r.required("instanceUrl");
    r.endpoint("instanceUrl");
    r.endpoint("apiDomain");
    r.callback("httpClient", true);
    return;
  }
  if (api.endsWith("CRMWebhookConfig")) {
    r.text("signingSecret");
    if (prod && text(get("signingSecret")))
      warnings.add("Load signingSecret from server configuration");
    return;
  }
  r.callback("now", true);
  if (api === "createCRMWebhookReceiver") {
    r.callback("onChangeEvent");
    r.callback("onVerificationFailed", true);
    const seen = new Set();
    for (const entry of list("vendors")) {
      if (!entry.object("$self")) {
        check(entry.literal("$self"), "vendor config", () => false);
        continue;
      }
      const v = entry.literal("vendor");
      check(v, "webhook vendor", vendor);
      if (vendor(v) && seen.has(v))
        errors.add("Duplicate webhook vendor replaces the previous verifier");
      seen.add(v);
      for (const k of ["verify", "normalize"])
        check(entry.callback(k), k, (x) => x === true);
    }
    return;
  }
  if (api === "createCRMRuntime" || api === "createCRMReconciler") {
    storage("syncQueue", "SyncQueue");
    r.callback("conflictResolver", true);
    limit("echoSuppressionWindowMs", 0);
    if (api === "createCRMReconciler") {
      storage("localStore", "LocalEntityStore");
      return;
    }
    storage("tokenStore", "TokenStore");
    if (get("localEntityStore") !== absent)
      storage("localEntityStore", "LocalEntityStore");
    for (const k of ["reconcileResolver", "refreshOAuth"]) r.callback(k, true);
    limit("refreshSkewMs", 0);
    for (const item of list("adapters", "registry")) {
      check(item.name, "adapter vendor", vendor);
      check(item.callback("$self"), "adapter factory", (v) => v === true);
    }
    return;
  }
  if (api === "createCRMOAuthHandler" || api === "createCRMRefreshOAuth") {
    if (api === "createCRMOAuthHandler") storage("tokenStore", "TokenStore");
    for (const item of list("vendors", "registry")) {
      check(item.name, "OAuth vendor", vendor);
      if (api === "createCRMRefreshOAuth")
        check(
          item.callback("client.refreshAccessToken"),
          "client.refreshAccessToken",
          (v) => v === true,
        );
      check(
        item.callback("extractContext"),
        "extractContext",
        (v) => v === true,
        true,
      );
    }
    return;
  }
  if (api.endsWith("CRMRefreshOAuth")) {
    r.methods("client", "refreshAccessToken");
    r.callback("extractContext", true);
    return;
  }
  const queue = api.endsWith("SyncQueue");
  if (queue) {
    r.callback("generateId", true);
    limit("defaultMaxAttempts");
    limit("retryBackoffMs", 0);
  }
  if (api.startsWith("createInMemory")) {
    if (prod)
      warnings.add(
        "In-memory CRM state is lost on restart and is not shared across workers",
      );
    if (get("seed") !== absent) list("seed");
    return;
  }
  if (
    api.endsWith("TokenStore") &&
    get("refreshLock") !== absent &&
    r.object("refreshLock")
  ) {
    limit("refreshLock.ttlMs");
    limit("refreshLock.waitMs", 0);
  }
  if (api.startsWith("createRedis")) {
    r.optionalText("keyPrefix");
    r.methods(
      "client",
      "get",
      "set",
      "del",
      "sadd",
      "srem",
      "smembers",
      ...(queue ? ["zadd", "zrem", "zrangebyscore"] : []),
    );
    return;
  }
  if (api.startsWith("createSqlite")) r.methods("db", "prepare", "exec");
  else {
    r.callback("query");
    check(
      get("autoMigrate"),
      "autoMigrate",
      (v) => typeof v === "boolean",
      true,
    );
    if (prod && [absent, true].includes(get("autoMigrate")))
      warnings.add("Review automatic PostgreSQL schema setup at startup");
  }
  for (const key of queue ? ["jobsTable", "changesTable"] : ["tableName"]) {
    r.optionalText(key);
    if (text(get(key)) && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(get(key)))
      warnings.add("Review nonstandard SQL identifier for " + key);
  }
  if (queue) {
    const j = get("jobsTable") === absent ? "crm_sync_jobs" : get("jobsTable");
    const c =
      get("changesTable") === absent
        ? "crm_change_events"
        : get("changesTable");
    if (text(j) && text(c) && j.toLowerCase() === c.toLowerCase())
      errors.add("Use different jobsTable and changesTable names");
  }
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "crm diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspectCrm);
  },
};

// Static checks only. Never evaluate caller expressions or report option values.
const targets = [
  {
    name: "createInMemoryCRMSyncQueue",
    from: "@absolutejs/crm",
    fields: {
      generateId: "function",
      defaultMaxAttempts: "number",
      retryBackoffMs: "number",
      now: "function",
    },
  },
  {
    name: "createPostgresCRMLocalEntityStore",
    from: "@absolutejs/crm",
    fields: { query: "function", tableName: "string", autoMigrate: "boolean" },
  },
  {
    name: "createPostgresCRMSyncQueue",
    from: "@absolutejs/crm",
    fields: {
      query: "function",
      jobsTable: "string",
      changesTable: "string",
      defaultMaxAttempts: "number",
      retryBackoffMs: "number",
      generateId: "function",
      now: "function",
      autoMigrate: "boolean",
    },
  },
  {
    name: "createPostgresCRMTokenStore",
    from: "@absolutejs/crm",
    fields: { query: "function", tableName: "string", autoMigrate: "boolean" },
  },
];
function inspectCrm(review, { absent, unknown }) {
  const { call, errors, pending } = review;
  const target = targets.find(
    (entry) => entry.name === call.name && entry.from === call.from,
  );
  for (const [key, kind] of Object.entries(target.fields)) {
    const field = call.argumentField?.(0, key);
    if (!field || field.literal === absent) {
      continue;
    }
    const { literal: value, callback } = field;
    if (value === unknown && callback === unknown) {
      pending.add(key);
      continue;
    }
    const valid = Array.isArray(kind)
      ? kind.includes(value)
      : kind === "function"
        ? callback === true
        : typeof value === kind;
    if (!valid) {
      errors.add(
        "Set " +
          key +
          " to " +
          (Array.isArray(kind) ? "one of " + kind.join(", ") : "a " + kind),
      );
      continue;
    }
    if (["tableName"].includes(key) && !(value.trim().length > 0))
      errors.add("Use nonblank text for " + key);
    if (
      ["defaultMaxAttempts"].includes(key) &&
      !(Number.isSafeInteger(value) && value > 0)
    )
      errors.add("Use a positive integer for " + key);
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

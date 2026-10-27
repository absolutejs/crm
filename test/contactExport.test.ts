import { expect, test } from "bun:test";
import { exportCRMContacts, type CRMAdapter, type CRMContact } from "../src";
test("export preserves CRM records and deduplicates a batch while limiting concurrency", async () => {
  let active = 0,
    peak = 0,
    creates = 0;
  const existing: CRMContact = {
    id: "existing",
    vendor: "hubspot",
    emails: [{ address: "exists@test.dev" }],
    phones: [],
  };
  const adapter = {
    async lookupContactByEmail(email: string) {
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      return email === "exists@test.dev" ? existing : null;
    },
    async createContact(contact: Omit<CRMContact, "id" | "vendor">) {
      creates++;
      return { ...contact, id: "new", vendor: "hubspot" };
    },
  } as CRMAdapter;
  const items = ["exists@test.dev", "new@test.dev", "NEW@test.dev"].map(
    (email, index) => ({
      ref: String(index),
      contact: { emails: [{ address: email }], phones: [] },
    }),
  );
  const result = await exportCRMContacts(adapter, items, { concurrency: 2 });
  expect(creates).toBe(1);
  expect(peak).toBeLessThanOrEqual(2);
  expect(result[0]?.contact).toBe(existing);
  expect(result[1]?.contact?.id).toBe(result[2]?.contact?.id);
});

test("export preserves safe failure classification without returning provider bodies", async () => {
  const { CRMHttpError } = await import("../src");
  for (const [status, code] of [
    [400, "invalid_contact"],
    [401, "reconnect_required"],
    [403, "permission_denied"],
    [429, "rate_limited"],
    [503, "provider_unavailable"],
  ] as const) {
    const adapter: Pick<CRMAdapter, "lookupContactByEmail" | "createContact"> =
      {
        lookupContactByEmail: async () => null,
        createContact: async () => {
          throw new CRMHttpError("secret provider message", status, {
            token: "secret-token",
            email: "private@test.dev",
          });
        },
      };
    const [result] = await exportCRMContacts(adapter, [
      {
        ref: "qa",
        contact: { emails: [{ address: "qa@test.dev" }], phones: [] },
      },
    ]);
    expect(result?.contact).toBeNull();
    expect(result?.failure?.code).toBe(code);
    expect(result?.failure?.status).toBe(status);
    expect(result?.error).toBe(result?.failure?.message);
    expect(JSON.stringify(result)).not.toContain("secret");
    expect(JSON.stringify(result)).not.toContain("private@test.dev");
  }
});

test("failed duplicate verification does not overwrite the original validation failure", async () => {
  const { CRMHttpError } = await import("../src");
  let lookups = 0;
  const adapter: Pick<CRMAdapter, "lookupContactByEmail" | "createContact"> = {
    lookupContactByEmail: async () => {
      if (++lookups > 1) throw new CRMHttpError("lookup failed", 503);
      return null;
    },
    createContact: async () => {
      throw new CRMHttpError("invalid input", 422);
    },
  };
  const [result] = await exportCRMContacts(adapter, [
    {
      ref: "qa",
      contact: { emails: [{ address: "qa@test.dev" }], phones: [] },
    },
  ]);
  expect(result?.failure?.code).toBe("invalid_contact");
  expect(result?.failure?.status).toBe(422);
});

test("classifies the actual HubSpot SDK exception without leaking its serialized message", async () => {
  const { ApiException } =
    await import("@hubspot/api-client/lib/codegen/crm/contacts/apis/exception");
  const { classifyCRMExportFailure } = await import("../src");
  const error = new ApiException(
    400,
    "INVALID_EMAIL",
    { email: "private@test.dev" },
    { authorization: "secret-token" },
  );
  const failure = classifyCRMExportFailure(error);
  expect(failure.code).toBe("invalid_contact");
  expect(failure.status).toBe(400);
  expect(JSON.stringify(failure)).not.toContain("private@test.dev");
  expect(JSON.stringify(failure)).not.toContain("secret-token");
  expect(
    classifyCRMExportFailure(new Error("unexpected secret")),
  ).toMatchObject({ code: "export_failed", retryable: false });
});

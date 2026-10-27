import { CRMHttpError } from "./adapters/_http";

export type CRMExportFailure = {
  code:
    | "invalid_contact"
    | "reconnect_required"
    | "permission_denied"
    | "rate_limited"
    | "provider_unavailable"
    | "export_failed";
  message: string;
  retryable: boolean;
  status?: number;
};

/** Only allowlisted classification leaves the adapter. Provider bodies can
 * contain credentials, request details or personal data and stay private. */
export const classifyCRMExportFailure = (error: unknown): CRMExportFailure => {
  // HubSpot's generated ApiException exposes the HTTP status as `code`.
  // Do not parse messages: they include raw bodies and response headers.
  const status =
    error instanceof CRMHttpError
      ? error.status
      : error instanceof Error &&
          "code" in error &&
          typeof error.code === "number" &&
          Number.isInteger(error.code) &&
          error.code >= 400 &&
          error.code <= 599 &&
          "headers" in error
        ? error.code
        : undefined;
  if (status === 400 || status === 422)
    return {
      code: "invalid_contact",
      message:
        "Check the contact's email address and required fields before exporting again.",
      retryable: false,
      status,
    };
  if (status === 401)
    return {
      code: "reconnect_required",
      message: "Reconnect your CRM account, then try exporting again.",
      retryable: false,
      status,
    };
  if (status === 403)
    return {
      code: "permission_denied",
      message:
        "Your CRM account needs permission to read and create contacts. Update its permissions, then reconnect.",
      retryable: false,
      status,
    };
  if (status === 429)
    return {
      code: "rate_limited",
      message:
        "Your CRM is temporarily limiting requests. Wait a moment before trying again.",
      retryable: true,
      status,
    };
  if (status !== undefined && status >= 500 && status <= 599)
    return {
      code: "provider_unavailable",
      message:
        "Your CRM is temporarily unavailable. Try again later; existing contacts are preserved.",
      retryable: true,
      status,
    };
  return {
    code: "export_failed",
    message:
      "The CRM did not confirm the export. Check the connection and contact before trying again.",
    retryable: false,
    ...(status === undefined ? {} : { status }),
  };
};

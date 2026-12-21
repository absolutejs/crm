# @absolutejs/crm

Multi-vendor CRM adapter framework for the AbsoluteJS stack.

> **Status: alpha.** Pin an exact version while the API approaches 1.0.

## What it is

A unified CRM contract (`CRMAdapter`) plus vendor adapters for the major CRMs, designed to be:

- **Type-safe end-to-end** — generic `CRMContact` / `CRMLead` / `CRMDeal` types are what the rest of your framework sees; vendor-specific shapes are confined to one adapter.
- **Auth-integrated** — OAuth2 flows ride on `@absolutejs/auth` + `citra`. No bespoke per-vendor login code in your app.
- **Bring-your-own-store** — `CRMTokenStore` and `CRMSyncQueue` are interfaces with shipped implementations for in-memory, Redis, SQLite, and Neon/Postgres.
- **Bidirectional-ready** — outbound mutations + inbound webhook intake are plumbed through the same queue from day one. v1 ships push-at-call-end + on-demand pull; v2 activates full sync via config.
- **Voice-aware** — drop-in bridge to `@absolutejs/voice` agents via `VoiceCRMContract`. Lead-capture and disposition-logging pathway templates included.

## Vendor coverage

| Vendor      | Status  | Auth  | Adapter | Webhooks |
| ----------- | ------- | ----- | ------- | -------- |
| Salesforce  | shipped | citra | shipped | shipped  |
| HubSpot     | shipped | citra | shipped | shipped  |
| Pipedrive   | shipped | citra | shipped | shipped  |
| Zoho CRM    | shipped | citra | shipped | shipped  |
| Attio       | shipped | citra | shipped | shipped  |
| Close       | shipped | citra | shipped | shipped  |
| monday CRM  | shipped | citra | shipped | shipped  |
| GoHighLevel | shipped | citra | shipped | shipped  |

## Installation

```sh
bun add @absolutejs/crm
```

## Quick start

```ts
import {
  createInMemoryCRMSyncQueue,
  createInMemoryCRMTokenStore,
} from "@absolutejs/crm";

const tokenStore = createInMemoryCRMTokenStore();
const syncQueue = createInMemoryCRMSyncQueue();
```

The package exports all eight adapter factories from its root, plus OAuth handlers, signed webhook receivers, in-memory and durable stores, reconciliation workers, and the voice CRM bridge.

## Token refresh

Pass `refreshOAuth` (from `createCRMRefreshOAuth`) to `createCRMRuntime` and each person's token is refreshed when it nears expiry (`refreshSkewMs`, default 60 s), and when a CRM refuses it early: the token is refreshed and the call made once more. A refused token means the CRM never ran the request, so the retry can't duplicate a write. Without `refreshOAuth`, adapters use the stored token as it is.

Some CRMs void the old refresh token on every refresh, so two processes refreshing one connection at once would leave one holding a voided token. Every token store holds a refresh lock (`withRefreshLock`): the refresh runs under it and reads the token again first, so a token another process just refreshed is used, not refreshed again. The SQLite and Postgres stores keep the lock's lease in `<tableName>_locks`, and Redis under `<keyPrefix>:refresh-lock:`. A lease expires on its own (30 s), so a process that dies holding it can't block refreshes; `refreshLock: { ttlMs, waitMs }` changes that. With `autoMigrate: false`, create the Postgres table yourself:

```sql
CREATE TABLE crm_tokens_locks (
  lock_key TEXT PRIMARY KEY,
  holder TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
```

The Redis lock sets with `"PX", ms, "NX"`, as ioredis and Bun's `RedisClient` take them; wrap a client that takes options another way, such as node-redis. A store of your own can implement `withRefreshLock` with `createLeaseRefreshLock`.

## Health checks

`@absolutejs/crm/health` gives `@absolutejs/health` five described checks. All are for the team.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createCRMHealthChecks } from "@absolutejs/crm/health";

const checker = createHealthChecker({
  checks: createCRMHealthChecks({ queue: { syncQueue } }),
});
```

Nothing to wire: `createCRMRuntime`, `getCRMAdapterForUser`, the outbound worker, the reconciler and the webhook receiver record what they do. Wrap an adapter you build yourself with `watchCRMAdapter`. Each person connects their own CRM, so a refused token or missing permission warns rather than fails; a person who never connected doesn't count. No message holds a contact, deal, person or token.

| Check          | Fails or warns when                                                                                                                                                                    |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crm_vendor`   | Calls to the connected CRMs fail. 3 in a row, or half of 5 or more, fails.                                                                                                             |
| `crm_outbound` | Queued changes can't be written to the CRMs. With `queue`, also changes given up on after every retry, due changes nobody drained (is the worker running?) and leases nobody finished. |
| `crm_inbound`  | Webhooks stop verifying or can't be read, or changes can't be applied locally; one forged webhook doesn't count. With `queue`, also inbound changes given up on or left waiting.       |
| `crm_tokens`   | New connections can't be saved, or connections can't refresh. The CRM refusing the app's client ID and secret fails at once; a person's expired grant warns.                           |
| `crm_storage`  | The token store, sync queue or local entity store fails.                                                                                                                               |

Options: `windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `queue` (`syncQueue`, `staleAfterMs` 15 min), `exclude`, `describe` and `group`. `@absolutejs/health` is an optional peer.

## Design

- **Vendor SDK strategy is per-vendor**: Salesforce uses `jsforce`, HubSpot uses `@hubspot/api-client`, monday.com uses `@mondaydotcomorg/api` for the typed value. Pipedrive / Zoho / Attio / Close / GoHighLevel use raw fetch + handwritten types. All SDKs are in `optionalDependencies` and lazy-loaded inside the adapter file.
- **Adapter outputs flow through generic types only.** Vendor types never leak past `src/adapters/<vendor>.ts`.
- **`CRMTokenStore`** is the source of truth for OAuth tokens, refresh tokens, instance URLs, and region/sub-account context. The runtime asks the store for a token, hands it to the adapter, and re-asks on 401 after a refresh.

## License

Business Source License 1.1 — production use is free except offering it as a competing hosted CRM or CRM-integration service (see the Additional Use Grant in [LICENSE](./LICENSE)). Converts to Apache 2.0 on May 29, 2030.

# RFC-NNNN: `@strutvane/settings`: typed, database-backed app, tenant and user settings
- Status: Draft (to be ported to the hub `docs/rfcs/` by the coordinator; number to assign)
- Created: 2026-12-13
- Affects: new add-on `@strutvane/settings`; integration map (docs/17) rows for its token and hook; `@strutvane/ui` (a settings screen through RFC-0016 screens, later)
- Source: package checklist item 19 ("typed, DB-backed app/tenant/user settings with generated pages", phase 4), catalogue v2 #19 (spatie/laravel-settings), framework extension points F9 (`SettingsStore`), F12 (`/api/_settings`), F16 (tenant-prefixed cache), ui U6 (settings-section registry)

## Summary

An app declares **settings groups** in `app/settings/*.ts`: a name, a scope (`app`, `tenant` or `user`) and typed fields with defaults. Code reads and writes them through one service, typed from the declaration; the values live as JSON in the database, are validated on every write, are cached, and fields marked secret are encrypted with the app's keyring and never sent over HTTP. A small JSON API lets a settings screen read and update a group, behind deny-by-default permissions `settings_<group>.view` / `settings_<group>.update`.

```ts
// app/settings/billing.ts
import { defineSettings, s } from '@strutvane/settings'

export const billing = defineSettings('billing', {
  scope: 'tenant',
  label: 'Billing',
  fields: {
    currency: s.enum(['USD', 'EUR', 'INR']).default('USD'),
    invoicePrefix: s.string({ max: 10 }).default('INV-'),
    dueDays: s.integer({ min: 0, max: 365 }).default(30),
    sendReminders: s.boolean().default(true),
    stripeKey: s.string({ max: 200 }).nullable().secret(),
  },
})

// anywhere on the server
const settings = app.make(SettingsToken)
const { currency, stripeKey } = await settings.get(billing, { tenant: tenantId }) // typed
await settings.set(billing, { currency: 'EUR' }, { tenant: tenantId })
```

## Motivation

Every B2B app needs settings that are not deploy-time config: the company name on invoices, a tenant's currency, a user's theme, an integration's API key. Without a package, each app invents a `settings` table with a `key`/`value` pair of strings, then repeats the same mistakes: no types, no validation (a typo stores `"30 "` as the due days), a tenant id taken from the request body, one tenant's admin able to change a setting every tenant shares, and API keys stored and returned in plain text.

**Why a package and not framework config?** Config (`config/*.ts`) is code and environment, read at boot and cacheable as a file; settings change at run time, per tenant or per user, by people through screens. Laravel keeps the two apart too (spatie/laravel-settings next to `config/`).

## Design

### 0.1 scope

- **Definition** (`@strutvane/settings`): `defineSettings(name, { scope, fields, label?, description?, http?, permissions? })` and the field builders `s.string`, `s.integer`, `s.number`, `s.boolean`, `s.enum`, `s.list` and `s.custom(standardSchema)`, with `.default(v)`, `.nullable()`, `.secret()`, `.label(text)` and `.help(text)`.
  - Every field has a default: a `.nullable()` field defaults to `null`; any other field without `.default()` is a **compile error** (type-level test) and a definition error.
  - Defaults are validated by the field at definition time, so a group can always be read before anything was stored.
  - Names: groups `[a-z][a-z0-9_]{0,47}`, fields `[a-zA-Z][a-zA-Z0-9_]{0,63}`, never `__proto__`, `constructor` or `prototype`; at most 100 fields per group.
  - Why a small field DSL and not "any Standard Schema for the whole group": the package must know each key (to refuse undeclared ones and to merge partial writes), which keys are secret, and what each field looks like (for a generated screen). An opaque schema can't say any of that. `s.custom()` keeps any Standard Schema library (Zod, Valibot, ArkType) usable per field, and every builder is itself a Standard Schema (`~standard`).
  - Fields hold JSON values only: strings, finite numbers, booleans, `null`, lists of those, and (through `s.custom`) plain JSON objects. No dates or class instances: they would not survive the JSON column.
- **Types**: `SettingsValues<typeof billing>` is the object `get()` returns (secrets included, decrypted: server code needs the Stripe key); `SettingsPatch<typeof billing>` is a partial of it.
- **Service** (`SettingsToken` → `SettingsManager`): `get(group, owner?, { fresh? })`, `set(group, patch, owner?, { revision? })` (returns the new values), `forget(group, owner?)` (back to the defaults, keeping the revision moving forward), `snapshot(group, owner?)` (values, revision, which secrets are set). The owner is `{ tenant }` for tenant groups (default: the active tenant, `currentTenant()`), `{ user }` for user groups (required), nothing for app groups. Code is trusted: the service checks no permission, exactly like Laravel's settings classes; the HTTP API does. One guard applies to code too: inside tenant A's context, `{ tenant: B }` throws (`SettingsOwnerError`); crossing tenants is explicit, by calling inside `runWithTenant(B)`.
- **Storage**: two internal tables, because the framework's tenancy model classifies every table as tenant-scoped or global (ADR-0007, security review F-04) and settings have both kinds of owner:
  - `settings`: app and user rows. `{ global: true, internal: true }` (shared bookkeeping, no API resource or screen). Columns: `id` (string 36, primary), `scope` (`app` | `user`), `owner_id` (`''` for app, the user id), `group_name`, `payload` (text, JSON), `revision` (integer), `updated_at` (bigint, epoch ms); unique `(scope, owner_id, group_name)`.
  - `tenant_settings`: tenant rows. `t.tenant()` + `{ internal: true }`, so the framework's migration adds the RESTRICTIVE, forced row-level security policy of ADR-0007 on PostgreSQL. Columns: `id`, the tenant column, `group_name`, `payload`, `revision`, `updated_at`; unique `(tenant column, group_name)`. Only written when tenancy is on (a `t.tenant()` table in a single-tenant app is refused by the ORM); a tenant group in an app without tenancy fails the boot.
  - `payload` is `{"v":1,"values":{…},"secrets":{…}}`: only the keys that were written (defaults are never copied, so a changed default reaches every owner who never changed the value), secrets as `sv1.<key id>.<…>` ciphertexts.
- **Validation on write**: a patch is checked key by key: an undeclared key is a 422 issue `unknown_setting` (mass assignment is refused, never silently dropped), a value its field refuses is an issue with the field's code (`too_long`, `too_small`, `not_in_list`, `invalid_type`…), every issue at once (RFC-0003). Nothing is stored unless every key passes.
- **Reads**: defaults, then the stored values for declared keys, each checked again by its field. A stored value that no longer fits (the schema was tightened) or a stored key that is no longer declared is ignored, logged by name only (`settings.stored_value_invalid`), and the default is used: the declaration is the contract, and its default is valid by construction. A secret that can't be decrypted (its key was retired) reads as `null` and is logged (`settings.secret_unreadable`): fail closed, never a guess.
- **Concurrency**: every row carries a `revision`. A write reads the row, merges, and updates `WHERE revision = <read>`; a lost race re-reads (at most 3 attempts), then answers 409 `stale_record`. A client may send the `revision` it last read; a different current revision is a 409 (optimistic locking, RFC-0003 row 9). A first write races on the unique index; the loser retries as an update.
- **Secrets**: `.secret()` fields are encrypted with the framework's `Encrypter` (AES-256-GCM, keys derived from `APP_KEY`, rotation through `APP_PREVIOUS_KEYS`) under a purpose bound to the scope, owner, group and key (`settings:tenant:<id>:billing:stripeKey`), so a ciphertext copied into another owner's row or another key does not decrypt. Over HTTP a secret is **never returned**: the read shows `{ "set": true }` / `{ "set": false }` only. It is written by sending a string, cleared by sending `null`. Plaintext secrets never enter the cache, logs or problem details.
- **Cache**: the stored row (secrets still encrypted) is cached in the app's framework cache store (`config/settings.ts` `cacheStore`, default the app's default store), for `cacheTtl` seconds (default 60, `SETTINGS_CACHE_TTL`). Tenant rows use the store's own tenant view when it has one (`forTenant`), and every key carries the scope and a hash of the owner and group, so no key of one owner can name another's entry. A write puts its new row into the cache after its transaction commits (write-through), and forgets the key if that put fails. Reads inside a transaction never touch the cache (they could see an uncommitted write), and `{ fresh: true }` skips it. A cache that fails is logged and bypassed (reads go to the database). See "Known limits" for the stale-read window.
- **HTTP API** (default base `/api/_settings`, answered from `http.onRequest`; F12's reserved `_*` prefix):
  - `GET {base}` → `{ version: 1, groups: [{ name, label, description, scope, editable }] }`: the groups the actor may view and that exist in this request's context.
  - `GET {base}/{group}` → `{ version: 1, group, scope, label, description, editable, revision, updatedAt, values, secrets, fields }`. `values` holds every non-secret field; `secrets` is `{ key: { set } }`; `fields` describes each field (kind, label, help, nullable, secret, default for non-secrets, limits, enum values) for a generated screen.
  - `PATCH {base}/{group}` with `{ "values": { … }, "revision"?: n }` → 200 and the same body as `GET`. JSON only (`415` otherwise), at most `maxBodyBytes` (default 64 KiB, `413 payload_too_large` before parsing), at most 32 levels deep.
  - Every response is `Cache-Control: private, no-store`.
- **Provider** (`@strutvane/settings/provider`): groups from the factory option or `SettingsGroupsToken`; `config/settings.ts` (unknown or invalid keys fail the boot); binds `SettingsToken`; serves the API.
- **Installer** (`node strut install:settings`): `config/settings.ts`, the config index key, `.env`/`.env.example` `SETTINGS_CACHE_TTL`, the migration (with `t.tenant()` when `config/tenancy.ts` has `enabled: true`), `app/settings/index.ts` with an example `general` app group, `app/providers/settings.provider.ts`, and its registration in `bootstrap/providers.ts`. Idempotent; uninstall reverses the edits and keeps the app's files and its data.
- **Errors**: RFC 9457 problems with lowercase codes (`not_found`, `forbidden`, `unauthenticated`, `validation_failed`, `method_not_allowed`, `unsupported_media_type`, `payload_too_large`, `stale_record`, `rate_limited`, `internal_error`) and issue codes (`unknown_setting`, `unknown_parameter`, `invalid_json`, `forbidden_key`, `too_deep`, plus each field's codes); every message from the `settings.*` catalog, translatable by passing a partial catalog.

### Access (deny by default)

1. No actor → 401 on every endpoint.
2. `can(actor, 'settings_<group>.view')` through the app's `PermissionProvider` (the permission names can be changed per group with `permissions: { view, update }`). Without it the group is absent from the list and its URL answers 404, the same as an unknown group (no enumeration).
3. `PATCH` also needs `settings_<group>.update`; with view but not update it answers 403.
4. The owner always comes from the request context, never from the URL or body: app groups have none, tenant groups use the tenant the identity layer resolved (none → 404), user groups use the actor's own id (only `type: 'user'` actors; others → 404). There is no endpoint to read another user's or another tenant's settings in 0.1. An actor bound to a tenant (`actor.tenantId`) never reaches a tenant group of another tenant, whatever tenant the request names (404): `can()` decides on the actor's roles in its own tenant. Tenants isolated on their own database get no tenant groups (404).
5. **App groups are read-only inside a tenant request** (a request with a tenant, or an actor bound to one). A tenant's own admin may hold `settings_general.update` through a tenant role; a write to an app group from a tenant context would change what every tenant sees. Writes to app groups are accepted only from requests with no tenant (a platform admin); otherwise 403.
6. Groups with `http: false` are never served (code only).
7. No `PermissionProvider` bound → every check denies, with a boot warning (all environments, `local` included).
8. Why the `PermissionProvider` and not the class `PolicyRegistry`: the registry decides abilities on a model class (`allows(Post, 'update', user, post)`) and a settings group is not a model; permission strings are what `@strutvane/auth` role maps grant (`settings_billing.*` for owners, `settings_preferences.*` for every user). Names are two-part `<resource>.<action>` (`settings_<group>.view`), the contracts' shape and the only one auth's role maps accept: a three-part `settings.<group>.view` could never be granted. See open question 1.

The endpoints are answered from the `http.onRequest` hook, after `auth.identity`. The framework runs its **CSRF check before the hooks** for any path no route matches (CONSISTENCY #125), so a cookie-authenticated `PATCH` without a valid token is refused (419) before it reaches the package; a test proves it with a real `Application`. Route middleware does not run, so the package rate-limits itself (per actor, default 120 requests per minute, 429 with `Retry-After`) and caps the body itself.

### Tenant isolation

- Tenant rows are read and written only inside `runWithTenant(<request or caller tenant>)`. Every statement pins `<tenant column> = <active tenant>` and every insert stamps it from the context, never from input.
- On PostgreSQL the statement runs in a transaction that sets `app.tenant_id` transaction-locally (the framework's connection does it), so the RESTRICTIVE policy is the second lock: even a statement missing its condition returns zero rows of another tenant, and `WITH CHECK` refuses writing one. The test suite proves it on PGlite with a non-owner, non-superuser role.
- The framework's raw-SQL guard refuses hand-written SQL that names a tenant table. The package's own statements pin the tenant themselves and are passed through `unsafeRaw(reason, …)`, which reports an `onUnsafeTenancy` event per statement (framework gap 1).
- On SQLite and MySQL, isolation is the pinned condition only (ADR-0007: application-level).

### Connections used (integration map §2; no new mechanism)

| # | Mechanism | Use |
|---|---|---|
| 1 | Contracts | `Actor`, `PermissionProvider`, `Problem`, `ValidationIssue`, `HttpRequestHookPayload`, `Logger`, `StandardSchemaV1` |
| 2 | Container tokens | consumed: `PermissionProviderToken`, `EncrypterToken`, `CacheManagerToken`, `DatabaseConnectionToken`, `LoggerToken`, `HooksToken`; provided: `SettingsToken` (the service), `SettingsGroupsToken` (app-bound) |
| 3 | Hooks | `http.onRequest`, handler `settings.serve`, after `auth.identity` |
| 5 | package.json contributions | `strutvane.installer` (`install:settings`) |
| 6 | HTTP + manifest | the JSON endpoints |

Docs/17 needs rows for `SettingsToken` (provided by settings; used by app code and, through F9, other packages that check `container.has()`), `SettingsGroupsToken` (provided by the app) and `http.onRequest` → `settings.serve`.

### Generated settings screens (later, through RFC-0016)

0.1 builds no screen. When RFC-0016 screens land (accepted, decision #148), the package registers one screen per group that has `http` on: the screen id `settings.<group>`, its data from `GET {base}/{group}` (the `fields` descriptors are exactly what a form needs: kind, label, help, limits, enum values, nullable, secret), its save as `PATCH`, its visibility the group's view permission and the update permission deciding read-only. Secret fields render as "set / not set" with a replace and a clear action, never prefilled. A "Settings" navigation section (ui U6) lists the groups by scope: app (platform admins), tenant ("Company settings"), user ("My preferences"). The descriptors carry a `version` so the screen can refuse a format it doesn't know.

### Threat model

| Threat | Mitigation | Tests |
|---|---|---|
| **Cross-tenant read or write** | The tenant comes only from the request (or the caller's `runWithTenant`); statements pin it and run inside `runWithTenant`; RESTRICTIVE RLS on PostgreSQL; cache keys per tenant (tenant view of the store when it has one) | `security.test.ts` "tenant isolation" on SQLite and PGlite (RLS proven with a non-owner role and a statement missing its condition) |
| **User A reads or writes user B's settings** | The owner of a user group is the actor's own id; no URL or body field names an owner | `security.test.ts` "user isolation" |
| **A request's tenant and the actor's tenant disagree** (another hook resolves tenant B for an actor of tenant A) | Tenant groups require the actor's own tenant (or none); otherwise 404 | `security.test.ts` |
| **An earlier hook's answer (maintenance mode, an IP block) replaced** | The handler steps aside when a response is already set | `security.test.ts` |
| **Tenant admin changes app-wide settings** | App groups are read-only in a tenant request | `security.test.ts` |
| **Mass assignment of undeclared keys** | Every key of a patch must be declared (`unknown_setting`); unknown body members are refused (`unknown_parameter`); the stored payload is rebuilt from declared keys only | `security.test.ts`, `values.test.ts` |
| **Prototype pollution through JSON** | Bodies are parsed, then every object key at any depth is checked: `__proto__`, `constructor` and `prototype` are refused (`forbidden_key`); values are copied into null-prototype objects; stored payloads go through the same reader | `security.test.ts` (literal `__proto__` keys, nested, inside lists and `s.custom` objects), property test |
| **A secret leaks in a read, a problem detail, a log or the cache** | Reads show `{ set }` only; issues never carry values (`params` hold limits only); logs carry group and key names only; the cache holds ciphertext; decryption purpose binds owner and key | `security.test.ts` "secrets" (every response and every log line scanned for the plaintext) |
| **Ciphertext swap** (copying an encrypted value to another owner or key) | AES-GCM additional data = scope + owner + group + key | `secrets.test.ts` |
| **Oversized or hostile payload** | `Content-Length` and a streaming cap (413) before parsing; depth cap; per-field limits (strings default max 1,000, lists max 100 items, `s.custom` JSON max 16 KiB); stored payload max 64 KiB | `security.test.ts` "payload" |
| **Enumeration** | Unknown, invisible and out-of-context groups all answer the same 404 | `security.test.ts` |
| **Cross-site request forgery** | The framework's early CSRF check covers hook-answered paths | `http.test.ts` with a real `Application` |
| **A broken permission store, database or cache** | A throwing `PermissionProvider` → 500, never "allowed"; database errors → 500 with the error name logged, never the message (it can quote values); a failing cache is bypassed | `handler.test.ts` |

### Known limits

- **Stale reads after a write in another process** when the cache store is per process (`memory`): other processes keep the old row up to `cacheTtl`. Use a shared store (`database`, `file` on one host, `@strutvane/redis`) in multi-process deployments, or `cacheTtl: 0`. A read that started before a write can still put the old row back after the write's own put, for up to one TTL (the cache store has no compare-and-set); the revision check makes the next write still safe (409, not a lost update). Security-relevant reads (a revoked key, an MFA switch) should pass `{ fresh: true }`.
- **No history**: a write replaces the value; the previous one is not kept (an audit event is a later version, through `@strutvane/activity-log` or the framework audit sink).
- **Tenants on their own database** (`TenantContext.strategy` other than `shared`): tenant groups are absent over HTTP in 0.1 (404) rather than stored in the app's database. Server code calling the service for such a tenant still writes to the default connection: the service sees only the tenant id (framework gap 9).
- **MySQL**: the migration's columns use the database's default collation (the schema builder can't set one), which ignores case: user ids differing only in case would share a row. `createSettingsTables` uses `utf8mb4_bin`. The framework's MySQL driver is not usable yet, so this is untested.

### Framework gaps (found while building 0.1)

1. **No public way for an add-on to run its own tenant-pinned SQL** without `unsafeRaw()`: `markScoped` is internal, so every statement on `tenant_settings` reports an "unsafe" `onUnsafeTenancy` event although it pins the tenant. A public `scopedRaw(table, fragment)` that verifies the pin (or a builder for add-on tables without `TableRegistry` augmentation) would remove the noise.
2. **The ORM builder can't be used on a package's own table** without augmenting the app's `TableRegistry` (which would clash with the app's generated types for the same table), and it has no conditional update (`UPDATE … WHERE revision = ?`) for optimistic locking.
3. **The installer can't ask whether tenancy is on**: it reads `config/tenancy.ts` as text (the skeleton's plain-data form). An `InstallContext.app` view (tenancy, dialect) would make migrations that depend on it reliable.
4. **No safe JSON reader is exported** (`parseJsonSafely` exists in `security/safe-json.ts` but is internal); the package carries its own.
5. **No devkit helpers for the two installer text patches** (`bootstrap/providers.ts`, `config/index.ts`); copied from dashboards (and charts).
6. **No shared (cross-process) rate limiter** for hook-served endpoints; the limit is per process (same as dashboards gap 5/11).
7. **No string-ability gate** in the policy registry (Laravel's `Gate::define('settings.update', …)`): add-ons that guard non-model actions can only use the `PermissionProvider`.
8. **No manifest contribution point** (same as dashboards gap 6): the UI learns about settings groups from `GET {base}`.
9. **The tenant's isolation strategy is not in the async context**: `currentTenant()` gives the id only, so the service can't refuse (or route) a `database`-strategy tenant on its own; only the HTTP layer sees `TenantContext.strategy`.
10. **The schema builder can't set a column collation** (MySQL case-insensitive keys, see Known limits).

## Compatibility & migration

New package; nothing to migrate. Peer `@strutvane/framework ^0.4.0`. The wire format carries `version: 1`. The stored payload carries `v: 1`.

## Alternatives

- **One key/value row per setting** (`key`, `value` string): rejected: no types, and a group read becomes N rows and N cache entries; a group is the unit people edit and the unit a screen shows.
- **One table with a nullable tenant column for every scope**: rejected: with tenancy on, the framework requires a table to be either tenant-scoped (where an app row has no tenant) or global (where tenant rows lose RLS).
- **A whole-group Standard Schema** instead of fields: rejected for 0.1 (see Definition); `s.custom()` keeps other schema libraries usable per field.
- **Returning secrets masked (`sk_live_…1234`)**: rejected: a suffix is still part of the secret and helps guessing; `{ set }` is enough for a screen.

## Later (not in 0.1)

Generated screens (RFC-0016), per-tenant overrides of app groups (a tenant value falling back to the app value), admin access to another user's or tenant's settings with an audit event, change events (`settings.updated` through the outbox) and an activity-log entry, settings in the manifest, typed facades (`await billing.get()` from the current request context), import/export of a group.

## Open questions

1. Should the permission check also consult a class policy registered for a `Settings` target (`PolicyRegistry.allows({ name: 'Settings' }, 'update', user)`), for apps that prefer code rules over role maps?
2. Should user groups be per tenant when tenancy is on (a user's preferences differing per workspace)? 0.1: per user, across tenants.
3. Should app groups have an opt-in "tenants may override" mode now, or wait for demand?
4. Table names: `settings` and `tenant_settings` follow Laravel/spatie, but collide with an app that already has a `settings` table. Make them configurable in the installer? **Answered** (hub RFC-0018 §15, the lead): fixed names; the installer refuses, writing nothing, when the app already declares either table (`src/install/clash.ts`).

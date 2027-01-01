# @strutvane/settings

Typed, database-backed settings for [Strutvane](https://github.com/vishwajit-vm/strutvane) apps, in the spirit of [spatie/laravel-settings](https://github.com/spatie/laravel-settings): declare a group of settings once, with types and defaults, and read or change it for the whole app, for each tenant or for each user. Values are validated on every write, cached, and fields marked secret are encrypted with your `APP_KEY` and never sent over HTTP.

> **Status:** 0.1 in development (`feat/settings-0.1`), not on npm yet. Design: [RFC.md](./RFC.md).

| | |
|---|---|
| Package | `@strutvane/settings` |
| Needs | `@strutvane/framework` `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0` (peer), Node 24.3+ |
| Docs | https://strutvane-docs.vercel.app/ |
| License | MIT © Vishwajit Mall |

## Install

```bash
npm install @strutvane/settings
node strut install:settings
node strut migrate
```

The installer writes `config/settings.ts`, a migration, an example group (`app/settings/general.ts`), `app/settings/index.ts` and `app/providers/settings.provider.ts`, registers the provider, and adds `SETTINGS_CACHE_TTL` to `.env` and `.env.example`. When `config/tenancy.ts` says `enabled: true` (or `"enabled": true`, as `npm create strutvane --teams` writes it; comments are ignored), the migration also creates the `tenant_settings` table (the installer answer `tenancy`, true or false, overrides the detection). The installer refuses, changing nothing, when `config/tenancy.ts` sets tenancy in code it can't read (answer `--tenancy` or `--no-tenancy`), and when the migration already exists but doesn't match the app's tenancy (it prints the exact fix, for a migration that has run and one that hasn't). Running it twice changes nothing; `node strut remove settings` reverses the edits and keeps your files and data.

The table names `settings` and `tenant_settings` are fixed. If your app already declares a table with either name (a migration that creates, alters or renames it, a `Model('settings')`, or a `CREATE TABLE` in `database/migrations/` or `app/models/`), the installer refuses and changes nothing: it never shares or overwrites your table. Rename yours first (for example `schema.rename('settings', 'app_settings')` in a new migration, and the new name in its model), run `node strut migrate`, then install again. A column called `settings` doesn't count.

## Declare a group

```ts
// app/settings/billing.ts
import { defineSettings, s } from '@strutvane/settings'

export const billing = defineSettings('billing', {
  scope: 'tenant',            // 'app' | 'tenant' | 'user'
  label: 'Billing',
  fields: {
    currency: s.enum(['USD', 'EUR', 'INR']).default('USD'),
    invoicePrefix: s.string({ max: 10 }).default('INV-').label('Invoice prefix'),
    dueDays: s.integer({ min: 0, max: 365 }).default(30).help('Days after the invoice date.'),
    reminderDays: s.list(s.integer({ min: 1, max: 60 }), { max: 5, unique: true }).default([7]),
    stripeKey: s.string({ max: 200 }).nullable().secret(),
  },
})
```

List it in `app/settings/index.ts`. Every field needs a default (`.nullable()` defaults to `null`): a field without one does not compile.

| Builder | Value | Options |
|---|---|---|
| `s.string()` | `string` | `min`, `max` (default 1,000), `pattern` |
| `s.integer()`, `s.number()` | `number` | `min`, `max` |
| `s.boolean()` | `boolean` | |
| `s.enum([...])` | one of the values | |
| `s.list(field)` | an array of the field's values | `min`, `max` (default 100), `unique` |
| `s.custom(schema)` | any JSON value a [Standard Schema](https://standardschema.dev) (Zod, Valibot, ArkType…) accepts | `maxBytes` (default 16 KiB) |

Modifiers: `.default(value)`, `.nullable()`, `.secret()`, `.label(text)`, `.help(text)`.

## Read and write in code

```ts
import { SettingsToken } from '@strutvane/settings'

const settings = app.make(SettingsToken)

const { currency, stripeKey } = await settings.get(billing)            // the active tenant
await settings.set(billing, { currency: 'EUR' }, { tenant: tenantId }) // a partial patch
await settings.set(preferences, { theme: 'dark' }, { user: user.id })
await settings.forget(preferences, { user: user.id })                  // back to the defaults
```

- Types come from the declaration: `currency` is `'USD' | 'EUR' | 'INR'`, and `set()` refuses undeclared keys at compile time and at run time.
- A tenant group uses `{ tenant }` or the active tenant (every request with a tenant runs inside one); without a tenant it throws, it never reads "all tenants". A user group needs `{ user }`.
- An invalid patch throws the framework's `ValidationError` (422) with every issue; nothing is stored. Concurrent writes never overwrite each other silently: pass `{ revision }` as the fourth argument for optimistic locking (409 `stale_record`).
- Server code reads secrets in clear. Only the HTTP API hides them.
- Inside a request for tenant A, `{ tenant: B }` throws: crossing tenants is explicit, by calling inside `runWithTenant(B, …)`.
- A read that must see the very latest write (a revoked key, a security switch) can skip the cache: `settings.get(group, owner, { fresh: true })`.

## The HTTP API

Served from the `http.onRequest` hook under `/api/_settings` (change it with `path` in `config/settings.ts`):

| Request | Answer |
|---|---|
| `GET /api/_settings` | the groups you may view here: `{ version, groups: [{ name, label, description, scope, editable }] }` |
| `GET /api/_settings/billing` | `{ version, group, scope, label, editable, revision, updatedAt, values, secrets: { stripeKey: { set: true } }, fields: [...] }` |
| `PATCH /api/_settings/billing` | body `{ "values": { "currency": "EUR" }, "revision": 3 }`; answers like `GET` |

Access is denied by default:

- no signed-in actor → 401;
- `settings_<group>.view` (through your `PermissionProvider`, for example `@strutvane/auth` roles) to see a group; without it, the group answers 404 like one that doesn't exist;
- `settings_<group>.update` to change it (403 otherwise);
- the owner always comes from the request: the resolved tenant for tenant groups, the signed-in user for user groups. No URL, query or body member can name another tenant or user, and an actor bound to one tenant never sees another tenant's group;
- tenant groups are absent for tenants isolated on their own database (`strategy: 'database'`) in 0.1, rather than stored in the app's database;
- app-wide groups are read-only inside a tenant request, so a tenant's admin can't change what every tenant sees;
- `http: false` on a group keeps it out of the API entirely.

Grant permissions per group in your role map, for example `settings_preferences.*` to every user and `settings_billing.*` to tenant owners. Permission names are two-part `<resource>.<action>` (the shape role maps accept); change them per group with `permissions: { view, update }`, but give every group its own names, or one grant opens them all.

Secrets are never returned: a read shows `{ "set": true }` or `{ "set": false }`. Send a string to set one and `null` to clear it.

Errors are RFC 9457 problems with stable codes (`not_found`, `forbidden`, `unauthenticated`, `validation_failed`, `method_not_allowed`, `unsupported_media_type`, `payload_too_large`, `stale_record`, `rate_limited`, `internal_error`). Validation issues point at `values.<key>` and carry codes such as `unknown_setting`, `forbidden_key`, `too_long`, `not_in_list`; messages come from the `settings.*` catalog (pass `messages` to `createSettingsProvider` to translate them).

## Config

`config/settings.ts` (unknown keys fail the boot):

| Key | Default | |
|---|---|---|
| `http` | `true` | serve the API |
| `path` | `/api/_settings` | its last segment must start with `_` |
| `cacheTtl` | `60` (`SETTINGS_CACHE_TTL`) | seconds; `0` turns the cache off |
| `cacheStore` | the default store | a store from `config/cache.ts` |
| `rateLimit` | `120` | API requests per actor per minute, or `false` |
| `maxBodyBytes` | `65536` | largest `PATCH` body |

## How it is stored and kept safe

- `settings` holds app and user rows; `tenant_settings` holds tenant rows and, on PostgreSQL, has the RESTRICTIVE row-level security policy of ADR-0007, so a statement can only ever see the active tenant's rows. On SQLite and MySQL, isolation is the tenant condition every statement carries.
- Only keys someone changed are stored, so changing a default in code reaches everyone who never changed that setting.
- Secrets are AES-256-GCM encrypted with keys derived from `APP_KEY` (rotation via `APP_PREVIOUS_KEYS`), each bound to its scope, owner, group and key, so a ciphertext copied elsewhere does not decrypt. The cache holds ciphertext only.
- JSON bodies are checked before use: `__proto__`, `constructor` and `prototype` keys are refused at any depth, nesting is capped at 32 levels, bodies at `maxBodyBytes`, stored payloads at 64 KiB.
- The framework's CSRF check covers the API (cookie-authenticated `PATCH` needs the token); the package rate-limits itself because route middleware doesn't run for hook-served paths.
- Writes put the new row into the cache after the commit (write-through). With several processes, use a shared cache store (`database`, `@strutvane/redis`), or `cacheTtl: 0`: a per-process memory cache can serve another process's old values until it expires.
- With tenancy on, every statement on `tenant_settings` goes through the framework's `unsafeRaw()` (the statements pin the tenant themselves; the framework has no public way for a package to say so yet), so an `onUnsafeTenancy` audit hook sees one event per uncached tenant read or write, with the reason `settings: statement pinned to the active tenant`.

## Development

```bash
npm ci
npm run ci   # Biome, tsc, Vitest with coverage (SQLite and PGlite in process), tsdown
```

See [CLAUDE.md](./CLAUDE.md), [NEXT.md](./NEXT.md) and [RELEASE-READINESS.md](./RELEASE-READINESS.md).

## Author

Strutvane is created and maintained by **Vishwajit Mall** — [@vishwajitvm](https://github.com/vishwajitvm) · vishwajitmall50@gmail.com

Trademarks: see [TRADEMARKS.md](TRADEMARKS.md).

## License

[MIT](LICENSE) © Vishwajit Mall. Strutvane™ is a trademark of Vishwajit Mall; see [TRADEMARKS.md](./TRADEMARKS.md).

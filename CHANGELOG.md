# @strutvane/settings

## 0.1.0

### Minor Changes

- b85a07a: First release of `@strutvane/settings` for `@strutvane/framework` 0.4: typed settings groups declared with `defineSettings(name, { scope, fields })` and the `s.*` field builders, for the whole app, each tenant or each user. Values are stored as JSON (only the keys someone changed) in `settings` and, with tenancy on, `tenant_settings` (row-level security on PostgreSQL), validated on every write with undeclared keys refused, written with optimistic revisions, and cached with invalidation. Fields marked `.secret()` are encrypted with the app's keyring, bound to their owner and key, and never returned over HTTP. The JSON API (`GET /api/_settings`, `GET`/`PATCH /api/_settings/{group}`) is deny-by-default behind `settings_<group>.view` / `settings_<group>.update` permissions. `node strut install:settings` writes the config, the migration, an example group and the provider, and refuses, changing nothing, when the app already declares a `settings` or `tenant_settings` table (the names are fixed).

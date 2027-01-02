# @strutvane/settings

## 0.1.4

### Patch Changes

- 48ce72f: Accepts @strutvane/framework 0.8: the peer range and `strutvane.compat` add `^0.8.0` (now `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0 || ^0.8.0`), so the package installs next to framework 0.8.0 and the 0.8 CLI loads it. The lower bound is unchanged.

## 0.1.3

### Patch Changes

- 882567e: Accepts @strutvane/framework 0.7: the peer range and `strutvane.compat` become `^0.4.0 || ^0.5.0 || ^0.6.0 || ^0.7.0`, so the package installs next to framework 0.7.0 and the 0.7 CLI loads it. The lower bound is unchanged.

## 0.1.2

### Patch Changes

- 59bfa81: Accepts `@strutvane/framework` 0.6. The peer range and `strutvane.compat` are now `^0.4.0 || ^0.5.0 || ^0.6.0`, so the package installs next to framework 0.6 and the 0.6 CLI loads it (the CLI refuses a package whose compat range does not accept its version). No code change: framework 0.5 keeps working as before.

## 0.1.1

### Patch Changes

- 14ed87a: Fix tenancy detection in teams apps made by `npm create strutvane --teams` (acceptance A-15, A-16). Their `config/tenancy.ts` is written as JSON (`"enabled": true`), which the installer read as "tenancy off": it printed "Tenancy is off, so no tenant_settings table was added", and installing again with `--tenancy` kept that migration. The installer now reads quoted and bare keys (comments ignored), refuses when the file sets tenancy in code it can't read (answer `--tenancy` or `--no-tenancy`), and, when installing again over a migration that doesn't match the app's tenancy, stops before changing anything with the exact fix.

## 0.1.0

### Minor Changes

- b85a07a: First release of `@strutvane/settings` for `@strutvane/framework` 0.4: typed settings groups declared with `defineSettings(name, { scope, fields })` and the `s.*` field builders, for the whole app, each tenant or each user. Values are stored as JSON (only the keys someone changed) in `settings` and, with tenancy on, `tenant_settings` (row-level security on PostgreSQL), validated on every write with undeclared keys refused, written with optimistic revisions, and cached with invalidation. Fields marked `.secret()` are encrypted with the app's keyring, bound to their owner and key, and never returned over HTTP. The JSON API (`GET /api/_settings`, `GET`/`PATCH /api/_settings/{group}`) is deny-by-default behind `settings_<group>.view` / `settings_<group>.update` permissions. `node strut install:settings` writes the config, the migration, an example group and the provider, and refuses, changing nothing, when the app already declares a `settings` or `tenant_settings` table (the names are fixed).

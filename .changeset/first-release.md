---
"@strutvane/settings": minor
---

First release of `@strutvane/settings` for `@strutvane/framework` 0.4: typed settings groups declared with `defineSettings(name, { scope, schema, defaults, secrets })` for the app, each tenant or each user, stored as JSON in one `strutvane_settings` table, validated on every write (undeclared keys refused), cached with invalidation on write, secrets encrypted with the app's keyring and never returned by reads, and an HTTP API (`GET`/`PATCH /api/_settings/{scope}/{group}`) behind deny-by-default `settings.<group>.view` / `settings.<group>.update` permissions. `node strut install:settings` writes the config, the migration, the provider and an example group.

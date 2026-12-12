# CLAUDE.md: Strutvane Settings (`@strutvane/settings`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Typed, database-backed settings for Strutvane apps (spatie/laravel-settings): `defineSettings()` groups scoped to the app, a tenant or a user, validated on write, cached, with secret keys encrypted by the framework keyring and never returned over HTTP. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0`) through its public subpaths, never on another add-on. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/settings-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` (library profile).

## Code map

| Path | What |
|---|---|
| `src/fields.ts` | `s.*` field builders (each a Standard Schema); checks never echo values |
| `src/define.ts` | `defineSettings()`, group types (`SettingsValues`, `SettingsPatch`), definition checks |
| `src/json.ts` | The one JSON reader: null-prototype objects, forbidden keys, depth, NUL |
| `src/values.ts` | Payload format, patch checks, merge, read resolution (fallbacks logged by key name) |
| `src/secrets.ts` | Secret codec over the framework `Encrypter`, purpose bound to scope/owner/group/key |
| `src/store/*` | `settings` (global) and `tenant_settings` (tenant, RLS) tables; optimistic SQL store |
| `src/cache.ts` | Cache of stored rows (ciphertext only), tenant views, hashed keys |
| `src/manager.ts` | `SettingsManager` (`get`/`set`/`forget`/`snapshot`/`write`), owners, retries |
| `src/http/*` | Hook-served JSON API, body cap, rate limit, RFC 9457 problems |
| `src/config.ts`, `src/provider.ts`, `src/tokens.ts` | `config/settings.ts`, the provider, `SettingsToken` / `SettingsGroupsToken` |
| `src/installer.ts`, `src/install/*` | `node strut install:settings`, templates, text patches |

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite (real PostgreSQL in WebAssembly, for RLS) run in process.

## Gotchas

- Statements on `tenant_settings` must run inside `runWithTenant` and through `unsafeRaw` (the framework refuses hand-written SQL on tenant tables otherwise); DDL runs in `runWithoutTenant`.
- Objects built from client keys must have a null prototype (`fieldErrors` once crashed on a `toString` key).
- On PGlite, tests switch to a non-owner, non-superuser role (`app_rw`) so RLS really applies.
- Never let a value (and so a secret) into an issue's params or message: limits and names only.

## Boundaries (non-negotiable)

- Connections used: container tokens (`PermissionProviderToken`, `EncrypterToken`, `CacheManagerToken`, `DatabaseConnectionToken`, `LoggerToken`, `HooksToken`; provides `SettingsToken`, reads `SettingsGroupsToken`), hook `http.onRequest` (`settings.serve`), installer, HTTP.
- Never log a settings value or a decrypted secret; never put a decrypted secret in the cache.

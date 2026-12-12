# CLAUDE.md: Strutvane Settings (`@strutvane/settings`)

Project memory for Claude Code in this repository. Keep it short, accurate and current.

## Ecosystem memory (shared by every Strutvane repo)

@.claude/ECOSYSTEM.md

## What this repo is

Typed, database-backed settings for Strutvane apps (spatie/laravel-settings): `defineSettings()` groups scoped to the app, a tenant or a user, validated on write, cached, with secret keys encrypted by the framework keyring and never returned over HTTP. An **add-on**: depends only on `@strutvane/framework` (peer + dev, `^0.4.0`) through its public subpaths, never on another add-on. Design: `RFC.md` (to be ported to the hub).

## Status

- 0.1 in development on `feat/settings-0.1` (version `0.0.0` + a minor changeset → `0.1.0`). Not on npm. See `NEXT.md` and `RELEASE-READINESS.md`.
- Not yet a target in strutvane-tooling's `manifest.json`: the synced files were copied verbatim from tooling `origin/main` (library profile).

## Commands

- `npm run ci`: Biome → tsc → Vitest with coverage (90/90/85/90) → tsdown. No Docker: SQLite (`node:sqlite`) and PGlite (real PostgreSQL in WebAssembly, for RLS) run in process.

## Boundaries (non-negotiable)

- Connections used: container tokens (`PermissionProviderToken`, `EncrypterToken`, `CacheManagerToken`, `LoggerToken`, `HooksToken`; provides `SettingsToken`), hook `http.onRequest` (`settings.serve`), installer, HTTP.
- Never log a settings value or a decrypted secret; never put a decrypted secret in the cache.

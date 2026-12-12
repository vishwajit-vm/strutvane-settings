# NEXT: feat/settings-0.1

Branch progress for `@strutvane/settings` 0.1. Update in the same commit as the work.

## Done (2026-12-13)
- Scaffold: synced library files from tooling `origin/main` `canonical/` (library profile), package.json, changeset, CHANGELOG heading.
- RFC.md: design, threat model, framework gaps, open questions.
- Code: field builders (`s.*`), `defineSettings`, JSON reader, payloads, secret codec (framework `Encrypter`, purpose-bound), SQL store (`settings` global + `tenant_settings` with RLS), cache (write-through, tenant views), `SettingsManager`, hook-served HTTP API, provider, config, installer (config, migration, example group, provider).
- Tests on SQLite and PGlite (RLS with a non-owner role; the installer's migration replayed and applied by the framework's own sandbox and migrator), HTTP through a real `Application` (CSRF included), attack-style tests, fast-check fuzz of the JSON reader, type-level tests.
- Gate 3x green at 8ba4aa8 (222 tests each).
- Security review (security-reviewer agent): 0 critical, 0 high; mediums and lows fixed with regression tests (see the commit "fix: security review findings").

## Next
- Gate 3x on the review-fix commit (recorded in the commit after it).
- Coordinator: port RFC.md to the hub (`docs/rfcs/`, number), docs/17 rows (`SettingsToken`, `SettingsGroupsToken`, `http.onRequest` → `settings.serve`), a tooling `manifest.json` target, npm trusted publisher + `RELEASE_ENABLED` before any merge.
- Open questions in RFC.md (policy-registry gate, per-tenant user preferences, tenant overrides of app groups, table names).
- Later: RFC-0016 screen registration (RFC.md "Generated settings screens").

## How to verify
- `npm ci && npm run ci` (no Docker; SQLite and PGlite in process).

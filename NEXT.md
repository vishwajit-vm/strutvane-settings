# NEXT: feat/settings-0.1

Branch progress for `@strutvane/settings` 0.1. Update in the same commit as the work.

## Done (2026-12-13)
- Scaffold: synced library files from tooling `origin/main` `canonical/` (library profile), package.json, changeset, CHANGELOG heading.
- RFC.md: design, threat model, framework gaps, open questions.
- Code: field builders (`s.*`), `defineSettings`, JSON reader, payloads, secret codec (framework `Encrypter`, purpose-bound), SQL store (`settings` global + `tenant_settings` with RLS), cache (write-through, tenant views), `SettingsManager`, hook-served HTTP API, provider, config, installer (config, migration, example group, provider).
- Tests on SQLite and PGlite (RLS with a non-owner role; the installer's migration replayed and applied by the framework's own sandbox and migrator), HTTP through a real `Application` (CSRF included), attack-style tests, fast-check fuzz of the JSON reader, type-level tests.
- Gate 3x green at 8ba4aa8 (222 tests each).
- Security review (security-reviewer agent): 0 critical, 0 high; mediums and lows fixed with regression tests (see the commit "fix: security review findings").
- After the fixes: `npm ci` + gate 3x green at 04c9485 (240 tests each; coverage 97.7 / 93.87 / 97.43 / 98.31; build OK); check-code-rules, check-deps, check-package OK; `npm audit --omit=dev` 0 vulnerabilities. *(agent-reported until the coordinator re-runs it)*
- Known limits left by design (RFC.md "Known limits" and "Framework gaps"): stale-read race in the cache (use `{ fresh: true }` for security reads), service-level writes for `database`-strategy tenants, MySQL collation in the migration, one `onUnsafeTenancy` event per tenant statement.

## Next
- Held: the lead accepts RFC-0018 (hub#49) and sets up the npm trusted publisher; then merge the PR, then set `RELEASE_ENABLED`, then the version PR (HANDOFF lesson: never the variable before the feature merge, or `0.0.0` is staged; never `changeset version` on this branch).
- Coordinator: docs/17 rows (`SettingsToken`, `SettingsGroupsToken`, `http.onRequest` → `settings.serve`).
- Open questions in RFC.md (policy-registry gate, per-tenant user preferences, tenant overrides of app groups, table names).
- Later: RFC-0016 screen registration (RFC.md "Generated settings screens").

## Framework 0.5.8 update (2026-12-23)
- devDependency `@strutvane/framework` 0.4.2 → 0.5.8 (npm `latest`); peer range, `strutvane.framework` and `strutvane.compat` widened to `^0.4.0 || ^0.5.0`. No source change was needed: no type error, no test failure and no deprecation warning in the gate log. `^0.4.0` is kept because the code uses no 0.5-only API (it was gated on 0.4.2 at 04c9485); it is not re-gated against 0.4.x on this branch.
- `vitest.config.ts` `testTimeout` 30 s → 60 s (same as `hookTimeout`), done before the gate: activity-log's first PGlite RLS test timed out at 30 s tonight while other gates shared the CPU, and this package boots PGlite inside tests the same way. A load allowance, not a behaviour change.
- Lockfile: only the framework entry moved; every `resolved` URL is `https://registry.npmjs.org/`. `npm audit --omit=dev --audit-level=high`: 0 vulnerabilities.
- Synced files: `sync.mjs --check` against tooling `origin/main` c7c8497 reports no drift; tooling's `manifest.json` now has a `settings` target. `CHANGELOG.md` present; the pending first-release changeset is kept.
- RFC.md framework gaps re-checked on 0.5.8: none is closed by a like-for-like swap.
  - gap 8 (no manifest contribution point): 0.5.0 adds the screen registry (RFC-0016, `ScreenRegistryToken`), but its screen types are `table-timeline` and `widget-grid`, not a settings form, so generated settings screens still need their own design (RFC.md "Generated settings screens").
  - gaps 1, 2, 4, 9, 10: no new seam in 0.5.x (`markScoped`/a scoped raw helper and `parseJsonSafely` are still internal, no conditional update, no tenant strategy in the async context, no column collation).
  - gaps 3, 5, 6, 7: unchanged.
- Gate after the change (`npm ci`, then `npm run ci` 3x in a row, Windows, machine shared with other gates): 240/240 tests each run; coverage statements 97.7, branches 93.87, functions 97.43, lines 98.31; build OK; durations 169 s, 130 s, 129 s. *(agent-reported until the coordinator re-runs it)*

## How to verify
- `npm ci && npm run ci` (no Docker; SQLite and PGlite in process).

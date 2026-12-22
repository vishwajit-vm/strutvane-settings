/**
 * The migration the installer writes, replayed by the framework's own sandbox and applied with its
 * own migrator on real engines: the tables, indexes and (on PostgreSQL) the RESTRICTIVE, forced
 * row-level security apps really get. Then the settings service runs on that schema as a plain role.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import {
  Connection,
  pgliteDriver,
  replayInSandbox,
  runMigrations,
  runWithoutTenant,
  sqliteDriver,
} from '@strutvane/framework/database'
import { afterAll, describe, expect, test } from 'vitest'
import { migrationTemplate } from '../src/install/stubs.ts'
import { SettingsManager } from '../src/manager.ts'
import { SettingsStore } from '../src/store/store.ts'
import { createSettingsTables, TENANT_TABLE } from '../src/store/tables.ts'
import { billing, encrypter, general, TENANT_A, TENANT_B, tenancyOn } from './support/fixture.ts'

tenancyOn()

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
})

async function replay(column: string | undefined) {
  const root = mkdtempSync(join(tmpdir(), 'settings-migration-'))
  dirs.push(root)
  const dir = join(root, 'database', 'migrations')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '2026_12_13_000000_create_settings_tables.ts'), migrationTemplate(column))
  return replayInSandbox(dir, { timeoutMs: 30_000 })
}

describe('the installer migration, applied by the framework', () => {
  test('PostgreSQL: tables, unique indexes and ADR-0007 row-level security', async () => {
    const pg = new PGlite()
    const connection = new Connection(pgliteDriver(pg))
    try {
      const replayed = await replay('tenant_id')
      expect(
        replayed.state.tables.map((t) => [t.name, t.global ?? false, t.internal ?? false]),
      ).toEqual([
        ['settings', true, true],
        [TENANT_TABLE, false, true],
      ])
      await runWithoutTenant('test: migrate', () => runMigrations(connection, replayed))
      const rls = await pg.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        `SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = '${TENANT_TABLE}'`,
      )
      expect(rls.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true })
      const policies = await pg.query<{ permissive: string; qual: string; with_check: string }>(
        `SELECT permissive, qual, with_check FROM pg_policies WHERE tablename = '${TENANT_TABLE}' AND permissive = 'RESTRICTIVE'`,
      )
      expect(policies.rows).toHaveLength(1)
      expect(policies.rows[0]?.qual).toContain("current_setting('app.tenant_id'")
      expect(policies.rows[0]?.with_check).toContain("current_setting('app.tenant_id'")
      const indexes = await pg.query<{ indexdef: string }>(
        `SELECT indexdef FROM pg_indexes WHERE indexname IN ('settings_scope_owner_id_group_name_unique', 'tenant_settings_tenant_id_group_name_unique')`,
      )
      expect(indexes.rows.map((r) => r.indexdef)).toEqual([
        expect.stringContaining(
          'UNIQUE INDEX settings_scope_owner_id_group_name_unique ON public.settings USING btree (scope, owner_id, group_name)',
        ),
        expect.stringContaining('(tenant_id, group_name)'),
      ])
      // The service, as a role that is neither owner, superuser nor BYPASSRLS.
      await pg.exec(`
        CREATE ROLE runtime NOSUPERUSER NOBYPASSRLS NOINHERIT;
        GRANT USAGE ON SCHEMA public TO runtime;
        GRANT SELECT, INSERT, UPDATE, DELETE ON settings, ${TENANT_TABLE} TO runtime;
        SET ROLE runtime;
      `)
      const manager = new SettingsManager({
        store: new SettingsStore({ connection: () => connection, tenantColumn: 'tenant_id' }),
        encrypter: encrypter(),
        connection: () => connection,
        tenancy: true,
      })
      await manager.set(billing, { currency: 'EUR' }, { tenant: TENANT_A })
      await manager.set(general, { siteName: 'Migrated' })
      expect((await manager.get(billing, { tenant: TENANT_A })).currency).toBe('EUR')
      expect((await manager.get(billing, { tenant: TENANT_B })).currency).toBe('USD')
      expect((await manager.get(general)).siteName).toBe('Migrated')
    } finally {
      await connection.close()
    }
  })

  test('SQLite without tenancy: only the settings table', async () => {
    const root = mkdtempSync(join(tmpdir(), 'settings-sqlite-'))
    dirs.push(root)
    const connection = new Connection(sqliteDriver(join(root, 'db.sqlite')))
    try {
      const replayed = await replay(undefined)
      expect(replayed.state.tables.map((t) => t.name)).toEqual(['settings'])
      await runWithoutTenant('test: migrate', () => runMigrations(connection, replayed))
      const manager = new SettingsManager({
        store: new SettingsStore({ connection: () => connection, tenantColumn: undefined }),
        encrypter: encrypter(),
        connection: () => connection,
        tenancy: false,
      })
      await manager.set(general, { itemsPerPage: 50 })
      expect((await manager.get(general)).itemsPerPage).toBe(50)
    } finally {
      await connection.close()
    }
  })
})

test('createSettingsTables repairs a tenant table left without its policies', async () => {
  const pg = new PGlite()
  const connection = new Connection(pgliteDriver(pg))
  try {
    await createSettingsTables(connection, { tenantColumn: 'tenant_id' })
    await pg.exec(
      `DROP POLICY tenant_isolation ON ${TENANT_TABLE}; ALTER TABLE ${TENANT_TABLE} NO FORCE ROW LEVEL SECURITY;`,
    )
    await createSettingsTables(connection, { tenantColumn: 'tenant_id' })
    const rls = await pg.query<{ relforcerowsecurity: boolean }>(
      `SELECT relforcerowsecurity FROM pg_class WHERE relname = '${TENANT_TABLE}'`,
    )
    expect(rls.rows[0]?.relforcerowsecurity).toBe(true)
    const policies = await pg.query(
      `SELECT policyname FROM pg_policies WHERE tablename = '${TENANT_TABLE}' ORDER BY policyname`,
    )
    expect(policies.rows).toEqual([
      { policyname: 'tenant_access' },
      { policyname: 'tenant_isolation' },
    ])
  } finally {
    await connection.close()
  }
})

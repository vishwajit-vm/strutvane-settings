/**
 * The two internal tables, created directly (tests, scripts). Apps get the same tables from the
 * migration the installer writes (`src/install/stubs.ts`), through the schema builder, so
 * `migrate`, rollbacks and drift checks treat them like any other table.
 *
 * Why two tables: with tenancy on, the framework classifies every table as tenant-scoped (it has
 * the tenant column, and on PostgreSQL the RESTRICTIVE row-level security policy of ADR-0007) or
 * global (shared, no tenant). App and user settings have no tenant; tenant settings must have
 * one. One table can't be both without weakening RLS.
 *
 * - `settings` (global): app rows (`scope = 'app'`, `owner_id = ''`) and user rows
 *   (`scope = 'user'`, `owner_id = <user id>`).
 * - `tenant_settings` (tenant-scoped): one row per tenant and group. Only created when tenancy
 *   is on.
 *
 * Times are epoch milliseconds (`BIGINT`), so every engine compares integers.
 *
 * @module
 */
import {
  type Connection,
  runWithoutTenant,
  type SqlFragment,
  sql,
} from '@strutvane/framework/database'

/** The table of app and user settings. */
export const GLOBAL_TABLE = 'settings'

/** The table of tenant settings. */
export const TENANT_TABLE = 'tenant_settings'

/** The longest owner id stored (user ids). */
export const MAX_OWNER_ID = 128

/** Options for {@link createSettingsTables}. */
export interface CreateTablesOptions {
  /** The app's tenant column when tenancy is on (`tenant_id`); omit for a single-tenant app. */
  readonly tenantColumn?: string
}

/**
 * The statements that turn on ADR-0007 row-level security for the tenant table (PostgreSQL): a
 * RESTRICTIVE policy with `USING` and `WITH CHECK`, `FORCE`, the tenant read with `NULLIF(…)`,
 * plus the permissive slot an auth package may replace. The same statements the framework's
 * migration writes for a `t.tenant()` table.
 *
 * @example
 * for (const statement of tenantRlsStatements('tenant_id')) await connection.run(statement)
 */
export function tenantRlsStatements(column: string): readonly SqlFragment[] {
  const table = sql.id(TENANT_TABLE)
  const tenant = sql.id(column)
  const current = sql`NULLIF(current_setting('app.tenant_id', true), '')::uuid`
  // ENABLE and FORCE are idempotent; each policy is dropped and created again, so a run that
  // stopped half-way (or a policy someone edited) always ends with exactly these two.
  return [
    sql`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`,
    sql`ALTER TABLE ${table} FORCE ROW LEVEL SECURITY`,
    sql`DROP POLICY IF EXISTS "tenant_isolation" ON ${table}`,
    sql`CREATE POLICY "tenant_isolation" ON ${table} AS RESTRICTIVE FOR ALL USING (${tenant} = ${current}) WITH CHECK (${tenant} = ${current})`,
    sql`DROP POLICY IF EXISTS "tenant_access" ON ${table}`,
    sql`CREATE POLICY "tenant_access" ON ${table} AS PERMISSIVE FOR ALL USING (true) WITH CHECK (true)`,
  ]
}

/**
 * Create the tables (and, on PostgreSQL, the tenant table's RLS policies) if they are missing, in
 * one transaction. Idempotent: the RLS statements run every time, so a table left without its
 * policies by an earlier failure gets them.
 *
 * For tests and scripts. Apps use the migration the installer writes. Run it as the migration
 * owner role, never as the app's runtime role (ADR-0007 rule 4: the runtime role must not own a
 * tenant table).
 *
 * @example
 * await createSettingsTables(connection, { tenantColumn: 'tenant_id' })
 */
export function createSettingsTables(
  connection: Connection,
  options: CreateTablesOptions = {},
): Promise<void> {
  // DDL names the tenant table but reads no tenant's rows: it runs as a migration does, outside
  // any tenant (the framework's raw-SQL guard would refuse it otherwise, and audits the reason).
  return runWithoutTenant('settings: create the settings tables', () =>
    connection.transaction(() => create(connection, options)),
  )
}

async function create(connection: Connection, options: CreateTablesOptions): Promise<void> {
  const dialect = connection.grammar.dialect
  const big = dialect === 'sqlite' ? sql`INTEGER` : sql`BIGINT`
  const mysql = dialect === 'mysql' || dialect === 'mariadb'
  const text = mysql ? sql`MEDIUMTEXT` : sql`TEXT`
  // MySQL's default collations ignore case and accents: 'Alice' would match 'alice'. Keys compare
  // byte for byte.
  const exact = mysql ? sql` COLLATE utf8mb4_bin` : sql``
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(GLOBAL_TABLE)} (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    scope VARCHAR(8)${exact} NOT NULL,
    owner_id VARCHAR(128)${exact} NOT NULL,
    group_name VARCHAR(48)${exact} NOT NULL,
    payload ${text} NOT NULL,
    revision INTEGER NOT NULL,
    updated_at ${big} NOT NULL
  )`)
  await createUnique(connection, GLOBAL_TABLE, `${GLOBAL_TABLE}_scope_owner_id_group_name_unique`, [
    'scope',
    'owner_id',
    'group_name',
  ])
  const column = options.tenantColumn
  if (column === undefined) return
  const tenantType = dialect === 'postgres' ? sql`UUID` : sql`VARCHAR(36)`
  await connection.run(sql`CREATE TABLE IF NOT EXISTS ${sql.id(TENANT_TABLE)} (
    id VARCHAR(36) NOT NULL PRIMARY KEY,
    ${sql.id(column)} ${tenantType} NOT NULL,
    group_name VARCHAR(48)${exact} NOT NULL,
    payload ${text} NOT NULL,
    revision INTEGER NOT NULL,
    updated_at ${big} NOT NULL
  )`)
  await createUnique(connection, TENANT_TABLE, `${TENANT_TABLE}_${column}_group_name_unique`, [
    column,
    'group_name',
  ])
  if (dialect === 'postgres')
    for (const statement of tenantRlsStatements(column)) await connection.run(statement)
}

async function createUnique(
  connection: Connection,
  table: string,
  name: string,
  columns: readonly string[],
): Promise<void> {
  const list = sql.join(
    columns.map((column) => sql.id(column)),
    ', ',
  )
  const dialect = connection.grammar.dialect
  if (dialect === 'mysql' || dialect === 'mariadb') {
    const existing = await connection.run(
      sql`SELECT COUNT(*) AS n FROM information_schema.statistics WHERE table_schema = DATABASE() AND table_name = ${table} AND index_name = ${name}`,
    )
    if (Number(existing.rows[0]?.['n'] ?? 0) > 0) return
    await connection.run(sql`CREATE UNIQUE INDEX ${sql.id(name)} ON ${sql.id(table)} (${list})`)
    return
  }
  await connection.run(
    sql`CREATE UNIQUE INDEX IF NOT EXISTS ${sql.id(name)} ON ${sql.id(table)} (${list})`,
  )
}

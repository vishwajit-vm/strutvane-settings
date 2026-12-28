/**
 * Where settings rows live: the app's database, tables `settings` (app and user rows) and
 * `tenant_settings` (tenant rows). Every statement is parameterised (the framework's `sql` tag).
 *
 * **Tenant rows** (ADR-0007):
 * - every statement pins `<tenant column> = <the tenant>` and every insert stamps it; the tenant
 *   comes from the caller's owner reference, which the manager takes from the request context or
 *   the active tenant, never from input;
 * - every statement runs inside `runWithTenant(tenant)` and passes `tenantId`, so PostgreSQL sets
 *   `app.tenant_id` transaction-locally and the RESTRICTIVE policy is the second lock;
 * - the framework refuses hand-written SQL naming a tenant table unless wrapped in `unsafeRaw()`
 *   (an add-on can't mark its own statements as checked). Each statement here pins the tenant
 *   itself, so it goes through `unsafeRaw` with a fixed reason, which the app's
 *   `onUnsafeTenancy` hook sees (RFC framework gap 1).
 *
 * **Writes** are optimistic: an update only lands `WHERE revision = <the revision read>`, and an
 * insert that meets the unique index reports a conflict instead of throwing, so the manager can
 * retry with a fresh read. No lost updates, no duplicate rows, no driver-specific error parsing.
 *
 * @module
 */
import { randomUUID } from 'node:crypto'
import {
  type Connection,
  runWithTenant,
  type SqlFragment,
  sql,
  unsafeRaw,
} from '@strutvane/framework/database'
import { GLOBAL_TABLE, TENANT_TABLE } from './tables.ts'

/** The reason the tenant statements give the framework's tenancy audit hook. */
export const TENANT_SQL_REASON = 'settings: statement pinned to the active tenant'

/** Whose values a statement reads or writes. */
export type OwnerRef =
  | { readonly scope: 'app' }
  | { readonly scope: 'tenant'; readonly tenant: string }
  | { readonly scope: 'user'; readonly user: string }

/** One stored row. */
export interface StoredRow {
  readonly payload: string
  readonly revision: number
  readonly updatedAt: number
}

/** What {@link SettingsStore} needs. */
export interface SettingsStoreOptions {
  /** The connection to use (resolved per call, so a test or a reconnect can swap it). */
  readonly connection: () => Connection
  /** The app's tenant column when tenancy is on; tenant rows are refused without one. */
  readonly tenantColumn: string | undefined
}

/**
 * Read and write settings rows.
 *
 * @example
 * const store = new SettingsStore({ connection: () => db, tenantColumn: 'tenant_id' })
 * await store.read({ scope: 'tenant', tenant }, 'billing')
 */
export class SettingsStore {
  readonly #options: SettingsStoreOptions

  constructor(options: SettingsStoreOptions) {
    this.#options = options
  }

  /** The stored row, or `undefined` when nothing was stored. */
  async read(owner: OwnerRef, group: string): Promise<StoredRow | undefined> {
    const result = await this.#run(
      owner,
      (where) =>
        sql`SELECT payload, revision, updated_at FROM ${this.#table(owner)} WHERE ${where}`,
      group,
    )
    const row = result.rows[0]
    if (row === undefined) return undefined
    return {
      payload: String(row['payload']),
      revision: Number(row['revision']),
      updatedAt: Number(row['updated_at']),
    }
  }

  /**
   * Insert the first row. `false` when a row already exists (someone else wrote first).
   */
  async insert(owner: OwnerRef, group: string, payload: string, now: number): Promise<boolean> {
    const dialect = this.#connection().grammar.dialect
    const id = randomUUID()
    const columns =
      owner.scope === 'tenant'
        ? sql`(id, ${sql.id(this.#tenantColumn())}, group_name, payload, revision, updated_at)`
        : sql`(id, scope, owner_id, group_name, payload, revision, updated_at)`
    const values =
      owner.scope === 'tenant'
        ? sql`(${id}, ${owner.tenant}, ${group}, ${payload}, ${1}, ${now})`
        : sql`(${id}, ${owner.scope}, ${ownerId(owner)}, ${group}, ${payload}, ${1}, ${now})`
    // A duplicate must report 0 affected rows on every engine. MySQL's ON DUPLICATE KEY UPDATE can
    // report 1 under the CLIENT_FOUND_ROWS flag; INSERT IGNORE reports 0 (the values were already
    // validated, so IGNORE has nothing else to swallow but the duplicate).
    const mysql = dialect === 'mysql' || dialect === 'mariadb'
    const insert = mysql ? sql`INSERT IGNORE INTO` : sql`INSERT INTO`
    const conflict = mysql ? sql`` : sql`ON CONFLICT DO NOTHING`
    const result = await this.#statement(
      owner,
      sql`${insert} ${this.#table(owner)} ${columns} VALUES ${values} ${conflict}`,
    )
    return result.rowsAffected > 0
  }

  /**
   * Replace the payload if the row is still at `revision`. `false` when it moved on (or is gone).
   */
  async update(
    owner: OwnerRef,
    group: string,
    payload: string,
    revision: number,
    now: number,
  ): Promise<boolean> {
    const result = await this.#run(
      owner,
      (where) =>
        sql`UPDATE ${this.#table(owner)} SET payload = ${payload}, revision = ${revision + 1}, updated_at = ${now} WHERE ${where} AND revision = ${revision}`,
      group,
    )
    return result.rowsAffected > 0
  }

  /** Delete the row (back to the defaults). `true` when one was removed. */
  async delete(owner: OwnerRef, group: string): Promise<boolean> {
    const result = await this.#run(
      owner,
      (where) => sql`DELETE FROM ${this.#table(owner)} WHERE ${where}`,
      group,
    )
    return result.rowsAffected > 0
  }

  /** Run a statement whose WHERE pins the owner and group. */
  #run(owner: OwnerRef, build: (where: SqlFragment) => SqlFragment, group: string) {
    const where =
      owner.scope === 'tenant'
        ? sql`${sql.id(this.#tenantColumn())} = ${owner.tenant} AND group_name = ${group}`
        : sql`scope = ${owner.scope} AND owner_id = ${ownerId(owner)} AND group_name = ${group}`
    return this.#statement(owner, build(where))
  }

  #statement(owner: OwnerRef, fragment: SqlFragment) {
    const connection = this.#connection()
    if (owner.scope !== 'tenant') return connection.run(fragment)
    const tenant = owner.tenant
    return runWithTenant(tenant, () =>
      connection.run(unsafeRaw(TENANT_SQL_REASON, fragment), { tenantId: tenant }),
    )
  }

  #table(owner: OwnerRef): SqlFragment {
    return sql.id(owner.scope === 'tenant' ? TENANT_TABLE : GLOBAL_TABLE)
  }

  #tenantColumn(): string {
    const column = this.#options.tenantColumn
    if (column === undefined)
      throw new Error('Tenant settings need tenancy (config/tenancy.ts enabled: true).')
    return column
  }

  #connection(): Connection {
    return this.#options.connection()
  }
}

function ownerId(owner: Exclude<OwnerRef, { scope: 'tenant' }>): string {
  return owner.scope === 'user' ? owner.user : ''
}

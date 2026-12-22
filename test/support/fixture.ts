/**
 * Shared test setup: real engines (node:sqlite and PGlite, in process, through the framework's own
 * drivers), the framework's real `Encrypter`, a memory cache store, a recording logger, and the
 * settings service wired exactly as the provider wires it.
 *
 * On PGlite the tables are created by the superuser (their owner), then the session switches to a
 * role that is neither the owner, a superuser nor `BYPASSRLS` (ADR-0007 rule 4), so row-level
 * security really applies to every statement the tests run.
 */
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PGlite } from '@electric-sql/pglite'
import {
  type CacheStore,
  Encrypter,
  Keyring,
  type TenantScopableCacheStore,
} from '@strutvane/framework'
import type {
  Actor,
  LogFields,
  Logger,
  LogLevel,
  PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  Connection,
  configureOrm,
  pgliteDriver,
  registerSchema,
  type SchemaSnapshot,
  sqliteDriver,
} from '@strutvane/framework/database'
import { SettingsCache } from '../../src/cache.ts'
import { defineSettings, type SettingsGroup } from '../../src/define.ts'
import { type SettingField, s } from '../../src/fields.ts'
import { SettingsManager, type SettingsManagerOptions } from '../../src/manager.ts'
import { SettingsStore } from '../../src/store/store.ts'
import { createSettingsTables, GLOBAL_TABLE, TENANT_TABLE } from '../../src/store/tables.ts'

/** A generated 32-byte key (never a fixed test value). */
export const APP_KEY: string = `base64:${randomBytes(32).toString('base64')}`

export const TENANT_A = '0193a0b2-0000-7000-8000-00000000000a'
export const TENANT_B = '0193a0b2-0000-7000-8000-00000000000b'

/** A secret value that must never appear in any response, log line or cache entry. */
export const SECRET: string = `sk_live_${randomBytes(12).toString('hex')}`

/** The framework's real encrypter on a fresh key. */
export function encrypter(key: string = APP_KEY, previous?: string): Encrypter {
  return new Encrypter(Keyring.from(key, previous))
}

/** A logger that keeps every entry. */
export class MemoryLogger implements Logger {
  readonly entries: { level: LogLevel; message: string; fields: LogFields | undefined }[] = []
  trace(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'trace', message, fields })
  }
  debug(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'debug', message, fields })
  }
  info(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'info', message, fields })
  }
  warn(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'warn', message, fields })
  }
  error(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'error', message, fields })
  }
  fatal(message: string, fields?: LogFields): void {
    this.entries.push({ level: 'fatal', message, fields })
  }
  child(): Logger {
    return this
  }
  isLevelEnabled(): boolean {
    return true
  }
  async flush(): Promise<void> {}
  messages(): string[] {
    return this.entries.map((e) => e.message)
  }
  /** Everything logged, as one string (to scan for leaked values). */
  dump(): string {
    return JSON.stringify(this.entries)
  }
}

/** A memory cache store with tenant views, recording every value put (to scan for leaks). */
export class MemoryStore implements TenantScopableCacheStore {
  readonly entries: Map<string, unknown>
  readonly prefix: string
  readonly puts: unknown[]
  fail = false

  constructor(entries: Map<string, unknown> = new Map(), prefix = '', puts: unknown[] = []) {
    this.entries = entries
    this.prefix = prefix
    this.puts = puts
  }
  #check(): void {
    if (this.fail) throw new Error('cache down')
  }
  async get(key: string): Promise<unknown> {
    this.#check()
    return this.entries.get(this.prefix + key)
  }
  async has(key: string): Promise<boolean> {
    return this.entries.has(this.prefix + key)
  }
  async put(key: string, value: unknown): Promise<void> {
    this.#check()
    this.puts.push(value)
    this.entries.set(this.prefix + key, structuredClone(value))
  }
  async add(key: string, value: unknown): Promise<boolean> {
    if (this.entries.has(this.prefix + key)) return false
    this.entries.set(this.prefix + key, value)
    return true
  }
  async increment(key: string, by = 1): Promise<number> {
    const next = Number(this.entries.get(this.prefix + key) ?? 0) + by
    this.entries.set(this.prefix + key, next)
    return next
  }
  async ttl(): Promise<number | undefined> {
    return undefined
  }
  async forget(key: string): Promise<boolean> {
    this.#check()
    return this.entries.delete(this.prefix + key)
  }
  async flush(): Promise<void> {
    this.entries.clear()
  }
  forTenant(tenantId: string): CacheStore {
    const view = new MemoryStore(this.entries, `${this.prefix}t:${tenantId}:`, this.puts)
    view.fail = this.fail
    return view
  }
}

/** The schema the migration leaves behind, as the app's snapshot registers it. */
export const SNAPSHOT: SchemaSnapshot = {
  version: 1,
  tables: {
    [GLOBAL_TABLE]: {
      name: GLOBAL_TABLE,
      global: true,
      internal: true,
      columns: [
        { name: 'id', kind: 'string', nullable: false, length: 36 },
        { name: 'scope', kind: 'string', nullable: false, length: 8 },
        { name: 'owner_id', kind: 'string', nullable: false, length: 128 },
        { name: 'group_name', kind: 'string', nullable: false, length: 48 },
        { name: 'payload', kind: 'mediumText', nullable: false },
        { name: 'revision', kind: 'integer', nullable: false },
        { name: 'updated_at', kind: 'bigInteger', nullable: false },
      ],
      indexes: [],
    },
    [TENANT_TABLE]: {
      name: TENANT_TABLE,
      internal: true,
      columns: [
        { name: 'id', kind: 'string', nullable: false, length: 36 },
        { name: 'tenant_id', kind: 'uuid', nullable: false, tenant: true },
        { name: 'group_name', kind: 'string', nullable: false, length: 48 },
        { name: 'payload', kind: 'mediumText', nullable: false },
        { name: 'revision', kind: 'integer', nullable: false },
        { name: 'updated_at', kind: 'bigInteger', nullable: false },
      ],
      indexes: [],
    },
  },
} as unknown as SchemaSnapshot

/** Turn tenancy on for the ORM and register the tables, as a booted tenant app does. */
export function tenancyOn(): void {
  configureOrm({ tenancy: { column: 'tenant_id' } })
  registerSchema(SNAPSHOT)
}

/** A database engine under test. */
export interface Engine {
  readonly name: 'sqlite' | 'postgres'
  readonly connection: Connection
  /** Delete every row (as the owner on PostgreSQL). */
  reset(): Promise<void>
  /** Run a statement as the table owner (bypassing RLS on PostgreSQL), for setting up attacks. */
  asOwner(
    statement: string,
    params?: readonly unknown[],
  ): Promise<readonly Record<string, unknown>[]>
  close(): Promise<void>
}

/** SQLite in a temp file (so a second handle can play the table owner), with both tables. */
export async function sqliteEngine(): Promise<Engine> {
  const dir = mkdtempSync(join(tmpdir(), 'settings-'))
  const file = join(dir, 'db.sqlite')
  const connection = new Connection(sqliteDriver(file))
  await createSettingsTables(connection, { tenantColumn: 'tenant_id' })
  const asOwner = async (statement: string, params: readonly unknown[] = []) => {
    const db = new DatabaseSync(file)
    try {
      const prepared = db.prepare(statement.replace(/\$\d+/g, '?'))
      const values = params as (string | number | null)[]
      if (/^\s*select/i.test(statement)) return prepared.all(...values) as Record<string, unknown>[]
      prepared.run(...values)
      return []
    } finally {
      db.close()
    }
  }
  return {
    name: 'sqlite',
    connection,
    async reset() {
      await asOwner(`DELETE FROM ${GLOBAL_TABLE}`)
      await asOwner(`DELETE FROM ${TENANT_TABLE}`)
    },
    asOwner,
    async close() {
      await connection.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** PGlite (real PostgreSQL), tables owned by the superuser, statements run as a plain role. */
export async function postgresEngine(): Promise<Engine> {
  const pg = new PGlite()
  // Created as the superuser (so it owns the tables); used after SET ROLE as app_rw.
  const connection = new Connection(pgliteDriver(pg))
  await createSettingsTables(connection, { tenantColumn: 'tenant_id' })
  await pg.exec(`
    CREATE ROLE app_rw NOSUPERUSER NOBYPASSRLS NOINHERIT;
    GRANT USAGE ON SCHEMA public TO app_rw;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ${GLOBAL_TABLE}, ${TENANT_TABLE} TO app_rw;
    SET ROLE app_rw;
  `)
  const asOwner = async (statement: string, params: readonly unknown[] = []) => {
    await pg.exec('RESET ROLE')
    try {
      const result = await pg.query<Record<string, unknown>>(statement, [...params])
      return result.rows
    } finally {
      await pg.exec('SET ROLE app_rw')
    }
  }
  return {
    name: 'postgres',
    connection,
    async reset() {
      await asOwner(`DELETE FROM ${GLOBAL_TABLE}`)
      await asOwner(`DELETE FROM ${TENANT_TABLE}`)
    },
    asOwner,
    async close() {
      await connection.close()
    },
  }
}

/** The engines every data test runs on. */
export const ENGINES: readonly (readonly ['sqlite' | 'postgres', () => Promise<Engine>])[] = [
  ['sqlite', sqliteEngine],
  ['postgres', postgresEngine],
]

/** Build the settings service on an engine, as the provider does. */
export function managerFor(
  engine: Engine,
  options: Partial<SettingsManagerOptions> & {
    readonly cacheStore?: CacheStore
    readonly ttl?: number
  } = {},
): { manager: SettingsManager; logger: MemoryLogger; cache: SettingsCache | undefined } {
  const logger = new MemoryLogger()
  const cache =
    options.cacheStore === undefined
      ? undefined
      : new SettingsCache({ store: options.cacheStore, ttl: options.ttl ?? 300, logger })
  const manager = new SettingsManager({
    store: new SettingsStore({ connection: () => engine.connection, tenantColumn: 'tenant_id' }),
    encrypter: encrypter(),
    connection: () => engine.connection,
    tenancy: true,
    logger,
    ...(cache === undefined ? {} : { cache }),
    ...options,
  })
  return { manager, logger, cache }
}

/** A PermissionProvider granting each actor id exactly the listed permissions. */
export function permissionsFor(
  grants: Readonly<Record<string, readonly string[]>>,
): PermissionProvider {
  return {
    async can(actor, permission) {
      const allowed = actor !== null && (grants[actor.id] ?? []).includes(permission)
      return allowed
        ? { allowed: true, reason: 'allow:test' }
        : { allowed: false, reason: 'default-deny' }
    },
    async filterFor() {
      throw new Error('not used by settings')
    },
  }
}

/** Actors. */
export const ACTORS: {
  readonly alice: Actor
  readonly bob: Actor
  readonly admin: Actor
  readonly service: Actor
} = {
  alice: { id: 'user-alice', type: 'user', roles: [], attrs: {} },
  bob: { id: 'user-bob', type: 'user', roles: [], attrs: {} },
  admin: { id: 'user-admin', type: 'user', roles: ['admin'], attrs: {} },
  service: { id: 'svc-1', type: 'service', roles: [], attrs: {} },
}

/** The groups the tests use: one per scope, with a secret in each tenant and app group. */
export const general: SettingsGroup<{
  readonly siteName: SettingField<string, true>
  readonly itemsPerPage: SettingField<number, true>
  readonly mailKey: SettingField<string | null, true>
}> = defineSettings('general', {
  scope: 'app',
  fields: {
    siteName: s.string({ min: 1, max: 100 }).default('My app'),
    itemsPerPage: s.integer({ min: 5, max: 100 }).default(25),
    mailKey: s.string({ max: 200 }).nullable().secret(),
  },
})

export const billing: SettingsGroup<{
  readonly currency: SettingField<'USD' | 'EUR' | 'INR', true>
  readonly invoicePrefix: SettingField<string, true>
  readonly dueDays: SettingField<number, true>
  readonly tags: SettingField<string[], true>
  readonly stripeKey: SettingField<string | null, true>
}> = defineSettings('billing', {
  scope: 'tenant',
  label: 'Billing',
  fields: {
    currency: s.enum(['USD', 'EUR', 'INR']).default('USD'),
    invoicePrefix: s.string({ max: 10 }).default('INV-'),
    dueDays: s.integer({ min: 0, max: 365 }).default(30),
    tags: s.list(s.string({ max: 20 }), { max: 5 }).default([]),
    stripeKey: s.string({ max: 200 }).nullable().secret(),
  },
})

export const preferences: SettingsGroup<{
  readonly theme: SettingField<'light' | 'dark' | 'system', true>
  readonly pageSize: SettingField<number, true>
  readonly apiToken: SettingField<string | null, true>
}> = defineSettings('preferences', {
  scope: 'user',
  fields: {
    theme: s.enum(['light', 'dark', 'system']).default('system'),
    pageSize: s.integer({ min: 5, max: 100 }).default(25),
    apiToken: s.string({ max: 100 }).nullable().secret(),
  },
})

/** Every group. */
export const GROUPS: readonly SettingsGroup[] = [general, billing, preferences]

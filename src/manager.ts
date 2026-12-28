/**
 * The settings service: read and write a group's values for one owner, typed from its
 * declaration. Apps reach it as `app.make(SettingsToken)`.
 *
 * Code is trusted: the service checks no permission, like Laravel's settings classes. The HTTP
 * API (`./http/handler.ts`) is what checks permissions before calling it.
 *
 * Owners:
 * - **app** groups have none;
 * - **tenant** groups use `{ tenant }`, or the active tenant (`runWithTenant`, which every request
 *   with a tenant runs in). No tenant → {@link SettingsOwnerError}, never "every tenant";
 * - **user** groups need `{ user }` (the HTTP API passes the actor's own id).
 *
 * Failure scenarios:
 * - **a patch with undeclared keys or invalid values** → the framework's `ValidationError` (422)
 *   with every issue; nothing is stored;
 * - **someone else wrote in between** → the write retries with a fresh read (at most 3 times),
 *   then `ConflictError('stale_record')` (409); with an expected `revision` that no longer
 *   matches, 409 at once;
 * - **the payload would exceed 64 KiB** → `ValidationError` `too_large`;
 * - **a database error** → thrown as is (the caller's error handler answers 500); the cache is
 *   not touched, so it never claims a write that didn't happen;
 * - **odd stored data** (see `./values.ts`) → defaults, logged by key name.
 *
 * @module
 */
import type { Logger } from '@strutvane/framework/contracts'
import { ConflictError, ValidationError } from '@strutvane/framework/core'
import { type Connection, currentTenant } from '@strutvane/framework/database'
import type { SettingsCache } from './cache.ts'
import type { SettingsGroup, SettingsPatch, SettingsValues } from './define.ts'
import type { JsonValue } from './json.ts'
import { formatMessage, type MessageCatalog, SETTINGS_MESSAGES_EN } from './messages.ts'
import { type SecretsEncrypter, secretCodec } from './secrets.ts'
import type { OwnerRef, SettingsStore, StoredRow } from './store/store.ts'
import { MAX_OWNER_ID } from './store/tables.ts'
import {
  applyChanges,
  checkPatch,
  emptyPayload,
  fieldLabel,
  MAX_PAYLOAD_BYTES,
  parsePayload,
  type ReadProblem,
  resolveValues,
  type SettingIssue,
  type StoredPayload,
  serializePayload,
} from './values.ts'

/** Whose values: `{ tenant }` for tenant groups, `{ user }` for user groups, nothing for app groups. */
export interface SettingsOwner {
  readonly tenant?: string
  readonly user?: string
}

/** Options for a read. */
export interface ReadOptions {
  /** Skip the cache and read the database (the result is not cached either). */
  readonly fresh?: boolean
}

/** Options for a write. */
export interface WriteOptions {
  /**
   * The revision the caller last read. When the stored one differs, the write is refused with
   * 409 `stale_record` (optimistic locking) instead of overwriting someone else's change.
   */
  readonly revision?: number
}

/** A group's values for one owner, with what the HTTP API shows besides them. */
export interface SettingsSnapshot {
  /** Every field's value (secrets in clear: never send this object to a client as is). */
  readonly values: Readonly<Record<string, JsonValue>>
  /** The secret fields that hold a value. */
  readonly secretsSet: ReadonlySet<string>
  /** 0 when nothing was ever stored. */
  readonly revision: number
  /** Epoch milliseconds of the last write, or `null`. */
  readonly updatedAt: number | null
}

/** The owner given doesn't fit the group (a programming error, not a client's). */
export class SettingsOwnerError extends Error {
  override readonly name = 'SettingsOwnerError'
}

/** What {@link SettingsManager} needs. */
export interface SettingsManagerOptions {
  readonly store: SettingsStore
  /** The app's encrypter (`EncrypterToken`). */
  readonly encrypter: SecretsEncrypter
  /** The connection, for `afterCommit` cache invalidation. */
  readonly connection: () => Connection
  /** Whether tenancy is on (tenant groups are refused otherwise). */
  readonly tenancy: boolean
  readonly cache?: SettingsCache
  readonly logger?: Logger
  /** Epoch milliseconds (tests pass a fixed clock). */
  readonly now?: () => number
  /** Messages over the English catalog (issue messages of thrown validation errors). */
  readonly messages?: MessageCatalog
}

/** How many times a write re-reads after losing a race before answering 409. */
const WRITE_ATTEMPTS = 3

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The settings service.
 *
 * @example
 * const settings = app.make(SettingsToken)
 * const { currency } = await settings.get(billing)               // the active tenant
 * await settings.set(preferences, { theme: 'dark' }, { user: user.id })
 */
export class SettingsManager {
  readonly #options: SettingsManagerOptions
  readonly #catalog: MessageCatalog

  constructor(options: SettingsManagerOptions) {
    this.#options = options
    this.#catalog = { ...SETTINGS_MESSAGES_EN, ...options.messages }
  }

  /**
   * The group's values for an owner: defaults overlaid with what was stored. Secrets in clear.
   * Pass `{ fresh: true }` to skip the cache for a read that must see the latest write (a revoked
   * key, a security switch).
   *
   * @example
   * const { dueDays, stripeKey } = await settings.get(billing, { tenant })
   */
  async get<TGroup extends SettingsGroup>(
    group: TGroup,
    owner: SettingsOwner = {},
    options: ReadOptions = {},
  ): Promise<SettingsValues<TGroup>> {
    const snapshot = await this.snapshot(group, owner, options)
    return Object.freeze({ ...snapshot.values }) as SettingsValues<TGroup>
  }

  /**
   * Change some of the group's values. Every key must be declared and pass its field; secrets
   * are encrypted; `null` clears a nullable secret. Returns the new values.
   *
   * @example
   * await settings.set(billing, { currency: 'EUR', dueDays: 14 }, { tenant })
   */
  async set<TGroup extends SettingsGroup>(
    group: TGroup,
    patch: SettingsPatch<TGroup>,
    owner: SettingsOwner = {},
    options: WriteOptions = {},
  ): Promise<SettingsValues<TGroup>> {
    const snapshot = await this.write(group, patch, owner, options)
    return Object.freeze({ ...snapshot.values }) as SettingsValues<TGroup>
  }

  /**
   * Clear what was stored, so every field reads its default again. The row is kept with an empty
   * payload and the next revision, so a client holding an older revision still gets a 409 rather
   * than overwriting (revisions never go back to 0).
   *
   * @example
   * await settings.forget(preferences, { user: user.id })
   */
  async forget(group: SettingsGroup, owner: SettingsOwner = {}): Promise<void> {
    const ref = this.owner(group, owner)
    await this.#persist(group, ref, undefined, () => emptyPayload(), { skipIfAbsent: true })
  }

  /**
   * The values with their revision and which secrets are set (what the HTTP API needs).
   *
   * @example
   * const { revision } = await settings.snapshot(billing, { tenant })
   */
  async snapshot(
    group: SettingsGroup,
    owner: SettingsOwner = {},
    options: ReadOptions = {},
  ): Promise<SettingsSnapshot> {
    const ref = this.owner(group, owner)
    const row = await this.#read(ref, group.name, options.fresh === true)
    const stored = row === undefined ? emptyPayload() : this.#parse(group, row)
    return this.#snapshot(group, ref, stored, row?.revision ?? 0, row?.updatedAt ?? null)
  }

  /**
   * Validate and store a patch; returns the new snapshot.
   *
   * @example
   * await settings.write(billing, { currency: 'EUR' }, { tenant }, { revision: 3 })
   */
  async write(
    group: SettingsGroup,
    patch: unknown,
    owner: SettingsOwner = {},
    options: WriteOptions = {},
  ): Promise<SettingsSnapshot> {
    const ref = this.owner(group, owner)
    const checked = await checkPatch(group, patch)
    if (!checked.ok) throw this.#invalid(group, checked.issues)
    const codec = secretCodec(this.#options.encrypter, ref, group.name)
    const result = await this.#persist(group, ref, options.revision, (stored) =>
      applyChanges(group, stored, checked.changes, codec),
    )
    return this.#snapshot(group, ref, result.payload, result.revision, result.updatedAt)
  }

  /**
   * Read, compute the next payload, and store it only if the row is still at the revision read
   * (re-reading after a lost race, at most {@link WRITE_ATTEMPTS} times). The cache gets the new
   * row once the transaction commits.
   */
  async #persist(
    group: SettingsGroup,
    ref: OwnerRef,
    expected: number | undefined,
    next: (stored: StoredPayload) => StoredPayload,
    options: { readonly skipIfAbsent?: boolean } = {},
  ): Promise<{ payload: StoredPayload; revision: number; updatedAt: number | null }> {
    const store = this.#options.store
    for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
      const row = await store.read(ref, group.name)
      const current = row?.revision ?? 0
      if (expected !== undefined && expected !== current)
        throw new ConflictError('stale_record', { revision: current })
      if (row === undefined && options.skipIfAbsent === true)
        return { payload: emptyPayload(), revision: 0, updatedAt: null }
      const payload = next(row === undefined ? emptyPayload() : this.#parse(group, row))
      const text = serializePayload(payload)
      if (Buffer.byteLength(text, 'utf8') > MAX_PAYLOAD_BYTES)
        throw this.#invalid(group, [
          { path: [], code: 'too_large', params: { max: MAX_PAYLOAD_BYTES } },
        ])
      const now = this.#now()
      const landed =
        row === undefined
          ? await store.insert(ref, group.name, text, now)
          : await store.update(ref, group.name, text, current, now)
      if (!landed) continue
      await this.#remember(ref, group.name, {
        payload: text,
        revision: current + 1,
        updatedAt: now,
      })
      return { payload, revision: current + 1, updatedAt: now }
    }
    throw new ConflictError('stale_record')
  }

  /**
   * Turn an owner input into the owner reference of the group's scope.
   *
   * @example
   * manager.owner(billing, { tenant }) // { scope: 'tenant', tenant }
   */
  owner(group: SettingsGroup, owner: SettingsOwner): OwnerRef {
    switch (group.scope) {
      case 'app':
        return { scope: 'app' }
      case 'tenant': {
        if (!this.#options.tenancy)
          throw new SettingsOwnerError(
            `Settings group "${group.name}" is tenant-scoped, but tenancy is off. Turn tenancy on (config/tenancy.ts) or change its scope.`,
          )
        const active = currentTenant()
        const tenant = owner.tenant ?? active
        // Code running as tenant A must not quietly reach tenant B by passing { tenant: B } (a
        // request parameter that slipped through): crossing tenants is explicit, by running the
        // call inside runWithTenant(B).
        if (
          owner.tenant !== undefined &&
          active !== undefined &&
          owner.tenant.toLowerCase() !== active.toLowerCase()
        )
          throw new SettingsOwnerError(
            `Settings group "${group.name}": { tenant } names another tenant than the active one. To cross tenants on purpose, call it inside runWithTenant(<that tenant>).`,
          )
        if (tenant === undefined)
          throw new SettingsOwnerError(
            `Settings group "${group.name}" belongs to a tenant: pass { tenant } or call it inside runWithTenant().`,
          )
        if (!UUID.test(tenant))
          throw new SettingsOwnerError(
            `Settings group "${group.name}": the tenant id must be a UUID.`,
          )
        return { scope: 'tenant', tenant: tenant.toLowerCase() }
      }
      case 'user': {
        const user = owner.user
        if (
          typeof user !== 'string' ||
          user === '' ||
          user.length > MAX_OWNER_ID ||
          user.includes('\u0000')
        )
          throw new SettingsOwnerError(
            `Settings group "${group.name}" belongs to a user: pass { user: <the user's id> } (1 to ${MAX_OWNER_ID} characters).`,
          )
        return { scope: 'user', user }
      }
    }
  }

  async #read(ref: OwnerRef, group: string, fresh: boolean): Promise<StoredRow | undefined> {
    const cache = this.#options.cache
    // Inside a transaction a read can see this transaction's own uncommitted write: never cache
    // it (a rollback would leave a value in the cache that was never stored).
    if (cache === undefined || fresh || this.#options.connection().inTransaction())
      return this.#options.store.read(ref, group)
    const cached = await cache.get(ref, group)
    if (cached !== undefined) return cached ?? undefined
    const row = await this.#options.store.read(ref, group)
    await cache.put(ref, group, row ?? null)
    return row
  }

  /**
   * After the commit, put the new row in the cache (write-through: readers in other processes
   * sharing the store see it at once). If that put fails, forget the key so the old row can't stay.
   */
  async #remember(ref: OwnerRef, group: string, row: StoredRow): Promise<void> {
    const cache = this.#options.cache
    if (cache === undefined) return
    await this.#options.connection().afterCommit(async () => {
      if (!(await cache.put(ref, group, row))) await cache.forget(ref, group)
    })
  }

  #parse(group: SettingsGroup, row: StoredRow): StoredPayload {
    return parsePayload(row.payload, (problem) => this.#report(group, problem))
  }

  async #snapshot(
    group: SettingsGroup,
    ref: OwnerRef,
    stored: StoredPayload,
    revision: number,
    updatedAt: number | null,
  ): Promise<SettingsSnapshot> {
    const codec = secretCodec(this.#options.encrypter, ref, group.name)
    const secretsSet = new Set<string>()
    const values = await resolveValues(
      group,
      stored,
      codec,
      (problem) => this.#report(group, problem),
      secretsSet,
    )
    return { values, secretsSet, revision, updatedAt }
  }

  #report(group: SettingsGroup, problem: ReadProblem): void {
    this.#options.logger?.warn(`settings.${problem.kind}`, {
      group: group.name,
      scope: group.scope,
      ...(problem.key === undefined ? {} : { key: problem.key.slice(0, 64) }),
    })
  }

  #invalid(group: SettingsGroup, issues: readonly SettingIssue[]): ValidationError {
    return new ValidationError(
      issues.map((issue) => {
        const key = issue.path[0]
        const attribute =
          typeof key === 'string' && group.fields[key] !== undefined
            ? fieldLabel(group, key)
            : 'Value'
        return {
          path: issue.path,
          code: issue.code,
          ...(issue.params === undefined ? {} : { params: issue.params }),
          message: formatMessage(
            `settings.issue.${issue.code}`,
            { attribute, ...issue.params },
            this.#catalog,
          ),
        }
      }),
    )
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }
}

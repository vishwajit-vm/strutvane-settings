/**
 * The settings cache: the stored row of one owner and group, in the app's framework cache store.
 *
 * - **What is cached is the stored row**, secrets still encrypted. A decrypted secret never
 *   reaches the cache (a file, database or Redis store is just another place it could leak from).
 * - **Keys can't collide across owners:** a tenant's rows use the store's tenant view when the
 *   store has one (`forTenant`: memory, file, database and `@strutvane/redis` do), and every key
 *   also carries the scope and a SHA-256 of the owner and group, so no owner id (a user id with a
 *   `:` in it) can name another owner's entry.
 * - **A cache that fails is bypassed**, logged by error name only: settings are read from the
 *   database instead, never answered from a guess.
 * - **Invalidation:** a write puts its new row once its transaction commits (write-through, the
 *   manager does it through the connection's `afterCommit`), and forgets the key if that fails.
 *
 * @module
 */
import { createHash } from 'node:crypto'
import { type CacheStore, isTenantScopableStore } from '@strutvane/framework'
import type { Logger } from '@strutvane/framework/contracts'
import type { OwnerRef, StoredRow } from './store/store.ts'

/** What a cache entry holds: the row, or that nothing is stored. */
type Entry = { readonly row: StoredRow } | { readonly row: null }

/**
 * A cached view of settings rows.
 *
 * @example
 * const cache = new SettingsCache({ store: manager.store(), ttl: 300 })
 */
export class SettingsCache {
  readonly #store: CacheStore
  readonly #ttl: number
  readonly #logger: Logger | undefined

  constructor(options: {
    readonly store: CacheStore
    readonly ttl: number
    readonly logger?: Logger
  }) {
    this.#store = options.store
    this.#ttl = options.ttl
    this.#logger = options.logger
  }

  /**
   * The cached row: a row, `null` (known to be absent) or `undefined` (not cached, or the cache
   * failed).
   */
  async get(owner: OwnerRef, group: string): Promise<StoredRow | null | undefined> {
    try {
      const value: unknown = await this.#for(owner).get(cacheKey(owner, group))
      return readEntry(value)
    } catch (error) {
      this.#failed('get', error)
      return undefined
    }
  }

  /** Remember a row (or its absence). `false` when the store failed. */
  async put(owner: OwnerRef, group: string, row: StoredRow | null): Promise<boolean> {
    const entry: Entry = { row }
    try {
      await this.#for(owner).put(cacheKey(owner, group), entry, this.#ttl)
      return true
    } catch (error) {
      this.#failed('put', error)
      return false
    }
  }

  /** Forget a row (after a write). */
  async forget(owner: OwnerRef, group: string): Promise<void> {
    try {
      await this.#for(owner).forget(cacheKey(owner, group))
    } catch (error) {
      this.#failed('forget', error)
    }
  }

  #for(owner: OwnerRef): CacheStore {
    return owner.scope === 'tenant' && isTenantScopableStore(this.#store)
      ? this.#store.forTenant(owner.tenant)
      : this.#store
  }

  #failed(operation: string, error: unknown): void {
    this.#logger?.warn('settings.cache_failed', {
      operation,
      error: error instanceof Error ? error.name : 'unknown',
    })
  }
}

/**
 * The cache key of one owner's group.
 *
 * @example
 * cacheKey({ scope: 'app' }, 'general') // 'strutvane-settings:v1:app:3f…'
 */
export function cacheKey(owner: OwnerRef, group: string): string {
  const id = owner.scope === 'app' ? '' : owner.scope === 'tenant' ? owner.tenant : owner.user
  const digest = createHash('sha256').update(`${id}\u0000${group}`).digest('base64url')
  return `strutvane-settings:v1:${owner.scope}:${digest}`
}

function readEntry(value: unknown): StoredRow | null | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const row: unknown = Reflect.get(value, 'row')
  if (row === null) return null
  if (typeof row !== 'object' || row === null) return undefined
  const payload: unknown = Reflect.get(row, 'payload')
  const revision: unknown = Reflect.get(row, 'revision')
  const updatedAt: unknown = Reflect.get(row, 'updatedAt')
  if (typeof payload !== 'string' || !Number.isSafeInteger(revision) || !Number.isFinite(updatedAt))
    return undefined
  return { payload, revision: Number(revision), updatedAt: Number(updatedAt) }
}

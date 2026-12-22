/**
 * The settings service on real engines (SQLite and PostgreSQL through PGlite): defaults, writes,
 * validation, revisions and races, secrets, the cache and odd stored data.
 */
import { ConflictError, ValidationError } from '@strutvane/framework/core'
import { runWithTenant } from '@strutvane/framework/database'
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { defineSettings } from '../src/define.ts'
import { s } from '../src/fields.ts'
import { SettingsOwnerError } from '../src/manager.ts'
import { SettingsStore } from '../src/store/store.ts'
import {
  billing,
  ENGINES,
  type Engine,
  encrypter,
  general,
  MemoryStore,
  managerFor,
  preferences,
  SECRET,
  TENANT_A,
  TENANT_B,
  tenancyOn,
} from './support/fixture.ts'

tenancyOn()

describe.each(ENGINES)('settings service on %s', (_name, open) => {
  let engine: Engine
  beforeAll(async () => {
    engine = await open()
  })
  afterAll(async () => {
    await engine.close()
  })
  beforeEach(async () => {
    await engine.reset()
  })

  test('reads defaults when nothing is stored', async () => {
    const { manager } = managerFor(engine)
    expect(await manager.get(general)).toEqual({
      siteName: 'My app',
      itemsPerPage: 25,
      mailKey: null,
    })
    const snap = await manager.snapshot(billing, { tenant: TENANT_A })
    expect(snap.revision).toBe(0)
    expect(snap.updatedAt).toBeNull()
    expect(snap.secretsSet.size).toBe(0)
  })

  test('writes, merges partial patches and bumps the revision', async () => {
    const { manager } = managerFor(engine, { now: () => 1_000 })
    const first = await manager.set(billing, { currency: 'EUR' }, { tenant: TENANT_A })
    expect(first.currency).toBe('EUR')
    expect(first.dueDays).toBe(30)
    const second = await manager.write(
      billing,
      { dueDays: 14, tags: ['a', 'b'] },
      { tenant: TENANT_A },
    )
    expect(second.revision).toBe(2)
    expect(second.updatedAt).toBe(1_000)
    expect(await manager.get(billing, { tenant: TENANT_A })).toMatchObject({
      currency: 'EUR',
      dueDays: 14,
      tags: ['a', 'b'],
    })
  })

  test('stores only written keys, so a changed default reaches owners who never set it', async () => {
    const { manager } = managerFor(engine)
    await manager.set(general, { siteName: 'Acme' })
    const rows = await engine.asOwner('SELECT payload FROM settings')
    expect(JSON.parse(String(rows[0]?.['payload']))).toEqual({
      v: 1,
      values: { siteName: 'Acme' },
      secrets: {},
    })
  })

  test('uses the active tenant when none is passed, and refuses no tenant at all', async () => {
    const { manager } = managerFor(engine)
    await runWithTenant(TENANT_A, () => manager.set(billing, { currency: 'INR' }))
    expect((await manager.get(billing, { tenant: TENANT_A })).currency).toBe('INR')
    await expect(manager.get(billing)).rejects.toThrow(SettingsOwnerError)
    await expect(manager.get(billing, { tenant: 'not-a-uuid' })).rejects.toThrow(/UUID/)
  })

  test('user groups need a user id', async () => {
    const { manager } = managerFor(engine)
    await expect(manager.get(preferences)).rejects.toThrow(SettingsOwnerError)
    await expect(manager.get(preferences, { user: 'x'.repeat(129) })).rejects.toThrow(
      SettingsOwnerError,
    )
    await expect(manager.get(preferences, { user: 'a\u0000b' })).rejects.toThrow(SettingsOwnerError)
    await manager.set(preferences, { theme: 'dark' }, { user: 'u1' })
    expect((await manager.get(preferences, { user: 'u1' })).theme).toBe('dark')
    expect((await manager.get(preferences, { user: 'u2' })).theme).toBe('system')
  })

  test('tenant groups are refused when tenancy is off', async () => {
    const { manager } = managerFor(engine, { tenancy: false })
    await expect(manager.get(billing, { tenant: TENANT_A })).rejects.toThrow(/tenancy is off/)
  })

  test('refuses undeclared keys and invalid values, all at once, and stores nothing', async () => {
    const { manager } = managerFor(engine)
    const error = await manager
      .set(billing, { currency: 'GBP', dueDays: -1, nope: 1 } as never, { tenant: TENANT_A })
      .catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ValidationError)
    const issues = (error as ValidationError).issues
    expect(issues.map((i) => i.code).sort()).toEqual([
      'not_in_list',
      'too_small',
      'unknown_setting',
    ])
    expect(issues.find((i) => i.code === 'too_small')?.message).toBe('Due days must be at least 0.')
    expect((await manager.snapshot(billing, { tenant: TENANT_A })).revision).toBe(0)
  })

  test('a stale revision is a conflict; a matching one writes', async () => {
    const { manager } = managerFor(engine)
    await manager.set(general, { siteName: 'One' })
    await expect(
      manager.write(general, { siteName: 'Two' }, {}, { revision: 0 }),
    ).rejects.toBeInstanceOf(ConflictError)
    const ok = await manager.write(general, { siteName: 'Two' }, {}, { revision: 1 })
    expect(ok.revision).toBe(2)
  })

  test('concurrent writers never lose an update', async () => {
    const { manager } = managerFor(engine)
    const keys = ['siteName', 'itemsPerPage'] as const
    const results = await Promise.allSettled([
      manager.set(general, { [keys[0]]: 'Racer' }),
      manager.set(general, { [keys[1]]: 50 }),
    ])
    const ok = results.filter((r) => r.status === 'fulfilled').length
    const values = await manager.get(general)
    // Either both landed (merged), or the loser got a 409: never a silent overwrite.
    if (ok === 2) expect(values).toMatchObject({ siteName: 'Racer', itemsPerPage: 50 })
    else
      expect(
        results.some((r) => r.status === 'rejected' && r.reason instanceof ConflictError),
      ).toBe(true)
  })

  test('a writer that keeps losing the race gets a conflict', async () => {
    const store = new SettingsStore({
      connection: () => engine.connection,
      tenantColumn: 'tenant_id',
    })
    store.update = async () => false
    store.insert = async () => false
    const { manager } = managerFor(engine, { store })
    await expect(manager.set(general, { siteName: 'X' })).rejects.toBeInstanceOf(ConflictError)
  })

  test('forget brings the defaults back', async () => {
    const { manager } = managerFor(engine)
    await manager.set(preferences, { theme: 'dark' }, { user: 'u1' })
    await manager.forget(preferences, { user: 'u1' })
    expect((await manager.get(preferences, { user: 'u1' })).theme).toBe('system')
  })

  test('forget keeps the revision moving forward, so an old revision still conflicts', async () => {
    const { manager } = managerFor(engine)
    await manager.forget(general)
    expect((await manager.snapshot(general)).revision).toBe(0)
    await manager.set(general, { siteName: 'One' })
    await manager.forget(general)
    const after = await manager.snapshot(general)
    expect(after.revision).toBe(2)
    expect(after.values['siteName']).toBe('My app')
    await expect(
      manager.write(general, { siteName: 'Old client' }, {}, { revision: 1 }),
    ).rejects.toBeInstanceOf(ConflictError)
  })

  test('code running as one tenant can not quietly reach another', async () => {
    const { manager } = managerFor(engine)
    await expect(
      runWithTenant(TENANT_A, () => manager.get(billing, { tenant: TENANT_B })),
    ).rejects.toThrow(/another tenant/)
    await runWithTenant(TENANT_A, () =>
      manager.set(billing, { dueDays: 5 }, { tenant: TENANT_A.toUpperCase() }),
    )
    expect((await manager.get(billing, { tenant: TENANT_A })).dueDays).toBe(5)
    // Crossing on purpose: run inside the other tenant.
    expect((await runWithTenant(TENANT_B, () => manager.get(billing))).dueDays).toBe(30)
  })

  test('a stored key named like an Object.prototype member is ignored, never a crash', async () => {
    const { manager, logger } = managerFor(engine)
    await manager.set(general, { siteName: 'Kept' })
    await engine.asOwner(
      `UPDATE settings SET payload = '{"v":1,"values":{"siteName":"Kept","toString":1,"hasOwnProperty":2},"secrets":{"valueOf":"x"}}'`,
    )
    expect((await manager.get(general)).siteName).toBe('Kept')
    expect(logger.messages()).toContain('settings.stored_key_unknown')
  })

  test('a non-nullable secret that can not be read is not reported as set', async () => {
    const keyed = defineSettings('keyed', {
      scope: 'app',
      fields: { token: s.string().default('placeholder').secret() },
    })
    const { manager } = managerFor(engine)
    await manager.set(keyed, { token: SECRET })
    expect((await manager.snapshot(keyed)).secretsSet.has('token')).toBe(true)
    const other = managerFor(engine, {
      encrypter: encrypter(`base64:${Buffer.alloc(32, 9).toString('base64')}`),
    })
    const snap = await other.manager.snapshot(keyed)
    expect(snap.values['token']).toBe('placeholder')
    expect(snap.secretsSet.has('token')).toBe(false)
  })

  test('secrets are encrypted at rest, readable in code, cleared with null', async () => {
    const { manager } = managerFor(engine)
    await manager.set(billing, { stripeKey: SECRET }, { tenant: TENANT_A })
    const rows = await engine.asOwner('SELECT payload FROM tenant_settings')
    const payload = String(rows[0]?.['payload'])
    expect(payload).not.toContain(SECRET)
    expect(JSON.parse(payload).secrets.stripeKey).toMatch(/^sv1\./)
    const snap = await manager.snapshot(billing, { tenant: TENANT_A })
    expect(snap.values['stripeKey']).toBe(SECRET)
    expect(snap.secretsSet.has('stripeKey')).toBe(true)
    await manager.set(billing, { stripeKey: null }, { tenant: TENANT_A })
    expect((await manager.snapshot(billing, { tenant: TENANT_A })).secretsSet.size).toBe(0)
  })

  test('a secret from a retired key reads as null and is logged by name', async () => {
    const { manager } = managerFor(engine)
    await manager.set(general, { mailKey: SECRET })
    const other = managerFor(engine, {
      encrypter: encrypter(`base64:${Buffer.alloc(32, 7).toString('base64')}`),
    })
    expect((await other.manager.get(general)).mailKey).toBeNull()
    expect(other.logger.messages()).toContain('settings.secret_unreadable')
    expect(other.logger.dump()).not.toContain(SECRET)
  })

  test('the payload is capped', async () => {
    const fields = Object.fromEntries(
      Array.from({ length: 80 }, (_, i) => [`f${i}`, s.string({ max: 1000 }).default('')]),
    )
    const wide = defineSettings('wide', { scope: 'app', fields })
    const { manager } = managerFor(engine)
    const patch = Object.fromEntries(Object.keys(fields).map((key) => [key, 'x'.repeat(1000)]))
    const error = await manager.set(wide, patch).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ValidationError)
    expect((error as ValidationError).issues[0]?.code).toBe('too_large')
  })

  test('odd stored data falls back to defaults, logged by key name only', async () => {
    const { manager, logger } = managerFor(engine)
    await manager.set(general, { siteName: 'Kept' })
    await engine.asOwner(
      `UPDATE settings SET payload = '{"v":1,"values":{"siteName":"Kept","itemsPerPage":"lots","gone":1},"secrets":{"mailKey":5}}'`,
    )
    expect(await manager.get(general)).toEqual({
      siteName: 'Kept',
      itemsPerPage: 25,
      mailKey: null,
    })
    expect(logger.messages()).toEqual(
      expect.arrayContaining([
        'settings.stored_value_invalid',
        'settings.stored_key_unknown',
        'settings.secret_unreadable',
      ]),
    )
    await engine.asOwner(`UPDATE settings SET payload = 'not json'`)
    expect((await manager.get(general)).siteName).toBe('My app')
    expect(logger.messages()).toContain('settings.payload_invalid')
    // The next write replaces the broken payload.
    await manager.set(general, { itemsPerPage: 50 })
    expect(await manager.get(general)).toMatchObject({ siteName: 'My app', itemsPerPage: 50 })
  })

  describe('cache', () => {
    test('reads are cached and a write invalidates them', async () => {
      const cacheStore = new MemoryStore()
      const { manager } = managerFor(engine, { cacheStore })
      await manager.get(general)
      expect(cacheStore.entries.size).toBe(1)
      await manager.set(general, { siteName: 'Fresh' })
      // Write-through: the new row is in the cache at once.
      expect(cacheStore.entries.size).toBe(1)
      expect([...cacheStore.entries.values()][0]).toMatchObject({ row: { revision: 1 } })
      expect((await manager.get(general)).siteName).toBe('Fresh')
      // A change behind the cache's back stays invisible until the entry goes: it is cached.
      await engine.asOwner(
        `UPDATE settings SET payload = '{"v":1,"values":{"siteName":"Behind"},"secrets":{}}'`,
      )
      expect((await manager.get(general)).siteName).toBe('Fresh')
      // A fresh read skips the cache.
      expect((await manager.get(general, {}, { fresh: true })).siteName).toBe('Behind')
    })

    test('a write whose cache put fails forgets the key instead', async () => {
      const cacheStore = new MemoryStore()
      const { manager } = managerFor(engine, { cacheStore })
      await manager.get(general)
      cacheStore.put = async () => {
        throw new Error('put failed')
      }
      await manager.set(general, { siteName: 'Changed' })
      expect(cacheStore.entries.size).toBe(0)
    })

    test('the cache never holds a decrypted secret, and tenants get their own view', async () => {
      const cacheStore = new MemoryStore()
      const { manager } = managerFor(engine, { cacheStore })
      await manager.set(billing, { stripeKey: SECRET }, { tenant: TENANT_A })
      await manager.get(billing, { tenant: TENANT_A })
      await manager.get(billing, { tenant: TENANT_B })
      expect(JSON.stringify(cacheStore.puts)).not.toContain(SECRET)
      const keys = [...cacheStore.entries.keys()]
      expect(keys.some((k) => k.startsWith(`t:${TENANT_A}:`))).toBe(true)
      expect(keys.some((k) => k.startsWith(`t:${TENANT_B}:`))).toBe(true)
      expect((await manager.get(billing, { tenant: TENANT_B })).stripeKey).toBeNull()
    })

    test('reads inside a transaction bypass the cache (a rollback must not leave a value behind)', async () => {
      const cacheStore = new MemoryStore()
      const { manager } = managerFor(engine, { cacheStore })
      await engine.connection
        .transaction(async () => {
          await manager.set(general, { siteName: 'Uncommitted' })
          expect((await manager.get(general)).siteName).toBe('Uncommitted')
          throw new Error('roll back')
        })
        .catch(() => undefined)
      expect(cacheStore.entries.size).toBe(0)
      expect((await manager.get(general)).siteName).toBe('My app')
    })

    test('a failing cache is bypassed and logged', async () => {
      const cacheStore = new MemoryStore()
      cacheStore.fail = true
      const { manager, logger } = managerFor(engine, { cacheStore })
      await manager.set(general, { siteName: 'Works' })
      expect((await manager.get(general)).siteName).toBe('Works')
      expect(logger.messages()).toContain('settings.cache_failed')
    })
  })
})

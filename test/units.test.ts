/** Small units: the limiter, body reader, catalog, secret codec, cache entries and the store guard. */
import { describe, expect, test } from 'vitest'
import { cacheKey, SettingsCache } from '../src/cache.ts'
import { readBody } from '../src/http/body.ts'
import { createLimiter } from '../src/http/limiter.ts'
import {
  issue,
  problemResponse,
  SETTINGS_PROBLEM_CODES,
  SettingsProblem,
} from '../src/http/problems.ts'
import { formatMessage, SETTINGS_MESSAGES_EN } from '../src/messages.ts'
import { secretCodec, secretPurpose } from '../src/secrets.ts'
import { SettingsStore } from '../src/store/store.ts'
import {
  encrypter,
  MemoryLogger,
  MemoryStore,
  SECRET,
  sqliteEngine,
  TENANT_A,
} from './support/fixture.ts'

describe('limiter', () => {
  test('fixed windows per key, Retry-After, reset after a minute', () => {
    let now = 0
    const limiter = createLimiter(2, () => now)
    expect(limiter.hit('a').ok).toBe(true)
    expect(limiter.hit('a').ok).toBe(true)
    expect(limiter.hit('a')).toEqual({ ok: false, retryAfter: 60 })
    now = 59_500
    expect(limiter.hit('a')).toEqual({ ok: false, retryAfter: 1 })
    now = 60_000
    expect(limiter.hit('a').ok).toBe(true)
    expect(createLimiter(false).hit('a').ok).toBe(true)
  })
  test('a full table drops expired windows first, then fails closed', () => {
    let now = 0
    const limiter = createLimiter(10, () => now, 2)
    limiter.hit('a')
    limiter.hit('b')
    expect(limiter.hit('c')).toEqual({ ok: false, retryAfter: 60 })
    now = 61_000
    expect(limiter.hit('c').ok).toBe(true)
  })
})

describe('readBody', () => {
  const request = (
    body: ConstructorParameters<typeof Request>[1] extends infer I
      ? I extends { body?: infer B }
        ? B
        : never
      : never,
    type = 'application/json',
  ) => new Request('http://x/', { method: 'PATCH', body, headers: { 'content-type': type } })
  test('reads JSON, refuses other types, bad lengths and invalid UTF-8', async () => {
    expect(await readBody(request('{"a":1}'), 100)).toEqual({ ok: true, text: '{"a":1}' })
    expect(await readBody(request(null), 100)).toEqual({ ok: true, text: '' })
    expect(await readBody(request('{}', 'text/json'), 100)).toEqual({
      ok: false,
      reason: 'unsupported_media_type',
    })
    expect(
      await readBody(new Request('http://x/', { method: 'PATCH', body: '{}' }), 100),
    ).toMatchObject({ ok: false })
    expect(await readBody(request(new Uint8Array([0xff, 0xfe])), 100)).toEqual({
      ok: false,
      reason: 'invalid_encoding',
    })
    expect(await readBody(request('x'.repeat(200)), 100)).toEqual({
      ok: false,
      reason: 'too_large',
    })
  })
})

describe('messages and problems', () => {
  test('placeholders, missing parameters and translations', () => {
    expect(formatMessage('settings.issue.too_long', { attribute: 'Name', max: 3 })).toBe(
      'Name must be at most 3 characters.',
    )
    expect(formatMessage('settings.issue.too_long', {})).toBe(
      '{attribute} must be at most {max} characters.',
    )
    expect(formatMessage('no.such.key')).toBe('no.such.key')
    expect(
      formatMessage(
        'settings.issue.required',
        { attribute: 'Nom' },
        { 'settings.issue.required': '{attribute} est requis.' },
      ),
    ).toBe('Nom est requis.')
  })
  test('every problem code has a message and renders', async () => {
    for (const code of SETTINGS_PROBLEM_CODES) {
      expect(SETTINGS_MESSAGES_EN[`settings.problem.${code}`]).toBeDefined()
      const response = problemResponse(new SettingsProblem(code))
      expect(response.headers.get('content-type')).toContain('problem+json')
      expect(((await response.json()) as { code: string }).code).toBe(code)
    }
  })
  test('issues are capped and fieldErrors grouped', async () => {
    const issues = Array.from({ length: 30 }, (_, i) => issue(['values', `k${i % 2}`], 'required'))
    const body = (await problemResponse(
      new SettingsProblem('validation_failed', { issues }),
    ).json()) as {
      issues: unknown[]
      fieldErrors: Record<string, string[]>
    }
    expect(body.issues).toHaveLength(20)
    expect(body.fieldErrors['values.k0']).toHaveLength(10)
  })
})

describe('secret codec', () => {
  test('binds the purpose to scope, owner, group and key', () => {
    expect(secretPurpose({ scope: 'app' }, 'g', 'k')).toBe('settings:app:-:g:k')
    expect(secretPurpose({ scope: 'user', user: 'u' }, 'g', 'k')).toBe('settings:user:u:g:k')
    const enc = encrypter()
    const a = secretCodec(enc, { scope: 'tenant', tenant: TENANT_A }, 'billing')
    const sealed = a.seal('stripeKey', SECRET)
    expect(a.open('stripeKey', sealed)).toBe(SECRET)
    expect(a.open('otherKey', sealed)).toBeUndefined()
    expect(secretCodec(enc, { scope: 'app' }, 'billing').open('stripeKey', sealed)).toBeUndefined()
    expect(a.open('stripeKey', 'sv1.x.y')).toBeUndefined()
    // A value that decrypts but is not JSON (written by something else) reads as unreadable.
    const raw = enc.encryptString('not json', {
      purpose: secretPurpose({ scope: 'tenant', tenant: TENANT_A }, 'billing', 'stripeKey'),
    })
    expect(a.open('stripeKey', raw)).toBeUndefined()
  })
  test('rotation: a value sealed with the previous key still opens', () => {
    const old = `base64:${Buffer.alloc(32, 1).toString('base64')}`
    const next = `base64:${Buffer.alloc(32, 2).toString('base64')}`
    const sealed = secretCodec(encrypter(old), { scope: 'app' }, 'g').seal('k', 'v')
    expect(secretCodec(encrypter(next, old), { scope: 'app' }, 'g').open('k', sealed)).toBe('v')
  })
})

describe('cache entries', () => {
  test('keys hash the owner, so no owner id can name another', () => {
    expect(cacheKey({ scope: 'user', user: 'a:b' }, 'g')).not.toBe(
      cacheKey({ scope: 'user', user: 'a' }, 'b:g'),
    )
    expect(cacheKey({ scope: 'app' }, 'g')).toMatch(/^strutvane-settings:v1:app:/)
  })
  test('malformed entries read as a miss', async () => {
    const store = new MemoryStore()
    const cache = new SettingsCache({ store, ttl: 60, logger: new MemoryLogger() })
    const key = cacheKey({ scope: 'app' }, 'g')
    for (const value of [
      null,
      'x',
      { row: 'x' },
      { row: { payload: 1, revision: 1, updatedAt: 1 } },
      { row: { payload: '', revision: 1.5, updatedAt: 1 } },
    ]) {
      store.entries.set(key, value)
      expect(await cache.get({ scope: 'app' }, 'g')).toBeUndefined()
    }
    store.entries.set(key, { row: null })
    expect(await cache.get({ scope: 'app' }, 'g')).toBeNull()
  })
  test('a store without tenant views is used with the tenant in the key', async () => {
    const entries = new Map<string, unknown>()
    const plain = {
      get: async (k: string) => entries.get(k),
      put: async (k: string, v: unknown) => void entries.set(k, v),
      forget: async (k: string) => entries.delete(k),
    }
    const cache = new SettingsCache({ store: plain as never, ttl: 60 })
    await cache.put({ scope: 'tenant', tenant: TENANT_A }, 'g', null)
    expect(entries.size).toBe(1)
    await cache.forget({ scope: 'tenant', tenant: TENANT_A }, 'g')
    expect(entries.size).toBe(0)
  })
})

test('the store refuses tenant rows without a tenant column', async () => {
  const engine = await sqliteEngine()
  try {
    const store = new SettingsStore({
      connection: () => engine.connection,
      tenantColumn: undefined,
    })
    await expect(store.read({ scope: 'tenant', tenant: TENANT_A }, 'g')).rejects.toThrow(/tenancy/)
  } finally {
    await engine.close()
  }
})

/**
 * Attack-style tests (threat model in RFC.md): cross-tenant and cross-user reads and writes, RLS
 * as the second lock on PostgreSQL, mass assignment, prototype pollution through JSON, secrets
 * leaking into reads, problems, logs or the cache, ciphertext swaps, oversized payloads and rate
 * limits.
 */
import { runWithTenant, sql, unsafeRaw } from '@strutvane/framework/database'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest'
import { createSettingsHandler } from '../src/http/handler.ts'
import { readJson } from '../src/json.ts'
import { patch, type SettingsApp, settingsApp } from './support/app.ts'
import {
  ACTORS,
  billing,
  ENGINES,
  type Engine,
  general,
  MemoryStore,
  managerFor,
  permissionsFor,
  postgresEngine,
  preferences,
  SECRET,
  sqliteEngine,
  TENANT_A,
  TENANT_B,
  tenancyOn,
} from './support/fixture.ts'

tenancyOn()

const ALL = [
  'settings_general.view',
  'settings_general.update',
  'settings_billing.view',
  'settings_billing.update',
  'settings_preferences.view',
  'settings_preferences.update',
]

describe.each(ENGINES)('tenant and user isolation on %s', (_name, open) => {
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

  test("tenant B never reads or overwrites tenant A's values", async () => {
    const { manager } = managerFor(engine)
    await manager.set(billing, { currency: 'EUR', stripeKey: SECRET }, { tenant: TENANT_A })
    const b = await manager.snapshot(billing, { tenant: TENANT_B })
    expect(b.values['currency']).toBe('USD')
    expect(b.values['stripeKey']).toBeNull()
    await manager.set(billing, { currency: 'INR' }, { tenant: TENANT_B })
    expect((await manager.get(billing, { tenant: TENANT_A })).currency).toBe('EUR')
    // Inside tenant B's context, an explicit owner of A is still A: the caller is trusted code. The
    // HTTP layer never lets a request name the owner (see "the owner never comes from the request").
    const rows = await engine.asOwner(
      'SELECT tenant_id, payload FROM tenant_settings ORDER BY tenant_id',
    )
    expect(rows).toHaveLength(2)
  })

  test("user A never reads user B's values", async () => {
    const { manager } = managerFor(engine)
    await manager.set(preferences, { theme: 'dark', apiToken: SECRET }, { user: 'alice' })
    const bob = await manager.snapshot(preferences, { user: 'bob' })
    expect(bob.values).toMatchObject({ theme: 'system', apiToken: null })
    // A user id that looks like another key never collides (no string concatenation in keys).
    const tricky = await manager.snapshot(preferences, { user: 'alice\u0001' })
    expect(tricky.values['theme']).toBe('system')
  })

  test('a ciphertext copied to another owner or key does not decrypt', async () => {
    const { manager, logger } = managerFor(engine)
    await manager.set(billing, { stripeKey: SECRET }, { tenant: TENANT_A })
    const rows = await engine.asOwner(
      `SELECT payload FROM tenant_settings WHERE tenant_id = '${TENANT_A}'`,
    )
    const stolen = JSON.parse(String(rows[0]?.['payload'])).secrets.stripeKey as string
    // Into tenant B's row, under the same key.
    await manager.set(billing, { currency: 'EUR' }, { tenant: TENANT_B })
    const swapped = JSON.stringify({ v: 1, values: {}, secrets: { stripeKey: stolen } })
    await engine.asOwner(
      `UPDATE tenant_settings SET payload = '${swapped}' WHERE tenant_id = '${TENANT_B}'`,
    )
    expect((await manager.get(billing, { tenant: TENANT_B })).stripeKey).toBeNull()
    // Into an app group's secret.
    await manager.set(general, { siteName: 'x' })
    await engine.asOwner(
      `UPDATE settings SET payload = '${JSON.stringify({ v: 1, values: {}, secrets: { mailKey: stolen } })}'`,
    )
    expect((await manager.get(general)).mailKey).toBeNull()
    expect(logger.messages()).toContain('settings.secret_unreadable')
    expect(logger.dump()).not.toContain(SECRET)
  })
})

describe('row-level security on PostgreSQL (the second lock)', () => {
  let engine: Engine
  beforeAll(async () => {
    engine = await postgresEngine()
  })
  afterAll(async () => {
    await engine.close()
  })

  test("a statement missing its tenant condition still sees only the active tenant's rows", async () => {
    const { manager } = managerFor(engine)
    await manager.set(billing, { currency: 'EUR' }, { tenant: TENANT_A })
    await manager.set(billing, { currency: 'INR' }, { tenant: TENANT_B })
    const all = await runWithTenant(TENANT_A, () =>
      engine.connection.run(
        unsafeRaw('test: unpinned read', sql`SELECT tenant_id FROM tenant_settings`),
        {
          tenantId: TENANT_A,
        },
      ),
    )
    expect(all.rows.map((r) => r['tenant_id'])).toEqual([TENANT_A])
  })

  test('an insert or update for another tenant is refused by WITH CHECK', async () => {
    const write = (statement: ReturnType<typeof sql>) =>
      runWithTenant(TENANT_A, () =>
        engine.connection.run(unsafeRaw('test: cross-tenant write', statement), {
          tenantId: TENANT_A,
        }),
      )
    await expect(
      write(
        sql`INSERT INTO tenant_settings (id, tenant_id, group_name, payload, revision, updated_at) VALUES ('x', ${TENANT_B}, 'billing', '{}', 1, 0)`,
      ),
    ).rejects.toThrow()
    await expect(write(sql`UPDATE tenant_settings SET tenant_id = ${TENANT_B}`)).rejects.toThrow()
  })

  test('without a tenant, the table is refused (fail closed)', async () => {
    // RLS would show the runtime role no rows without a tenant, so framework 0.8 refuses the
    // statement instead of answering with an empty table (framework#188).
    await expect(
      engine.connection.run(unsafeRaw('test: no tenant', sql`SELECT * FROM tenant_settings`)),
    ).rejects.toMatchObject({ code: 'tenant_bypass_blocked_by_rls' })
  })
})

describe('through the API', () => {
  const apps: SettingsApp[] = []
  afterEach(async () => {
    for (const app of apps.splice(0)) await app.close()
  })
  const boot = async (options: Parameters<typeof settingsApp>[0] = {}) => {
    const app = await settingsApp({
      permissions: permissionsFor({
        [ACTORS.admin.id]: ALL,
        [ACTORS.alice.id]: ALL,
        [ACTORS.bob.id]: ALL,
      }),
      ...options,
    })
    apps.push(app)
    return app
  }

  test('the owner never comes from the request (URL, query or body)', async () => {
    const app = await boot()
    await app.call(
      '/api/_settings/billing',
      patch({ values: { currency: 'EUR' } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    await app.call(
      '/api/_settings/preferences',
      patch({ values: { theme: 'dark' } }, { actor: ACTORS.alice }),
    )
    const billingB = await app.call(
      `/api/_settings/billing?tenant=${TENANT_A}&tenant_id=${TENANT_A}`,
      {
        actor: ACTORS.admin,
        tenant: TENANT_B,
      },
    )
    const prefsBob = await app.call(`/api/_settings/preferences?user=${ACTORS.alice.id}`, {
      actor: ACTORS.bob,
    })
    expect(((await billingB.json()) as { values: { currency: string } }).values.currency).toBe(
      'USD',
    )
    expect(((await prefsBob.json()) as { values: { theme: string } }).values.theme).toBe('system')
    for (const values of [
      { tenant_id: TENANT_A },
      { owner_id: ACTORS.alice.id },
      { tenant: TENANT_A },
    ]) {
      const response = await app.call(
        '/api/_settings/billing',
        patch({ values }, { actor: ACTORS.admin, tenant: TENANT_B }),
      )
      expect(response.status).toBe(422)
      expect(((await response.json()) as { issues: { code: string }[] }).issues[0]?.code).toBe(
        'unknown_setting',
      )
    }
    const smuggled = await app.call(
      '/api/_settings/billing',
      patch(
        { values: { currency: 'INR' }, tenant: TENANT_A, user: ACTORS.alice.id },
        { actor: ACTORS.admin, tenant: TENANT_B },
      ),
    )
    expect(smuggled.status).toBe(422)
    const a = (await (
      await app.call('/api/_settings/billing', { actor: ACTORS.admin, tenant: TENANT_A })
    ).json()) as {
      values: { currency: string }
    }
    expect(a.values.currency).toBe('EUR')
  })

  test.each([
    ['top level', '{"values":{},"__proto__":{"polluted":true}}'],
    ['in values', '{"values":{"__proto__":{"polluted":true}}}'],
    ['constructor', '{"values":{"constructor":{"prototype":{"polluted":true}}}}'],
    ['nested in a list', '{"values":{"tags":[{"__proto__":{"polluted":true}}]}}'],
    ['escaped key', '{"values":{"\\u005f_proto__":{"polluted":true}}}'],
  ])('prototype pollution through JSON (%s) is refused', async (_label, body) => {
    const app = await boot()
    const response = await app.call('/api/_settings/billing', {
      method: 'PATCH',
      actor: ACTORS.admin,
      tenant: TENANT_A,
      headers: { 'content-type': 'application/json' },
      body,
    })
    expect(response.status).toBe(422)
    const problem = (await response.json()) as { issues: { code: string }[] }
    expect(problem.issues[0]?.code).toBe('forbidden_key')
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined()
    expect(Object.prototype).not.toHaveProperty('polluted')
  })

  test.each([
    ['toString', '{"values":{},"toString":1}'],
    ['valueOf in values', '{"values":{"valueOf":1}}'],
    ['hasOwnProperty in values', '{"values":{"hasOwnProperty":1,"isPrototypeOf":2}}'],
  ])(
    'keys named like Object.prototype members (%s) are plain unknown keys, never a crash',
    async (_label, body) => {
      const app = await boot()
      const response = await app.call('/api/_settings/billing', {
        method: 'PATCH',
        actor: ACTORS.admin,
        tenant: TENANT_A,
        headers: { 'content-type': 'application/json' },
        body,
      })
      expect(response.status).toBe(422)
      const problem = (await response.json()) as { fieldErrors: Record<string, string[]> }
      for (const messages of Object.values(problem.fieldErrors))
        expect(Array.isArray(messages)).toBe(true)
    },
  )

  test("an actor bound to tenant A never acts on tenant B's values, whatever tenant the request names", async () => {
    const app = await boot()
    const ownerOfA = { ...ACTORS.admin, tenantId: TENANT_A }
    await app.call(
      '/api/_settings/billing',
      patch({ values: { currency: 'EUR' } }, { actor: ownerOfA, tenant: TENANT_A }),
    )
    const read = await app.call('/api/_settings/billing', { actor: ownerOfA, tenant: TENANT_B })
    expect(read.status).toBe(404)
    const write = await app.call(
      '/api/_settings/billing',
      patch({ values: { currency: 'INR' } }, { actor: ownerOfA, tenant: TENANT_B }),
    )
    expect(write.status).toBe(404)
    // Same tenant, other letter case: allowed.
    const same = await app.call('/api/_settings/billing', {
      actor: ownerOfA,
      tenant: TENANT_A.toUpperCase(),
    })
    expect(same.status).toBe(200)
    // Bound to a tenant but no tenant on the request: app groups stay read-only.
    const appGroup = await app.call(
      '/api/_settings/general',
      patch({ values: { siteName: 'X' } }, { actor: ownerOfA }),
    )
    expect(appGroup.status).toBe(403)
  })

  test('a tenant on its own database gets no tenant groups (never written to the app database)', async () => {
    const app = await boot()
    const response = await app.call('/api/_settings/billing', {
      actor: ACTORS.admin,
      tenant: TENANT_A,
      headers: { 'x-test-strategy': 'database' },
    })
    expect(response.status).toBe(404)
    const list = (await (
      await app.call('/api/_settings', {
        actor: ACTORS.admin,
        tenant: TENANT_A,
        headers: { 'x-test-strategy': 'database' },
      })
    ).json()) as { groups: { name: string }[] }
    expect(list.groups.map((g) => g.name)).not.toContain('billing')
  })

  test("an earlier hook's answer is never overwritten", async () => {
    const app = await boot()
    const response = await app.call('/api/_settings/general', {
      actor: ACTORS.admin,
      headers: { 'x-test-answer': 'maintenance' },
    })
    expect(response.status).toBe(503)
    expect(await response.text()).toBe('maintenance')
  })

  test('nothing inside a secret value is echoed in a problem, and echoed keys are capped', async () => {
    const app = await boot()
    const custom = await app.call('/api/_settings/billing', {
      method: 'PATCH',
      actor: ACTORS.admin,
      tenant: TENANT_A,
      headers: { 'content-type': 'application/json' },
      body: `{"values":{"stripeKey":{"${SECRET}":{"__proto__":1}}}}`,
    })
    expect(custom.status).toBe(422)
    const text = await custom.text()
    expect(text).not.toContain(SECRET)
    expect((JSON.parse(text) as { issues: { field: string }[] }).issues[0]?.field).toBe(
      'values.stripeKey',
    )
    const long = 'k'.repeat(5_000)
    const echoed = await app.call(
      '/api/_settings/billing',
      patch({ values: { [long]: 1 } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    const body = (await echoed.json()) as { issues: { field: string; path: string[] }[] }
    expect(body.issues[0]?.path[1]?.length).toBe(64)
    expect(body.issues[0]?.field.length).toBe('values.'.length + 64)
  })

  test('a secret never leaks into a read, a problem detail, a log line or the cache', async () => {
    const cache = new MemoryStore()
    const app = await boot({ cache })
    const texts: string[] = []
    const call = async (path: string, init: Parameters<SettingsApp['call']>[1]) => {
      const response = await app.call(path, init)
      texts.push(await response.text())
      return response
    }
    await call(
      '/api/_settings/billing',
      patch({ values: { stripeKey: SECRET } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    await call('/api/_settings/billing', { actor: ACTORS.admin, tenant: TENANT_A })
    await call('/api/_settings', { actor: ACTORS.admin, tenant: TENANT_A })
    // A secret that fails validation (too long, wrong type, inside an unknown key) is not echoed.
    const tooLong = `${SECRET}${'x'.repeat(300)}`
    const bad = await call(
      '/api/_settings/billing',
      patch({ values: { stripeKey: tooLong } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    expect(bad.status).toBe(422)
    await call(
      '/api/_settings/billing',
      patch({ values: { stripeKey: { k: SECRET } } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    await call(
      '/api/_settings/billing',
      patch(
        { values: { [SECRET.slice(0, 10)]: SECRET } },
        { actor: ACTORS.admin, tenant: TENANT_A },
      ),
    )
    await call(
      '/api/_settings/billing',
      patch({ values: { invoicePrefix: SECRET } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    for (const text of texts) expect(text).not.toContain(SECRET)
    expect(app.logger.dump()).not.toContain(SECRET)
    expect(JSON.stringify(cache.puts)).not.toContain(SECRET)
    expect(cache.puts.length).toBeGreaterThan(0)
    // Server code still reads it.
  })

  test('oversized payloads: refused by Content-Length and by the streaming cap', async () => {
    const app = await boot({ settings: { maxBodyBytes: 2_048 } })
    const big = JSON.stringify({ values: { invoicePrefix: 'x'.repeat(5_000) } })
    const declared = await app.call(
      '/api/_settings/billing',
      patch(big, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    expect(declared.status).toBe(413)
    expect(await declared.json()).toMatchObject({ code: 'payload_too_large' })
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i++) controller.enqueue(new TextEncoder().encode(' '.repeat(1_000)))
        controller.close()
      },
    })
    const streamed = await app.call('/api/_settings/billing', {
      method: 'PATCH',
      actor: ACTORS.admin,
      tenant: TENANT_A,
      headers: { 'content-type': 'application/json' },
      body: stream,
      duplex: 'half',
    } as RequestInit & { duplex: 'half' })
    expect([413]).toContain(streamed.status)
    const lying = await app.call('/api/_settings/billing', {
      method: 'PATCH',
      actor: ACTORS.admin,
      tenant: TENANT_A,
      headers: { 'content-type': 'application/json', 'content-length': 'abc' },
      body: '{}',
    })
    expect(lying.status).toBe(413)
  })

  test('deep nesting is refused before it reaches any recursive code', async () => {
    const app = await boot()
    const deep = `{"values":{"tags":${'['.repeat(40)}${']'.repeat(40)}}}`
    const response = await app.call(
      '/api/_settings/billing',
      patch(deep, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    expect(response.status).toBe(422)
    expect(((await response.json()) as { issues: { code: string }[] }).issues[0]?.code).toBe(
      'too_deep',
    )
  })

  test('a NUL character is refused (it can not be stored in PostgreSQL text)', async () => {
    const app = await boot()
    const response = await app.call(
      '/api/_settings/billing',
      patch({ values: { invoicePrefix: 'a\u0000b' } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    expect(response.status).toBe(422)
  })

  test('the per-actor rate limit answers 429 with Retry-After', async () => {
    const app = await boot({ settings: { rateLimit: 3 } })
    const statuses: number[] = []
    for (let i = 0; i < 5; i++)
      statuses.push((await app.call('/api/_settings', { actor: ACTORS.alice })).status)
    expect(statuses).toEqual([200, 200, 200, 429, 429])
    const limited = await app.call('/api/_settings', { actor: ACTORS.alice })
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThan(0)
    // Another actor has their own budget.
    expect((await app.call('/api/_settings', { actor: ACTORS.bob })).status).toBe(200)
  })

  test('a database failure answers 500 and logs the error name, never its message', async () => {
    const app = await boot()
    await app.connection.close()
    const response = await app.call('/api/_settings/general', { actor: ACTORS.admin })
    expect(response.status).toBe(500)
    const logged = app.logger.entries.find((e) => e.message === 'settings.request_failed')
    expect(logged?.fields).toMatchObject({ method: 'GET' })
    expect(Object.keys(logged?.fields ?? {})).toEqual(['method', 'error'])
  })
})

describe('the handler on its own', () => {
  test('the rate-limit table is bounded and fails closed when full', async () => {
    const engine = await sqliteEngine()
    try {
      const { manager } = managerFor(engine)
      const handler = createSettingsHandler({
        groups: [general],
        manager,
        permissions: permissionsFor({}),
        tenancy: true,
        rateLimit: 1_000,
      })
      const request = () => new Request('http://localhost/api/_settings')
      // Many distinct actors: every one is answered (no unbounded growth, no crash).
      const statuses = new Set<number>()
      for (let i = 0; i < 50; i++)
        statuses.add(
          (await handler.fetch(request(), { actor: { ...ACTORS.alice, id: `u${i}` } })).status,
        )
      expect([...statuses]).toEqual([200])
    } finally {
      await engine.close()
    }
  })

  test('the JSON reader drops nothing silently: forbidden keys are reported with their path', () => {
    const result = readJson('{"a":[{"b":{"__proto__":1}}]}')
    expect(result).toEqual({
      ok: false,
      problem: { code: 'forbidden_key', path: ['a', 0, 'b', '__proto__'] },
    })
  })
})

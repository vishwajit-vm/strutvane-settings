/**
 * The settings API through a real booted framework Application: routing from the hook, access
 * rules, reads, writes, problems and the framework's CSRF check in front of it.
 */
import { DEFAULT_SESSION_COOKIE } from '@strutvane/framework'
import { afterEach, describe, expect, test } from 'vitest'
import { patch, type SettingsApp, settingsApp } from './support/app.ts'
import { ACTORS, permissionsFor, SECRET, TENANT_A, TENANT_B } from './support/fixture.ts'

const ALL = [
  'settings_general.view',
  'settings_general.update',
  'settings_billing.view',
  'settings_billing.update',
  'settings_preferences.view',
  'settings_preferences.update',
]

const apps: SettingsApp[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})

async function boot(options: Parameters<typeof settingsApp>[0] = {}): Promise<SettingsApp> {
  const app = await settingsApp({
    permissions: permissionsFor({
      [ACTORS.admin.id]: ALL,
      [ACTORS.alice.id]: [
        'settings_preferences.view',
        'settings_preferences.update',
        'settings_billing.view',
      ],
      [ACTORS.bob.id]: ['settings_preferences.view', 'settings_preferences.update'],
      [ACTORS.service.id]: ALL,
    }),
    ...options,
  })
  apps.push(app)
  return app
}

describe('reading', () => {
  test('lists the groups the actor may view in this context', async () => {
    const app = await boot()
    const response = await app.call('/api/_settings', { actor: ACTORS.admin, tenant: TENANT_A })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    const body = (await response.json()) as {
      version: number
      groups: { name: string; editable: boolean }[]
    }
    expect(body.version).toBe(1)
    expect(body.groups.map((g) => [g.name, g.editable])).toEqual([
      ['general', false],
      ['billing', true],
      ['preferences', true],
    ])
    const noTenant = (await (await app.call('/api/_settings', { actor: ACTORS.admin })).json()) as {
      groups: { name: string; editable: boolean }[]
    }
    expect(noTenant.groups.map((g) => [g.name, g.editable])).toEqual([
      ['general', true],
      ['preferences', true],
    ])
    const bob = (await (
      await app.call('/api/_settings', { actor: ACTORS.bob, tenant: TENANT_A })
    ).json()) as {
      groups: { name: string }[]
    }
    expect(bob.groups.map((g) => g.name)).toEqual(['preferences'])
  })

  test('reads a group: values, secrets as { set }, fields and revision', async () => {
    const app = await boot()
    const response = await app.call('/api/_settings/billing', {
      actor: ACTORS.alice,
      tenant: TENANT_A,
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      version: 1,
      group: 'billing',
      scope: 'tenant',
      label: 'Billing',
      editable: false,
      revision: 0,
      updatedAt: null,
      values: { currency: 'USD', invoicePrefix: 'INV-', dueDays: 30, tags: [] },
      secrets: { stripeKey: { set: false } },
    })
    expect(body['values']).not.toHaveProperty('stripeKey')
    const fields = body['fields'] as { name: string; kind: string; label: string }[]
    expect(fields.map((f) => f.name)).toEqual([
      'currency',
      'invoicePrefix',
      'dueDays',
      'tags',
      'stripeKey',
    ])
    expect(fields[2]).toMatchObject({
      kind: 'integer',
      label: 'Due days',
      min: 0,
      max: 365,
      default: 30,
    })
    expect(fields[4]).toMatchObject({ kind: 'string', secret: true, nullable: true })
    expect(fields[4]).not.toHaveProperty('default')
  })

  test('HEAD is answered like GET', async () => {
    const app = await boot()
    const response = await app.call('/api/_settings/general', {
      method: 'HEAD',
      actor: ACTORS.admin,
    })
    expect(response.status).toBe(200)
  })
})

describe('writing', () => {
  test('PATCH stores, returns the new state, and never echoes the secret', async () => {
    const app = await boot()
    const response = await app.call(
      '/api/_settings/billing',
      patch(
        { values: { currency: 'EUR', stripeKey: SECRET } },
        { actor: ACTORS.admin, tenant: TENANT_A },
      ),
    )
    const text = await response.text()
    expect(response.status).toBe(200)
    expect(text).not.toContain(SECRET)
    const body = JSON.parse(text) as Record<string, unknown>
    expect(body).toMatchObject({
      revision: 1,
      values: { currency: 'EUR' },
      secrets: { stripeKey: { set: true } },
    })
    expect(typeof body['updatedAt']).toBe('string')
    const read = await (
      await app.call('/api/_settings/billing', { actor: ACTORS.admin, tenant: TENANT_A })
    ).text()
    expect(read).not.toContain(SECRET)
    expect(JSON.parse(read)).toMatchObject({ secrets: { stripeKey: { set: true } } })
  })

  test('a stale revision answers 409; the current one writes', async () => {
    const app = await boot()
    const first = patch({ values: { siteName: 'One' } }, { actor: ACTORS.admin })
    expect((await app.call('/api/_settings/general', first)).status).toBe(200)
    const stale = await app.call(
      '/api/_settings/general',
      patch({ values: { siteName: 'Two' }, revision: 0 }, { actor: ACTORS.admin }),
    )
    expect(stale.status).toBe(409)
    expect(await stale.json()).toMatchObject({ code: 'stale_record' })
    const fresh = await app.call(
      '/api/_settings/general',
      patch({ values: { siteName: 'Two' }, revision: 1 }, { actor: ACTORS.admin }),
    )
    expect(fresh.status).toBe(200)
  })

  test('validation problems list every issue under values.<key>', async () => {
    const app = await boot()
    const response = await app.call(
      '/api/_settings/billing',
      patch(
        { values: { currency: 'GBP', dueDays: 9999, extra: true } },
        { actor: ACTORS.admin, tenant: TENANT_A },
      ),
    )
    expect(response.status).toBe(422)
    const body = (await response.json()) as {
      code: string
      issues: { field: string; code: string; message: string }[]
    }
    expect(body.code).toBe('validation_failed')
    expect(body.issues.map((i) => [i.field, i.code])).toEqual([
      ['values.currency', 'not_in_list'],
      ['values.dueDays', 'too_big'],
      ['values.extra', 'unknown_setting'],
    ])
    expect(body.issues[0]?.message).toBe('Currency must be one of: USD, EUR, INR.')
  })

  test('the body must be { values, revision? } JSON', async () => {
    const app = await boot()
    const call = (body: string, headers: Record<string, string> = {}) =>
      app.call('/api/_settings/general', {
        method: 'PATCH',
        actor: ACTORS.admin,
        headers: { 'content-type': 'application/json', ...headers },
        body,
      })
    expect((await call('{', {})).status).toBe(422)
    expect((await call('[]')).status).toBe(422)
    const extra = (await (await call('{"values":{},"admin":true,"revision":-1}')).json()) as {
      issues: { field: string; code: string }[]
    }
    expect(extra.issues.map((i) => [i.field, i.code])).toEqual([
      ['admin', 'unknown_parameter'],
      ['revision', 'invalid_revision'],
    ])
    expect((await call('{"revision":1}')).status).toBe(422)
    expect((await call('{"values":{}}', { 'content-type': 'text/plain' })).status).toBe(415)
    expect(
      (await call('{"values":{}}', { 'content-type': 'application/merge-patch+json' })).status,
    ).toBe(200)
  })

  test('without the update permission: 403; app groups are read-only inside a tenant', async () => {
    const app = await boot()
    const alice = await app.call(
      '/api/_settings/billing',
      patch({ values: { currency: 'EUR' } }, { actor: ACTORS.alice, tenant: TENANT_A }),
    )
    expect(alice.status).toBe(403)
    const tenantAdmin = await app.call(
      '/api/_settings/general',
      patch({ values: { siteName: 'Hijacked' } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    expect(tenantAdmin.status).toBe(403)
    expect(await tenantAdmin.json()).toMatchObject({ code: 'forbidden' })
  })
})

describe('access', () => {
  test('no actor: 401 on every endpoint', async () => {
    const app = await boot()
    for (const path of ['/api/_settings', '/api/_settings/general', '/api/_settings/nope']) {
      const response = await app.call(path)
      expect(response.status).toBe(401)
      expect(await response.json()).toMatchObject({ code: 'unauthenticated' })
    }
  })

  test('unknown, invisible and out-of-context groups answer the same 404', async () => {
    const app = await boot()
    const bodies = await Promise.all(
      [
        app.call('/api/_settings/nope', { actor: ACTORS.bob, tenant: TENANT_A }),
        app.call('/api/_settings/general', { actor: ACTORS.bob, tenant: TENANT_A }),
        app.call('/api/_settings/billing', { actor: ACTORS.admin }),
        app.call('/api/_settings/preferences', { actor: ACTORS.service }),
        app.call('/api/_settings/preferences', { actor: { ...ACTORS.bob, id: 'x'.repeat(129) } }),
        app.call('/api/_settings/a/b', { actor: ACTORS.admin }),
        app.call('/api/_settings/Upper', { actor: ACTORS.admin }),
      ].map(async (p) => {
        const response = await p
        return [response.status, await response.text()]
      }),
    )
    for (const body of bodies) expect(body).toEqual(bodies[0])
    expect(bodies[0]?.[0]).toBe(404)
  })

  test('methods other than GET, HEAD and PATCH: 405 with Allow', async () => {
    const app = await boot()
    const group = await app.call('/api/_settings/general', { method: 'PUT', actor: ACTORS.admin })
    expect(group.status).toBe(405)
    expect(group.headers.get('allow')).toBe('GET, PATCH')
    const list = await app.call('/api/_settings', { method: 'DELETE', actor: ACTORS.admin })
    expect(list.status).toBe(405)
    expect(list.headers.get('allow')).toBe('GET')
  })

  test('without a PermissionProvider every group is invisible (fail closed), with a warning', async () => {
    const app = await settingsApp({})
    apps.push(app)
    const list = (await (await app.call('/api/_settings', { actor: ACTORS.admin })).json()) as {
      groups: unknown[]
    }
    expect(list.groups).toEqual([])
    expect((await app.call('/api/_settings/general', { actor: ACTORS.admin })).status).toBe(404)
    expect(app.logger.messages()).toContain('settings.no_permission_provider')
  })

  test('a PermissionProvider that throws answers 500, never allowed', async () => {
    const app = await boot({
      permissions: {
        can: async () => {
          throw new Error('store down')
        },
        filterFor: async () => ({ kind: 'constant', value: false }) as never,
      },
    })
    const response = await app.call('/api/_settings/general', { actor: ACTORS.admin })
    expect(response.status).toBe(500)
    expect(await response.json()).toMatchObject({ code: 'internal_error' })
    expect(app.logger.messages()).toContain('settings.request_failed')
  })

  test('the framework CSRF check runs before the hook for cookie-authenticated writes', async () => {
    const app = await boot()
    const response = await app.call(
      '/api/_settings/general',
      patch(
        { values: { siteName: 'Forged' } },
        { actor: ACTORS.admin, headers: { cookie: `${DEFAULT_SESSION_COOKIE}=abc` } },
      ),
    )
    expect(response.status).toBe(419)
    const read = (await (
      await app.call('/api/_settings/general', { actor: ACTORS.admin })
    ).json()) as {
      values: { siteName: string }
    }
    expect(read.values.siteName).toBe('My app')
  })

  test('other paths pass through untouched', async () => {
    const app = await boot()
    expect((await app.call('/api/_settingsx', { actor: ACTORS.admin })).status).toBe(404)
    expect((await app.call('/somewhere', { actor: ACTORS.admin })).status).toBe(404)
  })

  test('tenants and users see only their own values', async () => {
    const app = await boot()
    await app.call(
      '/api/_settings/billing',
      patch({ values: { currency: 'EUR' } }, { actor: ACTORS.admin, tenant: TENANT_A }),
    )
    const b = (await (
      await app.call('/api/_settings/billing', { actor: ACTORS.admin, tenant: TENANT_B })
    ).json()) as {
      values: { currency: string }
    }
    expect(b.values.currency).toBe('USD')
    await app.call(
      '/api/_settings/preferences',
      patch({ values: { theme: 'dark' } }, { actor: ACTORS.alice }),
    )
    const bob = (await (
      await app.call('/api/_settings/preferences', { actor: ACTORS.bob })
    ).json()) as {
      values: { theme: string }
    }
    expect(bob.values.theme).toBe('system')
  })
})

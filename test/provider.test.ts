/** The provider's boot checks and config reading, with a real Application. */
import { DatabaseConnectionToken } from '@strutvane/framework'
import { afterEach, describe, expect, test } from 'vitest'
import { readConfig } from '../src/config.ts'
import { defineSettings } from '../src/define.ts'
import { s } from '../src/fields.ts'
import { createSettingsProvider, tenancyOf } from '../src/provider.ts'
import { SettingsGroupsToken, SettingsToken } from '../src/tokens.ts'
import { type SettingsApp, settingsApp } from './support/app.ts'
import { ACTORS, general, MemoryStore, permissionsFor, preferences } from './support/fixture.ts'

const apps: SettingsApp[] = []
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close()
})
const boot = async (options: Parameters<typeof settingsApp>[0]) => {
  const app = await settingsApp(options)
  apps.push(app)
  return app
}

describe('boot', () => {
  test('binds the service and serves the API', async () => {
    const app = await boot({ cache: new MemoryStore() })
    const manager = app.app.make(SettingsToken)
    await manager.set(general, { siteName: 'From code' })
    expect((await manager.get(general)).siteName).toBe('From code')
  })

  test('http: false binds the service but serves nothing', async () => {
    const app = await boot({
      settings: { http: false },
      permissions: permissionsFor({ [ACTORS.admin.id]: ['settings_general.view'] }),
    })
    expect((await app.call('/api/_settings', { actor: ACTORS.admin })).status).toBe(404)
    expect(app.app.make(SettingsToken)).toBeDefined()
  })

  test('a custom path', async () => {
    const app = await boot({ settings: { path: '/api/_prefs' }, permissions: permissionsFor({}) })
    expect((await app.call('/api/_prefs', { actor: ACTORS.admin })).status).toBe(200)
  })

  test('a tenant group without tenancy fails the boot', async () => {
    await expect(boot({ tenancy: false })).rejects.toThrow(/tenancy is off/)
  })

  test('app and user groups work without tenancy', async () => {
    const app = await boot({ tenancy: false, groups: [general, preferences] })
    expect((await app.app.make(SettingsToken).get(preferences, { user: 'u' })).theme).toBe('system')
  })

  test('no database fails the service, saying what to bind', () => {
    const bindings = new Map<unknown, () => unknown>()
    const fake = {
      settings: {},
      container: {
        has: (token: unknown) => bindings.has(token),
        singleton: (token: unknown, factory: () => unknown) => bindings.set(token, factory),
      },
      make: (token: unknown) => bindings.get(token)?.(),
    }
    createSettingsProvider({ groups: [general] }).register(fake as never)
    expect(() => fake.make(SettingsToken)).toThrow(/DatabaseConnectionToken/)
  })

  test('duplicate group names and bad defaults fail the boot', async () => {
    await expect(boot({ groups: [general, general] })).rejects.toThrow(/Two settings groups/)
    const bad = defineSettings('bad', {
      scope: 'app',
      fields: { l: s.list(s.integer({ max: 1 })).default([5]) },
    })
    await expect(boot({ groups: [bad] })).rejects.toThrow(/does not pass/)
  })

  test('an invalid config/settings.ts fails the boot', async () => {
    await expect(boot({ settings: { rateLimt: false } })).rejects.toThrow(
      /unknown setting "rateLimt"/,
    )
  })

  test('groups can come from the container', async () => {
    const provider = createSettingsProvider()
    expect(provider.name).toBe('@strutvane/settings')
    const app = await boot({ groups: [general] })
    expect(app.app.container.has(SettingsGroupsToken)).toBe(false)
    expect(app.app.container.has(DatabaseConnectionToken)).toBe(true)
  })
})

describe('readConfig', () => {
  const read = (settings: unknown) => readConfig({ settings: { settings } })
  test('absent is the defaults; known keys are read', () => {
    expect(readConfig({ settings: {} })).toEqual({})
    expect(
      read({
        http: false,
        path: '/x/_s',
        cacheTtl: 0,
        cacheStore: 'redis',
        rateLimit: false,
        maxBodyBytes: 2048,
      }),
    ).toEqual({
      http: false,
      path: '/x/_s',
      cacheTtl: 0,
      cacheStore: 'redis',
      rateLimit: false,
      maxBodyBytes: 2048,
    })
  })
  test.each([
    [[], /must export an object/],
    ['x', /must export an object/],
    [{ http: 'yes' }, /"http"/],
    [{ path: 'api/_s' }, /"path"/],
    [{ path: '/api/_s/' }, /"path"/],
    [{ path: '/api' }, /dedicated path/],
    [{ path: '/api/settings' }, /dedicated path/],
    [{ path: '/' }, /"path"/],
    [{ path: '/_' }, /dedicated path/],
    [{ cacheTtl: -1 }, /"cacheTtl"/],
    [{ cacheTtl: 1.5 }, /"cacheTtl"/],
    [{ maxBodyBytes: 10 }, /"maxBodyBytes"/],
    [{ cacheStore: '' }, /"cacheStore"/],
    [{ rateLimit: true }, /"rateLimit"/],
    [{ rateLimit: 0 }, /"rateLimit"/],
  ])('refuses %j', (value, message) => {
    expect(() => read(value)).toThrow(message)
  })
})

test('tenancyOf reads config/tenancy.ts', () => {
  expect(tenancyOf({ settings: {} })).toBeUndefined()
  expect(tenancyOf({ settings: { tenancy: { enabled: false } } })).toBeUndefined()
  expect(tenancyOf({ settings: { tenancy: { enabled: true } } })).toBe('tenant_id')
  expect(tenancyOf({ settings: { tenancy: { enabled: true, column: 'team_id' } } })).toBe('team_id')
  expect(() =>
    tenancyOf({ settings: { tenancy: { enabled: true, column: 'Team; DROP' } } }),
  ).toThrow(/column/)
})

/** `defineSettings()` and the group checks. */
import { describe, expect, test } from 'vitest'
import {
  checkGroupDefaults,
  checkUniqueNames,
  defineSettings,
  humanize,
  MAX_FIELDS,
  SettingsDefinitionError,
} from '../src/define.ts'
import { s } from '../src/fields.ts'

describe('defineSettings', () => {
  test('builds a frozen group with defaults, secrets and permissions', () => {
    const group = defineSettings('billing', {
      scope: 'tenant',
      description: 'Money',
      fields: { currency: s.enum(['USD']).default('USD'), key: s.string().nullable().secret() },
    })
    expect(group).toMatchObject({
      name: 'billing',
      scope: 'tenant',
      label: 'Billing',
      description: 'Money',
      http: true,
      permissions: { view: 'settings_billing.view', update: 'settings_billing.update' },
      keys: ['currency', 'key'],
    })
    expect([...group.secretKeys]).toEqual(['key'])
    expect({ ...group.defaults }).toEqual({ currency: 'USD', key: null })
    expect(Object.isFrozen(group)).toBe(true)
    expect(Object.getPrototypeOf(group.defaults)).toBeNull()
    expect(Object.getPrototypeOf(group.fields)).toBeNull()
    expect((group.fields as Record<string, unknown>)['toString']).toBeUndefined()
  })

  test('takes custom permissions, a label and http: false', () => {
    const group = defineSettings('prefs', {
      scope: 'user',
      label: 'My preferences',
      http: false,
      permissions: { view: 'profile.view' },
      fields: { theme: s.string().default('light') },
    })
    expect(group.permissions).toEqual({ view: 'profile.view', update: 'settings_prefs.update' })
    expect(group.label).toBe('My preferences')
    expect(group.http).toBe(false)
  })

  test.each([['Billing'], ['1billing'], ['bill-ing'], ['x'.repeat(49)], ['']])(
    'refuses the group name %j',
    (name) => {
      expect(() =>
        defineSettings(name, { scope: 'app', fields: { a: s.string().default('') } }),
      ).toThrow(SettingsDefinitionError)
    },
  )

  test.each([['__proto__'], ['constructor'], ['prototype'], ['1a'], ['a-b'], ['a'.repeat(65)]])(
    'refuses the field name %j',
    (key) => {
      const fields = JSON.parse(`{${JSON.stringify(key)}:0}`) as Record<string, unknown>
      fields[key] = s.string().default('')
      expect(() => defineSettings('g', { scope: 'app', fields: fields as never })).toThrow(
        /field name/,
      )
    },
  )

  test('refuses bad shapes', () => {
    expect(() =>
      defineSettings('g', { scope: 'global' as never, fields: { a: s.string().default('') } }),
    ).toThrow(/scope/)
    expect(() => defineSettings('g', { scope: 'app', fields: [] as never })).toThrow(
      /fields must be/,
    )
    expect(() => defineSettings('g', { scope: 'app', fields: {} })).toThrow(/no fields/)
    expect(() => defineSettings('g', { scope: 'app', fields: { a: 'x' as never } })).toThrow(
      /s\.\*/,
    )
    expect(() => defineSettings('g', { scope: 'app', fields: { a: s.string() as never } })).toThrow(
      /no default/,
    )
    expect(() =>
      defineSettings('g', { scope: 'app', fields: { a: s.integer({ max: 1 }).default(5) } }),
    ).toThrow(/does not pass/)
    const many = Object.fromEntries(
      Array.from({ length: MAX_FIELDS + 1 }, (_, i) => [`f${i}`, s.string().default('')]),
    )
    expect(() => defineSettings('g', { scope: 'app', fields: many })).toThrow(/split it/i)
    expect(() =>
      defineSettings('g', {
        scope: 'app',
        permissions: { view: 'nodot' as never },
        fields: { a: s.string().default('') },
      }),
    ).toThrow(/permission/)
  })

  test('asynchronous defaults are checked at boot', async () => {
    const group = defineSettings('g', {
      scope: 'app',
      fields: { tags: s.list(s.string({ max: 1 })).default(['toolong']) },
    })
    await expect(checkGroupDefaults([group])).rejects.toThrow(/does not pass/)
    const ok = defineSettings('h', {
      scope: 'app',
      fields: { tags: s.list(s.string()).default(['a']) },
    })
    await expect(checkGroupDefaults([ok])).resolves.toBeUndefined()
  })

  test('two groups with one name are refused', () => {
    const a = defineSettings('same', { scope: 'app', fields: { a: s.string().default('') } })
    expect(() => checkUniqueNames([a, a])).toThrow(/Two settings groups/)
    expect(() => checkUniqueNames([a])).not.toThrow()
  })
})

test('humanize', () => {
  expect(humanize('invoicePrefix')).toBe('Invoice prefix')
  expect(humanize('due_days')).toBe('Due days')
  expect(humanize('apiURL')).toBe('Api url')
})

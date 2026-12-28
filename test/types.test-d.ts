/**
 * Type-level tests: misuse of the definition API fails to compile (checked by `tsc` and by
 * vitest's typecheck mode). Each `@ts-expect-error` must stay an error, or the build fails.
 */
import { describe, expectTypeOf, test } from 'vitest'
import {
  defineSettings,
  type SettingsGroup,
  type SettingsManager,
  type SettingsPatch,
  type SettingsValues,
  s,
} from '../src/index.ts'

const billing = defineSettings('billing', {
  scope: 'tenant',
  fields: {
    currency: s.enum(['USD', 'EUR']).default('USD'),
    dueDays: s.integer().default(30),
    tags: s.list(s.string()).default([]),
    stripeKey: s.string().nullable().secret(),
    notify: s.boolean().default(true),
  },
})

describe('settings types', () => {
  test('values are typed from the fields', () => {
    expectTypeOf<SettingsValues<typeof billing>>().toEqualTypeOf<{
      readonly currency: 'USD' | 'EUR'
      readonly dueDays: number
      readonly tags: string[]
      readonly stripeKey: string | null
      readonly notify: boolean
    }>()
    expectTypeOf<SettingsPatch<typeof billing>>().toMatchTypeOf<{ currency?: 'USD' | 'EUR' }>()
  })

  test('a field without a default does not compile', () => {
    defineSettings('bad', {
      scope: 'app',
      // @ts-expect-error a field must have a default (or be nullable)
      fields: { name: s.string() },
    })
  })

  test('defaults must match the field type', () => {
    // @ts-expect-error the default of an integer is a number
    s.integer().default('30')
    // @ts-expect-error an enum default is one of its values
    s.enum(['a', 'b']).default('c')
  })

  test('the service is typed by the group', () => {
    const manager = {} as SettingsManager
    expectTypeOf(manager.get(billing)).resolves.toEqualTypeOf<SettingsValues<typeof billing>>()
    // @ts-expect-error currency is 'USD' | 'EUR'
    void manager.set(billing, { currency: 'GBP' })
    // @ts-expect-error undeclared keys are refused at compile time too
    void manager.set(billing, { nope: 1 })
    expectTypeOf(billing).toMatchTypeOf<SettingsGroup>()
  })

  test('scope is one of three', () => {
    // @ts-expect-error there is no "global" scope
    defineSettings('g', { scope: 'global', fields: { a: s.boolean().default(true) } })
  })
})

/** The field builders: checks, modifiers, descriptors and the Standard Schema view. */
import type { StandardSchemaV1 } from '@strutvane/framework/contracts'
import { describe, expect, test } from 'vitest'
import { DEFAULT_LIST_MAX, DEFAULT_STRING_MAX, s } from '../src/fields.ts'

const codes = async (result: unknown) => {
  const settled = (await result) as { ok: boolean; issues?: { code: string; path: unknown[] }[] }
  return settled.ok ? 'ok' : (settled.issues ?? []).map((i) => i.code).join(',')
}

describe('string', () => {
  const field = s.string({ min: 2, max: 5, pattern: /^[a-z]+$/ }).default('ab')
  test.each([
    ['abc', 'ok'],
    ['a', 'too_short'],
    ['abcdef', 'too_long'],
    ['ABC', 'invalid_format'],
    [12, 'invalid_type'],
    ['a\u0000b', 'invalid_characters'],
    [null, 'required'],
    [undefined, 'required'],
  ])('%j → %s', async (value, expected) => {
    expect(await codes(field.validate(value))).toBe(expected)
  })
  test('counts characters, not UTF-16 units', async () => {
    expect(await codes(s.string({ max: 2 }).default('').validate('😀😀'))).toBe('ok')
  })
  test('has a default maximum', () => {
    expect(s.string().default('').describe().max).toBe(DEFAULT_STRING_MAX)
  })
  test('refuses stateful patterns and non-finite limits', () => {
    expect(() => s.string({ pattern: /a/g })).toThrow(/g or y/)
    expect(() => s.string({ max: Number.NaN })).toThrow(/finite/)
  })
})

describe('numbers', () => {
  test.each([
    [5, 'ok'],
    [5.5, 'invalid_type'],
    [-1, 'too_small'],
    [11, 'too_big'],
    ['5', 'invalid_type'],
    [Number.MAX_SAFE_INTEGER + 2, 'invalid_type'],
  ])('integer %j → %s', async (value, expected) => {
    expect(await codes(s.integer({ min: 0, max: 10 }).default(0).validate(value))).toBe(expected)
  })
  test.each([
    [1.5, 'ok'],
    [Number.POSITIVE_INFINITY, 'invalid_type'],
    [Number.NaN, 'invalid_type'],
    [-0.1, 'too_small'],
  ])('number %j → %s', async (value, expected) => {
    expect(await codes(s.number({ min: 0 }).default(0).validate(value))).toBe(expected)
  })
})

describe('boolean, enum, list', () => {
  test('boolean', async () => {
    expect(await codes(s.boolean().default(true).validate(false))).toBe('ok')
    expect(await codes(s.boolean().default(true).validate('true'))).toBe('invalid_type')
  })
  test('enum', async () => {
    const field = s.enum(['a', 1]).default('a')
    expect(await codes(field.validate(1))).toBe('ok')
    expect(await codes(field.validate('1'))).toBe('not_in_list')
    expect(field.describe().values).toEqual(['a', 1])
    expect(() => s.enum([] as unknown as ['a'])).toThrow()
    expect(() => s.enum([Number.NaN])).toThrow()
    expect(() => s.enum([{}] as unknown as ['a'])).toThrow()
  })
  test('list', async () => {
    const field = s.list(s.integer({ max: 9 }), { min: 1, max: 3, unique: true }).default([1])
    expect(await codes(field.validate([1, 2]))).toBe('ok')
    expect(await codes(field.validate([]))).toBe('too_few_items')
    expect(await codes(field.validate([1, 2, 3, 4]))).toBe('too_many_items')
    expect(await codes(field.validate([1, 1]))).toBe('duplicate_item')
    expect(await codes(field.validate('1'))).toBe('invalid_type')
    const bad = (await field.validate([1, 99, null])) as {
      ok: false
      issues: { code: string; path: unknown[] }[]
    }
    expect(bad.issues).toEqual([
      { path: [1], code: 'too_big', params: { max: 9 } },
      { path: [2], code: 'required' },
    ])
    expect(s.list(s.string()).default([]).describe()).toMatchObject({
      kind: 'list',
      max: DEFAULT_LIST_MAX,
      item: { kind: 'string' },
    })
  })
})

describe('custom', () => {
  const evens: StandardSchemaV1<unknown, number> = {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) =>
        typeof value === 'number' && value % 2 === 0
          ? { value }
          : { issues: [{ message: `bad value ${String(value)}`, path: [{ key: 'n' }, 0] }] },
    },
  }
  test('uses the schema, drops its messages, keeps the path', async () => {
    const field = s.custom(evens).default(2)
    expect(await codes(field.validate(4))).toBe('ok')
    const result = (await field.validate(3)) as {
      ok: false
      issues: { code: string; path: unknown[] }[]
    }
    expect(result.issues).toEqual([{ path: ['n', 0], code: 'invalid_value' }])
    expect(JSON.stringify(result)).not.toContain('bad value')
  })
  test('the output must be JSON and within its size', async () => {
    const dates: StandardSchemaV1<unknown, Date> = {
      '~standard': { version: 1, vendor: 'test', validate: () => ({ value: new Date() }) },
    }
    expect(await codes(s.custom(dates).nullable().validate('x'))).toBe('invalid_value')
    const anything: StandardSchemaV1<unknown, unknown> = {
      '~standard': { version: 1, vendor: 'test', validate: (value) => ({ value }) },
    }
    expect(
      await codes(s.custom(anything, { maxBytes: 10 }).nullable().validate('x'.repeat(20))),
    ).toBe('too_large')
    expect(await codes(s.custom(anything).nullable().validate({ a: '\u0000' }))).toBe(
      'invalid_characters',
    )
    expect(
      await codes(
        s
          .custom(anything)
          .nullable()
          .validate({ ['__proto__']: 1, ...JSON.parse('{"__proto__":1}') }),
      ),
    ).toBe('forbidden_key')
  })
  test('a library issue path with symbols or numbers is kept as text or index', async () => {
    const symbolic: StandardSchemaV1<unknown, unknown> = {
      '~standard': {
        version: 1,
        vendor: 'test',
        validate: () => ({ issues: [{ message: 'x', path: [Symbol('s'), 1] }, { message: 'y' }] }),
      },
    }
    const result = (await s.custom(symbolic).nullable().validate(1)) as unknown as {
      issues: { path: unknown[] }[]
    }
    expect(result.issues.map((i) => i.path)).toEqual([['Symbol(s)', 1], []])
  })
})

describe('modifiers', () => {
  test('nullable defaults to null, keeps an earlier default, and accepts null', async () => {
    expect(s.string().nullable().defaultValue).toBeNull()
    expect(s.string().default('a').nullable().defaultValue).toBe('a')
    expect(await codes(s.string().nullable().validate(null))).toBe('ok')
  })
  test('secret, label and help show in the descriptor; a secret default never does', () => {
    const field = s.string().default('hidden').secret().label('API key').help('From the dashboard')
    expect(field.isSecret).toBe(true)
    expect(field.labelText).toBe('API key')
    expect(field.describe()).toEqual({
      kind: 'string',
      label: 'API key',
      help: 'From the dashboard',
      nullable: false,
      secret: true,
      min: 0,
      max: DEFAULT_STRING_MAX,
    })
    expect(s.integer().default(3).describe()).toEqual({
      kind: 'integer',
      nullable: false,
      secret: false,
      default: 3,
    })
  })
  test("a secret's descriptor leaves out its pattern and values", () => {
    const d = s.string({ pattern: /^sk_/ }).nullable().secret().describe()
    expect(d).not.toHaveProperty('pattern')
    expect(s.enum(['a', 'b']).default('a').secret().describe()).not.toHaveProperty('values')
  })
  test('a default must be JSON', () => {
    expect(() =>
      s
        .custom({ '~standard': { version: 1, vendor: 't', validate: (v) => ({ value: v }) } })
        .default(new Date()),
    ).toThrow(/JSON value/)
  })
  test('builders are immutable', () => {
    const base = s.string()
    base.default('x')
    base.secret()
    expect(base.hasDefault).toBe(false)
    expect(base.isSecret).toBe(false)
    expect(base.isNullable).toBe(false)
    expect(base.kind).toBe('string')
  })
})

describe('Standard Schema view', () => {
  test('validates sync and async fields', async () => {
    const sync = s.integer({ max: 3 }).default(1)['~standard']
    expect(sync.version).toBe(1)
    expect(sync.vendor).toBe('strutvane-settings')
    expect(sync.validate(2)).toEqual({ value: 2 })
    expect(sync.validate(9)).toEqual({ issues: [{ message: 'too_big', path: [] }] })
    const async = s.list(s.integer()).default([])['~standard']
    expect(await async.validate([1])).toEqual({ value: [1] })
  })
})

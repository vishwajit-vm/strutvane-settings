/** Patches, payloads and resolving values, without a database. */
import { describe, expect, test } from 'vitest'
import type { JsonValue } from '../src/json.ts'
import {
  applyChanges,
  checkPatch,
  emptyPayload,
  fieldLabel,
  parsePayload,
  type ReadProblem,
  resolveValues,
  type SecretCodec,
  serializePayload,
} from '../src/values.ts'
import { billing } from './support/fixture.ts'

/** A reversible fake codec (the real one is tested with the framework encrypter elsewhere). */
const codec: SecretCodec = {
  seal: (key, value) => `sealed:${key}:${JSON.stringify(value)}`,
  open: (key, sealed) => {
    const prefix = `sealed:${key}:`
    return sealed.startsWith(prefix)
      ? (JSON.parse(sealed.slice(prefix.length)) as JsonValue)
      : undefined
  },
}

describe('checkPatch', () => {
  test('accepts declared keys and returns clean values', async () => {
    const result = await checkPatch(billing, { currency: 'EUR', tags: ['a'] })
    expect(result.ok && Object.fromEntries(result.changes)).toEqual({
      currency: 'EUR',
      tags: ['a'],
    })
  })
  test('reports every problem with the key first in the path', async () => {
    const result = await checkPatch(billing, { nope: 1, tags: ['x'.repeat(30)], dueDays: 1.5 })
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.issues).toEqual([
      { path: ['nope'], code: 'unknown_setting', params: { field: 'nope' } },
      { path: ['tags', 0], code: 'too_long', params: { max: 20 } },
      { path: ['dueDays'], code: 'invalid_type', params: { expected: 'whole number' } },
    ])
  })
  test('refuses non-objects and non-JSON', async () => {
    expect(await checkPatch(billing, [])).toEqual({
      ok: false,
      issues: [{ path: [], code: 'values_required' }],
    })
    expect(await checkPatch(billing, null)).toEqual({
      ok: false,
      issues: [{ path: [], code: 'values_required' }],
    })
    const proto = await checkPatch(billing, JSON.parse('{"__proto__":{}}'))
    expect(proto).toEqual({
      ok: false,
      issues: [{ path: ['__proto__'], code: 'forbidden_key', params: { key: '__proto__' } }],
    })
    const fn = await checkPatch(billing, { currency: () => 1 })
    expect(fn.ok).toBe(false)
    const deep = await checkPatch(billing, [[[]]] as unknown)
    expect(deep.ok).toBe(false)
  })
  test('an undeclared key name is capped in its params', async () => {
    const result = await checkPatch(billing, { ['k'.repeat(200)]: 1 })
    expect(!result.ok && result.issues[0]?.params).toEqual({ field: 'k'.repeat(64) })
  })
})

describe('payloads', () => {
  test('round-trip and shape checks', () => {
    const problems: ReadProblem[] = []
    const report = (p: ReadProblem) => problems.push(p)
    const payload = applyChanges(
      billing,
      emptyPayload(),
      new Map<string, JsonValue>([
        ['currency', 'EUR'],
        ['stripeKey', 'k'],
      ]),
      codec,
    )
    const text = serializePayload(payload)
    expect(JSON.parse(text)).toEqual({
      v: 1,
      values: { currency: 'EUR' },
      secrets: { stripeKey: 'sealed:stripeKey:"k"' },
    })
    expect(parsePayload(text, report)).toEqual(payload)
    expect(problems).toEqual([])
    for (const bad of [
      'nope',
      '[]',
      '{"v":2,"values":{},"secrets":{}}',
      '{"v":1,"values":[],"secrets":{}}',
    ])
      expect(parsePayload(bad, report)).toEqual(emptyPayload())
    expect(problems.filter((p) => p.kind === 'payload_invalid')).toHaveLength(4)
    expect(parsePayload('{"v":1,"values":{},"secrets":{"stripeKey":1}}', report).secrets).toEqual(
      {},
    )
    expect(problems.at(-1)).toEqual({ kind: 'secret_unreadable', key: 'stripeKey' })
  })
  test('applyChanges drops undeclared keys, keeps secrets apart and clears a null secret', () => {
    const stored = {
      values: { currency: 'EUR', gone: 1, stripeKey: 'plain?' },
      secrets: { stripeKey: 'sealed:stripeKey:"old"', other: 'x' },
    }
    const next = applyChanges(billing, stored, new Map<string, JsonValue>([['dueDays', 5]]), codec)
    expect({ ...next.values }).toEqual({ currency: 'EUR', dueDays: 5 })
    expect({ ...next.secrets }).toEqual({ stripeKey: 'sealed:stripeKey:"old"' })
    const cleared = applyChanges(
      billing,
      next,
      new Map<string, JsonValue>([['stripeKey', null]]),
      codec,
    )
    expect({ ...cleared.secrets }).toEqual({})
  })
})

describe('resolveValues', () => {
  test('defaults, stored values and decrypted secrets', async () => {
    const problems: ReadProblem[] = []
    const values = await resolveValues(
      billing,
      {
        values: { currency: 'INR', dueDays: 'x', zombie: 1, stripeKey: 'leak?' },
        secrets: { stripeKey: 'sealed:stripeKey:"k"', ghost: 'x' },
      },
      codec,
      (p) => problems.push(p),
    )
    expect({ ...values }).toEqual({
      currency: 'INR',
      invoicePrefix: 'INV-',
      dueDays: 30,
      tags: [],
      stripeKey: 'k',
    })
    expect(problems).toEqual([
      { kind: 'stored_value_invalid', key: 'dueDays' },
      { kind: 'stored_key_unknown', key: 'zombie' },
      { kind: 'stored_key_unknown', key: 'stripeKey' },
      { kind: 'stored_key_unknown', key: 'ghost' },
    ])
  })
  test('an unreadable or invalid secret falls back', async () => {
    const problems: ReadProblem[] = []
    const unreadable = await resolveValues(
      billing,
      { values: {}, secrets: { stripeKey: 'garbage' } },
      codec,
      (p) => problems.push(p),
    )
    expect(unreadable['stripeKey']).toBeNull()
    const tooLong = await resolveValues(
      billing,
      { values: {}, secrets: { stripeKey: `sealed:stripeKey:${JSON.stringify('x'.repeat(500))}` } },
      codec,
      (p) => problems.push(p),
    )
    expect(tooLong['stripeKey']).toBeNull()
    expect(problems.map((p) => p.kind)).toEqual(['secret_unreadable', 'stored_value_invalid'])
  })
})

test('fieldLabel uses the label, else the humanised key', () => {
  expect(fieldLabel(billing, 'dueDays')).toBe('Due days')
})

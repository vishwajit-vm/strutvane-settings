/** The JSON reader, including a property-based fuzz: no input may crash it or leak a prototype. */
import * as fc from 'fast-check'
import { describe, expect, test } from 'vitest'
import { isJsonObject, jsonBytes, MAX_DEPTH, readJson, toJsonValue } from '../src/json.ts'

describe('readJson', () => {
  test('returns null-prototype objects', () => {
    const result = readJson('{"a":{"b":[1,true,null,"x"]}}')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value).toEqual({ a: { b: [1, true, null, 'x'] } })
    expect(Object.getPrototypeOf(result.value)).toBeNull()
  })
  test.each([
    ['', 'invalid_json'],
    ['{', 'invalid_json'],
    ['{"__proto__":1}', 'forbidden_key'],
    ['{"a":{"constructor":1}}', 'forbidden_key'],
    ['{"prototype":1}', 'forbidden_key'],
    ['"a\\u0000"', 'invalid_characters'],
    ['{"a\\u0000":1}', 'invalid_characters'],
    [`${'['.repeat(MAX_DEPTH + 1)}${']'.repeat(MAX_DEPTH + 1)}`, 'too_deep'],
  ])('%j → %s', (text, code) => {
    const result = readJson(text)
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.problem.code).toBe(code)
  })
  test('the depth limit is configurable', () => {
    expect(readJson('[[1]]', 1).ok).toBe(false)
    expect(readJson('[[1]]', 2).ok).toBe(true)
  })
})

describe('toJsonValue', () => {
  test.each([
    [undefined],
    [() => 1],
    [Number.NaN],
    [Symbol('x')],
    [10n],
    [new Date()],
    [new Map()],
  ])('refuses %s', (value) => {
    expect(toJsonValue(value).ok).toBe(false)
  })
  test('refuses cycles but accepts shared references', () => {
    const shared = { a: 1 }
    expect(toJsonValue({ x: shared, y: shared }).ok).toBe(true)
    const cycle: Record<string, unknown> = {}
    cycle['self'] = cycle
    expect(toJsonValue(cycle).ok).toBe(false)
  })
  test('accepts null-prototype objects', () => {
    const value = Object.create(null) as Record<string, unknown>
    value['a'] = 1
    expect(toJsonValue(value)).toEqual({ ok: true, value: { a: 1 } })
  })
})

test('helpers', () => {
  expect(isJsonObject({})).toBe(true)
  expect(isJsonObject([])).toBe(false)
  expect(isJsonObject(null)).toBe(false)
  expect(jsonBytes({ a: 'é' })).toBe(10)
})

describe('fuzz', () => {
  test('any text: never throws, never yields a prototype-bearing object', async () => {
    await fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.json(),
          fc.constantFrom('{"__proto__":{"x":1}}', '[{"constructor":{}}]'),
        ),
        (text) => {
          const result = readJson(text)
          if (!result.ok) return
          const walk = (value: unknown): void => {
            if (Array.isArray(value)) value.forEach(walk)
            else if (typeof value === 'object' && value !== null) {
              expect(Object.getPrototypeOf(value)).toBeNull()
              for (const key of Object.keys(value)) {
                expect(['__proto__', 'constructor', 'prototype']).not.toContain(key)
                walk((value as Record<string, unknown>)[key])
              }
            }
          }
          walk(result.value)
        },
      ),
      { numRuns: 500 },
    )
    expect(({} as Record<string, unknown>)['x']).toBeUndefined()
  })
  test('any JSON value round-trips', async () => {
    await fc.assert(
      fc.property(fc.jsonValue({ maxDepth: 5 }), (value) => {
        const result = readJson(JSON.stringify(value))
        if (result.ok)
          expect(JSON.stringify(result.value)).toBe(
            JSON.stringify(JSON.parse(JSON.stringify(value))),
          )
      }),
      { numRuns: 300 },
    )
  })
})

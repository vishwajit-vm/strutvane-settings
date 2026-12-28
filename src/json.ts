/**
 * JSON values as settings hold them, and the one reader every untrusted JSON text goes through
 * (request bodies and stored payloads alike).
 *
 * Why a reader of our own: `JSON.parse` happily creates an own property called `__proto__`, and
 * the moment such an object meets `Object.assign`, a deep merge or a `for…in` copy, the key turns
 * into a prototype write. Settings merge patches into stored values, so every object key at every
 * depth is checked here, and the result is rebuilt from null-prototype objects: nothing that
 * leaves this module can reach `Object.prototype`.
 *
 * The same walk also bounds depth (a 10,000-level array would blow the stack of any recursive
 * consumer) and refuses `\u0000` in strings (PostgreSQL can't store it in text, so it would turn
 * into a 500 instead of a 422).
 *
 * @module
 */

/** A JSON value as settings store it. */
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/** A JSON object whose prototype is `null`. */
export type JsonObject = { readonly [key: string]: JsonValue }

/** Keys refused anywhere in settings JSON: they write prototypes when copied naively. */
export const FORBIDDEN_KEYS: ReadonlySet<string> = new Set([
  '__proto__',
  'constructor',
  'prototype',
])

/** The deepest nesting accepted (objects and arrays count one level each). */
export const MAX_DEPTH = 32

/** Why a JSON value was refused; `path` points at the offending spot. */
export interface JsonProblem {
  readonly code: 'invalid_json' | 'forbidden_key' | 'too_deep' | 'invalid_characters'
  readonly path: readonly (string | number)[]
}

/** The outcome of {@link readJson} and {@link toJsonValue}. */
export type JsonResult =
  | { readonly ok: true; readonly value: JsonValue }
  | { readonly ok: false; readonly problem: JsonProblem }

/**
 * Parse JSON text into a clean value: null-prototype objects, no forbidden keys, bounded depth,
 * no NUL characters.
 *
 * @example
 * readJson('{"a":1}') // { ok: true, value: { a: 1 } }
 * readJson('{"__proto__":{}}') // { ok: false, problem: { code: 'forbidden_key', path: ['__proto__'] } }
 */
export function readJson(text: string, maxDepth: number = MAX_DEPTH): JsonResult {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return { ok: false, problem: { code: 'invalid_json', path: [] } }
  }
  return toJsonValue(parsed, maxDepth)
}

/**
 * Check an in-memory value and copy it into a clean JSON value (see {@link readJson}). Anything
 * that isn't JSON (a function, `undefined`, `NaN`, a `Date`, a class instance, a cycle) is
 * `invalid_json`.
 *
 * @example
 * toJsonValue({ list: [1, 'a'] }) // { ok: true, value: { list: [1, 'a'] } }
 */
export function toJsonValue(value: unknown, maxDepth: number = MAX_DEPTH): JsonResult {
  const path: (string | number)[] = []
  const seen = new Set<object>()
  let problem: JsonProblem | undefined
  const fail = (code: JsonProblem['code']): undefined => {
    problem = { code, path: [...path] }
    return undefined
  }
  const walk = (current: unknown, depth: number): JsonValue | undefined => {
    if (current === null || typeof current === 'boolean') return current
    if (typeof current === 'number')
      return Number.isFinite(current) ? current : fail('invalid_json')
    if (typeof current === 'string')
      return current.includes('\u0000') ? fail('invalid_characters') : current
    if (typeof current !== 'object') return fail('invalid_json')
    if (depth >= maxDepth) return fail('too_deep')
    if (seen.has(current)) return fail('invalid_json')
    seen.add(current)
    try {
      if (Array.isArray(current)) {
        const out: JsonValue[] = []
        for (let index = 0; index < current.length; index++) {
          path.push(index)
          const item = walk(current[index], depth + 1)
          path.pop()
          if (item === undefined) return undefined
          out.push(item)
        }
        return out
      }
      const proto: unknown = Object.getPrototypeOf(current)
      if (proto !== Object.prototype && proto !== null) return fail('invalid_json')
      const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
      for (const key of Object.keys(current)) {
        path.push(key)
        if (FORBIDDEN_KEYS.has(key)) return fail('forbidden_key')
        if (key.includes('\u0000')) return fail('invalid_characters')
        const item = walk((current as Readonly<Record<string, unknown>>)[key], depth + 1)
        path.pop()
        if (item === undefined) return undefined
        out[key] = item
      }
      return out
    } finally {
      seen.delete(current)
    }
  }
  const result = walk(value, 0)
  if (result === undefined)
    return { ok: false, problem: problem ?? { code: 'invalid_json', path: [] } }
  return { ok: true, value: result }
}

/**
 * Is this a plain JSON object (not an array, not null)?
 *
 * @example
 * isJsonObject({}) // true
 */
export function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The UTF-8 size of a value's JSON text.
 *
 * @example
 * jsonBytes({ a: 'é' }) // 10
 */
export function jsonBytes(value: JsonValue): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8')
}

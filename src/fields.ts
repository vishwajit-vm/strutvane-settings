/**
 * The field builders a settings group is declared with: `s.string()`, `s.integer()`,
 * `s.number()`, `s.boolean()`, `s.enum()`, `s.list()` and `s.custom()`.
 *
 * Why our own small builders instead of "any schema library for the whole group": the package
 * must know every key (to refuse undeclared ones and merge partial writes), which keys are
 * secret, and what each field looks like (so a settings screen can be generated). An opaque
 * schema says none of that. Each builder is still a Standard Schema (`~standard`), and
 * `s.custom(schema)` accepts any Standard Schema library (Zod, Valibot, ArkType) per field.
 *
 * Every builder is immutable: `.default()`, `.nullable()`, `.secret()`, `.label()` and `.help()`
 * return a new field. The type parameter `TDefault` tracks whether the field has a default; a
 * group only accepts fields that have one (a `.nullable()` field defaults to `null`), so a field
 * without a default is a compile error, not a surprise on the first read.
 *
 * Validation never puts the value into an issue: issue parameters are limits and names only, so
 * a secret can't leak into a problem detail through a message.
 *
 * @module
 */
import type { StandardSchemaV1, StandardSchemaV1Props } from '@strutvane/framework/contracts'
import { type JsonValue, jsonBytes, toJsonValue } from './json.ts'

/** The kinds of field. */
export type FieldKind = 'string' | 'integer' | 'number' | 'boolean' | 'enum' | 'list' | 'custom'

/**
 * One problem with one value, before its message is rendered. `path` is relative to the field
 * (`[2]` for the third item of a list).
 */
export interface FieldIssue {
  readonly path: readonly (string | number)[]
  readonly code: string
  readonly params?: Readonly<Record<string, string | number>>
}

/** The outcome of validating one value. */
export type FieldResult<TValue> =
  | { readonly ok: true; readonly value: TValue }
  | { readonly ok: false; readonly issues: readonly FieldIssue[] }

/**
 * What a settings screen needs to render a field (sent in the group read as `fields`).
 * Never carries a secret's default.
 */
export interface FieldDescriptor {
  readonly kind: FieldKind
  readonly label?: string
  readonly help?: string
  readonly nullable: boolean
  readonly secret: boolean
  readonly default?: JsonValue
  readonly min?: number
  readonly max?: number
  readonly pattern?: string
  readonly values?: readonly (string | number)[]
  readonly item?: FieldDescriptor
}

/** The mutable part of a field's definition, copied on every modifier call. */
interface FieldState {
  readonly kind: FieldKind
  readonly nullable: boolean
  readonly secret: boolean
  readonly hasDefault: boolean
  readonly defaultValue: JsonValue | undefined
  readonly label: string | undefined
  readonly help: string | undefined
  readonly limits: Readonly<{ min?: number; max?: number }>
  readonly pattern: RegExp | undefined
  readonly values: readonly (string | number)[] | undefined
  readonly item: SettingField<JsonValue, boolean> | undefined
  /** The kind-specific check of a non-null value. */
  readonly check: (value: unknown) => FieldResult<JsonValue> | Promise<FieldResult<JsonValue>>
}

/** The most characters a string field accepts unless it says otherwise. */
export const DEFAULT_STRING_MAX = 1000
/** The most items a list field accepts unless it says otherwise. */
export const DEFAULT_LIST_MAX = 100
/** The largest JSON value (bytes) an `s.custom()` field accepts unless it says otherwise. */
export const DEFAULT_CUSTOM_MAX_BYTES = 16_384

const fail = (code: string, params?: Readonly<Record<string, string | number>>) =>
  ({
    ok: false,
    issues: [{ path: [], code, ...(params === undefined ? {} : { params }) }],
  }) as const

/**
 * One declared setting. Use the `s.*` builders; never construct it directly.
 *
 * @typeParam TValue - the value type `get()` returns for this field
 * @typeParam TDefault - whether the field has a default (`true` after `.default()` or `.nullable()`)
 *
 * @example
 * const prefix = s.string({ max: 10 }).default('INV-')
 */
export class SettingField<TValue, TDefault extends boolean = false>
  implements StandardSchemaV1<TValue, TValue>
{
  /** Type-level only: carries `TValue` and `TDefault`. Never present at runtime. */
  declare readonly '~settings'?: { readonly value: TValue; readonly hasDefault: TDefault }
  readonly #state: FieldState

  /** @internal Use the `s.*` builders. */
  constructor(state: FieldState) {
    this.#state = state
  }

  /** The field's kind. */
  get kind(): FieldKind {
    return this.#state.kind
  }

  /** Whether `null` is accepted. */
  get isNullable(): boolean {
    return this.#state.nullable
  }

  /** Whether the value is encrypted at rest and never returned over HTTP. */
  get isSecret(): boolean {
    return this.#state.secret
  }

  /** Whether the field has a default (every field of a group must). */
  get hasDefault(): boolean {
    return this.#state.hasDefault
  }

  /** The default value (`null` for a nullable field without one). */
  get defaultValue(): JsonValue | undefined {
    return this.#state.defaultValue
  }

  /** The human label, when one was given. */
  get labelText(): string | undefined {
    return this.#state.label
  }

  /**
   * The value used until someone sets one. It must pass the field's own checks (the group's
   * definition fails otherwise).
   *
   * @example
   * s.integer({ min: 0 }).default(30)
   */
  default(value: TValue): SettingField<TValue, true> {
    const json = toJsonValue(value)
    if (!json.ok)
      throw new TypeError(
        'A setting default must be a JSON value (string, number, boolean, null, list or plain object).',
      )
    return new SettingField<TValue, true>({
      ...this.#state,
      hasDefault: true,
      defaultValue: json.value,
    })
  }

  /**
   * Accept `null`; without its own default the field defaults to `null`.
   *
   * @example
   * s.string().nullable() // string | null, default null
   */
  nullable(): SettingField<TValue | null, true> {
    return new SettingField<TValue | null, true>({
      ...this.#state,
      nullable: true,
      hasDefault: true,
      defaultValue: this.#state.hasDefault ? this.#state.defaultValue : null,
    })
  }

  /**
   * Encrypt the value at rest with the app's keyring and never return it over HTTP (reads show
   * only whether it is set). Server code still reads it in clear through the settings service.
   *
   * @example
   * s.string({ max: 200 }).nullable().secret()
   */
  secret(): SettingField<TValue, TDefault> {
    return new SettingField<TValue, TDefault>({ ...this.#state, secret: true })
  }

  /**
   * The label a settings screen shows (default: the key, humanised).
   *
   * @example
   * s.string().default('').label('Company name')
   */
  label(text: string): SettingField<TValue, TDefault> {
    return new SettingField<TValue, TDefault>({ ...this.#state, label: text })
  }

  /**
   * A help text a settings screen shows under the field.
   *
   * @example
   * s.integer().default(30).help('Days after the invoice date.')
   */
  help(text: string): SettingField<TValue, TDefault> {
    return new SettingField<TValue, TDefault>({ ...this.#state, help: text })
  }

  /**
   * Check one value. The result's value is a clean JSON value (null-prototype objects).
   *
   * @example
   * await s.integer({ max: 9 }).default(1).validate(12) // { ok: false, issues: [{ code: 'too_big', … }] }
   */
  validate(value: unknown): FieldResult<TValue> | Promise<FieldResult<TValue>> {
    if (value === undefined) return fail('required')
    if (value === null)
      return (
        this.#state.nullable ? { ok: true, value: null } : fail('required')
      ) as FieldResult<TValue>
    return this.#state.check(value) as FieldResult<TValue> | Promise<FieldResult<TValue>>
  }

  /**
   * The field as a screen needs it. A secret's default is never included.
   *
   * @example
   * s.enum(['a', 'b']).default('a').describe() // { kind: 'enum', values: ['a', 'b'], … }
   */
  describe(): FieldDescriptor {
    const s = this.#state
    return {
      kind: s.kind,
      ...(s.label === undefined ? {} : { label: s.label }),
      ...(s.help === undefined ? {} : { help: s.help }),
      nullable: s.nullable,
      secret: s.secret,
      ...(s.secret || s.defaultValue === undefined ? {} : { default: s.defaultValue }),
      ...(s.limits.min === undefined ? {} : { min: s.limits.min }),
      ...(s.limits.max === undefined ? {} : { max: s.limits.max }),
      // A secret's pattern or list of values would describe the secret itself.
      ...(s.pattern === undefined || s.secret ? {} : { pattern: s.pattern.source }),
      ...(s.values === undefined || s.secret ? {} : { values: s.values }),
      ...(s.item === undefined ? {} : { item: s.item.describe() }),
    }
  }

  /** The Standard Schema view of this field (so it can be used wherever one is accepted). */
  get '~standard'(): StandardSchemaV1Props<TValue, TValue> {
    const toResult = (result: FieldResult<TValue>) =>
      result.ok
        ? { value: result.value }
        : {
            issues: result.issues.map((issue) => ({
              message: issue.code,
              path: issue.path,
            })),
          }
    return {
      version: 1,
      vendor: 'strutvane-settings',
      validate: (value: unknown) => {
        const result = this.validate(value)
        return result instanceof Promise ? result.then(toResult) : toResult(result)
      },
    }
  }
}

function base(
  kind: FieldKind,
  check: FieldState['check'],
  extra: Partial<FieldState> = {},
): FieldState {
  return {
    kind,
    nullable: false,
    secret: false,
    hasDefault: false,
    defaultValue: undefined,
    label: undefined,
    help: undefined,
    limits: {},
    pattern: undefined,
    values: undefined,
    item: undefined,
    check,
    ...extra,
  }
}

function isWhole(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value)
}

function checkLimit(name: string, value: number | undefined): void {
  if (value !== undefined && !Number.isFinite(value))
    throw new TypeError(`A setting field's ${name} must be a finite number.`)
}

/** Options of {@link s.string}. */
export interface StringOptions {
  /** Fewest characters. Default 0. */
  readonly min?: number
  /** Most characters. Default 1,000. */
  readonly max?: number
  /** A pattern the whole value must match (anchor it yourself: `/^[A-Z]{3}$/`). */
  readonly pattern?: RegExp
}

/** Options of {@link s.integer} and {@link s.number}. */
export interface NumberOptions {
  readonly min?: number
  readonly max?: number
}

/** Options of {@link s.list}. */
export interface ListOptions {
  /** Fewest items. Default 0. */
  readonly min?: number
  /** Most items. Default 100. */
  readonly max?: number
  /** Refuse the same item twice. Default false. */
  readonly unique?: boolean
}

/** Options of {@link s.custom}. */
export interface CustomOptions {
  /** The largest value accepted, in bytes of JSON. Default 16 KiB. */
  readonly maxBytes?: number
}

/**
 * A string.
 *
 * @example
 * s.string({ max: 10 }).default('INV-')
 */
function string(options: StringOptions = {}): SettingField<string> {
  const min = options.min ?? 0
  const max = options.max ?? DEFAULT_STRING_MAX
  checkLimit('min', min)
  checkLimit('max', max)
  const pattern = options.pattern
  if (pattern !== undefined && (pattern.global || pattern.sticky))
    throw new TypeError(
      'A setting pattern must not use the g or y flag (it would keep state between checks).',
    )
  return new SettingField(
    base(
      'string',
      (value) => {
        if (typeof value !== 'string') return fail('invalid_type', { expected: 'string' })
        if (value.includes('\u0000')) return fail('invalid_characters')
        const length = [...value].length
        if (length < min) return fail('too_short', { min })
        if (length > max) return fail('too_long', { max })
        if (pattern !== undefined && !pattern.test(value)) return fail('invalid_format')
        return { ok: true, value }
      },
      { limits: { min, max }, pattern },
    ),
  )
}

function numeric(kind: 'integer' | 'number', options: NumberOptions): SettingField<number> {
  checkLimit('min', options.min)
  checkLimit('max', options.max)
  return new SettingField(
    base(
      kind,
      (value) => {
        const ok =
          kind === 'integer' ? isWhole(value) : typeof value === 'number' && Number.isFinite(value)
        if (!ok || typeof value !== 'number')
          return fail('invalid_type', { expected: kind === 'integer' ? 'whole number' : 'number' })
        if (options.min !== undefined && value < options.min)
          return fail('too_small', { min: options.min })
        if (options.max !== undefined && value > options.max)
          return fail('too_big', { max: options.max })
        return { ok: true, value }
      },
      {
        limits: {
          ...(options.min === undefined ? {} : { min: options.min }),
          ...(options.max === undefined ? {} : { max: options.max }),
        },
      },
    ),
  )
}

/**
 * A whole number (a safe integer).
 *
 * @example
 * s.integer({ min: 0, max: 365 }).default(30)
 */
function integer(options: NumberOptions = {}): SettingField<number> {
  return numeric('integer', options)
}

/**
 * A finite number.
 *
 * @example
 * s.number({ min: 0, max: 100 }).default(18.5)
 */
function number(options: NumberOptions = {}): SettingField<number> {
  return numeric('number', options)
}

/**
 * `true` or `false`.
 *
 * @example
 * s.boolean().default(true)
 */
function boolean(): SettingField<boolean> {
  return new SettingField(
    base('boolean', (value) =>
      typeof value === 'boolean'
        ? { ok: true, value }
        : fail('invalid_type', { expected: 'true or false' }),
    ),
  )
}

/**
 * One of a fixed list of strings or numbers.
 *
 * @example
 * s.enum(['USD', 'EUR']).default('USD')
 */
function enumOf<const TValues extends readonly [string | number, ...(string | number)[]]>(
  values: TValues,
): SettingField<TValues[number]> {
  if (values.length === 0) throw new TypeError('s.enum() needs at least one value.')
  for (const value of values)
    if (typeof value === 'number' ? !Number.isFinite(value) : typeof value !== 'string')
      throw new TypeError('s.enum() values must be strings or finite numbers.')
  const allowed = values.join(', ')
  return new SettingField(
    base(
      'enum',
      (value) =>
        (typeof value === 'string' || typeof value === 'number') && values.includes(value)
          ? { ok: true, value }
          : fail('not_in_list', { allowed }),
      { values: [...values] },
    ),
  )
}

/**
 * A list of items of one field type (the item field's modifiers other than its checks are
 * ignored: items are never null, secret or defaulted on their own).
 *
 * @example
 * s.list(s.string({ max: 50 }), { max: 20 }).default([])
 */
function list<TItem>(
  item: SettingField<TItem, boolean>,
  options: ListOptions = {},
): SettingField<TItem[]> {
  const min = options.min ?? 0
  const max = options.max ?? DEFAULT_LIST_MAX
  checkLimit('min', min)
  checkLimit('max', max)
  return new SettingField(
    base(
      'list',
      async (value) => {
        if (!Array.isArray(value)) return fail('invalid_type', { expected: 'list' })
        if (value.length < min) return fail('too_few_items', { min })
        if (value.length > max) return fail('too_many_items', { max })
        const out: JsonValue[] = []
        const issues: FieldIssue[] = []
        for (let index = 0; index < value.length; index++) {
          const entry: unknown = value[index]
          const result = entry === null ? fail('required') : await item.validate(entry)
          if (result.ok) out.push(result.value as JsonValue)
          else
            for (const issue of result.issues)
              issues.push({ ...issue, path: [index, ...issue.path] })
        }
        if (issues.length > 0) return { ok: false, issues }
        if (
          options.unique === true &&
          new Set(out.map((v) => JSON.stringify(v))).size !== out.length
        )
          return fail('duplicate_item')
        return { ok: true, value: out }
      },
      { limits: { min, max }, item: item as SettingField<JsonValue, boolean> },
    ),
  )
}

/**
 * Any Standard Schema (Zod, Valibot, ArkType…) for one field. Its output must be a JSON value
 * (no dates or class instances: they would not survive the JSON column) of at most `maxBytes`.
 * The library's own messages are not used (they are not in the catalog and may quote the value):
 * a refusal is the issue `invalid_value`, at the path the library gave.
 *
 * @example
 * s.custom(z.object({ street: z.string(), city: z.string() })).nullable()
 */
function custom<TOutput>(
  schema: StandardSchemaV1<unknown, TOutput>,
  options: CustomOptions = {},
): SettingField<TOutput> {
  const maxBytes = options.maxBytes ?? DEFAULT_CUSTOM_MAX_BYTES
  checkLimit('maxBytes', maxBytes)
  return new SettingField(
    base(
      'custom',
      async (value) => {
        const result = await schema['~standard'].validate(value)
        if (result.issues !== undefined)
          return {
            ok: false,
            issues: result.issues.slice(0, 10).map((issue) => ({
              path: (issue.path ?? []).map((segment) => {
                const key = typeof segment === 'object' && segment !== null ? segment.key : segment
                return typeof key === 'number' ? key : String(key)
              }),
              code: 'invalid_value',
            })),
          }
        const json = toJsonValue(result.value)
        if (!json.ok)
          return {
            ok: false,
            issues: [
              {
                path: json.problem.path,
                code: json.problem.code === 'invalid_json' ? 'invalid_value' : json.problem.code,
              },
            ],
          }
        if (jsonBytes(json.value) > maxBytes) return fail('too_large', { max: maxBytes })
        return { ok: true, value: json.value }
      },
      { limits: { max: maxBytes } },
    ),
  )
}

/**
 * The field builders.
 *
 * @example
 * defineSettings('billing', {
 *   scope: 'tenant',
 *   fields: { currency: s.enum(['USD', 'EUR']).default('USD'), stripeKey: s.string().nullable().secret() },
 * })
 */
export const s: {
  readonly string: typeof string
  readonly integer: typeof integer
  readonly number: typeof number
  readonly boolean: typeof boolean
  readonly enum: typeof enumOf
  readonly list: typeof list
  readonly custom: typeof custom
} = Object.freeze({ string, integer, number, boolean, enum: enumOf, list, custom })

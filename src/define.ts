/**
 * `defineSettings()`: declare a settings group once (its name, scope and fields), and get a typed
 * handle the settings service and the HTTP API understand.
 *
 * Checks at definition (import time), so a mistake fails the boot instead of the first request:
 * - names: groups `[a-z][a-z0-9_]{0,47}`, fields `[a-zA-Z][a-zA-Z0-9_]{0,63}`, never `__proto__`,
 *   `constructor` or `prototype`; at most 100 fields;
 * - every field has a default (a `.nullable()` field defaults to `null`), and the default passes
 *   the field's own checks (a field whose check is asynchronous, such as `s.custom()`, is checked
 *   when the provider boots, see {@link checkGroupDefaults});
 * - permission names, when given, look like permissions (`settings_billing.view`).
 *
 * @module
 */
import type { Permission } from '@strutvane/framework/contracts'
import type { SettingField } from './fields.ts'
import type { JsonValue } from './json.ts'

/** Who a group's values belong to. */
export type SettingsScope = 'app' | 'tenant' | 'user'

/** The scopes, for validation and docs. */
export const SETTINGS_SCOPES: readonly SettingsScope[] = Object.freeze(['app', 'tenant', 'user'])

/** A group's fields: every one must have a default. */
export type SettingsFields = { readonly [key: string]: SettingField<unknown, true> }

/**
 * The values of a group as `get()` returns them (secrets included, in clear: server code needs
 * them; the HTTP API never sends them).
 *
 * @example
 * type Billing = SettingsValues<typeof billing> // { currency: 'USD' | 'EUR'; stripeKey: string | null }
 */
export type SettingsValues<TGroup> =
  TGroup extends SettingsGroup<infer TFields>
    ? {
        readonly [K in keyof TFields]: TFields[K] extends SettingField<infer TValue, true>
          ? TValue
          : never
      }
    : never

/**
 * What `set()` takes: any subset of the group's fields.
 *
 * @example
 * const patch: SettingsPatch<typeof billing> = { currency: 'EUR' }
 */
export type SettingsPatch<TGroup> = Partial<SettingsValues<TGroup>>

/** The permissions that guard a group over HTTP. */
export interface SettingsPermissions {
  readonly view: Permission
  readonly update: Permission
}

/** What {@link defineSettings} takes besides the name. */
export interface SettingsOptions<TFields extends SettingsFields> {
  /** `app` (one set for the whole app), `tenant` (one per tenant) or `user` (one per user). */
  readonly scope: SettingsScope
  /** The settings and their defaults, built with `s.*`. */
  readonly fields: TFields
  /** The group's title on a settings screen. Default: the name, humanised. */
  readonly label?: string
  /** One sentence under the title. */
  readonly description?: string
  /** Serve the group over the HTTP API. Default `true`; `false` keeps it for server code only. */
  readonly http?: boolean
  /**
   * The permissions the HTTP API checks. Default `settings_<name>.view` and
   * `settings_<name>.update`.
   */
  readonly permissions?: Partial<SettingsPermissions>
}

/**
 * A declared group. Pass it to the settings service (`get`, `set`, `forget`) and list it in the
 * provider.
 */
export interface SettingsGroup<TFields extends SettingsFields = SettingsFields> {
  readonly name: string
  readonly scope: SettingsScope
  readonly label: string
  readonly description: string | undefined
  readonly http: boolean
  readonly permissions: SettingsPermissions
  readonly fields: TFields
  /** The field names, in declaration order. */
  readonly keys: readonly string[]
  /** The names of the secret fields. */
  readonly secretKeys: ReadonlySet<string>
  /** Every field's default (secrets included). */
  readonly defaults: Readonly<Record<string, JsonValue>>
}

/** A group (or its config) is wrong: the message says what and how to fix it. */
export class SettingsDefinitionError extends Error {
  override readonly name = 'SettingsDefinitionError'
}

const GROUP_NAME = /^[a-z][a-z0-9_]{0,47}$/
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/
/**
 * `<resource>.<action>`, exactly two parts: the contracts' permission shape, and the only one
 * `@strutvane/auth` role maps can grant (a third part would never match a role, so the group
 * could never be opened). No wildcards: a group checks one concrete permission.
 */
const PERMISSION = /^[a-z][a-zA-Z0-9_-]{0,63}\.[a-zA-Z][a-zA-Z0-9_-]{0,63}$/
const RESERVED = new Set(['__proto__', 'constructor', 'prototype'])

/** The most fields one group may declare. */
export const MAX_FIELDS = 100

/**
 * Turn `invoicePrefix` / `due_days` into `Invoice prefix` / `Due days`.
 *
 * @example
 * humanize('invoicePrefix') // 'Invoice prefix'
 */
export function humanize(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/_/g, ' ')
    .trim()
    .toLowerCase()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

/**
 * Declare a settings group.
 *
 * @example
 * export const billing = defineSettings('billing', {
 *   scope: 'tenant',
 *   label: 'Billing',
 *   fields: {
 *     currency: s.enum(['USD', 'EUR', 'INR']).default('USD'),
 *     dueDays: s.integer({ min: 0, max: 365 }).default(30),
 *     stripeKey: s.string({ max: 200 }).nullable().secret(),
 *   },
 * })
 */
export function defineSettings<const TFields extends SettingsFields>(
  name: string,
  options: SettingsOptions<TFields>,
): SettingsGroup<TFields> {
  if (typeof name !== 'string' || !GROUP_NAME.test(name))
    throw new SettingsDefinitionError(
      `Settings group name "${String(name).slice(0, 60)}" is not valid: use lowercase letters, digits and _, starting with a letter (at most 48 characters), e.g. "billing".`,
    )
  if (!(SETTINGS_SCOPES as readonly unknown[]).includes(options.scope))
    throw new SettingsDefinitionError(
      `Settings group "${name}": scope must be one of ${SETTINGS_SCOPES.join(', ')}.`,
    )
  const fieldsObject: unknown = options.fields
  if (typeof fieldsObject !== 'object' || fieldsObject === null || Array.isArray(fieldsObject))
    throw new SettingsDefinitionError(
      `Settings group "${name}": fields must be an object of s.* fields.`,
    )
  const keys = Object.keys(options.fields)
  if (keys.length === 0)
    throw new SettingsDefinitionError(
      `Settings group "${name}" declares no fields. Add at least one.`,
    )
  if (keys.length > MAX_FIELDS)
    throw new SettingsDefinitionError(
      `Settings group "${name}" declares ${keys.length} fields; the most is ${MAX_FIELDS}. Split it into several groups.`,
    )
  const defaults: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  const secretKeys = new Set<string>()
  for (const key of keys) {
    if (!FIELD_NAME.test(key) || RESERVED.has(key))
      throw new SettingsDefinitionError(
        `Settings group "${name}": field name "${key.slice(0, 60)}" is not valid: use letters, digits and _, starting with a letter (at most 64 characters).`,
      )
    const field = options.fields[key]
    if (field === undefined || typeof field.validate !== 'function')
      throw new SettingsDefinitionError(
        `Settings group "${name}": field "${key}" must be built with s.*.`,
      )
    if (!field.hasDefault || field.defaultValue === undefined)
      throw new SettingsDefinitionError(
        `Settings group "${name}": field "${key}" has no default. Add .default(value), or .nullable() to default to null.`,
      )
    const checked = field.validate(field.defaultValue)
    if (!(checked instanceof Promise) && !checked.ok)
      throw new SettingsDefinitionError(
        `Settings group "${name}": the default of "${key}" does not pass its own checks (${checked.issues.map((i) => i.code).join(', ')}).`,
      )
    // A promise (s.custom, s.list) is settled by checkGroupDefaults at boot; swallow it here so an
    // unhandled rejection can never escape a definition.
    if (checked instanceof Promise) checked.catch(() => undefined)
    defaults[key] = field.defaultValue
    if (field.isSecret) secretKeys.add(key)
  }
  const permissions: SettingsPermissions = {
    view: options.permissions?.view ?? `settings_${name}.view`,
    update: options.permissions?.update ?? `settings_${name}.update`,
  }
  for (const permission of [permissions.view, permissions.update])
    if (!PERMISSION.test(permission))
      throw new SettingsDefinitionError(
        `Settings group "${name}": permission "${permission.slice(0, 60)}" is not valid: use "<resource>.<action>" (two parts, letters, digits, _ and -), e.g. "settings_${name}.view".`,
      )
  return Object.freeze({
    name,
    scope: options.scope,
    label: options.label ?? humanize(name),
    description: options.description,
    http: options.http ?? true,
    permissions: Object.freeze(permissions),
    // A null-prototype copy: a stored or submitted key such as "toString" must look up nothing,
    // never an Object.prototype method.
    fields: Object.freeze(Object.assign(Object.create(null) as TFields, options.fields)),
    keys: Object.freeze([...keys]),
    secretKeys,
    defaults: Object.freeze(defaults),
  })
}

/**
 * Check every default again, awaiting asynchronous fields (`s.custom`, `s.list`). The provider
 * calls it at boot, so a bad default fails the boot.
 *
 * @example
 * await checkGroupDefaults([billing, preferences])
 */
export async function checkGroupDefaults(groups: readonly SettingsGroup[]): Promise<void> {
  for (const group of groups)
    for (const key of group.keys) {
      const field = group.fields[key]
      if (field === undefined) continue
      const result = await field.validate(group.defaults[key])
      if (!result.ok)
        throw new SettingsDefinitionError(
          `Settings group "${group.name}": the default of "${key}" does not pass its own checks (${result.issues.map((i) => i.code).join(', ')}).`,
        )
    }
}

/**
 * Refuse two groups with one name (the HTTP API and the store key groups by name).
 *
 * @example
 * checkUniqueNames([billing, preferences])
 */
export function checkUniqueNames(groups: readonly SettingsGroup[]): void {
  const seen = new Set<string>()
  for (const group of groups) {
    if (seen.has(group.name))
      throw new SettingsDefinitionError(
        `Two settings groups are named "${group.name}". Rename one.`,
      )
    seen.add(group.name)
  }
}

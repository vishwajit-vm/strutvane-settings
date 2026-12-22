/**
 * `@strutvane/settings`: typed, database-backed settings for Strutvane apps (spatie/laravel-settings).
 *
 * Declare a group once, read and write it anywhere on the server:
 *
 * ```ts
 * import { defineSettings, s, SettingsToken } from '@strutvane/settings'
 *
 * export const billing = defineSettings('billing', {
 *   scope: 'tenant',
 *   fields: {
 *     currency: s.enum(['USD', 'EUR']).default('USD'),
 *     stripeKey: s.string({ max: 200 }).nullable().secret(),
 *   },
 * })
 *
 * const { currency, stripeKey } = await app.make(SettingsToken).get(billing, { tenant })
 * ```
 *
 * The provider (`@strutvane/settings/provider`) binds the service and serves the JSON API; the
 * installer (`node strut install:settings`) sets everything up. Design: RFC.md.
 *
 * @module
 */
export { cacheKey, SettingsCache } from './cache.ts'
export { CONFIG_KEY, DEFAULT_CACHE_TTL, readConfig, type SettingsConfig } from './config.ts'
export {
  checkGroupDefaults,
  checkUniqueNames,
  defineSettings,
  humanize,
  MAX_FIELDS,
  SETTINGS_SCOPES,
  SettingsDefinitionError,
  type SettingsFields,
  type SettingsGroup,
  type SettingsOptions,
  type SettingsPatch,
  type SettingsPermissions,
  type SettingsScope,
  type SettingsValues,
} from './define.ts'
export {
  type CustomOptions,
  DEFAULT_CUSTOM_MAX_BYTES,
  DEFAULT_LIST_MAX,
  DEFAULT_STRING_MAX,
  type FieldDescriptor,
  type FieldIssue,
  type FieldKind,
  type FieldResult,
  type ListOptions,
  type NumberOptions,
  SettingField,
  type StringOptions,
  s,
} from './fields.ts'
export { DEFAULT_MAX_BODY_BYTES } from './http/body.ts'
export {
  createSettingsHandler,
  DEFAULT_BASE_PATH,
  type SettingsHandler,
  type SettingsHandlerOptions,
  type SettingsRequestContext,
  WIRE_VERSION,
} from './http/handler.ts'
export { DEFAULT_RATE_LIMIT } from './http/limiter.ts'
export { SETTINGS_PROBLEM_CODES, type SettingsProblemCode } from './http/problems.ts'
export {
  FORBIDDEN_KEYS,
  type JsonObject,
  type JsonValue,
  MAX_DEPTH,
  readJson,
  toJsonValue,
} from './json.ts'
export {
  SettingsManager,
  type SettingsManagerOptions,
  type SettingsOwner,
  SettingsOwnerError,
  type SettingsSnapshot,
  type WriteOptions,
} from './manager.ts'
export { formatMessage, type MessageCatalog, SETTINGS_MESSAGES_EN } from './messages.ts'
export { type SecretsEncrypter, secretCodec, secretPurpose } from './secrets.ts'
export {
  type OwnerRef,
  SettingsStore,
  type SettingsStoreOptions,
  type StoredRow,
} from './store/store.ts'
export {
  type CreateTablesOptions,
  createSettingsTables,
  GLOBAL_TABLE,
  TENANT_TABLE,
  tenantRlsStatements,
} from './store/tables.ts'
export { SettingsGroupsToken, SettingsToken } from './tokens.ts'
export { MAX_PAYLOAD_BYTES } from './values.ts'

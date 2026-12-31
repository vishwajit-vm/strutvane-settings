/**
 * Every sentence the package sends, in one catalog (RFC-0003: messages come from catalogs, never
 * hard-coded). Apps translate by passing a partial catalog over this one (`messages` in the
 * provider options). Keys are stable; the last segment of a `settings.issue.*` key is the issue
 * `code` clients react to.
 *
 * Placeholders are `{name}`; a missing parameter stays visible as `{name}` rather than becoming
 * "undefined". No message ever contains a settings value: parameters are names and limits only,
 * so a secret can't reach a problem detail through a message.
 *
 * @module
 */

/** A message catalog: key → text with `{placeholders}`. */
export type MessageCatalog = Readonly<Record<string, string>>

/** The English catalog. */
export const SETTINGS_MESSAGES_EN: MessageCatalog = Object.freeze({
  'settings.problem.not_found': 'There is no settings group with this name here.',
  'settings.problem.forbidden': 'You may not change these settings.',
  'settings.problem.unauthenticated': 'Sign in to see your settings.',
  'settings.problem.validation_failed': 'Some settings are not valid.',
  'settings.problem.method_not_allowed': 'Settings can be read (GET) or changed (PATCH).',
  'settings.problem.unsupported_media_type':
    'Send the settings as JSON (Content-Type: application/json).',
  'settings.problem.payload_too_large': 'The request is larger than {max} bytes.',
  'settings.problem.stale_record':
    'These settings were changed by someone else. Reload them and try again.',
  'settings.problem.rate_limited': 'Too many settings requests. Wait a moment and try again.',
  'settings.problem.internal_error':
    'The settings could not be loaded or saved. The error was logged.',
  'settings.issue.unknown_setting': '"{field}" is not a setting of this group.',
  'settings.issue.unknown_parameter':
    '"{field}" is not allowed here. Send "values" and, optionally, "revision".',
  'settings.issue.invalid_json': 'The request body is not valid JSON.',
  'settings.issue.forbidden_key': '"{key}" can not be used as a key.',
  'settings.issue.too_deep': 'The value is nested too deeply.',
  'settings.issue.invalid_characters': '{attribute} contains a character that can not be stored.',
  'settings.issue.required': '{attribute} is required.',
  'settings.issue.invalid_type': '{attribute} must be a {expected}.',
  'settings.issue.too_short': '{attribute} must be at least {min} characters.',
  'settings.issue.too_long': '{attribute} must be at most {max} characters.',
  'settings.issue.invalid_format': '{attribute} is not in the expected format.',
  'settings.issue.too_small': '{attribute} must be at least {min}.',
  'settings.issue.too_big': '{attribute} must be at most {max}.',
  'settings.issue.not_in_list': '{attribute} must be one of: {allowed}.',
  'settings.issue.too_few_items': '{attribute} must have at least {min} items.',
  'settings.issue.too_many_items': '{attribute} must have at most {max} items.',
  'settings.issue.duplicate_item': '{attribute} must not contain the same item twice.',
  'settings.issue.too_large': '{attribute} is larger than {max} bytes.',
  'settings.issue.invalid_value': '{attribute} is not valid.',
  'settings.issue.invalid_revision': 'revision must be a whole number of 0 or more.',
  'settings.issue.values_required': 'Send the settings to change as an object under "values".',
  'settings.install.table_clash':
    "Nothing was installed: your app already declares a \"{table}\" table in {path}.{others} @strutvane/settings needs its own settings and tenant_settings tables (fixed names) and never shares or overwrites yours. Rename your table first (a migration with schema.rename('{table}', 'app_{table}'), and the new name in its model), run node strut migrate, then run node strut install:settings again.",
  'settings.install.scan_failed':
    'Nothing was installed: {path} could not be read ({code}), so the installer could not check it for a settings or tenant_settings table. Make it readable, then run node strut install:settings again.',
  // The detail comes from install/tenancy.ts (shared with the other add-on installers).
  'settings.install.tenancy_unreadable': 'Nothing was installed: {detail}',
  'settings.install.tenancy_mismatch': '{detail}',
})

/**
 * Fill a message's `{placeholders}`.
 *
 * @example
 * formatMessage('settings.issue.too_long', { attribute: 'Invoice prefix', max: 10 })
 * // 'Invoice prefix must be at most 10 characters.'
 */
export function formatMessage(
  key: string,
  params: Readonly<Record<string, string | number>> = {},
  catalog: MessageCatalog = SETTINGS_MESSAGES_EN,
): string {
  const template = catalog[key] ?? SETTINGS_MESSAGES_EN[key] ?? key
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (whole, name: string) =>
    Object.hasOwn(params, name) ? String(params[name]) : whole,
  )
}

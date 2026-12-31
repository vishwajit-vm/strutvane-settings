/**
 * Reading an app's tenancy as **text**, for the installer (acceptance A-15 and A-16, 2026-12-29).
 *
 * An installer must never run app code, so it reads `config/tenancy.ts` as text. The file comes in
 * two shapes, and both must count:
 *
 * - the skeleton's TypeScript: `export default { enabled: true, column: 'tenant_id' }`;
 * - the installer's JSON (create-strutvane `--teams`): `export default { "enabled": true, ... }`.
 *
 * Version 0.1.0 matched only the unquoted key, so a teams app made by `npm create strutvane` was
 * read as "tenancy off" and got tables without the tenant column (A-16). This reader:
 *
 * - ignores comments (line and block), but never a `//` inside a string (`"https://…"`);
 * - takes the key quoted or not (`enabled`, `"enabled"`, `'enabled'`), with any whitespace;
 * - says **unknown** (`undefined`) instead of guessing when the value is not a literal
 *   (`enabled: env.boolean('TEAMS')`) or when two `enabled` keys disagree: the installer then
 *   refuses and asks for `--tenancy` / `--no-tenancy` (fail closed, never a silent wrong table).
 *
 * It also reads the tenant column of an already written migration (`t.tenant()` /
 * `t.tenant('team_id')`), so installing again can tell when the existing migration doesn't match
 * the app's tenancy (A-15) and stop with the exact fix, instead of keeping the wrong file and
 * printing "0 file(s) changed".
 *
 * The framework reads the same file for its generators (`console/make/app-tenancy.ts`) but does
 * not export that reader to packages yet.
 * TODO(https://github.com/vishwajit-vm/strutvane-framework/issues/151): use the devkit's shared
 * `readTenancyConfig()` once the framework ships it, and delete this module.
 *
 * Pure functions only (no file access), so every shape is easy to test.
 *
 * @module
 */

/** The tenant column `t.tenant()` uses when `config/tenancy.ts` names none. */
export const DEFAULT_TENANT_COLUMN = 'tenant_id'

/** Where an app keeps its tenancy settings, relative to the project root. */
export const TENANCY_CONFIG_PATH = 'config/tenancy.ts'

/** A tenant column name the migrations accept: lowercase, starting with a letter, at most 63. */
const COLUMN_NAME = /^[a-z][a-z0-9_]{0,62}$/

/**
 * What `config/tenancy.ts` says, read as text.
 *
 * @example
 * const text: TenancyText = { enabled: true, column: 'tenant_id' }
 */
export interface TenancyText {
  /**
   * `true` / `false` as written. A missing file or a missing key is `false` (the framework's
   * default). `undefined` when the file sets it in a way text can't read (code, or two keys that
   * disagree).
   */
  readonly enabled: boolean | undefined
  /** The tenant column (`tenant_id` when not named); `undefined` when it can't be read. */
  readonly column: string | undefined
}

/**
 * The decision an installer acts on: tenancy on or off, and the tenant column.
 *
 * @example
 * const decision: TenancyDecision = { tenancy: true, column: 'tenant_id' }
 */
export interface TenancyDecision {
  readonly tenancy: boolean
  readonly column: string
}

/**
 * Why no decision could be made: `enabled` or `column` is set in a way text can't read, and no
 * `--tenancy` / `--no-tenancy` answer settles it.
 *
 * @example
 * const refusal: TenancyUnreadable = { unreadable: 'enabled' }
 */
export interface TenancyUnreadable {
  readonly unreadable: 'enabled' | 'column'
}

/**
 * TypeScript source with its comments blanked out. Strings (`'…'`, `"…"`, `` `…` ``) are kept as
 * they are, so a `//` inside a URL is not a comment, and a comment that mentions
 * `enabled: true` in prose never counts as code.
 *
 * @example
 * withoutComments('a // enabled: true\nb') // 'a \nb'
 * withoutComments('"https://x" // note') // '"https://x" '
 */
export function withoutComments(source: string): string {
  let out = ''
  let index = 0
  while (index < source.length) {
    const char = source[index] ?? ''
    const next = source[index + 1] ?? ''
    if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index)
      index = end === -1 ? source.length : end
      continue
    }
    if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2)
      // An unclosed block comment runs to the end of the file, as in TypeScript.
      index = end === -1 ? source.length : end + 2
      out += ' '
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      const end = stringEnd(source, index)
      out += source.slice(index, end)
      index = end
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** The index just after the string literal that starts at `start` (or the end of the source). */
function stringEnd(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1
  while (index < source.length) {
    const char = source[index]
    if (char === '\\') index += 2
    else if (char === quote) return index + 1
    // A quote that is not a template string ends at the line's end (an unterminated literal).
    else if (char === '\n' && quote !== '`') return index
    else index += 1
  }
  return source.length
}

/**
 * `key:` as an object key: right after `{` or `,` (so not inside a longer name or a string such as
 * `"https://x/enabled: true"`), bare or quoted with the same quote on both sides.
 */
function keyPattern(key: string, value: string): RegExp {
  return new RegExp(`(?<=[{,]\\s*)(["'\`]?)${key}\\1\\s*:\\s*${value}`, 'g')
}

const ENABLED_KEY = keyPattern('enabled', '')
const ENABLED_LITERAL = keyPattern('enabled', '(true|false)(?![\\w$])')
const COLUMN_KEY = keyPattern('column', '')
const COLUMN_LITERAL = keyPattern('column', '(["\'`])([^"\'`\\n]*)\\2')

/**
 * Read the text of a `config/tenancy.ts` (`undefined`: the file doesn't exist).
 *
 * @example
 * tenancyFromText('export default { "enabled": true, "column": "tenant_id" }')
 * // { enabled: true, column: 'tenant_id' }
 * tenancyFromText(undefined) // { enabled: false, column: 'tenant_id' }
 * tenancyFromText('export default { enabled: env.boolean("TEAMS") }') // { enabled: undefined, … }
 */
export function tenancyFromText(source: string | undefined): TenancyText {
  if (source === undefined) return { enabled: false, column: DEFAULT_TENANT_COLUMN }
  const code = withoutComments(source)
  return { enabled: enabledOf(code), column: columnOf(code) }
}

function enabledOf(code: string): boolean | undefined {
  const keys = [...code.matchAll(ENABLED_KEY)].length
  if (keys === 0) return false
  const values = new Set([...code.matchAll(ENABLED_LITERAL)].map((match) => match[2] === 'true'))
  // Every key must be a literal, and all must agree; otherwise text can't say.
  if (values.size !== 1 || [...code.matchAll(ENABLED_LITERAL)].length !== keys) return undefined
  return values.has(true)
}

function columnOf(code: string): string | undefined {
  const keys = [...code.matchAll(COLUMN_KEY)].length
  if (keys === 0) return DEFAULT_TENANT_COLUMN
  const values = new Set([...code.matchAll(COLUMN_LITERAL)].map((match) => match[3] ?? ''))
  if (values.size !== 1 || [...code.matchAll(COLUMN_LITERAL)].length !== keys) return undefined
  const [column] = values
  return column !== undefined && COLUMN_NAME.test(column) ? column : undefined
}

/**
 * Decide tenancy for an install: an explicit answer (`--tenancy` → `true`, `--no-tenancy` →
 * `false`) wins over the file; otherwise the file decides. Returns {@link TenancyUnreadable} when
 * the file can't be read and the answer doesn't settle it.
 *
 * @example
 * decideTenancy(undefined, tenancyFromText('export default { "enabled": true }'))
 * // { tenancy: true, column: 'tenant_id' }
 * decideTenancy(false, { enabled: undefined, column: undefined }) // { tenancy: false, column: 'tenant_id' }
 */
export function decideTenancy(
  answer: unknown,
  text: TenancyText,
): TenancyDecision | TenancyUnreadable {
  const tenancy = typeof answer === 'boolean' ? answer : text.enabled
  if (tenancy === undefined) return { unreadable: 'enabled' }
  if (!tenancy) return { tenancy: false, column: text.column ?? DEFAULT_TENANT_COLUMN }
  if (text.column === undefined) return { unreadable: 'column' }
  return { tenancy: true, column: text.column }
}

/**
 * The tenancy an existing migration was written with: the column of its `t.tenant(…)` call, or
 * `undefined` when it has none. Comments are ignored (the package's own migrations explain
 * `t.tenant()` in prose).
 *
 * @example
 * migrationTenantColumn("t.tenant()") // 'tenant_id'
 * migrationTenantColumn("t.tenant('team_id')") // 'team_id'
 * migrationTenantColumn("// t.tenant() scopes it\nt.string('uuid')") // undefined
 */
export function migrationTenantColumn(source: string): string | undefined {
  const match = /\.tenant\(\s*(?:(["'`])([^"'`\n]*)\1)?\s*\)/.exec(withoutComments(source))
  if (match === null) return undefined
  return match[2] ?? DEFAULT_TENANT_COLUMN
}

/**
 * Does an existing migration match the decision? `undefined` when it does; otherwise what it has
 * (`undefined` column: no tenant column at all).
 *
 * @example
 * migrationMismatch("t.string('uuid')", { tenancy: true, column: 'tenant_id' })
 * // { has: undefined }
 */
export function migrationMismatch(
  source: string,
  decision: TenancyDecision,
): { readonly has: string | undefined } | undefined {
  const has = migrationTenantColumn(source)
  const wanted = decision.tenancy ? decision.column : undefined
  return has === wanted ? undefined : { has }
}

/**
 * The fix for a mismatched migration, as one message: what is wrong, and the exact steps for a
 * migration that has not run yet and for one that has (A-15).
 *
 * @example
 * mismatchFix({ path, command: 'install:webhooks', decision, has: undefined })
 */
export function mismatchFix(options: {
  readonly path: string
  readonly command: string
  readonly decision: TenancyDecision
  readonly has: string | undefined
}): string {
  const { path, command, decision, has } = options
  const found = has === undefined ? 'without a tenant column' : `with the tenant column ${has}`
  const wanted = decision.tenancy
    ? `tenancy is on with the tenant column ${decision.column}`
    : 'tenancy is off'
  const flag = decision.tenancy ? ' --tenancy' : ' --no-tenancy'
  return [
    `${path} was written ${found}, but ${wanted} (${TENANCY_CONFIG_PATH}, or the --tenancy / --no-tenancy answer).`,
    'The installer never overwrites an existing file, so it stopped and changed nothing.',
    `If node strut migrate has not run it yet: delete ${path}, then run node strut ${command}${flag} again.`,
    `If it already ran (node strut migrate:status lists it as ran): run node strut migrate:rollback until it is rolled back (this drops its tables and their rows), delete ${path}, run node strut ${command}${flag}, then node strut migrate.`,
  ].join(' ')
}

/**
 * The message for {@link TenancyUnreadable}: which setting can't be read, and how to answer.
 *
 * @example
 * unreadableFix({ unreadable: 'enabled' }, 'install:webhooks')
 */
export function unreadableFix(refusal: TenancyUnreadable, command: string): string {
  const setting =
    refusal.unreadable === 'enabled'
      ? 'enabled (whether tenancy is on)'
      : 'column (the tenant column name, lowercase letters, digits and _)'
  return `${TENANCY_CONFIG_PATH} sets ${setting} in a way the installer can't read as plain text. Write it as a plain value (enabled: true, column: 'tenant_id'), or say it when installing: node strut ${command} --tenancy, or --no-tenancy for global tables.`
}

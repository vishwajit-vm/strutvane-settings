/**
 * The table-name clash check `node strut install:settings` runs before it writes anything
 * (hub RFC-0018 §15 answer 4, the lead's decision): the package's tables have **fixed names**,
 * `settings` and `tenant_settings`, and when the app already declares a table with either name
 * the installer **refuses**, naming the clash and the fix. It never shares or overwrites that
 * table.
 *
 * **Why fixed names, and why refuse:** configurable names would spread into the migration, the
 * row-level security policy, cache keys and the docs for a rare case. Sharing the app's table
 * would mix its rows with ours, and a second `schema.create('settings')` would fail at
 * `node strut migrate`, after the install already "succeeded". Refusing up front leaves the app
 * exactly as it was.
 *
 * **What counts as declaring a table** (in every `.ts`/`.mts`/`.js`/`.mjs` file under
 * `database/migrations/` and `app/models/`, at any depth):
 * - a schema or query-builder call on it: `schema.create('settings', …)`, `schema.table(…)`,
 *   either name in `schema.rename(…)`, `db.table('settings')`;
 * - a model on it: `Model('settings', …)`;
 * - raw SQL creating it: `CREATE TABLE [IF NOT EXISTS] settings` (quoted or schema-qualified too).
 *
 * The package's own migration is skipped, so running the installer again still changes nothing.
 * A column named `settings` (`t.json('settings')`) is not a table and doesn't count.
 *
 * **Fail closed:** a folder or file that exists but can't be read refuses the install too
 * (`settings.install.scan_failed`): an unchecked file could hold the clash.
 *
 * @module
 */
import type { Dirent } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { formatMessage } from '../messages.ts'

/** The tables the package creates. Fixed names: no installer option renames them. */
export const SETTINGS_TABLES: readonly string[] = Object.freeze(['settings', 'tenant_settings'])

/** The folders (relative to the project root) where an app declares tables. */
export const TABLE_DECLARATION_DIRS: readonly string[] = Object.freeze([
  'database/migrations',
  'app/models',
])

/** The source files scanned. */
const SOURCE_FILE = /\.(?:[cm]?ts|[cm]?js)$/

/** How deep the scan goes below each folder (a guard against link loops, not a real limit). */
const MAX_DEPTH = 8

/** `.create('a'` / `.table('a'` / `.rename('a', 'b'`: the first one or two string arguments. */
const BUILDER_CALL =
  /\.\s*(?:create|table|rename)\s*\(\s*(['"`])([^'"`\n]+)\1(?:\s*,\s*(['"`])([^'"`\n]+)\3)?/g

/** `Model('a'`: a model class over a table. */
const MODEL_CALL = /\bModel\s*\(\s*(['"`])([^'"`\n]+)\1/g

/** `CREATE TABLE [IF NOT EXISTS] [schema.]name`, quoted with `"`, `` ` `` or `[ ]`, or bare. */
const CREATE_TABLE_SQL =
  /\bcreate\s+(?:temporary\s+|temp\s+)?table\s+(?:if\s+not\s+exists\s+)?((?:[`"[]?\w+[`"\]]?\.)?[`"[]?\w+[`"\]]?)/gi

/**
 * One table the app already declares under a name the package needs.
 *
 * @example
 * const clash: TableClash = { table: 'settings', path: 'database/migrations/2026_01_01_create_settings_table.ts' }
 */
export interface TableClash {
  /** `settings` or `tenant_settings`. */
  readonly table: string
  /** The project-relative POSIX path of the file that declares it. */
  readonly path: string
}

/** `public.Settings`, `"settings"`, `` `settings` ``, `[settings]` → `settings`. */
function bareName(name: string): string {
  const last = name.split('.').at(-1) ?? name
  return last
    .replace(/[`"[\]]/g, '')
    .trim()
    .toLowerCase()
}

/**
 * The package's table names that `source` declares (see the module doc for what counts), each
 * once, in {@link SETTINGS_TABLES} order. Pure, so it is easy to test.
 *
 * @example
 * settingsTablesIn("schema.create('settings', (t) => { t.id() })") // ['settings']
 * settingsTablesIn("t.json('settings')") // []
 */
export function settingsTablesIn(source: string): string[] {
  const named = new Set<string>()
  for (const match of source.matchAll(BUILDER_CALL)) {
    if (match[2] !== undefined) named.add(bareName(match[2]))
    if (match[4] !== undefined) named.add(bareName(match[4]))
  }
  for (const match of source.matchAll(MODEL_CALL))
    if (match[2] !== undefined) named.add(bareName(match[2]))
  for (const match of source.matchAll(CREATE_TABLE_SQL))
    if (match[1] !== undefined) named.add(bareName(match[1]))
  return SETTINGS_TABLES.filter((table) => named.has(table))
}

/** Thrown when the install must stop; its message comes from the catalog and says how to fix it. */
export class SettingsInstallError extends Error {
  override readonly name = 'SettingsInstallError'
  /** The catalog key of the message (stable). */
  readonly code:
    | 'settings.install.table_clash'
    | 'settings.install.scan_failed'
    | 'settings.install.tenancy_unreadable'
    | 'settings.install.tenancy_mismatch'

  constructor(
    code: SettingsInstallError['code'],
    params: Readonly<Record<string, string>>,
    options?: { readonly cause?: unknown },
  ) {
    super(formatMessage(code, params), options)
    this.code = code
  }
}

function scanFailed(path: string, error: unknown): SettingsInstallError {
  const code = (error as NodeJS.ErrnoException | undefined)?.code ?? 'error'
  return new SettingsInstallError('settings.install.scan_failed', { path, code }, { cause: error })
}

async function entriesOf(root: string, dir: string): Promise<Dirent[] | undefined> {
  try {
    return await readdir(join(root, ...dir.split('/')), { withFileTypes: true })
  } catch (error) {
    // A missing folder declares nothing; any other failure is a folder we couldn't check.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw scanFailed(dir, error)
  }
}

async function scanDir(
  root: string,
  dir: string,
  skip: ReadonlySet<string>,
  depth: number,
  found: TableClash[],
): Promise<void> {
  const entries = await entriesOf(root, dir)
  if (entries === undefined) return
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    const path = `${dir}/${entry.name}`
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || depth >= MAX_DEPTH) continue
      await scanDir(root, path, skip, depth + 1, found)
      continue
    }
    if (!SOURCE_FILE.test(entry.name) || skip.has(path)) continue
    let source: string
    try {
      source = await readFile(join(root, ...path.split('/')), 'utf8')
    } catch (error) {
      throw scanFailed(path, error)
    }
    for (const table of settingsTablesIn(source)) found.push({ table, path })
  }
}

/**
 * Every place the app already declares a `settings` or `tenant_settings` table, in path order.
 * `ownPaths` are the package's own files (its migration), which are skipped.
 *
 * @throws SettingsInstallError `settings.install.scan_failed` when a folder or file can't be read.
 * @example
 * const clashes = await findTableClashes('/srv/crm', ['database/migrations/2026_12_13_000000_create_settings_tables.ts'])
 */
export async function findTableClashes(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<TableClash[]> {
  const skip = new Set(ownPaths)
  const found: TableClash[] = []
  for (const dir of TABLE_DECLARATION_DIRS) await scanDir(projectRoot, dir, skip, 0, found)
  return found
}

/**
 * Refuse the install when the app already declares one of the package's tables (fail closed).
 * The message names the first clash, and every other one when there are several.
 *
 * @throws SettingsInstallError `settings.install.table_clash` or `settings.install.scan_failed`.
 * @example
 * await assertNoTableClash(ctx.projectRoot, [INSTALL_PATHS.migration])
 */
export async function assertNoTableClash(
  projectRoot: string,
  ownPaths: readonly string[],
): Promise<void> {
  const clashes = await findTableClashes(projectRoot, ownPaths)
  const first = clashes[0]
  if (first === undefined) return
  const others = clashes
    .slice(1)
    .map((c) => `"${c.table}" in ${c.path}`)
    .join(', ')
  throw new SettingsInstallError('settings.install.table_clash', {
    table: first.table,
    path: first.path,
    others: others === '' ? '' : ` Also: ${others}.`,
  })
}

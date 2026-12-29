/**
 * The table-name clash check (RFC-0018 §15 answer 4): fixed names, and `install:settings` refuses,
 * writing nothing, when the app already declares a `settings` or `tenant_settings` table.
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import * as fc from 'fast-check'
import { afterEach, describe, expect, test } from 'vitest'
import {
  assertNoTableClash,
  findTableClashes,
  SETTINGS_TABLES,
  SettingsInstallError,
  settingsTablesIn,
} from '../src/install/clash.ts'
import { INSTALL_PATHS, installer } from '../src/installer.ts'
import { formatMessage, SETTINGS_MESSAGES_EN } from '../src/messages.ts'

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function app(files: Readonly<Record<string, string>> = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'settings-clash-'))
  temps.push(root)
  const all: Record<string, string> = {
    'bootstrap/providers.ts':
      "import type { AnyProvider } from '@strutvane/framework'\n\nconst providers: readonly AnyProvider[] = []\n\nexport default providers\n",
    'config/index.ts': "import app from './app.ts'\n\nexport default { app }\n",
    '.env': 'APP_NAME=Blog\n',
    '.env.example': 'APP_NAME=\n',
    'package.json': '{ "name": "blog", "private": true }\n',
    'database/migrations/0001_01_01_000000_create_users_table.ts':
      "export default migration({ up(schema) { schema.create('users', (t) => { t.id(); t.json('settings') }) }, down(schema) { schema.dropIfExists('users') } })\n",
    'app/models/user.ts': "export class User extends Model('users', { fillable: ['name'] }) {}\n",
    ...files,
  }
  for (const [path, content] of Object.entries(all)) {
    mkdirSync(join(root, path, '..'), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  return root
}

describe('settingsTablesIn', () => {
  test.each([
    ["schema.create('settings', (t) => { t.id() })", ['settings']],
    ['schema.create("tenant_settings", (t) => t.tenant())', ['tenant_settings']],
    ['s . create ( `settings` , (t) => {})', ['settings']],
    ["schema.table('settings', (t) => { t.string('x') })", ['settings']],
    ["schema.rename('prefs', 'settings')", ['settings']],
    ["schema.rename('tenant_settings', 'old')", ['tenant_settings']],
    ["await db.table('settings').where('a', 1)", ['settings']],
    ["class Setting extends Model('settings', { fillable: [] }) {}", ['settings']],
    ["Model('public.Settings')", ['settings']],
    ['CREATE TABLE settings (id int)', ['settings']],
    ['create table if not exists "tenant_settings" (id int)', ['tenant_settings']],
    ['CREATE TEMPORARY TABLE `settings` (id int)', ['settings']],
    ['CREATE TABLE [dbo].[settings] (id int)', ['settings']],
    [
      "schema.create('settings', () => {}); schema.create('tenant_settings', () => {})",
      ['settings', 'tenant_settings'],
    ],
  ])('%s declares %j', (source, expected) => {
    expect(settingsTablesIn(source)).toEqual(expected)
  })

  test.each([
    "t.json('settings')",
    "t.string('tenant_settings')",
    "schema.create('user_settings', (t) => {})",
    "schema.create('settings_archive', (t) => {})",
    "schema.dropIfExists('settings')",
    "const settings = 'settings'",
    '// settings live elsewhere',
    'CREATE TABLE app_settings (id int)',
  ])('%s declares nothing', (source) => {
    expect(settingsTablesIn(source)).toEqual([])
  })

  test('never throws and only answers known names (fuzzed)', async () => {
    await fc.assert(
      fc.property(fc.string({ maxLength: 200 }), (source) => {
        for (const table of settingsTablesIn(source)) expect(SETTINGS_TABLES).toContain(table)
      }),
      { numRuns: 500 },
    )
  })
})

describe('findTableClashes', () => {
  test('finds declarations in migrations and models at any depth, in path order', async () => {
    const root = app({
      'database/migrations/legacy/2020_01_01_create_settings_table.ts':
        "schema.create('settings', (t) => {})",
      'app/models/setting.model.ts': "export class Setting extends Model('settings') {}",
      'app/models/notes.md': "schema.create('settings')",
      'database/migrations/node_modules/x.ts': "schema.create('settings')",
    })
    expect(await findTableClashes(root, [])).toEqual([
      { table: 'settings', path: 'database/migrations/legacy/2020_01_01_create_settings_table.ts' },
      { table: 'settings', path: 'app/models/setting.model.ts' },
    ])
  })

  test('skips the package own files and missing folders', async () => {
    const root = mkdtempSync(join(tmpdir(), 'settings-clash-empty-'))
    temps.push(root)
    expect(await findTableClashes(root, [])).toEqual([])
    const own = app({ [INSTALL_PATHS.migration]: "schema.create('settings', (t) => {})" })
    expect(await findTableClashes(own, [INSTALL_PATHS.migration])).toEqual([])
  })

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'an unreadable file refuses (fail closed)',
    async () => {
      const root = app({ 'database/migrations/secret.ts': "schema.create('posts')" })
      chmodSync(join(root, 'database/migrations/secret.ts'), 0o000)
      try {
        await expect(findTableClashes(root, [])).rejects.toMatchObject({
          code: 'settings.install.scan_failed',
        })
      } finally {
        chmodSync(join(root, 'database/migrations/secret.ts'), 0o644)
      }
    },
  )

  test('a path that is a file where a folder should be refuses (fail closed)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'settings-clash-odd-'))
    temps.push(root)
    mkdirSync(join(root, 'database'))
    writeFileSync(join(root, 'database', 'migrations'), 'not a folder')
    const error = await findTableClashes(root, []).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SettingsInstallError)
    expect((error as SettingsInstallError).code).toBe('settings.install.scan_failed')
    expect((error as SettingsInstallError).message).toContain('database/migrations')
    expect((error as SettingsInstallError).message).toContain('ENOTDIR')
  })
})

describe('assertNoTableClash', () => {
  test('names the first clash and every other one, with the fix', async () => {
    const root = app({
      'database/migrations/2020_01_01_create_settings_table.ts': "schema.create('settings')",
      'database/migrations/2020_01_02_create_tenant_settings_table.ts':
        "schema.create('tenant_settings')",
    })
    const error = await assertNoTableClash(root, []).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(SettingsInstallError)
    const { code, message } = error as SettingsInstallError
    expect(code).toBe('settings.install.table_clash')
    expect(message).toContain(
      'already declares a "settings" table in database/migrations/2020_01_01_create_settings_table.ts',
    )
    expect(message).toContain(
      'Also: "tenant_settings" in database/migrations/2020_01_02_create_tenant_settings_table.ts.',
    )
    expect(message).toContain("schema.rename('settings', 'app_settings')")
    expect(message).toContain('node strut install:settings again')
    expect(message).not.toMatch(/\{\w+\}/)
  })

  test('the messages come from the catalog and can be translated', () => {
    expect(SETTINGS_MESSAGES_EN['settings.install.table_clash']).toBeDefined()
    expect(SETTINGS_MESSAGES_EN['settings.install.scan_failed']).toBeDefined()
    expect(
      formatMessage('settings.install.scan_failed', { path: 'a.ts', code: 'EACCES' }),
    ).toContain('a.ts could not be read (EACCES)')
  })
})

describe('install:settings with a clash', () => {
  test.each([
    [
      'database/migrations/2020_01_01_create_settings_table.ts',
      "schema.create('settings', (t) => { t.id() })",
    ],
    [
      'database/migrations/2020_01_01_teams.ts',
      "schema.create('tenant_settings', (t) => { t.id() })",
    ],
    ['app/models/setting.ts', "export class Setting extends Model('settings', {}) {}"],
  ])('refuses and writes nothing (%s)', async (path, source) => {
    const root = app({ [path]: source })
    const before = readFileSync(join(root, 'bootstrap/providers.ts'), 'utf8')
    const run = runInstaller(installer, { projectRoot: root })
    await expect(run).rejects.toMatchObject({ code: 'installer_failed' })
    await expect(runInstaller(installer, { projectRoot: root })).rejects.toThrow(
      `already declares a "${source.includes('tenant_settings') ? 'tenant_settings' : 'settings'}" table in ${path}`,
    )
    expect(existsSync(join(root, INSTALL_PATHS.migration))).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(readFileSync(join(root, 'bootstrap/providers.ts'), 'utf8')).toBe(before)
    expect(readFileSync(join(root, '.env'), 'utf8')).toBe('APP_NAME=Blog\n')
  })

  test('a dry run refuses too', async () => {
    const root = app({ 'app/models/setting.ts': "Model('settings')" })
    await expect(runInstaller(installer, { projectRoot: root, dryRun: true })).rejects.toThrow(
      'already declares a "settings" table',
    )
  })

  test('a users table with a settings column installs, and stays idempotent', async () => {
    const root = app()
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
    expect(existsSync(join(root, INSTALL_PATHS.migration))).toBe(true)
  })
})

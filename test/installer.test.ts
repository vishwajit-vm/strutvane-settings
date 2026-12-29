/**
 * The installer through the framework's real installer kit (staged, transactional writes), on a
 * skeleton-shaped app, plus the migration template replayed against a recording schema builder.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { checkIdempotent, runInstaller } from '@strutvane/framework/devkit'
import type {
  Blueprint,
  CreateTableOptions,
  Migration,
  SchemaBuilder,
} from '@strutvane/framework/schema'
import { afterEach, describe, expect, test } from 'vitest'
import { SettingsInstallError } from '../src/install/clash.ts'
import { addConfigKey, addProvider, removeConfigKey, removeProvider } from '../src/install/patch.ts'
import {
  CONFIG_TEMPLATE,
  EXAMPLE_TEMPLATE,
  GROUPS_TEMPLATE,
  migrationTemplate,
  PROVIDER_TEMPLATE,
} from '../src/install/stubs.ts'
import installerDefault, { INSTALL_PATHS, installer } from '../src/installer.ts'

const PROVIDERS = `// The service providers that run at boot.
import type { AnyProvider } from '@strutvane/framework'
import { AppServiceProvider } from '../app/providers/app.provider.ts'

const providers: readonly AnyProvider[] = [AppServiceProvider]

export default providers
`

const CONFIG_INDEX = `import type { ConfigFiles } from '@strutvane/framework'
import app from './app.ts'
import cache from './cache.ts'

export default { app, cache } satisfies ConfigFiles
`

const TENANCY_ON = `// Teams.
export default {
  enabled: true,
  /** The column that holds each row's team. */
  column: 'team_id',
}
`

const temps: string[] = []
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function skeleton(options: { readonly tenancy?: string } = {}): string {
  const root = mkdtempSync(join(tmpdir(), 'settings-install-'))
  temps.push(root)
  mkdirSync(join(root, 'bootstrap'), { recursive: true })
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'bootstrap', 'providers.ts'), PROVIDERS)
  writeFileSync(join(root, 'config', 'index.ts'), CONFIG_INDEX)
  if (options.tenancy !== undefined)
    writeFileSync(join(root, INSTALL_PATHS.tenancy), options.tenancy)
  writeFileSync(join(root, '.env'), 'APP_NAME=Blog\n')
  writeFileSync(join(root, '.env.example'), 'APP_NAME=\n')
  writeFileSync(join(root, 'package.json'), '{ "name": "blog", "private": true }\n')
  return root
}

const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8')
const warnings = (result: { messages: readonly { level: string; message: string }[] }) =>
  result.messages
    .filter((m) => m.level === 'warn')
    .map((m) => m.message)
    .join('\n')

describe('installer', () => {
  test('writes every file and registers provider and config', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root })
    expect(result.committed).toBe(true)
    expect(read(root, INSTALL_PATHS.config)).toBe(CONFIG_TEMPLATE)
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate(undefined))
    expect(read(root, INSTALL_PATHS.example)).toBe(EXAMPLE_TEMPLATE)
    expect(read(root, INSTALL_PATHS.groups)).toBe(GROUPS_TEMPLATE)
    expect(read(root, INSTALL_PATHS.provider)).toBe(PROVIDER_TEMPLATE)
    expect(read(root, '.env')).toMatch(/^SETTINGS_CACHE_TTL=60$/m)
    expect(read(root, '.env.example')).toMatch(/^SETTINGS_CACHE_TTL=/m)
    expect(read(root, 'bootstrap/providers.ts')).toContain(
      "import settingsProvider from '../app/providers/settings.provider.ts'",
    )
    expect(read(root, 'bootstrap/providers.ts')).toContain('[AppServiceProvider, settingsProvider]')
    expect(read(root, 'config/index.ts')).toContain("import settings from './settings.ts'")
    expect(read(root, 'config/index.ts')).toContain('{ app, cache, settings }')
    expect(installerDefault).toBe(installer)
    expect(result.messages.map((m) => m.message).join('\n')).toContain('Tenancy is off')
  })

  test('with tenancy on, the migration adds the tenant table on the app column', async () => {
    const root = skeleton({ tenancy: TENANCY_ON })
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate('team_id'))
    expect(read(root, INSTALL_PATHS.migration)).toContain("t.tenant('team_id')")
  })

  test('the tenancy answer wins over the detection', async () => {
    const off = skeleton({ tenancy: TENANCY_ON })
    await runInstaller(installer, { projectRoot: off, answers: { tenancy: false } })
    expect(read(off, INSTALL_PATHS.migration)).not.toContain('tenant_settings')
    const on = skeleton()
    await runInstaller(installer, { projectRoot: on, answers: { tenancy: true } })
    expect(read(on, INSTALL_PATHS.migration)).toContain('t.tenant()')
  })

  test('is idempotent and keeps app-owned files', async () => {
    const root = skeleton()
    await checkIdempotent(installer, { projectRoot: root })
    writeFileSync(join(root, INSTALL_PATHS.config), '// mine\n')
    await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.config)).toBe('// mine\n')
  })

  test('leaves unrecognised files alone and says what to add', async () => {
    const root = skeleton()
    writeFileSync(join(root, 'bootstrap', 'providers.ts'), 'export default loadProviders()\n')
    writeFileSync(join(root, 'config', 'index.ts'), 'export default loadConfig()\n')
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, 'bootstrap/providers.ts')).toBe('export default loadProviders()\n')
    expect(warnings(result)).toContain('bootstrap/providers.ts has an unexpected shape')
    expect(warnings(result)).toContain('config/index.ts has an unexpected shape')
  })

  test('missing files: a warning, never a guess; a legacy config gets the provider', async () => {
    const root = skeleton()
    rmSync(join(root, 'bootstrap', 'providers.ts'))
    rmSync(join(root, 'config', 'index.ts'))
    const result = await runInstaller(installer, { projectRoot: root })
    expect(warnings(result)).toContain('config/index.ts was not found')
    expect(warnings(result)).toContain('Neither bootstrap/providers.ts nor strutvane.config.ts')
    const undone = await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(undone.committed).toBe(true)
    const legacy = skeleton()
    rmSync(join(legacy, 'bootstrap', 'providers.ts'))
    writeFileSync(join(legacy, 'strutvane.config.ts'), 'export default { providers: [] }\n')
    const legacyResult = await runInstaller(installer, { projectRoot: legacy })
    expect(legacyResult.committed).toBe(true)
    await runInstaller(installer, { projectRoot: legacy, mode: 'uninstall' })
  })

  test('uninstall restores provider and config byte for byte and keeps the app files', async () => {
    const root = skeleton()
    await runInstaller(installer, { projectRoot: root })
    await runInstaller(installer, { projectRoot: root, mode: 'uninstall' })
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    expect(read(root, 'config/index.ts')).toBe(CONFIG_INDEX)
    expect(read(root, '.env')).not.toContain('SETTINGS_CACHE_TTL')
    for (const path of [
      INSTALL_PATHS.config,
      INSTALL_PATHS.migration,
      INSTALL_PATHS.groups,
      INSTALL_PATHS.provider,
    ])
      expect(existsSync(join(root, path))).toBe(true)
  })

  test('a dry run writes nothing', async () => {
    const root = skeleton()
    const result = await runInstaller(installer, { projectRoot: root, dryRun: true })
    expect(result.committed).toBe(false)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
  })
})

describe('teams apps made by create-strutvane (acceptance A-15, A-16)', () => {
  /** What create-strutvane 0.5.7 writes for `--teams`: JSON, quoted keys. */
  const INSTALLER_TENANCY = `// Teams: each customer company sees only its own data.
// "resolver": how a request picks its team (the in-app team switcher, or the subdomain).
export default {
  "enabled": true,
  "column": "tenant_id",
  "resolver": "session"
}
`

  /** The installer's own error under the devkit's wrapper. */
  async function refusal(run: Promise<unknown>): Promise<SettingsInstallError> {
    const failed = await run.then(
      () => undefined,
      (error: unknown) => error,
    )
    const cause = (failed as { readonly cause?: unknown } | undefined)?.cause
    if (cause instanceof SettingsInstallError) return cause
    throw new Error(`the install was not refused by the installer: ${String(failed)}`)
  }

  test('reads the quoted "enabled": true and adds tenant_settings, saying so', async () => {
    const root = skeleton({ tenancy: INSTALLER_TENANCY })
    const result = await runInstaller(installer, { projectRoot: root })
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate('tenant_id'))
    const text = result.messages.map((m) => m.message).join('\n')
    expect(text).toContain('Tenancy is on: tenant_settings has the tenant column tenant_id.')
    expect(text).not.toContain('Tenancy is off')
  })

  test.each([
    ['installing again', {}],
    ['installing again with --tenancy', { tenancy: true }],
  ])('%s over a global migration refuses with the fix and changes nothing', async (_n, answers) => {
    const root = skeleton({ tenancy: INSTALLER_TENANCY })
    const wrong = migrationTemplate(undefined)
    mkdirSync(join(root, 'database', 'migrations'), { recursive: true })
    writeFileSync(join(root, INSTALL_PATHS.migration), wrong)
    const error = await refusal(runInstaller(installer, { projectRoot: root, answers }))
    expect(error.code).toBe('settings.install.tenancy_mismatch')
    expect(error.message).toContain(
      `${INSTALL_PATHS.migration} was written without a tenant column`,
    )
    expect(error.message).toContain('tenancy is on with the tenant column tenant_id')
    expect(error.message).toContain(`delete ${INSTALL_PATHS.migration}`)
    expect(error.message).toContain('node strut install:settings --tenancy')
    expect(error.message).toContain('node strut migrate:rollback')
    expect(read(root, INSTALL_PATHS.migration)).toBe(wrong)
    expect(existsSync(join(root, INSTALL_PATHS.config))).toBe(false)
    expect(read(root, 'bootstrap/providers.ts')).toBe(PROVIDERS)
    // The fix it gives works: without the file, --tenancy writes tenant_settings.
    rmSync(join(root, INSTALL_PATHS.migration))
    await runInstaller(installer, { projectRoot: root, answers: { tenancy: true } })
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate('tenant_id'))
  })

  test('refuses a tenant migration in an app without tenancy, or with another column', async () => {
    const off = skeleton()
    mkdirSync(join(off, 'database', 'migrations'), { recursive: true })
    writeFileSync(join(off, INSTALL_PATHS.migration), migrationTemplate('tenant_id'))
    const error = await refusal(runInstaller(installer, { projectRoot: off }))
    expect(error.code).toBe('settings.install.tenancy_mismatch')
    expect(error.message).toContain('with the tenant column tenant_id, but tenancy is off')
    expect(error.message).toContain('--no-tenancy')
    const other = skeleton({ tenancy: TENANCY_ON })
    mkdirSync(join(other, 'database', 'migrations'), { recursive: true })
    writeFileSync(join(other, INSTALL_PATHS.migration), migrationTemplate('tenant_id'))
    const column = await refusal(runInstaller(installer, { projectRoot: other }))
    expect(column.message).toContain('tenancy is on with the tenant column team_id')
  })

  test('installing again over a matching migration still changes nothing', async () => {
    const root = skeleton({ tenancy: INSTALLER_TENANCY })
    await runInstaller(installer, { projectRoot: root })
    expect(await checkIdempotent(installer, { projectRoot: root })).toEqual([])
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate('tenant_id'))
  })

  test('refuses an unreadable config/tenancy.ts unless an answer settles it', async () => {
    const root = skeleton({
      tenancy: "export default { enabled: process.env['TEAMS'] === 'on' }\n",
    })
    const error = await refusal(runInstaller(installer, { projectRoot: root }))
    expect(error.code).toBe('settings.install.tenancy_unreadable')
    expect(error.message).toContain('Nothing was installed')
    expect(error.message).toContain('install:settings --tenancy, or --no-tenancy')
    expect(existsSync(join(root, INSTALL_PATHS.migration))).toBe(false)
    await runInstaller(installer, { projectRoot: root, answers: { tenancy: false } })
    expect(read(root, INSTALL_PATHS.migration)).toBe(migrationTemplate(undefined))
  })
})

describe('patches', () => {
  test('provider and config edits are reversible and idempotent', () => {
    const added = addProvider(PROVIDERS)
    expect(added).toBeDefined()
    expect(addProvider(added ?? '')).toBe(added)
    expect(removeProvider(added ?? '')).toBe(PROVIDERS)
    expect(removeProvider(PROVIDERS)).toBe(PROVIDERS)
    const config = addConfigKey(CONFIG_INDEX)
    expect(addConfigKey(config ?? '')).toBe(config)
    expect(removeConfigKey(config ?? '')).toBe(CONFIG_INDEX)
    expect(addProvider('const providers = [\n  A,\n]\n')).toContain('  A,\n  settingsProvider,\n')
    expect(addProvider('no array')).toBeUndefined()
  })
})

/** A schema builder that records what a migration asks for. */
function recorder() {
  const tables: { name: string; options: CreateTableOptions | undefined; calls: string[] }[] = []
  const dropped: string[] = []
  const column = (calls: string[], call: string) => {
    calls.push(call)
    const builder: Record<string, unknown> = {}
    for (const name of [
      'nullable',
      'default',
      'unique',
      'index',
      'comment',
      'hidden',
      'secret',
      'primary',
    ])
      builder[name] = () => builder
    return builder
  }
  const schema = {
    create(name: string, define: (t: Blueprint) => void, options?: CreateTableOptions) {
      const calls: string[] = []
      const t = new Proxy(
        {},
        {
          get:
            (_target, method: string) =>
            (...args: unknown[]) =>
              column(calls, `${method}(${args.map((a) => JSON.stringify(a)).join(', ')})`),
        },
      ) as Blueprint
      define(t)
      tables.push({ name, options, calls })
    },
    dropIfExists(name: string) {
      dropped.push(name)
    },
  } as unknown as SchemaBuilder
  return { schema, tables, dropped }
}

describe('migration template', () => {
  test.each([
    [undefined, ['settings']],
    ['tenant_id', ['settings', 'tenant_settings']],
    ['team_id', ['settings', 'tenant_settings']],
  ])('tenancy %s creates %j and drops them in reverse', async (column, expected) => {
    const dir = mkdtempSync(join(tmpdir(), 'settings-migration-'))
    temps.push(dir)
    const file = join(dir, 'migration.ts')
    writeFileSync(file, migrationTemplate(column))
    const migration = (await import(pathToFileURL(file).href)) as { default: Migration }
    const up = recorder()
    migration.default.up(up.schema)
    expect(up.tables.map((t) => t.name)).toEqual(expected)
    expect(up.tables[0]?.options).toEqual({ global: true, internal: true })
    expect(up.tables[0]?.calls).toContain('unique(["scope","owner_id","group_name"])')
    if (column !== undefined) {
      expect(up.tables[1]?.options).toEqual({ internal: true })
      expect(up.tables[1]?.calls).toContain(
        column === 'tenant_id' ? 'tenant()' : `tenant("${column}")`,
      )
      expect(up.tables[1]?.calls).toContain(`unique(["${column}","group_name"])`)
    }
    const down = recorder()
    migration.default.down(down.schema)
    expect(down.dropped).toEqual([...expected].reverse())
  })
})

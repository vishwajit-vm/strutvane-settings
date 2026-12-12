/**
 * The files `node strut install:settings` writes into an app. The app owns them afterwards (the
 * Laravel way): the installer only writes a file that is missing, never over the developer's.
 *
 * The migration's file name carries a fixed timestamp, so installing twice (or in any order with
 * other packages) never creates a second copy.
 *
 * @module
 */

/** Where the installer writes and edits files, relative to the project root. */
export const INSTALL_PATHS: {
  readonly config: string
  readonly configIndex: string
  readonly tenancy: string
  readonly migration: string
  readonly groups: string
  readonly example: string
  readonly provider: string
  readonly providers: string
  readonly legacyConfig: string
} = Object.freeze({
  config: 'config/settings.ts',
  configIndex: 'config/index.ts',
  tenancy: 'config/tenancy.ts',
  migration: 'database/migrations/2026_12_13_000000_create_settings_tables.ts',
  groups: 'app/settings/index.ts',
  example: 'app/settings/general.ts',
  provider: 'app/providers/settings.provider.ts',
  providers: 'bootstrap/providers.ts',
  legacyConfig: 'strutvane.config.ts',
})

/** The `.env` keys the installer adds. */
export const ENV_KEYS: readonly string[] = Object.freeze(['SETTINGS_CACHE_TTL'])

/** `config/settings.ts`. */
export const CONFIG_TEMPLATE = `// Settings (@strutvane/settings): typed app, tenant and user settings stored in the database.
// Your groups live in app/settings/; the JSON API is under /api/_settings.
import { defineConfig } from '@strutvane/framework'

export default defineConfig((env) => ({
  /** Serve the JSON API (false: settings are for server code only). */
  http: true,
  /** Where the JSON API lives. Its last segment must start with _. */
  path: '/api/_settings',
  /**
   * Seconds a group's stored values stay cached (secrets stay encrypted in the cache). 0 turns
   * the cache off. With several processes, use a shared cache store (database or redis).
   */
  cacheTtl: env.integer('SETTINGS_CACHE_TTL', 300),
  /** API requests one user may make per minute (false: no limit). */
  rateLimit: 120,
  /** The largest PATCH body, in bytes. */
  maxBodyBytes: 65_536,
}))
`

/**
 * The migration's source: the same tables as `createSettingsTables`, through the schema builder.
 * With tenancy on, `tenant_settings` gets `t.tenant()`, so on PostgreSQL the framework also
 * creates its RESTRICTIVE row-level security policy (ADR-0007).
 *
 * @example
 * migrationTemplate('tenant_id')
 */
export function migrationTemplate(tenantColumn: string | undefined): string {
  const tenantTable =
    tenantColumn === undefined
      ? ''
      : `
    // One row per tenant and group. t.tenant() scopes it: the ORM pins the tenant on every
    // statement, and on PostgreSQL row-level security is the second lock.
    schema.create(
      'tenant_settings',
      (t) => {
        t.string('id', 36).primary()
        t.tenant(${tenantColumn === 'tenant_id' ? '' : `'${tenantColumn}'`})
        t.string('group_name', 48)
        t.mediumText('payload')
        t.integer('revision')
        t.bigInteger('updated_at')
        t.unique(['${tenantColumn}', 'group_name'])
      },
      { internal: true },
    )
`
  return `import { migration } from '@strutvane/framework/schema'

// @strutvane/settings: stored settings values (JSON; secret fields encrypted with APP_KEY).
// Only the keys someone changed are stored: everything else reads its default from app/settings.
export default migration({
  up(schema) {
    // App settings (scope 'app', owner_id '') and user settings (scope 'user', owner_id = user id).
    schema.create(
      'settings',
      (t) => {
        t.string('id', 36).primary()
        t.string('scope', 8)
        t.string('owner_id', 128)
        t.string('group_name', 48)
        t.mediumText('payload')
        t.integer('revision')
        t.bigInteger('updated_at')
        t.unique(['scope', 'owner_id', 'group_name'])
      },
      { global: true, internal: true },
    )
${tenantTable}  },
  down(schema) {
${tenantColumn === undefined ? '' : "    schema.dropIfExists('tenant_settings')\n"}    schema.dropIfExists('settings')
  },
})
`
}

/** `app/settings/general.ts`: an example app-wide group. */
export const EXAMPLE_TEMPLATE = `// An example settings group, for the whole app. Read it on the server with
//   const general = await app.make(SettingsToken).get(generalSettings)
// and change it with PATCH /api/_settings/general (needs settings.general.update; app-wide groups
// can only be changed outside a tenant). Add .secret() to a field to encrypt it and never send it.
import { defineSettings, s } from '@strutvane/settings'

export const generalSettings = defineSettings('general', {
  scope: 'app',
  label: 'General',
  description: 'How the app presents itself.',
  fields: {
    siteName: s.string({ min: 1, max: 100 }).default('My app').label('Site name'),
    supportEmail: s
      .string({ max: 254, pattern: /^[^@\\s]+@[^@\\s]+$/ })
      .nullable()
      .label('Support email'),
    itemsPerPage: s.integer({ min: 5, max: 100 }).default(25).label('Items per page'),
    maintenanceBanner: s.boolean().default(false).label('Show the maintenance banner'),
  },
})
`

/** `app/settings/index.ts`: the app's groups. */
export const GROUPS_TEMPLATE = `// Your settings groups. Each one is a typed set of values for the app ('app'), each tenant
// ('tenant') or each user ('user'). Grant settings.<group>.view / settings.<group>.update to the
// roles that may see or change a group through the API.
import type { SettingsGroup } from '@strutvane/settings'
import { generalSettings } from './general.ts'

export const groups: readonly SettingsGroup[] = [generalSettings]
`

/** `app/providers/settings.provider.ts`. */
export const PROVIDER_TEMPLATE = `// The settings provider, with your groups (app/settings/index.ts).
// Options are in config/settings.ts.
import { createSettingsProvider } from '@strutvane/settings/provider'
import { groups } from '../settings/index.ts'

export default createSettingsProvider({ groups })
`

/**
 * The app's tenant column, read from the skeleton's plain-data `config/tenancy.ts`
 * (`enabled: true`, `column: 'tenant_id'`). `undefined` when tenancy is off, the file is missing,
 * or it doesn't look like the skeleton's (the installer then says how to add the tenant table).
 *
 * @example
 * tenancyFromSource("export default { enabled: true, column: 'team_id' }") // 'team_id'
 */
export function tenancyFromSource(source: string | undefined): string | undefined {
  if (source === undefined) return undefined
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  if (!/\benabled\s*:\s*true\b/.test(code)) return undefined
  const column = /\bcolumn\s*:\s*['"]([a-z][a-z0-9_]{0,62})['"]/.exec(code)?.[1]
  return column ?? 'tenant_id'
}

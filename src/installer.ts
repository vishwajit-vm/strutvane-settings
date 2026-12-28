/**
 * `@strutvane/settings/installer`: what `node strut install:settings` runs (declared as
 * `strutvane.installer` in package.json, blueprint §3.3). It installs settings completely, in one
 * transaction the framework's devkit previews (`--dry-run --diff`) and commits or rolls back:
 *
 * 1. `config/settings.ts` (kept if it exists: it is the app's);
 * 2. `config/index.ts`: lists it under the `settings` key;
 * 3. `.env` / `.env.example`: `SETTINGS_CACHE_TTL=60`;
 * 4. the migration for `settings` and, when `config/tenancy.ts` has `enabled: true`,
 *    `tenant_settings` (the installer answer `tenancy`, true or false, overrides the detection);
 * 5. `app/settings/general.ts` (an example app group) and `app/settings/index.ts`;
 * 6. `app/providers/settings.provider.ts` and its registration in `bootstrap/providers.ts` (an
 *    older app with `strutvane.config.ts` gets it through the framework's config patcher).
 *
 * Before any of that, it refuses (and writes nothing) when the app already declares a `settings`
 * or `tenant_settings` table: the names are fixed, and the package never shares or overwrites an
 * app's table (RFC-0018 §15 answer 4; see `install/clash.ts`).
 *
 * Nothing here hard-codes another package, install order never changes the result, and running it
 * twice changes nothing the second time. A file that doesn't look like the skeleton's is never
 * guessed at: the installer prints the line to add by hand instead. `uninstall` reverses steps 2,
 * 3 and 6 and keeps the app's own files and the stored settings (the tables are dropped only by
 * rolling the migration back, on purpose).
 *
 * @module
 */
import {
  type DevkitInstallContext,
  type DevkitInstaller,
  defineInstaller,
} from '@strutvane/framework/devkit'
import { assertNoTableClash } from './install/clash.ts'
import {
  addConfigKey,
  addProvider,
  CONFIG_LOCAL,
  CONFIG_SPECIFIER,
  PROVIDER_LOCAL,
  PROVIDER_SPECIFIER,
  removeConfigKey,
  removeProvider,
} from './install/patch.ts'
import {
  CONFIG_TEMPLATE,
  ENV_KEYS,
  EXAMPLE_TEMPLATE,
  GROUPS_TEMPLATE,
  INSTALL_PATHS,
  migrationTemplate,
  PROVIDER_TEMPLATE,
  tenancyFromSource,
} from './install/stubs.ts'

export { ENV_KEYS, INSTALL_PATHS }

async function readIfExists(ctx: DevkitInstallContext, path: string): Promise<string | undefined> {
  return (await ctx.fs.exists(path)) ? ctx.fs.read(path) : undefined
}

/** Write an app-owned file once; never overwrite the developer's version. */
async function writeOnce(ctx: DevkitInstallContext, path: string, content: string): Promise<void> {
  if (!(await ctx.fs.exists(path))) await ctx.fs.write(path, content)
}

/** The tenant column for the migration: the `tenancy` answer wins, else `config/tenancy.ts`. */
async function tenantColumn(ctx: DevkitInstallContext): Promise<string | undefined> {
  const answer = ctx.answers['tenancy']
  const detected = tenancyFromSource(await readIfExists(ctx, INSTALL_PATHS.tenancy))
  if (answer === false) return undefined
  if (answer === true) return detected ?? 'tenant_id'
  return detected
}

async function registerConfig(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.configIndex)
  if (source === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} was not found, so settings use their defaults. To use ${INSTALL_PATHS.config}, import it as ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}' and add ${CONFIG_LOCAL} to your config files.`,
    )
    return
  }
  const edited = addConfigKey(source)
  if (edited === undefined) {
    ctx.log.warn(
      `${INSTALL_PATHS.configIndex} has an unexpected shape, so it was not changed. Add these two lines yourself: import ${CONFIG_LOCAL} from '${CONFIG_SPECIFIER}', and ${CONFIG_LOCAL} in the exported object.`,
    )
    return
  }
  if (edited !== source) await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
}

async function registerProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = addProvider(source)
    if (edited === undefined) {
      ctx.log.warn(
        `${INSTALL_PATHS.providers} has an unexpected shape, so it was not changed. Add the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}', and ${PROVIDER_LOCAL} in the providers array.`,
      )
      return
    }
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig)) {
    await ctx.config.registerProvider('./app/providers/settings.provider.ts')
    return
  }
  ctx.log.warn(
    `Neither ${INSTALL_PATHS.providers} nor ${INSTALL_PATHS.legacyConfig} was found. Register the provider yourself: import ${PROVIDER_LOCAL} from '${PROVIDER_SPECIFIER}' and add it to your providers.`,
  )
}

async function unregisterProvider(ctx: DevkitInstallContext): Promise<void> {
  const source = await readIfExists(ctx, INSTALL_PATHS.providers)
  if (source !== undefined) {
    const edited = removeProvider(source)
    if (edited !== source) await ctx.fs.write(INSTALL_PATHS.providers, edited, { overwrite: true })
    return
  }
  if (await ctx.fs.exists(INSTALL_PATHS.legacyConfig))
    await ctx.config.unregisterProvider('./app/providers/settings.provider.ts')
}

/**
 * The installer, loaded by `node strut install:settings` / `node strut remove settings`.
 *
 * @example
 * await runInstaller(installer, { projectRoot: '/srv/crm', dryRun: true })
 */
export const installer: DevkitInstaller = defineInstaller({
  name: 'settings',
  description:
    'Typed app, tenant and user settings stored in the database, with secrets encrypted.',
  async install(ctx: DevkitInstallContext): Promise<void> {
    // First, before anything is staged: a clash refuses the whole install (fail closed).
    await assertNoTableClash(ctx.projectRoot, [INSTALL_PATHS.migration])
    await writeOnce(ctx, INSTALL_PATHS.config, CONFIG_TEMPLATE)
    await registerConfig(ctx)
    await ctx.env.add('Settings (@strutvane/settings)', [
      {
        key: 'SETTINGS_CACHE_TTL',
        value: '60',
        comment: 'Seconds a settings group stays cached (secrets stay encrypted). 0: off.',
      },
    ])
    const column = await tenantColumn(ctx)
    await writeOnce(ctx, INSTALL_PATHS.migration, migrationTemplate(column))
    await writeOnce(ctx, INSTALL_PATHS.example, EXAMPLE_TEMPLATE)
    await writeOnce(ctx, INSTALL_PATHS.groups, GROUPS_TEMPLATE)
    await writeOnce(ctx, INSTALL_PATHS.provider, PROVIDER_TEMPLATE)
    await registerProvider(ctx)
    ctx.log.info(
      `Settings are served under /api/_settings. Run node strut migrate, then grant settings_general.view / settings_general.update to the roles that may see or change the example group.${column === undefined ? ' Tenancy is off, so no tenant_settings table was added (tenant-scoped groups need it).' : ''}`,
    )
  },
  async uninstall(ctx: DevkitInstallContext): Promise<void> {
    await unregisterProvider(ctx)
    const index = await readIfExists(ctx, INSTALL_PATHS.configIndex)
    if (index !== undefined) {
      const edited = removeConfigKey(index)
      if (edited !== index)
        await ctx.fs.write(INSTALL_PATHS.configIndex, edited, { overwrite: true })
    }
    await ctx.env.remove(ENV_KEYS)
    ctx.log.info(
      `${INSTALL_PATHS.config}, ${INSTALL_PATHS.migration}, app/settings/ and ${INSTALL_PATHS.provider} were kept, and so are the stored settings: delete them (and roll the migration back) if you no longer need them.`,
    )
  },
})

export default installer

/**
 * `@strutvane/settings/installer`: what `node strut install:settings` runs (declared as
 * `strutvane.installer` in package.json, blueprint §3.3). It installs settings completely, in one
 * transaction the framework's devkit previews (`--dry-run --diff`) and commits or rolls back:
 *
 * 1. `config/settings.ts` (kept if it exists: it is the app's);
 * 2. `config/index.ts`: lists it under the `settings` key;
 * 3. `.env` / `.env.example`: `SETTINGS_CACHE_TTL=60`;
 * 4. the migration for `settings` and, when `config/tenancy.ts` has `enabled: true` (the key
 *    quoted or not: create-strutvane writes JSON, acceptance A-16), `tenant_settings` (the
 *    installer answer `tenancy`, true or false, overrides the detection);
 * 5. `app/settings/general.ts` (an example app group) and `app/settings/index.ts`;
 * 6. `app/providers/settings.provider.ts` and its registration in `bootstrap/providers.ts` (an
 *    older app with `strutvane.config.ts` gets it through the framework's config patcher).
 *
 * Before any of that, it refuses (and writes nothing) when the app already declares a `settings`
 * or `tenant_settings` table: the names are fixed, and the package never shares or overwrites an
 * app's table (RFC-0018 §15 answer 4; see `install/clash.ts`). It also refuses when
 * `config/tenancy.ts` sets tenancy in code text can't read and no answer settles it, and when the
 * migration already exists but contradicts the app's tenancy (with the exact fix; acceptance A-15).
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
import { assertNoTableClash, SettingsInstallError } from './install/clash.ts'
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
} from './install/stubs.ts'
import {
  decideTenancy,
  migrationMismatch,
  mismatchFix,
  type TenancyDecision,
  tenancyFromText,
  unreadableFix,
} from './install/tenancy.ts'

export { ENV_KEYS, INSTALL_PATHS }

async function readIfExists(ctx: DevkitInstallContext, path: string): Promise<string | undefined> {
  return (await ctx.fs.exists(path)) ? ctx.fs.read(path) : undefined
}

/** Write an app-owned file once; never overwrite the developer's version. */
async function writeOnce(ctx: DevkitInstallContext, path: string, content: string): Promise<void> {
  if (!(await ctx.fs.exists(path))) await ctx.fs.write(path, content)
}

/** The command that runs this installer (named in the fixes it prints). */
const COMMAND = 'install:settings'

/**
 * Tenancy for the migration: the `tenancy` answer wins, else `config/tenancy.ts` read as text
 * (quoted or bare keys, comments ignored: `install/tenancy.ts`; create-strutvane writes JSON,
 * acceptance A-16). Refuses when neither can say.
 */
async function tenancyOf(ctx: DevkitInstallContext): Promise<TenancyDecision> {
  const text = tenancyFromText(await readIfExists(ctx, INSTALL_PATHS.tenancy))
  const decision = decideTenancy(ctx.answers['tenancy'], text)
  if ('unreadable' in decision)
    throw new SettingsInstallError('settings.install.tenancy_unreadable', {
      detail: unreadableFix(decision, COMMAND),
    })
  return decision
}

/**
 * Write the migration once. Installing again keeps it, but never one that contradicts the app's
 * tenancy (acceptance A-15): tenant groups would have no `tenant_settings` table, or the wrong
 * column. Refuses with the exact fix instead.
 */
async function writeMigration(ctx: DevkitInstallContext, decision: TenancyDecision): Promise<void> {
  const path = INSTALL_PATHS.migration
  if (!(await ctx.fs.exists(path))) {
    await ctx.fs.write(path, migrationTemplate(decision.tenancy ? decision.column : undefined))
    return
  }
  const mismatch = migrationMismatch(await ctx.fs.read(path), decision)
  if (mismatch !== undefined)
    throw new SettingsInstallError('settings.install.tenancy_mismatch', {
      detail: mismatchFix({ path, command: COMMAND, decision, ...mismatch }),
    })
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
    // First, before anything is staged: a clash refuses the whole install (fail closed), and so
    // does a tenancy the installer can't decide or an existing migration that contradicts it.
    await assertNoTableClash(ctx.projectRoot, [INSTALL_PATHS.migration])
    const decision = await tenancyOf(ctx)
    await writeOnce(ctx, INSTALL_PATHS.config, CONFIG_TEMPLATE)
    await registerConfig(ctx)
    await ctx.env.add('Settings (@strutvane/settings)', [
      {
        key: 'SETTINGS_CACHE_TTL',
        value: '60',
        comment: 'Seconds a settings group stays cached (secrets stay encrypted). 0: off.',
      },
    ])
    await writeMigration(ctx, decision)
    await writeOnce(ctx, INSTALL_PATHS.example, EXAMPLE_TEMPLATE)
    await writeOnce(ctx, INSTALL_PATHS.groups, GROUPS_TEMPLATE)
    await writeOnce(ctx, INSTALL_PATHS.provider, PROVIDER_TEMPLATE)
    await registerProvider(ctx)
    ctx.log.info(
      `Settings are served under /api/_settings. Run node strut migrate, then grant settings_general.view / settings_general.update to the roles that may see or change the example group.${decision.tenancy ? ` Tenancy is on: tenant_settings has the tenant column ${decision.column}.` : ' Tenancy is off, so no tenant_settings table was added (tenant-scoped groups need it). If the app has teams, run node strut install:settings --tenancy before migrating.'}`,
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

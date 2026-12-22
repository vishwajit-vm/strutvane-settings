/**
 * `@strutvane/settings/provider`: the provider an app lists in `bootstrap/providers.ts` (the
 * installer adds it). It binds the settings service and serves the settings API.
 *
 * It connects to the app only through the framework's public seams (integration map §2), never
 * through another add-on:
 * - **container token `SettingsToken`** (mechanism 2, provided): the settings service;
 * - **container token `SettingsGroupsToken`** (2): the app's groups, when it binds them instead of
 *   passing them to {@link createSettingsProvider};
 * - **container tokens consumed** (2): `DatabaseConnectionToken` (required), `EncrypterToken`
 *   (required when a group has a secret field), `PermissionProviderToken` (without one, every API
 *   request is refused: settings are never open by default, not even locally),
 *   `CacheManagerToken` and `LoggerToken` when present;
 * - **hook `http.onRequest`** (3, handler `settings.serve`, after `auth.identity`): requests under
 *   the base path are answered with the resolved actor and tenant; others pass untouched.
 *
 * Failure scenarios (all at boot, so a bad deploy never starts serving):
 * - an invalid or unknown `config/settings.ts` key → the boot fails naming it;
 * - two groups with one name, or a default its field refuses → `SettingsDefinitionError`;
 * - a tenant group while tenancy is off → `SettingsDefinitionError`;
 * - a secret field without the framework's encrypter, or no database connection → the boot fails
 *   saying what to bind.
 *
 * @module
 */
import {
  CacheManagerToken,
  DatabaseConnectionToken,
  denyAllPermissions,
  EncrypterToken,
} from '@strutvane/framework'
import {
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type Logger,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import {
  type Application,
  defineProvider,
  HooksToken,
  LoggerToken,
  PermissionProviderToken,
  type Provider,
} from '@strutvane/framework/core'
import { SettingsCache } from './cache.ts'
import { DEFAULT_CACHE_TTL, readConfig } from './config.ts'
import {
  checkGroupDefaults,
  checkUniqueNames,
  SettingsDefinitionError,
  type SettingsGroup,
} from './define.ts'
import { createSettingsHandler, DEFAULT_BASE_PATH } from './http/handler.ts'
import { SettingsManager } from './manager.ts'
import type { MessageCatalog } from './messages.ts'
import type { SecretsEncrypter } from './secrets.ts'
import { SettingsStore } from './store/store.ts'
import { SettingsGroupsToken, SettingsToken } from './tokens.ts'

export { SettingsGroupsToken, SettingsToken }

/** Name of the `http.onRequest` handler, for other packages' ordering hints. */
export const HOOK_NAME = 'settings.serve'

/** Options for {@link createSettingsProvider}. */
export interface SettingsProviderOptions {
  /** The groups, instead of (and overriding) the ones bound with {@link SettingsGroupsToken}. */
  readonly groups?: readonly SettingsGroup[]
  /** Messages over the English catalog (translations). */
  readonly messages?: MessageCatalog
}

type App = Pick<Application, 'container' | 'make' | 'settings'>

/**
 * Create the settings provider (a factory, so every app and test gets fresh state).
 *
 * @example
 * // app/providers/settings.provider.ts
 * import { createSettingsProvider } from '@strutvane/settings/provider'
 * import { groups } from '../settings/index.ts'
 * export default createSettingsProvider({ groups })
 */
export function createSettingsProvider(options: SettingsProviderOptions = {}): Provider {
  return defineProvider({
    name: '@strutvane/settings',
    register(app) {
      app.container.singleton(SettingsToken, () => buildManager(app, options))
    },
    async boot(app) {
      const cfg = readConfig(app)
      const groups = groupsOf(app, options)
      checkUniqueNames(groups)
      await checkGroupDefaults(groups)
      const tenancy = tenancyOf(app)
      for (const group of groups)
        if (group.scope === 'tenant' && tenancy === undefined)
          throw new SettingsDefinitionError(
            `Settings group "${group.name}" is tenant-scoped, but tenancy is off. Turn tenancy on in config/tenancy.ts (enabled: true), or give the group scope 'app' or 'user'.`,
          )
      if (groups.some((group) => group.secretKeys.size > 0) && !app.container.has(EncrypterToken))
        throw new SettingsDefinitionError(
          'A settings group has secret fields, but no encrypter is bound. Boot the app with the framework Application (it binds EncrypterToken from APP_KEY).',
        )
      const manager = app.make(SettingsToken)
      if (cfg.http === false) return
      const logger = loggerOf(app)
      const handler = createSettingsHandler({
        groups,
        manager,
        permissions: permissionsFor(app, logger),
        tenancy: tenancy !== undefined,
        basePath: cfg.path ?? DEFAULT_BASE_PATH,
        ...(logger === undefined ? {} : { logger }),
        ...(cfg.rateLimit === undefined ? {} : { rateLimit: cfg.rateLimit }),
        ...(cfg.maxBodyBytes === undefined ? {} : { maxBodyBytes: cfg.maxBodyBytes }),
        ...(options.messages === undefined ? {} : { messages: options.messages }),
      })
      app.make(HooksToken).on(
        HTTP_HOOKS.request,
        async (payload, control) => {
          const p = payload as HttpRequestHookPayload
          // An earlier hook already answered (maintenance mode, an IP block): never overwrite it.
          if (p.response !== undefined || !handler.matches(p.request)) return undefined
          control.stop()
          const answered: HttpRequestHookPayload = {
            ...p,
            response: await handler.fetch(p.request, {
              actor: p.actor,
              ...(p.tenant === undefined
                ? {}
                : { tenantId: p.tenant.id, tenantStrategy: p.tenant.strategy }),
            }),
          }
          return answered
        },
        { name: HOOK_NAME, after: ['auth.identity'] },
      )
    },
  })
}

/** Build the service (the singleton factory; resolved for the first time at boot). */
function buildManager(app: App, options: SettingsProviderOptions): SettingsManager {
  if (!app.container.has(DatabaseConnectionToken))
    throw new SettingsDefinitionError(
      'Settings need a database: no DatabaseConnectionToken is bound. Configure config/database.ts (the framework Application binds it).',
    )
  const cfg = readConfig(app)
  const logger = loggerOf(app)
  const tenancy = tenancyOf(app)
  const connection = () => app.make(DatabaseConnectionToken)
  const ttl = cfg.cacheTtl ?? DEFAULT_CACHE_TTL
  const cache =
    ttl > 0 && app.container.has(CacheManagerToken)
      ? new SettingsCache({
          store: app.make(CacheManagerToken).store(cfg.cacheStore),
          ttl,
          ...(logger === undefined ? {} : { logger }),
        })
      : undefined
  return new SettingsManager({
    store: new SettingsStore({ connection, tenantColumn: tenancy }),
    encrypter: encrypterOf(app),
    connection,
    tenancy: tenancy !== undefined,
    ...(cache === undefined ? {} : { cache }),
    ...(logger === undefined ? {} : { logger }),
    ...(options.messages === undefined ? {} : { messages: options.messages }),
  })
}

/** The app's encrypter, or one that refuses (no group with secrets can boot without one). */
function encrypterOf(app: App): SecretsEncrypter {
  if (app.container.has(EncrypterToken)) return app.make(EncrypterToken)
  const refuse = (): never => {
    throw new SettingsDefinitionError(
      'Secret settings need the framework encrypter (EncrypterToken).',
    )
  }
  return { encryptString: refuse, decryptString: refuse }
}

function groupsOf(app: App, options: SettingsProviderOptions): readonly SettingsGroup[] {
  return (
    options.groups ?? (app.container.has(SettingsGroupsToken) ? app.make(SettingsGroupsToken) : [])
  )
}

/**
 * The app's tenant column when tenancy is on (`config/tenancy.ts` `{ enabled: true, column }`),
 * else `undefined`.
 */
export function tenancyOf(app: { readonly settings: object }): string | undefined {
  const tenancy: unknown = Reflect.get(app.settings, 'tenancy')
  if (typeof tenancy !== 'object' || tenancy === null) return undefined
  if (Reflect.get(tenancy, 'enabled') !== true) return undefined
  const column: unknown = Reflect.get(tenancy, 'column')
  if (column === undefined) return 'tenant_id'
  if (typeof column !== 'string' || !/^[a-z][a-z0-9_]{0,62}$/.test(column))
    throw new SettingsDefinitionError(
      'config/tenancy.ts: "column" must be a lowercase column name such as tenant_id.',
    )
  return column
}

function loggerOf(app: App): Logger | undefined {
  return app.container.has(LoggerToken)
    ? app.make(LoggerToken).child({ component: 'settings' })
    : undefined
}

/** The app's PermissionProvider, or deny-all with a warning (fail closed, every environment). */
function permissionsFor(app: App, logger: Logger | undefined): PermissionProvider {
  if (app.container.has(PermissionProviderToken)) return app.make(PermissionProviderToken)
  logger?.warn('settings.no_permission_provider', {
    detail:
      'No PermissionProvider is bound, so every settings API request is refused. Install @strutvane/auth or bind one.',
  })
  return denyAllPermissions()
}

/** The provider with default options (groups from {@link SettingsGroupsToken}). */
const settingsProvider: Provider = createSettingsProvider()
export default settingsProvider

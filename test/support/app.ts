/**
 * A real booted framework `Application` with the settings provider, a SQLite file database and
 * tenancy on, plus a stand-in identity layer: an `http.onRequest` hook named `auth.identity` that
 * sets the request's tenant from an `x-test-tenant` header (as `@strutvane/auth` would from the
 * session). The actor comes from the framework's own testing hook (`APP_ENV=testing`).
 */
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Application,
  CacheManagerToken,
  DatabaseConnectionToken,
  defineConfig,
} from '@strutvane/framework'
import {
  type Actor,
  HTTP_HOOKS,
  type HttpRequestHookPayload,
  type PermissionProvider,
} from '@strutvane/framework/contracts'
import { HooksToken, LoggerToken, PermissionProviderToken } from '@strutvane/framework/core'
import { Connection, sqliteDriver } from '@strutvane/framework/database'
import type { SettingsGroup } from '../../src/define.ts'
import { createSettingsProvider } from '../../src/provider.ts'
import { createSettingsTables } from '../../src/store/tables.ts'
import { APP_KEY, GROUPS, MemoryLogger, type MemoryStore } from './fixture.ts'

/** Options for {@link settingsApp}. */
export interface SettingsAppOptions {
  readonly groups?: readonly SettingsGroup[]
  readonly permissions?: PermissionProvider
  /** `config/settings.ts`; `null` for none. */
  readonly settings?: Readonly<Record<string, unknown>> | null
  /** Tenancy on (default) or off. */
  readonly tenancy?: boolean
  readonly env?: Readonly<Record<string, string>>
  /** Bind a database connection (default true). */
  readonly database?: boolean
  /** Bind a memory cache store through a fake cache manager (default false). */
  readonly cache?: MemoryStore
}

/** How {@link SettingsApp.call} is called. */
export type CallInit = RequestInit & { readonly actor?: Actor | null; readonly tenant?: string }

/** A booted app. */
export interface SettingsApp {
  readonly app: Application
  readonly logger: MemoryLogger
  readonly connection: Connection
  call(path: string, init?: CallInit): Promise<Response>
  close(): Promise<void>
}

/** Boot a real Application with the settings provider. */
export async function settingsApp(options: SettingsAppOptions = {}): Promise<SettingsApp> {
  const basePath = mkdtempSync(join(tmpdir(), 'settings-app-'))
  mkdirSync(join(basePath, 'storage', 'framework'), { recursive: true })
  mkdirSync(join(basePath, 'storage', 'logs'), { recursive: true })
  const env = {
    APP_NAME: 'Settings Test',
    APP_ENV: 'testing',
    APP_DEBUG: 'false',
    APP_URL: 'http://localhost',
    APP_KEY,
    ...options.env,
  }
  const tenancy = options.tenancy !== false
  const settings = options.settings === undefined ? {} : options.settings
  const app = Application.configure({ basePath, env })
    .withConfig({
      app: defineConfig((reader) => ({
        name: reader.string('APP_NAME', 'app'),
        env: reader.string('APP_ENV', 'production'),
        debug: reader.boolean('APP_DEBUG', false),
        url: reader.string('APP_URL', 'http://localhost'),
        key: reader.string('APP_KEY', ''),
      })),
      tenancy: defineConfig(() => ({ enabled: tenancy, column: 'tenant_id' })),
      ...(settings === null ? {} : { settings: defineConfig(() => settings) }),
    })
    .withProviders([createSettingsProvider({ groups: options.groups ?? GROUPS })])
    .create()
  const logger = new MemoryLogger()
  const connection = new Connection(sqliteDriver(join(basePath, 'db.sqlite')))
  await createSettingsTables(connection, tenancy ? { tenantColumn: 'tenant_id' } : {})
  app.container.value(LoggerToken, logger)
  if (options.database !== false) app.container.value(DatabaseConnectionToken, connection)
  if (options.permissions !== undefined)
    app.container.value(PermissionProviderToken, options.permissions)
  const cache = options.cache
  if (cache !== undefined)
    app.container.value(CacheManagerToken, {
      defaultStore: 'memory',
      storeNames: ['memory'],
      store: () => cache,
    })
  app.make(HooksToken).on(
    HTTP_HOOKS.request,
    (payload) => {
      const p = payload as HttpRequestHookPayload
      const tenant = p.request.headers.get('x-test-tenant')
      const answered = p.request.headers.get('x-test-answer')
      const strategy = (p.request.headers.get('x-test-strategy') ?? 'shared') as 'shared'
      const next: HttpRequestHookPayload = {
        ...p,
        ...(tenant === null ? {} : { tenant: { id: tenant, strategy } }),
        // An earlier hook that answers without stopping the chain (maintenance mode, an IP block).
        ...(answered === null ? {} : { response: new Response(answered, { status: 503 }) }),
      }
      return next
    },
    { name: 'auth.identity' },
  )
  await app.boot()
  return {
    app,
    logger,
    connection,
    call(path, init = {}) {
      const { actor = null, tenant, headers, ...rest } = init
      const all = new Headers(headers)
      if (tenant !== undefined) all.set('x-test-tenant', tenant)
      return app.handle(new Request(`http://localhost${path}`, { ...rest, headers: all }), {
        ip: '127.0.0.1',
        testing: { ...(actor === null ? {} : { actor }) },
      })
    },
    async close() {
      await app.shutdown()
      await connection.close()
      rmSync(basePath, { recursive: true, force: true })
    },
  }
}

/** A JSON PATCH request init. */
export function patch(body: unknown, init: CallInit = {}): CallInit {
  return {
    ...init,
    method: 'PATCH',
    headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  }
}

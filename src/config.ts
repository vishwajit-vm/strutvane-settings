/**
 * `config/settings.ts`: the data-only settings of the package (groups are code, in
 * `app/settings/`, and never come from config, which may be cached as JSON).
 *
 * Read strictly: a wrong type or an unknown key fails the boot naming it, because a typo must
 * never loosen a limit (`rateLimt: false` silently doing nothing would be worse than an error).
 *
 * @module
 */
import { DEFAULT_BASE_PATH } from './http/handler.ts'

/**
 * `config/settings.ts`.
 *
 * @example
 * export default defineConfig((env) => ({ cacheTtl: env.integer('SETTINGS_CACHE_TTL', 300) }))
 */
export interface SettingsConfig {
  /** Serve the HTTP API. Default `true`; `false` keeps settings for server code only. */
  readonly http?: boolean
  /**
   * URL prefix of the API. Default `/api/_settings`. Its last segment must start with `_` and it
   * must not be (or contain) a reserved prefix such as `/api` or `/auth`.
   */
  readonly path?: string
  /** Seconds a group's stored row stays cached. Default 300; 0 turns the cache off. */
  readonly cacheTtl?: number
  /** Which framework cache store to use. Default: the app's default store. */
  readonly cacheStore?: string
  /** API requests per actor per minute, or `false`. Default 120. */
  readonly rateLimit?: number | false
  /** The largest `PATCH` body in bytes. Default 65,536. */
  readonly maxBodyBytes?: number
}

/** The config key the installer registers `config/settings.ts` under. */
export const CONFIG_KEY = 'settings'

/** Seconds a stored row stays cached by default. */
export const DEFAULT_CACHE_TTL = 300

const KNOWN = ['http', 'path', 'cacheTtl', 'cacheStore', 'rateLimit', 'maxBodyBytes'] as const

/**
 * Paths the API must never take: they belong to the app or the framework, and the hook runs
 * before routing, so a prefix here would answer (and shadow) every route under it.
 */
const RESERVED_PATHS: readonly string[] = [
  '/api',
  '/api/v1',
  '/api/auth',
  '/auth',
  '/admin',
  '/assets',
  '/storage',
  '/.well-known',
  '/up',
  '/health',
  '/login',
  '/logout',
]

/**
 * Read and check `config('settings')`. Absent is fine (the defaults).
 *
 * @example
 * readConfig({ settings: { settings: { cacheTtl: 60 } } }) // { cacheTtl: 60 }
 */
export function readConfig(app: { readonly settings: object }): SettingsConfig {
  const value: unknown = Reflect.get(app.settings, CONFIG_KEY)
  if (value === undefined) return {}
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new TypeError('config/settings.ts must export an object (use defineConfig).')
  const raw = value as Readonly<Record<string, unknown>>
  const known: ReadonlySet<string> = new Set(KNOWN)
  for (const key of Object.keys(raw))
    if (!known.has(key))
      throw new TypeError(
        `config/settings.ts: unknown setting "${key}". Known: ${KNOWN.join(', ')}.`,
      )
  const out: { -readonly [K in keyof SettingsConfig]: SettingsConfig[K] } = {}
  if (raw['http'] !== undefined) {
    if (typeof raw['http'] !== 'boolean') throw setting('http', 'true or false')
    out.http = raw['http']
  }
  const path = raw['path']
  if (path !== undefined) {
    if (typeof path !== 'string' || !/^\/[A-Za-z0-9/_-]{0,100}$/.test(path) || path.endsWith('/'))
      throw setting('path', 'a path such as /api/_settings (letters, digits, /, _ and -)')
    out.path = path
  }
  checkDedicatedPath(out.path ?? DEFAULT_BASE_PATH)
  const whole = (name: 'cacheTtl' | 'maxBodyBytes', low: number, high: number): void => {
    const v = raw[name]
    if (v === undefined) return
    if (!isWhole(v, low, high)) throw setting(name, `a whole number from ${low} to ${high}`)
    out[name] = v
  }
  whole('cacheTtl', 0, 86_400)
  whole('maxBodyBytes', 1_024, 1_048_576)
  const store = raw['cacheStore']
  if (store !== undefined) {
    if (typeof store !== 'string' || store === '' || store.length > 100)
      throw setting('cacheStore', 'a non-empty string')
    out.cacheStore = store
  }
  const rate = raw['rateLimit']
  if (rate !== undefined) {
    if (rate !== false && !isWhole(rate, 1, 100_000))
      throw setting('rateLimit', 'requests per actor per minute, 1 to 100000, or false')
    out.rateLimit = rate
  }
  return out
}

/**
 * The API needs a path of its own: its last segment starts with `_` (`/api/_settings`), which no
 * generated resource route uses, and it is not a reserved prefix (or a parent of one).
 */
function checkDedicatedPath(path: string): void {
  const lower = path.toLowerCase()
  const within = (a: string, b: string): boolean => a === b || b.startsWith(`${a}/`)
  const last = lower.slice(lower.lastIndexOf('/') + 1)
  if (
    !/^_[a-z0-9][a-z0-9_-]*$/.test(last) ||
    RESERVED_PATHS.some((reserved) => within(lower, reserved))
  )
    throw setting(
      'path',
      `a dedicated path such as ${DEFAULT_BASE_PATH}, not "${path}" (it would shadow other routes)`,
    )
}

function isWhole(value: unknown, low: number, high: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= low && value <= high
}

function setting(name: string, expected: string): TypeError {
  return new TypeError(`config/settings.ts: "${name}" must be ${expected}.`)
}

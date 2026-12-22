/**
 * The HTTP side: a small JSON API under the base path (default `/api/_settings`), answered from
 * the `http.onRequest` hook with the actor and tenant the identity layer resolved.
 *
 * | Request | Answer |
 * |---|---|
 * | `GET {base}` | the groups the actor may view here |
 * | `GET {base}/{group}` | the group's values (secrets as `{ set }` only), revision and field descriptors |
 * | `PATCH {base}/{group}` | change some values: `{ "values": { … }, "revision"?: n }` |
 *
 * Access, deny by default at every step:
 * 1. **no actor → 401**;
 * 2. **the group's view permission** (`settings_<group>.view` by default) through the app's
 *    `PermissionProvider`; without it the group is absent and its URL answers 404, the same as an
 *    unknown group (no enumeration);
 * 3. **the owner comes from the request, never from the URL or body**: app groups have none,
 *    tenant groups use the resolved tenant (none → 404), user groups the actor's own id (only for
 *    `type: 'user'` actors, others → 404);
 * 4. **`PATCH` needs the update permission** (403 without it), and **app groups are read-only in
 *    a tenant request** (403): a tenant's admin must not change what every tenant sees.
 *
 * The framework runs its CSRF check before the request hooks for any path no route matches, so a
 * cookie-authenticated `PATCH` without a valid token never gets here (419). Route middleware does
 * not run, so this handler rate-limits every request per actor and caps the body itself.
 *
 * Failure scenarios: an undeclared key, an invalid value, bad JSON, a forbidden key (`__proto__`)
 * or a body member other than `values`/`revision` → 422 with every issue; a body above the limit
 * → 413; a non-JSON body → 415; a stale revision or a lost race → 409; a `PermissionProvider` or
 * database that throws → 500, logged by error name (never the message: it can quote values),
 * never "allowed".
 *
 * @module
 */
import type {
  Actor,
  Logger,
  Permission,
  PermissionProvider,
  TenantStrategy,
  ValidationIssue,
} from '@strutvane/framework/contracts'
import { ConflictError, ValidationError } from '@strutvane/framework/core'
import type { SettingsGroup } from '../define.ts'
import { isJsonObject, readJson } from '../json.ts'
import type { SettingsManager, SettingsOwner, SettingsSnapshot } from '../manager.ts'
import { type MessageCatalog, SETTINGS_MESSAGES_EN } from '../messages.ts'
import { MAX_OWNER_ID } from '../store/tables.ts'
import { fieldLabel } from '../values.ts'
import { DEFAULT_MAX_BODY_BYTES, readBody } from './body.ts'
import { createLimiter, DEFAULT_RATE_LIMIT } from './limiter.ts'
import { clipPath, issue, problemResponse, SettingsProblem } from './problems.ts'

/** The default URL prefix of the settings API. */
export const DEFAULT_BASE_PATH = '/api/_settings'

/** The wire format version of every response body. */
export const WIRE_VERSION = 1

/** Who is asking: what the identity layer resolved for this request. */
export interface SettingsRequestContext {
  readonly actor: Actor | null
  readonly tenantId?: string
  /**
   * How the request's tenant is isolated (`TenantContext.strategy`). Only `shared` (rows in the
   * app's database) is supported in 0.1: tenant groups are absent for any other strategy rather
   * than written to the wrong database.
   */
  readonly tenantStrategy?: TenantStrategy
}

/**
 * Where a request stands: the tenant whose values tenant groups use here (after every check), and
 * whether the request is inside any tenant at all (for the app-group rule).
 */
interface Where {
  readonly tenant: string | undefined
  readonly inTenant: boolean
}

/** What {@link createSettingsHandler} takes. */
export interface SettingsHandlerOptions {
  readonly groups: readonly SettingsGroup[]
  readonly manager: SettingsManager
  /** Decides every permission (`@strutvane/auth`, or any implementation). */
  readonly permissions: PermissionProvider
  /** Whether tenancy is on (tenant groups are absent otherwise). */
  readonly tenancy: boolean
  readonly basePath?: string
  readonly logger?: Logger
  /** Requests per actor per minute, or `false`. Default {@link DEFAULT_RATE_LIMIT}. */
  readonly rateLimit?: number | false
  /** The largest `PATCH` body in bytes. Default {@link DEFAULT_MAX_BODY_BYTES}. */
  readonly maxBodyBytes?: number
  /** Messages over the English catalog (translations). */
  readonly messages?: MessageCatalog
  /** The clock of the rate limiter (tests). */
  readonly now?: () => number
}

/** The handler the provider plugs into `http.onRequest`. */
export interface SettingsHandler {
  readonly basePath: string
  /** Is this request for the settings API? */
  matches(request: Request): boolean
  /** Answer a request (call only when {@link SettingsHandler.matches} is true). */
  fetch(request: Request, context: SettingsRequestContext): Promise<Response>
}

const GROUP_SEGMENT = /^[a-z][a-z0-9_]{0,47}$/
const BODY_KEYS = new Set(['values', 'revision'])

/**
 * Create the settings handler.
 *
 * @example
 * const handler = createSettingsHandler({ groups, manager, permissions, tenancy: true })
 * const response = await handler.fetch(request, { actor, tenantId })
 */
export function createSettingsHandler(options: SettingsHandlerOptions): SettingsHandler {
  const basePath = options.basePath ?? DEFAULT_BASE_PATH
  const catalog = { ...SETTINGS_MESSAGES_EN, ...options.messages }
  const byName = new Map(options.groups.filter((g) => g.http).map((g) => [g.name, g]))
  const limiter = createLimiter(options.rateLimit ?? DEFAULT_RATE_LIMIT, options.now)
  const maxBody = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES

  /** Is the group usable in this request's context (and who owns its values here)? */
  const ownerFor = (
    group: SettingsGroup,
    actor: Actor,
    where: Where,
  ): SettingsOwner | undefined => {
    if (group.scope === 'app') return {}
    if (group.scope === 'tenant')
      return options.tenancy && where.tenant !== undefined ? { tenant: where.tenant } : undefined
    // Only people have preferences; an id the store can't hold answers like any absent group.
    return actor.type === 'user' && validUserId(actor.id) ? { user: actor.id } : undefined
  }

  const can = async (actor: Actor, permission: Permission): Promise<boolean> =>
    (await options.permissions.can(actor, permission)).allowed === true

  const mayUpdate = async (group: SettingsGroup, actor: Actor, where: Where) =>
    !(group.scope === 'app' && where.inTenant) && (await can(actor, group.permissions.update))

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'private, no-store',
        'x-content-type-options': 'nosniff',
      },
    })

  const render = (group: SettingsGroup, snapshot: SettingsSnapshot, editable: boolean) => {
    const values: Record<string, unknown> = {}
    const secrets: Record<string, { set: boolean }> = {}
    for (const key of group.keys) {
      if (group.secretKeys.has(key)) secrets[key] = { set: snapshot.secretsSet.has(key) }
      else values[key] = snapshot.values[key]
    }
    return {
      version: WIRE_VERSION,
      group: group.name,
      scope: group.scope,
      label: group.label,
      description: group.description ?? null,
      editable,
      revision: snapshot.revision,
      updatedAt: snapshot.updatedAt === null ? null : new Date(snapshot.updatedAt).toISOString(),
      values,
      secrets,
      fields: group.keys.map((key) => ({
        name: key,
        ...group.fields[key]?.describe(),
        label: fieldLabel(group, key),
      })),
    }
  }

  const list = async (actor: Actor, where: Where) => {
    const groups = []
    for (const group of byName.values()) {
      if (ownerFor(group, actor, where) === undefined) continue
      if (!(await can(actor, group.permissions.view))) continue
      groups.push({
        name: group.name,
        label: group.label,
        description: group.description ?? null,
        scope: group.scope,
        editable: await mayUpdate(group, actor, where),
      })
    }
    return json({ version: WIRE_VERSION, groups })
  }

  const readPatch = async (
    request: Request,
    target: SettingsGroup,
  ): Promise<{ values: unknown; revision?: number }> => {
    const body = await readBody(request, maxBody)
    if (!body.ok) {
      if (body.reason === 'too_large')
        throw new SettingsProblem('payload_too_large', { params: { max: maxBody } })
      if (body.reason === 'unsupported_media_type')
        throw new SettingsProblem('unsupported_media_type')
      throw invalid([issue([], 'invalid_json', {}, catalog)])
    }
    const parsed = readJson(body.text)
    if (!parsed.ok) {
      // Inside a secret's value nothing is echoed: not the offending key, not the path below it.
      const inSecret =
        parsed.problem.path[0] === 'values' && isSecretKey(target, parsed.problem.path[1])
      const path = inSecret ? parsed.problem.path.slice(0, 2) : parsed.problem.path
      const key = path.at(-1)
      throw invalid([
        issue(
          path,
          parsed.problem.code,
          typeof key === 'string' && !inSecret ? { key: key.slice(0, 64) } : {},
          catalog,
        ),
      ])
    }
    if (!isJsonObject(parsed.value)) throw invalid([issue([], 'values_required', {}, catalog)])
    const issues: ValidationIssue[] = []
    for (const key of Object.keys(parsed.value))
      if (!BODY_KEYS.has(key))
        issues.push(issue([key], 'unknown_parameter', { field: key.slice(0, 64) }, catalog))
    const values = parsed.value['values']
    if (!isJsonObject(values)) issues.push(issue(['values'], 'values_required', {}, catalog))
    const revision = parsed.value['revision']
    if (
      revision !== undefined &&
      !(typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0)
    )
      issues.push(issue(['revision'], 'invalid_revision', {}, catalog))
    if (issues.length > 0) throw invalid(issues)
    return { values, ...(typeof revision === 'number' ? { revision } : {}) }
  }

  const group = async (request: Request, name: string, actor: Actor, where: Where) => {
    const found = byName.get(name)
    const owner = found === undefined ? undefined : ownerFor(found, actor, where)
    if (found === undefined || owner === undefined || !(await can(actor, found.permissions.view)))
      throw new SettingsProblem('not_found')
    if (request.method === 'GET' || request.method === 'HEAD') {
      const snapshot = await options.manager.snapshot(found, owner)
      return json(render(found, snapshot, await mayUpdate(found, actor, where)))
    }
    if (!(await mayUpdate(found, actor, where))) throw new SettingsProblem('forbidden')
    const patch = await readPatch(request, found)
    try {
      const snapshot = await options.manager.write(found, patch.values, owner, {
        ...(patch.revision === undefined ? {} : { revision: patch.revision }),
      })
      return json(render(found, snapshot, true))
    } catch (error) {
      if (error instanceof ValidationError)
        throw invalid(
          error.issues.map((item) => {
            const path = clipPath(item.path.length === 0 ? [] : ['values', ...item.path])
            return {
              path,
              field: path.join('.'),
              code: item.code,
              ...(item.params === undefined
                ? {}
                : { params: item.params as Readonly<Record<string, string | number>> }),
              message: item.message ?? item.code,
            }
          }),
        )
      if (error instanceof ConflictError) throw new SettingsProblem('stale_record')
      throw error
    }
  }

  return {
    basePath,
    matches(request) {
      const path = new URL(request.url).pathname
      return path === basePath || path.startsWith(`${basePath}/`)
    },
    async fetch(request, context) {
      try {
        const actor = context.actor
        if (actor === null) throw new SettingsProblem('unauthenticated')
        const limited = limiter.hit(`${actor.type}:${actor.id}`)
        if (!limited.ok)
          throw new SettingsProblem('rate_limited', { retryAfter: limited.retryAfter })
        const rest = new URL(request.url).pathname.slice(basePath.length)
        const segments = rest.split('/').filter((segment) => segment !== '')
        if (segments.length === 0) {
          if (request.method !== 'GET' && request.method !== 'HEAD')
            throw new SettingsProblem('method_not_allowed', { allow: 'GET' })
          return await list(actor, whereOf(actor, context))
        }
        const [name] = segments
        if (segments.length !== 1 || name === undefined || !GROUP_SEGMENT.test(name))
          throw new SettingsProblem('not_found')
        if (!['GET', 'HEAD', 'PATCH'].includes(request.method))
          throw new SettingsProblem('method_not_allowed', { allow: 'GET, PATCH' })
        return await group(request, name, actor, whereOf(actor, context))
      } catch (error) {
        if (error instanceof SettingsProblem) return problemResponse(error, catalog)
        options.logger?.error('settings.request_failed', {
          method: request.method,
          error: error instanceof Error ? error.name : 'unknown',
        })
        return problemResponse(new SettingsProblem('internal_error'), catalog)
      }
    },
  }
}

/**
 * The request's tenant for tenant groups, only when it can be trusted and served:
 * - the isolation strategy is `shared` (or not given): a tenant on its own database must not have
 *   its settings written to the app's database;
 * - the actor is not bound to a different tenant: `can()` decides on the actor's roles "in the
 *   current tenant", so an actor of tenant A must never act on tenant B's values because some
 *   other hook resolved B for the request.
 * `inTenant` is true when either the request or the actor names a tenant (app groups are then
 * read-only).
 */
function whereOf(actor: Actor, context: SettingsRequestContext): Where {
  const tenant = context.tenantId
  const inTenant = tenant !== undefined || actor.tenantId !== undefined
  const strategyOk = context.tenantStrategy === undefined || context.tenantStrategy === 'shared'
  const sameTenant =
    actor.tenantId === undefined ||
    (tenant !== undefined && actor.tenantId.toLowerCase() === tenant.toLowerCase())
  return { tenant: tenant !== undefined && strategyOk && sameTenant ? tenant : undefined, inTenant }
}

function isSecretKey(group: SettingsGroup, key: string | number | undefined): boolean {
  return typeof key === 'string' && group.secretKeys.has(key)
}

function validUserId(id: string): boolean {
  return id.length > 0 && id.length <= MAX_OWNER_ID && !id.includes('\u0000')
}

function invalid(issues: readonly ValidationIssue[]): SettingsProblem {
  return new SettingsProblem('validation_failed', { issues })
}

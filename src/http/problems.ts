/**
 * The error model of the settings endpoints: RFC 9457 problems with a stable lowercase
 * `snake_case` code and, for bad requests, every issue at once (RFC-0003). Messages come from the
 * `settings.*` catalog; issue parameters are names and limits only, never a submitted value, so a
 * secret can't come back in a problem.
 *
 * @module
 */
import {
  PROBLEM_CONTENT_TYPE,
  type Problem,
  type ValidationIssue,
} from '@strutvane/framework/contracts'
import { formatMessage, type MessageCatalog, SETTINGS_MESSAGES_EN } from '../messages.ts'

/** The problem codes the settings endpoints answer with. */
export type SettingsProblemCode =
  | 'not_found'
  | 'forbidden'
  | 'unauthenticated'
  | 'validation_failed'
  | 'method_not_allowed'
  | 'unsupported_media_type'
  | 'payload_too_large'
  | 'stale_record'
  | 'rate_limited'
  | 'internal_error'

const STATUS: Readonly<Record<SettingsProblemCode, number>> = Object.freeze({
  not_found: 404,
  forbidden: 403,
  unauthenticated: 401,
  validation_failed: 422,
  method_not_allowed: 405,
  unsupported_media_type: 415,
  payload_too_large: 413,
  stale_record: 409,
  rate_limited: 429,
  internal_error: 500,
})

const TITLES: Readonly<Record<SettingsProblemCode, string>> = Object.freeze({
  not_found: 'Not found',
  forbidden: 'Forbidden',
  unauthenticated: 'Unauthenticated',
  validation_failed: 'Validation failed',
  method_not_allowed: 'Method not allowed',
  unsupported_media_type: 'Unsupported media type',
  payload_too_large: 'Payload too large',
  stale_record: 'Changed by someone else',
  rate_limited: 'Too many requests',
  internal_error: 'Internal error',
})

/** Every code, for exhaustiveness tests and docs. */
export const SETTINGS_PROBLEM_CODES: readonly SettingsProblemCode[] = Object.freeze(
  Object.keys(STATUS) as SettingsProblemCode[],
)

/** The most issues one response carries. */
export const MAX_ISSUES = 20

/**
 * A request the settings endpoint refuses.
 *
 * @example
 * throw new SettingsProblem('not_found')
 */
export class SettingsProblem extends Error {
  override readonly name = 'SettingsProblem'
  readonly code: SettingsProblemCode
  readonly issues: readonly ValidationIssue[]
  readonly params: Readonly<Record<string, string | number>>
  /** For `rate_limited`: seconds to wait, sent as `Retry-After`. */
  readonly retryAfter: number | undefined
  /** For `method_not_allowed`: the methods to list in `Allow`. */
  readonly allow: string | undefined

  constructor(
    code: SettingsProblemCode,
    options: {
      readonly issues?: readonly ValidationIssue[]
      readonly params?: Readonly<Record<string, string | number>>
      readonly retryAfter?: number
      readonly allow?: string
      readonly cause?: unknown
    } = {},
  ) {
    super(code, { cause: options.cause })
    this.code = code
    this.issues = options.issues ?? []
    this.params = options.params ?? {}
    this.retryAfter = options.retryAfter
    this.allow = options.allow
  }

  /** The HTTP status for this problem. */
  get status(): number {
    return STATUS[this.code]
  }
}

/** The longest path segment echoed back (a client's key is otherwise reflected whole). */
export const MAX_SEGMENT = 64

/**
 * A path with every text segment cut to {@link MAX_SEGMENT} characters, so a client's keys are
 * never reflected at any length.
 *
 * @example
 * clipPath(['values', 'k'.repeat(500)]) // ['values', 'kkk…' (64)]
 */
export function clipPath(path: readonly (string | number)[]): (string | number)[] {
  return path.map((segment) =>
    typeof segment === 'string' ? segment.slice(0, MAX_SEGMENT) : segment,
  )
}

/**
 * One issue with its message from the catalog.
 *
 * @example
 * issue(['values', 'x'], 'unknown_setting', { field: 'x' })
 */
export function issue(
  path: readonly (string | number)[],
  code: string,
  params: Readonly<Record<string, string | number>> = {},
  catalog: MessageCatalog = SETTINGS_MESSAGES_EN,
  attribute = 'Value',
): ValidationIssue {
  const clipped = clipPath(path)
  return {
    path: clipped,
    field: clipped.join('.'),
    code,
    ...(Object.keys(params).length === 0 ? {} : { params: { ...params } }),
    message: formatMessage(`settings.issue.${code}`, { attribute, ...params }, catalog),
  }
}

/**
 * The problem+json response. `Cache-Control: no-store` always.
 *
 * @example
 * return problemResponse(new SettingsProblem('not_found'))
 */
export function problemResponse(
  problem: SettingsProblem,
  catalog: MessageCatalog = SETTINGS_MESSAGES_EN,
): Response {
  const issues = problem.issues.slice(0, MAX_ISSUES)
  // Null prototype: `field` can be a client's key (`__proto__`, `constructor`), which on a plain
  // object would read Object.prototype instead of a list (and fail, or worse, write to it).
  const fieldErrors: Record<string, string[]> = Object.create(null) as Record<string, string[]>
  for (const item of issues) {
    const list = Object.hasOwn(fieldErrors, item.field) ? (fieldErrors[item.field] ?? []) : []
    list.push(item.message)
    fieldErrors[item.field] = list
  }
  const body: Problem = {
    type: 'about:blank',
    title: TITLES[problem.code],
    status: problem.status,
    code: problem.code,
    detail: formatMessage(`settings.problem.${problem.code}`, problem.params, catalog),
    ...(issues.length === 0 ? {} : { issues, fieldErrors }),
  }
  const headers = new Headers({
    'content-type': PROBLEM_CONTENT_TYPE,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  if (problem.allow !== undefined) headers.set('allow', problem.allow)
  if (problem.retryAfter !== undefined) headers.set('retry-after', String(problem.retryAfter))
  return new Response(JSON.stringify(body), { status: problem.status, headers })
}

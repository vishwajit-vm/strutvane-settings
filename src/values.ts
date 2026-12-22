/**
 * The values of one group for one owner: the stored payload, checking a patch, merging it, and
 * resolving what `get()` returns.
 *
 * The stored payload is `{"v":1,"values":{…},"secrets":{…}}` and holds only the keys someone
 * wrote: defaults are never copied, so changing a default in code reaches every owner who never
 * changed that setting. Secrets are kept as ciphertexts produced by the {@link SecretCodec}.
 *
 * Failure scenarios:
 * - **a patch with an undeclared key** → issue `unknown_setting` (never dropped silently: a typo
 *   must not look like a successful save);
 * - **a value its field refuses** → that field's issue; every issue is returned at once and
 *   nothing is stored;
 * - **a stored payload that isn't valid JSON or has the wrong shape** (a hand edit, a bug) → read
 *   as empty (the defaults), reported to `onProblem`; the next write replaces it;
 * - **a stored value its field now refuses** (the declaration was tightened) or **a key no
 *   longer declared** → ignored, reported by key name, the default used;
 * - **a secret that can't be decrypted** (its key was retired) → `null` (or the default when the
 *   field isn't nullable), reported. Never a guess, never the ciphertext.
 *
 * @module
 */
import type { SettingsGroup } from './define.ts'
import { humanize } from './define.ts'
import type { FieldIssue } from './fields.ts'
import { isJsonObject, type JsonValue, readJson, toJsonValue } from './json.ts'

/** The stored payload format version. */
export const PAYLOAD_VERSION = 1

/** The largest stored payload, in bytes of JSON (a write above it is refused). */
export const MAX_PAYLOAD_BYTES = 65_536

/** What one owner has stored for one group. Objects are null-prototype. */
export interface StoredPayload {
  readonly values: Readonly<Record<string, JsonValue>>
  readonly secrets: Readonly<Record<string, string>>
}

/** An issue on a group's values, its path starting with the field name. */
export interface SettingIssue {
  readonly path: readonly (string | number)[]
  readonly code: string
  readonly params?: Readonly<Record<string, string | number>>
}

/** Encrypts and decrypts one owner's secrets (bound to that owner by the caller). */
export interface SecretCodec {
  /** Encrypt `value` for `key`. */
  seal(key: string, value: JsonValue): string
  /** Decrypt, or `undefined` when it can't be opened (tampered, wrong owner or key, retired key). */
  open(key: string, sealed: string): JsonValue | undefined
}

/** Something odd found while reading stored values; names only, never values. */
export interface ReadProblem {
  readonly kind:
    | 'payload_invalid'
    | 'stored_value_invalid'
    | 'stored_key_unknown'
    | 'secret_unreadable'
  readonly key?: string
}

/** An empty payload (nothing stored). */
export function emptyPayload(): StoredPayload {
  return {
    values: Object.create(null) as Record<string, JsonValue>,
    secrets: Object.create(null) as Record<string, string>,
  }
}

/**
 * Read a stored payload. Anything that isn't the expected shape reads as empty and is reported.
 *
 * @example
 * parsePayload('{"v":1,"values":{"currency":"EUR"},"secrets":{}}', report)
 */
export function parsePayload(
  text: string,
  onProblem: (problem: ReadProblem) => void,
): StoredPayload {
  const parsed = readJson(text)
  if (!parsed.ok || !isJsonObject(parsed.value)) {
    onProblem({ kind: 'payload_invalid' })
    return emptyPayload()
  }
  const { v, values, secrets } = parsed.value
  if (v !== PAYLOAD_VERSION || !isJsonObject(values) || !isJsonObject(secrets)) {
    onProblem({ kind: 'payload_invalid' })
    return emptyPayload()
  }
  const sealed: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [key, value] of Object.entries(secrets)) {
    if (typeof value === 'string') sealed[key] = value
    else onProblem({ kind: 'secret_unreadable', key })
  }
  return { values, secrets: sealed }
}

/**
 * The text stored for a payload.
 *
 * @example
 * serializePayload(emptyPayload()) // '{"v":1,"values":{},"secrets":{}}'
 */
export function serializePayload(payload: StoredPayload): string {
  return JSON.stringify({ v: PAYLOAD_VERSION, values: payload.values, secrets: payload.secrets })
}

/**
 * Check a patch: an object of declared keys, each value passing its field. Returns the clean
 * values (null-prototype, JSON) or every issue.
 *
 * @example
 * await checkPatch(billing, { currency: 'EUR' }) // { ok: true, changes: Map { 'currency' => 'EUR' } }
 */
export async function checkPatch(
  group: SettingsGroup,
  patch: unknown,
): Promise<
  | { readonly ok: true; readonly changes: ReadonlyMap<string, JsonValue> }
  | { readonly ok: false; readonly issues: readonly SettingIssue[] }
> {
  const json = toJsonValue(patch)
  if (!json.ok) {
    const [first] = json.problem.path
    // Inside a secret's value nothing below its key is echoed (the path or a key could be part of
    // the secret).
    if (typeof first === 'string' && group.secretKeys.has(first))
      return { ok: false, issues: [{ path: [first], code: json.problem.code }] }
    return {
      ok: false,
      issues: [
        { path: json.problem.path, code: json.problem.code, ...keyParam(json.problem.path) },
      ],
    }
  }
  if (!isJsonObject(json.value))
    return { ok: false, issues: [{ path: [], code: 'values_required' }] }
  const issues: SettingIssue[] = []
  const changes = new Map<string, JsonValue>()
  const declared = new Set(group.keys)
  for (const key of Object.keys(json.value)) {
    if (!declared.has(key)) {
      issues.push({ path: [key], code: 'unknown_setting', params: { field: key.slice(0, 64) } })
      continue
    }
    const field = group.fields[key]
    if (field === undefined) continue
    const result = await field.validate(json.value[key])
    if (result.ok) changes.set(key, result.value as JsonValue)
    else if (group.secretKeys.has(key))
      // A secret's issues point at its key only: a library path (s.custom) could quote the value.
      issues.push(...result.issues.map((issue) => ({ ...prefixed(key, issue), path: [key] })))
    else issues.push(...result.issues.map((issue) => prefixed(key, issue)))
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, changes }
}

function keyParam(path: readonly (string | number)[]): { readonly params?: { key: string } } {
  const last = path.at(-1)
  return typeof last === 'string' ? { params: { key: last.slice(0, 64) } } : {}
}

function prefixed(key: string, issue: FieldIssue): SettingIssue {
  return {
    path: [key, ...issue.path],
    code: issue.code,
    ...(issue.params === undefined ? {} : { params: issue.params }),
  }
}

/**
 * Merge checked changes into a payload: secrets are sealed (a `null` secret is removed), other
 * keys are stored as given. Keys no longer declared are dropped on the way.
 *
 * @example
 * const next = applyChanges(billing, stored, changes, codec)
 */
export function applyChanges(
  group: SettingsGroup,
  stored: StoredPayload,
  changes: ReadonlyMap<string, JsonValue>,
  codec: SecretCodec,
): StoredPayload {
  const declared = new Set(group.keys)
  const values: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  const secrets: Record<string, string> = Object.create(null) as Record<string, string>
  for (const [key, value] of Object.entries(stored.values))
    if (declared.has(key) && !group.secretKeys.has(key)) values[key] = value
  for (const [key, value] of Object.entries(stored.secrets))
    if (group.secretKeys.has(key)) secrets[key] = value
  for (const [key, value] of changes) {
    if (group.secretKeys.has(key)) {
      if (value === null) delete secrets[key]
      else secrets[key] = codec.seal(key, value)
    } else values[key] = value
  }
  return { values, secrets }
}

/**
 * What `get()` returns: the defaults, overlaid with every stored value that still passes its
 * field, secrets decrypted. `readable` collects the secrets that were stored and opened (so a
 * secret that fell back to its default is never reported as set).
 *
 * @example
 * const values = await resolveValues(billing, stored, codec, report)
 */
export async function resolveValues(
  group: SettingsGroup,
  stored: StoredPayload,
  codec: SecretCodec,
  onProblem: (problem: ReadProblem) => void,
  readable?: Set<string>,
): Promise<Record<string, JsonValue>> {
  const out: Record<string, JsonValue> = Object.create(null) as Record<string, JsonValue>
  for (const key of group.keys) out[key] = group.defaults[key] ?? null
  for (const key of Object.keys(stored.values)) {
    const field = group.fields[key]
    if (field === undefined || group.secretKeys.has(key)) {
      onProblem({ kind: 'stored_key_unknown', key })
      continue
    }
    const result = await field.validate(stored.values[key])
    if (result.ok) out[key] = result.value as JsonValue
    else onProblem({ kind: 'stored_value_invalid', key })
  }
  for (const key of Object.keys(stored.secrets)) {
    const field = group.fields[key]
    const sealed = stored.secrets[key]
    if (field === undefined || !group.secretKeys.has(key) || sealed === undefined) {
      onProblem({ kind: 'stored_key_unknown', key })
      continue
    }
    const opened = codec.open(key, sealed)
    if (opened === undefined) {
      onProblem({ kind: 'secret_unreadable', key })
      out[key] = field.isNullable ? null : (group.defaults[key] ?? null)
      continue
    }
    const result = await field.validate(opened)
    if (result.ok) {
      out[key] = result.value as JsonValue
      readable?.add(key)
    } else onProblem({ kind: 'stored_value_invalid', key })
  }
  return out
}

/**
 * The label a message uses for a field (its `.label()`, else the key humanised).
 *
 * @example
 * fieldLabel(billing, 'dueDays') // 'Due days'
 */
export function fieldLabel(group: SettingsGroup, key: string): string {
  return group.fields[key]?.labelText ?? humanize(key)
}

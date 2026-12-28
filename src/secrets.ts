/**
 * Secret fields at rest: encrypted with the framework's `Encrypter` (AES-256-GCM, keys derived
 * from `APP_KEY`, older keys from `APP_PREVIOUS_KEYS` still open old values after `key:rotate`).
 *
 * Each value is bound to a **purpose** naming its scope, owner, group and key
 * (`settings:tenant:<id>:billing:stripeKey`, the GCM additional data). A ciphertext copied into
 * another tenant's row, another user's row or another key does not decrypt, so someone who can
 * write rows (a bug, a SQL injection elsewhere, a restored backup) still can't move a secret to
 * where it would be used or shown.
 *
 * @module
 */
import { type JsonValue, readJson } from './json.ts'
import type { OwnerRef } from './store/store.ts'
import type { SecretCodec } from './values.ts'

/** The slice of the framework's `Encrypter` this package uses. */
export interface SecretsEncrypter {
  encryptString(plaintext: string, options?: { readonly purpose?: string }): string
  decryptString(payload: string, options?: { readonly purpose?: string }): string
}

/**
 * The purpose a secret is bound to.
 *
 * @example
 * secretPurpose({ scope: 'tenant', tenant: 'a1…' }, 'billing', 'stripeKey') // 'settings:tenant:a1…:billing:stripeKey'
 */
export function secretPurpose(owner: OwnerRef, group: string, key: string): string {
  const id = owner.scope === 'app' ? '-' : owner.scope === 'tenant' ? owner.tenant : owner.user
  return `settings:${owner.scope}:${id}:${group}:${key}`
}

/**
 * The codec for one owner and group.
 *
 * @example
 * const codec = secretCodec(app.make(EncrypterToken), owner, 'billing')
 * codec.open('stripeKey', codec.seal('stripeKey', 'sk_live_…')) // 'sk_live_…'
 */
export function secretCodec(
  encrypter: SecretsEncrypter,
  owner: OwnerRef,
  group: string,
): SecretCodec {
  return {
    seal(key, value) {
      return encrypter.encryptString(JSON.stringify(value), {
        purpose: secretPurpose(owner, group, key),
      })
    },
    open(key, sealed): JsonValue | undefined {
      let text: string
      try {
        text = encrypter.decryptString(sealed, { purpose: secretPurpose(owner, group, key) })
      } catch {
        return undefined
      }
      const parsed = readJson(text)
      return parsed.ok ? parsed.value : undefined
    },
  }
}

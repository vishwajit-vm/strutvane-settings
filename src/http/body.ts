/**
 * Reading a `PATCH` body safely. The hook answers before the framework's body limit runs, so the
 * cap is applied here: `Content-Length` above the limit is refused before reading, and the stream
 * is cut off as soon as it passes the limit (a client may lie about, or omit, the length).
 *
 * @module
 */

/** The largest body accepted by default, in bytes. */
export const DEFAULT_MAX_BODY_BYTES = 65_536

/** Why a body was refused. */
export type BodyResult =
  | { readonly ok: true; readonly text: string }
  | {
      readonly ok: false
      readonly reason: 'too_large' | 'unsupported_media_type' | 'invalid_encoding'
    }

/**
 * Read a JSON request body of at most `max` bytes.
 *
 * @example
 * const body = await readBody(request, 65_536)
 */
export async function readBody(request: Request, max: number): Promise<BodyResult> {
  const type = (request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
  if (type !== 'application/json' && !(type?.startsWith('application/') && type.endsWith('+json')))
    return { ok: false, reason: 'unsupported_media_type' }
  const declared = request.headers.get('content-length')
  if (declared !== null && (!/^\d{1,15}$/.test(declared) || Number(declared) > max))
    return { ok: false, reason: 'too_large' }
  if (request.body === null) return { ok: true, text: '' }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > max) {
        await reader.cancel().catch(() => undefined)
        return { ok: false, reason: 'too_large' }
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  try {
    return {
      ok: true,
      text: new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)),
    }
  } catch {
    return { ok: false, reason: 'invalid_encoding' }
  }
}

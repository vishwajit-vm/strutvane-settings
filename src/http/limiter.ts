/**
 * A per-actor fixed-window rate limit for the settings endpoints. They are answered from the
 * `http.onRequest` hook, before route middleware, so the app's `throttle:api` does not apply.
 *
 * In process (framework gap: no shared limiter for hook-served endpoints). The table of windows is
 * bounded: when it is full, expired windows are dropped first; if it is still full, the request is
 * refused (fail closed) rather than letting the table grow without limit.
 *
 * @module
 */

/** Requests per actor per minute by default. */
export const DEFAULT_RATE_LIMIT = 120

/** The most actors tracked at once. */
export const MAX_TRACKED = 10_000

const WINDOW_MS = 60_000

/** The outcome of one request. */
export type LimitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly retryAfter: number }

/** A rate limiter. */
export interface RateLimiter {
  hit(key: string): LimitResult
}

/**
 * Create a limiter allowing `limit` requests per key per minute (`false`: no limit).
 *
 * @example
 * const limiter = createLimiter(120)
 * limiter.hit('user:42') // { ok: true }
 */
export function createLimiter(
  limit: number | false,
  now: () => number = Date.now,
  maxTracked: number = MAX_TRACKED,
): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>()
  return {
    hit(key) {
      if (limit === false) return { ok: true }
      const at = now()
      let window = windows.get(key)
      if (window === undefined || at - window.start >= WINDOW_MS) {
        if (window === undefined && windows.size >= maxTracked) {
          for (const [k, w] of windows) if (at - w.start >= WINDOW_MS) windows.delete(k)
          if (windows.size >= maxTracked) return { ok: false, retryAfter: 60 }
        }
        window = { start: at, count: 0 }
        windows.set(key, window)
      }
      window.count++
      if (window.count > limit)
        return {
          ok: false,
          retryAfter: Math.max(1, Math.ceil((window.start + WINDOW_MS - at) / 1000)),
        }
      return { ok: true }
    },
  }
}

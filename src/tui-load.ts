import type { Status } from "./types"

export interface LoadStatusOptions {
  /** Total attempts before giving up. */
  attempts?: number
  /** First backoff delay; doubles per attempt. */
  baseDelayMs?: number
  /** Backoff ceiling. */
  maxDelayMs?: number
  /** Per-attempt RPC timeout. */
  timeoutMs?: number
  /** Abort signal; aborts prompt rejection and stop further attempts. */
  signal?: AbortSignal
  /** Polled between attempts; true stops the retry loop. */
  disposed?: () => boolean
  /** Readiness gate; an unready status is retried like a failure and the last one returned. */
  ready?: (status: Status) => boolean
  /** Injectable delay, so tests do not sleep for real. */
  sleep?: (ms: number) => Promise<void>
}

/** Raised when the caller disposed (or aborted) while retrying. */
export class LoadStatusAborted extends Error {
  constructor(message = "status load aborted") {
    super(message)
    this.name = "LoadStatusAborted"
  }
}

const DEFAULTS = { attempts: 10, baseDelayMs: 200, maxDelayMs: 1000, timeoutMs: 1500 }

function defaultSleep(ms: number) {
  return new Promise<void>((resolve) => {
    const handle = setTimeout(resolve, ms)
    handle.unref?.()
  })
}

function deferredTimeout(ms: number) {
  let handle: ReturnType<typeof setTimeout> | undefined
  const promise = new Promise<never>((_, reject) => {
    handle = setTimeout(() => reject(new Error(`status RPC timed out after ${ms}ms`)), ms)
    handle.unref?.()
  })
  return {
    promise,
    cancel: () => {
      if (handle) clearTimeout(handle)
    },
  }
}

function isStatus(value: unknown): value is Status {
  return typeof value === "object" && value !== null
}

/** Retries until setup registers its RPC handlers; each attempt is bounded so a pending call cannot hang. */
export async function loadStatus(fetch: () => Promise<Status>, options: LoadStatusOptions = {}): Promise<Status> {
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULTS.attempts))
  const baseDelayMs = Math.max(1, Math.floor(options.baseDelayMs ?? DEFAULTS.baseDelayMs))
  const maxDelayMs = Math.max(baseDelayMs, Math.floor(options.maxDelayMs ?? DEFAULTS.maxDelayMs))
  const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULTS.timeoutMs))
  const sleep = options.sleep ?? defaultSleep
  const stopped = () => options.disposed?.() === true || options.signal?.aborted === true

  let lastError: unknown
  let lastStatus: Status | undefined
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (stopped()) throw new LoadStatusAborted()
    try {
      const value = await attemptOnce(fetch, timeoutMs, options.signal)
      if (!isStatus(value)) throw new Error("status RPC returned no snapshot")
      if (!options.ready || options.ready(value)) return value
      lastStatus = value
    } catch (error) {
      if (error instanceof LoadStatusAborted) throw error
      lastError = error
    }
    if (attempt === attempts) break
    await wait(Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1)), sleep, options.signal)
  }
  // A partial snapshot still renders, so it beats throwing once retries end.
  if (lastStatus) return lastStatus
  throw lastError ?? new Error("status RPC failed")
}

async function attemptOnce(
  fetch: () => Promise<Status>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Status> {
  if (signal?.aborted) throw new LoadStatusAborted()
  const timeout = deferredTimeout(timeoutMs)
  let onAbort: (() => void) | undefined
  try {
    const races: Promise<unknown>[] = [Promise.resolve().then(fetch), timeout.promise]
    if (signal) {
      races.push(
        new Promise<never>((_, reject) => {
          onAbort = () => reject(new LoadStatusAborted())
          signal.addEventListener("abort", onAbort, { once: true })
        }),
      )
    }
    return (await Promise.race(races)) as Status
  } finally {
    timeout.cancel()
    if (onAbort) signal?.removeEventListener("abort", onAbort)
  }
}

function wait(ms: number, sleep: (ms: number) => Promise<void>, signal: AbortSignal | undefined) {
  if (!signal) return sleep(ms)
  if (signal.aborted) return Promise.reject(new LoadStatusAborted())
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new LoadStatusAborted())
    }
    const cleanup = () => signal.removeEventListener("abort", onAbort)
    signal.addEventListener("abort", onAbort, { once: true })
    sleep(ms).then(
      () => {
        cleanup()
        resolve()
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
}

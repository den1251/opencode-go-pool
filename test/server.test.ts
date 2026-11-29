import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { join } from "node:path"
import plugin from "../src/server"
import { dayKey, recordUsage } from "../src/ledger"
import * as stateStore from "../src/state-store"
import type { Status, SwitchEntry, UsageEntry } from "../src/types"
import { cleanup, tempDir } from "./helpers"

class Queue<T> implements AsyncIterable<T>, AsyncIterator<T> {
  private values: T[] = []
  private waiters: Array<(value: IteratorResult<T>) => void> = []
  private closed = false

  push(value: T) {
    const waiter = this.waiters.shift()
    if (waiter) waiter({ value, done: false })
    else this.values.push(value)
  }

  close() {
    this.closed = true
    for (const waiter of this.waiters.splice(0)) waiter({ value: undefined as never, done: true })
  }

  [Symbol.asyncIterator]() {
    return this
  }

  async next(): Promise<IteratorResult<T>> {
    if (this.values.length > 0) return { value: this.values.shift()!, done: false }
    if (this.closed) return { value: undefined as never, done: true }
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  async return(): Promise<IteratorResult<T>> {
    this.close()
    return { value: undefined as never, done: true }
  }
}

function mockContext(connections: Array<{ id: string; label: string; key: string }>) {
  const hooks: Record<string, (input: any) => Promise<void> | void> = {}
  const rpcHandlers: Record<string, (input: any, context: any) => Promise<unknown>> = {}
  const queue = new Queue<any>()
  const context = {
    options: {},
    integration: {
      async list() {
        return {
          data: [
            {
              id: "opencode-go",
              name: "OpenCode Go",
              connections: connections.map((item) => ({
                type: "credential",
                id: item.id,
                label: item.label,
                method: "key",
              })),
            },
          ],
        }
      },
      connection: {
        async resolve(connection: { id: string }) {
          const found = connections.find((item) => item.id === connection.id)
          return found ? { type: "key", key: found.key } : undefined
        },
      },
    },
    event: {
      subscribe() {
        return queue
      },
    },
    model: {
      async list() {
        return {
          data: [
            {
              id: "deepseek-v4",
              providerID: "opencode-go",
              name: "DeepSeek V4.1 Flash 1017",
              cost: [{ input: 0.15, output: 0.6, cache: { read: 0.003, write: 0 } }],
            },
          ],
        }
      },
    },
    session: {
      async hook(name: string, callback: (input: any) => Promise<void> | void) {
        hooks[name] = callback
        return { async dispose() {} }
      },
    },
    rpc: {
      async register(_definition: unknown, handlers: Record<string, (input: any, context: any) => Promise<unknown>>) {
        Object.assign(rpcHandlers, handlers)
        return { async dispose() {} }
      },
    },
  }
  return { context, hooks, queue, rpcHandlers }
}

function usageEntry(overrides: Partial<UsageEntry> = {}): UsageEntry {
  const ts = overrides.ts ?? Date.now()
  return {
    id: "evt_external",
    ts,
    day: dayKey(ts),
    owner: "alice",
    machineID: "mch_test",
    accountID: "cred_1",
    accountLabel: "Account 1",
    providerID: "opencode-go",
    model: "deepseek-v4",
    modelName: "DeepSeek V4.1 Flash 1017",
    source: "step",
    cost: 0.25,
    listCost: 0.25,
    allowance: 0,
    estimated: false,
    tokens: { input: 100, output: 10, reasoning: 0, cacheRead: 5, cacheWrite: 0 },
    sessionID: "ses_external",
    ...overrides,
  }
}

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(cleanup))
})

const MINUTE = 60_000
const DAY = 86_400_000

interface StubReply {
  percent?: number
  resetAt?: number
  status?: number
  body?: unknown
  gate?: Promise<void>
}

function quotaPeriod(percent: number, resetsAt: number) {
  return { status: percent >= 100 ? "rate-limited" : "ok", percent, resetsAt }
}

function quotaBody(percent: number, resetsAt: number) {
  return {
    usage: {
      rolling: quotaPeriod(percent, resetsAt),
      weekly: quotaPeriod(percent, resetsAt),
      monthly: quotaPeriod(percent, resetsAt),
    },
  }
}

function elapsedRollingBody(percent: number, monthlyResetAt: number, elapsedAt: number) {
  return {
    usage: {
      rolling: { status: "ok", percent: 0, resetsAt: elapsedAt },
      weekly: { status: "ok", percent, resetsAt: monthlyResetAt },
      monthly: { status: "ok", percent, resetsAt: monthlyResetAt },
    },
  }
}

function stubServer(options: {
  usage: (key: string) => StubReply | undefined
  inference?: (key: string) => Response | Promise<Response>
}) {
  const usageHits: string[] = []
  const inferenceHits: string[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      const key = (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "")
      if (url.pathname === "/usage") {
        usageHits.push(key)
        const reply = options.usage(key)
        if (!reply) return new Response("usage failed", { status: 500 })
        if (reply.gate) await reply.gate
        if (reply.status !== undefined) return new Response("usage failed", { status: reply.status })
        if (reply.body !== undefined) return Response.json(reply.body)
        return Response.json(quotaBody(reply.percent ?? 0, reply.resetAt ?? Date.now() + 30 * DAY))
      }
      inferenceHits.push(key)
      return options.inference ? await options.inference(key) : Response.json({ ok: true })
    },
  })
  const counts = () => {
    const result: Record<string, number> = {}
    for (const key of usageHits) result[key] = (result[key] ?? 0) + 1
    return result
  }
  return { server, usageHits, inferenceHits, counts }
}

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() <= deadline) {
    if (await check()) return
    await Bun.sleep(25)
  }
  throw new Error("timed out waiting for condition")
}

async function readJsonFile<T>(file: string): Promise<T | undefined> {
  try {
    return JSON.parse(await readFile(file, "utf8")) as T
  } catch {
    return undefined
  }
}

async function waitForQuotaSnapshots(
  mock: { rpcHandlers: Record<string, (input: any, context: any) => Promise<unknown>> },
  ids: string[],
) {
  await waitFor(async () => {
    const status = await statusCall(mock)
    return ids.every((id) => status.accounts.some((account) => account.id === id && account.quota !== null))
  })
}

async function waitForAccountCount(
  mock: { rpcHandlers: Record<string, (input: any, context: any) => Promise<unknown>> },
  count: number,
) {
  await waitFor(async () => (await statusCall(mock)).accounts.length === count)
}

function inferenceRequest() {
  return new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
    method: "POST",
    headers: { authorization: "Bearer old", "content-type": "application/json" },
    body: JSON.stringify({ stream: false, messages: [] }),
  })
}

function requestInput(sessionID: string): any {
  return {
    sessionID,
    agent: "build",
    model: { id: "deepseek-v4", providerID: "opencode-go" },
    kind: "primary",
    request: inferenceRequest(),
  }
}

function shiftClock(offset: number) {
  const realNow = Date.now
  Date.now = () => realNow() + offset
  return () => {
    Date.now = realNow
  }
}

function statusCall(mock: { rpcHandlers: Record<string, (input: any, context: any) => Promise<unknown>> }) {
  return mock.rpcHandlers.status!({}, { signal: new AbortController().signal }) as Promise<Status>
}

function refreshCall(mock: { rpcHandlers: Record<string, (input: any, context: any) => Promise<unknown>> }) {
  return mock.rpcHandlers.refresh!({}, { signal: new AbortController().signal }) as Promise<Status>
}

function gate() {
  let release!: () => void
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

describe("startup readiness", () => {
  test("early refresh calls share startup discovery and the first quota pass", async () => {
    const dir = await tempDir("server-ready")
    dirs.push(dir)
    const discovery = gate()
    const quota = gate()
    const stub = stubServer({ usage: () => ({ gate: quota.promise, percent: 17 }) })
    const mock = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
    const list = mock.context.integration.list
    mock.context.integration.list = async () => {
      await discovery.promise
      return list()
    }
    mock.context.options = { dataDir: dir, dashboard: false, usageURL: `${stub.server.url}usage` }
    const setup = (plugin as any).setup(mock.context) as Promise<() => Promise<void>>
    try {
      await waitFor(async () => !!mock.rpcHandlers.refresh)
      const before = await statusCall(mock)
      expect(before).toMatchObject({ ready: false, accounts: [] })
      let returned = false
      const first = refreshCall(mock).then((status) => {
        returned = true
        return status
      })
      const second = refreshCall(mock)
      discovery.release()
      await setup
      await waitFor(async () => stub.usageHits.length > 0)
      const partial = await statusCall(mock)
      expect(partial).toMatchObject({ ready: true, accounts: [{ id: "cred_1", quota: null }] })
      expect(returned).toBe(false)

      quota.release()
      const [completed, shared] = await Promise.all([first, second])
      expect(completed).toMatchObject({ ready: true, accounts: [{ quota: { monthly: { percent: 17 } } }] })
      expect(completed.epoch).toBeDefined()
      expect(completed.epoch).toBe(before.epoch)
      expect(shared.revision).toBe(completed.revision)
      expect(partial.revision!).toBeGreaterThan(before.revision!)
      expect(completed.revision!).toBeGreaterThan(partial.revision!)
      expect(stub.usageHits).toEqual(["key_one_1111"])
      expect((await readJsonFile<Status>(join(dir, "status.json")))?.ready).toBe(true)
    } finally {
      discovery.release()
      quota.release()
      await (await setup)()
      stub.server.stop(true)
    }
  })

  test("successful dashboard setup publishes the URL with ready status", async () => {
    const dir = await tempDir("server-ready-dashboard")
    dirs.push(dir)
    const hooks = gate()
    const stub = stubServer({ usage: () => ({ percent: 10 }) })
    const mock = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
    const register = mock.context.session.hook
    mock.context.session.hook = async (name, callback) => {
      await hooks.promise
      return register(name, callback)
    }
    mock.context.options = { dataDir: dir, dashboard: true, usageURL: `${stub.server.url}usage` }
    const setup = (plugin as any).setup(mock.context) as Promise<() => Promise<void>>
    try {
      await waitFor(async () => !!mock.rpcHandlers.status)
      await waitForQuotaSnapshots(mock, ["cred_1"])
      const before = await statusCall(mock)
      expect(before.ready).toBe(false)
      expect(before.dashboard).toBeUndefined()

      hooks.release()
      await setup
      await waitFor(async () => (await statusCall(mock)).ready === true)
      const after = await statusCall(mock)
      expect(after.dashboard?.url).toBeDefined()
      const url = new URL(after.dashboard!.url)
      url.pathname = "/api/status"
      const dashboardStatus = await (await fetch(url)).json() as Status
      expect(dashboardStatus.ready).toBe(true)
      expect(dashboardStatus.dashboard?.url).toBe(after.dashboard?.url)
      expect(dashboardStatus.revision!).toBeGreaterThan(after.revision!)
    } finally {
      hooks.release()
      await (await setup)()
      stub.server.stop(true)
    }
  })

  test("a discovered empty pool is ready", async () => {
    const dir = await tempDir("server-ready-empty")
    dirs.push(dir)
    const mock = mockContext([])
    mock.context.options = { dataDir: dir, dashboard: false }
    const dispose = await (plugin as any).setup(mock.context)
    try {
      expect(await statusCall(mock)).toMatchObject({ ready: true, accounts: [] })
    } finally {
      await dispose()
    }
  })

  test("dashboard bind failure leaves status ready without a dashboard URL", async () => {
    const dir = await tempDir("server-ready-bind")
    dirs.push(dir)
    const occupied = stubServer({ usage: () => ({ percent: 10 }) })
    const mock = mockContext([])
    mock.context.options = { dataDir: dir, dashboard: true, dashboardPort: occupied.server.port }
    const dispose = await (plugin as any).setup(mock.context)
    try {
      const status = await statusCall(mock)
      expect(status.ready).toBe(true)
      expect(status.dashboard).toBeUndefined()
    } finally {
      await dispose()
      occupied.server.stop(true)
    }
  })
})

describe("cooldown races", () => {
  async function probeRace(twoCooled: boolean) {
    const dir = await tempDir("server-cooldown-probe")
    dirs.push(dir)
    const probe = gate()
    const pendingB = gate()
    const t0 = Date.now()
    let phase: "initial" | "seed" | "probe" = "initial"
    let probeStarted = false
    let cooldownBStarted = false
    const stub = stubServer({
      usage: (key) => {
        if (key === "key_one_1111") return { percent: 10, resetAt: t0 + DAY }
        if (key === "key_two_2222") {
          if (phase === "initial") return { percent: 10, resetAt: t0 + 2 * DAY }
          if (!twoCooled) return { percent: 100, resetAt: t0 + 2 * DAY }
          if (probeStarted) {
            cooldownBStarted = true
            return { gate: pendingB.promise, percent: 5, resetAt: t0 + 2 * DAY }
          }
          return { percent: 5, resetAt: t0 + 2 * DAY }
        }
        if (phase === "initial") return { percent: 10, resetAt: t0 + 3 * DAY }
        if (phase === "seed") return { body: elapsedRollingBody(10, t0 + 3 * DAY, t0 - MINUTE) }
        probeStarted = true
        return { gate: probe.promise, percent: 10, resetAt: t0 + 3 * DAY }
      },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
    ])
    mock.context.options = {
      dataDir: dir,
      dashboard: false,
      strategy: "earliest-reset",
      refreshSeconds: 1,
      usageURL: `${stub.server.url}usage`,
      upstream: stub.server.url.origin,
    }
    const dispose = await (plugin as any).setup(mock.context)
    let selection: Promise<void> | void = undefined
    let failure: Promise<void> | void = undefined
    try {
      await refreshCall(mock)
      const earlier = requestInput("ses_cooldown_earlier")
      await mock.hooks["http.request"]!(earlier)
      expect(earlier.request.headers.get("authorization")).toBe("Bearer key_one_1111")

      // B transitions, C's elapsed window probes, and A keeps an older inference request in flight.
      const accountFile = join(dir, "accounts.json")
      const state = await readJsonFile<object>(accountFile)
      await writeFile(accountFile, JSON.stringify({ ...state, activeID: "cred_2" }))
      const earlierB = requestInput("ses_cooldown_earlier_b")
      if (twoCooled) {
        await mock.hooks["http.request"]!(earlierB)
        expect(earlierB.request.headers.get("authorization")).toBe("Bearer key_two_2222")
      }
      phase = "seed"
      await refreshCall(mock)
      await Bun.sleep(1050)
      phase = "probe"
      const candidate = requestInput("ses_cooldown_probe")
      selection = mock.hooks["http.request"]!(candidate)
      await waitFor(async () => probeStarted)

      const failed = (input: ReturnType<typeof requestInput>) =>
        mock.hooks["http.response"]!({ ...input, response: new Response(null, { status: 429 }) })
      failure = Promise.all(twoCooled ? [failed(earlier), failed(earlierB)] : [failed(earlier)]).then(() => {})
      await waitFor(async () => {
        const status = await statusCall(mock)
        return status.accounts.find(({ id }) => id === "cred_1")?.cooldownUntil != null &&
          (!twoCooled || cooldownBStarted)
      })
      probe.release()
      await selection
      expect(candidate.request.headers.get("authorization")).toBe("Bearer key_three_3333")
      expect((await readJsonFile<{ activeID: string }>(accountFile))?.activeID).toBe("cred_3")
      expect((await statusCall(mock)).switches).toMatchObject([{ to: "Account 3" }])
    } finally {
      probe.release()
      pendingB.release()
      await Promise.allSettled([selection, failure])
      await dispose()
      stub.server.stop(true)
    }
  }

  test("earliest-reset skips a candidate cooled while another quota probe was pending", () => probeRace(false))
  test("earliest-reset excludes both accounts cooled during a probe and picks the third", () => probeRace(true))

  test("a cooldown during sticky switch persistence falls back without using the persisted key", async () => {
    const dir = await tempDir("server-cooldown-persist")
    dirs.push(dir)
    const persist = gate()
    const enteredPersist = gate()
    let limited = false
    const stub = stubServer({ usage: (key) => ({ percent: limited && key === "key_one_1111" ? 100 : 10 }) })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
    ])
    mock.context.options = {
      dataDir: dir,
      dashboard: false,
      usageURL: `${stub.server.url}usage`,
      upstream: stub.server.url.origin,
    }
    const dispose = await (plugin as any).setup(mock.context)
    const setActive = stateStore.setActiveAccount
    const spy = spyOn(stateStore, "setActiveAccount").mockImplementation(async (file, directory, id) => {
      if (id === "cred_2") {
        enteredPersist.release()
        await persist.promise
      }
      return setActive(file, directory, id)
    })
    let selection: Promise<void> | void = undefined
    try {
      await refreshCall(mock)
      const file = join(dir, "accounts.json")
      await setActive(file, dir, "cred_2")
      const earlier = requestInput("ses_persist_earlier")
      await mock.hooks["http.request"]!(earlier)
      expect(earlier.request.headers.get("authorization")).toBe("Bearer key_two_2222")

      await setActive(file, dir, "cred_1")
      limited = true
      await refreshCall(mock)
      const candidate = requestInput("ses_persist_late")
      selection = mock.hooks["http.request"]!(candidate)
      await enteredPersist.promise
      await mock.hooks["http.response"]!({ ...earlier, response: new Response(null, { status: 429 }) })
      expect((await statusCall(mock)).accounts.find(({ id }) => id === "cred_2")?.cooldownUntil).not.toBeNull()

      persist.release()
      await selection
      expect((await readJsonFile<{ activeID: string }>(file))?.activeID).toBe("cred_2")
      expect(candidate.request.headers.get("authorization")).toBe("Bearer key_three_3333")
    } finally {
      persist.release()
      await Promise.allSettled([selection])
      spy.mockRestore()
      await dispose()
      stub.server.stop(true)
    }
  })

  test("retry skips an account cooled during switch persistence and dispatches the next key", async () => {
    const dir = await tempDir("server-retry-cooldown-persist")
    dirs.push(dir)
    const persist = gate()
    const enteredPersist = gate()
    const stub = stubServer({ usage: () => ({ percent: 10 }) })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
    ])
    mock.context.options = {
      dataDir: dir,
      dashboard: false,
      usageURL: `${stub.server.url}usage`,
      upstream: stub.server.url.origin,
    }
    const dispose = await (plugin as any).setup(mock.context)
    const setActive = stateStore.setActiveAccount
    const spy = spyOn(stateStore, "setActiveAccount").mockImplementation(async (file, directory, id) => {
      if (id === "cred_2") {
        enteredPersist.release()
        await persist.promise
      }
      return setActive(file, directory, id)
    })
    let retry: Promise<void> | void = undefined
    try {
      await refreshCall(mock)
      const file = join(dir, "accounts.json")
      await setActive(file, dir, "cred_2")
      const earlier = requestInput("ses_retry_cooldown_earlier")
      await mock.hooks["http.request"]!(earlier)
      expect(earlier.request.headers.get("authorization")).toBe("Bearer key_two_2222")

      await setActive(file, dir, "cred_1")
      const request = requestInput("ses_retry_cooldown")
      await mock.hooks["http.request"]!(request)
      expect(request.request.headers.get("authorization")).toBe("Bearer key_one_1111")
      const failed = { ...request, response: new Response(null, { status: 401 }) }
      retry = mock.hooks["http.response"]!(failed)
      await enteredPersist.promise

      await mock.hooks["http.response"]!({ ...earlier, response: new Response(null, { status: 401 }) })
      expect((await statusCall(mock)).accounts.find(({ id }) => id === "cred_2")?.cooldownUntil).not.toBeNull()
      const before = stub.inferenceHits.length
      persist.release()
      await retry

      expect(failed.response.status).toBe(200)
      expect(stub.inferenceHits.slice(before)).toEqual(["key_three_3333"])
      expect(stub.inferenceHits).not.toContain("key_two_2222")
    } finally {
      persist.release()
      await Promise.allSettled([retry])
      spy.mockRestore()
      await dispose()
      stub.server.stop(true)
    }
  })

  test("sticky skips the incumbent when a 429 shares its pending quota refresh", async () => {
    const dir = await tempDir("server-cooldown-sticky")
    dirs.push(dir)
    const probe = gate()
    let hold = false
    let probeStarted = false
    const stub = stubServer({
      usage: (key) => {
        if (!hold || key !== "key_one_1111") return { percent: 10 }
        probeStarted = true
        return { gate: probe.promise, percent: 10 }
      },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      dashboard: false,
      refreshSeconds: 1,
      usageURL: `${stub.server.url}usage`,
      upstream: stub.server.url.origin,
    }
    const dispose = await (plugin as any).setup(mock.context)
    let selection: Promise<void> | void = undefined
    let failure: Promise<void> | void = undefined
    try {
      await refreshCall(mock)
      const earlier = requestInput("ses_sticky_earlier")
      await mock.hooks["http.request"]!(earlier)
      expect(earlier.request.headers.get("authorization")).toBe("Bearer key_one_1111")

      await Bun.sleep(1050)
      hold = true
      const candidate = requestInput("ses_sticky_probe")
      selection = mock.hooks["http.request"]!(candidate)
      await waitFor(async () => probeStarted)
      failure = mock.hooks["http.response"]!({ ...earlier, response: new Response(null, { status: 429 }) })
      probe.release()
      await Promise.all([selection, failure])
      expect(candidate.request.headers.get("authorization")).toBe("Bearer key_two_2222")
      const status = await statusCall(mock)
      expect(status.activeID).toBe("cred_2")
      expect(status.accounts.find(({ id }) => id === "cred_1")?.cooldownUntil).not.toBeNull()
    } finally {
      probe.release()
      await Promise.allSettled([selection, failure])
      await dispose()
      stub.server.stop(true)
    }
  })
})

test("an all-cooling pool does not dispatch the supplied cooled credential", async () => {
  const dir = await tempDir("server-all-cooling")
  dirs.push(dir)
  const stub = stubServer({ usage: () => ({ percent: 10 }) })
  const mock = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
  mock.context.options = { dataDir: dir, dashboard: false, usageURL: `${stub.server.url}usage` }
  const dispose = await (plugin as any).setup(mock.context)
  try {
    await refreshCall(mock)
    const earlier = requestInput("ses_all_cooling_earlier")
    await mock.hooks["http.request"]!(earlier)
    await mock.hooks["http.response"]!({ ...earlier, response: new Response(null, { status: 429 }) })
    const candidate = requestInput("ses_all_cooling")
    candidate.request.headers.set("authorization", "Bearer key_one_1111")
    await mock.hooks["http.request"]!(candidate)
    expect(candidate.request.headers.has("authorization")).toBe(false)
    const result = { ...candidate, response: new Response(null, { status: 401 }) }
    await mock.hooks["http.response"]!(result)
    expect(result.response.status).toBe(429)
    expect((await result.response.json()).error.type).toBe("go_pool_exhausted")
  } finally {
    await dispose()
    stub.server.stop(true)
  }
})

describe("quota refresh failures", () => {
  for (const strategy of ["sticky", "earliest-reset"] as const) {
    test(`${strategy} preserves quota caps, ranking and cache on 5xx`, async () => {
      const dir = await tempDir("server-quota-transient")
      dirs.push(dir)
      const t0 = Date.now()
      const capReset = t0 + 5 * DAY
      let failing = false
      const stub = stubServer({
        usage: (key) =>
          failing
            ? { status: 503 }
            : key === "key_one_1111"
              ? {
                  body: {
                    usage: {
                      rolling: quotaPeriod(10, t0 + DAY),
                      weekly: quotaPeriod(20, t0 + 3 * DAY),
                      monthly: quotaPeriod(100, capReset),
                    },
                  },
                }
              : { percent: 10, resetAt: t0 + 10 * DAY },
      })
      const mock = mockContext([
        { id: "cred_1", label: "Account 1", key: "key_one_1111" },
        { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      ])
      mock.context.options = { dataDir: dir, dashboard: false, strategy, usageURL: `${stub.server.url}usage` }
      const cleanupPlugin = await (plugin as any).setup(mock.context)
      let restore = () => {}
      try {
        const initial = await refreshCall(mock)
        const good = initial.accounts.find(({ id }) => id === "cred_1")?.quota
        expect(good?.monthly).toMatchObject({ percent: 100, limited: true, resetsAt: capReset })
        const cacheFile = join(dir, "quota.json")
        const cacheBefore = await readFile(cacheFile, "utf8")

        restore = shiftClock(2 * MINUTE)
        failing = true
        await refreshCall(mock)
        const checkStatus = (status: Status | undefined) => {
          expect(status?.accounts.find(({ id }) => id === "cred_1")).toMatchObject({ usable: false, quota: good })
          if (strategy === "earliest-reset") {
            expect(status?.rotation?.accounts[0]).toMatchObject({
              id: "cred_1",
              source: "quota",
              remaining: 0,
              monthlyResetAt: capReset,
            })
          }
        }
        checkStatus(await statusCall(mock))
        checkStatus(await readJsonFile<Status>(join(dir, "status.json")))
        expect(await readFile(cacheFile, "utf8")).toBe(cacheBefore)

        if (strategy === "earliest-reset") {
          // Age the good snapshots beyond rotation's freshness guard; cold selection probes both.
          restore()
          restore = shiftClock(16 * MINUTE)
        }
        const beforeSelection = stub.counts()
        for (const sessionID of ["ses_quota_transient_first", "ses_quota_transient_second"]) {
          const input = requestInput(sessionID)
          await mock.hooks["http.request"]!(input)
          expect(input.request.headers.get("authorization")).toBe("Bearer key_two_2222")
        }
        if (strategy === "earliest-reset") {
          expect(stub.counts().key_one_1111).toBe(beforeSelection.key_one_1111! + 1)
          expect(stub.counts().key_two_2222).toBe(beforeSelection.key_two_2222! + 1)
          await refreshCall(mock)
          expect(stub.counts().key_one_1111).toBe(beforeSelection.key_one_1111! + 2)
          const afterProbe = await statusCall(mock)
          expect(afterProbe.rotation?.accounts[0]).toMatchObject({ id: "cred_1", source: "stale", remaining: 0 })
          expect(afterProbe.accounts.find(({ id }) => id === "cred_1")).toMatchObject({ usable: false, quota: good })
        } else {
          // Latest failed attempt honors the 60 s throttle even while the good sample is older.
          expect(stub.counts()).toEqual(beforeSelection)
        }
        expect(await readFile(cacheFile, "utf8")).toBe(cacheBefore)
      } finally {
        restore()
        await cleanupPlugin()
        stub.server.stop(true)
      }
    })
  }

  test("401 overrides good quota until a successful refresh", async () => {
    const dir = await tempDir("server-quota-auth")
    dirs.push(dir)
    let status: number | undefined
    const stub = stubServer({
      usage: (key) => key === "key_one_1111" && status !== undefined ? { status } : { percent: 10 },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = { dataDir: dir, dashboard: false, usageURL: `${stub.server.url}usage` }
    const cleanupPlugin = await (plugin as any).setup(mock.context)
    try {
      const account = (value: Status | undefined) => value?.accounts.find(({ id }) => id === "cred_1")
      expect(account(await refreshCall(mock))?.usable).toBe(true)

      status = 401
      const rejected = account(await refreshCall(mock))
      expect(rejected).toMatchObject({ usable: false, quota: { error: "key rejected (401)" } })
      expect(rejected?.quota?.monthly).toBeUndefined()
      expect(account(await readJsonFile<Status>(join(dir, "status.json")))).toEqual(rejected)
      const cacheFile = join(dir, "quota.json")
      const cachedAccount = async () => (await readJsonFile<{ accounts: Record<string, unknown> }>(cacheFile))?.accounts.cred_1
      expect(await cachedAccount()).toEqual(rejected?.quota)

      status = 503
      expect(account(await refreshCall(mock))).toEqual(rejected)
      expect(await cachedAccount()).toEqual(rejected?.quota)
      const input = requestInput("ses_quota_auth_fallback")
      await mock.hooks["http.request"]!(input)
      expect(input.request.headers.get("authorization")).toBe("Bearer key_two_2222")

      status = undefined
      const recovered = account(await refreshCall(mock))
      expect(recovered).toMatchObject({ usable: true, quota: { monthly: { percent: 10 } } })
      expect(recovered?.quota?.error).toBeUndefined()
      expect(await cachedAccount()).toEqual(recovered?.quota)
    } finally {
      await cleanupPlugin()
      stub.server.stop(true)
    }
  })
})

describe("plugin integration", () => {
  test("rotates accounts, retries a 429, records owner usage and shows status", async () => {
    const dir = await tempDir("server")
    dirs.push(dir)
    let failFirst = false
    let quotaFirst = 0
    let quotaSecond = 0
    const seenAuth: string[] = []
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/usage") {
          const authorization = request.headers.get("authorization") ?? ""
          const percent = authorization.includes("key_one") ? quotaFirst : quotaSecond
          return Response.json({
            usage: {
              rolling: { status: "ok", percent, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
              weekly: { status: "ok", percent, resetsAt: new Date(Date.now() + 172_800_000).toISOString() },
              monthly: { status: "ok", percent, resetsAt: new Date(Date.now() + 2_592_000_000).toISOString() },
            },
          })
        }
        const authorization = request.headers.get("authorization") ?? ""
        seenAuth.push(authorization)
        if (failFirst && authorization.includes("key_one")) {
          return Response.json({ error: { message: "quota" } }, { status: 429 })
        }
        return Response.json({ id: "chatcmpl", choices: [{ message: { role: "assistant", content: "hi" } }] })
      },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 1,
      usageURL: `http://127.0.0.1:${server.port}/usage`,
      upstream: `http://127.0.0.1:${server.port}`,
      requestTimeoutMs: 2000,
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await Bun.sleep(100)
    expect(mock.hooks["http.request"]).toBeDefined()
    expect(mock.hooks["http.response"]).toBeDefined()

    const request = () =>
      new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer old", "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [] }),
      })

    const firstInput: any = {
      sessionID: "ses_1",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: request(),
    }
    await mock.hooks["http.request"]!(firstInput)
    expect(firstInput.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    expect(firstInput.request.url).toStartWith(`http://127.0.0.1:${server.port}/inference/`)

    const firstResponse: any = {
      ...firstInput,
      response: Response.json({ ok: true }),
    }
    await mock.hooks["http.response"]!(firstResponse)
    expect(firstResponse.response.status).toBe(200)

    mock.queue.push({
      id: "evt_step_1",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_1",
        model: { id: "deepseek-v4", providerID: "opencode-go" },
        cost: 0.25,
        tokens: { input: 100, output: 10, reasoning: 0, cache: { read: 5, write: 0 } },
      },
    })
    await Bun.sleep(500)

    let status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status
    expect(status.owner).toBe("alice")
    expect(status.month.cost).toBe(0.25)
    expect(status.month.owners.alice?.cost).toBe(0.25)
    expect(status.month.models[0]?.model).toBe("deepseek-v4")
    expect(status.month.models[0]?.modelName).toBe("DeepSeek V4.1 Flash 1017")
    expect(status.accounts[0]?.active).toBe(true)

    const rpcStatus = (await mock.rpcHandlers.status!({}, { signal: new AbortController().signal })) as Status
    expect(rpcStatus.month.entries).toBe(1)
    expect(rpcStatus.month.cost).toBe(0.25)

    mock.queue.push({
      id: "evt_step_2",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_1",
        model: { id: "deepseek-v4", providerID: "opencode-go" },
        cost: 0,
        tokens: { input: 1_000_000, output: 1_000_000, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    await Bun.sleep(500)
    status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status
    expect(status.month.estimated).toBe(1)
    expect(status.month.cost).toBeCloseTo(1, 5)

    await recordUsage(join(dir, "events"), usageEntry())
    mock.queue.push({
      id: "evt_step_external_refresh",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_1",
        model: { id: "deepseek-v4", providerID: "opencode-go" },
        cost: 0.1,
        tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    await Bun.sleep(500)
    status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status
    expect(status.month.entries).toBe(4)
    expect(status.month.cost).toBeCloseTo(1.35, 10)

    quotaFirst = 100
    await Bun.sleep(1100)
    const switchInput: any = {
      sessionID: "ses_2",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: request(),
    }
    await mock.hooks["http.request"]!(switchInput)
    expect(switchInput.request.headers.get("authorization")).toBe("Bearer key_two_2222")

    failFirst = true
    quotaFirst = 50
    quotaSecond = 50
    await Bun.sleep(1100)
    const failInput: any = {
      sessionID: "ses_3",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: request(),
    }
    await mock.hooks["http.request"]!(failInput)
    failFirst = false
    const failResponse: any = { ...failInput, response: Response.json({ error: "quota" }, { status: 429 }) }
    await mock.hooks["http.response"]!(failResponse)
    expect(failResponse.response.status).toBe(200)
    expect(seenAuth.some((value) => value.includes("key_one"))).toBe(true)

    await Bun.sleep(150)
    const accountState = JSON.parse(await readFile(join(dir, "accounts.json"), "utf8"))
    expect(accountState.activeID).toBe("cred_1")
    status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status
    expect(status.switches.length).toBeGreaterThan(0)
    expect(status.activeID).toBe("cred_1")

    quotaFirst = 100
    quotaSecond = 100
    await Bun.sleep(1100)
    const exhaustedInput: any = {
      sessionID: "ses_4",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: request(),
    }
    await mock.hooks["http.request"]!(exhaustedInput)
    const exhaustedResponse: any = {
      ...exhaustedInput,
      response: Response.json({ error: "quota" }, { status: 429 }),
    }
    await mock.hooks["http.response"]!(exhaustedResponse)
    expect(exhaustedResponse.response.status).toBe(429)
    const body = await exhaustedResponse.response.json()
    expect(body.error.type).toBe("go_pool_exhausted")

    mock.queue.close()
    await cleanupPlugin()
    server.stop(true)
  }, 10000)

  test("records exact usage from the response body", async () => {
    const dir = await tempDir("server-raw")
    dirs.push(dir)
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/usage") {
          return Response.json({
            usage: {
              rolling: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
              weekly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 172_800_000).toISOString() },
              monthly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 2_592_000_000).toISOString() },
            },
          })
        }
        return Response.json({ id: "chatcmpl", choices: [] })
      },
    })
    const mock = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${server.port}/usage`,
      upstream: `http://127.0.0.1:${server.port}`,
      requestTimeoutMs: 2000,
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await Bun.sleep(100)

    const input: any = {
      sessionID: "ses_raw",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer old", "content-type": "application/json" },
        body: JSON.stringify({ stream: true, messages: [] }),
      }),
    }
    await mock.hooks["http.request"]!(input)
    await mock.hooks["http.response"]!({
      ...input,
      response: Response.json({
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 300,
          cost: 0,
          opencode: {
            billing_source: "go",
            list_cost: 0.00412,
            allowance: 0.003,
            tokens: { input: 1200, output: 300, reasoning: 120, cache_read: 8000, cache_write_5m: 0 },
          },
        },
      }),
    })

    mock.queue.push({
      id: "evt_raw_1",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_raw",
        model: { id: "deepseek-v4", providerID: "opencode-go" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    await Bun.sleep(500)

    const status = JSON.parse(await readFile(join(dir, "status.json"), "utf8")) as Status
    expect(status.month.cost).toBe(0.00412)
    expect(status.month.listCost).toBe(0.00412)
    expect(status.month.allowance).toBe(0.003)
    expect(status.month.charged).toBe(0)
    expect(status.month.billing.go).toBe(1)
    expect(status.month.tokens).toEqual({ input: 1200, output: 180, reasoning: 120, cacheRead: 8000, cacheWrite: 0 })
    expect(status.month.estimated).toBe(0)

    const files = await readdir(join(dir, "events"))
    const stored = JSON.parse(await readFile(join(dir, "events", files[0]!), "utf8"))
    expect(stored.listCost).toBe(0.00412)
    expect(stored.allowance).toBe(0.003)
    expect(stored.charged).toBe(0)
    expect(stored.billingSource).toBe("go")
    expect(stored.metering).toBe("response")
    expect(stored.modelName).toBe("DeepSeek V4.1 Flash 1017")

    mock.queue.close()
    await cleanupPlugin()
    server.stop(true)
  })

  test("captures usage from the account that served a retry", async () => {
    const dir = await tempDir("server-retry-raw")
    dirs.push(dir)
    const server = Bun.serve({
      port: 0,
      async fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/usage") {
          return Response.json({
            usage: {
              rolling: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
              weekly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 172_800_000).toISOString() },
              monthly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 2_592_000_000).toISOString() },
            },
          })
        }
        const authorization = request.headers.get("authorization") ?? ""
        if (authorization.includes("key_one")) {
          return Response.json({ error: { message: "quota" } }, { status: 429 })
        }
        return Response.json({
          choices: [],
          usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.02, allowance: 0.015, tokens: { input: 5, output: 1 } } },
        })
      },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${server.port}/usage`,
      upstream: `http://127.0.0.1:${server.port}`,
      requestTimeoutMs: 2000,
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await Bun.sleep(100)
    const input: any = {
      sessionID: "ses_retry",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer old", "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [] }),
      }),
    }
    await mock.hooks["http.request"]!(input)
    const hit: any = { ...input, response: Response.json({ error: "quota" }, { status: 429 }) }
    await mock.hooks["http.response"]!(hit)
    expect(hit.response.status).toBe(200)

    mock.queue.push({
      id: "evt_retry_raw",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_retry",
        model: { id: "deepseek-v4", providerID: "opencode-go" },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    })
    await Bun.sleep(500)

    const entries = await readdir(join(dir, "events"))
    const stored = JSON.parse(await readFile(join(dir, "events", entries[0]!), "utf8"))
    expect(stored.accountID).toBe("cred_2")
    expect(stored.accountLabel).toBe("Account 2")
    expect(stored.listCost).toBe(0.02)
    expect(stored.allowance).toBe(0.015)
    expect(stored.metering).toBe("response")

    mock.queue.close()
    await cleanupPlugin()
    server.stop(true)
  })

  test("attributes a step when hooks and events run in different plugin instances", async () => {
    const dir = await tempDir("server-shared")
    dirs.push(dir)
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const url = new URL(request.url)
        if (url.pathname === "/usage") {
          return Response.json({
            usage: {
              rolling: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
              weekly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 172_800_000).toISOString() },
              monthly: { status: "ok", percent: 0, resetsAt: new Date(Date.now() + 2_592_000_000).toISOString() },
            },
          })
        }
        return Response.json({
          choices: [],
          usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.007, tokens: { input: 4, output: 2 } } },
        })
      },
    })
    const options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${server.port}/usage`,
      upstream: `http://127.0.0.1:${server.port}`,
      requestTimeoutMs: 2000,
    }
    const mockA = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
    const mockB = mockContext([{ id: "cred_1", label: "Account 1", key: "key_one_1111" }])
    mockA.context.options = options
    mockB.context.options = options

    const cleanupA = await (plugin as any).setup(mockA.context)
    const cleanupB = await (plugin as any).setup(mockB.context)
    await Bun.sleep(100)

    const input: any = {
      sessionID: "ses_shared",
      agent: "build",
      model: { id: "deepseek-v4", providerID: "opencode-go" },
      kind: "primary",
      request: new Request("https://opencode.ai/inference/go/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: "Bearer old", "content-type": "application/json" },
        body: JSON.stringify({ stream: false, messages: [] }),
      }),
    }
    await mockA.hooks["http.request"]!(input)
    await mockB.hooks["http.response"]!({
      ...input,
      response: Response.json({
        choices: [],
        usage: { cost: 0, opencode: { billing_source: "go", list_cost: 0.01, allowance: 0.007, tokens: { input: 4, output: 2 } } },
      }),
    })

    const stepEvent = {
      id: "evt_shared",
      created: Date.now(),
      type: "session.step.ended",
      data: {
        sessionID: "ses_shared",
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
    }
    mockA.queue.push(stepEvent)
    mockB.queue.push(stepEvent)
    await Bun.sleep(1000)

    const entries = await readdir(join(dir, "events"))
    const stored = JSON.parse(await readFile(join(dir, "events", entries[0]!), "utf8"))
    expect(stored.accountID).toBe("cred_1")
    expect(stored.accountLabel).toBe("Account 1")
    expect(stored.model).toBe("deepseek-v4")
    expect(stored.listCost).toBe(0.01)

    mockA.queue.close()
    mockB.queue.close()
    await cleanupA()
    await cleanupB()
    server.stop(true)
  })
})

describe("earliest-reset integration", () => {
  test("sticky status omits rotation and never probes standby accounts", async () => {
    for (const strategy of [undefined, "sticky"] as Array<"sticky" | undefined>) {
      const dir = await tempDir("server-sticky")
      dirs.push(dir)
      const t0 = Date.now()
      const stub = stubServer({
        usage: (key) => ({
          percent: 10,
          resetAt: t0 + (key === "key_one_1111" ? 10 : 20) * DAY,
        }),
      })
      const mock = mockContext([
        { id: "cred_1", label: "Account 1", key: "key_one_1111" },
        { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      ])
      mock.context.options = {
        dataDir: dir,
        owner: "alice",
        dashboard: false,
        refreshSeconds: 60,
        usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
        upstream: `http://127.0.0.1:${stub.server.port}`,
        requestTimeoutMs: 2000,
        ...(strategy ? { strategy } : {}),
      }

      const cleanupPlugin = await (plugin as any).setup(mock.context)
      await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
      await Bun.sleep(100)

      const before = stub.counts()
      const startedAt = Date.now()
      const input = requestInput(`ses_sticky_${strategy ?? "absent"}`)
      await mock.hooks["http.request"]!(input)
      expect(input.request.headers.get("authorization")).toBe("Bearer key_one_1111")

      const status = await statusCall(mock)
      expect("rotation" in status).toBe(false)
      expect(status.activeID).toBe("cred_1")
      expect(status.generatedAt).toBeGreaterThanOrEqual(startedAt)
      expect(stub.counts()).toEqual(before)
      expect((await readJsonFile<{ activeID?: string }>(join(dir, "accounts.json")))?.activeID).toBe("cred_1")
      expect((await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []).toEqual([])

      mock.queue.close()
      await cleanupPlugin()
      stub.server.stop(true)
    }
  }, 15000)

  test("serializes overlapping selections so the second reads committed rotation memory", async () => {
    const dir = await tempDir("server-queue")
    dirs.push(dir)
    const t0 = Date.now()
    const stub = stubServer({
      usage: (key) =>
        key === "key_three_3333"
          ? undefined
          : { percent: 10, resetAt: t0 + (key === "key_one_1111" ? 10 : 20) * DAY },
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2", "cred_3"])
    await Bun.sleep(100)

    const before = stub.counts()
    const accountsBefore = await readFile(join(dir, "accounts.json"), "utf8")
    const first = requestInput("ses_queue_1")
    const second = requestInput("ses_queue_2")
    await Promise.all([mock.hooks["http.request"]!(first), mock.hooks["http.request"]!(second)])

    expect(first.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    expect(second.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    const after = stub.counts()
    // Startup just attempted the errored standby, so even the cold selection does not refetch it.
    expect((after.key_three_3333 ?? 0) - (before.key_three_3333 ?? 0)).toBe(0)
    expect((after.key_one_1111 ?? 0) - (before.key_one_1111 ?? 0)).toBe(0)
    expect((after.key_two_2222 ?? 0) - (before.key_two_2222 ?? 0)).toBe(0)
    expect(await readFile(join(dir, "accounts.json"), "utf8")).toBe(accountsBefore)
    expect((await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []).toEqual([])

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("probes at most MAX_TRANSITION_PROBES on a non-excluded transition", async () => {
    const dir = await tempDir("server-budget")
    dirs.push(dir)
    const t0 = Date.now()
    const replies: Record<string, StubReply> = {
      key_one_1111: { percent: 10, resetAt: t0 + 10 * DAY },
      key_two_2222: { percent: 10, resetAt: t0 + 20 * DAY },
      key_three_3333: { percent: 10, resetAt: t0 + 5 * DAY },
      key_four_4444: { percent: 10, resetAt: t0 + 15 * DAY },
    }
    const stub = stubServer({
      usage: (key) => replies[key],
      inference: () => new Response("quota", { status: 429, headers: { "retry-after": "7200" } }),
    })
    const connections = [
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ]
    const mock = mockContext(connections)
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])

    // Cool both accounts (long retry-after) so the next selection is a real transition instead of a retry.
    const first = requestInput("ses_budget_first")
    await mock.hooks["http.request"]!(first)
    expect(first.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    await mock.hooks["http.response"]!({
      ...first,
      response: new Response("quota", { status: 429, headers: { "retry-after": "7200" } }),
    })
    expect((await readJsonFile<{ activeID?: string }>(join(dir, "accounts.json")))?.activeID).toBe("cred_2")

    // Grow the pool after the failure: the new accounts carry the stale snapshots that qualify for probes.
    connections.push(
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
      { id: "cred_4", label: "Account 4", key: "key_four_4444" },
    )
    mock.queue.push({ id: "evt_budget_discovery", created: Date.now(), type: "credential.updated", data: {} })
    await waitForAccountCount(mock, 4)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2", "cred_3", "cred_4"])
    await Bun.sleep(100)

    const restore = shiftClock(16 * MINUTE)
    try {
      const before = stub.counts()
      const second = requestInput("ses_budget_second")
      await mock.hooks["http.request"]!(second)
      expect(second.request.headers.get("authorization")).toBe("Bearer key_three_3333")
      const after = stub.counts()
      expect((after.key_three_3333 ?? 0) - (before.key_three_3333 ?? 0)).toBe(1)
      expect((after.key_four_4444 ?? 0) - (before.key_four_4444 ?? 0)).toBe(1)
      expect((after.key_one_1111 ?? 0) - (before.key_one_1111 ?? 0)).toBe(0)
      expect((after.key_two_2222 ?? 0) - (before.key_two_2222 ?? 0)).toBe(0)
      const switches = (await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []
      expect(switches.at(-1)).toMatchObject({ to: "Account 3", reason: "quota" })

      const status = await statusCall(mock)
      expect(status.rotation?.strategy).toBe("earliest-reset")
      expect(status.rotation?.asOf).toBe(status.generatedAt)
      expect(
        status.rotation?.accounts.map(({ id, position, source }) => ({ id, position, source })),
      ).toEqual([
        { id: "cred_3", position: 0, source: "quota" },
        { id: "cred_4", position: 1, source: "quota" },
        { id: "cred_1", position: 2, source: "stale" },
        { id: "cred_2", position: 3, source: "stale" },
      ])
    } finally {
      restore()
    }

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("a due transition forces a probe even when refreshSeconds exceeds the stale guard", async () => {
    const dir = await tempDir("server-throttle")
    dirs.push(dir)
    const t0 = Date.now()
    const replies: Record<string, StubReply> = {
      key_one_1111: { percent: 60, resetAt: t0 + 5 * DAY },
      key_two_2222: { body: elapsedRollingBody(20, t0 + 10 * DAY, t0 - MINUTE) },
    }
    const stub = stubServer({ usage: (key) => replies[key] })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 1200,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
    await Bun.sleep(100)

    const first = requestInput("ses_throttle_first")
    await mock.hooks["http.request"]!(first)
    expect(first.request.headers.get("authorization")).toBe("Bearer key_one_1111")

    // Fresh percent drop on the active; a refresh updates the cache while the throttle still calls it fresh.
    replies.key_one_1111 = { percent: 40, resetAt: t0 + 5 * DAY }
    await mock.rpcHandlers.refresh!({}, { signal: new AbortController().signal })
    const restore = shiftClock(MINUTE + 1000)
    try {
      const before = stub.counts()
      const second = requestInput("ses_throttle_second")
      await mock.hooks["http.request"]!(second)
      expect(second.request.headers.get("authorization")).toBe("Bearer key_one_1111")
      const after = stub.counts()
      // B is fresh under refreshSeconds 1200 but past the shorter forced-probe gate.
      expect((after.key_two_2222 ?? 0) - (before.key_two_2222 ?? 0)).toBe(1)
      expect((after.key_one_1111 ?? 0) - (before.key_one_1111 ?? 0)).toBe(0)
    } finally {
      restore()
    }

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("a retry with a non-empty exclude performs no forced probes", async () => {
    const dir = await tempDir("server-exclude")
    dirs.push(dir)
    const t0 = Date.now()
    const stub = stubServer({
      usage: (key) => ({
        percent: 10,
        resetAt: t0 + (key === "key_one_1111" ? 10 : 20) * DAY,
      }),
      inference: (key) => {
        if (key === "key_two_2222") recordAtRetry()
        if (key === "key_one_1111") return new Response("quota", { status: 429 })
        return Response.json({ ok: true })
      },
    })
    let atRetry: Record<string, number> | undefined
    let recordAtRetry = () => {}
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
    await Bun.sleep(100)

    const before = stub.counts()
    recordAtRetry = () => {
      atRetry = stub.counts()
    }
    const input = requestInput("ses_exclude")
    await mock.hooks["http.request"]!(input)
    expect(input.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    const response: any = { ...input, response: new Response("quota", { status: 429 }) }
    await mock.hooks["http.response"]!(response)
    expect(response.response.status).toBe(200)

    // The retry selection must not force standby quota calls; only markFailure refreshes the failed account.
    expect(atRetry).toBeDefined()
    expect((atRetry!.key_one_1111 ?? 0) - (before.key_one_1111 ?? 0)).toBe(1)
    expect((atRetry!.key_two_2222 ?? 0) - (before.key_two_2222 ?? 0)).toBe(0)
    const switches = (await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []
    expect(switches.at(-1)).toMatchObject({ from: "Account 1", to: "Account 2", reason: "fallback" })

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("a stale earlier-deadline account waits until the active becomes ineligible", async () => {
    const dir = await tempDir("server-stale")
    dirs.push(dir)
    const t0 = Date.now()
    const replies: Record<string, StubReply> = {
      key_one_1111: { percent: 10, resetAt: t0 + 10 * DAY },
      key_two_2222: { percent: 10, resetAt: t0 + 20 * DAY },
    }
    const stub = stubServer({ usage: (key) => replies[key] })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 1,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
    await Bun.sleep(100)

    const first = requestInput("ses_stale_first")
    await mock.hooks["http.request"]!(first)
    expect(first.request.headers.get("authorization")).toBe("Bearer key_one_1111")

    // Give the standby an earlier monthly deadline, then age every snapshot past the 15 minute guard.
    replies.key_two_2222 = { percent: 10, resetAt: t0 + 5 * DAY }
    await mock.rpcHandlers.refresh!({}, { signal: new AbortController().signal })
    const restore = shiftClock(16 * MINUTE)
    try {
      const beforeHold = stub.counts()
      const second = requestInput("ses_stale_hold")
      await mock.hooks["http.request"]!(second)
      expect(second.request.headers.get("authorization")).toBe("Bearer key_one_1111")
      const afterHold = stub.counts()
      // The normal throttled active refresh runs; the stale standby is not probed and cannot preempt.
      expect((afterHold.key_one_1111 ?? 0) - (beforeHold.key_one_1111 ?? 0)).toBe(1)
      expect((afterHold.key_two_2222 ?? 0) - (beforeHold.key_two_2222 ?? 0)).toBe(0)
      expect((await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []).toEqual([])

      replies.key_one_1111 = { percent: 100, resetAt: t0 + 10 * DAY }
      await Bun.sleep(1100)
      const beforeProbe = stub.counts()
      const third = requestInput("ses_stale_probe")
      await mock.hooks["http.request"]!(third)
      expect(third.request.headers.get("authorization")).toBe("Bearer key_two_2222")
      const afterProbe = stub.counts()
      expect((afterProbe.key_one_1111 ?? 0) - (beforeProbe.key_one_1111 ?? 0)).toBe(1)
      expect((afterProbe.key_two_2222 ?? 0) - (beforeProbe.key_two_2222 ?? 0)).toBe(1)
      const switches = (await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []
      expect(switches.at(-1)).toMatchObject({ to: "Account 2", reason: "quota" })
    } finally {
      restore()
    }

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("an exhausted pool keeps fallback dispatch and the synthetic 429", async () => {
    const dir = await tempDir("server-exhausted")
    dirs.push(dir)
    const t0 = Date.now()
    const stub = stubServer({
      usage: (key) => ({
        percent: 100,
        resetAt: t0 + (key === "key_one_1111" ? 5 : 10) * DAY,
      }),
      inference: () => Response.json({ error: { message: "quota" } }, { status: 429 }),
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
    ])
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
    await Bun.sleep(100)

    const input = requestInput("ses_exhausted")
    await mock.hooks["http.request"]!(input)
    expect(input.request.headers.get("authorization")).toBe("Bearer key_one_1111")

    const response: any = { ...input, response: Response.json({ error: "quota" }, { status: 429 }) }
    await mock.hooks["http.response"]!(response)
    expect(response.response.status).toBe(429)
    const body = await response.response.json()
    expect(body.error.type).toBe("go_pool_exhausted")
    expect(body.error.message).toContain("All 1 OpenCode Go account(s) are exhausted")

    const status = await statusCall(mock)
    expect(status.lastError).toBe("all OpenCode Go accounts are exhausted")
    expect(status.activeID).toBe("cred_1")
    expect(status.switches).toEqual([])
    expect((await readJsonFile<{ activeID?: string }>(join(dir, "accounts.json")))?.activeID).toBe("cred_1")

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)

  test("cold start retains the persisted active without a rank switch and converges later", async () => {
    const dir = await tempDir("server-cold")
    dirs.push(dir)
    const t0 = Date.now()
    let release = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const stub = stubServer({
      usage: (key) =>
        key === "key_three_3333" ? { gate, percent: 10, resetAt: t0 + 5 * DAY } : undefined,
    })
    const mock = mockContext([
      { id: "cred_1", label: "Account 1", key: "key_one_1111" },
      { id: "cred_2", label: "Account 2", key: "key_two_2222" },
      { id: "cred_3", label: "Account 3", key: "key_three_3333" },
    ])
    await writeFile(
      join(dir, "accounts.json"),
      JSON.stringify(
        { version: 1, order: ["cred_1", "cred_2", "cred_3"], disabled: [], activeID: "cred_1", updatedAt: t0 },
        null,
        2,
      ) + "\n",
    )
    mock.context.options = {
      dataDir: dir,
      owner: "alice",
      dashboard: false,
      refreshSeconds: 60,
      usageURL: `http://127.0.0.1:${stub.server.port}/usage`,
      upstream: `http://127.0.0.1:${stub.server.port}`,
      requestTimeoutMs: 2000,
      strategy: "earliest-reset",
    }

    const cleanupPlugin = await (plugin as any).setup(mock.context)
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2"])
    expect((await statusCall(mock)).accounts.find((account) => account.id === "cred_3")?.quota).toBeNull()
    const accountsBefore = await readFile(join(dir, "accounts.json"), "utf8")

    // No monthly data yet: both bounded probes fail, so the eligible incumbent is retained provisionally.
    const first = requestInput("ses_cold_hold")
    await mock.hooks["http.request"]!(first)
    expect(first.request.headers.get("authorization")).toBe("Bearer key_one_1111")
    expect(await readFile(join(dir, "accounts.json"), "utf8")).toBe(accountsBefore)
    expect((await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []).toEqual([])
    const held = await statusCall(mock)
    expect(held.activeID).toBe("cred_1")
    expect(held.switches).toEqual([])

    // Release the pending real deadline: the next cold selection ranks it and writes exactly one switch.
    release()
    await waitForQuotaSnapshots(mock, ["cred_1", "cred_2", "cred_3"])
    await Bun.sleep(100)
    const second = requestInput("ses_cold_converge")
    await mock.hooks["http.request"]!(second)
    expect(second.request.headers.get("authorization")).toBe("Bearer key_three_3333")
    const switches = (await readJsonFile<SwitchEntry[]>(join(dir, "switches.json"))) ?? []
    expect(switches).toHaveLength(1)
    expect(switches[0]).toMatchObject({ from: "Account 1", to: "Account 3", reason: "rank" })
    expect((await readJsonFile<{ activeID?: string }>(join(dir, "accounts.json")))?.activeID).toBe("cred_3")

    mock.queue.close()
    await cleanupPlugin()
    stub.server.stop(true)
  }, 15000)
})

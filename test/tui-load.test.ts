import { describe, expect, test } from "bun:test"
import { acceptStatus, statusReady } from "../src/status-guard"
import { LoadStatusAborted, loadStatus } from "../src/tui-load"
import type { Status } from "../src/types"
import { aggregate } from "./helpers"

function status(overrides: Partial<Status> = {}): Status {
  return {
    version: 1,
    generatedAt: 0,
    dataDir: "/tmp/opencode",
    owner: "owner",
    machineID: "machine",
    activeID: null,
    accounts: [],
    today: aggregate(),
    month: aggregate(),
    switches: [],
    ...overrides,
  }
}

const noSleep = (delays: number[]) => async (ms: number) => {
  delays.push(ms)
}

describe("loadStatus", () => {
  test("retries until the fetch resolves", async () => {
    const delays: number[] = []
    let calls = 0
    const expected = status({ owner: "ready" })
    const result = await loadStatus(
      async () => {
        calls += 1
        if (calls < 3) throw new Error("rpc not registered")
        return expected
      },
      { sleep: noSleep(delays) },
    )

    expect(result).toBe(expected)
    expect(calls).toBe(3)
    expect(delays).toEqual([200, 400])
  })

  test("rejects after attempts are exhausted", async () => {
    const delays: number[] = []
    let calls = 0
    const failure = new Error("server unavailable")

    await expect(
      loadStatus(
        async () => {
          calls += 1
          throw failure
        },
        { attempts: 3, sleep: noSleep(delays) },
      ),
    ).rejects.toThrow("server unavailable")

    expect(calls).toBe(3)
    expect(delays).toEqual([200, 400])
  })

  test("caps the backoff delay", async () => {
    const delays: number[] = []
    await expect(
      loadStatus(async () => {
        throw new Error("nope")
      }, { attempts: 6, baseDelayMs: 100, maxDelayMs: 250, sleep: noSleep(delays) }),
    ).rejects.toThrow("nope")

    expect(delays).toEqual([100, 200, 250, 250, 250])
  })

  test("stops during backoff when disposed", async () => {
    let disposed = false
    let calls = 0
    const delays: number[] = []

    await expect(
      loadStatus(
        async () => {
          calls += 1
          throw new Error("not ready")
        },
        {
          disposed: () => disposed,
          sleep: async (ms: number) => {
            delays.push(ms)
            disposed = true
          },
        },
      ),
    ).rejects.toBeInstanceOf(LoadStatusAborted)

    expect(calls).toBe(1)
    expect(delays).toEqual([200])
  })

  test("aborting mid-flight rejects promptly without another call", async () => {
    const controller = new AbortController()
    let calls = 0
    const pending = new Promise<Status>(() => {})
    const started = Date.now()
    const run = loadStatus(
      () => {
        calls += 1
        return pending
      },
      { signal: controller.signal, timeoutMs: 60_000 },
    )

    controller.abort()
    await expect(run).rejects.toBeInstanceOf(LoadStatusAborted)
    expect(Date.now() - started).toBeLessThan(1_000)
    expect(calls).toBe(1)
  })

  test("times out a pending fetch and retries", async () => {
    let calls = 0
    const expected = status({ owner: "late" })
    const result = await loadStatus(
      () => {
        calls += 1
        if (calls === 1) return new Promise<Status>(() => {})
        return Promise.resolve(expected)
      },
      { attempts: 2, timeoutMs: 5, sleep: noSleep([]) },
    )

    expect(result).toBe(expected)
    expect(calls).toBe(2)
  })

  test("treats an empty response as a failed attempt", async () => {
    let calls = 0
    const expected = status()
    const result = await loadStatus(
      async () => {
        calls += 1
        return (calls === 1 ? undefined : expected) as Status
      },
      { sleep: noSleep([]) },
    )

    expect(result).toBe(expected)
    expect(calls).toBe(2)
  })

  test("retries unready snapshots until accounts appear", async () => {
    const delays: number[] = []
    let calls = 0
    const empty = status()
    const populated = status({ accounts: [{ id: "a", label: "Account A" } as Status["accounts"][number]] })
    const result = await loadStatus(
      async () => {
        calls += 1
        return calls === 1 ? empty : populated
      },
      { ready: statusReady, sleep: noSleep(delays) },
    )

    expect(result).toBe(populated)
    expect(calls).toBe(2)
    expect(delays).toEqual([200])
  })

  test("waits for explicit readiness even when accounts are already present", async () => {
    const delays: number[] = []
    const partial = status({ ready: false, accounts: [{ id: "a", disabled: true } as Status["accounts"][number]] })
    const complete = { ...partial, ready: true }
    let calls = 0
    const result = await loadStatus(async () => (++calls === 1 ? partial : complete), {
      ready: statusReady,
      sleep: noSleep(delays),
    })
    expect(result).toBe(complete)
    expect(calls).toBe(2)
    expect(delays).toEqual([200])
  })

  test("accepts a ready zero-account pool without retrying", async () => {
    const delays: number[] = []
    const empty = status({ ready: true })
    let calls = 0
    const result = await loadStatus(async () => {
      calls += 1
      return empty
    }, { ready: statusReady, sleep: noSleep(delays) })
    expect(result).toBe(empty)
    expect(calls).toBe(1)
    expect(delays).toEqual([])
  })

  test("returns the last unready snapshot once attempts are exhausted", async () => {
    const delays: number[] = []
    const snapshots = [status({ owner: "first" }), status({ owner: "second" }), status({ owner: "third" })]
    let calls = 0
    const result = await loadStatus(
      async () => snapshots[calls++]!,
      { attempts: 3, ready: (snapshot) => snapshot.accounts.length > 0, sleep: noSleep(delays) },
    )

    expect(result).toBe(snapshots[2]!)
    expect(calls).toBe(3)
    expect(delays).toEqual([200, 400])
  })

  test("prefers a partial snapshot over an error when retries end", async () => {
    let calls = 0
    const empty = status()
    const result = await loadStatus(
      async () => {
        calls += 1
        if (calls === 1) return empty
        throw new Error("server went away")
      },
      { attempts: 2, ready: (snapshot) => snapshot.accounts.length > 0, sleep: noSleep([]) },
    )

    expect(result).toBe(empty)
    expect(calls).toBe(2)
  })

  test("with no readiness predicate the first valid status wins", async () => {
    let calls = 0
    const empty = status()
    const result = await loadStatus(
      async () => {
        calls += 1
        return empty
      },
      { sleep: noSleep([]) },
    )

    expect(result).toBe(empty)
    expect(calls).toBe(1)
  })
})

test("late GUI load cannot overwrite a higher refresh revision", async () => {
  const older = status({ ready: false, epoch: 10, revision: 4 })
  const newer = status({ ready: true, epoch: 10, revision: 5 })
  let current: Status | undefined
  let resolveLoad!: (value: Status) => void
  const load = new Promise<Status>((resolve) => {
    resolveLoad = resolve
  }).then((value) => {
    current = acceptStatus(current, value)
  })
  current = acceptStatus(current, newer)
  resolveLoad(older)
  await load
  expect(current).toBe(newer)
})

test("GUI status adopts a newer server epoch even when its revision resets", () => {
  const oldServer = status({ epoch: 10, revision: 100 })
  const newServer = status({ epoch: 11, revision: 1 })
  expect(acceptStatus(oldServer, newServer)).toBe(newServer)
  expect(acceptStatus(newServer, oldServer)).toBe(newServer)
})

test("GUI status accepts increasing revisions within the same epoch", () => {
  const earlier = status({ epoch: 10, revision: 1 })
  const later = status({ epoch: 10, revision: 2 })
  expect(acceptStatus(earlier, later)).toBe(later)
})

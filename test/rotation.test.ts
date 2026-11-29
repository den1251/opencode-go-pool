import { describe, expect, test } from "bun:test"
import type { Account, AccountState, CooldownCache, QuotaCache, QuotaSnapshot, QuotaWindow } from "../src/types"
import {
  ageValid,
  MAX_TRANSITION_PROBES,
  probeStale,
  rankCandidates,
  rankFresh,
  rankKey,
  selectEarliestReset,
  toRotationView,
  type RotationInput,
  type RotationMemory,
} from "../src/rotation"
import { account } from "./helpers"

const NOW = 1_700_000_000_000
const MINUTE = 60_000
const STALE = 15 * MINUTE
const DAY = 86_400_000

function acct(id: string): Account {
  return account({ id, label: id.toUpperCase(), token: `oc_sk_${id}_1234`, keyHint: `...${id}` })
}

const A = acct("a")
const B = acct("b")
const C = acct("c")
const D = acct("d")
const E = acct("e")
const F = acct("f")

function win(percent: number, resetsAt: number | null, limited = percent >= 100): QuotaWindow {
  return { percent, limited, status: limited ? "rate-limited" : "ok", resetsAt }
}

function snap(fetchedAt: number, monthly?: QuotaWindow, extra: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return { fetchedAt, ...(monthly ? { monthly } : {}), ...extra }
}

function memory(overrides: Partial<RotationMemory> = {}): RotationMemory {
  return { id: "a", monthlyResetAt: null, handledResetThrough: null, monthlyByID: new Map(), ...overrides }
}

function context(options: {
  quotas: Record<string, QuotaSnapshot>
  memory: RotationMemory | undefined
  accounts?: Account[]
  order?: string[]
  activeID?: string
  disabled?: string[]
  cooldowns?: Record<string, number>
  exclude?: ReadonlySet<string>
  ensureQuota?: RotationInput["ensureQuota"]
  probeQuota?: RotationInput["probeQuota"]
  threshold?: number
  now?: number
}): RotationInput {
  const accounts = options.accounts ?? [A, B, C]
  const state: AccountState = {
    version: 1,
    order: options.order ?? accounts.map((item) => item.id),
    disabled: options.disabled ?? [],
    ...(options.activeID ? { activeID: options.activeID } : {}),
    updatedAt: 0,
  }
  const quotas: QuotaCache = { version: 1, accounts: options.quotas }
  const cooldowns: CooldownCache = { version: 1, accounts: options.cooldowns ?? {} }
  return {
    accounts,
    state,
    quotas,
    cooldowns,
    threshold: options.threshold ?? 100,
    now: options.now ?? NOW,
    memory: options.memory,
    ...(options.exclude ? { exclude: options.exclude } : {}),
    ...(options.ensureQuota ? { ensureQuota: options.ensureQuota } : {}),
    ...(options.probeQuota ? { probeQuota: options.probeQuota } : {}),
  }
}

describe("rank predicates", () => {
  test("ageValid rejects future and non-finite ages", () => {
    expect(ageValid(NaN, NOW)).toBe(false)
    expect(ageValid(Number.POSITIVE_INFINITY, NOW)).toBe(false)
    expect(ageValid(NOW + 1, NOW)).toBe(false)
    expect(ageValid(NOW, NOW)).toBe(true)
    expect(rankKey(A, snap(NOW - 1000, win(10, NOW + DAY)), 0, NOW).source).toBe("quota")
    const future = snap(NOW + 1, win(10, NOW + DAY))
    expect(rankFresh(future, NOW)).toBe(false)
    expect(probeStale(future, NOW)).toBe(false)
  })

  test("rankFresh and probeStale meet at the 15 minute boundary", () => {
    expect(rankFresh(snap(NOW - STALE + 1, win(10, NOW + DAY)), NOW)).toBe(true)
    expect(probeStale(snap(NOW - STALE + 1, win(10, NOW + DAY)), NOW)).toBe(false)
    expect(rankFresh(snap(NOW - STALE, win(10, NOW + DAY)), NOW)).toBe(false)
    expect(probeStale(snap(NOW - STALE, win(10, NOW + DAY)), NOW)).toBe(true)
    expect(rankFresh(snap(NOW, undefined, { error: "usage request failed" }), NOW)).toBe(false)
  })

  test("rankKey classifies source and reports deadline and remaining", () => {
    const rows = [
      rankKey(A, undefined, 0, NOW),
      rankKey(B, snap(NOW, undefined, { error: "usage request failed" }), 1, NOW),
      rankKey(C, snap(NOW - STALE - 1, win(10, NOW + DAY)), 2, NOW),
      rankKey(A, snap(NOW - 1000, undefined), 3, NOW),
      rankKey(B, snap(NOW - 1000, win(10, null)), 4, NOW),
      rankKey(C, snap(NOW - 1000, win(10, NOW - 1)), 5, NOW),
      rankKey(A, snap(NOW - 1000, win(60, NOW + DAY)), 6, NOW),
    ]
    expect(rows.map((row) => row.source)).toEqual([
      "missing",
      "error",
      "stale",
      "missing",
      "missing",
      "reset-passed",
      "quota",
    ])
    expect(rows[2]?.monthlyResetAt).toBe(NOW + DAY)
    expect(rows[6]?.remaining).toBe(40)
    expect(rows[4]?.remaining).toBe(90)
  })
})

describe("rankCandidates", () => {
  test("orders by monthly reset, ignoring percent and short windows", () => {
    const input = context({
      memory: undefined,
      quotas: {
        a: snap(NOW - 1000, win(1, NOW + 27 * DAY)),
        b: snap(NOW - 1000, win(99, NOW + 3 * DAY), { rolling: win(100, NOW + 2 * DAY, true) }),
        c: snap(NOW - 1000, win(50, NOW + 17 * DAY), { weekly: win(100, NOW + DAY, true) }),
      },
    })
    expect(rankCandidates(input, NOW).map((row) => row.account.id)).toEqual(["b", "c", "a"])
  })

  test("equal deadlines compare remaining then persisted order", () => {
    const input = context({
      memory: undefined,
      quotas: {
        a: snap(NOW - 1000, win(50, NOW + DAY)),
        b: snap(NOW - 1000, win(40, NOW + DAY)),
        c: snap(NOW - 1000, win(40, NOW + DAY)),
      },
    })
    expect(rankCandidates(input, NOW).map((row) => row.account.id)).toEqual(["b", "c", "a"])
  })

  test("places stale, error and missing rows after fresh ones in persisted order", () => {
    const input = context({
      memory: undefined,
      quotas: {
        a: snap(NOW - STALE, win(10, NOW + DAY)),
        b: snap(NOW, undefined, { error: "usage request failed" }),
        c: snap(NOW - 1000, win(80, NOW + 20 * DAY)),
      },
    })
    expect(rankCandidates(input, NOW).map((row) => row.account.id)).toEqual(["c", "a", "b"])
  })

  test("filters disabled and excluded rows and renumbers positions", () => {
    const quotas = {
      a: snap(NOW - 1000, win(10, NOW + 30 * DAY)),
      b: snap(NOW - 1000, win(10, NOW + DAY)),
      c: snap(NOW - 1000, win(10, NOW + 10 * DAY)),
    }
    const disabled = context({ memory: undefined, quotas, disabled: ["a"] })
    expect(rankCandidates(disabled, NOW).map((row) => row.account.id)).toEqual(["b", "c"])
    const excluded = context({ memory: undefined, quotas, exclude: new Set(["b"]) })
    expect(rankCandidates(excluded, NOW).map((row) => [row.account.id, row.position])).toEqual([
      ["c", 0],
      ["a", 1],
    ])
  })

  test("toRotationView strips account and snapshot fields", () => {
    const ranked = rankCandidates(
      context({ accounts: [A], memory: undefined, quotas: { a: snap(NOW - 1000, win(25, NOW + DAY)) } }),
      NOW,
    )
    expect(toRotationView(ranked, NOW)).toEqual({
      strategy: "earliest-reset",
      asOf: NOW,
      accounts: [{ id: "a", monthlyResetAt: NOW + DAY, remaining: 75, position: 0, source: "quota" }],
    })
  })
})

describe("selectEarliestReset", () => {
  test("keeps a usable incumbent even when a standby has an earlier deadline", async () => {
    const refreshed: string[] = []
    const result = await selectEarliestReset(
      context({
        memory: memory({ id: "a", monthlyResetAt: NOW + 30 * DAY }),
        activeID: "a",
        quotas: {
          a: snap(NOW - 1000, win(50, NOW + 30 * DAY)),
          b: snap(NOW - 1000, win(10, NOW + 3 * DAY), { rolling: win(0, NOW - MINUTE) }),
        },
        ensureQuota: async (value) => {
          refreshed.push(value.id)
          return undefined
        },
        probeQuota: async () => undefined,
      }),
    )
    expect(result.account?.id).toBe("a")
    expect(result.reason).toBe("active")
    expect(result.changed).toBe(false)
    expect(refreshed).toEqual(["a"])
    expect(result.memory?.id).toBe("a")
  })

  test("cold start ranks despite a persisted active", async () => {
    const refreshed: string[] = []
    const result = await selectEarliestReset(
      context({
        memory: undefined,
        activeID: "c",
        quotas: {
          a: snap(NOW - 1000, win(10, NOW + 3 * DAY)),
          b: snap(NOW - 1000, win(20, NOW + 17 * DAY)),
          c: snap(NOW - 1000, win(30, NOW + 27 * DAY)),
        },
        ensureQuota: async (value) => {
          refreshed.push(value.id)
          return undefined
        },
      }),
    )
    expect(result.account?.id).toBe("a")
    expect(result.reason).toBe("rank")
    expect(result.changed).toBe(true)
    expect(refreshed).toEqual([])
    expect(result.memory?.id).toBe("a")
  })

  test("cold start retains an eligible incumbent when every row is unknown, probing within budget", async () => {
    const probed: string[] = []
    const result = await selectEarliestReset(
      context({
        memory: undefined,
        activeID: "a",
        quotas: {},
        probeQuota: async (value) => {
          probed.push(value.id)
          return undefined
        },
      }),
    )
    expect(result.account?.id).toBe("a")
    expect(result.reason).toBe("active")
    expect(result.changed).toBe(false)
    expect(result.memory).toBeUndefined()
    expect(probed).toEqual(["a", "b"])
    expect(probed.length).toBe(MAX_TRANSITION_PROBES)
  })

  test("cold start falls back provisionally to a usable tier-1 row when the incumbent is ineligible", async () => {
    const probed: string[] = []
    const result = await selectEarliestReset(
      context({
        memory: undefined,
        activeID: "a",
        quotas: { a: snap(NOW - 1000, undefined, { rolling: win(100, null, true) }) },
        probeQuota: async (value) => {
          probed.push(value.id)
          return undefined
        },
      }),
    )
    expect(result.account?.id).toBe("b")
    expect(result.reason).toBe("quota")
    expect(result.changed).toBe(true)
    expect(result.memory).toBeUndefined()
    expect(probed).toEqual(["a", "b"])
  })

  test("an elapsed monthly deadline opens the gate and logs reset", async () => {
    const probed: string[] = []
    const result = await selectEarliestReset(
      context({
        memory: memory({ id: "a", monthlyResetAt: NOW - DAY }),
        activeID: "a",
        quotas: {
          a: snap(NOW - 1000, win(50, NOW - DAY)),
          b: snap(NOW - 1000, win(50, NOW + 3 * DAY)),
          c: snap(NOW - 1000, win(10, NOW + 17 * DAY)),
        },
        probeQuota: async (value) => {
          probed.push(value.id)
          return undefined
        },
      }),
    )
    expect(result.account?.id).toBe("b")
    expect(result.reason).toBe("reset")
    expect(result.changed).toBe(true)
    expect(probed).toEqual(["a"])
    expect(result.memory?.id).toBe("b")
    expect(result.memory?.handledResetThrough).toBeNull()
  })

  test("consumes reset evidence when the incumbent wins, so it cannot retrigger", async () => {
    const probed: string[] = []
    const input = context({
      memory: memory({ id: "a", monthlyResetAt: NOW - DAY }),
      activeID: "a",
      quotas: {
        a: snap(NOW - 1000, win(50, NOW - DAY)),
        b: snap(NOW - 1000, win(50, NOW + 3 * DAY)),
      },
      cooldowns: { b: NOW + MINUTE },
      probeQuota: async (value) => {
        probed.push(value.id)
        return undefined
      },
    })
    const first = await selectEarliestReset(input)
    expect(first.account?.id).toBe("a")
    expect(first.reason).toBe("active")
    expect(first.changed).toBe(false)
    expect(first.memory?.handledResetThrough).toBe(NOW - DAY)
    expect(probed).toEqual(["a"])

    const second = await selectEarliestReset({ ...input, memory: first.memory })
    expect(second.account?.id).toBe("a")
    expect(second.reason).toBe("active")
    expect(probed).toEqual(["a"])
  })

  test("memory deadline alone opens the gate after a restart; without memory the same state only cold-ranks", async () => {
    const quotas = {
      a: snap(NOW - 1000, win(50, NOW + 3 * DAY)),
      b: snap(NOW - 1000, win(50, NOW + DAY)),
    }
    const restarted = await selectEarliestReset(
      context({ memory: memory({ id: "a", monthlyResetAt: NOW - DAY }), activeID: "a", quotas }),
    )
    expect([restarted.account?.id, restarted.reason]).toEqual(["b", "reset"])
    expect(restarted.memory?.id).toBe("b")
    expect(restarted.memory?.monthlyResetAt).toBe(NOW + DAY)

    const cold = await selectEarliestReset(context({ memory: undefined, activeID: "a", quotas }))
    expect([cold.account?.id, cold.reason, cold.changed]).toEqual(["b", "rank", true])
  })

  test("prunes memory entries for IDs that are no longer discovered", async () => {
    const result = await selectEarliestReset(
      context({
        accounts: [A, B],
        memory: memory({
          id: "a",
          monthlyResetAt: NOW - DAY,
          monthlyByID: new Map([
            ["a", { percent: 50, fetchedAt: NOW - 1000 }],
            ["gone", { percent: 90, fetchedAt: NOW - 1000 }],
          ]),
        }),
        activeID: "a",
        quotas: {
          a: snap(NOW - 1000, win(50, NOW + 3 * DAY)),
          b: snap(NOW - 1000, win(50, NOW + DAY)),
        },
      }),
    )
    expect(result.memory?.id).toBe("b")
    expect([...(result.memory?.monthlyByID.keys() ?? [])].sort()).toEqual(["a", "b"])
  })

  test("tie stabiliser keeps the active for gaps of 0 and 0.5 pp but not 1 pp", async () => {
    async function run(winningPercent: number, activePercent: number) {
      return selectEarliestReset(
        context({
          memory: undefined,
          activeID: "a",
          order: ["b", "a", "c"],
          quotas: {
            a: snap(NOW - 1000, win(activePercent, NOW + DAY)),
            b: snap(NOW - 1000, win(winningPercent, NOW + DAY)),
          },
        }),
      )
    }
    const zero = await run(50, 50)
    expect([zero.account?.id, zero.reason, zero.changed]).toEqual(["a", "active", false])
    const half = await run(50.5, 51)
    expect([half.account?.id, half.reason, half.changed]).toEqual(["a", "active", false])
    const one = await run(51, 52)
    expect([one.account?.id, one.reason, one.changed]).toEqual(["b", "rank", true])
  })

  test("a fresh percent drop opens the gate even when the deadline moves forward and does not retrigger", async () => {
    const input = context({
      memory: memory({
        id: "a",
        monthlyResetAt: NOW + 20 * DAY,
        monthlyByID: new Map([["a", { percent: 60, fetchedAt: NOW - 1000 }]]),
      }),
      activeID: "a",
      quotas: {
        a: snap(NOW - 100, win(40, NOW + 30 * DAY)),
        b: snap(NOW - 100, win(50, NOW + 3 * DAY)),
        c: snap(NOW - 100, win(10, NOW + 10 * DAY)),
      },
    })
    const first = await selectEarliestReset(input)
    expect(first.account?.id).toBe("b")
    expect(first.reason).toBe("reset")
    expect(first.memory?.monthlyByID.get("a")).toEqual({ percent: 40, fetchedAt: NOW - 100 })

    const second = await selectEarliestReset({
      ...input,
      state: { ...input.state, activeID: "b" },
      memory: first.memory,
    })
    expect(second.account?.id).toBe("b")
    expect(second.reason).toBe("active")
  })

  test("ignores drops that are equal, upward, same-timestamp, stale or errord", async () => {
    const cases: Array<{ name: string; prior: { percent: number; fetchedAt: number }; current: QuotaSnapshot }> = [
      {
        name: "equal percent",
        prior: { percent: 60, fetchedAt: NOW - 1000 },
        current: snap(NOW - 100, win(60, NOW + 30 * DAY)),
      },
      {
        name: "increased percent",
        prior: { percent: 40, fetchedAt: NOW - 1000 },
        current: snap(NOW - 100, win(60, NOW + 30 * DAY)),
      },
      {
        name: "equal timestamp",
        prior: { percent: 60, fetchedAt: NOW - 100 },
        current: snap(NOW - 100, win(40, NOW + 30 * DAY)),
      },
      {
        name: "stale prior sample",
        prior: { percent: 60, fetchedAt: NOW - STALE },
        current: snap(NOW - 100, win(40, NOW + 30 * DAY)),
      },
      {
        name: "error snapshot",
        prior: { percent: 60, fetchedAt: NOW - 1000 },
        current: snap(NOW - 100, undefined, { error: "usage request failed" }),
      },
    ]
    for (const item of cases) {
      const result = await selectEarliestReset(
        context({
          memory: memory({
            id: "a",
            monthlyResetAt: NOW + 20 * DAY,
            monthlyByID: new Map([["a", item.prior]]),
          }),
          activeID: "a",
          quotas: {
            a: item.current,
            b: snap(NOW - 100, win(10, NOW + 3 * DAY)),
          },
        }),
      )
      expect([item.name, result.account?.id, result.reason]).toEqual([item.name, "a", "active"])
    }
  })

  test("keeps percent evidence isolated per account", async () => {
    const result = await selectEarliestReset(
      context({
        memory: memory({
          id: "a",
          monthlyResetAt: NOW + 20 * DAY,
          monthlyByID: new Map([
            ["a", { percent: 60, fetchedAt: NOW - 1000 }],
            ["b", { percent: 60, fetchedAt: NOW - 1000 }],
          ]),
        }),
        activeID: "a",
        quotas: {
          a: snap(NOW - 100, win(60, NOW + 30 * DAY)),
          b: snap(NOW - 100, win(10, NOW + 3 * DAY)),
        },
      }),
    )
    expect([result.account?.id, result.reason]).toEqual(["a", "active"])
  })

  test("keeps an excluded but still-discovered account's sample across a retry selection", async () => {
    const retry = await selectEarliestReset(
      context({
        memory: memory({
          id: "b",
          monthlyResetAt: NOW + 30 * DAY,
          monthlyByID: new Map([["b", { percent: 60, fetchedAt: NOW - 1000 }]]),
        }),
        activeID: "b",
        exclude: new Set(["b"]),
        quotas: {
          a: snap(NOW - 100, win(10, NOW + 3 * DAY)),
          b: snap(NOW - 100, win(40, NOW + 30 * DAY)),
        },
      }),
    )
    expect(retry.account?.id).toBe("a")
    expect(retry.reason).toBe("fallback")
    expect(retry.memory?.monthlyByID.get("b")).toEqual({ percent: 60, fetchedAt: NOW - 1000 })

    const next = await selectEarliestReset(
      context({
        memory: retry.memory,
        activeID: "b",
        quotas: {
          a: snap(NOW - 100, win(10, NOW + 3 * DAY)),
          b: snap(NOW - 100, win(40, NOW + 30 * DAY)),
        },
      }),
    )
    expect([next.account?.id, next.reason]).toEqual(["a", "reset"])
  })

  test("probes in tier-0 rank order then tier-1 persisted order, capped at two", async () => {
    const probed: string[] = []
    const result = await selectEarliestReset(
      context({
        accounts: [A, D, E, F],
        order: ["a", "d", "e", "f"],
        memory: memory({ id: "d", monthlyResetAt: NOW - DAY }),
        activeID: "d",
        quotas: {
          a: snap(NOW - 20 * MINUTE, win(50, NOW + 2 * DAY)),
          d: snap(NOW - 100, win(90, NOW - DAY)),
          e: snap(NOW - 100, win(10, NOW + 20 * DAY), { rolling: win(100, NOW - 10 * MINUTE, true) }),
          f: snap(NOW - 100, win(70, NOW + DAY)),
        },
        probeQuota: async (value) => {
          probed.push(value.id)
          return undefined
        },
      }),
    )
    expect(probed).toEqual(["e", "a"])
    expect(probed.length).toBe(MAX_TRANSITION_PROBES)
    expect(result.account?.id).toBe("f")
    expect(result.reason).toBe("reset")
  })

  test("never probes cooldown-blocked rows and disables probes when an exclusion is present", async () => {
    const probed: string[] = []
    const cooling = await selectEarliestReset(
      context({
        accounts: [B, C, D],
        order: ["b", "c", "d"],
        memory: memory({ id: "d", monthlyResetAt: NOW - DAY }),
        activeID: "d",
        disabled: ["b"],
        cooldowns: { c: NOW + MINUTE },
        quotas: {
          c: snap(NOW - 20 * MINUTE, win(50, NOW + 2 * DAY)),
          d: snap(NOW - 100, win(90, NOW - DAY)),
        },
        probeQuota: async (value) => {
          probed.push(value.id)
          return undefined
        },
      }),
    )
    expect(probed).not.toContain("c")
    expect(probed).not.toContain("b")
    expect(cooling.account?.id).toBe("d")

    const excluded: string[] = []
    await selectEarliestReset(
      context({
        memory: memory({ id: "a", monthlyResetAt: NOW - DAY }),
        activeID: "a",
        exclude: new Set(["b"]),
        quotas: {
          a: snap(NOW - 100, win(50, NOW - DAY)),
          c: snap(NOW - 20 * MINUTE, win(50, NOW + 2 * DAY)),
        },
        probeQuota: async (value) => {
          excluded.push(value.id)
          return undefined
        },
      }),
    )
    expect(excluded).toEqual([])
  })

  test("installs probe results, keeps 401 rows blocked and spends a slot on rejection", async () => {
    const installedInput = context({
      memory: undefined,
      activeID: "a",
      quotas: {},
      probeQuota: async (value) =>
        value.id === "a"
          ? snap(NOW, undefined, { error: "usage request failed" })
          : snap(NOW, undefined, { error: "key rejected (401)" }),
    })
    const installed = await selectEarliestReset(installedInput)
    expect(installedInput.quotas.accounts.a?.error).toBe("usage request failed")
    expect(installedInput.quotas.accounts.b?.error).toBe("key rejected (401)")
    expect(installed.account?.id).toBe("a")
    expect(installed.reason).toBe("active")
    expect(installed.memory).toBeUndefined()

    const attempts: string[] = []
    const rejected = await selectEarliestReset(
      context({
        memory: undefined,
        activeID: "a",
        quotas: {},
        probeQuota: async (value) => {
          attempts.push(value.id)
          throw new Error("timeout")
        },
      }),
    )
    expect(attempts).toEqual(["a", "b"])
    expect(rejected.account?.id).toBe("a")
    expect(rejected.reason).toBe("active")
  })

  test("a probe that errors does not erase a known monthly cap", async () => {
    const input = context({
      memory: memory({ id: "a", monthlyResetAt: NOW + 3 * DAY }),
      activeID: "a",
      quotas: {
        a: snap(NOW - 20 * MINUTE, win(100, NOW + 3 * DAY)),
        b: snap(NOW - 100, win(10, NOW + DAY)),
      },
      probeQuota: async (value) =>
        value.id === "a" ? snap(NOW, undefined, { error: "usage request failed: timeout" }) : undefined,
    })
    const result = await selectEarliestReset(input)
    expect(result.account?.id).toBe("b")
    expect(result.reason).toBe("quota")
    expect(input.quotas.accounts.a).toEqual(snap(NOW - 20 * MINUTE, win(100, NOW + 3 * DAY)))
  })

  test("a hard 401/403 probe error overrides the previous snapshot", async () => {
    const capped = context({
      memory: memory({ id: "a", monthlyResetAt: NOW + 3 * DAY }),
      activeID: "a",
      quotas: {
        a: snap(NOW - 20 * MINUTE, win(100, NOW + 3 * DAY)),
        b: snap(NOW - 100, win(10, NOW + DAY)),
      },
      probeQuota: async (value) =>
        value.id === "a" ? snap(NOW, undefined, { error: "key rejected (401)" }) : undefined,
    })
    const cappedResult = await selectEarliestReset(capped)
    expect(cappedResult.account?.id).toBe("b")
    expect(cappedResult.reason).toBe("quota")
    expect(capped.quotas.accounts.a?.error).toBe("key rejected (401)")

    const eligible = context({
      memory: memory({ id: "a", monthlyResetAt: NOW - DAY }),
      activeID: "a",
      quotas: { a: snap(NOW - 20 * MINUTE, win(10, NOW + 3 * DAY)) },
      probeQuota: async (value) =>
        value.id === "a" ? snap(NOW, undefined, { error: "no Go subscription (403)" }) : undefined,
    })
    const eligibleResult = await selectEarliestReset(eligible)
    expect(eligibleResult.account?.id).toBe("b")
    expect(eligibleResult.reason).toBe("quota")
    expect(eligible.quotas.accounts.a?.error).toBe("no Go subscription (403)")
  })

  test("a probe error on a row with no prior cap info stays tier-1 eligible", async () => {
    const input = context({
      memory: undefined,
      activeID: "a",
      quotas: {},
      probeQuota: async () => snap(NOW, undefined, { error: "usage request failed: timeout" }),
    })
    const result = await selectEarliestReset(input)
    expect(result.account?.id).toBe("a")
    expect(result.reason).toBe("active")
    expect(result.memory).toBeUndefined()
    expect(input.quotas.accounts.a?.error).toBe("usage request failed: timeout")
  })

  test("treats short windows as eligibility only and honours the configured threshold", async () => {
    const cases: Array<{ quota: QuotaSnapshot; threshold?: number }> = [
      { quota: snap(NOW - 1000, win(10, NOW + 30 * DAY), { weekly: win(100, NOW + 3 * DAY, true) }) },
      { quota: snap(NOW - 1000, win(100, null, true)) },
      { quota: snap(NOW - 1000, win(30, NOW + 30 * DAY)), threshold: 20 },
    ]
    for (const item of cases) {
      const result = await selectEarliestReset(
        context({
          memory: memory({ id: "a", monthlyResetAt: NOW + 20 * DAY }),
          activeID: "a",
          quotas: { a: item.quota, b: snap(NOW - 1000, win(10, NOW + 3 * DAY)) },
          ...(item.threshold === undefined ? {} : { threshold: item.threshold }),
        }),
      )
      expect([result.account?.id, result.reason]).toEqual(["b", "quota"])
    }
  })

  test("returns exhausted with the earliest future reset and unchanged memory", async () => {
    const prior = memory({ id: "a", monthlyResetAt: NOW + DAY })
    const result = await selectEarliestReset(
      context({
        memory: prior,
        activeID: "a",
        quotas: {
          a: snap(NOW - 1000, win(100, NOW + 5000)),
          b: snap(NOW - 1000, win(100, NOW + 1000)),
          c: snap(NOW - 1000, win(100, NOW + 2000)),
        },
      }),
    )
    expect(result.account).toBeUndefined()
    expect(result.previousID).toBe("a")
    expect(result.reason).toBe("exhausted")
    expect(result.changed).toBe(false)
    expect(result.nextReset).toBe(NOW + 1000)
    expect(result.memory).toBe(prior)
  })

  test("filters a disabled active and reports fallback", async () => {
    const result = await selectEarliestReset(
      context({
        memory: memory({ id: "a", monthlyResetAt: NOW + DAY }),
        activeID: "a",
        disabled: ["a"],
        quotas: {
          a: snap(NOW - 1000, win(10, NOW + DAY)),
          b: snap(NOW - 1000, win(10, NOW + 3 * DAY)),
          c: snap(NOW - 1000, win(10, NOW + 30 * DAY)),
        },
      }),
    )
    expect(result.account?.id).toBe("b")
    expect(result.previousID).toBe("a")
    expect(result.reason).toBe("fallback")
    expect(result.memory?.id).toBe("b")
  })

  test("uses the injected clock for ranking and eligibility", async () => {
    const cold = await selectEarliestReset(
      context({
        memory: undefined,
        activeID: "b",
        quotas: {
          a: snap(NOW - 1000, win(10, NOW + 1)),
          b: snap(NOW - 1000, win(20, NOW + 100)),
        },
      }),
    )
    expect([cold.account?.id, cold.reason]).toEqual(["a", "rank"])

    const past = Date.now() - 10 * MINUTE
    const cooling = await selectEarliestReset(
      context({
        now: past,
        memory: memory({ id: "a", monthlyResetAt: past + 20 * DAY }),
        activeID: "a",
        cooldowns: { a: past + 1000 },
        quotas: {
          a: snap(past - 1000, win(10, past + 20 * DAY)),
          b: snap(past - 1000, win(10, past + 3 * DAY)),
        },
      }),
    )
    expect([cooling.account?.id, cooling.reason]).toEqual(["b", "quota"])
  })

  test("installs an ensureQuota snapshot when the cache slot is unchanged", async () => {
    const returned = snap(NOW, win(100, NOW + DAY, true))
    const input = context({
      memory: memory({ id: "a", monthlyResetAt: NOW + DAY }),
      activeID: "a",
      quotas: { a: snap(NOW - 1000, win(10, NOW + DAY)), b: snap(NOW - 1000, win(10, NOW + 3 * DAY)) },
      ensureQuota: async () => returned,
    })
    const result = await selectEarliestReset(input)
    expect(input.quotas.accounts.a).toBe(returned)
    expect([result.account?.id, result.reason]).toEqual(["b", "quota"])
  })

  test("resamples the clock after an awaited quota hook", async () => {
    const T0 = NOW
    let clock = T0
    const realNow = Date.now
    Date.now = () => clock
    try {
      const input = context({
        memory: memory({ id: "a", monthlyResetAt: T0 + MINUTE }),
        activeID: "a",
        quotas: {
          a: snap(T0 - 1000, win(50, T0 + MINUTE)),
          b: snap(T0 - 1000, win(50, T0 + 3 * DAY)),
        },
        ensureQuota: async () => {
          clock = T0 + 2 * MINUTE
          return undefined
        },
      })
      input.now = undefined
      const result = await selectEarliestReset(input)
      expect([result.account?.id, result.reason]).toEqual(["b", "reset"])
      expect(result.memory?.id).toBe("b")
    } finally {
      Date.now = realNow
    }
  })

  test("a probe that reports a hard limit disqualifies the row and the next candidate wins", async () => {
    const attempted: string[] = []
    const input = context({
      memory: undefined,
      activeID: "a",
      quotas: {},
      probeQuota: async (value) => {
        attempted.push(value.id)
        return value.id === "a" ? snap(NOW, win(100, NOW + DAY)) : snap(NOW, win(10, NOW + 3 * DAY))
      },
    })
    const result = await selectEarliestReset(input)
    expect(attempted).toEqual(["a", "b"])
    expect(input.quotas.accounts.a?.monthly?.limited).toBe(true)
    expect([result.account?.id, result.reason]).toEqual(["b", "quota"])
    expect(result.memory?.id).toBe("b")
  })

  test("keeps a latched drop when a probe errors and commits on the next selection", async () => {
    const attempted: string[] = []
    const input = context({
      memory: memory({
        id: "a",
        monthlyResetAt: NOW + 20 * DAY,
        monthlyByID: new Map([["a", { percent: 60, fetchedAt: NOW - 1000 }]]),
      }),
      activeID: "a",
      quotas: {
        a: snap(NOW - 100, win(40, NOW + 30 * DAY)),
        b: snap(NOW - 100, win(50, NOW + 3 * DAY)),
        c: snap(NOW - 20 * MINUTE, win(10, NOW + 10 * DAY)),
      },
      probeQuota: async (value) => {
        attempted.push(value.id)
        throw new Error("probe failed")
      },
    })
    const first = await selectEarliestReset(input)
    expect(attempted).toEqual(["c"])
    expect([first.account?.id, first.reason]).toEqual(["b", "reset"])
    expect(first.memory?.monthlyByID.get("a")).toEqual({ percent: 40, fetchedAt: NOW - 100 })
    expect(first.memory?.monthlyByID.get("b")).toEqual({ percent: 50, fetchedAt: NOW - 100 })

    const second = await selectEarliestReset({
      ...input,
      state: { ...input.state, activeID: "b" },
      memory: first.memory,
    })
    expect([second.account?.id, second.reason]).toEqual(["b", "active"])
    expect(second.memory).toBeDefined()
    expect(second.memory?.monthlyByID.get("a")).toEqual({ percent: 40, fetchedAt: NOW - 100 })
  })
})

import { describe, expect, test } from "bun:test"
import {
  accountLines,
  activeAccount,
  compact,
  modelLine,
  money,
  percent,
  planValue,
  quotaLine,
  quotaTone,
  resetIn,
  rotationLines,
  usageLines,
} from "../src/format"
import { account, accountUsage, aggregate, modelUsage, tokens } from "./helpers"
import { buildStatus } from "../src/status"

const accounts = [account({ id: "a", label: "Account A" })]
const state = { version: 1 as const, order: ["a"], disabled: [], activeID: "a", updatedAt: 0 }
const quotas = {
  version: 1 as const,
  accounts: {
    a: {
      fetchedAt: Date.now(),
      rolling: { percent: 95, limited: false, status: "ok", resetsAt: null },
      weekly: { percent: 40, limited: false, status: "ok", resetsAt: null },
      monthly: { percent: 20, limited: false, status: "ok", resetsAt: null },
    },
  },
}

function status() {
  return buildStatus({
    dataDir: "/data",
    owner: "alice",
    machineID: "mch_test",
    accounts,
    state,
    quotas,
    cooldowns: { version: 1, accounts: {} },
    today: aggregate({
      entries: 2,
      cost: 0.75,
      allowance: 0.25,
      tokens: tokens({ input: 100, output: 20 }),
      models: [
        modelUsage({
          model: "deepseek-v4.1-flash",
          modelName: "DeepSeek V4.1 Flash 1017",
          requests: 2,
          cost: 0.75,
          allowance: 0.25,
          input: 100,
          output: 20,
        }),
      ],
      accounts: { a: accountUsage({ requests: 2, cost: 0.75, allowance: 0.25, tokens: tokens({ input: 100, output: 20 }) }) },
    }),
    month: aggregate({
      entries: 3,
      cost: 1.5,
      allowance: 0.5,
      tokens: tokens({ input: 200, output: 40 }),
      models: [
        modelUsage({
          model: "deepseek-v4.1-flash",
          modelName: "DeepSeek V4.1 Flash 1017",
          requests: 3,
          cost: 1.5,
          allowance: 0.5,
          input: 200,
          output: 40,
        }),
      ],
      accounts: { a: accountUsage({ requests: 3, cost: 1.5, allowance: 0.5, tokens: tokens({ input: 200, output: 40 }) }) },
    }),
    switches: [],
    threshold: 100,
  })
}

describe("format", () => {
  test("formats compact values and money", () => {
    expect(compact(0)).toBe("0")
    expect(compact(999)).toBe("999")
    expect(compact(1_500)).toBe("1.5k")
    expect(compact(2_400_000)).toBe("2.4M")
    expect(money(0)).toBe("$0.00")
    expect(money(0.004)).toBe("$0.0040")
    expect(money(1.234)).toBe("$1.23")
    expect(planValue(0)).toBe("plan n/a")
  })

  test("formats quota and chooses the active account", () => {
    const value = status()
    expect(activeAccount(value)?.id).toBe("a")
    expect(percent({ percent: 36, limited: false, status: "ok", resetsAt: null })).toBe("36%")
    expect(percent(undefined)).toBe("—")
    expect(quotaLine(activeAccount(value))).toBe("5h 95% · week 40% · month 20%")
    expect(quotaTone(value)).toBe("warning")
  })

  test("builds model and usage lines", () => {
    const value = status()
    const line = modelLine(value.today.models[0]!)
    expect(line).toContain("DeepSeek V4.1 Flash 1017")
    expect(line).toContain("2")
    const lines = usageLines(value)
    expect(lines[0]).toContain("OpenCode Go Pool — 1 account(s)")
    expect(lines).toContain("Models today")
    expect(lines.join("\n")).toContain("$0.75 list")
    expect(usageLines(undefined)).toEqual(["Loading OpenCode Go usage…"])
  })
})

const NOW = 1_800_000_000_000

function richStatus() {
  return buildStatus({
    dataDir: "/data",
    owner: "alice",
    machineID: "mch_test",
    accounts: [account({ id: "a", label: "Account A" }), account({ id: "b", label: "Account B" })],
    state: { version: 1 as const, order: ["a", "b"], disabled: ["b"], activeID: "a", updatedAt: 0 },
    quotas: {
      version: 1 as const,
      accounts: {
        a: {
          fetchedAt: NOW,
          rolling: { percent: 100, limited: true, status: "ok", resetsAt: NOW + 600_000 },
          weekly: { percent: 55.6, limited: false, status: "ok", resetsAt: NOW + 3 * 3_600_000 },
          monthly: { percent: 20, limited: false, status: "ok", resetsAt: null },
        },
        b: { fetchedAt: NOW, error: "401 unauthorized" },
      },
    },
    cooldowns: { version: 1, accounts: {} },
    today: aggregate({
      entries: 2,
      cost: 0.75,
      allowance: 0.25,
      accounts: { a: accountUsage({ requests: 2, cost: 0.75, allowance: 0.25 }) },
    }),
    month: aggregate({
      entries: 3,
      cost: 1.5,
      allowance: 0.5,
      accounts: { a: accountUsage({ requests: 3, cost: 1.5, allowance: 0.5 }) },
    }),
    switches: [],
    threshold: 100,
    asOf: NOW,
    rotation: {
      strategy: "earliest-reset",
      asOf: NOW,
      accounts: [
        { id: "b", monthlyResetAt: NOW + 3 * 86_400_000, remaining: 80, position: 0, source: "quota" },
        { id: "a", monthlyResetAt: NOW - 86_400_000, remaining: 20, position: 1, source: "stale" },
        { id: "ghost", monthlyResetAt: null, remaining: null, position: 2, source: "missing" },
      ],
    },
  })
}

describe("format dialog sections", () => {
  test("formats relative reset distances", () => {
    expect(resetIn(null, NOW)).toBeUndefined()
    expect(resetIn(NOW + 30_000, NOW)).toBe("30s")
    expect(resetIn(NOW + 90_000, NOW)).toBe("2m")
    expect(resetIn(NOW + 3 * 3_600_000, NOW)).toBe("3.0h")
    expect(resetIn(NOW + 2 * 86_400_000, NOW)).toBe("2.0d")
    expect(resetIn(NOW - 5_000, NOW)).toBe("0s")
  })

  test("renders one block per account with quota windows and per-account usage", () => {
    const lines = accountLines(richStatus(), NOW)
    const joined = lines.join("\n")
    expect(lines[0]).toBe("Account A (ACTIVE)")
    expect(joined).toContain("100% · LIMIT · resets in 10m")
    expect(joined).toContain("56% · resets in 3.0h")
    expect(joined).toContain("today: 2 req · $0.75 list · $0.25 plan")
    expect(joined).toContain("month: 3 req · $1.50 list · $0.50 plan")
    expect(joined).toContain("Account B (disabled)")
    expect(joined).toContain("quota error: 401 unauthorized")
    // Account B has no usage for this period, so the request count is omitted.
    expect(joined).toContain("today: $0.00 list · plan n/a")
    expect(joined).toContain("rotation: earliest-reset")
  })

  test("marks accounts without a quota snapshot", () => {
    const value = buildStatus({
      dataDir: "/data",
      owner: "alice",
      machineID: "mch_test",
      accounts: [account({ id: "a", label: "Account A" })],
      state: { version: 1 as const, order: ["a"], disabled: [], activeID: "a", updatedAt: 0 },
      quotas: { version: 1 as const, accounts: {} },
      cooldowns: { version: 1, accounts: { a: NOW + 3_600_000 } },
      today: aggregate(),
      month: aggregate(),
      switches: [],
      threshold: 100,
      asOf: NOW,
    })
    const lines = accountLines(value, NOW)
    expect(lines[0]).toBe("Account A (ACTIVE, cooldown 1.0h)")
    expect(lines.join("\n")).toContain("quota: not fetched")
    expect(lines.join("\n")).toContain("today: $0.00 list · plan n/a")
  })

  test("renders rotation order and skips unknown accounts", () => {
    const lines = rotationLines(richStatus(), NOW)
    expect(lines).toHaveLength(3)
    expect(lines[0]).toBe("rotation: earliest-reset")
    expect(lines[1]).toBe(`  #0 Account B · quota · 80% left · resets in 3.0d`)
    const past = new Date(NOW - 86_400_000).toISOString().slice(0, 10)
    expect(lines[2]).toBe(`  #1 Account A · stale · 20% left · resets ${past}`)
    expect(lines.join("\n")).not.toContain("ghost")

    expect(rotationLines(status(), NOW)).toEqual([])
    expect(accountLines(undefined, NOW)).toEqual([])
  })

  test("keeps the summary and adds the dialog sections", () => {
    const lines = usageLines(richStatus())
    expect(lines[0]).toContain("OpenCode Go Pool — 2 account(s)")
    expect(lines).toContain("Accounts")
    expect(lines).toContain("rotation: earliest-reset")
    expect(lines.join("\n")).toContain("$1.50 list")
  })
})

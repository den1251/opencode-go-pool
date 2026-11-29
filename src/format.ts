import type { AccountStatus, AccountUsage, ModelUsage, QuotaWindow, Status } from "./types"

export function compact(value: number) {
  if (!Number.isFinite(value)) return "0"
  if (Math.abs(value) >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (Math.abs(value) >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(Math.round(value))
}

export function money(value: number) {
  if (!Number.isFinite(value) || value === 0) return "$0.00"
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

export function percent(window: QuotaWindow | undefined) {
  return window ? `${Math.round(window.percent)}%` : "—"
}

export function quotaLine(account: AccountStatus | undefined) {
  if (!account) return "no account"
  const quota = account.quota
  return `5h ${percent(quota?.rolling)} · week ${percent(quota?.weekly)} · month ${percent(quota?.monthly)}`
}

export function activeAccount(status: Status | undefined) {
  return status?.accounts.find((account) => account.active) ?? status?.accounts[0]
}

export function quotaTone(status: Status | undefined): "success" | "warning" | "danger" | undefined {
  const account = activeAccount(status)
  if (!account?.quota) return undefined
  const values = [account.quota.rolling?.percent, account.quota.weekly?.percent, account.quota.monthly?.percent]
    .filter((value): value is number => typeof value === "number")
  if (values.length === 0) return undefined
  const highest = Math.max(...values)
  if (highest >= 100) return "danger"
  if (highest >= 90) return "warning"
  return undefined
}

export function planValue(value: number) {
  return value > 0 ? money(value) : "plan n/a"
}

function planText(value: number) {
  return value > 0 ? `plan ${money(value)}` : "plan n/a"
}

/** Relative distance to `ts`, mirroring status.ts' reset text so both views agree. */
export function resetIn(ts: number | null | undefined, now = Date.now()) {
  if (ts === null || ts === undefined || !Number.isFinite(ts)) return undefined
  const seconds = Math.max(0, Math.round((ts - now) / 1000))
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)}h`
  return `${(seconds / 86_400).toFixed(1)}d`
}

const WINDOWS: Array<{ key: "rolling" | "weekly" | "monthly"; label: string }> = [
  { key: "rolling", label: "5h" },
  { key: "weekly", label: "week" },
  { key: "monthly", label: "month" },
]

function windowLine(label: string, window: QuotaWindow, now: number) {
  const parts = [`${Math.round(window.percent)}%`]
  if (window.limited) parts.push("LIMIT")
  const reset = resetIn(window.resetsAt, now)
  if (reset) parts.push(`resets in ${reset}`)
  return `  ${label.padEnd(5)} ${parts.join(" · ")}`
}

function accountHeading(account: AccountStatus, now: number) {
  const flags: string[] = []
  if (account.active) flags.push("ACTIVE")
  if (account.disabled) flags.push("disabled")
  const cooldown = resetIn(account.cooldownUntil, now)
  if (cooldown) flags.push(`cooldown ${cooldown}`)
  return flags.length > 0 ? `${account.label} (${flags.join(", ")})` : account.label
}

function accountUsageLine(
  prefix: "today" | "month",
  usage: { cost: number; allowance: number },
  aggregate: AccountUsage | undefined,
) {
  const parts: string[] = []
  if (aggregate) parts.push(`${aggregate.requests} req`)
  parts.push(`${money(usage.cost)} list`)
  parts.push(usage.allowance > 0 ? `${money(usage.allowance)} plan` : "plan n/a")
  return `  ${prefix}: ${parts.join(" · ")}`
}

/** One block per account: heading, quota windows, then per-account usage. */
export function accountLines(status: Status | undefined, now = Date.now()): string[] {
  if (!status) return []
  const lines: string[] = []
  status.accounts.forEach((account, index) => {
    if (index > 0) lines.push("")
    lines.push(accountHeading(account, now))
    const quota = account.quota
    if (!quota) {
      lines.push("  quota: not fetched")
    } else {
      for (const window of WINDOWS) {
        const value = quota[window.key]
        if (value) lines.push(windowLine(window.label, value, now))
      }
      if (quota.error) lines.push(`  quota error: ${quota.error}`)
    }
    lines.push(accountUsageLine("today", account.today, status.today.accounts[account.id]))
    lines.push(accountUsageLine("month", account.month, status.month.accounts[account.id]))
  })
  const rotation = rotationLines(status, now)
  if (rotation.length > 0) lines.push("", ...rotation)
  return lines
}

function resetLabel(ts: number | null, now: number) {
  if (ts === null || !Number.isFinite(ts)) return undefined
  if (ts <= now) return new Date(ts).toISOString().slice(0, 10)
  return `in ${resetIn(ts, now)}`
}

/** Rotation rows sorted by position; accounts missing from the snapshot are skipped. */
export function rotationLines(status: Status | undefined, now = Date.now()): string[] {
  const rotation = status?.rotation
  if (!status || !rotation) return []
  const labels = new Map(status.accounts.map((account) => [account.id, account.label]))
  const rows: string[] = []
  for (const entry of [...rotation.accounts].sort((left, right) => left.position - right.position)) {
    const label = labels.get(entry.id)
    if (!label) continue
    const parts = [
      `#${entry.position} ${label}`,
      entry.source,
      entry.remaining === null ? "remaining n/a" : `${Math.round(entry.remaining)}% left`,
    ]
    const reset = resetLabel(entry.monthlyResetAt, now)
    if (reset) parts.push(`resets ${reset}`)
    rows.push(`  ${parts.join(" · ")}`)
  }
  if (rows.length === 0) return []
  return [`rotation: ${rotation.strategy}`, ...rows]
}

export function modelLine(model: ModelUsage) {
  const name = (model.modelName ?? model.model).padEnd(24).slice(0, 24)
  return `${name} ${String(model.requests).padStart(7)} ${money(model.cost).padStart(9)} ${money(model.allowance).padStart(9)}`
}

function modelHeader() {
  return `${"Model".padEnd(24)} ${"Req".padStart(7)} ${"List $".padStart(9)} ${"Plan $".padStart(9)}`
}

export function usageLines(status: Status | undefined) {
  if (!status) return ["Loading OpenCode Go usage…"]
  const account = activeAccount(status)
  const lines = [
    `OpenCode Go Pool — ${status.accounts.length} account(s)`,
    `Active: ${account ? `${account.label} (${account.keyHint})` : "none"}`,
    `Quota: ${quotaLine(account)}`,
    `Today: ${money(status.today.cost)} list · ${planText(status.today.allowance)} · ${status.today.entries} request(s)`,
    `Month: ${money(status.month.cost)} list · ${planText(status.month.allowance)} · ${status.month.entries} request(s)`,
  ]

  const accounts = accountLines(status)
  if (accounts.length > 0) {
    lines.push("", "Accounts", ...accounts)
  }
  if (status.today.models.length > 0) {
    lines.push("", "Models today", modelHeader())
    for (const model of status.today.models) lines.push(modelLine(model))
  }
  if (status.month.models.length > 0) {
    lines.push("", "Models this month", modelHeader())
    for (const model of status.month.models) lines.push(modelLine(model))
  }
  if (status.month.estimated > 0) {
    lines.push("", `Cost includes catalog estimates for ${status.month.estimated} request(s).`)
  }
  return lines
}

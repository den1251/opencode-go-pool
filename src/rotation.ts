import type {
  Account,
  QuotaCache,
  QuotaSnapshot,
  RotationAccountView,
  RotationSource,
  RotationView,
} from "./types"
import type { SelectInput, SelectResult } from "./selection"
import { accountUsable } from "./selection"
import { effectiveQuotaSnapshot, inCooldown, nextReset } from "./quota"
import { orderedAccounts } from "./state-store"

export const STALE_SNAPSHOT_MS = 15 * 60_000
export const TIE_KEEP_ACTIVE_PP = 1
export const MAX_TRANSITION_PROBES = 2

export interface MonthlyObservation {
  percent: number
  fetchedAt: number
}

export interface RotationMemory {
  id: string
  monthlyResetAt: number | null
  handledResetThrough: number | null
  monthlyByID: ReadonlyMap<string, MonthlyObservation>
}

export interface RotationInput extends SelectInput {
  memory: RotationMemory | undefined
  probeQuota?: (account: Account) => Promise<QuotaSnapshot | undefined>
}

export interface RotationResult extends SelectResult {
  memory: RotationMemory | undefined
}

export interface RankedAccount {
  account: Account
  snapshot: QuotaSnapshot | undefined
  monthlyResetAt: number | null
  remaining: number | null
  position: number
  source: RotationSource
}

export function ageValid(fetchedAt: number, now: number) {
  return Number.isFinite(fetchedAt) && Number.isFinite(now - fetchedAt) && fetchedAt <= now
}

export function rankFresh(snapshot: QuotaSnapshot | undefined, now: number) {
  if (!snapshot || snapshot.error !== undefined) return false
  if (!ageValid(snapshot.fetchedAt, now)) return false
  if (now - snapshot.fetchedAt >= STALE_SNAPSHOT_MS) return false
  const monthly = snapshot.monthly
  if (!monthly) return false
  if (!Number.isFinite(monthly.percent)) return false
  if (monthly.resetsAt === null || !Number.isFinite(monthly.resetsAt)) return false
  return monthly.resetsAt > now
}

export function probeStale(snapshot: QuotaSnapshot | undefined, now: number) {
  return snapshot !== undefined && ageValid(snapshot.fetchedAt, now) && now - snapshot.fetchedAt >= STALE_SNAPSHOT_MS
}

function classify(snapshot: QuotaSnapshot | undefined, now: number): RotationSource {
  if (!snapshot) return "missing"
  if (snapshot.error !== undefined) return "error"
  if (!ageValid(snapshot.fetchedAt, now) || now - snapshot.fetchedAt >= STALE_SNAPSHOT_MS) return "stale"
  const monthly = snapshot.monthly
  if (!monthly) return "missing"
  if (monthly.resetsAt === null || !Number.isFinite(monthly.resetsAt)) return "missing"
  if (!Number.isFinite(monthly.percent)) return "missing"
  if (monthly.resetsAt <= now) return "reset-passed"
  return "quota"
}

function finiteDeadline(snapshot: QuotaSnapshot | undefined): number | null {
  if (!snapshot || snapshot.error !== undefined) return null
  const deadline = snapshot.monthly?.resetsAt
  return deadline !== undefined && deadline !== null && Number.isFinite(deadline) ? deadline : null
}

function hasElapsedWindow(snapshot: QuotaSnapshot | undefined, now: number) {
  if (!snapshot || snapshot.error !== undefined) return false
  for (const window of [snapshot.rolling, snapshot.weekly, snapshot.monthly]) {
    if (!window) continue
    if (window.resetsAt !== null && Number.isFinite(window.resetsAt) && window.resetsAt <= now) return true
  }
  return false
}

export function rankKey(account: Account, snapshot: QuotaSnapshot | undefined, index: number, now: number): RankedAccount {
  const source = classify(snapshot, now)
  const monthly = source === "error" ? undefined : snapshot?.monthly
  const deadline = monthly?.resetsAt
  const monthlyResetAt = deadline !== undefined && deadline !== null && Number.isFinite(deadline) ? deadline : null
  const remaining = monthly && Number.isFinite(monthly.percent) ? 100 - monthly.percent : null
  return { account, snapshot, monthlyResetAt, remaining, position: index, source }
}

function rotationCandidates(input: SelectInput) {
  return orderedAccounts(input.accounts, input.state).filter(
    (account) => !input.state.disabled.includes(account.id) && !input.exclude?.has(account.id),
  )
}

function compareDeadline(left: number | null, right: number | null) {
  if (left === right) return 0
  if (left === null) return 1
  if (right === null) return -1
  return left - right
}

function compareRemaining(left: number | null, right: number | null) {
  if (left === right) return 0
  if (left === null) return 1
  if (right === null) return -1
  return right - left
}

export function rankCandidates(input: SelectInput, now: number): RankedAccount[] {
  const rows = rotationCandidates(input).map((account, index) =>
    rankKey(account, input.quotas.accounts[account.id], index, now),
  )
  rows.sort((left, right) => {
    const leftTier = left.source === "quota" ? 0 : 1
    const rightTier = right.source === "quota" ? 0 : 1
    if (leftTier !== rightTier) return leftTier - rightTier
    if (leftTier === 0) {
      const byDeadline = compareDeadline(left.monthlyResetAt, right.monthlyResetAt)
      if (byDeadline !== 0) return byDeadline
      const byRemaining = compareRemaining(left.remaining, right.remaining)
      if (byRemaining !== 0) return byRemaining
    }
    return left.position - right.position
  })
  return rows.map((row, index) => ({ ...row, position: index }))
}

export function toRotationView(ranked: RankedAccount[], asOf: number): RotationView {
  const accounts: RotationAccountView[] = ranked.map((row) => ({
    id: row.account.id,
    monthlyResetAt: row.monthlyResetAt,
    remaining: row.remaining,
    position: row.position,
    source: row.source,
  }))
  return { strategy: "earliest-reset", asOf, accounts }
}

function latestElapsed(deadlines: number[], now: number): number | null {
  let latest: number | null = null
  for (const deadline of deadlines) {
    if (deadline > now) continue
    if (latest === null || deadline > latest) latest = deadline
  }
  return latest
}

function maxNullable(left: number | null, right: number | null) {
  if (left === null) return right
  if (right === null) return left
  return Math.max(left, right)
}

function newestSample(left: MonthlyObservation | undefined, right: MonthlyObservation | undefined) {
  if (!left) return right
  if (!right) return left
  return left.fetchedAt >= right.fetchedAt ? left : right
}

async function runQuotaHook(
  quotas: QuotaCache,
  hook: ((account: Account) => Promise<QuotaSnapshot | undefined>) | undefined,
  account: Account,
) {
  if (!hook) return
  const before = quotas.accounts[account.id]
  let result: QuotaSnapshot | undefined
  try {
    result = await hook(account)
  } catch {
    return
  }
  if (!result) return
  if (quotas.accounts[account.id] !== before) return
  // Support hooks that return a snapshot without updating the effective cache themselves.
  quotas.accounts[account.id] = effectiveQuotaSnapshot(before, result)
}

export async function selectEarliestReset(input: RotationInput): Promise<RotationResult> {
  const clock = () => input.now ?? Date.now()
  const previousID = input.state.activeID
  const cold = input.memory === undefined
  const incumbent = input.memory && input.memory.id === previousID ? input.memory : undefined
  const candidates = rotationCandidates(input)
  const active = candidates.find((account) => account.id === previousID)
  const priorMonthly = input.memory?.monthlyByID
  const observed = new Map<string, MonthlyObservation>()
  const observedDeadlines: number[] = []
  let dropped = false

  if (incumbent && incumbent.monthlyResetAt !== null && Number.isFinite(incumbent.monthlyResetAt)) {
    observedDeadlines.push(incumbent.monthlyResetAt)
  }

  const snapshotFor = (accountID: string) => input.quotas.accounts[accountID]

  const usable = (account: Account, now: number) =>
    accountUsable(account.id, input.state, input.quotas, input.cooldowns, input.threshold, now)

  const elapsedDeadline = (now: number) => {
    const handled = incumbent?.handledResetThrough ?? null
    let latest: number | null = null
    for (const deadline of observedDeadlines) {
      if (deadline > now) continue
      if (handled !== null && deadline <= handled) continue
      if (latest === null || deadline > latest) latest = deadline
    }
    return latest
  }

  const freshDrop = (now: number) => {
    if (!active) return false
    const prior = priorMonthly?.get(active.id)
    if (!prior) return false
    const age = now - prior.fetchedAt
    if (!Number.isFinite(prior.fetchedAt) || !Number.isFinite(age) || age < 0 || age >= STALE_SNAPSHOT_MS) return false
    const current = snapshotFor(active.id)
    if (!rankFresh(current, now)) return false
    if (current === undefined || current.monthly === undefined) return false
    if (current.fetchedAt <= prior.fetchedAt) return false
    return current.monthly.percent < prior.percent
  }

  const observe = (now: number) => {
    for (const account of candidates) {
      const snapshot = snapshotFor(account.id)
      if (!rankFresh(snapshot, now) || !snapshot || !snapshot.monthly) continue
      observed.set(account.id, { percent: snapshot.monthly.percent, fetchedAt: snapshot.fetchedAt })
    }
    if (active) {
      const deadline = finiteDeadline(snapshotFor(active.id))
      if (deadline !== null && !observedDeadlines.includes(deadline)) observedDeadlines.push(deadline)
    }
    if (!cold && freshDrop(now)) dropped = true
  }

  const due = (now: number) => elapsedDeadline(now) !== null || dropped

  const earliestFutureReset = (now: number) => {
    let earliest: number | null = null
    for (const account of candidates) {
      const reset = nextReset(input.quotas.accounts[account.id], now)
      if (reset !== null && (earliest === null || reset < earliest)) earliest = reset
    }
    return earliest
  }

  const commit = (chosen: Account, now: number): RotationMemory => {
    const sameIncumbent = incumbent !== undefined && chosen.id === previousID
    const currentDeadline = finiteDeadline(input.quotas.accounts[chosen.id])
    const monthlyResetAt = sameIncumbent ? (currentDeadline ?? incumbent.monthlyResetAt) : currentDeadline
    const handledResetThrough = sameIncumbent
      ? maxNullable(incumbent.handledResetThrough, latestElapsed(observedDeadlines, now))
      : currentDeadline !== null && currentDeadline <= now
        ? currentDeadline
        : null
    const monthlyByID = new Map<string, MonthlyObservation>()
    for (const account of input.accounts) {
      const sample = newestSample(observed.get(account.id), priorMonthly?.get(account.id))
      if (sample) monthlyByID.set(account.id, sample)
    }
    return { id: chosen.id, monthlyResetAt, handledResetThrough, monthlyByID }
  }

  const finish = (chosen: Account, reason: SelectResult["reason"], now: number, provisional = false): RotationResult => {
    return {
      account: chosen,
      previousID,
      changed: chosen.id !== previousID,
      reason,
      nextReset: null,
      memory: provisional ? input.memory : commit(chosen, now),
    }
  }

  let now = clock()
  observe(now)

  if (!cold && active && usable(active, now) && !due(now)) {
    await runQuotaHook(input.quotas, input.ensureQuota, active)
    now = clock()
    observe(now)
    if (usable(active, now) && !due(now)) return finish(active, "active", now)
  }

  const probe = input.exclude?.size ? undefined : input.probeQuota
  const probed = new Set<string>()
  while (probe && probed.size < MAX_TRANSITION_PROBES) {
    now = clock()
    observe(now)
    if (!cold && active && usable(active, now) && !due(now)) return finish(active, "active", now)
    const row = rankCandidates(input, now).find(
      (item) =>
        !probed.has(item.account.id) &&
        !inCooldown(input.cooldowns.accounts[item.account.id], now) &&
        (probeStale(item.snapshot, now) ||
          hasElapsedWindow(item.snapshot, now) ||
          (cold && (item.source === "missing" || item.source === "error"))),
    )
    if (!row) break
    probed.add(row.account.id)
    await runQuotaHook(input.quotas, probe, row.account)
  }

  now = clock()
  observe(now)
  if (!cold && active && usable(active, now) && !due(now)) return finish(active, "active", now)

  const ranked = rankCandidates(input, now)
  const usableRows = ranked.filter((row) => usable(row.account, now))

  if (cold && !usableRows.some((row) => row.source === "quota") && active && usable(active, now)) {
    return finish(active, "active", now, true)
  }

  const picked = usableRows[0]
  if (!picked) {
    return {
      account: undefined,
      previousID,
      changed: false,
      reason: "exhausted",
      nextReset: earliestFutureReset(now),
      memory: input.memory,
    }
  }

  let chosen = picked
  if (chosen.account.id !== previousID && active && usable(active, now)) {
    const activeRow = ranked.find((row) => row.account.id === active.id)
    if (
      activeRow &&
      activeRow.source === "quota" &&
      chosen.source === "quota" &&
      activeRow.monthlyResetAt !== null &&
      chosen.monthlyResetAt !== null &&
      activeRow.monthlyResetAt === chosen.monthlyResetAt &&
      activeRow.remaining !== null &&
      chosen.remaining !== null
    ) {
      const gap = chosen.remaining - activeRow.remaining
      if (gap >= 0 && gap < TIE_KEEP_ACTIVE_PP) chosen = activeRow
    }
  }

  const reason: SelectResult["reason"] =
    chosen.account.id === previousID
      ? "active"
      : !active
        ? "fallback"
        : !usable(active, now)
          ? "quota"
          : !cold && due(now)
            ? "reset"
            : "rank"

  return finish(chosen.account, reason, now, cold && chosen.source !== "quota")
}

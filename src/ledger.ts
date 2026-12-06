import { link, mkdir, readdir, readFile, unlink, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { dirname, join } from "node:path"
import { readJson, withLock, writeJsonAtomic } from "./fs-utils"
import type { AccountUsage, Aggregate, LifetimeArchive, Tokens, UsageEntry } from "./types"

export const EMPTY_TOKENS: Tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 }

export function emptyAggregate(since = 0): Aggregate {
  return {
    since,
    entries: 0,
    estimated: 0,
    cost: 0,
    listCost: 0,
    allowance: 0,
    charged: 0,
    tokens: { ...EMPTY_TOKENS },
    models: [],
    accounts: {},
    owners: {},
    billing: {},
  }
}

export function normalizeTokens(value: unknown): Tokens {
  const tokens = (value ?? {}) as Record<string, unknown>
  const cache = (tokens.cache ?? {}) as Record<string, unknown>
  return {
    input: number(tokens.input),
    output: number(tokens.output),
    reasoning: number(tokens.reasoning),
    cacheRead: number(cache.read),
    cacheWrite: number(cache.write),
  }
}

function number(value: unknown) {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0
}

export function dayKey(ts: number) {
  return new Date(ts).toISOString().slice(0, 10)
}

export function monthKey(ts: number) {
  return dayKey(ts).slice(0, 7)
}

export async function recordUsage(directory: string, entry: UsageEntry): Promise<boolean> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const safe = entry.id.replace(/[^a-zA-Z0-9_-]/g, "_")
  const file = join(directory, `${entry.day}__${safe}.json`)
  const temporary = join(directory, `.${safe}.${randomUUID()}.tmp`)
  try {
    await writeFile(temporary, JSON.stringify(entry) + "\n", { flag: "wx", mode: 0o600 })
    await link(temporary, file)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  } finally {
    await unlink(temporary).catch(() => {})
  }
}

export async function aggregateUsage(
  directory: string,
  options: { month?: string; day?: string; skipDays?: Set<string> } = {},
): Promise<Aggregate> {
  const prefix = options.day ?? options.month ?? ""
  const since = options.day
    ? Date.parse(`${options.day}T00:00:00.000Z`)
    : options.month
      ? Date.parse(`${options.month}-01T00:00:00.000Z`)
      : 0
  const aggregate = emptyAggregate(since)

  let names: string[]
  try {
    names = await readdir(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return aggregate
    throw error
  }

  for (const name of names) {
    if (!name.endsWith(".json") || !name.startsWith(prefix)) continue
    if (options.skipDays?.has(name.slice(0, 10))) continue
    let entry: UsageEntry
    try {
      entry = JSON.parse(await readFile(join(directory, name), "utf8")) as UsageEntry
    } catch {
      continue
    }
    applyEntry(aggregate, entry)
  }

  return aggregate
}

function add(aggregate: Aggregate, entry: UsageEntry) {
  const listCost = entry.listCost ?? 0
  const allowance = entry.allowance ?? 0
  const charged = entry.charged ?? 0
  aggregate.entries += 1
  if (entry.estimated) aggregate.estimated += 1
  aggregate.cost += entry.cost
  aggregate.listCost += listCost
  aggregate.allowance += allowance
  aggregate.charged += charged
  addTokens(aggregate.tokens, entry.tokens)
  if (entry.billingSource) aggregate.billing[entry.billingSource] = (aggregate.billing[entry.billingSource] ?? 0) + 1

  const account = aggregate.accounts[entry.accountID] ?? emptyUsage()
  account.requests += 1
  account.cost += entry.cost
  account.listCost += listCost
  account.allowance += allowance
  account.charged += charged
  addTokens(account.tokens, entry.tokens)
  aggregate.accounts[entry.accountID] = account

  const owner = aggregate.owners[entry.owner] ?? emptyUsage()
  owner.requests += 1
  owner.cost += entry.cost
  owner.listCost += listCost
  owner.allowance += allowance
  owner.charged += charged
  addTokens(owner.tokens, entry.tokens)
  aggregate.owners[entry.owner] = owner

  const key = `${entry.providerID}/${entry.model}`
  const model = aggregate.models.find((item) => `${item.providerID}/${item.model}` === key)
  if (model) {
    model.requests += 1
    model.cost += entry.cost
    model.listCost += listCost
    model.allowance += allowance
    addTokens(model, entry.tokens)
    if (!model.modelName && entry.modelName) model.modelName = entry.modelName
  } else {
    aggregate.models.push({
      providerID: entry.providerID,
      model: entry.model,
      ...(entry.modelName ? { modelName: entry.modelName } : {}),
      requests: 1,
      cost: entry.cost,
      listCost,
      allowance,
      ...entry.tokens,
    })
  }
}

export function emptyUsage(): AccountUsage {
  return { requests: 0, cost: 0, listCost: 0, allowance: 0, charged: 0, tokens: { ...EMPTY_TOKENS } }
}

export function applyEntry(aggregate: Aggregate, entry: UsageEntry) {
  add(aggregate, entry)
  aggregate.models.sort((left, right) => right.cost - left.cost || right.requests - left.requests)
}

export function addTokens(target: Tokens, value: Tokens) {
  target.input += value.input
  target.output += value.output
  target.reasoning += value.reasoning
  target.cacheRead += value.cacheRead
  target.cacheWrite += value.cacheWrite
}

export function mergeAggregates(target: Aggregate, source: Aggregate) {
  target.since = target.since || source.since
  target.entries += source.entries
  target.estimated += source.estimated
  target.cost += source.cost
  target.listCost += source.listCost
  target.allowance += source.allowance
  target.charged += source.charged
  addTokens(target.tokens, source.tokens)
  for (const [name, count] of Object.entries(source.billing)) {
    target.billing[name] = (target.billing[name] ?? 0) + count
  }
  for (const [id, value] of Object.entries(source.accounts)) {
    mergeAccount(target.accounts, id, value)
  }
  for (const [owner, value] of Object.entries(source.owners)) {
    mergeAccount(target.owners, owner, value)
  }
  for (const value of source.models) {
    const existing = target.models.find((item) => item.providerID === value.providerID && item.model === value.model)
    if (!existing) {
      target.models.push({ ...value })
      continue
    }
    existing.requests += value.requests
    existing.cost += value.cost
    existing.listCost += value.listCost
    existing.allowance += value.allowance
    addTokens(existing, value)
    if (!existing.modelName && value.modelName) existing.modelName = value.modelName
  }
  target.models.sort((left, right) => right.cost - left.cost || right.requests - left.requests)
}

function mergeAccount(target: Record<string, AccountUsage>, id: string, source: AccountUsage) {
  const account = target[id] ?? emptyUsage()
  account.requests += source.requests
  account.cost += source.cost
  account.listCost += source.listCost
  account.allowance += source.allowance
  account.charged += source.charged
  addTokens(account.tokens, source.tokens)
  target[id] = account
}

export async function readLifetime(file: string): Promise<LifetimeArchive> {
  const value = await readJson<LifetimeArchive>(file)
  if (!value || !value.aggregate || !Array.isArray(value.days)) {
    return { version: 1, updatedAt: 0, days: [], aggregate: emptyAggregate() }
  }
  return value
}

export async function writeLifetime(file: string, value: LifetimeArchive) {
  await writeJsonAtomic(file, value, 0o600)
}

export async function totalUsage(directory: string, archiveFile: string): Promise<Aggregate> {
  return withLock(dirname(archiveFile), "lifetime", async () => {
    const archive = await readLifetime(archiveFile)
    const retained = await aggregateUsage(directory, { skipDays: new Set(archive.days) })
    const total = emptyAggregate()
    mergeAggregates(total, archive.aggregate)
    mergeAggregates(total, retained)
    return total
  })
}

export async function pruneUsage(directory: string, keepDays = 120, archiveFile?: string) {
  const cutoff = Date.now() - keepDays * 24 * 60 * 60 * 1000
  const cutoffDay = dayKey(cutoff)
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return
  }
  const old = names.filter((name) => {
    if (!name.endsWith(".json")) return false
    const day = name.slice(0, 10)
    return /^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoffDay
  })
  if (old.length === 0) return

  if (!archiveFile) {
    for (const name of old) await unlink(join(directory, name)).catch(() => {})
    return
  }

  await withLock(dirname(archiveFile), "lifetime", async () => {
    const archive = await readLifetime(archiveFile)
    const archived = new Set(archive.days)
    const days = [...new Set(old.map((name) => name.slice(0, 10)))].sort()
    for (const day of days) {
      if (archived.has(day)) continue
      mergeAggregates(archive.aggregate, await aggregateUsage(directory, { day }))
      archive.days.push(day)
      archived.add(day)
    }
    archive.days.sort()
    archive.updatedAt = Date.now()
    await writeLifetime(archiveFile, archive)
    for (const name of old) await unlink(join(directory, name)).catch(() => {})
  })
}

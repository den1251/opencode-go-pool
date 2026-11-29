// Capture REAL GET https://opencode.ai/zen/go/v1/usage replies for every
// `opencode-go` key credential, then sanitize them into committed fixtures.
//
// Usage (PowerShell, from the repo root):
//   $env:OPENCODE_AUTH_EXPORT = (opencode auth export | Out-String)
//   try { bun scripts/capture-usage.ts } finally { Remove-Item Env:OPENCODE_AUTH_EXPORT }
//   bun scripts/capture-usage.ts --sanitize   # re-sanitize the last capture only
//
// Fallback: an existing, ignored tmp/auth-export.json. Raw replies stay in tmp/captures/.
//
// Safe by construction: key material is only ever placed into an Authorization
// header. Nothing printed or written here contains a key or an auth header.
import { existsSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { parseQuota } from "../src/quota"
import type { QuotaSnapshot, QuotaWindow } from "../src/types"

const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
const INTEGRATION = "opencode-go"
const USER_AGENT = "opencode-go-pool/0.1"
const TIMEOUT_MS = 10_000

const ROOT = join(import.meta.dir, "..")
const SCRATCH = join(ROOT, "tmp")
const EXPORT_FILE = join(SCRATCH, "auth-export.json")
const CAPTURES_DIR = join(SCRATCH, "captures")
const MANIFEST_FILE = join(CAPTURES_DIR, "manifest.json")
const FIXTURE_DIR = join(ROOT, "test", "fixtures", "usage-capture")

interface ManifestAccount {
  file: string
  status: number
  ok: boolean
  maskedId: string
}

interface Manifest {
  capturedAt: string
  perAccount: ManifestAccount[]
}

interface Credential {
  id: string
  maskedId: string
  key: string
  orgID?: string
}

type Json = Record<string, unknown>

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

/** `opencode auth export` emits an array of credential entries. Accept the
 *  documented array shape, a couple of defensive wrappers, and the legacy
 *  `{ "<integration>": { type, key } }` map from ~/.local/share/opencode/auth.json. */
function exportEntries(raw: unknown): Json[] {
  if (Array.isArray(raw)) return raw.filter(isRecord)
  if (!isRecord(raw)) return []
  for (const key of ["credentials", "data", "entries", "integrations"]) {
    const value = raw[key]
    if (Array.isArray(value)) return value.filter(isRecord)
  }
  const legacy: Json[] = []
  for (const [integration, value] of Object.entries(raw)) {
    if (!isRecord(value)) continue
    legacy.push({ ...value, integrationID: text(value.integrationID) ?? integration })
  }
  return legacy
}

function integrationOf(entry: Json): string | undefined {
  return (
    text(entry.integrationID) ??
    text(entry.integration) ??
    text(entry.providerID) ??
    text(entry.provider)
  )
}

function entryValue(entry: Json): Json | undefined {
  return isRecord(entry.value) ? entry.value : undefined
}

/** Key material lives at `entry.value.key` (Credential.Key in the CLI schema).
 *  src/discovery.ts maps `resolved.key` to `Account.token`, and src/quota.ts
 *  turns that into `authorization: Bearer <token>`. The legacy auth.json map
 *  uses `type: "api"` for the same thing. */
function keyType(entry: Json): string | undefined {
  const type = text(entryValue(entry)?.type) ?? text(entry.type)
  return type?.toLowerCase()
}

function keyMaterial(entry: Json): string | undefined {
  return text(entryValue(entry)?.key) ?? text(entry.key)
}

/** src/discovery.ts reads orgID from resolved credential `metadata.orgID`. */
function orgIDOf(entry: Json): string | undefined {
  const metadata = entryValue(entry)?.metadata ?? entry.metadata
  if (isRecord(metadata)) {
    for (const field of ["orgID", "orgId", "organizationID", "organizationId", "org_id"]) {
      const value = text(metadata[field])
      if (value) return value
    }
  }
  return text(entry.orgID)
}

function maskID(id: string, fallback: string): string {
  const base = id.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 8)
  return base.length > 0 ? base : fallback
}

function collectCredentials(raw: unknown): { credentials: Credential[]; skipped: string[] } {
  const credentials: Credential[] = []
  const skipped: string[] = []
  const used = new Set<string>()
  let index = 0
  for (const entry of exportEntries(raw)) {
    index += 1
    const integration = integrationOf(entry)
    if (!integration || integration.toLowerCase() !== INTEGRATION) continue
    const type = keyType(entry)
    if (type !== "key" && type !== "api") continue
    const id = text(entry.id) ?? text(entry.credentialID) ?? `account-${index}`
    const maskedId = uniqueMask(maskID(id, `account-${index}`), used)
    const key = keyMaterial(entry)
    if (!key) {
      skipped.push(`#${index} ${maskedId}: opencode-go ${type} credential has no "value.key" string`)
      continue
    }
    credentials.push({ id, maskedId, key, ...(orgIDOf(entry) ? { orgID: orgIDOf(entry)! } : {}) })
  }
  return { credentials, skipped }
}

function uniqueMask(base: string, used: Set<string>): string {
  let candidate = base
  let suffix = 2
  while (used.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  used.add(candidate)
  return candidate
}

async function protectScratch(): Promise<void> {
  await mkdir(SCRATCH, { recursive: true })
  const file = join(SCRATCH, ".gitignore")
  const wanted = ["auth-export.json", "captures/", "data/"]
  const current = existsSync(file) ? await readFile(file, "utf8") : ""
  const lines = current.split(/\r?\n/)
  const missing = wanted.filter((entry) => !lines.includes(entry))
  if (missing.length === 0) return
  const prefix = current.trimEnd().length > 0 ? `${current.trimEnd()}\n` : ""
  await writeFile(file, `${prefix}${missing.join("\n")}\n`)
}

async function loadCredentials(): Promise<Credential[]> {
  const inline = process.env.OPENCODE_AUTH_EXPORT
  const body =
    inline && inline.trim().length > 0
      ? inline
      : existsSync(EXPORT_FILE)
        ? await readFile(EXPORT_FILE, "utf8")
        : undefined
  if (body === undefined) {
    throw new Error(
      "no auth export found: set OPENCODE_AUTH_EXPORT or provide an ignored tmp/auth-export.json",
    )
  }
  let raw: unknown
  try {
    raw = JSON.parse(body)
  } catch {
    throw new Error("auth export is not valid JSON")
  }
  const { credentials, skipped } = collectCredentials(raw)
  for (const line of skipped) console.log(`warn: ${line}`)
  return credentials
}

function namedWindows(snapshot: QuotaSnapshot): Array<[string, QuotaWindow]> {
  const rows: Array<[string, QuotaWindow]> = []
  if (snapshot.rolling) rows.push(["rolling", snapshot.rolling])
  if (snapshot.weekly) rows.push(["weekly", snapshot.weekly])
  if (snapshot.monthly) rows.push(["monthly", snapshot.monthly])
  return rows
}

function resetLabel(window: QuotaWindow): string {
  return window.resetsAt === null ? "n/a" : new Date(window.resetsAt).toISOString()
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function report(index: number, maskedId: string, status: number, ok: boolean, body: string): void {
  if (status === 0) return // request failure already reported
  console.log(`#${index} ${maskedId} HTTP ${status} ${ok ? "ok" : "failed"}`)
  if (!ok) return
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    console.log(`   body is not JSON (${body.length} bytes)`)
    return
  }
  const snapshot = parseQuota(parsed)
  if (snapshot.error) {
    console.log(`   parser: ${snapshot.error}`)
    return
  }
  for (const [name, window] of namedWindows(snapshot)) {
    console.log(`   ${name}: ${window.percent}% ${window.status} resets ${resetLabel(window)}`)
  }
}

async function capture(credentials: Credential[]): Promise<void> {
  await mkdir(CAPTURES_DIR, { recursive: true })
  console.log(`opencode-go usage capture: ${credentials.length} key credential(s)`)

  const perAccount: ManifestAccount[] = []
  for (let index = 0; index < credentials.length; index += 1) {
    const credential = credentials[index]!
    const file = `${index + 1}.json`
    const headers: Record<string, string> = {
      authorization: `Bearer ${credential.key}`,
      accept: "application/json",
      "user-agent": USER_AGENT,
    }
    if (credential.orgID) {
      headers["x-opencode-org-id"] = credential.orgID
      headers["x-org-id"] = credential.orgID
    }

    let status = 0
    let ok = false
    let body = ""
    try {
      const response = await fetch(USAGE_URL, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) })
      status = response.status
      ok = response.ok
      body = await response.text()
    } catch (error) {
      console.log(`#${index + 1} ${credential.maskedId} request failed: ${failure(error)}`)
    }

    if (status !== 0) await writeFile(join(CAPTURES_DIR, file), body)
    perAccount.push({ file, status, ok, maskedId: credential.maskedId })
    report(index + 1, credential.maskedId, status, ok, body)
  }

  const manifest: Manifest = { capturedAt: new Date().toISOString(), perAccount }
  await writeFile(MANIFEST_FILE, `${JSON.stringify(manifest, null, 2)}\n`)
  console.log("raw captures: tmp/captures (manifest.json)")
}

const WINDOW_NAMES = ["rolling", "weekly", "monthly"] as const
const WINDOW_FIELDS = ["status", "percent", "resetsAt"] as const

/** Allowlist one window down to exactly { status, percent, resetsAt }.
 *  Unknown fields (limits, account ids, future API additions) are dropped. */
function allowlistedWindow(raw: unknown): Json | undefined {
  if (!isRecord(raw)) return undefined
  const window: Json = {}
  for (const field of WINDOW_FIELDS) {
    const value = raw[field]
    if (value === undefined || value === null) return undefined
    if (field === "percent" && typeof value !== "number") return undefined
    if (typeof value !== "string" && typeof value !== "number") return undefined
    window[field] = value
  }
  return window
}

/** Rebuild the real `{ usage: { <window> } }` envelope from allowed fields only. */
function allowlistedBody(raw: unknown): Json | undefined {
  if (!isRecord(raw) || !isRecord(raw.usage)) return undefined
  const usage: Json = {}
  for (const name of WINDOW_NAMES) {
    const window = allowlistedWindow(raw.usage[name])
    if (window) usage[name] = window
  }
  if (Object.keys(usage).length === 0) return undefined
  return { usage }
}

async function sanitize(): Promise<void> {
  if (!existsSync(MANIFEST_FILE)) {
    throw new Error("no manifest: run the capture first (bun scripts/capture-usage.ts)")
  }
  let manifest: Manifest
  try {
    manifest = JSON.parse(await readFile(MANIFEST_FILE, "utf8")) as Manifest
  } catch {
    throw new Error("tmp/captures/manifest.json is not valid JSON")
  }
  await mkdir(FIXTURE_DIR, { recursive: true })
  let written = 0

  for (let index = 0; index < (manifest.perAccount ?? []).length; index += 1) {
    const entry = manifest.perAccount[index]!
    if (!entry.ok || !Number.isFinite(entry.status) || entry.status === 0) {
      console.log(`skip account-${index + 1}: status ${entry.status} (only 2xx captures become fixtures)`)
      continue
    }
    let raw: unknown
    try {
      raw = JSON.parse(await readFile(join(CAPTURES_DIR, entry.file), "utf8"))
    } catch {
      console.log(`skip account-${index + 1}: capture is not JSON`)
      continue
    }
    const body = allowlistedBody(raw)
    if (!body) {
      console.log(`skip account-${index + 1}: capture has no allowlisted rolling/weekly/monthly window`)
      continue
    }
    const name = `account-${index + 1}.json`
    const fixture = { _capturedAt: manifest.capturedAt, body }
    await writeFile(join(FIXTURE_DIR, name), `${JSON.stringify(fixture, null, 2)}\n`)
    written += 1
    console.log(`wrote test/fixtures/usage-capture/${name}`)
  }

  console.log(`sanitized fixtures: ${written} (allowlist: usage.{rolling,weekly,monthly}.{status,percent,resetsAt})`)
}

async function main(): Promise<void> {
  await protectScratch()
  if (process.argv.includes("--sanitize")) {
    await sanitize()
    return
  }
  const credentials = await loadCredentials()
  if (credentials.length === 0) {
    throw new Error('no opencode-go key credentials in the auth export (expected entries with integrationID "opencode-go" and value.type "key")')
  }
  await capture(credentials)
  await sanitize()
}

main().catch((error: unknown) => {
  console.error(`capture failed: ${failure(error)}`)
  process.exitCode = 1
})

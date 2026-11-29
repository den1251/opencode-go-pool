// Live-shape tests for REAL usage captures: fixtures in test/fixtures/usage-capture, written
// by tmp/capture-usage.ts; every `now` derives from the fixture (`monthly.resetsAt - 2h`).
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { parseQuota } from "../src/quota"
import { rankFresh, rankKey } from "../src/rotation"
import type { QuotaSnapshot } from "../src/types"
import { account } from "./helpers"

const FIXTURE_DIR = join(import.meta.dir, "fixtures", "usage-capture")
const HOUR = 60 * 60 * 1000
const EPOCH_2020 = 1_600_000_000_000

interface Fixture {
  file: string
  capturedAt: string
  body: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Captures are `{ _capturedAt, body }`; a bare response body is accepted too. */
function loadFixtures(): Fixture[] {
  let names: string[]
  try {
    names = readdirSync(FIXTURE_DIR)
  } catch {
    return []
  }
  return names
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((file) => {
      const parsed: unknown = JSON.parse(readFileSync(join(FIXTURE_DIR, file), "utf8"))
      const capturedAt =
        isRecord(parsed) && typeof parsed._capturedAt === "string" ? parsed._capturedAt : "unknown"
      const body = isRecord(parsed) && "body" in parsed ? parsed.body : parsed
      return { file, capturedAt, body }
    })
}

function windowsOf(snapshot: QuotaSnapshot) {
  return [snapshot.rolling, snapshot.weekly, snapshot.monthly].filter((window) => window !== undefined)
}

const fixtures = loadFixtures()

if (fixtures.length === 0) {
  test.skip("live usage captures (none yet: run opencode auth export + bun tmp/capture-usage.ts)", () => {})
} else {
  describe("live usage captures", () => {
    for (const fixture of fixtures) {
      const snapshot = parseQuota(fixture.body)

      describe(fixture.file, () => {
        test("parses the captured response shape", () => {
          expect(snapshot.error).toBeUndefined()
          const present = windowsOf(snapshot)
          expect(present.length).toBeGreaterThanOrEqual(1)
          for (const window of present) {
            expect(Number.isFinite(window.percent)).toBe(true)
            expect(window.percent).toBeGreaterThanOrEqual(0)
            expect(window.percent).toBeLessThan(10_000)
            expect(typeof window.status).toBe("string")
            expect(window.status).toMatch(/^[a-z][a-z0-9_-]*$/)
            expect(window.resetsAt).not.toBeNull()
            expect(Number.isFinite(window.resetsAt ?? Number.NaN)).toBe(true)
            // Absolute epoch milliseconds, not seconds.
            expect(window.resetsAt ?? 0).toBeGreaterThan(EPOCH_2020)
          }
          expect(Number.isFinite(snapshot.fetchedAt)).toBe(true)
          expect(snapshot.fetchedAt).toBeGreaterThan(EPOCH_2020)
        })

        test("parsing is deterministic", () => {
          const again = parseQuota(fixture.body)
          expect(again.error).toBe(snapshot.error)
          expect(again.rolling?.percent).toBe(snapshot.rolling?.percent)
          expect(again.weekly?.percent).toBe(snapshot.weekly?.percent)
          expect(again.monthly?.percent).toBe(snapshot.monthly?.percent)
          expect(again.monthly?.resetsAt).toBe(snapshot.monthly?.resetsAt)
        })

        test("fixture is sanitized (no headers, no key material)", () => {
          const serialized = JSON.stringify(fixture.body).toLowerCase()
          expect(serialized).not.toContain('"authorization"')
          expect(serialized).not.toContain('"x-opencode-org-id"')
          expect(serialized).not.toContain('"x-org-id"')
          expect(serialized).not.toContain("bearer ")
          expect(serialized).not.toContain("oc_sk")
        })

        const monthlyReset = snapshot.monthly?.resetsAt
        if (monthlyReset !== undefined && monthlyReset !== null) {
          test("rotation ranks the captured quota deterministically", () => {
            const now = monthlyReset - 2 * HOUR
            const fresh: QuotaSnapshot = { ...snapshot, fetchedAt: now }
            expect(rankFresh(fresh, now)).toBe(true)

            const key = account({ id: "account-1", token: "redacted" })
            const first = rankKey(key, fresh, 0, now)
            const second = rankKey(key, fresh, 0, now)
            expect(first.source).toBe("quota")
            expect(first.monthlyResetAt).toBe(monthlyReset)
            expect(first.remaining).toBe(100 - (snapshot.monthly?.percent ?? 0))
            expect(first).toEqual(second)
            expect(rankFresh(fresh, now)).toBe(rankFresh(fresh, now))
            expect(rankKey(key, fresh, 0, now)).toEqual(first)
          })
        } else {
          test.skip("rotation ranks the captured quota deterministically (no monthly resetsAt)", () => {})
        }
      })
    }
  })
}

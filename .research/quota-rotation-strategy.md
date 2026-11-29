# Earliest-monthly-reset account rotation — research + implementation plan (rev 6)

Research only. No source, `dist/`, config, test or README files modified. Repo:
`opencode-go-pool` 0.3.0 (Bun + TypeScript, flat `src/`, committed `dist/`). Legend: **[V]**
verified in code, **[A]** assumption, **[UV]** verified by the user's policy (overrides rev 1).

Decisions: (1) 5 h / weekly / monthly are independent **hard caps**; (2) ranking is strict earliest
monthly reset, tie-break higher remaining percent, then persisted order, with short windows affecting
**eligibility only**; (3) no proactive switching or dwell; (4) failback is inherent at the next
allowed transition, not on standby recovery alone; (5) prompt-cache cost is not a factor; (6) the
only multi-process work is a stale-snapshot guard in the new ranking path. The provider enforces
hard limits; the plugin's dispatch policy is advisory on OpenCode 2.3.2 (§14).

## 1. Current mechanism (verified)

**State.** Routing state lives in the `setup(ctx)` closure (`src/server.ts#L154-192`). Two
process-global registries keyed by data dir share request/usage attribution and dashboard instances,
not routing caches (`#L109-149`, `#L770-802`). Accounts, quota, cooldowns and switches are per closure:
`accounts` from `reloadAccounts()` at startup and on rediscovery
(`#L334-359`) via `discoverAccounts()` (`src/discovery.ts#L42-112`; dedupe by orgID, then
SHA-256(token) prefix); `state = { order, disabled, activeID }` from `accounts.json`
(`src/types.ts#L41-47`, `reconcileAccounts()` `src/state-store.ts#L10-40` filters to available IDs,
appends new IDs last, repairs `activeID`); `quotas`, `cooldowns`, and `switches` initially load at
`src/server.ts#L178-180`. `accounts.json` is re-read on **every** selection (`#L380-382`) without a
lock; reconcile and active updates are locked (`src/state-store.ts#L10-53`).

**Selection.** `selectAccount()` `src/selection.ts#L39-80`: candidates = `orderedAccounts` minus
`exclude` minus `disabled` (`#L42-44`); if `activeID` is a candidate it is refreshed via
`ensureQuota` (the server passes `refreshQuota`) and returned when usable (`#L46-53`, `"active"`);
else candidates are walked in persisted order and the first usable wins (`#L57-70`, `"quota"` or
`"fallback"`); none ⇒ `"exhausted"` with `nextReset` = earliest future reset over all windows
(`#L71-79`). `accountUsable()` (`#L24-37`) rejects disabled, cooldown, `401|403` errors and
`isExhausted(quota, switchAtPercent)`; a missing snapshot counts as usable. Active is sticky until
unusable; the only manual levers are `accounts.json` order and `disabled[]` (no RPC/UI edits them;
the dashboard is read-only apart from refresh/clear, `src/dashboard.ts#L40-78`).

**Quirks [V].** The `"cooldown"` reason at `src/selection.ts#L62` is unreachable (cooldowns are
already excluded by `accountUsable`), and `selectAccount` mutates the caller's `quotas.accounts`
(`#L50`, `#L60`).

**"active".** A persisted preference, not a lease: `status.accounts[].active` is
`state.activeID === id` (`src/status.ts#L47`), while other instances may hold a different in-memory
view. `select()` persists `activeID` and attempts to append a `SwitchEntry` on a reported change
(`src/server.ts#L392-405`, `src/types.ts#L128-133`). Discovery can repair `activeID` without logging a switch.

**Request/failover.** `onRequest` (`src/server.ts#L415-470`) rewrites auth/URL and keeps a replay
template. If selection finds nobody, it still uses the active/first discovered account, or leaves the
request unchanged when none exist (`#L423-440`). `onResponse` (`#L472-538`) captures success or, on
`401/403/429`, marks failure and retries with an attempted-ID exclusion; unrelated statuses and
retry failures have separate paths. Synthetic `429 go_pool_exhausted` paths: `#L476-478`, `#L534-537`,
`#L894-905`. `markFailure` uses `limitingReset ?? retry-after ?? now+5min` (429), or 15 min
(401/403; `#L547-562`). The proposed hook leaves these paths unchanged; see §14 for the hard-cap gap.

## 2. Quota data available

**API [V].** `GET {usageURL}` (default `https://opencode.ai/zen/go/v1/usage`, `src/config.ts#L52`)
with Bearer auth and `x-opencode-org-id`/`x-org-id` when `orgID` exists (`src/quota.ts#L11-19`);
timeout `requestTimeoutMs` (default 5000, min 500, `src/config.ts#L64`; `src/quota.ts#L21-22`); non-OK ⇒ `{fetchedAt, error}` with
distinct 401/403 strings (`#L25-27`). Parsed body (`#L38-51`):
`{ usage: { rolling?, weekly?, monthly? } }`, each `W = { status, percent, resetsAt }`.
`resetsAt` accepts epoch seconds (`<1e10` ⇒ ×1000), epoch ms, or a `Date.parse`-able string
(`#L66-73`) — always **absolute**; relative seconds would read as ~1970 and count as already reset
(`src/quota.ts#L95`). Missing `usage` and no recognized window objects are errors (`#L38-49`).
`limited = status === "rate-limited" || percent >= 100` (`#L61`). **[A]** the live service returns
all three windows with non-null `resetsAt` (examples: `test/quota.test.ts#L8-22`,
`test/server.test.ts#L150-156`); other fixtures explicitly omit windows or use null (`test/quota.test.ts#L24-45`).
**Not available:** plan name, tier, dollar allowance, anniversary, request counts — `percent` is the
only scale and is account/org-wide.

**Hard caps [UV].** The windows are independent caps for their own periods: exhausting weekly blocks
the account until the weekly reset **even with 5 h headroom**, and monthly leftover can become
unburnable when a short window binds. "Any window limited ⇒ ineligible" is therefore the rule, and it
is what `isExhausted` implements (`src/quota.ts#L92-100`, skipping windows whose `resetsAt` passed).
Rolling `"ok"` and weekly limited is a valid combination, not a cache error. **[A]** If the provider
blocks but the cache misses the binding window, a 429 triggers a forced refresh; the cooldown uses the
latest future reset among detected limited windows (`src/quota.ts#L109-116`, `src/server.ts#L547-554`),
otherwise Retry-After or five minutes. It is not necessarily the weekly reset.

**Persistence/freshness.** `quota.json = {version:1, accounts:{[id]:QuotaSnapshot}}`
(`src/types.ts#L10-21`), written after each fetch under `withLock(dir,"quota")`
(`src/cache-store.ts#L9-11`, `src/server.ts#L315-320`), **whole file from the writer's in-memory map**.
Fresh = `now − fetchedAt < refreshSeconds*1000`, default 60 s (`src/quota.ts#L80-82`,
`src/config.ts#L59`); no periodic quota polling. Refresh happens in `select()`, after success
(`src/server.ts#L481-485`, `#L515-522`, `#L540-545`), on 429 (`#L551`), on `reloadAccounts()`
(`#L355`, fire-and-forget) and via dashboard/RPC refresh (`#L293-298`, `#L788-792`). A failed fetch
replaces the old snapshot with `{fetchedAt, error}` (`#L315-319`); `isExhausted` returns false for errors (`src/quota.ts#L93`) and
`accountUsable` only rejects 401/403 (`src/selection.ts#L35`), so a transient 500 makes an account
"usable, unknown".

**Monthly reset.** [V] Ranking can read `monthly.resetsAt` without a second API. The value may be
`null` or absent on error; quota helpers ignore elapsed timestamps for exhaustion/next reset.
[A] The provider reports the next boundary; an elapsed timestamp does not tell us current percent
or the next deadline. A null deadline differs for eligibility: it does not expire a limit.

**Allowance [V].** `usage.opencode.allowance` per captured response (`src/usage.ts#L33-36`), summed
from the local ledger (`src/ledger.ts#L95-110`; surfaced at `src/status.ts#L52-53`), measures consumed
plan dollars for captured requests, not the account cap (`README.md#L53-61`). It cannot establish plan sizes.

## 3. Eligibility vs ranking (the model)

**Eligibility** = may serve now; reuses `accountUsable(id, state, quotas, cooldowns, threshold, now)`
(`src/selection.ts#L24-37`). No disabled ID, live cooldown, 401/403 error, or limited/threshold-reaching
window whose deadline is future **or null**. Elapsed windows do not block (`src/quota.ts#L92-100`).
**Ranking** = `monthly.resetsAt` ascending, then `100 − monthly.percent` descending, then persisted
order; short windows never enter the key. [UV] Establish rank at cold start once fresh monthly data
is available. Thereafter rank for routing only on active ineligibility or monthly reset evidence:
an elapsed deadline or a drop between fresh monthly samples. Standby recovery, discovery and
exact-tie score changes alone cannot preempt a healthy active.

## 4. Recommended algorithm

### 4.1 Rank key

```
ageValid(fetchedAt, now) = finite(fetchedAt) and finite(now - fetchedAt) and fetchedAt <= now
probeStale(snapshot, now) =
    snapshot exists and ageValid(snapshot.fetchedAt, now)
    and now - snapshot.fetchedAt >= STALE_SNAPSHOT_MS

rankFresh(snapshot, now) =
    snapshot exists and snapshot.error is undefined
    and ageValid(snapshot.fetchedAt, now) and now - snapshot.fetchedAt < STALE_SNAPSHOT_MS
    and snapshot.monthly exists and monthly percent and deadline are finite numbers
    and snapshot.monthly.resetsAt > now          // a past deadline = reset happened, calendar unknown

remaining(c) = 100 - c.snapshot.monthly.percent            # used for ranking only on tier 0
rank(c, now) = rankFresh(c.snapshot, now)
        ? (0, c.snapshot.monthly.resetsAt, -remaining(c), orderIndex)
        : (1, 0, 0, orderIndex)          // stale / missing / error / past reset
```

Tier 0 precedes tier 1; within tier 1 persisted order is the only ranking key. Require finite reset
and percent for tier 0 (the parser does this, but the disk cache loader does not validate individual
snapshots, `src/quota.ts#L53-77`). A past deadline is not extrapolated by +30 days. Treat a future
`fetchedAt` (backward clock step or skewed cache writer) as rank-unknown, not as age-stale for probes.
An elapsed reset also fails `rankFresh` but isn't itself an age test. Neither predicate changes
`quotaFresh`. `STALE_SNAPSHOT_MS = 15 * 60_000` (§7); `fetchedAt` is the only age field
(`src/types.ts#L10-16`).

**Candidate filter:** use one helper over `orderedAccounts`: always remove disabled IDs; also remove
IDs in `exclude` when supplied. Status calls the same ranking helper without a request exclusion.

### 4.2 Transition gate and bounded probes [UV]

```
selectEarliestReset(input):
  clock() = input.now ?? Date.now()
  previousID = state.activeID
  candidates = rotationCandidates(input)           # §4.1 filter
  active = candidates.find(id == previousID)
  cold = input.memory is undefined
  incumbentMemory = input.memory only if input.memory.id == previousID
  observedActiveDeadlines = finite deadlines from incumbentMemory.monthlyResetAt and active's cached monthly window
  eligible(active, now) = active exists and accountUsable(active.id, ..., now)
  elapsed(now) = latest observed active deadline at/before now, above handledResetThrough, else null
  dropped = false
  observe(now):                                      # initial cache and after each await
      collect fresh monthly observations and any finite current active deadline
      if !cold and active exists and freshDrop(input.memory.monthlyByID.get(active.id), current active snapshot, now):
          dropped = true
  due(now) = elapsed(now) is not null or dropped

  now = clock()
  observe(now)
  if !cold and eligible(active, now) and !due(now):
      await runQuotaHook(ensureQuota, active)       # normal throttle, no forced probe
  now = clock()
  observe(now)
  if !cold and eligible(active, now) and !due(now): return finish(active, "active", now)

  probed = empty ID set
  while exclude is empty/absent and probeQuota exists and probed.size < MAX_TRANSITION_PROBES:
      now = clock()
      observe(now)
      if !cold and eligible(active, now) and !due(now): return finish(active, "active", now)
      row = first in rankCandidates(input, now) with
            ID not in probed, no live cooldown, and
            (probeStale(row.snapshot, now) or hasElapsedWindow(row.snapshot, now)
             or (cold and row.source in ["missing", "error"]))
      if no row: break
      probed.add(row.account.id)
      await runQuotaHook(probeQuota, row.account)  # force = true; each attempt spends one slot

  now = clock()
  observe(now)
  if !cold and eligible(active, now) and !due(now): return finish(active, "active", now)
  ranked = rankCandidates(input, now)
  usableRows = ranked filtered by accountUsable(..., now)
  if cold and no usable tier-0 row and eligible(active, now):
      return finish(active, "active", now, provisional = true)
  picked = first row in usableRows
  if no picked: return exhausted result with unchanged memory and earliestFutureReset(candidates, now)
  apply §4.3 to picked, if reachable
  reason = "active" if picked.account.id == previousID
           else "fallback" if active not in candidates
           else "quota" if !eligible(active, now)
           else "reset" if !cold and due(now)
           else "rank"                             # cold-start tier-0 ranking only
  return finish(picked.account, reason, now, provisional = cold and picked is tier 1)
```

**Cold start on unknown data [UV].** `memory === undefined` allows cold ranking even when discovery
already set `activeID`. If no tier-0 candidate can serve, retain an eligible persisted active
(`"active"`, `changed:false`, no state/switch write); otherwise a usable tier-1 fallback is provisional.
Do not create memory from either provisional result: a latched null deadline can strand that choice
until the next monthly boundary. The next selection remains cold and can rank when startup refresh
or bounded probes provide real deadlines. Retention alone (Bella) skips learning/ranking; probing
alone (Boris) still permits churn if no deadline is learned. Both rules are needed.

**Results and reset memory.** `finish` supplies `account`, persisted `previousID`, `changed` as
`account.id !== previousID`, reason and `nextReset:null`. A nonprovisional result records the chosen
ID, its current finite monthly deadline (preserve last known for that same ID on missing/error),
and `handledResetThrough`. For the same incumbent, advance the watermark to the latest elapsed
deadline seen or already consumed; for a different ID initialize it to that ID's current deadline
only if already elapsed, otherwise null. This prevents repeated ranking on one elapsed boundary
when the incumbent wins. Deadline/watermark metadata only applies to the matching active ID.
Exhaustion returns `account:undefined`, persisted `previousID`, `changed:false`, `"exhausted"`,
unchanged memory and min `nextReset(snapshot, now)` over candidates ignoring null
(`src/selection.ts#L71-79`).

**Percent-drop evidence [UV].** `monthlyByID` holds each discovered ID's latest observed tier-0
monthly `{ percent, fetchedAt }`. `observe` collects samples from the current candidate set, including
standbys, at the initial read and subsequent decision passes. After a successful nonprovisional
selection (retained or switched, including retry), commit the newest observed sample per ID by
`fetchedAt` and drop entries for no-longer-discovered IDs. Preserve older stored samples when a row
is missing, stale, or errored; they cannot qualify beyond the guard. Provisional/exhausted results and
background refreshes do not commit samples. Compare only the active ID's **prior committed** sample
against its current snapshot, never compare two observations collected within a cold invocation.

`freshDrop` requires a prior sample still aged `0 <= now − fetchedAt < STALE_SNAPSHOT_MS`,
a current `rankFresh` snapshot with strictly newer `fetchedAt`, and `current.monthly.percent <
prior.percent`. Any strict decrease qualifies; no epsilon, to avoid hiding small real resets.
Equal rounded values cannot trigger; a real downward correction can be a false positive (a
documented heuristic, not proof of provider rollover). Latch qualifying evidence for the current
invocation; the next successful nonprovisional result commits newer observed samples even if a
later probe errors, so the same decrease cannot retrigger on the next request. A resulting switch
from a usable active logs existing `"reset"`; ineligibility keeps existing reason precedence.
No comparison against stale/error data, across IDs, or on cold start. This works whether the
deadline is fixed-anniversary or slides forward; it requires comparable fresh data, not a calendar
assumption.

**Probe predicate.** Use `probeStale`, `hasElapsedWindow` (any finite non-null `resetsAt <= now`),
or the cold `"missing"`/`"error"` exception. Short windows only validate eligibility; they never open
the gate or change rank keys. Invalid/future age alone does not force a fetch. Honor live cooldown
even on cold start. Outside cold start, missing/fresh errors are not by themselves probe triggers.
A non-empty `exclude` disables all forced selection probes, not just probes of excluded accounts.

**Order, failure and budget.** Walk the entire current rank order for probes: tier 0 uses monthly
rank; tier 1 uses persisted order. Re-rank and sample clock after each await. Do not stop probing
merely because a fresh eligible winner is visible; a due/old contender may outrank it after refresh.
The existing fetch converts timeout/HTTP failures into error snapshots: 401/403 remain ineligible;
other errors become eligible tier 1 under existing eligibility rules, not trusted monthly data.
`runQuotaHook` is a no-op if its hook is absent; on rejection or undefined return, keep current
cache and continue (a forced attempt still counts). If the hook returns a snapshot, install it only
if that cache slot still equals the reference from before the await; the server already publishes
results, but injected unit hooks may only return them. After two attempts, use best-known
order: first eligible tier 0, then first eligible tier 1 by persisted order, even if unprobed; no
additional refresh to validate that fallback. Bounded I/O cannot guarantee the true earliest deadline
or current eligibility among unknowns. Normal incumbent refresh may precede these two forced probe
attempts if it detects the transition; existing `inFlight` may coalesce a probe
(`src/server.ts#L306-325`). No timers; decision-time clock samples do not eliminate dispatch races.

### 4.3 Tie stabiliser (exact equal deadlines only)

After choosing a ranked winner, but before computing `reason`/`changed`, keep the usable active
only if both it and the distinct winner are tier 0, their `resetsAt` are **identical**, and
`gap = winner.remaining − active.remaining` satisfies `0 ≤ gap < TIE_KEEP_ACTIVE_PP` (1 pp).
Reachable only on cold ranking or reset evidence with two eligible tier-0 rows on the same
deadline; never on an ineligibility switch or closed gate. Suppression returns `"active"` and
`changed:false`. A gap of exactly 1 pp is not suppressed.

### 4.4 Types and signatures (exact)

Repo conventions: exported `interface`s (plus `type` for unions), no `readonly` members, `?` for
optional fields, `| null` for explicitly absent values (`QuotaWindow.resetsAt`, `src/types.ts#L3-8`),
`| undefined` on result fields (`SelectResult`, `src/selection.ts#L16-22`). Existing shapes are
reused; no parallel account/quota/cooldown types. `tsconfig.json#L9-16` enables `strict` and
`noUncheckedIndexedAccess`, not `exactOptionalPropertyTypes`; `tmp/` is outside the normal typecheck.
Cache lookups can be undefined; narrow `monthly`, `resetsAt`, `remaining`, and `.find()` results
explicitly. A boolean `rankFresh()` alone does not narrow a TS object or scalar.

```ts
// src/types.ts
export type RotationSource = "quota" | "stale" | "missing" | "error" | "reset-passed"

export interface RotationAccountView {
  id: string
  monthlyResetAt: number | null
  remaining: number | null
  position: number
  source: RotationSource
}

export interface RotationView {
  strategy: "earliest-reset"
  asOf: number
  accounts: RotationAccountView[]
}

export interface PluginOptions { strategy?: "sticky" | "earliest-reset" } // existing fields unchanged
export interface Status { rotation?: RotationView }                      // existing fields unchanged

// src/status.ts — also add RotationView to its type imports
export interface StatusInput { rotation?: RotationView; asOf?: number } // existing fields unchanged

// src/selection.ts — composition change only, no runtime change
export interface SelectResult {
  account: Account | undefined
  previousID: string | undefined
  changed: boolean
  reason: "active" | "quota" | "cooldown" | "fallback" | "exhausted" | "reset" | "rank"
  nextReset: number | null
}

// src/rotation.ts — signature sketch (declare for illustration; implement real bodies)
import type { Account, QuotaSnapshot, RotationSource, RotationView } from "./types"
import type { SelectInput, SelectResult } from "./selection"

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

export declare function rankFresh(snapshot: QuotaSnapshot | undefined, now: number): boolean
export declare function probeStale(snapshot: QuotaSnapshot | undefined, now: number): boolean
export declare function rankKey(account: Account, snapshot: QuotaSnapshot | undefined, index: number,
                                 now: number): RankedAccount
export declare function rankCandidates(input: SelectInput, now: number): RankedAccount[]
export declare function toRotationView(ranked: RankedAccount[], asOf: number): RotationView
export declare function selectEarliestReset(input: RotationInput): Promise<RotationResult>
```

`RotationInput` extends `SelectInput` with explicit closure memory and an optional forced callback;
`RotationResult` extends `SelectResult`, so shared persistence needs no cast. `probed: Set<string>` is
per invocation, never persisted or shared with retries. `rankCandidates` uses only the common input
and is the single implementation of §4.1 (synchronous, no I/O);
`toRotationView` strips `account`/`snapshot`, so `status.json` carries only the scalar view fields.

`source` precedence (first match): no snapshot ⇒ `"missing"`; defined `snapshot.error` ⇒ `"error"`;
invalid/future/≥15 min old `fetchedAt` ⇒ `"stale"`; absent `monthly`, null/non-finite deadline or non-finite
percent ⇒ `"missing"`; `resetsAt <= now` ⇒ `"reset-passed"`; else `"quota"`. `rankFresh` and `rankKey`
must use the same classification. `remaining` = `100 − monthly.percent` when finite, else `null`
(do not clamp the comparison; parser accepts finite out-of-range numbers). `monthlyResetAt` is the
reported finite deadline or null, including for stale/passed rows. `rankKey.position` starts as
persisted-order index; `rankCandidates` sorts a new array and assigns zero-based sorted positions.
Compare deadline and remaining only on `"quota"` rows, with explicit null checks or narrowed locals.

### 4.5 Hook point: exact `select()` diff

Current body, verbatim (`src/server.ts#L380-409`):

```ts
    async function select(exclude?: ReadonlySet<string>) {
      const current = (await loadAccountState(files.accounts)) ?? state
      state = current
      const result = await selectAccount({
        accounts,
        state,
        quotas,
        cooldowns,
        threshold: config.switchAtPercent,
        ...(exclude ? { exclude } : {}),
        ensureQuota: (account) => refreshQuota(account),
      })
      if (result.account && result.changed) {
        state = await setActiveAccount(files.accounts, directory, result.account.id)
        const from = accounts.find((item) => item.id === result.previousID)
        const entry: SwitchEntry = {
          ts: Date.now(),
          from: from?.label ?? null,
          to: result.account.label,
          reason: result.reason,
        }
        switches = [...switches, entry]
        await appendSwitch(files.switches, entry).catch((error) => logger.error("failed to persist switch", error))
        logger.info(`switched to ${result.account.label}`, { reason: result.reason })
        scheduleStatus(30)
      }
      if (result.account) lastError = undefined
      else if (accounts.length > 0) lastError = "all OpenCode Go accounts are exhausted"
      return result
    }
```

Changed version (shared write/log/error block unchanged). Queue only the new strategy, through
state load, selection, shared commit and closure-memory write. This prevents overlapping hooks in
one setup from both treating themselves as the first selection; it does not coordinate instances:

```diff
+    let rotationMemory: RotationMemory | undefined
+    let rotationTail: Promise<void> | undefined
+
-    async function select(exclude?: ReadonlySet<string>) {
+    function select(exclude?: ReadonlySet<string>) {
+      if (config.strategy !== "earliest-reset") return selectOne(exclude)
+      const next = (rotationTail ??= Promise.resolve()).then(() => selectOne(exclude))
+      rotationTail = next.then(() => {}, () => {})
+      return next
+    }
+
+    async function selectOne(exclude?: ReadonlySet<string>) {
       const current = (await loadAccountState(files.accounts)) ?? state
       state = current
-      const result = await selectAccount({
+      const input: SelectInput = {
         accounts,
         state,
         quotas,
         cooldowns,
         threshold: config.switchAtPercent,
         ...(exclude ? { exclude } : {}),
         ensureQuota: (account) => refreshQuota(account),
-      })
+      }
+      const rotation = config.strategy === "earliest-reset"
+        ? await selectEarliestReset({
+            ...input,
+            memory: rotationMemory,
+            ...(!exclude?.size ? { probeQuota: (account: Account) => refreshQuota(account, true) } : {}),
+          })
+        : undefined
+      const result = rotation ?? await selectAccount(input)
       if (result.account && result.changed) {
         state = await setActiveAccount(files.accounts, directory, result.account.id)
         const from = accounts.find((item) => item.id === result.previousID)
         const entry: SwitchEntry = {
           ts: Date.now(),
           from: from?.label ?? null,
           to: result.account.label,
           reason: result.reason,
         }
         switches = [...switches, entry]
         await appendSwitch(files.switches, entry).catch((error) => logger.error("failed to persist switch", error))
         logger.info(`switched to ${result.account.label}`, { reason: result.reason })
         scheduleStatus(30)
       }
+      if (rotation) rotationMemory = rotation.memory
       if (result.account) lastError = undefined
       else if (accounts.length > 0) lastError = "all OpenCode Go accounts are exhausted"
       return result
     }
```

Imports to add in `src/server.ts`: `import type { SelectInput } from "./selection"` and
`import { rankCandidates, selectEarliestReset, toRotationView, type RotationMemory } from "./rotation"`; keep the existing
`selectAccount` import for the sticky branch. `previousID`/`changed` come from the strategy function,
so `setActiveAccount`, `from`, `SwitchEntry`, `switches`, `appendSwitch`, `logger.info`,
`scheduleStatus(30)` and `lastError` share the same code. Result types require no cast; sticky
writes remain unchanged for identical inputs and timing, while new-strategy result values may differ.
Queue promise initializes only in the earliest-reset branch; sticky does not enter the queue,
create a probe callback, execute the gate or write rotation memory.

`exclude` is passed to both selectors; §4.1 supplies the candidate set for all new-strategy operations.
A non-empty set omits the forced probe callback; §4.2 also guards it for direct callers.
A retry must not reselect its failed ID or log its switch
as `from: null` merely because that ID was excluded. `select()` re-reads `accounts.json` per call
(`src/server.ts#L381-382`); `makeStatus()` remains synchronous and must not call the selector.

### 4.6 Status wiring

No closure cache. Compute a read-only ranking in `makeStatus()` (`src/server.ts#L249-265`) only
for `"earliest-reset"`: `const asOf = Date.now()` in that branch, then
`toRotationView(rankCandidates({ accounts, state, quotas, cooldowns, threshold: config.switchAtPercent }, asOf), asOf)`.
Pass `{ rotation, asOf }` via a conditional spread into `buildStatus` (`src/status.ts#L17-34`, `#L58-72`).
Use `const now = input.asOf ?? Date.now()` there for `generatedAt` and row eligibility/cooldown.
Only serialize `rotation` when present; `asOf` remains nested within the view. Sticky executes no
extra clock call, sort, I/O or timer. Apply §4.1's filter with no request exclusion; cooldown/quota
blocks do not hide rows. `position` cannot be derived from the order of `Status.accounts`: the view
sorts and drops disabled rows. Beyond these intentional differences, normal discovery can cause a
transient ID mismatch only between publishing discovered accounts and reconciling their order
(`src/server.ts#L337-353`; `src/status.ts#L35-37`). Position does not predict the next selected ID.

`asOf` means observation time, not last routing decision. `makeStatus()` can run before any selection
(initial write `src/server.ts#L822-828`, registered RPC/dashboard `#L288-300`, `#L781-791`). It reflects
local changes from reload, quota completion and manual refresh as soon as they appear in the closure;
startup quota refresh is asynchronous, so early views can be missing/stale. Directory/options are fixed
per setup (`#L155-158`); a new directory gets a new closure. No external disk reread or status timer
added. Same-directory reused dashboards keep the creating instance's callbacks (`#L770-802`), so
dashboard instances need not agree with another setup's RPC. No dashboard/CLI rendering change.

## 5. Alternatives considered / rejected

- **Pressure `P = (100 − percent)/hoursToReset`.** Needs proactive preemption (ruled out);
  independent hard caps constrain burn rate, but the repo cannot establish total consumption under
  different schedules. It also compares percentages across unknown plan sizes. Its residual
  benefit (prefer more-at-risk on equal deadlines) survives as the tie-break.
- **Projected shortfall / feasibility modelling.** The quota snapshot supplies no cap-ratio data.
- **Round-robin / least-used, dwell and prompt-cache affinity.** Round-robin ignores deadlines and
  may strand quota; time-based dwell and prompt-cache affinity are outside the agreed policy.

## 6. Worked examples

**6.1 Staggered resets (1st vs 15th).** Today the 28th: A resets on the 1st (3 d), B on the 15th
(17 d) ⇒ A serves first if both deadlines are known and fresh. A monthly 100 % at 1st−ε ⇒ B. If A
is refreshed on/after the 1st, its next deadline can fall after B's. Then after B's reset, A is the
deadline winner if deadlines are current. B's reset opens the gate; bounded probes can refresh A
before ranking, but cannot guarantee it if unknown after the budget.

**6.2 5 h exhaustion + return.** A rank 1, 95 % monthly, rolling 100 % (reset in 2 h) ⇒ ineligible;
B serves. After 2 h `rolling.resetsAt <= now`, so `isExhausted` skips the window
(`src/quota.ts#L95`). A's recovery does not preempt a usable B. At B's next allowed transition,
A's old/due snapshot can be probed. A null reset does not expire a limit or qualify as due on its own.

**6.3 Weekly exhaustion despite 5 h headroom [UV].** A: 40 % monthly left, weekly 100 % (reset in
3 d), rolling 20 % ⇒ **ineligible**. B can serve. A can become eligible on the weekly reset, but
refresh/rank and switch-trigger policy still govern return. If cached weekly data misses the block,
a 429 forces refresh and cooldown; a known future weekly limit is one input to the cooldown, not
a guarantee of its exact duration.

**6.4 Monthly exhaustion.** A 100 % monthly with reset in 5 d ⇒ ineligible; B serves. If all are
ineligible, `select()` returns `"exhausted"` and performs no switch write, though refreshes can write
quota/status. Its `nextReset` is computed but **not consumed** by the server: synthetic 429 uses the
current active snapshot's earliest future reset across **all** windows (`src/server.ts#L534-537`,
`src/quota.ts#L102-107`), or null in the no-account branch (`src/server.ts#L476-478`).

**6.5 Identical reset dates.** A 50 % used, B 60 % used, same T ⇒ A ranks first (remaining 50 vs 40).
A serves to 60 % used ⇒ equal ⇒ base rank follows persisted order, but either eligible active is
kept at a zero gap if ranking runs. At a 1 pp or larger lead the stabiliser does not apply, but
outside an allowed transition **no score gap** can preempt the usable active.

**6.6 Missing / null `resetsAt`, or error-only snapshot.** No deadline ⇒ tier 1, persisted order,
behind eligible fresh rows in base rank. An all-unknown cold choice is provisional (§4.2).
`{fetchedAt, error}` from a 500/timeout is likewise
tier 1 and **still eligible** unless the error matches 401/403 (`src/selection.ts#L35`) — matching
sticky's eligibility predicate, not its refresh ordering. Tier 1 never compares percents.

## 7. Config

**Convention [V].** Flat camelCase options, defaults applied in `settings()` (`src/config.ts#L55-67`),
`switchAtPercent` uses `clamp()` (`#L69-72`), refresh/timeout use minimums, and other values have
their own defaults, not generic runtime validation. Directory env fallback applies without `dataDir`
(`src/config.ts#L5-22`); owner file precedes configured owner, then env/default (`src/identity.ts#L21-24`).

**Option:** `strategy?: "sticky" | "earliest-reset"`, default `"sticky"`.

- Named `strategy`, not `rotation`: it selects the algorithm, and `"earliest-reset"` says which
  deadline wins, unlike `"deadline"`.
- **No new numeric knobs.** `STALE_SNAPSHOT_MS` and `TIE_KEEP_ACTIVE_PP` are exported constants.
  Rationale: a guard, not a tuning surface; a second TTL next to `refreshSeconds` invites
  contradictory configuration. 15 min is 15× the default 60 s refresh; no verified
  request-to-percentage conversion supports the 1 pp value (user-selected).
- **Stale threshold: 15 minutes, inclusive.** Ranking guard and transition probe trigger; no periodic
  refresh. Error snapshots enter tier 1 immediately. With `refreshSeconds > 900` the normal
  throttle can reuse data too stale for rank; transition probes bypass it when eligible. Outside
  transitions (or on retries) the throttle remains unchanged. Never widen the guard to
  `max(STALE_SNAPSHOT_MS, refreshSeconds * 1000)`.
- Normalize with `strategy: options?.strategy === "earliest-reset" ? "earliest-reset" : "sticky"`
  (preserve the literal union if annotating return shape). No new warning or side effect.

**Backward compatibility target.** Default/explicit sticky use the same selector/input and quota
calls, no gate, memory updates, queue, extra probes or status keys. Dispatch and retry stay unchanged.
Shared state/log writes and status key order stay unchanged. Byte equality for `status.json`,
`switches.json` and `accounts.json` requires identical clock, paths, fixture inputs and event/refresh
ordering; uncontrolled runs naturally differ (`generatedAt`, `ts`, `updatedAt`, quota `fetchedAt`).
Existing tests alone do not prove this property.

## 8. Implementation sequence

Implement the advisory dispatch policy (§14) without changing request/response hooks. Each step is independently typecheckable;
`bun run typecheck` = `tsc --noEmit`, `bun test` runs the suite (`package.json#L39-47`).

0. **Baseline before edits.** Run `bun install --frozen-lockfile` (network install; ignored
   `node_modules`, no lockfile change). Record clean results of `bun run typecheck` and `bun test`;
   stop and record any failure before attributing it to this feature. Create a detached **HEAD**
   worktree and install there with the same frozen command. Run the pinned sticky fixture driver
   against that worktree's `src/server.ts`, not against feature-modified source or `dist/`. Copy the
   raw `status.json`, `accounts.json`, `switches.json`, and quota-request count artifact to
   `test/fixtures/` now (§10); record baseline HEAD and Bun version. Keep the driver reusable for
   step 4 onward. Do not regenerate goldens from feature output.
1. **Types.** `src/types.ts` (`Rotation*` types, `PluginOptions.strategy`, `Status.rotation`),
   `src/status.ts` (`StatusInput.rotation` and `asOf` + conditional spread/clock), `src/selection.ts`
   (widen the reason union). Check: `bun run typecheck`.
2. **Config.** `src/config.ts#L55-67` normalize `strategy`; unknown/undefined ⇒ `"sticky"`; no new
   numeric options. Check: `bun run typecheck`.
3. **Rotation module and unit tests.** `src/rotation.ts` per §4.1-§4.4 and `test/rotation.test.ts`
   (§10). Check: `bun run typecheck`, then `bun test test/rotation.test.ts`.
4. **Hook.** `src/server.ts`: §4.5 diff, including new-strategy-only memory, queue and bounded force callback.
   Check: `bun run typecheck`, then existing tests with `strategy` absent and sticky golden replay.
5. **Reporting.** Compute in `makeStatus()` (§4.6). Check: typecheck plus controlled sticky byte
   comparisons (§10).
6. **Integration tests.** Server/config cases and golden checks (§10). Check: `bun run typecheck`
   and `bun test`.
7. **Docs.** `README.md`: add `"strategy": "sticky"` to the options example (`#L86-100`) and a
   `strategy` table row (`#L102-113`); add a "how accounts are chosen" paragraph qualifying
   `#L39` and `#L80`, and the advisory dispatch/probe-latency note (§14).

**File map.**

| File | Change |
|---|---|
| `src/rotation.ts` **(new)** | §4.4 types/signatures and the §4.1-§4.3 algorithm |
| `src/server.ts` | §4.5 diff, §4.6 status computation; leave dispatch unchanged (§14) |
| `src/types.ts`, `src/status.ts`, `src/selection.ts`, `src/config.ts` | `Rotation*` declarations, `Status`/`StatusInput` fields and conditional output, reason union (type-only), `strategy` normalization |
| `README.md`, `test/*` | option example and row + behaviour/latency note; §10 tests and baseline fixtures |

**Do not touch:** dispatch/failover for either strategy, `markFailure` `src/server.ts#L547-562` and its cooldown
policy, existing `refreshQuota`/freshness semantics `#L306-326`, `src/cache-store.ts`, quota parsing
(`src/quota.ts`), `src/ledger.ts`, `src/usage.ts`, `src/discovery.ts`, `src/rpc.ts`, `dist/`.
Cross-process persistence/locking redesign is explicitly out of scope.

### 8.1 Release plumbing

- **No `package.json` version bump** as part of the implementation change; it happens at release.
- `dist/` is committed build output: **not rebuilt** during implementation. Only `bun run build`
  (`build:server`, `build:rpc`, `build:tui`, `build:gui`) regenerates it; publishing instructions
  call it at release (`README.md#L251-259`) and `prepack` also invokes it (`package.json#L47`).
  Package exports point at `dist/` (`#L23-35`), so checkout installs using those exports won't pick
  up the feature without a build; source tests import `src/` directly.
- README scope is step 7; keep dispatch and latency qualifications (§14).
- **Done means `bun run typecheck` and `bun test` both pass**, plus sticky artifact-byte checks;
  `bun run build` is a release step, not a merge criterion.

## 9. Reporting surface

`Status.rotation` (§4.6) is the only new status field, omitted under sticky. It reports base rank,
not whether the gate is open, probe count or the next account. Memory and probe budget are not
serialized. A change from a usable incumbent on elapsed deadline or fresh monthly drop logs `"reset"`;
changing a usable incumbent on cold-start rank alone logs `"rank"`; `"quota"` and `"fallback"` keep
their transition meanings (§4.2). Retention, exhaustion and probes alone do not append switches.
`SwitchEntry.reason` is a free-form `string` (`src/types.ts#L128-133`), so no migration or new RPC.

## 10. Testing strategy

**Unit (`test/rotation.test.ts`).** Inject `SelectInput.now`, memory and separate async
`ensureQuota`/`probeQuota` stubs; fixture
`fetchedAt` is writable (`src/types.ts#L10-16`). Construct distinct accounts with `account()`
(`test/helpers.ts#L14-24`). Exercise:

1. Cold-start ranking despite persisted `activeID`; staggered +3/+17/+27 day deadlines independent
   of percent/short windows; equal deadlines compare remaining then persisted order; eligible
   incumbent tie gaps of 0, under 1 and exactly 1 pp during an allowed transition.
2. Rolling recovery/earlier new discovery does not preempt a usable incumbent; the same standby can
   win after the incumbent's monthly reset (including a cached newer deadline with old memory).
   Assert reset evidence is consumed if the incumbent wins, including unchanged elapsed deadline.
   Weekly block with rolling headroom, missing monthly with limited rolling, null vs elapsed
   limit, lower `switchAtPercent` with `limited:false`, cooldown and 401/403.
3. All exhausted returns persisted `previousID`, `changed:false`, min future `nextReset` from candidates
   only. Excluded/disabled/absent persisted active retains `previousID`; excluded IDs never refreshed.
4. Three or more due contenders: first probe in tier-0 rank order, then tier-1 persisted order;
   cap at two distinct attempts, rerank and use best-known fallback. Fresh non-due, cooling,
   disabled contenders get no probes; a non-empty exclusion set disables all forced probes.
   At exactly 15 min `rankFresh` fails and `probeStale` passes. Future `fetchedAt` fails both.
   A young reset-passed snapshot fails both but qualifies via `hasElapsedWindow`. Exercise
   `refreshSeconds > 900` in integration so the forced probe still bypasses the normal throttle.
5. Probe error/timeout becomes tier 1 (401/403 remain blocked); rejected/undefined callback
   consumes a slot and leaves cache intact; a probe reporting hard limit disqualifies the row.
   No repeated probe of one ID; missing probe callback yields best-known order without I/O.
6. Boundary while awaiting: injected `now` stays fixed by design; to exercise production resampling
   use a restored `Date.now` spy with a value advanced by an `ensureQuota` stub, or real controlled time.
   Assert no eligibility/ranking computed against a pre-await production timestamp.
7. Restart: at the same post-boundary cache/state, same-ID memory yields a `"reset"` switch;
   dropping memory loses that evidence and allows only cold-start rank (`"rank"` if it switches
   from a usable persisted incumbent). All-tier-1 cold success leaves memory unset.
8. Percent evidence: newer fresh decrease opens the gate even if the deadline slides forward;
   equal/increased percent, equal timestamp, stale prior/current, error and cold do not open it.
   Assert per-ID isolation, pruning and no retrigger after a consumed drop; cover full and partial
   monthly reset, and a drop observed before a later probe error.

**Integration (`test/server.test.ts`).** `mockContext()` supplies key discovery, `queue.push` for
rediscovery, captured request/response hooks and `rpcHandlers.status`/`refresh` (`#L41-104`, `#L231-233`);
there is no clock/quota-cache setter or real host dispatch. Use a per-auth `Bun.serve` quota stub
(`#L136-178`), absolute fixture deadlines, `refreshSeconds: 1` + real waits for expiry (`#L268-295`),
or scoped `Date.now` control with cleanup. `context.options` is inferred as `{}`; verify settings
separately (`test/config.test.ts#L40-49`; cast an intentionally invalid option via `unknown`).

- Test status before first request, after awaited RPC refresh, and after rediscovery. Pin clock and
  assert `generatedAt === rotation.asOf`, including a freshness boundary. Wait for a
  signal/observed state, not a fixed startup sleep if a precise quota ordering matters.
- End-to-end stale case: seed `quota.json` before setup, hold the non-active startup `/usage` reply,
  then assert its old in-memory rank/source; release the reply and assert status/re-ranking. Editing
  the file after setup does not mutate its in-memory `fetchedAt`, and normal startup refresh can
  overwrite a seed. Test staleness/cap/no-op logic directly in the selector too.
- Cold-start regression: seed empty or aged `quota.json` and persist an eligible incumbent whose
  eventual deadline is later. Use three accounts so the first two bounded probes can get errors
  while the third startup fetch remains pending (a probe can coalesce with startup `inFlight`).
  Assert incumbent retained, `accounts.json`
  unchanged after reconcile, no switched entry and no latched memory (prove on next request).
  Release startup replies or let next bounded probes learn both deadlines; next qualifying selection
  picks the earliest eligible account, with at most one real switch and no provisional switch write.
- Retry `exclude` + switch origin and synthetic 429 via the existing hook pattern (`#L293-323`).
  Assert standby recovery alone does not switch; advance the active monthly deadline to allow
  rank-driven failback, accounting for any cooldown created by the provider's earlier 429.
  Assert exhausted dispatch preserves fallback and synthetic-429 behavior (§14), not no-send.
- Queue two overlapping earliest-reset hook calls in one setup with a gated first probe. Verify
  the second sees committed tier-0 memory. Correctness overlap only, not a wall-clock queue SLO.
  Assert at most two serial forced hook calls on a non-excluded transition and zero on a retry;
  document `2 × requestTimeoutMs` probe network budget rather than use flaky wall-clock asserts.
- Use two same-directory `setup()`s with distinct quota stubs (`#L512-598` gives the setup pattern,
  **not** a process/convergence test). Assert each follows its available inputs and the state file
  remains valid; no global convergence guarantee. Controlled overlapping hooks can exercise stale
  `previousID`/last-writer behavior without asserting race-free switch history.
- Sticky goldens: step 0 runs the same driver from a clean HEAD source import and records each
  scenario in `test/fixtures/sticky-baseline/`. Use a stable `dataDir`, seeded machine/owner IDs and
  state, pinned clock/time zone, fixed absolute quota deadlines, controlled quota replies and
  explicit completion barriers. Use separate resettable state per run (same path each run).
  Count stub `/usage` hits in `quota-request-count.json`. Exercise both a switch and no switch
  (seed `switches.json` with `[]` so it exists in both scenarios). Replay omitted and explicit
  `"sticky"` against the recorded bytes/count, not against each other alone.

## 11. Failback analysis (is selection-time re-evaluation sufficient?)

`select()` runs on each qualifying `http.request` and retry (`src/server.ts#L420`, `#L494`).
Failback occurs automatically at the first allowed transition at which the recovered standby is the
best eligible known rank. A short reset, cooldown expiry, or discovery of a better standby cannot
preempt a usable incumbent. A fresh monthly percent drop can open the same gate even if the provider
already advanced the deadline. At an allowed transition probes can discover fresher deadlines but
cannot guarantee best rank among unprobed/unknown rows. No timers or off-request switches.

Restart loses old deadlines and percent observations held only in memory. This can delay that one
pending transition until a cold selection has enough data; the eventual switch may log `"rank"`
rather than `"reset"` because the previous observation cannot be reconstructed. Unknown cold picks
do not close the gate (§4.2). Refresh alone updates cache evidence, not routing.

Idle status files can age, but reload, quota completion, usage, RPC/dashboard, setup and shutdown
also produce status. Live observation ranks closure inputs (§4.6) without changing routing.
Provider 429 remains definitive; see §14 for the dispatch limitation.

## 12. Edge cases and fallbacks

| Case | Handling |
|---|---|
| `monthly` absent / monthly `resetsAt` null | tier 1; still check all available windows, including a limited null-reset monthly window |
| elapsed monthly reset | tier 1; `isExhausted` ignores that window only; not equivalent to null for eligibility |
| snapshot 401/403 | ineligible via `accountUsable` (unchanged) |
| snapshot 5xx/timeout | tier 1, still eligible (unchanged semantics) |
| all tier 1 / single account | at cold start retain eligible persisted active provisionally; otherwise use transition/gate rules; blocked singleton is ineligible |
| disabled / cooldown / `exclude` | §4.1 candidate filter; cooldown checked via `accountUsable` |
| `switchAtPercent` < 100 | still a hard eligibility gate; ranking unchanged |
| new account | appended last on reconcile; earlier deadline changes rank, not routing before a transition (§4.2) |
| same org counted twice (key account has no `orgID`) | dedupe by token still applies; separately fetched duplicate usage may differ |
| restart / manual preference | quota loaded on setup; cold rank once, old memory lost; `order` breaks ties, not a pin |

## 13. Performance and concurrency

Each pass sorts O(N log N); `orderedAccounts` can do O(N²) scans and there is no enforced N ≤ 10
(`src/state-store.ts#L55-63`). Additional refreshes can write quota/schedule status even without
a switch.

**Latency.** Forced transition probes add up to `MAX_TRANSITION_PROBES × requestTimeoutMs`
of quota network wait (≈10 s by default) before first dispatch. The same per-selection budget
would apply on any iteration entered without exclusions; real failover iterations always pass a
non-empty attempted set (`src/server.ts#L489-496`), so add **zero** forced selection probes.
Existing `markFailure` can still force one quota refresh per 429, up to roughly N per failed
request through N accounts, not 2N selection probes. The initial selection's up-to-two probes
stack on that existing cost. The normal throttled incumbent refresh can add one timeout if it
discovers a transition. Budget is network time, not an end-to-end deadline: in-flight work,
quota/state lock waits, filesystem/commit and scheduling add time (`src/server.ts#L306-325,L392-405`;
`src/fs-utils.ts#L33-60`). `rotationTail` serializes selection and commit within one setup. A caller
behind one predecessor can wait through that predecessor's full budget (up to two probe timeouts,
one normal refresh timeout and I/O); behind k callers, waits stack with no fixed queue-wide bound.
Only correctness overlap and call counts are tested (§10), not wall-clock queue latency.

Serialization does not cover other setups, refresh, reload or `markFailure`.
`setActiveAccount` locks the write and re-reads state but
does not validate expected active, membership or disabled status (`src/state-store.ts#L42-53`).
Concurrent instances can undo each other's switch or overwrite a freshly repaired active; replaced
cooldown maps are not seen by an already-captured input. `appendSwitch` is an unlocked disk
read-modify-write (`src/status.ts#L87-91`). No cross-instance convergence claim or redesign.

`quota.json` is read only on setup; most cooldown observations use the closure map, but
`writeCooldown` re-reads and merges under lock (`src/cache-store.ts#L13-29`, `src/server.ts#L554-557`).
Quota writes replace the whole file from memory (`src/cache-store.ts#L9-11`); 15 min guard is
instance-local and does not reconcile two simultaneously fresh, conflicting views. No new timers.

## 14. Host contract and dispatch policy

**[V] OpenCode 2.3.2: no supported request-hook short circuit.** This checkout has no `node_modules`;
`package.json#L50` declares `^2.3.2`, `bun.lock#L199` resolves **2.3.2**, and local `opencode --version`
reported **v2.3.2**. The published npm tarball was unpacked in scratch and matched the lock's SHA-512.
Paths below for the npm artifact are package-relative (review scratch removed):

- `@opencode/plugin@2.3.2` `package.json#L3-4,L15-19` identifies the version and Promise entry point.
  `dist/promise/registration.d.ts#L9-11` declares `(input: Spec[Name]) => Promise<void> | void`;
  `dist/promise/session.d.ts#L86-100,L202-203,L210-212` gives `http.request` a mutable `request: Request`
  but no `response`, result, cancellation field or sentinel; only `http.response` gets `response`.
  `dist/promise/adapter.js#L461` wraps callback completion with `Effect.promise`.
- OpenCode v2.3.2 release source, commit `c0ad18b402eb2827fc1ee71c171b1177b3fc02d1`:
  [`packages/core/src/plugin/hooks.ts#L21-L32`](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/plugin/hooks.ts#L21-L32)
  defines session hook failures as `never`; [lines 88–95](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/plugin/hooks.ts#L88-L95)
  discard callback results and return the event.
  [`packages/core/src/session/model-request.ts#L378-L405`](https://github.com/anomalyco/opencode/blob/v2.3.2/packages/core/src/session/model-request.ts#L378-L405)
  dispatches `handler(sent)` after the request hook and only then invokes the response hook.
  Returning a `Response` or sentinel cannot intercept dispatch. A throw/rejection is an untyped
  defect, not a supported synthetic response or cancellation contract.
- [OpenCode V2 Server docs, Native HTTP](https://opencode.ai/docs/build/plugins/server#native-http)
  describe mutation, matching the version-pinned
  [`services/site/src/docs/content/build/plugins/server.mdx#L1534-L1555`](https://github.com/anomalyco/opencode/blob/v2.3.2/services/site/src/docs/content/build/plugins/server.mdx#L1534-L1555).
  The repo's local shape (`src/server.ts#L32-42,L59-69`) is consistent but not the host evidence.

**Advisory dispatch [UV].** Keep `onRequest`/`onResponse` unchanged. With an eligible choice, never
select a window-limited, disabled, cooling or excluded account. With no eligible choice, existing
`onRequest` still dispatches using the active/first fallback (or leaves the request unchanged if
none discovered); no local pre-dispatch 429. Provider 429 remains enforcement for actual quota.
On 429, keep existing forced quota refresh and cooldown; retries never reuse an attempted ID.
If all attempts are exhausted, the response hook emits the existing synthetic `429 go_pool_exhausted`.
A successful upstream fallback remains successful; the locally configured threshold is advisory
for dispatch, not an upstream quota cap (`src/server.ts#L423-440,L472-538,L547-562`).

When alternatives exist and requests are sequential, expect one wasted request to detect a
previously unknown block, then skip that account until cooldown expires. This is **not** an
at-most-once guarantee: concurrent/stale instances can dispatch before seeing the cooldown, and
the all-exhausted fallback can contact a cooling account again. No new retry or abort scheme.

**README-facing note (for implementation, not edited here):**
> `earliest-reset` treats each quota window independently when choosing an account. The provider
> enforces the actual limits. OpenCode 2.3.2 has no supported way for this plugin to cancel an
> HTTP request before dispatch, so if no account appears eligible, the existing fallback may still
> contact the provider. A provider 429 triggers cooldown and failover; if attempts are exhausted the
> plugin reports `go_pool_exhausted`. Concurrent requests or an exhausted pool can cause repeated
> failed attempts during a cooldown.
>
> At a rotation transition, up to two quota probes can add `2 × requestTimeoutMs` of network
> wait before initial dispatch (about 10 seconds at the default). This is separate from the normal
> quota refresh, disk I/O and time behind another selection. Failover retries do not run these
> probes; their existing 429 refreshes still apply.

**Optional runtime check, not a blocker.** To characterize an unsupported throw on a specific
host build, register a disposable hook on a loopback provider, compare mutation, returned test
`Response`, and a thrown error in separate requests; count upstream hits and capture the caller's
error/status. This would establish defect presentation, not make it a supported cancellation API.

**Remaining assumptions:**

1. **[A]** Whether the live API can temporarily omit a binding window. Rolling `"ok"` plus an explicitly
   limited weekly window needs no provider failure to detect; missing current information may need
   429 + forced refresh. Do not assume just one failed request across concurrent callers.
2. **[A]** Live window coverage and monthly rollover behavior are not established by fixtures.
   Verify fixed or sliding `resetsAt` and whether resets can leave a nonzero or rounded-unchanged
   percent. Calendar semantics are not a blocker: fresh percent decreases provide independent
   evidence (§4.2). A rollover not observed in fresh samples may still be missed; downward provider
   corrections can resemble resets. No cross-account percent comparison except exact-deadline ties.
3. **[A]** Live frequency of identical `resetsAt` is unknown; deterministic tie tests cover the rule.
4. **Out of scope, pre-existing:** cross-process cooldown blindness, whole-file `quota.json`
   clobbering, unlocked `switches.json` append — recorded so they are not mistaken for regressions.

### Rev 4 review notes

- Verified source and test references; corrected fallback/synthetic-429 flow, cache and cooldown
  scope, reset/null semantics, tie example and byte-identity claims.
- Corrected result/signature composition, clock and refresh-attempt bookkeeping, rank/view
  provenance, status recomputation and executable harness recipes.
- Rev 3 omitted the `RotationView` import, used bodyless non-ambient function declarations and
  omitted required `SelectResult` fields in the exhausted return. These were plan errors, not
  diagnostics from tracked source.
- Kept user decisions and separated three unresolved policy/host blockers in §14. No source edits.
  Baseline `bun run typecheck` stopped at TS2688 (missing `bun` type definitions); no tests run.

### Rev 5 review notes

- Encoded D1: cold rank, ineligibility/monthly-reset gate, same-ID reset memory, no recovery preemption.
- Encoded D2: inclusive 15 min age, two ordered transition probes, cooldown skip, error/budget fallback.
- Verified D3 against the pinned SDK and Core dispatch; specified advisory enforcement and README note.
- Updated server diff, status/switch meanings, failback and restart examples, and test/byte checks.
  No source or tests modified or run.

### Rev 6 review notes

- Combined cold incumbent retention with bounded missing/error probes and provisional memory,
  preventing spurious writes without postponing first real rank until a monthly boundary.
- Added fresh per-account percent observations as independent reset evidence; split freshness
  predicates, suppressed retry probes and pinned status computation to one clock sample.
- Made probe/queue latency and exact-tie reachability explicit; moved baseline/golden capture to
  step 0 and selector tests to step 3. Expanded integration, README and regression requirements.
- No implementation, install, worktree creation or test execution in this documentation review.

### Rev 6 addendum — post-implementation amendment (CR-1)

Recorded so the deviation is explicit rather than a silent waiver.

- **§10 sticky golden replay is substituted.** The byte-level `test/fixtures/sticky-baseline/`
  driver and recorded `quota-request-count.json` were not built. Equivalent acceptance is:
  `test/server.test.ts`'s sticky case (no `rotation` key, no extra `/usage` calls, unchanged
  `accounts.json`, empty switches, auth unchanged) plus a `git show HEAD:src/server.ts` diff
  review confirming the `select` → `selectOne` extraction is behaviourally identical.
  Rationale: the fixture harness would replay through the same code paths the targeted test
  already exercises, at disproportionate maintenance cost. Residual risk is future silent
  drift in the extraction, which the targeted test covers for output, keys and call counts
  but not for artifact bytes. Accepted by the coordinator during implementation.
- **CR-1 blocking findings resolved:** M1 (README failback wording corrected to the transition
  rule), M2 (`Status.rotation` unit and integration coverage added), M3 (this amendment).
- **CR-1 non-blocking:** L1 fixed (percent samples pruned against discovered accounts, not the
  `exclude`-filtered candidates). L2 covered by added clock-resample, `refreshSeconds > 900`,
  probe-limit and drop-then-error tests. L3 (predicate duplication) deferred. L4 fixed in the
  README (example defaults to `"sticky"`, latency wording no longer implies a switch).

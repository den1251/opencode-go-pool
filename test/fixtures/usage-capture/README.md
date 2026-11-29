# usage-capture fixtures

Live-shaped fixtures for the `GET https://opencode.ai/zen/go/v1/usage` parser and
rotation logic. They are real API replies, captured per `opencode-go` account.

## Producing captures

PowerShell, from the repo root:

```powershell
$env:OPENCODE_AUTH_EXPORT = (opencode auth export | Out-String)
try { bun scripts/capture-usage.ts } finally { Remove-Item Env:OPENCODE_AUTH_EXPORT }
bun scripts/capture-usage.ts --sanitize   # re-sanitize the last capture only
```

`scripts/capture-usage.ts` reads the `OPENCODE_AUTH_EXPORT` env var (JSON text)
or an existing, ignored `tmp/auth-export.json`, keeps entries whose `integrationID` is `opencode-go` and
whose `value.type` is `key`, and calls the live endpoint with
`authorization: Bearer <value.key>` plus the same headers as `src/quota.ts`
(`accept`, `user-agent`, and `x-opencode-org-id`/`x-org-id` when the credential
carries `metadata.orgID`). Each request has a 10 s timeout.

Raw replies are written to `tmp/captures/<n>.json` with `tmp/captures/manifest.json`
(`{ capturedAt, perAccount: [{ file, status, ok, maskedId }] }`). `tmp/` is
scratch: the script drops a `tmp/.gitignore` covering `auth-export.json` and
`captures/`, plus `data/`. Nothing in the script prints a key, a token, or an auth header.

## Fixture shape

The sanitize step copies each 2xx reply here as `account-1.json`, `account-2.json`,
… (capture order, no credential ids in the name). It is an explicit allowlist,
not a copy of the raw body: only `usage.rolling`, `usage.weekly`, and
`usage.monthly` survive, and each surviving window keeps exactly `status`,
`percent`, and `resetsAt`. Unknown top-level keys and unknown window fields
(limits, ids, future API additions) are dropped. Contents:

```json
{
  "_capturedAt": "2026-11-29T00:00:00.000Z",
  "body": {
    "usage": {
      "rolling": { "status": "ok", "percent": 0, "resetsAt": "2026-11-29T21:24:30.595Z" },
      "weekly": { "status": "ok", "percent": 0, "resetsAt": "2026-11-30T00:00:00.000Z" },
      "monthly": { "status": "ok", "percent": 0, "resetsAt": "2026-12-28T17:23:45.000Z" }
    }
  }
}
```

`body` mirrors the real API envelope (`usage` wrapper). There are no HTTP
headers, no credential ids, and no key material. A capture with no allowlisted
window is skipped rather than committed.

Re-running a capture re-sanitizes automatically: raw replies land in
`tmp/captures/` and the allowlisted fixtures here are rewritten in place.
`bun scripts/capture-usage.ts --sanitize` re-applies the allowlist to the last
capture without calling the API.

## Capture date and time

The capture date is the per-file `_capturedAt`. Timestamps age: `resetsAt` values
drift into the past as time passes, so tests must never use the wall clock.
`test/live-usage.test.ts` derives `now = monthly.resetsAt - 2h` from the fixture
before asserting `rankFresh`/`rankKey` behavior, which keeps the checks valid for
any capture age.

## Test gating

When this directory has no `*.json`, `test/live-usage.test.ts` registers one
skipped test instead of failing, so `bun test` stays green before the first
capture. After a capture the parser and rotation assertions run against the real
shapes.

## Secrets

Never commit `tmp/auth-export.json`; it contains live credentials in plain text.
Committed fixtures contain only the allowlisted window fields above, so a new
API field (including an account identifier) is dropped by `--sanitize` rather
than committed.

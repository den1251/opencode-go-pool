# Stacked PR descriptions

Base chain: `main` → `fix/windows-path-assertions` → `fix/tui-loading-race` → `feat/earliest-reset-strategy` → `feat/tui-quota-dashboard` → `test/live-usage-fixtures`.

## `fix/windows-path-assertions` — Make path tests portable and smoke-test packaged entries

- **Summary:** Build expected paths with the platform separator. Check the committed package exports and plugin contracts.
- **Files:** `test/config.test.ts` (path assertion and import only), `test/dist-entry.test.ts`.
- **Dependency:** Base is `main` at `549be12`.

## `fix/tui-loading-race` — Make status loading resilient during startup and reconnects

- **Summary:** Register status RPC early, give clients an explicit setup-readiness signal, share startup refresh work, and reject stale snapshots across server epochs. Loader retries remain bounded.
- **Files:** `src/server.ts`, `src/status.ts`, `src/types.ts`, `src/status-guard.ts`, `src/tui-load.ts`, `src/tui.tsx`, `src/gui.tsx`, `test/tui-load.test.ts`, regenerated server, TUI, and GUI bundles.
- **Dependency:** Stack on `fix/windows-path-assertions`. No rotation types or strategy runtime needed.

## `feat/earliest-reset-strategy` — Add earliest-reset account rotation with resilient quota state

- **Summary:** Add opt-in monthly reset ranking while keeping sticky as the default. Preserve last-good quotas through transient failures, throttle transition probes, and recheck cooldowns through selection, persistence, and retries.
- **Files:** `src/rotation.ts`, `src/config.ts`, `src/selection.ts`, `src/quota.ts`, `src/cache-store.ts`, `src/server.ts`, `src/status.ts`, `src/types.ts`, `test/config.test.ts`, `test/quota.test.ts`, `test/rotation.test.ts`, `test/server.test.ts`, `test/status.test.ts`, `README.md`, `.research/quota-rotation-strategy.md`, regenerated server bundle.
- **Dependency:** Stack on `fix/tui-loading-race`. The server integration tests exercise the combined readiness and rotation behavior.

## `feat/tui-quota-dashboard` — Expand TUI quota details and add dashboard shortcuts

- **Summary:** Render quota windows and rotation order in a sized, scrollable dialog. Add dashboard launch commands and a platform-aware URL opener.
- **Files:** `src/format.ts`, `src/open-url.ts`, `src/tui.tsx`, `test/format.test.ts`, `test/open-url.test.ts`, regenerated TUI bundle. GUI loading changes are already in `fix/tui-loading-race`.
- **Dependency:** Stack on `feat/earliest-reset-strategy` for rotation status; readiness comes from `fix/tui-loading-race`.

## `test/live-usage-fixtures` — Add sanitized live-shaped quota fixtures

- **Summary:** Preserve allowlisted quota windows from two captures and exercise parser and rotation behavior with fixture-relative time. Promote the capture script to `scripts/`; exports and raw replies stay in ignored scratch paths and are never fixtures.
- **Files:** `scripts/capture-usage.ts`, `test/live-usage.test.ts`, `test/fixtures/usage-capture/README.md`, `test/fixtures/usage-capture/account-1.json`, `test/fixtures/usage-capture/account-2.json`, `.research/pr-descriptions.md`.
- **Dependency:** Stack on `feat/tui-quota-dashboard`; fixture tests use the quota parser and rotation helpers from `feat/earliest-reset-strategy`.

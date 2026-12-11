# Technical log: MillionVerifier credit balance fix

Date: 2026-12-11
Scope: MillionVerifier balance retrieval and display. The NeverBounce integration was not changed.

## 1. Investigation

| Check | Result |
|---|---|
| Official API, called directly with the configured key | `{"credits":19653,"bulk_credits":19653,"renewing_credits":0,"plan":0}` |
| Production backend `GET https://verifier-api.saasdev.tech/api/account` (live mode) | `creditsRemaining: 19653`, correct |
| Production backend, same call with header `x-verifier-mode: mock` | `creditsRemaining: 10000`, plus NeverBounce-shaped fields (`paidCreditsRemaining`, `jobCounts`) |
| Endpoint and URL | `GET {MILLIONVERIFIER_API_URL}credits?api=KEY` resolves to `/api/v3/credits`, which is correct |
| Field mapping in `providers/millionverifier.js` | `credits` maps to `creditsRemaining`, which is correct |
| Server-side caching | None. There is also no database copy of the balance. |
| Provider selection | Correct. A provider switch clears the old balance before loading the new one. |

The live path was already correct. The wrong numbers came from the following:

### Root cause
1. **The mock sandbox balance was shown as the MillionVerifier balance.** The UI's Live/Mock toggle is stored in
   `localStorage` (`mv:mode`) and is sent with every request as `x-verifier-mode`. In mock mode,
   `GET /api/account` returned the sandbox balance (`MOCK_STARTING_CREDITS`, 10,000, decreasing as mock checks
   ran). That sandbox is built on the NeverBounce mock client. The header labelled the number
   "MillionVerifier credits", so any browser left in mock mode showed a fake balance instead of the real one.
2. **The balance went stale.** It was loaded only on page load, on a provider switch, or after a verification
   in this tab. Server-side bulk jobs and other users also spend credits, and nothing refreshed the balance
   after they did.
3. **A failed refresh wiped the balance.** Any error set `creditsRemaining` to `null`, so the UI showed
   "Balance unavailable" instead of the last confirmed value.
4. Minor: a mock-mode verification could overwrite the displayed balance with the sandbox balance
   (`applyCredits`). The adapter accepted any `typeof number` (including negative values and `NaN`)
   and turned a missing `bulk_credits` into `null` without validation.

## 2. Files modified

| File | Change |
|---|---|
| `server/src/providers/millionverifier.js` | `getCredits()` validates `credits` (a finite number ≥ 0, numeric strings accepted). Otherwise it returns `502`, never `0`. `bulk_credits` and `renewing_credits` are mapped separately (`null` if missing). |
| `server/src/verification.js` | `credits()`: when a MillionVerifier key is configured, the balance always comes from the live `/api/v3/credits`, in mock mode too, with `balanceSource: 'live'`. The sandbox balance is used only when there is no key (`balanceSource: 'mock'`). NeverBounce follows the old path unchanged. |
| `server/src/app.js` | `GET /api/account` adds `Cache-Control: no-store`, `balanceSource` and `checkedAt`. All existing fields are unchanged. |
| `client/src/context/AppContext.jsx` | A failed refresh keeps the last balance of the same provider (`stale: true`). Auto-refresh every 5 minutes. `fetchedAt` = server `checkedAt`. `applyCredits` ignores a balance from a different source (a mock result can't overwrite a live balance). |
| `client/src/pages/SingleVerifier.jsx`, `client/src/context/BulkContext.jsx` | Pass the result's `mode` to `applyCredits`. |
| `client/src/components/CreditBalanceCard.jsx` (new) | Dashboard card: available, bulk and renewing credits, provider, connection status, last updated time, Refresh button, and a "may be outdated" warning. |
| `client/src/pages/Dashboard.jsx` | Uses `CreditBalanceCard` instead of the "Remaining credits" `KpiCard`. Other cards are unchanged. |
| `client/src/components/Header.jsx` | The credit pill shows a warning icon and tooltip when the balance may be outdated, the last updated time, and "sandbox credits" when the balance is simulated. |
| `server/test/*.test.js` | New and updated tests (see section 5). |
| `API_ENDPOINTS.md` | `GET /account` documented with the new fields and mapping. |

No new endpoint was added: the existing `GET /api/account` is used. No database schema or `.env` changes.

## 3. API response mapping

| MillionVerifier `/api/v3/credits` | `GET /api/account` | UI |
|---|---|---|
| `credits` | `creditsRemaining` | Available credits (large number, header pill) |
| `bulk_credits` | `bulkCredits` | Bulk credits |
| `renewing_credits` | `renewingCredits` | Renewing credits |
| `plan` | `plan` | not displayed |
| (server time) | `checkedAt` | Last updated |

Errors: an invalid key returns `401 auth_failure`. Timeout, network error or HTTP 5xx returns `503 provider_unavailable`. A non-JSON or
malformed body returns `502 upstream_error`. None of these error messages contains the key.

## 4. Security
- The key is read only from `server/.env` and is placed only in the server's outbound request to MillionVerifier.
- A browser end-to-end test scanned 33 API responses for the MillionVerifier key, the NeverBounce key and the registry token: none found.
- Production client bundle (`vite build`) scanned for all three secrets: none found.
- `.env` was not modified.

## 5. Tests performed

### Automated (server, `npm test`): 84 pass, 0 fail, 4 skipped
The 4 skipped tests are the registry integration tests, which need `REGISTRY_IT_*`. That is expected.
One earlier run reported a single failure that did not recur in 4 later full runs. It is most likely a
timing-sensitive test that ran while the dev server was restarting; it is not related to credits.
New and updated tests:
- `credits: official fields map one-to-one and are never mixed` (19653 / 18000 / 1653 stay separate).
- `credits: failures are errors, never a fake 0, and never leak the key` (empty body, `null`, `"abc"`, `-1`, HTML, HTTP 500, network error, timeout).
- `GET /api/account`: `no-store` header, exact mapping, `checkedAt`, the request goes to `/api/v3/credits`, no key in the body.
- Mock mode returns the real MillionVerifier balance, with no NeverBounce-shaped fields.
- Mock bulk jobs still debit only the sandbox (reported in the job results); the account balance stays the real one.
- NeverBounce mapping unchanged (paid + free = remaining).
- Service: NeverBounce in mock mode still returns its sandbox; with no MillionVerifier key, the balance is the sandbox, labelled `mock`.

### Live, against the real APIs with the configured credentials (local dev server)
| Case | Result |
|---|---|
| MillionVerifier live | `creditsRemaining 19653, bulkCredits 19653, renewingCredits 0`, identical to the official API |
| MillionVerifier with mock header | `19653`, `balanceSource: live` (previously `10000`) |
| Switch to NeverBounce, live | NeverBounce's own balance (`paid + free`), its own fields only |
| NeverBounce mock | Sandbox `10000`, `balanceSource: mock` (unchanged behaviour) |
| Switch back to MillionVerifier | `19653` |

### Browser end-to-end (headless Edge with Playwright, real UI + real API): 12/12 passed
1. The Dashboard shows the official balance (19,653). 2. Bulk and renewing credits are shown separately. 3. Provider,
"Connected" and the last updated time are shown, and the header pill matches. Mock mode still shows 19,653, not 10,000.
4. The Refresh button makes a new request. 5. Auto-refresh fires after 5 minutes (simulated clock). 6. A forced 503 keeps
19,653, shows "Refresh failed" and the "may be outdated" warning. 7. NeverBounce shows its own balance.
8. No MillionVerifier fields appear under NeverBounce, and switching back restores the MillionVerifier balance. 9. No keys appear in network responses.

## 6. NeverBounce
`neverbounce.js` and `neverbounceAdapter.js` were not modified. Its mapping, provider switching, key configuration and
mock behaviour are the same. This is covered by a regression test and was checked live. The only change visible for NeverBounce
is shared by both providers: the Dashboard card shows status and last updated time, the balance auto-refreshes, and a failed refresh keeps the last balance.

## 7. Deployment notes
Production currently serves a client build from 2026-11-18. To deploy:
1. Copy the changed files to `/home/verifier/htdocs/verifier.saasdev.tech/`.
2. Run `cd client && npm run build` (keep the production `VITE_API_BASE=https://verifier-api.saasdev.tech`).
3. Restart the Node API process.

Then check `GET https://verifier-api.saasdev.tech/api/account` with and without `x-verifier-mode: mock`:
both should return the official `credits` and `balanceSource: "live"`.

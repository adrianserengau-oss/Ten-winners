# Ten Winners: deployment guide

A community draw for the Pi Browser. A verified Sandbox account can claim one free ticket per draw and buy bundles of 1, 5, 10, 50 or 100 at 1 Test-Pi per ticket. The 100-ticket cap includes the free ticket. New Testnet draws run daily at 20:00 UTC. Ten winners split 90% of paid ticket proceeds equally when the draw has at least 10 paid tickets. Free entries can win and contribute zero Test-Pi to the pool.

The front end is static (`public/`), the back end is Vercel serverless functions (`api/`), and data lives in Upstash Redis. The server verifies the SDK access token with the Pi Platform API and uses the returned identity to create a signed session. Run `npm ci` to install the pinned wallet-signing library used by the Testnet refund worker.

## Before you start: read this

1. **Legal.** Keep paid drawing functionality on Testnet. Before any proposed launch with value, confirm applicable jurisdictions and obtain legal and regulatory clearance for the mix of paid entries, chance, and prizes. If Romania applies, review Emergency Ordinance 77/2009 and consult Romanian counsel or ONJN. A free entry option alone gives no clearance. [Romanian legislation](https://legislatie.just.ro/Public/DetaliiDocumentAfis/307014)
2. **Pi approval.** Confirm this specific model with Pi before any expansion beyond Testnet. The App Studio rules expressly prohibit Pi-token lottery-related services on that platform. Check the Developer Terms and app review requirements for the SDK registration. [App Studio guidelines](https://minepi.com/appstudio_community_guidelines/) [Developer Terms](https://socialchain.app/developer_terms)
3. **Settlements.** The Testnet refund worker handles traceable purchase payments only. Prize settlement and old refunds without payment references stay in the legacy ledger for manual reconciliation.
4. **Branding.** This app uses its own icon (`public/icon.svg`). Do not add the Pi Network logo or use "Pi" in the app name without written permission from Pi (see their Trademark Guidelines).

## Deploy step by step

**1. Put the project on GitHub.** Create a repository and upload this folder. Store all credentials in the server environment.

**2. Create the Vercel project.** In Vercel choose *Add New → Project*, import the repository, leave *Framework Preset* on **Other**, then deploy once.

**3. Add the database.** In your Vercel project open *Storage* (or the Marketplace), add **Upstash Redis** and connect it to the project. This adds `KV_REST_API_URL` and `KV_REST_API_TOKEN` automatically.

**4. Register the app with Pi.** Open `develop.pi` in the Pi Browser, create an app, and set its URL to your Vercel address (for example `https://ten-winners.vercel.app`). Copy the **Server API Key**. Follow the Developer Portal steps for domain verification: if it asks you to host a validation key, paste it into `public/validation-key.txt` and redeploy (the file is served at `/validation-key.txt`). App Studio validation uses the separate `public/pi-app-validation.txt` file..

**5. Set environment variables** (Vercel → Settings → Environment Variables, then redeploy):

| Name | Value |
|---|---|
| `PI_SANDBOX` | `true` for Sandbox SDK mode in Vercel Preview or Development |
| `PI_SANDBOX_PURCHASES` | `true` to enable Sandbox purchases explicitly |
| `PI_SANDBOX_API_KEY` | Server API Key for the Pi Testnet app |
| `PI_SANDBOX_REDIS_URL`, `PI_SANDBOX_REDIS_TOKEN` | REST credentials for a separate Sandbox Redis database |
| `CRON_SECRET` | a long random string (Vercel sends it to the cron job) |
| `ADMIN_SECRET` | a different long random string |
| `APP_SESSION_SECRET` | a random secret of at least 32 characters for signed app sessions |

**6. Test in the Sandbox.** Scope these Sandbox variables and a separate session secret to an isolated Vercel Preview with Vercel system environment variables enabled. For local development outside Vercel, set `NODE_ENV=development`. The two switches accept `true` with any letter case and surrounding whitespace. Use the Pi key for the Testnet app and the HTTPS REST URL and token for a dedicated Redis database. Leave the Sandbox switches off in production.

The purchase panel reports configuration blockers from `/api/state`, including missing or unavailable Sandbox storage. After updating the application, reconnect with Pi so the browser obtains a session for the Sandbox environment.

1. In Pi Browser, open `develop.pinet.com` and select the Pi Testnet app. Enter the isolated development URL. Open **Run Development App in the Sandbox** in the app checklist and follow the generated Sandbox URL.
2. If a code appears, open the Pi mobile app and go to **Pi Utilities → Authorize Sandbox**. Enter the code there, then return to the Sandbox.
3. Confirm the Test mode banner, select **Connect with Pi** and authorize payments. Note your ticket count and pool, choose **Buy 1**, and verify that the wallet identifies the network as Testnet before confirming 1 Testnet Pi.
4. Expect one additional ticket, a pool increase of 0.9 and one credited purchase under **Account → Transactions**. Reload and reconnect to confirm those values persist. Cancel a second payment at the wallet and confirm the count and credited transaction total stay the same.
5. Claim a free ticket and verify it adds an entry and leaves the pool unchanged. After one paid or free entry, **Buy 100** should be disabled. Test a 100-ticket purchase with a fresh test account or a fresh draw and confirm all purchase and claim controls disable after crediting.

Run `node --test` for the payment tests. Set `TEST_REDIS_SERVER` and `TEST_REDIS_CLI` to local Redis executables to include the ledger test. The test starts an isolated loopback-only Redis instance with persistence disabled.

**7. Test the draw against an isolated fixture database.** The automated tests simulate crossing the daily cutoff without waiting. Once the Testnet release is approved to deploy, configure the Preview scheduler to call this authenticated route daily at 20:00 UTC (`0 20 * * *`). Vercel's legacy `crons` configuration serves the existing weekly Production schedule. An isolated Preview can use Vercel Schedules (public beta) or a separately authorized scheduler. [Vercel Schedules](https://vercel.com/docs/schedules/concepts)

`curl -H "Authorization: Bearer YOUR_CRON_SECRET" https://YOUR-APP.vercel.app/api/cron-draw`
It only draws rounds whose time has passed, and each round is drawn once.

The Testnet calendar gives daily rounds IDs such as `daily:2026-11-30`. Legacy weekly rounds keep their date-only IDs, original Sunday cutoff, and existing entries. A daily and weekly draw can therefore settle independently on the same Sunday. A new purchase or free claim enters the current daily round. Previously approved weekly payments can complete against the original weekly cutoff.

**8. Production behavior.** The purchase API returns HTTP 403 in production. The state endpoint reports purchases as disabled and lists only the 1, 5 and 10 bundles under the production cap of 10 tickets per account per draw.

## Testnet refunds

Keep refund processing disabled until the Testnet wallet registration, signing authorization, spendable balance, and funded network fees have been confirmed. Scope these variables to the same isolated Preview as the Testnet purchase and Redis credentials.

| Name | Purpose |
|---|---|
| `PI_SANDBOX_REFUNDS` | Set to `true` to allow Testnet refund execution after verification |
| `PI_SANDBOX_WALLET_ADDRESS`, `PI_SANDBOX_WALLET_SEED` | The public address and private signing seed of the dedicated Testnet app wallet |
| `PI_SANDBOX_ADMIN_UID` | The app-local Pi user ID authorized to use `/admin.html` |
| `PI_SANDBOX_REFUND_CRON_SECRET` | Separate random secret of at least 32 characters for the Preview refund scheduler |
| `PI_SANDBOX_MAX_REFUND_FEE_STROOPS` | Maximum fee per refund, in units of 0.0000001 Test-Pi. Defaults to 1,000,000 units (0.1 Test-Pi). |

Schedule authenticated `POST /api/cron-refunds` calls using the separate Preview scheduler and an `Authorization: Bearer` header. Each run processes a bounded batch. `/admin.html` can confirm a bulk run, retry failed payments, and export the refund report. The full original payment amount includes the 10% organization share on cancelled draws. Network transaction fees are separate.

When `PI_SANDBOX_WALLET_ADDRESS` is configured, the checkout server requires Pi to return that receiving address before approving a new sale. Existing payments keep the receiving addresses recorded by Pi.

The worker saves the Pi payment ID, signed transaction envelope, and hash before submission. It verifies completion with Pi and keeps original payout, purchase, and draw records. If a response is lost, it reconciles the same Pi payment and hash. An expired transaction can be rebuilt only after Testnet proves the sender sequence was unused and Pi confirms no transaction is linked. Ambiguous creations and older per-ticket payouts without provable payment links need reconciliation. [Pi advanced payments](https://developers.minepi.com/docs/accept-payment/PaymentsAdvanced)

For the November 30 release, verify the persisted Testnet `result:2026-11-29` and related records before enabling a Git-triggered Preview deployment. From local development with `PI_SANDBOX=true`, the same `PI_SANDBOX_REDIS_URL`, and the database's separate `PI_SANDBOX_REDIS_READ_TOKEN`, run `node scripts/verify-testnet-draw.js`. The audit sends read commands only and reports the outcome, payment totals, and matching payout records. Test the new checkout and refund worker against fixtures first.

If a round closed with no published result, `node scripts/verify-testnet-draw.js 2026-11-29 --inspect-unfinalized` checks the saved ticket counts, credited purchase journal, and round markers without selecting winners or queuing payouts. For a daily round, pass the full ID, such as `daily:2026-11-30`. An `awaiting_result` report calls for recovery review before release. Match old payments to the original receiving wallet on Pi Testnet before assessing wallet authorization for settlement.

## Good to know

- **Draw time** is 20:00 UTC (`DRAW_HOUR_UTC` in `api/_lib/core.js`). The same UTC time applies to the daily Preview and the weekly Production schedule. The server closes entries at the cutoff even if the scheduler runs afterward.
- **Fair draw:** a secret seed is created per round and its hash is shown before sales. After the draw the seed is revealed, and `pick()` in `core.js` reproduces the winners. The operator can still see the seed in the database, so this is transparency, not a trustless draw.
- **Settings:** price, Sandbox ticket tiers and cap, winner count and 90/10 split are at the top of `api/_lib/core.js`.
- **Under 10 paid tickets:** the draw is cancelled and paid ticket refunds are queued. Verified Sandbox payments that arrive after a round closes or exceed the 100-ticket account cap also enter the refund queue.
- **Nicknames** are not checked for uniqueness. Pi usernames are never shown publicly.
- **Pi Browser support:** the Pi SDK is loaded from `sdk.minepi.com`; outside the Pi Browser the app is read-only.
- **Docs used:** Pi Platform docs (`Pi.init`, `Pi.authenticate`, `Pi.createPayment`, and the Platform API `/me` and `/payments` approve/complete/cancel endpoints). Pi may change them, so recheck before launch.

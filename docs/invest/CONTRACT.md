# SBC Invest — API contract (phases 1 to 5)

`invest-service`, through the gateway: `/api/invest/*`. Answers `{ success, data }`, or
`{ success: false, message, code, details? }` with a French `message` that can be shown as it is.
Amounts: whole francs (XAF) unless said otherwise. Dates: ISO.

## Account states

`draft` → `selling` ⇄ `paused` → `active` (sale over, earning) → `closing` (last revenue, refunds) → `closed`.
From `selling`, `paused` or `active`, the account goes to `closing` at `endsAt` (opening + `durationMonths`) or when an admin closes it early.

## Member (`Authorization: Bearer`, or the session cookie)

| Route | Notes |
|---|---|
| `GET /me/summary` | `{ wallet, mainBalance, totals:{parts,accounts,invested,received}, open:{sales,transfers,resale}, minTransfer }` |
| `GET /accounts` | `{ salesOpen, holder, accounts:[Account + trend] }` (selling, paused, active); `holder`: the member has parts. `trend` `{ last30, points[12] }`: what one part brought in over 30 days, and its running total week by week (null when unknown) |
| `GET /accounts/:id` | `{ salesOpen, account: Account + infoSheet{version,text,updatedAt}, history:[{from,to,perPart,commissions}], mine:{parts,reservedParts,listedParts,received,canStillBuy,closeRefund} }`. `account.endedEarly`: closed by SBC before its term. `closeRefund` (early closure only, else null): `{ status:'waiting'\|'paid'\|'none', amount, paidAt }`, `amount` null until an admin approves, paid to the SBC balance; `none` = the revenue covered the price |
| `POST /accounts/:id/purchases` | `{ parts, method:'balance'\|'mobile_money'\|'invest_wallet', infoSheetVersion, idempotencyKey, authCode? }` → 201 `{ purchase, sessionId }`. `sessionId` (Mobile Money): open the payment page. `authCode` for `balance` and `invest_wallet`. |
| `GET /me/revenue?period&accountId` · `GET /accounts/:id/revenue?period` | the member's parts (all, or one account's) · one part of the account. `period`: `1m` (by day), `3m`, `6m` (by week), `1y` (by month), `all`. → `{ period, step:'day'\|'week'\|'month', from, to, points:[{at,amount,total}], total, previous, waiting }`, francs with decimals. A commission counts the day it arrived, for the parts held at that instant, after SBC's cut: the distribution's rule, so a late buyer has nothing from before. `waiting`: not shared yet, all time. `previous`: the same length just before, null when not comparable. Worked out once a minute per account. |
| `GET /me/holdings` | `[{ accountId, accountName, status, parts, reservedParts, listedParts, sharePct, invested, received, firstPaidAt, endsAt, closeRefund }]` |
| `GET /me/purchases?before` · `/me/purchases/:id` · `POST /me/purchases/:id/cancel` | Purchase `{ _id, accountId, accountName, parts, unitPrice, amount, method, status, reservedUntil, paymentSessionId, refund, createdAt, settledAt }`, status `pending\|paid\|failed\|cancelled\|expired\|refunded` |
| `GET /me/wallet/movements?before` | `{ movements:[{ _id, direction:'CREDIT'\|'DEBIT', amount, balanceAfter, kind, label, description, at }], next }` |
| `POST /me/wallet/transfer` | `{ amount, idempotencyKey }` → `{ amount, wallet, mainBalance }`. Invest wallet → SBC balance. |
| `GET /me/statements?before&accountId` | `{ statements:[{ _id, accountId, accountName, kind, monthKey, from, to, parts, amount, paidAt }], next }` |
| `GET /me/statements/:id` | `+ mine:{parts,amount,carriedIn,carriedOut}, account:{commissions,commissionCount,reversals,net,sbcCutPct,sbcCut,totalParts,perPart,filleuls}` |
| `GET /market?accountId&page` | `{ open, listings:[Listing], page, next }`. Listing `{ _id, accountId, accountName, unitPrice, parts, available, pricePerPart, status, mine, closedReason, createdAt }`. Sellers are never named. |
| `POST /market/:id/buy` | `{ parts, pricePerPart, infoSheetVersion, authCode, idempotencyKey }` → 201 Trade. Paid from the Invest wallet only. |
| `GET /me/listings` | `{ open, feePct, holdDays, listings:[Listing], sellable:[{ accountId, accountName, unitPrice, parts, listed, sellable, nextAt, price:{min,max} }] }` |
| `POST /me/listings` | `{ accountId, parts, pricePerPart, authCode, idempotencyKey }` → 201 Listing |
| `POST /me/listings/:id/cancel` | Listing |
| `GET /me/trades` | `[{ _id, accountId, accountName, side:'buy'\|'sell', parts, pricePerPart, amount, fee, status:'pending'\|'completed'\|'failed', createdAt, completedAt }]`; a seller's `amount` is after the fee |

`idempotencyKey`: 8 to 64 letters, digits, `-` or `_`; one per tap, the same on a retry.

Codes the app acts on: `AUTHENTICATOR_CODE_REQUIRED` (show the field), `AUTHENTICATOR_REQUIRED` (403: open the
authenticator setup), `AUTH_CODE_INVALID`, `INFO_SHEET_CHANGED` (reload, accept again), `PURCHASE_PENDING`
(`details.purchaseId`), `MEMBER_CAP_REACHED`, `NOT_ENOUGH_PARTS`, `INSUFFICIENT_BALANCE`,
`INSUFFICIENT_INVEST_BALANCE`, `SALES_CLOSED` / `RESALE_CLOSED` / `TRANSFERS_CLOSED` (423), `COUNTRY_NOT_ALLOWED`,
`ACCOUNT_FROZEN`, `NOT_SELLABLE`, `BAD_PRICE` (`details.min/max`), `LISTING_OVER`, `TRADE_IN_PROGRESS`.

## Admin (`/admin/*`, gateway module `invest`: GET = read, anything else = write)

`🔑` needs the admin's own code: without it 403 `ADMIN_CODE_REQUIRED`; the admin app's `apiClient` asks for
it and sends the request again by itself.

| Route | Notes |
|---|---|
| `GET /admin/overview` | `{ totals:{accounts,investors,partsSold,purchases,collected,commissions,paidToMembers,sbcShare,distributions,resales,resaleAmount,resaleFees,openListings}, waiting:[Distribution], refundsWaiting:[{accountId,accountName,amount,holders}], blocked:[{accountId,accountName,at,reasons}], purchasesToLookAt, settings }` |
| `POST /admin/settings/sales` · `/resale` 🔑 | `{ open, reason }` (reason of 10 characters to close) → `settings`. For every member; wins over the .env modes. `settings.sales` / `settings.resale.mode` = the mode in force, `salesChange` / `resaleChange` `{ at, byName }\|null`. `GET /admin/accounts/:id` carries `salesMode` |
| `GET /admin/accounts` · `POST /admin/accounts` | create `{ name, description, totalParts, unitPrice, maxSharePct, maxPartsPerPurchase, sbcCutPct, durationMonths, allowedCountries:[ISO2], referralCode? }` → `{ account, provisioning:'done'\|'failed', provisioningError }` |
| `GET /admin/accounts/:id` | `{ account, holders, purchases:{status:{count,parts,amount}}, amountCollected, pending:{ready,waiting,inDistribution,toDeduct}, monthly:[{month,commissions,count}], filleuls:{signups,activated}\|null, openDistribution, checks:[{at,ok,reasons}], distributed:{commissions,holders,sbc,count} }` |
| `PATCH /admin/accounts/:id` | same fields; once on sale only `description`, `allowedCountries`, `maxPartsPerPurchase` (409 `TERMS_LOCKED`) |
| `POST /admin/accounts/:id/provision` | `{ referralCode? }`, when the SBC account could not be created |
| `PUT /admin/accounts/:id/info-sheet` | `{ text }` (200 to 30,000 characters), a new version each time |
| `POST /admin/accounts/:id/open` 🔑 `/pause` 🔑 `/resume` 🔑 `/close-sale` 🔑 | `{ reason }` (10 characters) for pause and close-sale |
| `POST /admin/accounts/:id/close` 🔑 | early closure, `{ reason }` (20 characters). Cannot be undone. |
| `GET /admin/accounts/:id/close-refunds?page` · `POST …/approve` 🔑 | `{ total, page, limit, byStatus:{status:{count,amount}}, refunds:[{userId,name,parts,cost,received,amount,status,lastError,paidAt}] }` |
| `GET /admin/accounts/:id/holders?page` | `{ total, page, limit, holders:[{userId,name,parts,reservedParts,firstPaidAt}] }` |
| `GET` / `POST /admin/accounts/:id/distributions` | list / work one out now (409 `NOTHING_TO_SHARE`, `DISTRIBUTION_OPEN`, `PAYOUTS_BLOCKED`, `PARTS_MISMATCH`; 423 `PAYOUTS_OFF`) |
| `GET /admin/distributions/:id?page` | `{ distribution, total, page, limit, payouts:[{userId,name,parts,amount,status,lastError,paidAt}] }` |
| `POST /admin/distributions/:id/approve` 🔑 `/retry` 🔑 `/cancel` `/recompute` | approve pays it; `DISTRIBUTION_STALE` → recompute; retry a `blocked` one, or a paid one with `undeliverable` > 0; cancel before approval. `recompute` may answer `{ nothingLeft: true }`; `retry` may answer 200 and still be `blocked`. Payout status `pending\|paid\|none\|undeliverable` |
| `POST /admin/accounts/:id/check` | runs the money check: `{ ok, reasons, figures }` |
| `GET /admin/purchases?accountId&status&flagged=true&userId&before` | `{ purchases:[Purchase + userId, userName, providerStatus, flags], next }`; `flagged=true`: a flag, or a refund not confirmed yet (what `purchasesToLookAt` counts) |
| `GET /admin/trades?accountId&status&before` · `GET /admin/listings?accountId&status` | resales, with `sellerName` / `buyerName`; trade status also `paid` (parts being moved), `failure` |
| `GET /admin/audit?accountId&scope=admin&before` | `{ entries:[{_id,actor:{role,userId,name},action,accountId,before,after,reason,at}], next }` |

Distribution: `{ _id, accountId, accountName, seq, kind:'monthly'|'manual'|'final', monthKey, status, from, to, stale, totals:{commissions,commissionCount,reversals,net,sweepXaf,sweepUsd,sbc,sbcCut,sbcUnsold,sbcAfterEnd,holders,holderCount,perPart}, sbcCutPct, totalParts, filleuls, approvedBy, approvedAt, paidAt, undeliverable, blockedReason, createdAt }`,
status `computing | computed (waits for an admin) | approved | paying | blocked | paid`.

Account (admin): `{ _id, name, description, status, userId, referralCode, requestedReferralCode, totalParts, unitPrice, maxPartsPerMember, maxPartsPerPurchase, sbcCutPct, durationMonths, allowedCountries, soldParts, reservedParts, availableParts, infoSheet, openedAt, saleClosedAt, endsAt, closing:{kind,startedAt,by,reason,refundsPreparedAt,refundsApprovedAt,closedAt}|null, syncedAt, payoutsBlocked:{at,reasons}|null, createdAt, updatedAt }`.

## Internal (service secret, refused at the gateway)

`POST /internal/payment-confirmation` (payment-service) · `GET /internal/members/:id` (support desk, and
user-service before an account is deleted).

## How the money is worked out

- A commission reaches the SBC account's main balance and waits `INVEST_MATURITY_DAYS` (support may take it back).
- Per part = commission × (100 − SBC's cut) % ÷ **total** parts. Each holder gets it for the parts held at
  the instant it arrived. Unsold parts' share goes to SBC. USD counts at 500 F.
- Wallets receive whole francs; the rest (kept to the millionth) is carried to the next distribution.
- A commission taken back after it was shared is deducted from the next distribution. Wallets are never debited.
- Resale: the seller receives the price minus 2 %; commissions before the sale stay theirs.
- Early closure: each holder gets back the cost of the parts they hold (at most their first price), minus the
  revenue they received from this account, if positive, on their SBC balance.
- Money check (nightly, or on demand): commissions in the ledger = shared + waiting; pot = carried fractions;
  parts sold = holdings = their history. Off → nothing more is paid for that account and finance gets a case.

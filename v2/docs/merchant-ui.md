# Merchant workspace

Use **Operations** on the dashboard or open `/operations` (also `/operations/`). The legacy access gate links here too. This is a separate, live-record-only workspace: it does not use the legacy read credential, legacy payment endpoints or sandbox configuration. Configure the web server to serve the SPA for this path. The backend is opt-in; follow [operations rollout](operations.md) first, especially the legacy read restrictions and HTTPS origin. A missing API does not unlock a demo or fall back to global payments.

## Access

An initial owner must be provisioned by a trusted server operator. No administration secret is accepted by the web client. A user enters a one-time code on the intended device. The client checks `/api/operations/me` at entry, on visibility return and every 15 seconds while signed in. The server authorizes each request. A 401 clears the workspace. If logout fails, keep the device secure and retry; closing a tab does not revoke a cookie. An expired or signed-out user needs a fresh code. Arrange another owner or server recovery before signing out the only owner.

Use a dedicated browser profile for each account, especially shared displays. Cookies are shared across tabs in one profile. Session changes detected on recheck clear the previous workspace. Do not share legacy credentials or use a profile with global read access on a counter. Never log request bodies, cookies, query strings (search terms), exports or issued codes.

- **Owner:** consolidated payments, individual business views, unassigned review, assignment, reports, exports, shifts, registration, access changes and audit.
- **Manager:** payments, reports, exports and shift history for their own business.
- **Cashier:** payment search and verification, receipts and their own shifts. No report, export or admin tab.
- **Display:** goes directly to the [locked counter](counter.md#registered-displays) with a server-scoped feed. No staff navigation.

Under **Access**, choose a name, role and business (except owner). Register each display as a separate Display account. Transfer the displayed code privately, then hide it. It expires after 15 minutes and is not persisted by the app. **New code** invalidates the target's previous session and code. **Revoke** disables the target and closes an open cashier shift. The UI does not offer self-revocation or self-rotation. Audit shows the latest 100 records, including account IDs for cross-reference. Account and shift lists are snapshots; use Refresh. If a write times out, check the updated record before repeating it.

## Verify, report and close

1. In **Payments**, the owner can switch between all businesses, a merchant and unassigned. Other roles are scoped by the server. Search by part of the payment ID, provider reference or transaction ID. Optionally filter by customer label, method, status or date range, then choose **Apply**. Today and Review unassigned replace other filters. Results are newest first, 25 per page. Pagination is offset-based; refresh when new traffic changes the ordering.
2. Open a row for a fresh detail read. **Transaction ID** may be a Lago payment ID or a provider payment ID, not necessarily a receipt number. **Provider reference** is a separate field. **Verify again** checks recorded status, not the upstream provider. Only successes offer **Print receipt**. The owner can assign, move or remove a business with a mandatory reason and confirmation. This changes visibility and reporting, not payment status or funds. Review unassigned cases manually; no customer-string or amount matching is performed.
3. **Reports** retains the applied payment filters. Counts include all matches, amounts only successes. Trend bars show relative successful volume on active dates; no synthetic empty days. **Export CSV** requests the server export using the same applied filters, without pagination. Narrow the search above 5,000 rows. CSV amounts are minor units. Protect downloaded files and printed receipts as sensitive business data.
4. **Daily close** selects a Nairobi creation day, resets other search conditions within the current business scope, and offers a printable summary. This is a report, not a lock, settlement statement or reconciliation. Today's figures are provisional; later status or assignment changes may change historical totals.
5. **Shifts** shows the latest 100 in scope. Cashiers open or close their own shift. Expand a closed shift for its stored snapshot. Figures cover the entire business during the interval by creation time, not payments attributable to one cashier.

## Verification checklist

Use a disposable configured test environment, not production: verify disabled routes and one-use login; check each role and scope, including an out-of-scope detail; revoke an active display and observe session removal; compare applied filters, CSV and report totals across midnight EAT; verify that print preview contains only the receipt or daily summary; check narrow layouts, keyboard navigation and reconnect with a reassigned payment. The API's optional database integration tests require a separate disposable database, as documented in `operations.md`.

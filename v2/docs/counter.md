# Counter screen (`/screen`)

The standalone counter waits for `/api/config` before selecting a payment mode. Reload if configuration cannot be read. **Live payments** describes the selected dataset, not network health. Sandbox is marked throughout and is the only mode with a sample preview. A real queue entry interrupts the preview. Preview does not write a payment, add history or speak.

## Operating a display

Open **Settings** before handing the screen to customers. **Defaults** resets the form; **Save** applies it. Cancel or Escape discards edits. Fullscreen depends on browser support.

- **Shared** (default) shows amount, method and creation time but omits payer and reference from both the celebration and recent list. **Private** also suppresses amounts. **Staff** adds the payer label, when available, and last six reference characters; it isn't saved across reloads. These are presentation controls, not data access controls.
- **Golden Pulse** keeps the moving light bands behind the receipt and animates the seal on each success. **Star shower** replaces the sweep with stars. Choose lively, gentle or still. The operating system's reduced-motion setting overrides animation. No video or external assets are loaded.
- Display name (32 characters) and idle message (92) are bounded plain text, never HTML, URLs for fetching media, or CSS. Use only public copy. Blank name falls back to `confetti`; blank message hides the promo. Promos only appear when idle after a successful, fresh sync.
- Voice is off on each load. It requires a browser-reported local English Web Speech voice (`localService === true`); there is no default/remote fallback. New receipts say only “Payment received.” or “Simulated payment received.” No amount, payer, reference or custom text is sent to speech. Device policy, missing voices and autoplay restrictions can prevent playback. Visual receipts remain authoritative.
- Browser-local settings are keyed by `confetti:counter:v1:<screenId>`. The standalone route uses `default`, shared by tabs in that browser profile on this origin. Use separate profiles for independent displays until registration exists. If saving fails, changes still apply for this page. No payment data is persisted by these settings.

## Sync and queue semantics

`EventSource` open/payment events invalidate the list, including after native reconnect. `ping` watches the connection (15 s server interval, 40 s silence watchdog); closed streams retry after 5 s. Browser network events drive offline and reconnect. Unsupported SSE is marked unavailable. The stream status is independent of the last successful no-store `/api/payments` fetch. Polling continues every 5 s while visible, with a 9 s request timeout, visibility resync and one coalesced trailing read. A failed read is indicated immediately; after 15 s without a successful refresh, retained data is marked stale. No stream event alone confirms a receipt.

The initial successful snapshot establishes a baseline, not a backlog. Each newly observed same-mode success ID is accepted once per mounted screen, including pending → succeeded transitions. Each newest-first API batch is reversed before FIFO append. Order is by discovery, then creation order within a batch, **not settlement timestamp**. Seven seconds per receipt; further arrivals don't restart the head. Hidden tabs and the settings modal suspend advancement and restart the current display interval on return. Recent successes update independently of the queue. A 401 clears displayed history and the queue.

Recovery depends on the list retaining missed successes. There is no durable replay cursor, exact-once guarantee across reloads, or bound on the in-memory set of seen IDs. High sustained throughput can build a backlog; the queue count is shown. Display creation times use Africa/Nairobi.

## Registered displays

Register a Display account under **Operations → Access** and enter its one-use code at `/operations` on a dedicated browser profile. The authenticated `screen` role mounts this counter directly. The account ID is the display ID; the business name supplies the brand. Shared privacy, no idle promotion, no voice, no settings, no preview and no navigation to global data. Sign out requires a new code to return. See [merchant workspace](merchant-ui.md).

The registered path never fetches the standalone list or event stream. It reads `/api/operations/payments` without filters and consumes default `message` events from `/api/operations/events` as full replacement snapshots every five seconds. Polling, resync on open and session checks on stream errors are independent fallbacks. Staff-shaped data is rejected. Each scoped snapshot replaces history and removes queued receipts no longer visible. Because the API returns only the newest 100 successes, a reassignment or a burst larger than this window can remove an unshown receipt; scope takes priority over replay. Reauthentication or revocation clears the view. Legacy `/screen` remains separate and requires its own protected read credentials.

## Policy integration

`Counter` accepts an optional `policy: ScreenPolicy` from `apps/web/src/counterSettings.tsx`. Resolve authenticated registration **before mounting**. `display` supplies the denial and sign-out callbacks and selects the scoped feed; `policy.locked` alone only controls presentation. For example:

```tsx
<Counter realPayments display={{ denied: expire, signOut: logout }} policy={{
  screenId: registration.id,
  locked: true,
  defaults: { brand: 'Westlands', promo: 'Welcome', privacy: 'private' },
}} />
```

Use a stable public identifier, not a token. A locked policy ignores browser preferences and hides settings, dashboard navigation and preview. Policy or payment-mode changes remount the feed and establish a fresh baseline. Do not take policy from a URL or trust browser storage for authorization. The server must enforce role and screen scope on list, event stream and dashboard endpoints, and redact disallowed fields before transmission. The current registration API has no per-screen settings payload. Custom brand, promo and motion policy for registered screens would require an additional trusted server field.

## Browser checks for a sandbox fixture

1. Seed existing successes; opening the screen must not replay them. Feed pending → success and repeated notifications for the same ID, followed by several equal-amount distinct IDs. Expect one interval each, no duplicate, and an uninterrupted head. Hide and restore the tab during a receipt.
2. Interrupt SSE only: polling should keep syncing. Restore the stream after a missed success and check one celebration. Fail list reads independently and check sync failure, stale warning, retry and recovery.
3. Check both lists and the accessibility tree in all privacy modes. Enable local voice, then disable or reload. Test with only nonlocal voices. Check keyboard access, Escape, narrow portrait, fullscreen, reduced motion and still mode.
4. Supply locked policy with conflicting local preferences. Confirm trusted defaults win and editing/navigation/preview are absent.

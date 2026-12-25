# CC Coupons

A local monitor for up to four Cartão Continente accounts. Each account uses the official Android app with its own Android user data. The monitor supports one Google emulator with separate Android users or a dedicated emulator per account. Accounts share SQLite history, Telegram notifications, an Express API, and a Portuguese React dashboard.

## Requirements

- macOS with Google Chrome installed.
- Android SDK with emulator, platform-tools, the `android` command-line tool, Java, and the configured Google Play devices described below.
- Node.js 22.13 or later. Node's built-in `node:sqlite` provides SQLite without a native package build.
- Access to the accounts and their SMS verification codes.

## Start

```sh
git clone https://github.com/cpiresv/CC-Coupons.git
cd CC-Coupons
npm ci
cp -n .env.example .env
npm run build
npm start
```

Open <http://127.0.0.1:4310> on the host Mac. For another device on the same local network, open a private network URL printed by `npm start`. Through Tailscale, use the host Mac's Tailscale IPv4 URL printed by the same command. The server listens on IPv4 interfaces and accepts localhost plus the host Mac's assigned private and Tailscale IPv4 addresses. Keep it running while using the dashboard. The daily monitor runs independently of the dashboard server.

When `TAILSCALE_HOST` is configured, the server instead listens only on localhost. Use the private HTTPS address described below from your phone.

Do not replace an existing `.env`. Account names, port, browser channel, headless mode, and daily time are configurable there. Restart the dashboard after changing `.env`. Reinstall the daily LaunchAgent if the scheduled time changes.

## Phone installation through Tailscale

Keep Tailscale connected on the Mac and phone, signed into the same network. Enable HTTPS certificates for the network. Tailscale Serve remains private; do not enable Funnel.

1. Get the Mac's full `.ts.net` DNS name from `tailscale status --json`.
2. Add `TAILSCALE_HOST=your-mac.your-tailnet.ts.net` to the existing `.env`.
3. Run `npm run build` and restart the dashboard server.
4. Run `tailscale serve --bg http://127.0.0.1:4310` (use your configured `PORT`).
5. Open the printed HTTPS address in Safari on the iPhone.
6. Choose **Share → Add to Home Screen**, enable **Open as Web App** if shown, and tap **Add**.
7. Open the installed app once while connected, so it can save its own offline copy.

On this Mac, the CLI is `/Applications/Tailscale.app/Contents/MacOS/Tailscale`. `serve status` shows the private HTTPS mapping. `serve --https=443 off` removes it without deleting account data. HTTPS certificates renew through Tailscale; the Mac's `.ts.net` certificate name is published in certificate transparency logs, but the dashboard remains private.

If a phone can reach the Mac by Tailscale IP but cannot resolve its `.ts.net` name, check that phone's DNS settings. A custom DNS profile can interfere with MagicDNS even when Tailscale is connected. Avoid changing DNS for the whole network before identifying the device-specific cause.

This Mac also provides an online-only fallback at <http://100.101.125.114:4310/>. It uses private Tailscale TCP forwarding, while Express stays bound to localhost. The forwarding command is `tailscale serve --bg --tcp=4310 tcp://127.0.0.1:4310`; remove only this fallback with `tailscale serve --tcp=4310 off`. The fallback bypasses DNS, but HTTP does not support the service worker, so it cannot provide offline app loading. Use the HTTPS address for the full PWA once name resolution works.

The production build includes the manifest, Home Screen icons, and a versioned service worker. The service worker saves the app shell, fonts, and store logos. The dashboard saves the latest successful API response in this device's local storage. Development mode does not install a service worker. While visible and online, the installed dashboard checks for a new build every minute and when reopened or reconnected. A new version activates only after all its offline files download successfully, then reloads open dashboard pages once. Cookies and saved account data remain intact. Failed downloads keep the previous version. An older installation may need one normal reload to discover this updater; clearing cookies or site data is unnecessary. The online-only HTTP fallback loads new builds on a normal page reload.

Without a connection, the dashboard shows the saved copy and its synchronization time. Each account retains its actual last successful coupon-check time. Expiry, upcoming status, and 48-hour badges use the current Lisbon date even offline. Checks are disabled offline and never queued for later. Live access resumes when connectivity returns. API errors do not overwrite the saved copy. The Mac must remain awake for new data and checks; offline offers can have changed since collection. External coupon images are not saved, but coupon text and conditions remain available.

Manual checks acknowledge immediately and continue on the Mac after the page closes or disconnects. While a manual check runs, the visible dashboard polls every two seconds and shows each selected account’s stage. Android coupon reads include the current store and the number read out of its verified total. Reopening the page restores the live progress or the latest result without starting another check. Offline copies cannot confirm progress or completion. A server restart during an unfinished check reports interruption. Normal shutdown waits for the current check. Older installed dashboard versions retain the previous synchronous API response until their app update activates.

Offline data is private account information stored on that device. Clearing the site's storage removes it; the browser can also evict it. Safari and the installed web app can have separate storage, so load the installed app online before relying on it offline.

This Mac uses the LaunchAgent `local.cc-coupons.server` to start the dashboard at login and restart it after exit. Its definition is `~/Library/LaunchAgents/local.cc-coupons.server.plist`; output goes to `data/server.log` and `data/server-error.log`. It runs separately from the daily collector. Restart it after changing configuration or server code:

```sh
launchctl kickstart -k "gui/$(id -u)/local.cc-coupons.server"
```

Do not restart during a check. `launchctl print "gui/$(id -u)/local.cc-coupons.server"` shows its state. Update its Node executable and project paths if either installation moves. To stop automatic serving, use `launchctl bootout "gui/$(id -u)/local.cc-coupons.server"` and remove its plist. This leaves the daily collector and all account data intact.

Set `ProcessType` to `Interactive` in both LaunchAgents. The Android emulator and accessibility reader inherit the job's resource limits. `Background` priority caused Android's System UI to stop responding during startup, leaving checks on the welcome screen. `Interactive` gives these processes normal application resources; it does not open emulator windows. Reinstall the daily job with `npm run schedule -- install` after this setting changes. For the server, unload and bootstrap its plist after editing it; `kickstart` alone does not reload plist settings.

## Authentication

```sh
npm run login -- account-1
npm run login -- account-2
npm run login -- account-3
```

Each command opens that account's visible Android device. Complete the Continente login and any SMS inside the app. The command preserves the session, closes its window, and checks the account in the background. Allow up to 15 minutes for manual login. Closing the window cancels the flow.

Enter passwords and SMS codes only inside the official app. The monitor does not request them in chat, log them, or store them in configuration. Reauthentication uses the same `login` command. Previous browser profiles are retained under `data/profiles/`, but the configured accounts now use Android. Chrome import is not used for these accounts.

A SQLite process lock covers login, checks, scheduling, and notification dispatch. It prevents concurrent profile use across CLI and dashboard processes. Dead-process locks recover on the next operation.

## Android integration

### Use the card in store

Select **Usar cartão** under the account you want to use. The Mac opens that account's official app and skips coupon selection. It reads the generated barcode and remaining authorization time. The dashboard displays the original code with a countdown and hides it when time expires. Activation does not make a purchase or select coupons.

The authorization is stored locally in SQLite, so reloading the dashboard or restarting its server does not restart the timer. Repeated requests reuse an unexpired authorization. Activation shares the operation lock with checks and login. The Mac must be awake and reachable to activate a card; offline requests are never queued.

The saved dashboard retains the confirmed expiry time while offline. Reloading it offline cannot retrieve the uncached barcode image.

The official app does not expose the timer as accessible text. `src/read-card.swift` uses macOS Vision to read it and verify the barcode before saving the cropped card image. This requires the Swift toolchain from Xcode Command Line Tools. Missing or unreadable authorization data fails without displaying an active card. Card images use the private API, are not cached, and cannot be fetched after expiry.

### Coupon collection

Daily and manual checks also read each account's spendable balance from the official app's home screen. The dashboard shows **Saldo em cartão** with the balance's own verification time, including in its saved offline copy. This is the recorded balance, not a live total after purchases.

**Histórico → Alterações de saldo** shows the detected increases and decreases, the previous and new balances, and the check time. Each account starts from its last saved balance or its first confirmed reading. Only changes between successful readings are recorded. The dashboard shows the latest 200 balance changes, and SQLite retains the full history.

**Histórico → Falhas das verificações** lists the last 60 failures: time, account, reason, step, app version, and whether the second try worked. **Ver ecrã guardado** shows the outline of the screen at that moment. Names, numbers, addresses, form fields and amounts are removed before the screen is saved in SQLite (`check_failures`). The `detail` column also holds the last 25 steps (taps by control ID, screen names, app starts) and the result of each image try.

The line above the accounts shows the result of the day. If an account has no good reading today, it names the account, the reason, and what to do.

The balance is read before coupons, using macOS Vision on the observed balance region. Lifetime savings (**Já ganhou**) and coupon discounts are excluded. An unreadable balance preserves the previous amount and timestamp, displays a failed-update message, and lets coupon collection continue. A later coupon failure does not discard a balance already confirmed during that check.

All account checks read the official app's accessibility tree. The same manual check, dashboard button, daily schedule, history, comparison, and Telegram outbox process its coupons. The collector discovers store names from the full accessibility tree, including off-screen tabs. It reveals the store row vertically, then swipes horizontally to reach tabs on either side.

It opens each store's list entries individually, including upcoming coupons, and waits for complete codes, discounts, conditions, and dates. It scrolls links clear of the app's fixed controls before opening them. Navigation attempts are bounded. Unreachable tabs fail the check. Every list entry must yield a unique slide position and coupon identity before saving. The carousel total must match the list count when WebView reports it. Incomplete or empty results preserve the previous data. The collector reuses the verified layout and reads a fresh one after scrolling or incomplete positioning.

The fixed Back button uses its verified screen position for a direct tap, avoiding another element lookup. Missing or invalid positions fall back to the Android reader's selector lookup. Scrolling links keep selector-based taps because their reported positions can lag behind the app's transitions. Every navigation still validates the resulting screen.

Each device uses Android 16 Google Play ARM64, 3 GB RAM, and two CPU cores. In dedicated mode, device names, ports, and storage are fixed per account:

| Account | Device | Port | Storage |
| --- | --- | --- | --- |
| 1 | `cc_coupons_account_1` | 5558 | `data/android/account-1.avd/` |
| 2 | `cc_coupons_account_2` | 5560 | `data/android/account-2.avd/` |
| 3 | `cc_coupons_account_3` | 5556 | `data/android/account-3.avd/` |
| 4 | `cc_coupons_account_4` | 5562 | `data/android/account-4.avd/` |

Each Android Virtual Device (AVD) definition must point to its own directory under the configured data directory. Set Android to **Português (Portugal)** for each user. After signing in to Continente, open the profile icon → **Definições** → **Idioma** and select **Português**. The app has a separate language preference. The coupon reader validates Portuguese labels. Install [Cartão Continente from Google Play](https://play.google.com/store/apps/details?id=pt.continente.ContinenteTelemovel) and sign in to the matching account.

The SDK defaults to `~/Library/Android/sdk`. Set `ANDROID_HOME` or `ANDROID_SDK_ROOT` for another location. The collector requires `platform-tools/adb`, `emulator/emulator`, and `cmdline-tools/latest/bin/android`. It uses `JAVA_HOME` when set, otherwise the Homebrew OpenJDK installation. Configure these variables in `.env` when the daily job also needs them.

```sh
npm run login -- account-3   # Opens the configured device for manual login
npm run check -- account-3   # Refreshes the dashboard and dispatches notifications
```

Dashboard, CLI, and scheduled checks process the selected accounts one at a time. Each check closes the emulator it started before moving to the next account. The operation lock covers the full run, and notifications are sent after all selected accounts finish.

The monitor uses host graphics (`-gpu host`). Automatic graphics selection used SwiftShader software rendering for hidden emulators on this Mac, adding substantial CPU load during parallel checks.

In dedicated mode, checks can reuse an open device and leave it running. Shared mode requires a closed emulator at the start of each operation. The collector checks the device identity before accessing the app.

Emulators started by the monitor use separate virtual networks (`-feature -WiFiPacketStream`), avoiding connection timeouts seen with these devices on the shared Wi-Fi network. This uses Android’s documented [isolated networking mode](https://developer.android.com/studio/run/emulator-networking-interconnect).

Cold starts use `-no-snapshot`, preserving installed apps and authentication data. The collector flushes Android storage before shutting down a device it started. Quick Boot previously restored a blank sign-in screen. Local commands disable wireless discovery with `ADB_MDNS=0` because the installed ADB discovery service crashed on this Mac.

### Migrate to one emulator

Shared mode uses `cc_coupons_shared` on port `5572`. Set `ANDROID_SHARED_USERS` to distinct Android user IDs in account order. The owner has ID `0`. The steps below migrate the three default accounts.

1. Run `node src/cli.js android-identities` while the three dedicated devices still have their original sessions. This saves account number hashes in the private data directory.
2. Create `cc_coupons_shared` with the same Android 16 Google Play ARM64 system image. Set its storage directory to `data/android/shared.avd` and allocate 8 GiB of internal storage before its first boot.
3. Start the shared device on port `5572` and install the official app for the owner. Verify that `adb -s emulator-5572 shell pm get-max-users` reports at least three.
4. Create two secondary users with `adb -s emulator-5572 shell pm create-user`. For each returned ID, run `adb -s emulator-5572 shell cmd package install-existing --user ID pt.continente.ContinenteTelemovel`. Close the emulator.
5. Run `ANDROID_SHARED_USERS=0,10,11 npm run login -- account-1` with the actual IDs. Repeat for `account-2` and `account-3`. Sign in to the corresponding Continente account in each window and select Portuguese.
6. Run `ANDROID_SHARED_USERS=0,10,11 npm run check` with the actual IDs to verify cold starts. Set the same value in `.env` and restart the dashboard server after successful checks.

The collector verifies the Android user and the Continente account number before reading data, opening a card, or claiming an Advent reward. Back up the dedicated devices before reclaiming their disk space. To return to dedicated mode, restore their storage, remove `ANDROID_SHARED_USERS`, and restart the dashboard server.

### Add a fourth account

In shared mode, wait until the collector is idle. Start `cc_coupons_shared` on port `5572` and check that `adb -s emulator-5572 shell pm get-max-users` reports at least four. Create the new Android user with `adb -s emulator-5572 shell pm create-user cc-coupons-account-4`. Install Cartão Continente for the returned ID with `adb -s emulator-5572 shell cmd package install-existing --user ID pt.continente.ContinenteTelemovel`. Close the emulator.

Append the new ID to `ANDROID_SHARED_USERS` in `.env` and set `ACCOUNT_4_ENABLED=true`. Set `ACCOUNT_4_NAME` if you want a name other than **Conta 4**. Run `npm run login -- account-4` and sign in to a distinct Cartão Continente account. Select **Português** in the app. The monitor checks the new account number against the three recorded accounts, saves its fingerprint, and runs an initial check. Restart the dashboard server once the check finishes.

In dedicated mode, create the fourth device from the table above and install the app. Set `ACCOUNT_4_ENABLED=true`, then use the same login command and restart the dashboard server after the check.

While waiting for a screen, temporary reader timeouts and missing layout roots retry within the readiness deadline without rebooting the device. The `CECE001` and `OEAE001` dialogs and the “Ocorreu um erro!” and “Sem ligação à internet” offline screens share a limit of two “Tentar Novamente” attempts within that deadline. Persistent failures still use the bounded account retry policy.

The reader recognises a popup by its structure (a dialog window or an overlay above the screen), not by its text alone. It closes a popup only with a safe control: a close button, “Agora não” or a similar refusal, or one press of Back when the popup has no control. It never accepts, buys, subscribes, activates, signs out or gives consent, and it never selects stars in the rating popup. A popup that asks for a decision (new terms, a consent, a forced update) stops the check of that account with `APP_DECISION_REQUIRED` or `APP_UPDATE_REQUIRED`. Each popup is closed at most twice, and each wait closes at most four popups. A full-screen page over another page, with a “fechar página” button at the top left, counts as a popup too. The reader closes it only with that button, never with Back.

Coupon, balance and account screens are recognised by several signs. The observed control identifier is used first. If it is missing, two of three other signs must agree (label, position, type). A screen that does not reach this level is still an error; the reader does not guess.

The reader also closes the exclusive-coupon announcement before verifying the account or reading coupons. It requires one visible “Fechar” control inside the announcement. It attempts to close the announcement at most twice per readiness wait. If an unexpected app layout blocks account verification, the collector saves the current screen in the account's error diagnostics.

From December 1 through 24, 2026, each manual or scheduled Android refresh checks for that account’s Advent gift. It opens the calendar from the popup or the home banner, taps the door for the current Lisbon date, and waits for the app to show the reward. If the reward display stalls, the refresh logs it as unconfirmed and reopens the app. It reads the balance and coupons once Home is ready. Once claimed, the app removes the gift banner for that day.

The observed in-app update screen receives one bounded five-minute extension before a retryable timeout. Balance recognition waits up to 90 seconds for the amount after the home screen loads and rechecks the screen between attempts. If a coupon's accessibility label omits the discount unit, the reader verifies that coupon's image. It requires confident text recognition or a strict match to verified artwork, including the unit region, and checks the result against the accessible number. An unclear discount image gets a new picture and another try after three seconds, at most three tries in total. A value that an earlier check confirmed from the image of the same coupon (same brand, code, dates, conditions and amount, in any account) is used again without a new picture. For the balance, the amount that the app gives as text must match a fast read of the picture; without that text, the accurate reader decides alone. The accurate reader may take four minutes, because macOS can rebuild its recognition model first. Unconfirmed discounts preserve the previous snapshot. The bundled Wells €30 and 15% references come from the official images already listed in `src/extraction.js`; their stylized units are not reliably recognized as text.

The app does not expose image URLs in its accessibility tree. The dashboard shows the discount text and coupon conditions without an invented image. Activation and usage remain unknown; the collector never selects, activates, archives, or redeems coupons.

On 5 November 2026, Account 3 retained its login after an app restart and a cold emulator restart without manual login or SMS. The app showed 18 current coupons across Continente (3), Galp (5), Wells (9), and Pizza Hut (1), plus 6 upcoming Continente coupons. An initial empty view resolved after restarting the app. A dashboard-triggered check then opened the emulator, saved all 24 unique coupons, and closed the emulator automatically. Telegram confirmed all 24 new-coupon notifications. Mobile and desktop dashboard views were verified. Idle retention remains untested; restart success does not guarantee permanent authentication.

Accounts 1 and 2 completed unattended Android dashboard checks on the same date, without another login or SMS. Account 1 saved 20 coupons at 13:19:33 UTC: 11 current and 9 upcoming. Account 2 saved 18 coupons at 13:31:42 UTC: 10 current and 8 upcoming. Both logins survived emulator restarts. The complete Account 1 check reused its device and restarted the app; Account 2's complete check cold-started its device. Both devices were then closed with their sessions saved. Telegram confirmed all five new notifications from these checks. Desktop and mobile verification confirmed all three accounts were ready, with Account 3's data unchanged. No idle test was run.

## Check now

```sh
npm run check                  # all accounts
npm run check -- account-1
npm run check -- account-2
npm run check -- account-3
```

The dashboard's account filter also selects the account for its check button. A failed account does not prevent the remaining accounts from being checked. Network and Android control failures receive at most three attempts, separated by 5 and 10 seconds. A changed or unknown screen gets one second try, after all other accounts, with a fresh start of the emulator and the app. Authentication failures, app updates and decisions stop without a second try, and the check never signs in by itself.

If the portal returns its homepage, the checker follows the observed account menu to Cupões. A resulting login form is reported as an expired session, instead of a layout change.

## Telegram

1. Create a bot through Telegram's official BotFather if needed.
2. Start a conversation with the bot or add it to your intended chat.
3. Put its token and your intended chat ID in `.env` locally.
4. Run `npm run telegram-setup` to discover and save the private chat ID.
5. Run a manual check to dispatch queued notifications.

```dotenv
TELEGRAM_BOT_TOKEN=your-token
TELEGRAM_CHAT_ID=your-chat-id
```

New and changed coupons, returns, expiry within 48 hours, authentication failures, and three consecutive failed checks generate notifications. The first successful snapshot counts its offers as new. Names identify accounts in every message. Removed offers are recorded in history without an extra notification. If a refresh fails, expiry reminders still use the last confirmed snapshot and explicitly warn that current availability is unverified.

A confirmed balance change sends the account name, the signed change in euros, and the new balance to the configured Telegram chat. A first reading establishes the balance for comparison. An unchanged balance generates no notification. When a check could not read the coupons or the balance of an account, one notice per check names the account, what is missing, and the day of the saved data. Expiry reminders that use saved data of a failed account ask to confirm the coupon in the portal.

The SQLite outbox deduplicates messages. Missing credentials leave messages pending. Telegram-confirmed sends are marked sent. Explicit transient rejection receives at most three attempts on subsequent checks. A timeout or a crash after dispatch makes delivery uncertain: the program retains the message for review and does not blindly resend it. Telegram has no send-message idempotency key, so guaranteed delivery and absolute duplicate prevention cannot both be promised after a lost response.

Inspect delivery state without displaying tokens:

```sh
sqlite3 data/coupons.sqlite 'SELECT state, count(*) FROM outbox GROUP BY state;'
```

Messages themselves contain coupon details. Do not publish the database.

## Daily scheduling on macOS

```sh
npm run schedule -- install
npm run schedule -- status
npm run schedule -- uninstall
```

Set `DAILY_CHECK_TIME=09:00` in `.env` and run `npm run schedule -- install` to set the daily trigger. macOS uses the Mac's local clock for the trigger. The app uses Lisbon time for the daily guard, which matches the Mac's Madeira time zone.

The LaunchAgent is `local.cc-coupons.daily`. Its calendar trigger fires at the configured time and catches up when the Mac wakes from sleep. The agent also checks at login and skips any day it already attempted. While the Mac is overloaded (more waiting work than processor cores, over one or five minutes), the scheduled check looks again every two minutes and starts at the latest two hours after the configured time. Manual checks start at once. If another operation holds the lock, the scheduler retries once a minute for up to 15 minutes.

Checks that fail consume that day's scheduled attempt. The monitor retries transient failures inside the check, preserves previous data, and sends a repeated-failure alert after three failed checks. Manual checks remain available.

To inspect the generated property list before installation:

```sh
npm run schedule -- print
```

The schedule uses the installed Homebrew formula's stable Node path when available. Other installations use the current absolute Node executable. Reinstall the schedule if the project or that executable moves.

## What was verified on the actual website

On 4 November 2026, the authenticated desktop page was `https://cartaocontinente.pt/IniciarSessao.aspx`, with account navigation and coupon rendering at `/AMinhaConta.aspx`. Personalized coupons were accessible on the Cartão Continente portal. Both independent account profiles passed repeated headless checks. The portal exposed Continente, Galp, and Wells tabs.

The site uses OutSystems page/AJAX updates. No undocumented JSON endpoint is assumed or called. The extractor uses observed `.TituloDadosConta`, `.MyAccountLeftMenu`, `.insignia-name`, `.circle-active`, `wtCouponsContainer`, `.new-coupon`, `.coupon-date-info`, `.coupon-descr`, `.coupon-code`, and `.cupoes-insignias-image` markup. It waits for the observed account-page POST and selected-brand state before reading each tab.

- Exact coupon IDs, conditions, minimum purchase thresholds, and Portuguese date ranges come from the page.
- Discounts are images. Twelve image assets were visually checked and mapped to their displayed value. Unknown images remain available in the dashboard with an explicitly unknown numeric discount; no value is guessed from an unfamiliar filename.
- Start/end dates use Lisbon time. A coupon is valid through the end of its printed expiration day. Future coupons are separate from currently usable coupons.
- The site's `coupon-holder-inactive` class also occurs on future offers. It is **not** treated as an activation or usage flag.
- Activation-required, activated, and used remain `null` where the portal provides no confirmed information. The monitor never activates or redeems a coupon.
- The portal explicitly says app-exclusive coupons may require the mobile app. The web collectors cannot claim coverage of those offers; the Android collectors read the offers visible in each account’s app.
- One account initially received HTTP 247 verification HTML inside AJAX requests (`winsocks is not defined`), leaving a spinner or blank page. A manual login in regular Chrome followed by full navigation to `/AMinhaConta.aspx` allowed the website's verification to complete. The verified session was imported into its independent profile, and a headless check retrieved the complete snapshot. The monitor still stops with `MANUAL_VERIFICATION` if this response returns; it never treats partial data as a complete result. No challenge code is patched or manually invoked by the monitor.
- No authenticated zero-coupon state was available during inspection. An empty brand result therefore fails closed as `UNVERIFIED_EMPTY_STATE`, preserving previous data. Verify actual empty-state markup before supporting confirmed empty snapshots.

## History and comparison

SQLite records are separated by account and coupon key (brand, printed code, campaign start date). Each successful full snapshot detects new, changed, removed/expired, and returned coupons transactionally. A changed campaign start date is treated as a new campaign; description, discount, end date, and other eligibility changes within a campaign create change events. Cosmetic URL changes for known discount images do not trigger notifications. Unknown image changes do.

The dashboard shows current offers, future offers, 48-hour expiry warnings, and offers first detected in the previous 48 hours. Filters select account, status, and latest expiration date. The comparison groups offers with identical conditions and dates; it does not assume different product categories are equivalent. An unverified account displays “Por verificar”.

Circular store selectors group coupons by brand, following the mobile app's navigation pattern. Only stores with saved records appear. The selected store applies to coupons, account comparison, history, and the availability counts. A dot marks stores with new current or upcoming coupons for the selected account; comparison always includes all accounts. Account, status, and date filters remain available. Store logos are saved locally so navigation does not depend on external image requests.

The dashboard shows the latest 200 history events; the complete event history and previous snapshots remain in SQLite. Expired offers remain available through the status filter, even if no further successful website check has run.

## Local data and troubleshooting

Everything private lives under `data/`, ignored by Git. `.env`, build output, browser data, debug screenshots, and logs are also ignored. The data directory uses owner-only permissions. If setting `DATA_DIR`, use a location outside the repository. The SQLite database is local and not encrypted by this app; protect the Mac and its backups.

- `data/coupons.sqlite`: accounts, snapshots, events, notification outbox, and scheduler state.
- `data/checks.log`: timestamps, account IDs, safe status codes, counts, and collection source (`android` for the configured accounts).
- `data/debug/`: failure screenshots, with headers, account sidebar, form fields, and login frames masked. At most 20 generated failure screenshots are retained. Treat all screenshots as private.
- `data/android/`: private emulator storage and logs. The `account-N-last-error` and `account-N-last-balance-error` files retain separate diagnostics for coupon and balance failures. The `account-N-previous-…` files keep the failure before that one, for example the first of two tries. The PNGs may contain account information. The JSON files record the time, error code, and stack. Temporary accessibility captures are removed after each check.
- `data/launchd.log` and `data/launchd-error.log`: scheduled process output.

If the portal changes, keep the previous database, inspect the authenticated page, and update the extractor and its tests. A failed check never confirms an empty inventory.

The HTTP server checks Host and Origin, refuses cross-site requests, and does not expose profile files or tokens. With `TAILSCALE_HOST`, only loopback connections can reach the server; its exact HTTPS hostname is accepted from the local Tailscale proxy. Forwarded headers never expand the allowed hosts or origins. Tailscale network policy controls which devices can connect. Without that setting, devices on the local network can also access the dashboard. There is no separate app password: permitted devices can view coupons and trigger checks. The Mac must remain awake and the server must remain running. Any program running as your macOS user can still access local data. Do not expose the server through port forwarding, Funnel, or a public proxy.

For development, run `npm start` and `npm run dev` in separate terminals. Vite proxies API traffic to the configured backend port and only accepts the two local development origins. Production serves the built dashboard directly from Express.

## Verification

```sh
npm test
npm run build
```

Tests cover date parsing/DST, expiry boundaries, observed markup in a real headless Chrome instance, failed extraction preservation, account separation, history, deduplication, process locks, Telegram delivery outcomes, the schedule gate, local API request checks, Android detail parsing and complete-store collection, and mobile store selection across coupon, comparison, and history views. `test/simulator.test.js` replays invented app screens with 69 breakages (unknown popups, moved or renamed controls, slow screens, lost sessions) through the real check. Dashboard tests use synthetic offers. Telegram tests use a fake transport and do not contact recipients.

PWA tests build the production app and restart a persistent headless browser offline. They verify installability, icon sizes, saved coupon details, account comparison, disabled checks, and recovery without replayed requests. Update tests cover migration from an older cached app, two open tabs, automatic foreground checks, preserved cookies and local storage, failed downloads, and offline recovery. Offline unit tests cover expired coupons, stale running state, unavailable storage, corrupt snapshots, and access denials. These checks do not prove installation on a physical iPhone.

The live check establishes current portal access, not permanent authentication. Sessions can expire and need another manual SMS login. Actual Telegram delivery requires configured credentials and separate confirmation from Telegram.

## Modules

- `src/auth.js`: independent profiles, interactive login, scoped Chrome import, screenshots.
- `src/android.js`: dedicated emulator lifecycle, manual app login, and accessibility-based coupon collection.
- `src/image-text.js`: runs the Swift image readers with a time limit.
- `src/screens.js`: recognition of app screens and popups, and the choice of a safe close control.
- `src/failures.js`: failure history and removal of personal data from saved screens.
- `src/status.js`: result of the day for each account, shared with the dashboard.
- `src/extraction.js`: observed portal navigation and coupon parsing.
- `src/storage.js`, `src/dates.js`: SQLite, comparison/history, and Lisbon dates.
- `src/notifications.js`: Telegram outbox dispatch and deduplication.
- `src/monitor.js`, `src/lock.js`: orchestration, retries, logging, and mutual exclusion.
- `src/schedule.js`: launchd setup and daily schedule gate.
- `src/server.js`, `dashboard/src/`: local-network Express API and React dashboard.

Manrope font files in `public/fonts/` use the included SIL Open Font License.

Store marks in `public/stores/` identify their respective brands and remain the property of their owners. Sources: [Cartão Continente icon](https://cartaocontinente.pt/PortalCartaoContinente_Resources/img/logo_continente.png), [Galp wordmark](https://www.galp.com/pt/img/logo-galp.png), the inline Wells wordmark on [Wells](https://wells.pt), and the following assets from [Grupo Ibersol](https://www.ibersol.pt/): [Pizza Hut](https://www.ibersol.pt/wp-content/uploads/2018/12/logo_pizzahut.png), [Taco Bell](https://www.ibersol.pt/wp-content/uploads/2025/09/logo_tacobell.png), [KFC](https://www.ibersol.pt/wp-content/uploads/2018/12/logo_kfc.png), and [Pans & Company](https://www.ibersol.pt/wp-content/uploads/2018/12/logo_pans.png). They are not covered by the project's code license.

Grupo Ibersol provides three more restaurant logos. [MiiT](https://www.ibersol.pt/wp-content/uploads/2024/11/logo_miit.png), [Pret A Manger](https://www.ibersol.pt/wp-content/uploads/2024/10/pret_logo_cor_PT.png), [Sol](https://www.ibersol.pt/wp-content/uploads/2018/12/logo_sol.png).

Two wordmarks come directly from the stores. [note!](https://noteonline.pt/cdn/shop/files/logo_HP_NOL_note.png?v=1780066399&width=521), [ZU](https://zu.pt/cdn/shop/files/zu_logo.webp?v=1774430641&width=256).

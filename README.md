# StoryGraph Sync for CrossPoint

Automatically keep **The StoryGraph** updated with what you read on your e-reader — including your progress, reading time per sitting, finish dates, shelf statuses, and book highlights — straight from your e-reader's File Manager webpage (`/files`).

> **Tested on:** **CrossInk 2.0.0** (XTEInk X4 Pro)  
> **Also works on:** **CrossPoint 2.0.0** RC / nightly builds

| Your Bookshelf | Account Settings & Sync Controls |
| :---: | :---: |
| <img src="docs/bookshelf-preview.png" alt="StoryGraph Sync Bookshelf UI" width="400" /> | <img src="docs/account-settings-preview.png" alt="StoryGraph Sync Account Settings" width="400" /> |

## What It Does

- **Visual Bookshelf (Shelf or List view):** Shows your books on a wooden shelf with their StoryGraph cover art, organized into collapsible **Currently Reading**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections — with quick filter tabs, search, sort, and a **Shelf / List** switch.
- **Growing Read Bookcase:** Finished books under **Read** arrange neatly on full-width wooden shelves using their real StoryGraph covers (`8` per shelf on computers, `4` on phones), with clothbound covers for books without cover art and a little potted plant on shelves that still have room to grow. Hover a cover for details, click it to pull out the full card (`✕` puts it back), or use **Show more / Show all** past 48 books.
- **Automatic Reading Diary:** Records each reading sitting in the background (time of day, how long you read, and your page/percentage progress) and logs it to StoryGraph's **Reading Journal**. Accidental taps can be hidden with 1-click **Skip** (or brought back with **Restore**).
- **Statuses & Dates Made Easy:** Sync percentage or page progress, mark books **Read**, **Paused**, **DNF** (Did Not Finish), **Resume**, or **Start Reread** (or just drop EPUBs into `/Read/`, `/Paused/`, or `/DNF/` folders on your SD card). Keeps your start and finish dates aligned without overwriting earlier dates already saved on StoryGraph, and lets you **Change Edition** or **Pull Status** back from StoryGraph anytime.
- **Book Highlights & Quotes:** Reads highlights from `/My Clippings.txt` when you ask it to, so you can **Attach** favorite quotes to a reading sitting or **Post** them straight to that book's StoryGraph Reading Journal (marked **Posted ✓** once sent).
- **Private & Safe:** Your StoryGraph login cookies stay strictly inside your web browser — they are never saved onto your SD card or sent anywhere except The StoryGraph.

---

## Quick Setup Guide (4 Steps)

### Step 1 — Install & Reboot
1. On your e-reader, turn on **Settings → System → Plugins** (or **Connectivity → Plugins**).
2. Open **Home → Plugins → Plugin Hub**, find **StoryGraph Sync**, and tap **Install**.
3. **Reboot your e-reader once** so it starts recording your reading sessions.

<details>
<summary>Alternative: Manual SD Card Install (if not using Plugin Hub)</summary>

1. Connect your e-reader in **USB Drive** mode (or insert its microSD card into your computer).
2. Copy everything inside [`storygraph-sync.crosspoint-plugin/`](storygraph-sync.crosspoint-plugin/) into `/.crosspoint/plugins/storygraph-sync/` on your SD card.
3. Eject safely, enable **Plugins** in settings, and **reboot once**.

</details>

---

### Step 2 — Read a Few Pages
Open any book on your e-reader, read a few pages, and return to the Home screen. Your e-reader quietly logs your progress and reading time to your SD card without turning on Wi-Fi while you read.

---

### Step 3 — Connect Your StoryGraph Account (One-Time Setup)
Because The StoryGraph doesn't have an official sign-in button for third-party apps, the plugin borrows your existing logged-in browser session instead of asking for your password.

#### Copy your login cookie (Easiest way: Cookie-Editor)
1. Install the free **Cookie-Editor** extension in your browser (Chrome/Edge/Firefox on computer, **Firefox** on Android, or **Safari** on iOS).
2. Log into `https://app.thestorygraph.com/` in that browser.
3. Open **Cookie-Editor** on that page and click **Export → JSON** (or **Header String**).

<details>
<summary>Alternative (Computer without extensions): Copy with F12 DevTools</summary>

1. Log into `https://app.thestorygraph.com/` on your computer (on the same home Wi-Fi as your e-reader).
2. Press **F12** → click the **Network** tab → press **F5** to reload.
3. Click the first `app.thestorygraph.com` item → scroll down to **Request Headers** → copy the `cookie` line (or right-click → **Copy as cURL**).

</details>

#### Paste & Connect
1. Turn on **File Transfer** on your e-reader and open `http://crosspoint.local/files` in the **same browser** you used above.
   - *Tip:* Using `http://crosspoint.local/files` instead of a numeric IP keeps you signed in even if your Wi-Fi router gives your e-reader a different address later. If you set up on a computer and want to use your phone later, click **Account Settings → Advanced & Backup → Export Settings** and import that file on your phone.
2. Open **Account Settings**, paste what you copied into **StoryGraph Cookies**, and click **Verify Session**.
3. Wait for the green **Connected** badge!
   - *(Optional)* Under **Account Settings**, change **Journal device label** (e.g. `X4 Pro`) or uncheck **Include reading duration in StoryGraph journal notes**.

---

### Step 4 — Match Your Books & Sync
- **Match a book:** Click **Link Book** on a book card and pick the right edition from your **Current Reads**, by **Search StoryGraph**, or by pasting its StoryGraph book link.
- **Sync your progress:** Click **Sync Now** on one book or **Sync All** at the top to send your progress, reading sittings, finish dates, and finished statuses to StoryGraph. Long batch runs include a **Cancel** button that stops safely after the current book finishes.
- **Add books you already finished:** Open **Browse SD Library**, pick any book on your SD card, click **Add & Link**, and choose **Mark Read** (great for building up your **Read** bookcase!).
- **Manage sittings & quotes:** Click **History** on any book to review each reading sitting, **Skip / Restore** accidental opens, click **Clean Journal** or **Open Journal ↗**, or open **Quotes** to **Attach** or **Post** highlights from `/My Clippings.txt`.
- **Change status or edition anytime:** Hover a book cover (or tap on touchscreens) and click `⋯` to **Mark Read**, **Pause**, **DNF**, **Resume**, **Start Reread**, **Change Edition** (without losing your reading history), **Pull Status**, **Unlink**, or **Ignore** samples/manuals (restorable anytime under **Tools & Preferences → Ignored Books**).
- **Keep things tidy:** Open **Tools & Preferences** for **Pull Status & Covers** (updates covers and statuses for all linked books), **Clean Journals** (cleans up stray `0%` or duplicate `100%` StoryGraph artifacts), **Compact Outbox** (or click the **Compact Now** banner if it appears to keep the temporary log small), and **Import Session History**.

---

## Quick FAQ & Troubleshooting

| Question | Answer |
| --- | --- |
| **Where do posted or attached Quotes show up?** | In that book's **Reading Journal** on StoryGraph (formatted as `> "..."` quote notes). Click **Open Journal ↗** inside **History** to jump straight there. |
| **How do I load covers for books I already linked?** | Click **Verify Session** (updates Current Reads covers) or **Tools & Preferences → Pull Status & Covers** (updates all linked books). |
| **What do `/Read/`, `/Paused/`, and `/DNF/` folders on the SD card do?** | Putting a book in `/Read/` marks it **100% — Ready**; `/Paused/` and `/DNF/` highlight the `⋯` menu and matching status button with fewer confirmation popups. |
| **Will Sync All overwrite books marked Read, Paused, or DNF?** | No. **Sync All** skips finished, paused, DNF, and `0%` books, and keeps any earlier start date you already had on StoryGraph. |
| **What does "Journal unsynced" or "Needs reconciliation" mean?** | **Journal unsynced** means your reading % matches StoryGraph, but you still have individual reading sittings waiting to sync (included in **Sync All**). **Needs reconciliation** means an interrupted upload may have posted a sitting twice — click **Open Journal ↗** to check, then tap **Mark Synced** or **Retry**. |
| **I see a red "Session expired" badge or a Cloudflare error.** | Click the red **Session expired** pill (opens Account Settings), make sure your computer/phone and e-reader are on the same home Wi-Fi (no VPN), reload `app.thestorygraph.com`, copy fresh cookies, and click **Verify Session**. |
| **My books aren't showing up after installing.** | Make sure **Plugins** is turned on in your e-reader's settings, **reboot once** after installing, then open any book and exit back to Home. |

---

## Advanced & Developer Info

<details>
<summary>Optional: Bring over old reading history via USB (<code>backfill_sd.py</code>)</summary>

If you read books on your e-reader *before* installing this plugin, you can recover those percentages, durations, and dates over USB:

```bash
python backfill_sd.py --write-sd
```

*(Pass `--sd-root E:\` if it doesn't find your e-reader automatically.)* Eject safely, start **File Transfer**, and reload `/files` — your past progress and dates will appear alongside your new sessions.

</details>

<details>
<summary>How Cookies, Privacy & Log Compaction Work</summary>

- Browser cookies are stored strictly in browser `localStorage` and never written to the microSD card; `_storygraph_session` refreshes automatically whenever StoryGraph sends `Set-Cookie`.
- Because firmware limits outbound request headers to `4,096` bytes / `16` headers, the plugin automatically trims non-essential cookies if needed (preserving `_storygraph_session`, `remember_user_token`, `cf_clearance`, and `__cf_bm`).
- Non-secret settings (**Shelf / List** view, **Journal device label**, batch toggles) are stored on the SD card inside `storygraph-map.json` so they follow your device across browsers and Wi-Fi IPs.
- `events.jsonl` acts as firmware's 4 KB outbox; whenever it reaches 3 KB, a one-click **Compact Now** banner moves sittings into `reading-history.json` (or enable **Auto-compact after Sync All**).

</details>

<details>
<summary>Repository Structure & Developer Build / Tests</summary>

```text
storygraph-sync/
├── .github/workflows/release.yml        # Automated ZIP + .sha256 GitHub Release workflow (notes from CHANGELOG.md)
├── src/
│   ├── core.js                          # Pure parsers, history ledger, clippings, and sync helpers
│   └── plugin.js                        # Readable source for the browser plugin UI (loads core.js)
├── scripts/
│   ├── build.mjs                        # Zero-dep builder -> core.js & plugin.js (each <256 KB)
│   └── extract-release-notes.mjs        # Extracts matching version notes from CHANGELOG.md for GitHub Releases
├── storygraph-sync.crosspoint-plugin/   # Installable Plugin Hub payload
│   ├── manifest.json
│   ├── device.json
│   ├── core.js
│   ├── plugin.js
│   ├── README.md
│   └── DETAILS.md
├── backfill_sd.py                       # Optional USB historical cache backfill tool
├── harness/                             # Local mock CrossPoint + StoryGraph test harness
│   ├── server.mjs
│   └── test.mjs
├── docs/
│   ├── architecture.md                  # Technical design & firmware plugin API notes
│   ├── bookshelf-preview.png            # Bookshelf UI screenshot (metadata-stripped)
│   └── account-settings-preview.png     # Account Settings screenshot (metadata-stripped)
└── LICENSE
```

Build `storygraph-sync.crosspoint-plugin/core.js` and `plugin.js` and run the local test harness (Node.js 18+, zero dependencies):

```bash
node scripts/build.mjs
node --check src/core.js
node --check src/plugin.js
node --check storygraph-sync.crosspoint-plugin/core.js
node --check storygraph-sync.crosspoint-plugin/plugin.js
node --check harness/server.mjs
node harness/test.mjs
```

</details>

## License

[MIT](LICENSE)

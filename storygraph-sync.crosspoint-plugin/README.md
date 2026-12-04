# StoryGraph Sync

Sync reading progress, per-session reading journals, and reading dates from **CrossPoint** / **CrossInk** to **The StoryGraph** from the File Manager Web UI (`/files`).

> **Compatibility:** Tested on **CrossInk 2.0.0** (XTEInk X4 Pro) and compatible with **CrossPoint 2.0.0** (`firmware_family: crosspoint`, `plugin_api >= 1`). Per-session duration tracking uses `reader.session` events; firmware builds that only emit `reader.exit` still track reading progress checkpoints seamlessly.

## 1. Install & First Boot

- **Via Plugin Hub (Recommended):** Open **Home → Plugins → Plugin Hub** (or the Plugin Hub WebUI), install **StoryGraph Sync**, then **reboot once** so firmware registers `reader.exit` and `reader.session` subscriptions.
- **Manual SD Install:** Copy the `storygraph-sync.crosspoint-plugin` folder to `/.crosspoint/plugins/storygraph-sync/` via **USB Drive** mode or an SD card reader, enable **Settings → System → Plugins** (or **Connectivity → Plugins**), and **reboot once**.
- Open a book, read, and exit back to Home so firmware records progress in `events.jsonl`.

## 2. Sign In (Browser Cookies)

- **Desktop:** Log into `https://app.thestorygraph.com/` → **F12** → **Network** → reload (**F5**) → click `app.thestorygraph.com` → copy the `cookie` header (or **Copy as cURL**).
- **Phone (no PC):** Open `https://app.thestorygraph.com/` in **Firefox** (Android) or **Safari** (iOS) with the **Cookie-Editor** extension → tap **Export → JSON** (or **Header String**). *(Open `/files` in that same browser so `User-Agent` matches, or use **Export Settings** on desktop and **Import Settings** on phone under **Account Settings → Advanced & Backup**.)*
- Start File Transfer on your e-reader, open `http://crosspoint.local/files`, expand **Account Settings**, paste into **StoryGraph Cookies** (supports cookie headers, Cookie-Editor JSON, Netscape `cookies.txt`, and cURL), and click **Verify Session**.

> Credentials are never written to the microSD card; session cookies stay strictly in browser `localStorage` (use `http://crosspoint.local/files` so they survive DHCP IP changes), and `_storygraph_session` rotates automatically whenever StoryGraph sends `Set-Cookie`. Firmware enforces a 4 KB total request-header limit (`4,096` B, max 16 headers), so the plugin automatically trims non-essential cookies if needed — if you paste a very large header, keeping only `_storygraph_session` and `cf_clearance` avoids header-size errors.

## 3. Link & Sync Books

### Bookshelf, Statuses & Covers
- **Bookshelf & List views:** Active books appear in a **Bookshelf** grid by default inside collapsible **Currently Reading**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections (switchable anytime via **Shelf / List**, persisted on your SD card). Filter by **All**, **Reading**, **Needs Sync**, **Read**, **DNF**, or **Unlinked**, search by title/author, or change **Sort**.
- **Growing Read Bookcase:** In **Shelf** view, books under **Read** appear as a growing full-width wooden bookcase using real StoryGraph front covers (8 per shelf on desktop, 4 on phones, with clothbound covers for books without cover art and a minimalist potted plant accent while shelves have room to grow), showing full title/author info on hover, pulling out into a full detail card when clicked (with `✕` to return it to the shelf), and paginating at 48 books (`Show more` / `Show all`) so hundreds of finished books stay fast and browseable.
- **Book covers & hover actions:** Linked books and search results display StoryGraph covers (falling back to a monogram until populated via **Verify Session**, linking, sync, or **Pull Status**). Hover a cover (or tap directly on touchscreens) to access the primary action (**Sync Now** / **Link Book**) and `⋯` options menu.
- **Hidden `⋯` options menu:** Keeps secondary and destructive actions safe from accidental clicks — **Change Edition** (switch editions without losing history), **Mark Read**, **Pause**, **DNF** (available on active and **Paused** books), **Resume**, **Start Reread**, **Pull Status**, **Unlink**, and **Ignore** (restorable under **Tools & Preferences → Ignored Books** or **Browse SD Library**).
- **SD folder hints:** Books moved into `/Read/` are automatically recognized as **100% — Ready** (even after firmware logs a `0%` cache reset). Moving a book into `/Paused/` or `/DNF/` highlights its `⋯` menu and matching action without extra confirmation prompts.
- **Older or already-finished books:** Expand **Browse SD Library** to pick any book on your SD card and click **Add & Link** to mark it **Read** or pre-link it before reading.

### Syncing Progress, Dates & Reading Sessions
- **Per-session reading diary:** Every `reader.session` sitting is preserved 1:1 in `reading-history.json` (never merged across same-day sittings, and kept across folder moves or outbox compaction). Firmware builds that only emit `reader.exit` record `progress_checkpoint` entries. Click **History** on any book to expand it full-width and view each sitting (`Reading session N`, time of day, duration, `start% → end%`), with 1-click reversible **Skip** / **Restore** for accidental taps.
- **Sync Now & Sync All:** Click **Sync Now** on one book or **Sync All** in the header (with a safe **Cancel** button during batches) to push progress, reading sessions, **Read** completions, and start/finish dates (preserving earlier start dates already on StoryGraph). **Sync All** automatically skips `Read`, `Paused`, `DNF`, and `0%` open-only resets.
- **Journal notes & device label:** Sessions post chronologically to StoryGraph's **Reading Journal** with duration notes (e.g. `20:10–20:55 · 45m read on CrossPoint`) — customize **Journal device label** or toggle duration notes in **Account Settings**.
- **Badges:** **Journal unsynced** means progress matches StoryGraph but unposted reading sessions remain (included in **Sync All**). **Needs reconciliation** means an interrupted post left ambiguous remote entries — click **Open Journal ↗** to check, then choose **Mark Synced** or **Retry**.

### Highlights & Journal Quotes
- Click **Quotes** inside any book's expanded **History** panel (or **Load Clippings** under **Tools & Preferences**) to parse highlights from `/My Clippings.txt`.
- **Attach** adds a highlight to a pending session so it posts with that sitting's note; **Post** sends it immediately to that book's StoryGraph **Reading Journal** (marked **Posted ✓** once sent; view via **Open Journal ↗**).

### Tools & Maintenance
- **Tools & Preferences:** Batch **Pull Status & Covers**, **Load Clippings**, **Clean Journals** (repairs stray `0%` or un-ledgered duplicate `100%` StoryGraph artifacts while preserving genuine sessions, with automatic retry/backoff and a clean-book cache), **Compact Outbox** (plus a one-click **Compact Now** banner near firmware's `4 KB` cap), **Import Session History** (`.json`/`.jsonl` file or paste), **Ignored Books**, and batch toggles.
- **Account Settings:** Click the header status pill anytime to open or close **Account Settings** (auto-opens if your session expires and auto-collapses after **Verify Session** succeeds), with a Desktop & Phone cookie guide, **Show/Hide** toggle, live `4.0 KB` header meter, live note preview, and **Advanced & Backup** (**User-Agent**, **Export / Import Settings**).

## 4. Historical Progress Backfill (Optional USB Tool)

To recover reading percentages, durations, page turns, and dates from before the plugin was installed (or after moving books to `/Read/`), use the optional `backfill_sd.py` script from the GitHub repository in **USB Drive** mode:

```bash
python backfill_sd.py --write-sd
```

*(Pass `--sd-root E:\` if auto-detection doesn't find the drive.)* Eject safely, switch back to **File Transfer**, and reload `/files` — historical percentages, reading times, and dates appear automatically via `backfill.json` without modifying `storygraph-map.json`.

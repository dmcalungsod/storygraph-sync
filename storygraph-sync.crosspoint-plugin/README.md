# StoryGraph Sync

Automatically send your reading progress, reading time per sitting, finish dates, shelf statuses, and highlights from your **CrossPoint** / **CrossInk** e-reader to **The StoryGraph** right from the File Manager webpage (`/files`).

> **Works on:** **CrossInk 2.0.0** (XTEInk X4 Pro) and **CrossPoint 2.0.0** builds.

## 1. Install & Reboot

1. Turn on **Settings → System → Plugins** (or **Connectivity → Plugins**) on your e-reader.
2. **Plugin Hub (Recommended):** Open **Home → Plugins → Plugin Hub**, install **StoryGraph Sync**, and **reboot once** so your e-reader starts recording reading sessions.
   - *(Manual install: copy `storygraph-sync` into `/.crosspoint/plugins/storygraph-sync/` over USB and reboot once.)*
3. Open a book, read a few pages, and return to the Home screen so your first reading session is recorded.

## 2. Sign In (One-Time Cookie Copy)

Because The StoryGraph doesn't have an official login button for plugins, you copy your existing browser session once instead of typing your password:

1. **Easy method (Phone or Computer):** Install the **Cookie-Editor** browser extension, log into `https://app.thestorygraph.com/`, open Cookie-Editor, and tap **Export → JSON** (or **Header String**).
   - *(On a computer without extensions: press **F12** → **Network** → reload `app.thestorygraph.com` → click the top document request → copy the `cookie` request header or **Copy as cURL**.)*
2. Start **File Transfer** on your e-reader and open `http://crosspoint.local/files` in that **same browser**.
3. Click the **Settings (⚙️)** icon in the header (or the status pill) to open **Account**, paste what you copied into **StoryGraph Cookies**, and click **Verify Session** until you see a green **Connected** badge.

> **Privacy & Tips:** Your cookies stay strictly in your web browser and are never saved to your microSD card. Use `http://crosspoint.local/files` so your sign-in stays intact if your Wi-Fi address changes, or use **Settings → Account → Advanced & Backup → Export / Import Settings** to move setup between desktop and phone.

## 3. Bookshelf, Syncing & Quotes

### Bookshelf & Growing Read Bookcase
- **Shelf & List views:** Active books appear with StoryGraph covers and 3D standing page edges scaled to each book's page count across **Currently Reading**, **To Be Read**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections (filterable, searchable with `/`, sortable by Smart, Recent, Progress, Title, Author, or Pages, and switchable anytime with **Shelf / List**).
- **Growing Read Bookcase:** Finished books under **Read** line up in a full-width wooden bookcase using your real StoryGraph covers (`8` per shelf on computers, `4` on phones, with page-count-proportional book thickness, year filter chips, clothbound title covers when cover art is missing, and a little potted plant when a shelf has open space). Hover a cover for details, click to pull out the full card (`✕` or `Esc` puts it back), and use **Show more / Show all** past 48 books.
- **Quick actions & TBR Spinner:** Hover a cover (or tap on touchscreens) for **Quick Link** (1-click match from **Current Reads** or **To-Read**, plus a **Quick Link All (N)** banner when 2+ unlinked books match), **Sync Now** / **Link Book** (with To-Read chips), and the `⋯` menu (**Start Reading**, **Set Pages**, **Change Edition**, **Mark Read**, **Pause**, **DNF**, **To Be Read**, **Resume**, **Start Reread**, **Pull Status**, **Unlink**, and **Ignore**). Use **Pick Next Read** in **To Be Read** to roll a random book by length (`Any`, `Short <250p`, `Medium`, `Long 450+p`) with repeat-avoiding **Spin Again** and 1-click **Start Reading** (or link out to StoryGraph for fetched unlinked TBR books). Moving books into `/Read/`, `/To-Read/` (`/TBR/`), `/Paused/`, or `/DNF/` SD folders highlights matching actions automatically.
- **Reading Stats & SD Library:** Expand **Reading Stats** right above the shelf for yearly or All-Time books finished, synced **StoryGraph Reading Goals** (**Books**, **Pages**, and **Hours** pulled automatically on Verify Session or via **Sync Goals**), optional local book targets, weighted `pp/hr` pace, pages read, time read, reading streaks, 12-month activity, a compact GitHub-style daily heatmap (with weekday & month labels), Time-of-Day distribution, a **Day-of-Week (`Mon`–`Sun`)** breakdown, and **Personal Records** (longest sitting, biggest day, thickest/thinnest book, fastest finish), lazy-loading yearly archive files when needed, plus **Share Card (.png)** to preview a monthly or yearly wrap-up image in 4 minimalist styles (**Gallery**, **E-Ink**, **Shelf**, **Obsidian**) featuring all finished book covers (with instant style switching, a **Top 8** toggle, reading cadence bars, Time-of-Day persona, **Save PNG** button, and clothbound fallbacks when offline). Open the **Settings (⚙️)** button → **SD Library** (with folder search and **Hide linked**) to pick any book on your SD card and click **Add & Link**.

### Reading Diary & Quotes
- **Automatic sittings & ETA:** Every reading sitting saves locally with its time of day, duration, and progress change (showing estimated reading time left like `~2h 15m left` on active books). Expand **History** on any book to inspect sittings, **Skip / Restore** accidental opens, click **Clean Journal** or **Re-post Journal** (posts missing sittings without duplicating), check **Open Journal ↗**, or jump straight to **Rate / Review ↗** (also surfaced automatically in the progress bar whenever you finish a book).
- **Sync Now & Sync All:** Push progress, reading sittings, **Read** completions, and dates (preserving earlier dates already on StoryGraph; `Sync All` skips Read, Paused, DNF, and `0%` resets, and has a safe **Cancel** button). Customize **Journal device label** or toggle duration notes under **Settings → Account**.
- **Highlights & Quotes (`Highlights & Quotes` drawer):** Expand **Highlights & Quotes** right above your bookshelf (or click **Quotes** inside **History** / **Settings → Tools → Load Clippings**) to search and filter all highlights from `/My Clippings.txt` by book, **Copy**, **Export (.md)**, **Attach** them to pending sittings, or **Post** them straight to your StoryGraph Reading Journal (tracked as **Posted ✓**).

### Helpful Maintenance & Backup Tools
Open **Settings (⚙️) → Tools** to customize your **Shelf theme** (`Warm Oak`, `Dark Walnut`, `Minimal Slate`) and **Bar accent** (`Emerald`, `Amber`, `Ocean`, `Sakura`), or run **Pull Status & Covers** (updates covers & statuses for all linked books), **Fill Missing** (fast-fetches only books missing covers or page counts), **Fetch To-Read** (loads your StoryGraph To-Read shelf both for quick linking and directly into the **To Be Read** view so you can browse or spin **Pick Next Read**), **Clean Journals** (repairs stray `0%`, duplicate `100%`, duplicate `No date` status entries, and cumulative page-count artifacts), **Compact Outbox** (automatically drains `events.jsonl` to `1 B` once sessions are archived in `reading-history.json`), **Archive Old Years** (splits prior-year sessions into `reading-history-YYYY.json` manually or automatically above `180 KB`), **Import Session History**, **Backup SD (.json) / Restore SD (.json)** (cookie-free backup of mappings & merged archives), **Export Log (.csv)**, **Prune Skipped**, live **Storage** cap health (`256 KB`), and **Ignored Books**.

## 4. Optional USB History Backfill

Want reading stats from *before* installing the plugin? Run `python backfill_sd.py --write-sd` (from the GitHub repository) while connected via **USB Drive** mode (`--sd-root E:\` if needed), then eject and reload `/files`.

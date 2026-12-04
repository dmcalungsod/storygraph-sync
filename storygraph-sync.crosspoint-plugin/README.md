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
3. Expand **Account Settings**, paste what you copied into **StoryGraph Cookies**, and click **Verify Session** until you see a green **Connected** badge.

> **Privacy & Tips:** Your cookies stay strictly in your web browser and are never saved to your microSD card. Use `http://crosspoint.local/files` so your sign-in stays intact if your Wi-Fi address changes, or use **Account Settings → Advanced & Backup → Export / Import Settings** to move setup between desktop and phone.

## 3. Bookshelf, Syncing & Quotes

### Bookshelf & Growing Read Bookcase
- **Shelf & List views:** Active books appear with StoryGraph covers across **Currently Reading**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections (filterable, searchable, sortable, and switchable anytime with **Shelf / List**).
- **Growing Read Bookcase:** Finished books under **Read** line up in a full-width wooden bookcase using your real StoryGraph covers (`8` per shelf on computers, `4` on phones, clothbound title covers when cover art is missing, and a little potted plant when a shelf has open space). Hover a cover for details, click to pull out the full card (`✕` puts it back), and use **Show more / Show all** past 48 books.
- **Quick actions:** Hover a cover (or tap on touchscreens) for **Sync Now** / **Link Book** and the `⋯` menu (**Change Edition**, **Mark Read**, **Pause**, **DNF**, **Resume**, **Start Reread**, **Pull Status**, **Unlink**, and **Ignore**). Moving books into `/Read/`, `/Paused/`, or `/DNF/` SD folders highlights matching actions automatically.
- **Older books:** Expand **Browse SD Library** to pick any book on your SD card and click **Add & Link**.

### Reading Diary & Quotes
- **Automatic sittings:** Every reading sitting saves locally with its time of day, duration, and progress change. Expand **History** on any book to inspect sittings, **Skip / Restore** accidental opens, or check **Open Journal ↗**.
- **Sync Now & Sync All:** Push progress, reading sittings, **Read** completions, and dates (preserving earlier dates already on StoryGraph; `Sync All` skips Read, Paused, DNF, and `0%` resets, and has a safe **Cancel** button). Customize **Journal device label** or toggle duration notes under **Account Settings**.
- **Highlights & Quotes:** Inside **History**, click **Quotes** (or **Tools & Preferences → Load Clippings**) to read highlights from `/My Clippings.txt`, **Attach** them to pending sittings, or **Post** them straight to your StoryGraph Reading Journal (tracked as **Posted ✓**).

### Helpful Maintenance Tools
Open **Tools & Preferences** for **Pull Status & Covers** (updates covers & statuses for all linked books), **Clean Journals** (repairs stray `0%` / duplicate `100%` journal artifacts), **Compact Outbox** (plus a one-click **Compact Now** banner when temporary logs fill up), **Import Session History**, and **Ignored Books**.

## 4. Optional USB History Backfill

Want reading stats from *before* installing the plugin? Run `python backfill_sd.py --write-sd` (from the GitHub repository) while connected via **USB Drive** mode (`--sd-root E:\` if needed), then eject and reload `/files`.

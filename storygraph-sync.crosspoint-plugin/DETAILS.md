# StoryGraph Sync

Automatically send reading progress, reading time per sitting, finish dates, shelf statuses, and book highlights from your CrossPoint / CrossInk e-reader to **The StoryGraph** right from the File Manager webpage (`/files`).

## Highlights

- **Visual Bookshelf & Growing Read Bookcase:** Displays your books across collapsible **Currently Reading**, **To Be Read**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections with StoryGraph cover art, 3D standing page edges scaled by page count, filter/search/sort controls (including Author and Pages sorting), and a **Shelf / List** toggle. Finished books under **Read** arrange into a growing full-width wooden bookcase using your real covers (`8` per shelf on computers, `4` on phones, with page-count-scaled book thickness, year filter pills, a potted plant accent on sparse shelves, click-to-pull-out full cards, and 48-book pagination for large libraries).
- **Offline Reading Stats v2, Goals & Automatic Diary:** Tracks books finished, synced **StoryGraph Reading Goals** (**Books**, **Pages**, **Hours** via Verify Session or **Sync Goals**) alongside optional local yearly book targets, pages read, weighted `pp/hr` reading pace, time read, reading streaks, 12-month activity, a compact GitHub-style daily heatmap (with `Mon`/`Wed`/`Fri` weekday and month labels), and Time-of-Day distribution (`Morning` / `Afternoon` / `Evening` / `Night`) in a standalone collapsible **Reading Stats** drawer right above your bookshelf (while keeping **Account**, **Tools**, and **SD Library** inside **Settings (⚙️)**); estimates reading time left (`~... left`) on active books; keeps every reading sitting separate with 1-click **Skip / Restore**; surfaces **Rate / Review ↗** right in the progress bar when finishing a book (and on Read cards); and supports **Quotes** from `/My Clippings.txt` (**Attach** to a sitting or **Post** straight to StoryGraph's Reading Journal with **Posted ✓** tracking).
- **Simple Statuses, Batch Linking & Yearly Archiving:** Sync percentage or page progress, move books between **To Be Read** (**Start Reading**), **Currently Reading**, **Read**, **Paused**, **DNF**, or **Reread** (or organize books in `/Read/`, `/To-Read/` / `/TBR/`, `/Paused/`, and `/DNF/` folders on your SD card), **Fetch To-Read** and 1-click **Quick Link** / **Quick Link All (N)** from Current Reads or To-Read, **Set Pages** manually or **Change Edition** without losing history, run **Pull Status & Covers** or fast **Fill Missing**, repair stray `0%` / duplicate `100%` journal entries with **Clean Journals**, automatically or manually split prior years into `reading-history-YYYY.json` archives (`>= 180 KB` threshold), export **Backup SD (.json)** / **Export Log (.csv)**, monitor SD file sizes (`256 KB` cap), and safely **Cancel** long batch syncs.
- **Private Browser Sign-In:** Your StoryGraph login cookies stay strictly inside your web browser (never saved on your microSD card), with easy setup using **Cookie-Editor** on desktop or phone.

## Compatibility

- Tested on **CrossInk 2.0.0** (XTEInk X4 Pro).
- Compatible with **CrossPoint 2.0.0** RC / nightly builds.

## Quick Setup

1. Turn on **Plugins** in device settings, install from **Plugin Hub** (or copy `storygraph-sync/` into `/.crosspoint/plugins/storygraph-sync/`), and **reboot once**.
2. Open a book, read a few pages, and return to Home to log your first sitting.
3. Log into `https://app.thestorygraph.com/`, export your cookies with **Cookie-Editor** (or desktop **F12 → Network**), open `http://crosspoint.local/files`, click **Settings (⚙️) → Account**, paste into **StoryGraph Cookies**, and click **Verify Session**.
4. Click **Link Book** to match your book, then click **Sync All**.

# StoryGraph Sync

Automatically send reading progress, reading time per sitting, finish dates, shelf statuses, and book highlights from your CrossPoint / CrossInk e-reader to **The StoryGraph** right from the File Manager webpage (`/files`).

## Highlights

- **Visual Bookshelf & Growing Read Bookcase:** Displays your books across collapsible **Currently Reading**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections with StoryGraph cover art, filter/search/sort controls, and a **Shelf / List** toggle. Finished books under **Read** arrange into a growing full-width wooden bookcase using your real covers (`8` per shelf on computers, `4` on phones, with a potted plant accent on sparse shelves, click-to-pull-out full cards, and 48-book pagination for large libraries).
- **Automatic Reading Diary & Quotes:** Keeps every reading sitting separate (time of day, reading duration, start → end progress) with 1-click **Skip / Restore** for accidental opens and **Quotes** from `/My Clippings.txt` (**Attach** to a sitting or **Post** straight to StoryGraph's Reading Journal with **Posted ✓** tracking).
- **Simple Statuses, Folder Hints & Cleanup:** Sync percentage or page progress, mark books **Read**, **Paused**, **DNF**, **Resume**, or **Start Reread** (or organize books in `/Read/`, `/Paused/`, and `/DNF/` folders on your SD card), **Change Edition** without losing history, **Pull Status & Covers** from StoryGraph, repair stray `0%` / duplicate `100%` journal entries with **Clean Journals**, and safely **Cancel** long batch syncs.
- **Private Browser Sign-In:** Your StoryGraph login cookies stay strictly inside your web browser (never saved on your microSD card), with easy setup using **Cookie-Editor** on desktop or phone.

## Compatibility

- Tested on **CrossInk 2.0.0** (XTEInk X4 Pro).
- Compatible with **CrossPoint 2.0.0** RC / nightly builds.

## Quick Setup

1. Turn on **Plugins** in device settings, install from **Plugin Hub** (or copy `storygraph-sync/` into `/.crosspoint/plugins/storygraph-sync/`), and **reboot once**.
2. Open a book, read a few pages, and return to Home to log your first sitting.
3. Log into `https://app.thestorygraph.com/`, export your cookies with **Cookie-Editor** (or desktop **F12 → Network**), open `http://crosspoint.local/files`, paste into **Account Settings → StoryGraph Cookies**, and click **Verify Session**.
4. Click **Link Book** to match your book, then click **Sync All**.

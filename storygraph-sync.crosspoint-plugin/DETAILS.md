# StoryGraph Sync

Sync reading progress, per-session reading journals, and start/finish dates from your CrossPoint e-reader directly to **The StoryGraph** from the File Manager Web UI (`/files`).

## Highlights

- **Per-session reading diary & quotes:** Preserves each individual `reader.session` sitting (even short or same-day sittings with identical progress) with a persistent local synchronization ledger, interrupted-sync reconciliation (**Mark Synced** / **Retry**), 1-click reversible **Skip** / **Restore** for accidental sittings, and **Journal Quotes** loaded on-demand from `/My Clippings.txt` (**Attach** to pending sessions or **Post** directly to StoryGraph's Reading Journal with **Posted ✓** tracking). Books with unposted sessions are flagged **Journal unsynced** and included in **Sync All**, and a one-click **Compact Now** banner appears whenever `events.jsonl` nears firmware's 4 KB outbox cap.
- **Bookshelf UI, covers & growing Read bookcase:** Displays books in a **Bookshelf** view by default across collapsible **Currently Reading**, **Unlinked & From SD**, **Read**, and **Did Not Finish** sections (with matching filter tabs including **DNF**) with larger portrait StoryGraph covers, monogram fallback, hover-animated action overlays (`Sync Now` / `Link Book` + `⋯` menu, always accessible on touch devices), smoothly expanding full-width cards for **Reading history** and the edition linker, a persisted **Shelf / List** toggle, and a growing full-width **Read** cover bookcase (8 real StoryGraph covers per wooden shelf on desktop, 4 on phones, clothbound covers for coverless books, a minimalist plant accent on sparse shelves, hover info tooltips, click-to-pull-out full cards, and 48-book pagination for large finished libraries). Syncs percentage or page progress, marks books as **Read**, **Paused**, **DNF** (available on active and **Paused** books), **Resume**, or **Start Reread** (with `/Read/`, `/Paused/`, and `/DNF/` SD folder hints), keeps start/finish dates aligned, lets you **Change Edition** in-place without unlinking, lets you **Pull Status** back from StoryGraph, lets you **Ignore** unwanted unlinked files, and includes a safe **Cancel** button on batch runs.
- **Clean Journals:** Repairs stray `100%` / `0%` StoryGraph journal artifacts (batch **Clean Journals** under **Tools & Preferences** or per-book **Clean Journal** / **Open Journal ↗** inside **Reading history**) while preserving all ledger-bound and note-bearing sessions, with automatic retry/backoff on transient `/api/fetch` errors and a watermarked verification cache for already-clean Read books.
- **Privacy-first credentials:** Session cookies stay strictly in your browser `localStorage` and are never written to the microSD card. Smart-paste supports DevTools cookie headers, **Cookie-Editor** JSON (great for phone-only setup), Netscape `cookies.txt`, and cURL.

## Compatibility

- Tested on **CrossInk 2.0.0** (XTEInk X4 Pro).
- Compatible with **CrossPoint 2.0.0 RC / nightly** (`firmware_family: crosspoint`, `plugin_api >= 1`).
- Per-session duration tracking uses `reader.session` events; firmware builds that only emit `reader.exit` still track reading progress checkpoints seamlessly.

## Quick Setup

1. Install from **Plugin Hub** (or copy `storygraph-sync/` into `/.crosspoint/plugins/storygraph-sync/`).
2. Enable **Plugins** in device settings and **reboot once** so firmware registers event subscriptions.
3. Start File Transfer, open `http://crosspoint.local/files`, expand **Account Settings**, paste your StoryGraph cookies (DevTools `cookie` header on desktop, or **Cookie-Editor → Export → JSON / Header String** on phone), and click **Verify Session**.
4. Link books via **Current Reads**, search, or book URL/ID, then click **Sync All**.

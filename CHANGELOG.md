# Changelog

All notable changes to **StoryGraph Sync for CrossPoint** are documented in this file.

## [v1.2.0] - 2026-12-21

### Added
- **4 Minimalist Shareable Wrap-Up Card (`.png`) Styles:** Live preview modal (`#sg-wrapup-modal`) with instant cached switching between **Gallery**, **E-Ink**, **Shelf**, and **Obsidian** minimalist styles, **All (`N`) / Top 8** toggle, device-proxied real StoryGraph covers (`tmp-cover.bin`, CORS-safe + cancellable + clothbound fallback), monthly/yearly cadence spark-bars (`J`–`D` / daily), `Mon`–`Sun` micro-bars, Time-of-Day reading persona, device label stamp, and **Save PNG**.
- **"Pick My Next Read" TBR Spinner & Visible Fetch To-Read Shelf:** Offline length-filtered TBR picker (`Any`, `Short <250p`, `Medium`, `Long 450+p`) with a `320ms` roll preview (skipped under `prefers-reduced-motion`), repeat-avoiding **Spin Again**, 1-click **Start Reading** handoff, and immediate **StoryGraph To-Read shelf** preview (`.sg-tbr-remote`) right inside **To Be Read** after **Fetch To-Read**.
- **Bookshelf & Bar Theme Switcher:** Customizable **Shelf theme** (`Warm Oak`, `Dark Walnut`, `Minimal Slate`) and **Bar accent** (`Emerald`, `Amber`, `Ocean`, `Sakura`) under **Settings → Tools**, persisted to `localStorage` and SD `storygraph-map.json`.
- **Personal Records, Day-of-Week Breakdown & Collapsed Goal Badge:** `Mon`–`Sun` reading distribution, **Personal Records** (longest sitting, biggest day, thickest/thinnest book, fastest finish), and active goal `%` badge on the collapsed **Reading Stats** header.
- **Standalone Highlights & Quotes Drawer + `Re-post Journal`:** Dedicated **Highlights & Quotes** browser above the bookshelf for `/My Clippings.txt` (search, book filter, Copy, Export `.md`, Attach, and Post with **Posted ✓**), plus **Re-post Journal** in book history footers to re-queue and post missing sittings without duplicates.

### Changed
- **`device.json` `reader.session`-Only Mode (~2× Offline Outbox Capacity):** Removed duplicate `reader.exit` subscription so firmware writes only active reading sessions (≥ 10 s), roughly doubling offline sitting capacity per `4 KB` outbox (backward-compatible with legacy `reader.exit` logs; reboot once after updating).
- **Streamlined Settings → Tools:** Removed the `"Overwrite lower/0% without asking"` toggle (`#sg-overwrite-lower`) while preserving the single-prompt-per-batch confirmation in **Sync All**.
- **Edition Switching & Cleanup Flow:** Switching editions via **Change Edition** locks `manualEdition`, re-queues local sessions, offers to remove the old edition from StoryGraph (with journal purge fallback), and runs automatic journal cleanup after posting sessions on `read` books.

### Fixed
- **Journal Cleanup Rules 4 & 5:** Extended `parseStoryGraphJournalPage()` and `planJournalCleanup()` to delete duplicate undated `"No date"` `Started reading` / `Finished` rows and repair cumulative `pages_read` deltas to true per-sitting deltas.
- **Fetch To-Read Per-User URL Discovery:** Prefer `/to-read/<username>` (or derive from persisted `storygraphProfileUrl`) instead of invalid bare `/to-read`, auto-close Settings, and surface fetched books immediately.
- **Edge-Case & Security Fixes:** Resolved CodeQL `js/incomplete-multi-character-sanitization` alert in `harness/test.mjs`; fixed edition-switch confirmation z-index overlap (`hideSyncProgress` before confirm + `runExclusive`); isolated single failed cover fetches from tainting all other covers; fixed `Re-post Journal` on `< 100%` / compacted `read` books; included active-book monthly sessions in Monthly Wrap-Up `pagesRead` without double-counting; and fixed redirected book referer URLs.

## [v1.1.0] - 2026-12-08

### Added
- **Standalone Reading Stats v2 & Synced StoryGraph Reading Goals:** Transferred **Reading Stats** outside Settings into a collapsible drawer directly above the bookshelf with KPI cards, 12-month activity chart, compact GitHub-style daily reading heatmap (`10px` squares with `Mon`/`Wed`/`Fri` weekday labels, `Jan`–`Dec` month headers, active-day summary, and `Less … More` legend), Time-of-Day distribution bar (`Morning` / `Afternoon` / `Evening` / `Night`), weighted reading speed (`pp/hr`), automatic & on-demand **StoryGraph Reading Goals Sync** (**Books**, **Pages**, **Hours** from `/profile/<username>` persisted to `storygraph-map.json`), and local manual book goals with ahead/behind pace.
- **To Be Read (TBR) Shelf, Discovery & Batch Linking:** Dedicated **To Be Read** collapsible section, **To Be Read** filter tab, header TBR count, **To Be Read** / **Start Reading** `⋯` menu actions, `/To-Read/` (`/TBR/`) SD folder hints, **Fetch To-Read** shelf loader, inline To-Read Linker chips, 1-click **Quick Link**, and **Quick Link All (N)** batch linking when `>= 2` unlinked books match StoryGraph shelves.
- **Standing 3D Hardcover Books & Page Controls:** Oblique 3D fore-edge and top-channel depth scaled to each book's page count across Shelf, Read Bookcase, and List views, manual **Set Pages** override (preserved across Pull Status), **Read Bookcase** year filter chips, **Author / Pages** sort modes, and **Fill Missing (N)** fast metadata fetch.
- **Reading Pace/ETA & Finish Prompt:** Estimated reading time left (`~2h 15m left · pp/hr`) on active books and a **Rate / Review on StoryGraph ↗** shortcut surfaced on **Read** cards and inside the floating sync progress bar upon finishing a book.
- **Backup, Export, Archiving & Storage Health:** Cookie-free **Backup SD (.json) / Restore SD (.json)**, formula-safe **Export Log (.csv)**, **Prune Skipped**, live `256 KB` **Storage** health meter, inline **SD Library** folder filter + **Hide linked**, and automatic (`>= 180 KB`) + manual (**Archive Old Years**) yearly history archiving (`reading-history-YYYY.json`) with lazy loading for Stats, CSV, and SD backups.
- **Keyboard Shortcuts:** `/` focuses book search and `Esc` closes open modals, dropdown menus, or pulled-out bookcase cards.

### Changed
- **Header Settings Icon (⚙️) & 3-Tab Pop-Up Modal:** Moved **Account**, **Tools**, and **SD Library** into a clean centered modal (keeping **Reading Stats** directly on the main page), with header attention dot and clickable status pill.
- **Documentation Previews:** Refreshed `README.md` with metadata-stripped screenshots ([docs/bookshelf-preview.png](docs/bookshelf-preview.png), [docs/reading-stats-preview.png](docs/reading-stats-preview.png), [docs/account-settings-preview.png](docs/account-settings-preview.png)).
- **Core/UI Architecture Split (`core.js` + `plugin.js`):** Extracted `PLUGIN_CSS`, `renderCaseDecorHtml`, and `renderReadingStatsHtml` into `core.js`, reclaiming generous headroom under CrossInk's `256 KB` per-file upload limit (`core.js` ~179.8 KB, `plugin.js` ~216.9 KB).
- **ESP32 & Data Resilience:** Serialized SD write queue (`enqueueSdWrite`), pre-write `256 KB` cap check, `{ ok: false }` validation, transient retry on local reads/writes, corrupt `reading-history.json` guard (pauses outbox drain), automatic `events.jsonl` draining to `1 B`, batched SD checkpoints every 5 books, adaptive compact JSON above `64 KB`, sequential startup reads, and document listener cleanup across remounts.

### Fixed
- **Read Bookcase `⋯` Dropdown Clipping:** Removed stacking-context isolation (`contain: layout style`) on `.sg-case-shelf` and elevated open shelf/section/card z-indices so `⋯` menus on middle bookcase rows never get buried behind lower shelves.
- **Edition Page Count & To-Read Status Precedence:** Added non-reading `<p>` page-count fallback in `parseStoryGraphBookPage` and ensured `to-read` books classify cleanly into **To Be Read** without showing stale `Needs sync` pills at `0%`.

## [v1.0.5] - 2026-12-04

### Added
- **Growing Read Bookcase (Compact Real Covers):** Finished books under **Read** arrange into a growing full-width wooden bookcase using your real StoryGraph front covers (`8` per shelf on desktop, `4` on phones), with clothbound title covers for books without cover art, a minimalist potted plant accent while shelves have room to grow, hover title/author/date tooltips, click-to-pull-out full detail cards (with `✕` to return a book to the shelf), and `48`-book **Show more / Show all** pagination for large libraries.
- **Did Not Finish section & DNF filter tab:** Dedicated collapsible **Did Not Finish** section in the main list and matching **DNF** filter tab so abandoned books stay organized cleanly apart from **Currently Reading**.
- **Posted ✓ quote tracking & shelf sync indicator:** Standalone quotes posted to StoryGraph persist in `postedClipIds` (`storygraph-map.json`), update buttons to **Posted ✓**, confirm the posted date in the status banner, and display an amber indicator dot on Shelf covers that need syncing.
- **Documentation previews:** Added metadata-stripped UI screenshots ([docs/bookshelf-preview.png](docs/bookshelf-preview.png), [docs/account-settings-preview.png](docs/account-settings-preview.png)) side-by-side in `README.md`.

### Changed
- **Account Settings pill & quick UX improvements:** Clicking the header status pill toggles **Account Settings** (auto-collapsing on **Verify Session** success and auto-opening with a red **Session expired** pill on HTTP `401`/`403`/`503`), added an inline **Clear search** / **Show all books** reset button on empty filter states, relabeled the batch pull button to **Pull Status & Covers**, updated **CrossInk 2.0.0** compatibility notes, and added a Quick FAQ table to `README.md`.

### Fixed
- **Standalone Quote Posts:** Fixed the `/update-progress-with-note` payload used when posting standalone quotes from `/My Clippings.txt` so entries reliably appear in StoryGraph's **Reading Journal**.
- **DNF Classification:** Fixed `classifyBookRow` so `did-not-finish` books no longer group inside **Currently Reading**.

## [v1.0.4] - 2026-12-02

### Added
- **Bookshelf UI (default view) & Shelf/List toggle:** Responsive Bookshelf layout (`sg-view-shelf`) with larger `2:3` portrait book covers, continuous light/dark shelf planks, row-aligned bookplates, hover-animated action overlays (`Sync Now` / `Link Book` + `⋯` menu, always accessible on touch devices), smooth reveal and auto-scroll when expanding **Reading history** or the edition linker to full width, and a toolbar **Shelf / List** toggle persisted to `localStorage` and SD `storygraph-map.json` (`prefs.viewMode`).
- **StoryGraph book covers:** Extracts and validates StoryGraph cover URLs (`normalizeCoverUrl`) across Current Reads (**Verify Session**), edition search results, syncs, status updates, and **Pull Status**, caching `coverUrl` in `storygraph-map.json` with a clothbound monogram placeholder fallback.
- **DNF from Paused books:** Paused book menus now include **DNF** alongside **Resume** and **Mark Read** (with `/DNF/` SD folder detection and skip-confirm).

### Changed
- **Hidden `⋯` book options menu (`details.sg-menu`):** Keeps only the primary action (**Sync Now** / **Re-sync** or **Link Book**) inline and tucks secondary/destructive actions (**Resume**, **Mark Read**, **Pause**, **DNF**, **Start Reread**, **Pull Status**, **Change Edition**, **Unlink**, **Ignore**, **Remove**) into an animated dropdown menu with `/Paused/` and `/DNF/` folder-hint highlighting.
- **Modular `core.js` + `plugin.js` split (`src/core.js`, `scripts/build.mjs`, `manifest.json`, `release.yml`):** Extracted pure parsers, history ledger, clippings, and sync helpers into `core.js` (loaded dynamically via `api.pluginFile('core.js')`), reducing built `plugin.js` to ~187 KB (~75 KB headroom under CrossInk's `256 KB` cap; `core.js` ~92 KB).

## [v1.0.3] - 2026-12-02

### Added
- **Skip / Restore accidental sessions:** 1-click reversible **Skip** / **Restore** (`syncStatus: 'skipped'`) on individual sittings in **Reading history** so accidental taps don't post to StoryGraph, inflate totals, or re-import on refresh.
- **4 KB Outbox Quick-Compact (`#sg-outbox-alert`):** Dedicated alert bar with a one-click **Compact Now** button whenever `events.jsonl` reaches `3,072 B` (saving sessions to `reading-history.json` first).
- **Change Edition without unlinking:** Switch StoryGraph editions directly from linked cards (**Change Edition** → inline search/URL linker with `Current` / `Switch` labels) while preserving all `reading-history.json` sessions.
- **Pull Status from StoryGraph:** Per-book **Pull** button and batch **Pull Status** under **Tools & Preferences** (with safe mid-batch **Cancel**) to pull remote shelf status (`Read`, `Paused`, `DNF`, `To Read`, `Rereading`), progress, page counts, and dates back into `storygraph-map.json`.
- **Paused, DNF, Resume & Start Reread:** Direct shelf actions on linked cards plus `/Paused/` and `/DNF/` SD folder detection (highlighting the matching action and skipping redundant confirmation prompts), and a clean **Start Reread** flow that resets progress while preserving prior reading history.
- **Journal Quotes from `/My Clippings.txt`:** On-demand CrossInk clippings parser (handling UTF-8 BOM, `Title (Author)`, page/chapter/date metadata, bookmark filtering, and progressive prefix-retry deduplication), with inline **Quotes** controls in **Reading history** to **Attach** highlights onto pending sessions or **Post** standalone quotes directly to StoryGraph.

### Changed
- **Release workflow (`release.yml` + `scripts/extract-release-notes.mjs`):** Automatically extracts GitHub Release notes from `CHANGELOG.md` and publishes only `storygraph-sync-v*.zip` and `storygraph-sync-v*.zip.sha256` (dropping `SHA256SUMS.txt`).
- **Compactor & internal helper cleanup (`scripts/build.mjs`, `src/plugin.js`):** Deduplicated shared helpers and added safe trailing `;}` compaction, keeping the built `plugin.js` around `252.9 KB` (~9.2 KB headroom under CrossInk's `256 KB` cap).

## [v1.0.2] - 2026-11-27

### Added
- **Centered floating progress modal (`#sg-sync-progress`):** Matches CrossInk's centered upload modal (`position: fixed` with blurred backdrop), showing live operation labels (`Connecting`, `Searching`, `Linking`, `Uploading`, `Syncing`, `Cleaning`, `Complete`, `Failed`, `Cancelled`), `0–100%` progress, shimmer animation, and `×` / backdrop dismissal across single-book, batch, verification, search, and linking operations.
- **Safe batch Cancel (`#sg-sync-cancel`):** Multi-book batches (**Sync All**, **Sync Dates**, and **Clean Journals**) now include an active **Cancel** button that stops cleanly between books without leaving half-posted StoryGraph entries, preserving completed progress and cleanup watermarks.
- **Ignore / Restore unwanted books:** Added **Ignore** on unlinked outbox cards to hide samples, manuals, or unwanted files in `storygraph-map.json` (`mapData.ignored`, matching by `sdPath`, `documentHash`, and normalized filename) without modifying SD files, plus **Tools & Preferences → Ignored Books** (**Restore** / **Restore All**) and **Browse SD Library** `Ignored` / `Restore` controls.

### Changed
- **Smooth book linking & navigation:** Opening **Link Book** no longer teleports `Unlinked & From SD` above `Currently Reading`, scrolls directly to and focuses the linking UI (and clears active `#sg-book-search` filters on **Add & Link**), adds an inline search spinner and empty-result feedback, and preserves typed search queries and the **Include audiobooks** toggle across searches.
- **Two-tone animated per-book progress bars:** Layered bar styling distinguishes synced StoryGraph progress from unsynced device progress with smooth width transitions.
- **Token-aware build compactor (`scripts/build.mjs`):** Zero-dependency token-level whitespace/newline compaction and safe adjacent string folding with built-in `vm.Script` syntax validation (~227 KB built, reclaiming ~35 KB headroom under CrossInk's 256 KB limit).

## [v1.0.1] - 2026-11-24

### Added
- **Smart-paste cookie parser (`parseCookieHeader`):** Accepts **Cookie-Editor JSON** exports (automatically filtering to StoryGraph domains), **Netscape `cookies.txt`** (including `#HttpOnly_` entries), **Copy as cURL** (`-H 'cookie: ...'`, `-b`, `--cookie`), DevTools `cookie:` prefixes/quotes, and raw header strings or bare tokens, normalizing pasted structured formats automatically.
- **Mobile & Desktop Account Settings guide:** Built-in collapsible **How to get cookies? (Desktop & Phone)** drawer with step-by-step instructions for Desktop DevTools and Phone **Cookie-Editor** (Firefox on Android / Safari on iOS), plus a direct `Open StoryGraph ↗` link.
- **Account Settings usability:** Plain-English summary badge (`Not connected`, `Missing _storygraph_session`, `Cookies saved (N) · click Verify`, `Connected (N cookies)`), inline paste verification hint (`✓ Session cookie detected` / `⚠ Missing _storygraph_session`), **Show/Hide** cookie toggle, live **Headers: X.X / 4.0 KB** meter, live **Journal Note preview**, confirmation dialog before **Clear Cookies**, file-based **Import Settings** (`#sg-settings-file`), and **SD-card preference persistence** (saving `Journal device label`, journal notes toggle, and batch toggles inside `storygraph-map.json` so they survive DHCP IP changes and phone ↔ PC switches while cookies stay strictly in browser `localStorage`).
- **Automated Release Packaging (`.github/workflows/release.yml`):** Publishes `storygraph-sync-v*.zip`, `*.sha256`, and `SHA256SUMS.txt` on `v*` tags alongside the non-draft GitHub Release for Plugin Hub discovery.
- **Reconciliation & per-book journal actions:** Inline **Open Journal ↗**, **Mark Synced**, and **Retry** actions for sessions flagged `needs_reconciliation`, plus per-book **Clean Journal** and **Open Journal ↗** inside every linked book's **Reading history**.
- **Linker ergonomics:** `Enter` key triggers Search or Direct ID linking inside the inline Linker, and **Add & Link** in **Browse SD Library** smoothly scrolls to and focuses the new linker.
- **Zero-dependency build script (`scripts/build.mjs`):** Compacts `src/plugin.js` into `storygraph-sync.crosspoint-plugin/plugin.js` without obfuscation, trimming ~50 KB (~216 KB total) to keep generous headroom under CrossInk's 256 KB `/api/plugin-fs` cap, paired with `.gitattributes` LF line-ending rules.

### Changed
- **Sync detection & progress clarity:** Books with unposted reading sessions (even at the same integer `%`) now show a **Journal unsynced** badge, appear under **Needs Sync**, and are included in **Sync All**; progress direction label now reads `50% synced → 89%`; `syncBookJournalAction` status messages consistently say `session(s)`.
- **Cleaner header & drawer hierarchy:** Moved **Clean Journals**, **Compact Outbox**, **Import Session History**, and batch checkboxes into a collapsible **Tools & Preferences** drawer; tucked **User-Agent** and **Export / Import Settings** under **Account Settings → Advanced & Backup**; added `▸` / `▾` chevrons to **Reading history** summaries and distinguished `logged` vs `total` duration when SD cache time exceeds logged sessions.

---

## [v1.0.0] - 2026-11-22

- Initial public release for CrossPoint Plugin Hub (`manifest.json`, `device.json`, `plugin.js`, `backfill_sd.py`, local mock harness, and `v2` per-session `reading-history.json` diary with synchronization ledger, batch `Sync All`, `Sync Dates`, `Clean Journals`, and `Browse SD Library`).

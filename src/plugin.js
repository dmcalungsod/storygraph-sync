// StoryGraph Sync — CrossPoint / CrossInk Browser Plugin (v1.1.0)
// Subscribes to reader.exit / reader.session via device.json -> events.jsonl,
// fetches StoryGraph HTML via api.fetchToSd(), and submits form updates via api.relay().
(function () {
  'use strict';

  const LS_COOKIE_KEY = 'sgSync.cookieHeader';
  const LS_UA_KEY = 'sgSync.userAgent';
  const LS_AUTO_COMPACT_KEY = 'sgSync.autoCompact';
  const LS_OVERWRITE_LOWER_KEY = 'sgSync.overwriteLower';
  const LS_JOURNAL_NOTES_KEY = 'sgSync.journalNotes';
  const LS_DEVICE_LABEL_KEY = 'sgSync.deviceLabel';
  const LS_VIEW_MODE_KEY = 'sgSync.viewMode';
  const LS_SORT_KEY = 'sgSync.bookSort';
  const VALID_SORTS = ['smart', 'recent', 'progress', 'title', 'pages-desc', 'pages-asc', 'author'];
  const MAP_FILE = 'storygraph-map.json';
  const HISTORY_FILE = 'reading-history.json';
  const EVENTS_FILE = 'events.jsonl';
  const BACKFILL_FILE = 'backfill.json';
  const FETCH_TMP_FILE = 'tmp-fetch.html';
  const enc = encodeURIComponent;

  async function loadCoreModule(api) {
    if (typeof globalThis !== 'undefined' && globalThis.__StoryGraphSync) {
      return globalThis.__StoryGraphSync;
    }
    const url = api && typeof api.pluginFile === 'function' ? api.pluginFile('core.js') : '';
    if (!url) throw new Error('Missing api.pluginFile("core.js")');
    if (typeof document !== 'undefined' && document.head && typeof document.head.appendChild === 'function') {
      try {
        await new Promise((resolve, reject) => {
          const s = document.createElement('script');
          s.src = url;
          s.onload = resolve;
          s.onerror = () => reject(new Error('Script load failed'));
          document.head.appendChild(s);
        });
        if (typeof globalThis !== 'undefined' && globalThis.__StoryGraphSync) {
          return globalThis.__StoryGraphSync;
        }
      } catch (_) {}
    }
    const res = await fetch(url, { cache: 'no-store' });
    if (!res.ok) throw new Error('Failed to load core.js: HTTP ' + res.status);
    new Function(await res.text())();
    if (typeof globalThis === 'undefined' || !globalThis.__StoryGraphSync) {
      throw new Error('core.js loaded but __StoryGraphSync was not initialized');
    }
    return globalThis.__StoryGraphSync;
  }

  if (typeof CrossPoint === 'undefined' || !CrossPoint || typeof CrossPoint.registerPlugin !== 'function') {
    return;
  }

  CrossPoint.registerPlugin(async (container, api) => {
    let sg;
    try {
      sg = await loadCoreModule(api);
    } catch (err) {
      const msg = String(err && err.message ? err.message : err).replace(/[&<>"]/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;'
      }[ch]));
      container.innerHTML =
        '<div style="padding:12px;border:1px solid #dc2626;border-radius:8px;color:#b91c1c">' +
        '<strong>StoryGraph Sync failed to load core.js</strong> — ensure both <code>core.js</code> and <code>plugin.js</code> are installed in <code>/.crosspoint/plugins/storygraph-sync/</code>. (' +
        msg +
        ')</div>';
      return;
    }

    const {
      BASE_URL,
      DEFAULT_DEVICE_LABEL,
      OUTBOX_LIMIT_BYTES,
      OUTBOX_WARN_BYTES,
      PLUGIN_FILE_LIMIT_BYTES,
      PLUGIN_FILE_WARN_BYTES,
      HISTORY_ARCHIVE_THRESHOLD_BYTES,
      FETCH_RETRY_DELAYS_MS,
      CLEAN_JOURNALS_PACING_MS,
      isTransientFetchError,
      pluginPath,
      utf8ToBase64,
      extractFilenameMeta,
      joinSdPath,
      parentSdPath,
      filterAndSortSdEntries,
      parseCookieHeader,
      serializeCookieMap,
      mergeSetCookieHeaders,
      measureHeaderBytes,
      fitHeadersForCrossInk,
      isRelay502Error,
      didBookReachProgressTarget,
      formatHumanDate,
      formatHumanDateRange,
      resolveBookTargetDates,
      buildReadInstanceDateBody,
      buildStartJournalDateBody,
      getDateSyncCandidateRows,
      getPendingSyncRows,
      classifyBookRow,
      isRowNeedsSync,
      isRowNeedsDateSync,
      filterAndSortBookRows,
      serializePluginJson,
      getMissingMetaRows,
      getRowFinishYear,
      groupReadRowsByYear,
      computeReadingStats,
      formatByteSize,
      computeBookReadingPace,
      computeYearlyGoalProgress,
      findCurrentReadSuggestion,
      findAllCurrentReadMatches,
      buildLibraryBackupPayload,
      parseLibraryBackupPayload,
      buildReadingLogCsv,
      countSkippedSessions,
      pruneSkippedSessions,
      historyArchiveFilename,
      countArchivableSessions,
      planYearlyHistoryArchive,
      mergeArchivedHistoryData,
      PLUGIN_CSS,
      renderCaseDecorHtml,
      renderReadingStatsHtml,
      resolveBookPageCount,
      computeBookPageThickness,
      computeBookSpineStyle,
      localIsoDateFromTs,
      parseStoryGraphJournalPage,
      buildJournalEntryUpdateBody,
      buildJournalEntryDeleteBody,
      planJournalCleanup,
      buildDatedProgressFormBody,
      getTimeOfDayPeriodFromTs,
      formatDurationLabel,
      formatSessionTimeRangeLabel,
      formatSessionJournalNote,
      cloneHistoryData,
      upsertHistorySessionRecord,
      mergeEventsIntoHistory,
      parseSessionHistoryText,
      importSessionHistoryPayload,
      getBookHistorySessions,
      getBookHistoryDays,
      getBookDisplayHistorySessions,
      getUnsyncedJournalSessions,
      getUnsyncedJournalDays,
      updateHistorySessionLedger,
      markHistoryDaySynced,
      collectClaimedJournalEntryIds,
      getSdFolderStatusHint,
      parseMyClippings,
      matchClippingsForBook,
      computeBookJournalWatermark,
      invalidateBookCleanupCache,
      stampBookCleanupVerified,
      shouldSkipJournalCleanup,
      reduceEventsJsonl,
      compactEventsJsonl,
      removeBookFromEventsJsonl,
      mergeBackfillIntoEvents,
      findMappingForBook,
      parseBookIdInput,
      buildProgressFormBody,
      parseHtmlDocument,
      detectHtmlGuards,
      parseStoryGraphHomepage,
      parseStoryGraphReadingGoals,
      parseStoryGraphShelfPage,
      parseStoryGraphSearch,
      parseStoryGraphBookPage,
      normalizeCoverUrl,
      formatStatusLabel,
      applyPulledBookState,
      isBookIgnored,
      ignoreBookInMap,
      unignoreBookInMap
    } = sg;

    const PLUGIN_NAME = (api && api.name) || 'storygraph-sync';
    const PLUGIN_DIR =
      api && typeof api.dir === 'string' && api.dir.startsWith('/')
        ? api.dir.replace(/\/+$/, '')
        : '/.crosspoint/plugins/' + PLUGIN_NAME;

    let cookieMap = loadCookieMap();
    let userAgent = lsGet(LS_UA_KEY, typeof navigator !== 'undefined' ? navigator.userAgent : '');
    let autoCompact = lsGet(LS_AUTO_COMPACT_KEY, '1') !== '0';
    let overwriteLowerInBatch = lsGet(LS_OVERWRITE_LOWER_KEY, '0') === '1';
    let includeJournalNotes = lsGet(LS_JOURNAL_NOTES_KEY, '1') !== '0';
    let deviceLabel = lsGet(LS_DEVICE_LABEL_KEY, DEFAULT_DEVICE_LABEL);
    let bookViewMode = lsGet(LS_VIEW_MODE_KEY, 'shelf') === 'list' ? 'list' : 'shelf';
    let mapData = { version: 1, books: {} };
    let historyData = { version: 1, books: {} };
    let outboxBytes = 0;
    let outboxRaw = '';
    let outboxBooks = new Map();
    let backfillCache = null;
    let stagedBooks = new Map();
    let sdBrowserPath = '/';
    let sdBrowserEntries = [];
    let sdBrowserLoaded = false;
    let sdBrowserLoading = false;
    let sdBrowserError = '';
    let sdFilterQuery = '';
    let sdHideLinked = false;
    let currentReads = [];
    let toReadBooks = [];
    let homepageToReadUrl = '';
    let sessionVerified = false;
    let sessionErrorState = false;
    let activeLinkKey = null;
    let searchResultsByKey = Object.create(null);
    const searchQueryByKey = Object.create(null);
    const includeAudioByKey = Object.create(null);
    const renderedBarPctByKey = Object.create(null);
    let searchingKey = null;
    let linkerEnterKey = null;
    let resultsEnterKey = null;
    let flashKey = null;
    const syncProgState = {
      display: 0,
      real: 0,
      finished: true,
      creepTimer: null,
      autoHideTimer: null,
      cancellable: false,
      cancelRequested: false
    };
    let busyLock = false;
    let activeFilter = 'all';
    let bookSearchQuery = '';
    const initSort = lsGet(LS_SORT_KEY, 'smart');
    let bookSort = VALID_SORTS.includes(initSort) ? initSort : 'smart';
    const READ_SPINES_PER_SHELF = 8;
    const READ_BOOKCASE_PAGE_SIZE = 48;
    let selectedSpineKey = null;
    let readBookcaseLimit = READ_BOOKCASE_PAGE_SIZE;
    let readBookcaseYear = 'all';
    let statsSelectedYear = '';
    let yearlyGoals = {};
    let storygraphProfileUrl = '';
    let storygraphGoals = {};
    let mapBytes = 0;
    let historyBytes = 0;
    let localLoadWarnings = [];
    let sdWriteChain = Promise.resolve();
    const loadedHistoryArchives = Object.create(null);
    let archivingInProgress = false;
    let settingsModalOpen = false;
    let activeSettingsTab = 'account';
    let lastSettingsTab = 'tools';
    const SETTINGS_TABS = ['account', 'tools', 'sd'];
    let cachedBookRows = null;
    const sectionOpenState = { unlinked: true, reading: true, 'to-read': null, read: null, dnf: null };
    const historyOpenByKey = Object.create(null);
    let clippingsCache = null;
    let clippingsError = '';
    let activeQuotesKey = null;
    const quoteTargetSidByKey = Object.create(null);
    let prefsSaveTimer = null;
    const $ = (sel) => container.querySelector(sel);
    const errMsg = (err) => String(err && err.message ? err.message : err);
    const sgBtn = (cls, attrs, label) =>
      `<button type="button" class="sg-btn${cls ? ' ' + cls : ''}" ${attrs}>${label}</button>`;

    function applyPrefsFromMap() {
      const p = mapData && typeof mapData.prefs === 'object' ? mapData.prefs : null;
      if (!p) return;
      if (typeof p.deviceLabel === 'string' && p.deviceLabel.trim()) {
        deviceLabel = p.deviceLabel.trim();
        lsSet(LS_DEVICE_LABEL_KEY, deviceLabel);
      }
      if (typeof p.includeJournalNotes === 'boolean') {
        includeJournalNotes = p.includeJournalNotes;
        lsSet(LS_JOURNAL_NOTES_KEY, includeJournalNotes ? '1' : '0');
      }
      if (typeof p.autoCompact === 'boolean') {
        autoCompact = p.autoCompact;
        lsSet(LS_AUTO_COMPACT_KEY, autoCompact ? '1' : '0');
      }
      if (typeof p.overwriteLowerInBatch === 'boolean') {
        overwriteLowerInBatch = p.overwriteLowerInBatch;
        lsSet(LS_OVERWRITE_LOWER_KEY, overwriteLowerInBatch ? '1' : '0');
      }
      if (p.viewMode === 'shelf' || p.viewMode === 'list') {
        bookViewMode = p.viewMode;
        lsSet(LS_VIEW_MODE_KEY, bookViewMode);
      }
      if (typeof p.bookSort === 'string' && VALID_SORTS.includes(p.bookSort)) {
        bookSort = p.bookSort;
        lsSet(LS_SORT_KEY, bookSort);
      }
      if (p.yearlyGoals && typeof p.yearlyGoals === 'object' && !Array.isArray(p.yearlyGoals)) {
        const cleaned = {};
        for (const [yr, gVal] of Object.entries(p.yearlyGoals)) {
          const g = Math.floor(Number(gVal) || 0);
          if (/^\d{4}$/.test(yr) && g > 0) cleaned[yr] = g;
        }
        yearlyGoals = cleaned;
      }
      if (typeof p.profileUrl === 'string' && p.profileUrl.includes('/profile/')) {
        storygraphProfileUrl = p.profileUrl.trim();
      }
      if (p.storygraphGoals && typeof p.storygraphGoals === 'object' && !Array.isArray(p.storygraphGoals)) {
        const cleanedSg = {};
        for (const [yr, gObj] of Object.entries(p.storygraphGoals)) {
          if (!/^\d{4}$/.test(yr) || !gObj || typeof gObj !== 'object') continue;
          const entry = {};
          for (const k of ['books', 'pages', 'hours']) {
            const sub = gObj[k];
            if (!sub || typeof sub !== 'object') continue;
            const tgt = Number(sub.target);
            const cur = Number(sub.current);
            if (Number.isFinite(tgt) && tgt > 0 && Number.isFinite(cur) && cur >= 0) {
              entry[k] = { current: cur, target: tgt };
            }
          }
          if (Object.keys(entry).length > 0) {
            if (typeof gObj.syncedAt === 'string' && gObj.syncedAt) entry.syncedAt = gObj.syncedAt;
            cleanedSg[yr] = entry;
          }
        }
        storygraphGoals = cleanedSg;
      }
    }

    async function persistPrefsToSd() {
      const cleanedGoals = {};
      for (const [yr, gVal] of Object.entries(yearlyGoals || {})) {
        const g = Math.floor(Number(gVal) || 0);
        if (/^\d{4}$/.test(yr) && g > 0) cleanedGoals[yr] = g;
      }
      const cleanedSgGoals = {};
      for (const [yr, gObj] of Object.entries(storygraphGoals || {})) {
        if (!/^\d{4}$/.test(yr) || !gObj || typeof gObj !== 'object') continue;
        const entry = {};
        for (const k of ['books', 'pages', 'hours']) {
          const sub = gObj[k];
          if (sub && Number(sub.target) > 0 && Number(sub.current) >= 0) {
            entry[k] = { current: Number(sub.current), target: Number(sub.target) };
          }
        }
        if (Object.keys(entry).length > 0) {
          if (gObj.syncedAt) entry.syncedAt = gObj.syncedAt;
          cleanedSgGoals[yr] = entry;
        }
      }
      mapData.prefs = {
        deviceLabel: (deviceLabel || DEFAULT_DEVICE_LABEL).trim() || DEFAULT_DEVICE_LABEL,
        includeJournalNotes: Boolean(includeJournalNotes),
        autoCompact: Boolean(autoCompact),
        overwriteLowerInBatch: Boolean(overwriteLowerInBatch),
        viewMode: bookViewMode === 'list' ? 'list' : 'shelf',
        bookSort: VALID_SORTS.includes(bookSort) ? bookSort : 'smart',
        ...(storygraphProfileUrl ? { profileUrl: storygraphProfileUrl } : {}),
        ...(Object.keys(cleanedGoals).length > 0 ? { yearlyGoals: cleanedGoals } : {}),
        ...(Object.keys(cleanedSgGoals).length > 0 ? { storygraphGoals: cleanedSgGoals } : {})
      };
      try {
        await saveMapData();
      } catch (_) {}
    }

    function applyParsedReadingGoals(parsedGoals) {
      if (!parsedGoals || !parsedGoals.hasGoals || !/^\d{4}$/.test(String(parsedGoals.year || ''))) {
        return '';
      }
      const yr = String(parsedGoals.year);
      storygraphGoals[yr] = Object.assign({}, parsedGoals.goals, {
        syncedAt: new Date().toISOString()
      });
      return yr;
    }

    function schedulePrefsSave() {
      if (prefsSaveTimer) clearTimeout(prefsSaveTimer);
      prefsSaveTimer = setTimeout(() => {
        prefsSaveTimer = null;
        persistPrefsToSd();
      }, 450);
      if (prefsSaveTimer && typeof prefsSaveTimer.unref === 'function') {
        prefsSaveTimer.unref();
      }
    }

    async function flushPendingPrefsSave() {
      if (prefsSaveTimer) {
        clearTimeout(prefsSaveTimer);
        prefsSaveTimer = null;
        await persistPrefsToSd();
      }
    }

    function lsGet(key, fallback) {
      try {
        const val = localStorage.getItem(key);
        return val !== null ? val : fallback;
      } catch (_) {
        return fallback;
      }
    }

    function lsSet(key, val) {
      try {
        if (val) localStorage.setItem(key, val);
        else localStorage.removeItem(key);
      } catch (_) {}
    }

    function loadCookieMap() {
      return parseCookieHeader(lsGet(LS_COOKIE_KEY, ''));
    }

    function saveCookieMap(nextMap) {
      cookieMap = nextMap;
      const entries = Object.entries(nextMap || {}).filter(([, v]) => Boolean(v));
      const raw = entries.map(([k, v]) => `${k}=${v}`).join('; ');
      lsSet(LS_COOKIE_KEY, raw);
    }

    function esc(value) {
      return String(value == null ? '' : value).replace(/[&<>"]/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;'
      }[ch]));
    }

    async function confirmAction(message) {
      if (typeof showWebConfirm === 'function') {
        return Boolean(await showWebConfirm(message));
      }
      return window.confirm(message);
    }

    async function promptAction(message, defaultVal) {
      if (typeof globalThis.__SG_PROMPT === 'function') {
        return globalThis.__SG_PROMPT(message, defaultVal);
      }
      if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
        return window.prompt(message, defaultVal);
      }
      return null;
    }

    function setBanner(text, kind) {
      const el = $('#sg-banner');
      if (el) {
        el.textContent = text;
        el.className = 'sg-banner ' + (kind === 'err' ? 'sg-err' : kind === 'ok' ? 'sg-ok' : 'sg-muted');
      }
      if ((kind === 'ok' || kind === 'err') && typeof showWebToast === 'function') {
        showWebToast(text, kind === 'err');
      }
    }

    function stopSyncCreep() {
      if (syncProgState.creepTimer) {
        clearTimeout(syncProgState.creepTimer);
        syncProgState.creepTimer = null;
      }
    }

    function stopSyncAutoHide() {
      if (syncProgState.autoHideTimer) {
        clearTimeout(syncProgState.autoHideTimer);
        syncProgState.autoHideTimer = null;
      }
    }

    function scheduleSyncAutoHide(ms) {
      stopSyncAutoHide();
      if (typeof setTimeout !== 'function') return;
      const t = setTimeout(() => {
        syncProgState.autoHideTimer = null;
        if (syncProgState.finished) hideSyncProgress();
      }, ms);
      if (t && typeof t.unref === 'function') t.unref();
      syncProgState.autoHideTimer = t;
    }

    function applySyncFillWidth(fill, pct, instant) {
      if (!fill || !fill.style) return;
      if (instant && fill.classList) {
        fill.classList.add('sg-no-anim');
        fill.style.width = `${pct}%`;
        void fill.offsetWidth;
        fill.classList.remove('sg-no-anim');
      } else {
        fill.style.width = `${pct}%`;
      }
    }

    function scheduleSyncCreep() {
      stopSyncCreep();
      if (typeof setTimeout !== 'function') return;
      const t = setTimeout(() => {
        syncProgState.creepTimer = null;
        if (syncProgState.finished) return;
        const ceil = Math.min(99, syncProgState.real + Math.min(6, (100 - syncProgState.real) / 4));
        if (syncProgState.display >= ceil - 0.2) return;
        syncProgState.display += (ceil - syncProgState.display) * 0.15;
        applySyncFillWidth($('#sg-sync-fill'), Math.round(syncProgState.display * 10) / 10, false);
        scheduleSyncCreep();
      }, 700);
      if (t && typeof t.unref === 'function') t.unref();
      syncProgState.creepTimer = t;
    }

    function beginBatchCancelScope() {
      syncProgState.cancellable = true;
      syncProgState.cancelRequested = false;
      const box = $('#sg-sync-progress');
      if (box) box.classList.add('cancellable');
      const btn = $('#sg-sync-cancel');
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Cancel';
      }
    }

    function endBatchCancelScope() {
      syncProgState.cancellable = false;
      syncProgState.cancelRequested = false;
      const box = $('#sg-sync-progress');
      if (box) box.classList.remove('cancellable');
      const btn = $('#sg-sync-cancel');
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Cancel';
      }
    }

    function requestBatchCancel() {
      if (!syncProgState.cancellable || syncProgState.cancelRequested) return;
      syncProgState.cancelRequested = true;
      const btn = $('#sg-sync-cancel');
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Cancelling…';
      }
      const opEl = $('#sg-sync-op');
      if (opEl) opEl.textContent = 'Cancelling…';
      const label = $('#sg-sync-text');
      if (label && label.textContent && !label.textContent.includes('stopping after current book')) {
        label.textContent += ' — stopping after current book...';
      }
    }

    function inferSyncOpLabel(text, isDone, isErr, isCancelled) {
      if (isCancelled) return 'Cancelled';
      if (isErr) return 'Failed';
      if (isDone) return 'Complete';
      const lower = String(text || '').trim().toLowerCase();
      if (/^(checking|connecting)/.test(lower)) return 'Connecting';
      if (/^searching/.test(lower)) return 'Searching';
      if (/^switching/.test(lower)) return 'Switching edition';
      if (/^linking/.test(lower)) return 'Linking';
      if (/^pulling/.test(lower)) return 'Pulling';
      if (/^compacting/.test(lower)) return 'Compacting';
      if (/^(cleaning|scanning)/.test(lower)) return 'Cleaning';
      if (/^(pausing|marking dnf|starting reread|resuming)/.test(lower)) return 'Updating';
      if (/^posting quote/.test(lower)) return 'Posting';
      if (/^(marking|posting|updating|saving)/.test(lower)) return 'Uploading';
      return 'Syncing';
    }

    function setSyncProgress(percent, text, state, opLabel, extra) {
      stopSyncAutoHide();
      const box = $('#sg-sync-progress');
      const fill = $('#sg-sync-fill');
      const label = $('#sg-sync-text');
      const pctEl = $('#sg-sync-pct');
      const opEl = $('#sg-sync-op');
      const pct = Math.max(0, Math.min(100, Math.round(Number(percent) || 0)));
      const isErr = state === 'err';
      const isCancelled = state === 'cancelled';
      const isDone = !isErr && !isCancelled && (state === 'done' || pct >= 100);
      const startingNew = syncProgState.finished || !box || !box.classList.contains('show');
      if (startingNew) {
        syncProgState.display = 0;
        applySyncFillWidth(fill, 0, true);
      }
      syncProgState.real = pct;
      syncProgState.finished = isDone || isErr || isCancelled;
      if (pct >= syncProgState.display || syncProgState.finished) syncProgState.display = pct;
      if (box) {
        box.classList.add('show');
        box.classList.toggle('active', !syncProgState.finished);
        box.classList.toggle('done', isDone);
        box.classList.toggle('err', isErr);
        box.classList.toggle('cancelled', isCancelled);
        if (typeof box.setAttribute === 'function') {
          box.setAttribute('aria-valuenow', String(pct));
          box.setAttribute('aria-hidden', 'false');
        }
      }
      applySyncFillWidth(fill, syncProgState.display, false);
      if (label) {
        const msgText = String(text || '');
        label.textContent =
          syncProgState.cancelRequested && !syncProgState.finished && msgText && !msgText.includes('stopping after current book')
            ? `${msgText} — stopping after current book...`
            : msgText;
      }
      if (pctEl) pctEl.textContent = `${pct}%`;
      if (opEl) {
        opEl.textContent =
          syncProgState.cancelRequested && !syncProgState.finished
            ? 'Cancelling…'
            : String(opLabel || inferSyncOpLabel(text, isDone, isErr, isCancelled));
      }
      const rateRow = $('#sg-sync-rate-row');
      const rateLink = $('#sg-sync-rate-link');
      const rateBookId = extra && extra.rateBookId ? String(extra.rateBookId) : '';
      if (rateRow && rateRow.classList) {
        rateRow.classList.toggle('show', Boolean(isDone && rateBookId));
      }
      if (rateLink && typeof rateLink.setAttribute === 'function') {
        rateLink.setAttribute('href', rateBookId ? `${BASE_URL}/books/${enc(rateBookId)}` : '#');
      }
      if (syncProgState.finished) stopSyncCreep();
      else scheduleSyncCreep();
    }

    function failSyncProgress(err, minPct = 15, opLabel = 'Failed') {
      setSyncProgress(Math.max(minPct, syncProgState.real || minPct), errMsg(err), 'err', opLabel);
    }

    function hideSyncProgress() {
      stopSyncCreep();
      stopSyncAutoHide();
      syncProgState.finished = true;
      const box = $('#sg-sync-progress');
      if (box) {
        box.classList.remove('show', 'active', 'done', 'err', 'cancelled');
        if (typeof box.setAttribute === 'function') {
          box.setAttribute('aria-valuenow', '0');
          box.setAttribute('aria-hidden', 'true');
        }
      }
      const rateRow = $('#sg-sync-rate-row');
      if (rateRow && rateRow.classList) rateRow.classList.remove('show');
    }

    function updateSettingsDot() {
      const dot = $('#sg-settings-dot');
      if (!dot || !dot.classList) return;
      const isErr =
        sessionErrorState ||
        outboxBytes >= OUTBOX_WARN_BYTES ||
        mapBytes >= PLUGIN_FILE_LIMIT_BYTES ||
        historyBytes >= PLUGIN_FILE_LIMIT_BYTES;
      const isWarn =
        !isErr &&
        (!cookieMap._storygraph_session ||
          mapBytes >= PLUGIN_FILE_WARN_BYTES ||
          historyBytes >= PLUGIN_FILE_WARN_BYTES);
      dot.classList.toggle('sg-dot-show', isErr || isWarn);
      dot.classList.toggle('sg-dot-err', isErr);
      dot.classList.toggle('sg-dot-warn', isWarn);
    }

    function syncSettingsModalDom() {
      const modal = $('#sg-settings-modal');
      if (modal && modal.classList) {
        modal.classList.toggle('show', settingsModalOpen);
        if (typeof modal.setAttribute === 'function') {
          modal.setAttribute('aria-hidden', settingsModalOpen ? 'false' : 'true');
        }
      }
      const btn = $('#sg-settings-btn');
      if (btn && typeof btn.setAttribute === 'function') {
        btn.setAttribute('aria-expanded', settingsModalOpen ? 'true' : 'false');
      }
      const tabsEl = $('#sg-settings-tabs');
      if (tabsEl) {
        for (const tBtn of tabsEl.querySelectorAll('button')) {
          const tab = tBtn.getAttribute('data-settings-tab');
          if (!tab) continue;
          const active = tab === activeSettingsTab;
          if (tBtn.classList) tBtn.classList.toggle('sg-modal-tab-active', active);
          if (typeof tBtn.setAttribute === 'function') {
            tBtn.setAttribute('aria-selected', active ? 'true' : 'false');
          }
        }
      }
      const panes = {
        account: $('#sg-account-details'),
        tools: $('#sg-tools-details'),
        sd: $('#sg-sd-details')
      };
      for (const [key, pane] of Object.entries(panes)) {
        if (!pane) continue;
        const active = key === activeSettingsTab;
        if (pane.classList) pane.classList.toggle('sg-pane-active', active);
        pane.open = settingsModalOpen && active;
      }
    }

    function openSettingsModal(tab, opts = {}) {
      let nextTab = SETTINGS_TABS.includes(tab) ? tab : '';
      if (!nextTab) {
        nextTab = !cookieMap._storygraph_session || sessionErrorState ? 'account' : lastSettingsTab;
      }
      activeSettingsTab = nextTab;
      lastSettingsTab = nextTab;
      settingsModalOpen = true;
      syncSettingsModalDom();
      if (nextTab === 'sd' && !sdBrowserLoaded && !sdBrowserLoading) {
        loadSdFolder(sdBrowserPath);
      }
      if (nextTab === 'stats') {
        const archYears = getArchivedYearsList();
        const curYr = String(new Date().getFullYear());
        const yrToLoad =
          statsSelectedYear === 'all'
            ? archYears
            : archYears.includes(statsSelectedYear)
              ? [statsSelectedYear]
              : [];
        if (yrToLoad.length > 0 && yrToLoad.some((y) => y !== curYr && !loadedHistoryArchives[y])) {
          ensureHistoryArchivesLoaded(yrToLoad).then(() => {
            renderReadingStats(cachedBookRows || (cachedBookRows = buildBookRows()));
          });
        }
        renderReadingStats(cachedBookRows || (cachedBookRows = buildBookRows()));
      }
      if (opts && opts.focusCookie) {
        const inp = $('#sg-cookie-input');
        if (inp && typeof inp.focus === 'function') inp.focus();
      }
    }

    function closeSettingsModal(opts = {}) {
      settingsModalOpen = false;
      syncSettingsModalDom();
      if (opts && opts.restoreFocus) {
        const btn = $('#sg-settings-btn');
        if (btn && typeof btn.focus === 'function') btn.focus();
      }
    }

    function setBusy(isBusy) {
      busyLock = isBusy;
      const wrap = $('.sg-wrap');
      if (wrap) wrap.classList.toggle('sg-busy', isBusy);
      for (const btn of container.querySelectorAll('button')) {
        if (btn.id === 'sg-sync-cancel' || btn.id === 'sg-settings-close') continue;
        if (isBusy) {
          if (!btn.disabled) {
            btn.dataset.sgWasEnabled = '1';
            btn.disabled = true;
          }
        } else if (btn.dataset.sgWasEnabled === '1') {
          delete btn.dataset.sgWasEnabled;
          btn.disabled = false;
        }
      }
    }

    async function runExclusive(label, fn) {
      if (busyLock) {
        setBanner('Wait for the current StoryGraph request to finish.', 'err');
        return null;
      }
      setBusy(true);
      setBanner(label, 'muted');
      try {
        return await fn();
      } catch (err) {
        setBanner(errMsg(err), 'err');
        return null;
      } finally {
        setBusy(false);
      }
    }

    function buildHeaders(extra) {
      const headers = {
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
      };
      const ua = String(userAgent || '').trim();
      if (ua) headers['User-Agent'] = ua;
      const cookieStr = serializeCookieMap(cookieMap);
      if (cookieStr) headers.Cookie = cookieStr;
      return Object.assign(headers, extra || {});
    }

    const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
    const getLocalRetryDelayMs = () => {
      const d = Array.isArray(globalThis.__SG_FETCH_RETRY_DELAYS_MS)
        ? Number(globalThis.__SG_FETCH_RETRY_DELAYS_MS[0])
        : 150;
      return Math.max(0, Math.min(150, Number.isFinite(d) ? d : 150));
    };

    function enqueueSdWrite(fn) {
      const next = sdWriteChain.then(fn, fn);
      sdWriteChain = next.catch(() => {});
      return next;
    }

    async function readPluginText(filename) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(api.pluginFile(filename), { cache: 'no-store' });
          if (res.status === 404) return null;
          if (!res.ok) {
            const err = new Error(`Read ${filename} failed: HTTP ${res.status}`);
            err.status = res.status;
            throw err;
          }
          return await res.text();
        } catch (err) {
          if (attempt === 0 && (isTransientFetchError(err, null) || (err && err.status === 503))) {
            const wait = getLocalRetryDelayMs();
            if (wait > 0) await sleepMs(wait);
            continue;
          }
          throw err;
        }
      }
      return null;
    }

    async function writePluginText(filename, text) {
      const content = String(text == null ? '' : text);
      const bytes = new TextEncoder().encode(content).length;
      if (bytes > PLUGIN_FILE_LIMIT_BYTES) {
        throw new Error(
          `Cannot write ${filename}: ${formatByteSize(bytes)} exceeds device 256 KB (${PLUGIN_FILE_LIMIT_BYTES} B) limit.`
        );
      }
      return enqueueSdWrite(async () => {
        const destPath = pluginPath(PLUGIN_DIR, filename);
        const b64 = utf8ToBase64(content);
        for (let attempt = 0; attempt < 2; attempt++) {
          try {
            const res = await api.writeFile(destPath, b64);
            if (res && res.ok === false) {
              throw new Error(res.error || `Write ${filename} failed on device`);
            }
            if (filename === MAP_FILE) mapBytes = bytes;
            else if (filename === HISTORY_FILE) historyBytes = bytes;
            return res;
          } catch (err) {
            if (attempt === 0 && isTransientFetchError(err, null)) {
              const wait = getLocalRetryDelayMs();
              if (wait > 0) await sleepMs(wait);
              continue;
            }
            throw err;
          }
        }
      });
    }

    function getArchivedYearsList() {
      const list = mapData && Array.isArray(mapData.historyArchives) ? mapData.historyArchives : [];
      return Array.from(new Set(list.filter((y) => /^\d{4}$/.test(String(y || ''))).map(String))).sort(
        (a, b) => Number(b) - Number(a)
      );
    }

    async function ensureHistoryArchivesLoaded(years) {
      const targetYears = Array.isArray(years) ? years : [];
      let loadedAny = false;
      for (const yr of targetYears) {
        const y = String(yr || '');
        const fname = historyArchiveFilename(y);
        if (!fname || Object.prototype.hasOwnProperty.call(loadedHistoryArchives, y)) continue;
        try {
          const text = await readPluginText(fname);
          if (text && text.trim()) {
            const parsed = JSON.parse(text);
            if (parsed && typeof parsed === 'object' && parsed.books && typeof parsed.books === 'object') {
              loadedHistoryArchives[y] = cloneHistoryData(parsed);
              loadedAny = true;
            }
          } else {
            loadedHistoryArchives[y] = { version: 2, books: {} };
          }
        } catch (_) {}
      }
      return loadedAny;
    }

    function getCombinedHistoryForTarget(targetYear) {
      const archYears = getArchivedYearsList();
      if (archYears.length === 0) return historyData;
      const toMerge = [];
      for (const yr of archYears) {
        if ((targetYear === 'all' || targetYear === yr) && loadedHistoryArchives[yr]) {
          toMerge.push(loadedHistoryArchives[yr]);
        }
      }
      return toMerge.length > 0 ? mergeArchivedHistoryData(historyData, toMerge) : historyData;
    }

    async function archiveOldHistoryYears(opts = {}) {
      if (archivingInProgress) return { archivedCount: 0, archivedYears: [] };
      const curYr = String(new Date().getFullYear());
      const plan = planYearlyHistoryArchive(historyData, curYr);
      if (plan.archivedCount === 0 || plan.archivedYears.length === 0) {
        if (!opts.silent) {
          setBanner(`No synced reading sessions older than ${curYr} to archive.`, 'muted');
        }
        return { archivedCount: 0, archivedYears: [] };
      }
      archivingInProgress = true;
      try {
        await ensureHistoryArchivesLoaded(plan.archivedYears);
        for (const yr of plan.archivedYears) {
          const fname = historyArchiveFilename(yr);
          if (!fname) continue;
          const existing = loadedHistoryArchives[yr] || { version: 2, books: {} };
          const merged = mergeArchivedHistoryData(existing, [plan.archivesByYear[yr]]);
          await writePluginText(fname, serializePluginJson(merged));
          loadedHistoryArchives[yr] = merged;
        }
        const unionYears = Array.from(new Set([...getArchivedYearsList(), ...plan.archivedYears])).sort(
          (a, b) => Number(b) - Number(a)
        );
        historyData = plan.trimmedHistory;
        mapData.historyArchives = unionYears;
        await writePluginText(HISTORY_FILE, serializePluginJson(historyData));
        await saveMapData();
        return { archivedCount: plan.archivedCount, archivedYears: plan.archivedYears };
      } finally {
        archivingInProgress = false;
      }
    }

    async function saveMapData() {
      cachedBookRows = null;
      await writePluginText(MAP_FILE, serializePluginJson(mapData));
    }

    async function saveHistoryData() {
      cachedBookRows = null;
      await writePluginText(HISTORY_FILE, serializePluginJson(historyData));
      const curYr = String(new Date().getFullYear());
      if (
        !archivingInProgress &&
        historyBytes >= HISTORY_ARCHIVE_THRESHOLD_BYTES &&
        countArchivableSessions(historyData, curYr) > 0
      ) {
        try {
          await archiveOldHistoryYears({ silent: true });
        } catch (_) {}
      }
    }

    async function fetchStoryGraphHtml(url) {
      if (!cookieMap._storygraph_session) {
        throw new Error('Add your StoryGraph cookies in Account Settings first.');
      }
      const dest = pluginPath(PLUGIN_DIR, FETCH_TMP_FILE);
      const headers = fitHeadersForCrossInk(buildHeaders(), cookieMap);
      const retryDelays = Array.isArray(globalThis.__SG_FETCH_RETRY_DELAYS_MS)
        ? globalThis.__SG_FETCH_RETRY_DELAYS_MS
        : FETCH_RETRY_DELAYS_MS;
      const maxAttempts = 1 + retryDelays.length;
      let lastFetchErr = null;
      let attempts = 0;

      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        attempts = attempt;
        try {
          const fetchRes = await api.fetchToSd(url, dest, headers);
          const st = fetchRes && typeof fetchRes.status === 'number' ? fetchRes.status : null;
          if (st === 401) {
            markSessionExpired();
            const err = new Error('StoryGraph returned HTTP 401 (session expired). Re-paste your cookies.');
            err.status = 401;
            throw err;
          }
          if (st === 403 || st === 503) {
            markSessionExpired();
            const err = new Error(`StoryGraph returned HTTP ${st} (possible Cloudflare block).`);
            err.status = st;
            throw err;
          }
          if (fetchRes && fetchRes.error) {
            const err = new Error(String(fetchRes.error));
            if (st !== null) err.status = st;
            throw err;
          }
          if (st !== null && (st < 200 || st >= 300)) {
            const err = new Error(`StoryGraph fetch failed: HTTP ${st}`);
            err.status = st;
            throw err;
          }
          if (fetchRes && fetchRes.complete === false) {
            throw new Error('Incomplete fetch response written to SD card.');
          }
          lastFetchErr = null;
          break;
        } catch (err) {
          lastFetchErr = err;
          if (attempt < maxAttempts && isTransientFetchError(err, null)) {
            const delayMs = Number(retryDelays[attempt - 1]) || 0;
            if (delayMs > 0) await sleepMs(delayMs);
            continue;
          }
          const msg = errMsg(err);
          if (attempts > 1 && !msg.includes('attempt')) {
            const wrapped = new Error(`${msg} (after ${attempts} attempts)`);
            if (err && err.status) wrapped.status = err.status;
            throw wrapped;
          }
          throw err;
        }
      }
      if (lastFetchErr) {
        throw lastFetchErr;
      }

      const html = await readPluginText(FETCH_TMP_FILE);
      if (html === null) {
        throw new Error('Downloaded page could not be read back from SD card.');
      }
      const doc = parseHtmlDocument(html);
      const guards = detectHtmlGuards(doc, html);
      if (guards.cloudflareBlocked) {
        markSessionExpired();
        throw new Error('Cloudflare challenge detected. Refresh your browser cookies (including cf_clearance).');
      }
      if (guards.redirectedToSignIn) {
        markSessionExpired();
        throw new Error('StoryGraph session expired (sign-in page returned). Re-paste your cookies.');
      }
      return html;
    }

    async function recheckBookPageAfter502(bookUrl, bookId) {
      await sleepMs(150);
      const html = await fetchStoryGraphHtml(bookUrl);
      return parseStoryGraphBookPage(html, bookId);
    }

    const TURBO_ACCEPT = 'text/vnd.turbo-stream.html, text/html, application/xhtml+xml';

    function applyDateSyncToMapping(mapping, dateRes) {
      if (!mapping || !dateRes) return false;
      let changed = false;
      if (dateRes.syncedStartDate !== undefined && mapping.lastSyncedStartDate !== dateRes.syncedStartDate) {
        mapping.lastSyncedStartDate = dateRes.syncedStartDate;
        changed = true;
      }
      if (dateRes.syncedFinishDate !== undefined && mapping.lastSyncedFinishDate !== dateRes.syncedFinishDate) {
        mapping.lastSyncedFinishDate = dateRes.syncedFinishDate;
        changed = true;
      }
      return changed;
    }

    async function syncBookDates(row, pageInfo, activeBookUrl, opts = {}) {
      let info = pageInfo;
      if (!info) return { updated: false, skippedReason: 'no-page-info', pageInfo: info };

      if (info.status === 'read') {
        const target = resolveBookTargetDates(row, 'read');
        if (!target.finishDate) {
          return { updated: false, skippedReason: 'no-dates', pageInfo: info };
        }
        const targetStartIso = target.startDate ? target.startDate.iso : '';
        const targetFinishIso = target.finishDate.iso;

        if (!info.readInstanceId) {
          await sleepMs(150);
          const freshHtml = await fetchStoryGraphHtml(activeBookUrl);
          info = parseStoryGraphBookPage(freshHtml, info.bookId);
        }
        if (!info.readInstanceId) {
          return { updated: false, skippedReason: 'no-read-instance', pageInfo: info };
        }
        if (!info.csrf) {
          throw new Error('Could not find fresh CSRF token on book page.');
        }

        if (
          !opts.force &&
          info.finishedDate === targetFinishIso &&
          row.mapping &&
          row.mapping.lastSyncedFinishDate === targetFinishIso &&
          row.mapping.lastSyncedStartDate === targetStartIso
        ) {
          return {
            updated: false,
            skippedReason: 'already-synced',
            pageInfo: info,
            syncedStartDate: targetStartIso,
            syncedFinishDate: targetFinishIso
          };
        }

        await sleepMs(150);
        const body = buildReadInstanceDateBody({
          bookId: info.bookId,
          readInstanceId: info.readInstanceId,
          csrf: info.csrf,
          startDate: target.startDate,
          finishDate: target.finishDate
        });
        try {
          await postStoryGraphForm(
            `${BASE_URL}/read_instances/${enc(info.readInstanceId)}`,
            body,
            activeBookUrl,
            info.csrf,
            { accept: TURBO_ACCEPT }
          );
        } catch (err) {
          if (isRelay502Error(err)) {
            const recheck = await recheckBookPageAfter502(activeBookUrl, info.bookId);
            if (recheck.finishedDate === targetFinishIso) {
              info = recheck;
              return {
                updated: true,
                pageInfo: info,
                syncedStartDate: targetStartIso,
                syncedFinishDate: targetFinishIso
              };
            }
          }
          throw new Error('Read date update failed: ' + (err && err.message ? err.message : err));
        }

        return {
          updated: true,
          pageInfo: info,
          syncedStartDate: targetStartIso,
          syncedFinishDate: targetFinishIso
        };
      }

      if (info.status === 'currently-reading' || info.status === 'rereading') {
        const target = resolveBookTargetDates(row, info.status);
        if (!target.startDate) {
          return { updated: false, skippedReason: 'no-dates', pageInfo: info };
        }
        const targetStartIso = target.startDate.iso;

        if (!info.startJournalEntryId) {
          await sleepMs(150);
          const freshHtml = await fetchStoryGraphHtml(activeBookUrl);
          info = parseStoryGraphBookPage(freshHtml, info.bookId);
        }
        if (!info.startJournalEntryId) {
          return { updated: false, skippedReason: 'no-journal-entry', pageInfo: info };
        }
        if (!info.csrf) {
          throw new Error('Could not find fresh CSRF token on book page.');
        }

        if (info.startedDate && info.startedDate <= targetStartIso) {
          return {
            updated: false,
            skippedReason: 'already-earlier-or-equal',
            pageInfo: info,
            syncedStartDate: targetStartIso,
            syncedFinishDate: ''
          };
        }

        await sleepMs(150);
        const body = buildStartJournalDateBody({
          bookId: info.bookId,
          journalEntryId: info.startJournalEntryId,
          csrf: info.csrf,
          startDate: target.startDate
        });
        try {
          await postStoryGraphForm(
            `${BASE_URL}/update-journal-entry-from-book`,
            body,
            activeBookUrl,
            info.csrf,
            { accept: TURBO_ACCEPT }
          );
        } catch (err) {
          if (isRelay502Error(err)) {
            const recheck = await recheckBookPageAfter502(activeBookUrl, info.bookId);
            if (recheck.startedDate === targetStartIso) {
              info = recheck;
              return {
                updated: true,
                pageInfo: info,
                syncedStartDate: targetStartIso,
                syncedFinishDate: ''
              };
            }
          }
          throw new Error('Start date update failed: ' + (err && err.message ? err.message : err));
        }

        return {
          updated: true,
          pageInfo: info,
          syncedStartDate: targetStartIso,
          syncedFinishDate: ''
        };
      }

      return { updated: false, skippedReason: 'unsupported-status', pageInfo: info };
    }

    async function executeJournalCleanupPlan(bookId, journalParsed, fallbackCsrf, journalUrl, opts = {}) {
      const plan = planJournalCleanup(journalParsed && journalParsed.entries, opts);
      if (plan.updates.length === 0 && plan.deletes.length === 0) {
        return { updated: 0, deleted: 0, entries: (journalParsed && journalParsed.entries) || [] };
      }
      const csrf = (journalParsed && journalParsed.csrf) || fallbackCsrf;
      if (!csrf) {
        throw new Error('Could not find fresh CSRF token on journal page.');
      }
      const returnTo = `/journal?book_id=${enc(bookId)}`;
      let updated = 0;
      let deleted = 0;

      for (const u of plan.updates) {
        await sleepMs(150);
        const body = buildJournalEntryUpdateBody({
          csrf,
          date: u.date,
          pagesRead: u.pagesRead,
          pagesReadTotal: u.pagesReadTotal,
          percentReached: u.percentReached,
          note: u.note,
          returnTo
        });
        const entryUrl = `${BASE_URL}/journal_entries/${enc(u.entryId)}`;
        try {
          await postStoryGraphForm(entryUrl, body, journalUrl, csrf, {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          });
          updated++;
        } catch (err) {
          if (isRelay502Error(err)) {
            updated++;
          } else {
            throw new Error('Journal entry update failed: ' + (err && err.message ? err.message : err));
          }
        }
      }

      for (const d of plan.deletes) {
        await sleepMs(150);
        const body = buildJournalEntryDeleteBody(csrf);
        const entryUrl = `${BASE_URL}/journal_entries/${enc(d.entryId)}`;
        try {
          await postStoryGraphForm(entryUrl, body, journalUrl, csrf, {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          });
          deleted++;
        } catch (err) {
          if (isRelay502Error(err)) {
            deleted++;
          } else {
            throw new Error('Journal entry delete failed: ' + (err && err.message ? err.message : err));
          }
        }
      }

      const deletedSet = new Set(plan.deletes.map((d) => d.entryId));
      const remaining = ((journalParsed && journalParsed.entries) || []).filter(
        (e) => !e || !e.entryId || !deletedSet.has(e.entryId)
      );
      return { updated, deleted, entries: remaining };
    }

    async function cleanBookJournalCore(row) {
      const mapping = row && row.mapping;
      if (!mapping || !mapping.bookId) return { updated: 0, deleted: 0 };
      const journalUrl = `${BASE_URL}/journal?book_id=${enc(mapping.bookId)}`;
      const journalHtml = await fetchStoryGraphHtml(journalUrl);
      const journalParsed = parseStoryGraphJournalPage(journalHtml);
      const claimedEntryIds = collectClaimedJournalEntryIds(historyData);
      const rowSessions = getBookHistorySessions(historyData, row);
      const hasZeroPctSession = rowSessions.some(
        (s) => s.recordType === 'reading_session' && (s.endPercent === 0 || s.endPercent === null)
      );
      return executeJournalCleanupPlan(mapping.bookId, journalParsed, journalParsed.csrf, journalUrl, {
        claimedEntryIds,
        hasZeroPctSession
      });
    }

    async function syncBookJournalCore(row, pageInfo, activeBookUrl, opts = {}) {
      const allSessions = getBookHistorySessions(historyData, row);
      const unsynced = getUnsyncedJournalSessions(historyData, row);
      if (unsynced.length === 0) {
        return { posted: 0, skipped: 0, flaggedReconciliation: 0, lastPostedPercent: null, pageInfo };
      }
      const journalUrl = `${BASE_URL}/journal?book_id=${enc(pageInfo.bookId)}`;
      const journalHtml = await fetchStoryGraphHtml(journalUrl);
      let journalParsed = parseStoryGraphJournalPage(journalHtml);
      const claimedEntryIds = collectClaimedJournalEntryIds(historyData);
      const hasZeroPctSession = allSessions.some(
        (s) => s.recordType === 'reading_session' && (s.endPercent === 0 || s.endPercent === null)
      );
      const cleanRes = await executeJournalCleanupPlan(
        pageInfo.bookId,
        journalParsed,
        pageInfo.csrf,
        journalUrl,
        { claimedEntryIds, hasZeroPctSession }
      );
      if (cleanRes.deleted > 0 || cleanRes.updated > 0) {
        journalParsed.entries = cleanRes.entries;
      }
      const usePages = pageInfo.progressType === 'pages' && pageInfo.bookNumOfPages > 0;
      let lastPages = pageInfo.lastReachedPages || 0;
      let lastPct = pageInfo.lastReachedPercent || 0;
      let posted = 0;
      let skipped = 0;
      let flaggedReconciliation = 0;
      let lastPostedPercent = null;
      let histChanged = false;

      const entryMatchesTarget = (e, dateIso, targetVal, expectedNote) => {
        if (!e || e.date !== dateIso) return false;
        if (e.statusKind === 'finished') return false;
        if (e.isStatus) return false;
        if (usePages && e.pages !== null && e.pages !== undefined) {
          if (e.pages !== targetVal) return false;
        } else if (!usePages && e.percent !== null && e.percent !== undefined) {
          if (e.percent !== targetVal) return false;
        } else {
          return false;
        }
        if (expectedNote && e.note && e.note !== expectedNote) {
          return false;
        }
        return true;
      };

      // Count how many unsynced sessions share each (date, targetVal) tuple
      const computeSessionTargetVal = (sess) => {
        const pct = sess.endPercent ?? 0;
        if (!usePages) return pct;
        if (sess.endProgressBp !== null && sess.endProgressBp !== undefined) {
          return Math.max(
            0,
            Math.min(pageInfo.bookNumOfPages, Math.round((sess.endProgressBp / (sess.progressScale || 10000)) * pageInfo.bookNumOfPages))
          );
        }
        return pct > 0
          ? Math.max(1, Math.min(pageInfo.bookNumOfPages, Math.round((pct / 100) * pageInfo.bookNumOfPages)))
          : 0;
      };

      for (const session of unsynced) {
        const isGenuineFinalSitting =
          session.recordType === 'reading_session' && (session.durationSeconds || 0) > 0;
        if (
          opts &&
          opts.excludeHundredPercent &&
          !isGenuineFinalSitting &&
          session.endPercent !== null &&
          session.endPercent >= 100
        ) {
          if (markHistoryDaySynced(historyData, row, session.sessionId)) histChanged = true;
          skipped++;
          continue;
        }

        const targetVal = computeSessionTargetVal(session);
        const note = formatSessionJournalNote(session, includeJournalNotes, deviceLabel);

        // 1. Reconcile an interrupted 'in_flight' session (Issue B)
        if (session.syncStatus === 'in_flight') {
          const preSet = new Set(Array.isArray(session.prePostRemoteIds) ? session.prePostRemoteIds : []);
          const candidates = (journalParsed.entries || []).filter(
            (e) =>
              e &&
              e.entryId &&
              !claimedEntryIds.has(e.entryId) &&
              !preSet.has(e.entryId) &&
              entryMatchesTarget(e, session.date, targetVal, note)
          );
          if (candidates.length === 1) {
            const matchedId = candidates[0].entryId;
            claimedEntryIds.add(matchedId);
            if (
              updateHistorySessionLedger(historyData, row, session.sessionId, {
                syncStatus: 'synced',
                syncedToJournal: true,
                journalEntryId: matchedId,
                prePostRemoteIds: null,
                candidateJournalEntryIds: null
              })
            ) {
              histChanged = true;
            }
            skipped++;
            continue;
          } else if (candidates.length > 1) {
            if (
              updateHistorySessionLedger(historyData, row, session.sessionId, {
                syncStatus: 'needs_reconciliation',
                syncedToJournal: false,
                candidateJournalEntryIds: candidates.map((c) => c.entryId)
              })
            ) {
              histChanged = true;
            }
            flaggedReconciliation++;
            skipped++;
            continue;
          }
          // candidates.length === 0 -> previous POST never reached StoryGraph; proceed to submit
        }

        // 2. Check for an existing unclaimed remote entry from before ledger tracking
        const unclaimedMatches = (journalParsed.entries || []).filter((e, idx) => {
          const claimKey = e && (e.entryId || `${e.date}#${idx}`);
          if (!claimKey || claimedEntryIds.has(claimKey)) return false;
          if (e.date !== session.date) return false;
          if (e.statusKind === 'finished' && !isGenuineFinalSitting) return true;
          if (e.isStatus) return false;
          if (usePages && e.pages !== null && e.pages !== undefined) {
            return session.recordType === 'reading_session' ? e.pages === targetVal : e.pages >= targetVal;
          }
          if (!usePages && e.percent !== null && e.percent !== undefined) {
            return session.recordType === 'reading_session' ? e.percent === targetVal : e.percent >= targetVal;
          }
          return false;
        });

        if (unclaimedMatches.length === 1) {
          const matched = unclaimedMatches[0];
          const claimKey = matched.entryId || `${matched.date}#0`;
          claimedEntryIds.add(claimKey);
          if (
            updateHistorySessionLedger(historyData, row, session.sessionId, {
              syncStatus: 'synced',
              syncedToJournal: true,
              journalEntryId: matched.entryId || null,
              prePostRemoteIds: null,
              candidateJournalEntryIds: null
            })
          ) {
            histChanged = true;
          }
          skipped++;
          continue;
        }

        // 3. Snapshot current remote IDs and mark session in_flight before POST
        const prePostIds = (journalParsed.entries || []).map((e) => e && e.entryId).filter(Boolean);
        updateHistorySessionLedger(historyData, row, session.sessionId, {
          syncStatus: 'in_flight',
          prePostRemoteIds: prePostIds
        });
        histChanged = true;

        await sleepMs(150);
        const body = buildDatedProgressFormBody({
          bookId: pageInfo.bookId,
          csrf: pageInfo.csrf,
          date: session.date,
          progressValue: targetVal,
          progressType: usePages ? 'pages' : 'percentage',
          bookNumOfPages: pageInfo.bookNumOfPages,
          lastReachedPages: lastPages,
          lastReachedPercent: lastPct,
          note,
          returnTo: activeBookUrl
        });

        try {
          await postStoryGraphForm(`${BASE_URL}/update-progress-with-note`, body, activeBookUrl, pageInfo.csrf, {
            accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
          });
        } catch (err) {
          if (isRelay502Error(err)) {
            await sleepMs(150);
            const reHtml = await fetchStoryGraphHtml(journalUrl);
            const reParsed = parseStoryGraphJournalPage(reHtml);
            const preSet = new Set(prePostIds);
            const newMatches = (reParsed.entries || []).filter(
              (e) =>
                e &&
                e.entryId &&
                !claimedEntryIds.has(e.entryId) &&
                !preSet.has(e.entryId) &&
                entryMatchesTarget(e, session.date, targetVal, note)
            );
            if (newMatches.length === 1) {
              journalParsed = reParsed;
              const mintedId = newMatches[0].entryId;
              claimedEntryIds.add(mintedId);
              updateHistorySessionLedger(historyData, row, session.sessionId, {
                syncStatus: 'synced',
                syncedToJournal: true,
                journalEntryId: mintedId,
                prePostRemoteIds: null,
                candidateJournalEntryIds: null
              });
              lastPct = session.endPercent ?? lastPct;
              if (usePages) lastPages = targetVal;
              else if (pageInfo.bookNumOfPages > 0) lastPages = Math.round(((session.endPercent || 0) / 100) * pageInfo.bookNumOfPages);
              posted++;
              lastPostedPercent = session.endPercent ?? lastPostedPercent;
              continue;
            } else if (newMatches.length > 1) {
              updateHistorySessionLedger(historyData, row, session.sessionId, {
                syncStatus: 'needs_reconciliation',
                syncedToJournal: false,
                candidateJournalEntryIds: newMatches.map((m) => m.entryId)
              });
              flaggedReconciliation++;
              await saveHistoryData();
              throw new Error('Journal update ambiguous after 502; flagged for manual reconciliation.');
            }
          }
          if (histChanged) {
            try {
              await saveHistoryData();
            } catch (_) {}
          }
          throw new Error('Journal update failed: ' + (err && err.message ? err.message : err));
        }

        // Re-fetch journal to bind the newly minted journalEntryId into the ledger
        let mintedId = null;
        try {
          await sleepMs(100);
          const afterHtml = await fetchStoryGraphHtml(journalUrl);
          const afterParsed = parseStoryGraphJournalPage(afterHtml);
          journalParsed = afterParsed;
          const preSet = new Set(prePostIds);
          const mintedCandidates = (afterParsed.entries || []).filter(
            (e) => e && e.entryId && !claimedEntryIds.has(e.entryId) && !preSet.has(e.entryId)
          );
          if (mintedCandidates.length === 1) {
            mintedId = mintedCandidates[0].entryId;
          } else {
            const exact = mintedCandidates.find((e) => entryMatchesTarget(e, session.date, targetVal, note));
            if (exact) mintedId = exact.entryId;
          }
          if (mintedId) claimedEntryIds.add(mintedId);
        } catch (_) {}

        updateHistorySessionLedger(historyData, row, session.sessionId, {
          syncStatus: 'synced',
          syncedToJournal: true,
          journalEntryId: mintedId,
          prePostRemoteIds: null,
          candidateJournalEntryIds: null
        });
        histChanged = true;
        lastPct = session.endPercent ?? lastPct;
        if (usePages) lastPages = targetVal;
        else if (pageInfo.bookNumOfPages > 0) lastPages = Math.round(((session.endPercent || 0) / 100) * pageInfo.bookNumOfPages);
        posted++;
        lastPostedPercent = session.endPercent ?? lastPostedPercent;
      }

      if (histChanged) {
        await saveHistoryData();
      }

      return { posted, skipped, flaggedReconciliation, lastPostedPercent, pageInfo };
    }

    async function syncBookJournalAction(row) {
      const mapping = row.mapping;
      if (!mapping || !mapping.bookId) return;
      const unsynced = getUnsyncedJournalDays(historyData, row);
      if (unsynced.length === 0) {
        setBanner(`All reading sessions for "${row.title}" are already synced to StoryGraph.`, 'muted');
        return;
      }

      const reachesHundred =
        row.devicePercent === 100 ||
        mapping.status === 'read' ||
        unsynced.some((d) => d.endPercent !== null && d.endPercent >= 100);
      if (reachesHundred) {
        if (unsynced.some((d) => d.endPercent !== null && d.endPercent >= 100)) {
          row.devicePercent = 100;
        }
        await syncBook(row);
        return;
      }

      await runExclusive(`Syncing reading journal for "${row.title}"...`, async () => {
        try {
          setSyncProgress(15, `Loading "${row.title}" & journal from StoryGraph...`);
          const bookUrl = `${BASE_URL}/books/${enc(mapping.bookId)}`;
          const html = await fetchStoryGraphHtml(bookUrl);
          let pageInfo = parseStoryGraphBookPage(html, mapping.bookId);
          if (!pageInfo.csrf) throw new Error('Could not find fresh CSRF token on book page.');
          const activeBookUrl = `${BASE_URL}/books/${enc(pageInfo.bookId)}`;

          if (pageInfo.status === 'read') {
            let histMarked = false;
            for (const d of unsynced) {
              if (markHistoryDaySynced(historyData, row, d.date)) histMarked = true;
            }
            if (histMarked) await saveHistoryData();
            mapping.status = 'read';
            mapping.lastSyncedPercent = 100;
            mapping.lastSyncedAt = new Date().toISOString();
            invalidateBookCleanupCache(mapping);
            await saveMapData();
            renderBooks();
            const msg = `"${row.title}" is already marked Read on StoryGraph.`;
            setSyncProgress(100, msg);
            setBanner(msg, 'muted');
            return;
          }

          if (pageInfo.status !== 'currently-reading' && pageInfo.status !== 'rereading' && pageInfo.status !== 'read') {
            setSyncProgress(35, `Setting Currently Reading for "${row.title}"...`);
            await sleepMs(150);
            try {
              await postStoryGraphForm(
                `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=currently-reading`,
                `authenticity_token=${enc(pageInfo.csrf)}`,
                activeBookUrl,
                pageInfo.csrf
              );
              pageInfo.status = 'currently-reading';
            } catch (err) {
              if (errMsg(err).includes('422')) {
                await postStoryGraphForm(
                  `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=rereading`,
                  `authenticity_token=${enc(pageInfo.csrf)}`,
                  activeBookUrl,
                  pageInfo.csrf
                );
                pageInfo.status = 'rereading';
              } else {
                throw err;
              }
            }
          }

          setSyncProgress(60, `Posting ${unsynced.length} session(s) to "${row.title}" journal...`);
          const res = await syncBookJournalCore(row, pageInfo, activeBookUrl);
          let mapChanged = false;
          if (mapping.status !== pageInfo.status) {
            mapping.status = pageInfo.status;
            mapChanged = true;
          }
          if (res.lastPostedPercent !== null && (mapping.lastSyncedPercent === null || mapping.lastSyncedPercent === undefined || res.lastPostedPercent > mapping.lastSyncedPercent)) {
            mapping.lastSyncedPercent = res.lastPostedPercent;
            mapping.lastSyncedAt = new Date().toISOString();
            mapChanged = true;
          }
          if (res.posted > 0 && invalidateBookCleanupCache(mapping)) {
            mapChanged = true;
          }
          if (mapChanged) await saveMapData();
          renderBooks();
          const summary = `Journal synced for "${row.title}": ${res.posted} session(s) posted${res.skipped ? ', ' + res.skipped + ' already recorded' : ''}.`;
          setSyncProgress(100, summary);
          setBanner(summary, res.posted > 0 ? 'ok' : 'muted');
      } catch (err) {
          failSyncProgress(err);
          throw err;
        }
      });
    }

    async function resolveReconciliation(row, sessionId, markSynced) {
      if (!row.mapping || !sessionId) return;
      const sess = getBookHistorySessions(historyData, row).find((s) => s.sessionId === sessionId);
      if (!sess || sess.syncStatus !== 'needs_reconciliation') return;
      const ok = await confirmAction(
        markSynced
          ? `Mark this "${row.title}" session as synced? Use this when the entry already appears in the StoryGraph Reading Journal. Nothing is posted.`
          : `Re-queue this "${row.title}" session? The next Sync posts it as a new journal entry. Only do this if it does NOT already appear in the StoryGraph Reading Journal, or it will be duplicated.`
      );
      if (!ok) return;
      await runExclusive('Updating reading history...', async () => {
        const cands = Array.isArray(sess.candidateJournalEntryIds) ? sess.candidateJournalEntryIds : [];
        const claimed = collectClaimedJournalEntryIds(historyData);
        const patch = markSynced
          ? { syncStatus: 'synced', journalEntryId: cands.find((id) => !claimed.has(String(id))) || null }
          : { syncStatus: 'pending', journalEntryId: null };
        patch.prePostRemoteIds = null;
        patch.candidateJournalEntryIds = null;
        if (updateHistorySessionLedger(historyData, row, sessionId, patch)) await saveHistoryData();
        if (invalidateBookCleanupCache(row.mapping)) await saveMapData();
        renderBooks();
        setBanner(
          markSynced
            ? `Marked session as synced for "${row.title}".`
            : `Re-queued session for "${row.title}" — click Sync Now or Sync Journal to post it.`,
          'ok'
        );
      });
    }

    async function skipSessionAction(row, sessionId, skip) {
      if (!row || !sessionId) return;
      const sess = getBookHistorySessions(historyData, row).find((s) => s.sessionId === sessionId);
      if (!sess) return;
      if (skip && (sess.syncedToJournal || sess.syncStatus === 'synced')) return;
      await runExclusive(skip ? 'Skipping reading session...' : 'Restoring reading session...', async () => {
        const patch = {
          syncStatus: skip ? 'skipped' : 'pending',
          syncedToJournal: false,
          prePostRemoteIds: null,
          candidateJournalEntryIds: null
        };
        if (updateHistorySessionLedger(historyData, row, sessionId, patch)) {
          await saveHistoryData();
        }
        if (row.mapping && invalidateBookCleanupCache(row.mapping)) {
          await saveMapData();
        }
        historyOpenByKey[row.key] = true;
        renderBooks({ anchorKey: row.key });
        setBanner(
          skip
            ? `Skipped session for "${row.title}". Click Restore anytime to include it again.`
            : `Restored session for "${row.title}".`,
          'ok'
        );
      });
    }

    async function postStoryGraphForm(url, bodyStr, refererUrl, csrf, opts) {
      if (!cookieMap._storygraph_session) {
        throw new Error('Add your StoryGraph cookies in Account Settings first.');
      }
      const acceptHdr =
        (opts && opts.accept) ||
        'text/javascript, application/javascript, application/ecmascript, application/x-ecmascript, */*; q=0.01';
      const headers = fitHeadersForCrossInk(
        buildHeaders({
          Accept: acceptHdr,
          'Accept-Encoding': 'gzip',
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'X-Requested-With': 'XMLHttpRequest',
          'X-CSRF-Token': csrf || '',
          Origin: BASE_URL,
          Referer: refererUrl || BASE_URL + '/'
        }),
        cookieMap
      );
      const res = await api.relay('POST', url, headers, bodyStr);
      const merged = mergeSetCookieHeaders(cookieMap, res.headers);
      if (merged.changed) {
        saveCookieMap(merged.map);
        updateCookieBadge();
      }

      let location = '';
      let cfMitigated = '';
      for (const [k, v] of res.headers || []) {
        const lk = String(k || '').toLowerCase();
        if (lk === 'location') location = String(v || '');
        if (lk === 'cf-mitigated') cfMitigated = String(v || '');
      }

      if (cfMitigated || res.status === 403 || res.status === 503) {
        markSessionExpired();
        throw new Error(`StoryGraph blocked POST (HTTP ${res.status}). Check cookies/Cloudflare.`);
      }
      if (res.status === 401 || location.includes('/users/sign_in')) {
        markSessionExpired();
        throw new Error('StoryGraph session expired during POST. Re-paste your cookies.');
      }
      if (res.status === 422) {
        throw new Error('StoryGraph rejected CSRF token or form fields (HTTP 422). Refresh and retry.');
      }
      if (!((res.status >= 200 && res.status < 300) || res.status === 302 || res.status === 303)) {
        throw new Error(`StoryGraph POST failed: HTTP ${res.status}`);
      }
      return res;
    }

    async function loadLocalState() {
      await flushPendingPrefsSave();
      cachedBookRows = null;
      localLoadWarnings = [];
      const eventsText = await readPluginText(EVENTS_FILE);
      const mapText = await readPluginText(MAP_FILE);
      const backfillText = await readPluginText(BACKFILL_FILE);
      const historyText = await readPluginText(HISTORY_FILE);

      outboxRaw = eventsText || '';
      outboxBytes = new TextEncoder().encode(outboxRaw).length;
      mapBytes = mapText ? new TextEncoder().encode(mapText).length : 0;
      historyBytes = historyText ? new TextEncoder().encode(historyText).length : 0;
      outboxBooks = reduceEventsJsonl(outboxRaw);
      backfillCache = null;

      let mapCorrupt = false;
      if (mapText && mapText.trim()) {
        try {
          const parsed = JSON.parse(mapText);
          if (parsed && typeof parsed === 'object' && parsed.books && typeof parsed.books === 'object') {
            mapData = parsed;
          } else {
            mapCorrupt = true;
            localLoadWarnings.push('storygraph-map.json has an unexpected structure — restore a backup in Settings → Tools.');
          }
        } catch (_) {
          mapCorrupt = true;
          localLoadWarnings.push('storygraph-map.json could not be parsed — restore a backup in Settings → Tools.');
        }
      }

      if (mapData.prefs && typeof mapData.prefs === 'object') {
        applyPrefsFromMap();
      } else if (
        !mapCorrupt &&
        (deviceLabel !== DEFAULT_DEVICE_LABEL ||
          !includeJournalNotes ||
          !autoCompact ||
          overwriteLowerInBatch ||
          Boolean(storygraphProfileUrl) ||
          Object.keys(yearlyGoals || {}).length > 0 ||
          Object.keys(storygraphGoals || {}).length > 0)
      ) {
        await persistPrefsToSd();
      }

      let historySavedOk = true;
      if (historyText && historyText.trim()) {
        try {
          const parsedHist = JSON.parse(historyText);
          if (parsedHist && typeof parsedHist === 'object' && parsedHist.books && typeof parsedHist.books === 'object') {
            historyData = cloneHistoryData(parsedHist);
          } else {
            historySavedOk = false;
            localLoadWarnings.push('reading-history.json has an unexpected structure — auto-drain paused to protect data.');
          }
        } catch (_) {
          historySavedOk = false;
          localLoadWarnings.push('reading-history.json could not be parsed — auto-drain paused to protect data.');
        }
      }
      const histMerge = mergeEventsIntoHistory(historyData, outboxRaw);
      if (histMerge.changed) {
        historyData = histMerge.history;
        try {
          await saveHistoryData();
        } catch (_) {
          historySavedOk = false;
        }
      }

      if (backfillText) {
        try {
          const parsedBackfill = JSON.parse(backfillText);
          if (parsedBackfill && typeof parsedBackfill === 'object') {
            backfillCache = parsedBackfill;
            outboxBooks = mergeBackfillIntoEvents(outboxBooks, parsedBackfill, historyData);
          }
        } catch (_) {}
      }

      // Migrate moved books (e.g., after organize_books.py or moving to /Read/) cleanly
      let migratedAny = false;
      let histMigratedAny = false;
      for (const book of outboxBooks.values()) {
        if (book.normFilename) {
          for (const [oldPath, oldRec] of Object.entries(historyData.books || {})) {
            if (!oldRec || oldPath === book.sdPath) continue;
            if (extractFilenameMeta(oldPath).normFilename !== book.normFilename) continue;
            const oldSessions = Array.isArray(oldRec.sessions) ? oldRec.sessions : [];
            if (oldSessions.length > 0) {
              for (const s of oldSessions) {
                upsertHistorySessionRecord(historyData, book.sdPath, s);
              }
            } else if (oldRec.days && typeof oldRec.days === 'object') {
              for (const [dKey, dVal] of Object.entries(oldRec.days)) {
                if (!dVal) continue;
                const iso = String(dVal.date || dKey);
                if (!iso) continue;
                upsertHistorySessionRecord(historyData, book.sdPath, {
                  sessionId: `legacy:${iso}`,
                  recordType: 'legacy_daily_summary',
                  date: iso,
                  startPercent: dVal.startPercent,
                  endPercent: dVal.endPercent,
                  durationSeconds: dVal.durationSeconds,
                  legacySessionCount: dVal.sessions,
                  seenIds: dVal.seenIds,
                  syncedToJournal: dVal.syncedToJournal
                });
              }
            }
            delete historyData.books[oldPath];
            histMigratedAny = true;
          }
        }
        const match = findMappingForBook(mapData, book);
        if (match && match.migrated) {
          if (match.key !== book.sdPath) {
            delete mapData.books[match.key];
          }
          mapData.books[book.sdPath] = Object.assign({}, match.entry, {
            sdPath: book.sdPath,
            normFilename: book.normFilename,
            documentHash: book.documentHash || match.entry.documentHash || ''
          });
          migratedAny = true;
        }
      }
      if (migratedAny) {
        await saveMapData();
      }
      if (histMigratedAny) {
        try {
          await saveHistoryData();
        } catch (_) {
          historySavedOk = false;
        }
      }
      if (autoCompact && historySavedOk && outboxBytes > 1) {
        try {
          await drainOutboxIfSafe();
        } catch (_) {}
      }
    }

    function buildBookRows() {
      const rows = [];
      const seenKeys = new Set();
      const seenNormFiles = new Set();

      for (const book of outboxBooks.values()) {
        const match = findMappingForBook(mapData, book);
        const mapping = match ? match.entry : null;
        if (!mapping && isBookIgnored(mapData, book)) continue;
        seenKeys.add(book.sdPath);
        if (book.normFilename) seenNormFiles.add(book.normFilename);
        const customPgs = !mapping && mapData.customPages ? Number(mapData.customPages[book.sdPath]) || 0 : 0;
        rows.push({
          key: book.sdPath,
          sdPath: book.sdPath,
          title: mapping?.title || book.title,
          author: mapping?.author || book.author,
          devicePercent: book.percent,
          rawPercent: book.rawPercent ?? null,
          durationSeconds: book.durationSeconds,
          pagesTurned: book.pagesTurned || 0,
          sessions: book.sessions || 0,
          lastReadTs: book.lastReadTs,
          startDate: book.startDate || '',
          lastDate: book.lastDate || '',
          documentHash: book.documentHash || mapping?.documentHash || '',
          pageCount: resolveBookPageCount({ mapping }) || customPgs,
          fromBackfillOnly: book.lastEvent === 'backfill',
          mapping
        });
      }

      for (const [key, mapping] of Object.entries(mapData.books || {})) {
        if (!mapping || seenKeys.has(key) || seenKeys.has(mapping.sdPath)) continue;
        const mPath = mapping.sdPath || key;
        const meta = extractFilenameMeta(mPath);
        seenKeys.add(mPath);
        if (meta.normFilename) seenNormFiles.add(meta.normFilename);
        rows.push({
          key: mPath,
          sdPath: mPath,
          title: mapping.title || meta.title,
          author: mapping.author || meta.author,
          devicePercent: null,
          rawPercent: null,
          durationSeconds: 0,
          pagesTurned: 0,
          sessions: 0,
          lastReadTs: null,
          startDate: '',
          lastDate: '',
          documentHash: mapping.documentHash || '',
          pageCount: resolveBookPageCount({ mapping }),
          mapping
        });
      }

      for (const [bookPath, rec] of Object.entries((historyData && historyData.books) || {})) {
        if (!rec || seenKeys.has(bookPath)) continue;
        const meta = extractFilenameMeta(bookPath);
        if (meta.normFilename && seenNormFiles.has(meta.normFilename)) continue;
        const desc = {
          sdPath: bookPath,
          normFilename: meta.normFilename,
          normTitle: meta.normTitle,
          normAuthor: meta.normAuthor
        };
        if (findMappingForBook(mapData, desc) || isBookIgnored(mapData, desc)) continue;
        if (getBookHistorySessions(historyData, { sdPath: bookPath }).length === 0) continue;
        seenKeys.add(bookPath);
        if (meta.normFilename) seenNormFiles.add(meta.normFilename);
        const customPgs = mapData.customPages ? Number(mapData.customPages[bookPath]) || 0 : 0;
        rows.push({
          key: bookPath,
          sdPath: bookPath,
          title: meta.title,
          author: meta.author,
          devicePercent: null,
          rawPercent: null,
          durationSeconds: 0,
          pagesTurned: 0,
          sessions: 0,
          lastReadTs: null,
          startDate: '',
          lastDate: '',
          documentHash: '',
          pageCount: customPgs,
          mapping: null
        });
      }

      for (const book of stagedBooks.values()) {
        if (!book || seenKeys.has(book.sdPath)) continue;
        seenKeys.add(book.sdPath);
        const customPgs = mapData.customPages ? Number(mapData.customPages[book.sdPath]) || 0 : 0;
        rows.push({
          key: book.sdPath,
          sdPath: book.sdPath,
          title: book.title,
          author: book.author,
          devicePercent: null,
          rawPercent: null,
          durationSeconds: 0,
          pagesTurned: 0,
          sessions: 0,
          lastReadTs: null,
          startDate: '',
          lastDate: '',
          documentHash: '',
          pageCount: customPgs,
          mapping: null,
          staged: true
        });
      }

      for (const row of rows) {
        if (!row || row.staged) continue;
        row.unsyncedJournalCount = row.mapping ? getUnsyncedJournalSessions(historyData, row).length : 0;
        const histSessions = getBookHistorySessions(historyData, row);
        const histDays = getBookHistoryDays(historyData, row);
        if (histDays.length > 0) {
          let maxHistPct = null;
          for (const d of histDays) {
            if (d.endPercent !== null && d.endPercent !== undefined) {
              if (maxHistPct === null || d.endPercent > maxHistPct) {
                maxHistPct = d.endPercent;
              }
            }
          }
          if (
            maxHistPct !== null &&
            (row.devicePercent === null || row.devicePercent === undefined || maxHistPct > row.devicePercent)
          ) {
            row.devicePercent = maxHistPct;
          }
          const histDur = histDays.reduce((sum, d) => sum + (d.durationSeconds || 0), 0);
          if (histDur > (row.durationSeconds || 0)) {
            row.durationSeconds = histDur;
          }
          const activeSess = histSessions.filter((s) => s && s.syncStatus !== 'skipped');
          let maxSessTs = 0;
          let activeSessCount = 0;
          for (const s of activeSess) {
            const rawTs = s.sortTs ?? s.endTime ?? s.startTime;
            const tsVal = rawTs !== null && rawTs !== undefined && rawTs !== '' && Number.isFinite(Number(rawTs)) ? Number(rawTs) : 0;
            if (tsVal > maxSessTs) maxSessTs = tsVal;
            if (s.recordType === 'reading_session') activeSessCount++;
            else if (s.recordType === 'legacy_daily_summary') activeSessCount += Math.max(1, Number(s.legacySessionCount) || 1);
          }
          if (maxSessTs > (row.lastReadTs || 0)) {
            row.lastReadTs = maxSessTs;
          }
          if (activeSessCount > (row.sessions || 0)) {
            row.sessions = activeSessCount;
          }
          const firstSessionStart =
            histSessions.length > 0 ? histSessions[0].startDate || histSessions[0].date : '';
          const firstDate = firstSessionStart || histDays[0].date;
          const latestDay = histDays[histDays.length - 1];
          const latestDate = latestDay.date;
          if (firstDate && (!row.startDate || firstDate < row.startDate)) {
            row.startDate = firstDate;
          }
          const hasActiveReading = (latestDay.durationSeconds || 0) > 0 || (latestDay.sessions || 0) > 0;
          if (latestDate && (!row.lastDate || (latestDate > row.lastDate && hasActiveReading))) {
            row.lastDate = latestDate;
          }
        }
        if (
          row.mapping &&
          row.mapping.status === 'read' &&
          row.mapping.lastSyncedPercent === 100 &&
          (row.devicePercent === null || row.fromBackfillOnly)
        ) {
          row.devicePercent = 100;
        }
      }

      rows.sort((a, b) => {
        if (Boolean(a.staged) !== Boolean(b.staged)) return a.staged ? -1 : 1;
        return (b.lastReadTs || 0) - (a.lastReadTs || 0);
      });
      return rows;
    }

    function formatDuration(sec) {
      const s = Math.round(Number(sec) || 0);
      if (s <= 0) return '';
      if (s < 60) return `${s}s`;
      const m = Math.floor(s / 60);
      if (m < 60) return `${m}m`;
      return `${Math.floor(m / 60)}h ${m % 60}m`;
    }

    function formatShortDate(isoOrTs) {
      return formatHumanDate(isoOrTs);
    }

    function cookieSummaryText() {
      const keys = Object.keys(cookieMap || {}).filter((k) => Boolean(cookieMap[k]));
      if (keys.length === 0) return 'Not connected';
      const hasSess = Boolean(cookieMap._storygraph_session);
      if (!hasSess) return 'Missing _storygraph_session';
      if (sessionVerified) return `Connected (${keys.length} cookie${keys.length === 1 ? '' : 's'})`;
      return `Cookies saved (${keys.length}) · click Verify`;
    }

    function updateJournalNotePreview() {
      const el = $('#sg-note-preview');
      if (!el) return;
      if (!includeJournalNotes) {
        el.textContent = 'Note preview: (blank — no duration note posted)';
        return;
      }
      const lbl = (deviceLabel || DEFAULT_DEVICE_LABEL).trim() || DEFAULT_DEVICE_LABEL;
      el.textContent = `Note preview: 21:05–21:38 · 33m read on ${lbl}`;
    }

    function markSessionExpired() {
      sessionVerified = false;
      sessionErrorState = true;
      updateCookieBadge();
      openSettingsModal('account');
    }

    function updateCookieBadge() {
      const badge = $('#sg-cookie-badge');
      if (badge) badge.textContent = cookieSummaryText();
      const pill = $('#sg-session-pill');
      const keys = Object.keys(cookieMap || {}).filter((k) => Boolean(cookieMap[k]));
      const hasSess = Boolean(cookieMap._storygraph_session);
      if (pill) {
        if (sessionErrorState) {
          pill.textContent = 'Session expired';
          pill.className = 'sg-pill sg-pill-btn sg-pill-err';
          pill.title = 'Session expired or blocked — click to update cookies';
        } else if (!hasSess) {
          pill.textContent = keys.length > 0 ? 'Missing session' : 'No cookies';
          pill.className = 'sg-pill sg-pill-btn sg-pill-unlinked';
          pill.title = 'Click to open Account Settings and paste StoryGraph cookies';
        } else if (sessionVerified) {
          pill.textContent = 'Connected';
          pill.className = 'sg-pill sg-pill-btn sg-pill-done';
          pill.title = 'StoryGraph session verified — click to open Account Settings';
        } else {
          pill.textContent = 'Cookies saved';
          pill.className = 'sg-pill sg-pill-btn sg-pill-muted';
          pill.title = 'Click to open Account Settings and verify session';
        }
      }
      const hint = $('#sg-cookie-hint');
      if (hint) {
        if (keys.length === 0) {
          hint.textContent = 'Accepts DevTools cookie header, Cookie-Editor JSON, Netscape cookies.txt, or cURL';
          hint.className = 'sg-muted';
        } else if (hasSess) {
          const cfNote = cookieMap.cf_clearance ? ' · cf_clearance included' : '';
          hint.textContent = `✓ Session cookie detected${cfNote}`;
          hint.className = 'sg-ok';
        } else {
          hint.textContent = '⚠ Missing _storygraph_session — copy all StoryGraph cookies';
          hint.className = 'sg-err';
        }
      }
      const meter = $('#sg-header-meter');
      if (meter) {
        const bytes = measureHeaderBytes(buildHeaders());
        const kb = (bytes / 1024).toFixed(1);
        const note = bytes > 3900 ? ' (auto-trims non-essential)' : '';
        meter.textContent = `Headers: ${kb} / 4.0 KB${note}`;
        meter.className = bytes > 3900 ? 'sg-err' : bytes > 3200 ? 'sg-warn' : 'sg-muted';
      }
      updateSettingsDot();
    }

    async function verifySession() {
      return runExclusive('Connecting to StoryGraph...', async () => {
        setSyncProgress(25, 'Connecting to StoryGraph...', 'active', 'Connecting');
        try {
          const html = await fetchStoryGraphHtml(BASE_URL + '/');
          const parsed = parseStoryGraphHomepage(html);
          if (!parsed.csrf) {
            markSessionExpired();
            throw new Error('StoryGraph did not recognize your login — copy fresh cookies from your browser and try again.');
          }
          sessionVerified = true;
          sessionErrorState = false;
          currentReads = parsed.currentReads || [];
          homepageToReadUrl = parsed.toReadUrl || '';
          const prevProfileUrl = storygraphProfileUrl;
          if (parsed.profileUrl) storygraphProfileUrl = parsed.profileUrl;
          let goalsUpdated = storygraphProfileUrl !== prevProfileUrl;
          let syncedGoalYr = applyParsedReadingGoals(parsed.readingGoals);
          if (!syncedGoalYr && storygraphProfileUrl) {
            try {
              const profileHtml = await fetchStoryGraphHtml(storygraphProfileUrl);
              syncedGoalYr = applyParsedReadingGoals(parseStoryGraphReadingGoals(profileHtml));
            } catch (_) {}
          }
          if (syncedGoalYr) {
            goalsUpdated = true;
            if (!statsSelectedYear || statsSelectedYear === syncedGoalYr) statsSelectedYear = syncedGoalYr;
          }
          let coverSaved = false;
          for (const cr of currentReads) {
            if (!cr || !cr.bookId || !cr.coverUrl) continue;
            for (const entry of Object.values(mapData.books || {})) {
              if (entry && entry.bookId === cr.bookId && entry.coverUrl !== cr.coverUrl) {
                entry.coverUrl = cr.coverUrl;
                coverSaved = true;
              }
            }
          }
          if (goalsUpdated) {
            await persistPrefsToSd();
          } else if (coverSaved) {
            try {
              await saveMapData();
            } catch (_) {}
          }
          closeSettingsModal();
          updateCookieBadge();
          renderBooks();
          const goalNote =
            syncedGoalYr && storygraphGoals[syncedGoalYr]
              ? ` · ${syncedGoalYr} goals synced`
              : '';
          setSyncProgress(
            100,
            `100% — Connected (${currentReads.length} Current Read(s)${goalNote})`,
            'done',
            'Connected'
          );
          setBanner(
            `Session verified. Found ${currentReads.length} Current Read(s) for quick linking${goalNote}.`,
            'ok'
          );
        } catch (err) {
          failSyncProgress(err, 25, 'Connection failed');
          throw err;
        }
      });
    }

    async function linkBook(row, selection) {
      const existingMatch = findMappingForBook(mapData, row);
      const prev = existingMatch ? existingMatch.entry : (mapData.books[row.sdPath] || null);
      if (prev && prev.bookId === selection.bookId) {
        activeLinkKey = null;
        renderBooks({ anchorKey: row.key });
        setBanner('Already linked to this StoryGraph edition.', 'muted');
        return;
      }
      const isChanging = Boolean(prev);
      setSyncProgress(
        35,
        isChanging
          ? `Switching "${row.title}" to edition ${selection.bookId}...`
          : `Linking "${row.title}" to StoryGraph...`,
        'active',
        isChanging ? 'Switching edition' : 'Linking'
      );
      if (existingMatch && existingMatch.key && existingMatch.key !== row.sdPath) {
        delete mapData.books[existingMatch.key];
      }
      const customPgs = mapData.customPages ? Number(mapData.customPages[row.sdPath]) || 0 : 0;
      const useCustomPgs = !selection.pages && customPgs > 0;
      mapData.books[row.sdPath] = {
        bookId: selection.bookId,
        title: selection.title || (prev && prev.title) || row.title,
        author: selection.author || (prev && prev.author) || row.author,
        sdPath: row.sdPath,
        normFilename: extractFilenameMeta(row.sdPath).normFilename,
        documentHash: row.documentHash || (prev && prev.documentHash) || '',
        trackingMode: selection.trackingMode || (prev && prev.trackingMode) || 'percentage',
        pageCount: selection.pages || (useCustomPgs ? customPgs : 0),
        ...(useCustomPgs ? { manualPageCount: true } : {}),
        status: selection.status || (prev && prev.status) || 'currently-reading',
        coverUrl: isChanging ? (selection.coverUrl || '') : (selection.coverUrl || (prev && prev.coverUrl) || ''),
        lastSyncedPercent: selection.percent ?? null,
        lastSyncedAt: null
      };
      if (mapData.customPages && mapData.customPages[row.sdPath]) {
        delete mapData.customPages[row.sdPath];
      }
      unignoreBookInMap(mapData, row);
      try {
        await saveMapData();
      } catch (err) {
        setSyncProgress(35, errMsg(err), 'err', isChanging ? 'Switch failed' : 'Link failed');
        throw err;
      }
      stagedBooks.delete(row.sdPath);
      delete searchQueryByKey[row.key];
      delete includeAudioByKey[row.key];
      delete searchResultsByKey[row.key];
      activeLinkKey = null;
      const linkedCls = classifyBookRow({ mapping: mapData.books[row.sdPath] });
      sectionOpenState[linkedCls] = true;
      flashKey = row.key;
      renderBooks({ scrollToKey: row.key, scrollBlock: 'center', forceScroll: true });
      renderSdBrowser();
      renderIgnoredBooks();
      if (isChanging) {
        setSyncProgress(100, `100% — Switched "${row.title}" to edition ${selection.bookId}`, 'done', 'Edition updated');
        setBanner(`Switched "${row.title}" to edition ${selection.bookId} — click Pull or Sync Now to refresh.`, 'ok');
      } else {
        setSyncProgress(100, `100% — Linked "${row.title}" to StoryGraph`, 'done', 'Linked');
        setBanner(`Linked "${row.title}" to StoryGraph (${selection.bookId}).`, 'ok');
      }
    }

    async function fetchAndResolveBookPage(mapping, updateMappingBookId = false) {
      const bookUrl = `${BASE_URL}/books/${enc(mapping.bookId)}`;
      const html = await fetchStoryGraphHtml(bookUrl);
      let pageInfo = parseStoryGraphBookPage(html, mapping.bookId);
      if (pageInfo.status === 'none' && pageInfo.otherEditionId) {
        const otherHtml = await fetchStoryGraphHtml(`${BASE_URL}/books/${enc(pageInfo.otherEditionId)}`);
        const otherInfo = parseStoryGraphBookPage(otherHtml, pageInfo.otherEditionId);
        if (otherInfo.status !== 'none') {
          pageInfo = otherInfo;
          if (updateMappingBookId) {
            mapping.bookId = otherInfo.bookId;
            invalidateBookCleanupCache(mapping);
          }
        }
      }
      return { pageInfo, bookUrl };
    }

    async function syncBookCore(row, opts = {}) {
      const mapping = row.mapping;
      if (!mapping || !mapping.bookId) return { outcome: 'skipped', summary: 'Unlinked' };
      const unsyncedAtStart = getUnsyncedJournalDays(historyData, row);
      for (const d of unsyncedAtStart) {
        if (
          d.endPercent !== null &&
          d.endPercent !== undefined &&
          (row.devicePercent === null || row.devicePercent === undefined || d.endPercent > row.devicePercent)
        ) {
          row.devicePercent = d.endPercent;
        }
      }
      if (row.devicePercent === null) {
        return { outcome: 'skipped', summary: 'No device reading event' };
      }

      const confirmRegression = async (singleMsg, batchDetail) => {
        if (typeof opts.confirmOverwrite === 'function') {
          return Boolean(await opts.confirmOverwrite(batchDetail));
        }
        return confirmAction(singleMsg);
      };

      if (row.devicePercent === 0) {
        const okZero = await confirmRegression(
          `Device progress for "${row.title}" is 0%. Sync 0% to StoryGraph?`,
          `"${row.title}" is at 0%`
        );
        if (!okZero) return { outcome: 'skipped', summary: 'Cancelled' };
      } else if (
        mapping.lastSyncedPercent !== null &&
        mapping.lastSyncedPercent !== undefined &&
        row.devicePercent < mapping.lastSyncedPercent
      ) {
        const okReg = await confirmRegression(
          `Device progress (${row.devicePercent}%) is lower than last synced (${mapping.lastSyncedPercent}%). Overwrite StoryGraph?`,
          `"${row.title}" is at ${row.devicePercent}% vs last synced ${mapping.lastSyncedPercent}%`
        );
        if (!okReg) return { outcome: 'skipped', summary: 'Cancelled' };
      }

      if (opts.onStage) opts.onStage('fetching');
      let { pageInfo, bookUrl } = await fetchAndResolveBookPage(mapping, true);

      if (!pageInfo.csrf) {
        throw new Error('Could not find fresh CSRF token on book page.');
      }

      if (pageInfo.status === 'read') {
        if (row.devicePercent === 100) {
          if (unsyncedAtStart.length > 0) {
            let histMarked = false;
            for (const d of unsyncedAtStart) {
              if (markHistoryDaySynced(historyData, row, d.date)) histMarked = true;
            }
            if (histMarked) {
              try {
                await saveHistoryData();
              } catch (_) {}
            }
          }
          mapping.status = 'read';
          if (pageInfo.coverUrl) mapping.coverUrl = pageInfo.coverUrl;
          mapping.lastSyncedPercent = 100;
          mapping.lastSyncedAt = new Date().toISOString();
          invalidateBookCleanupCache(mapping);
          await saveMapData();
          if (opts.onStage) opts.onStage('syncing-dates');
          const dateRes = await syncBookDates(row, pageInfo, bookUrl);
          if (applyDateSyncToMapping(mapping, dateRes)) {
            await saveMapData();
          }
          renderBooks();
          const dateNote = dateRes.updated ? ' (dates updated)' : '';
          return {
            outcome: 'synced',
            summary: `"${row.title}" is already marked Read on StoryGraph${dateNote}.`
          };
        }
        if (opts.batchMode || row.devicePercent <= 0) {
          return {
            outcome: 'skipped',
            summary: `Skipped "${row.title}" (already Read on StoryGraph)`
          };
        }
        const okReread = await confirmAction(
          `"${row.title}" is already marked Read on StoryGraph. Start a reread at ${row.devicePercent}%?`
        );
        if (!okReread) {
          return { outcome: 'skipped', summary: 'Cancelled reread' };
        }
      }

      if (
        pageInfo.lastReachedPercent !== null &&
        row.devicePercent < pageInfo.lastReachedPercent
      ) {
        const okRemote = await confirmRegression(
          `StoryGraph currently shows ${pageInfo.lastReachedPercent}%, which is higher than device ${row.devicePercent}%. Sync anyway?`,
          `"${row.title}" is at ${row.devicePercent}% vs StoryGraph ${pageInfo.lastReachedPercent}%`
        );
        if (!okRemote) {
          return { outcome: 'skipped', summary: 'Cancelled' };
        }
      }

      if (opts.onStage) opts.onStage('posting');
      await sleepMs(150);
      const activeBookUrl = `${BASE_URL}/books/${enc(pageInfo.bookId)}`;
      let currentStatus = pageInfo.status;

      const computeProgressTarget = (info) => {
        const useP = info.progressType === 'pages' && info.bookNumOfPages > 0;
        const val = useP
          ? Math.max(0, Math.min(info.bookNumOfPages, Math.round((row.devicePercent / 100) * info.bookNumOfPages)))
          : row.devicePercent;
        return { usePages: useP, progressValue: val };
      };

      let { usePages, progressValue } = computeProgressTarget(pageInfo);
      let didPriorPost = false;

      const todayIso = localIsoDateFromTs(Math.floor(Date.now() / 1000));
      const unsyncedJournalDays = getUnsyncedJournalSessions(historyData, row);
      const hasGenuineHundredSession = unsyncedJournalDays.some(
        (s) =>
          s.recordType === 'reading_session' &&
          (s.durationSeconds || 0) > 0 &&
          s.endPercent !== null &&
          s.endPercent >= 100
      );
      const isMultiDayHistory =
        unsyncedJournalDays.length > 1 ||
        hasGenuineHundredSession ||
        (unsyncedJournalDays.length > 0 &&
          unsyncedJournalDays.some(
            (d) =>
              d.date !== todayIso &&
              (d.recordType === 'reading_session' || (d.legacySessionCount || 0) > 0 || (d.durationSeconds || 0) > 0)
          )) ||
        (unsyncedJournalDays.length > 0 &&
          includeJournalNotes &&
          unsyncedJournalDays.some((d) => d.recordType === 'reading_session' || (d.durationSeconds || 0) > 0));
      const hasSub100JournalDays =
        isMultiDayHistory &&
        (hasGenuineHundredSession ||
          unsyncedJournalDays.some(
            (d) =>
              (d.endPercent !== null && d.endPercent > 0 && d.endPercent < 100) ||
              (d.recordType === 'reading_session' && (d.durationSeconds || 0) > 0)
          ));

      const postStatusRead = async () => {
        if (didPriorPost) await sleepMs(150);
        if (opts.onStage) opts.onStage('marking-read');
        const readUrl = `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=read`;
        try {
          await postStoryGraphForm(
            readUrl,
            `authenticity_token=${enc(pageInfo.csrf)}`,
            activeBookUrl,
            pageInfo.csrf
          );
          currentStatus = 'read';
          didPriorPost = true;
        } catch (err) {
          if (isRelay502Error(err)) {
            const recheck = await recheckBookPageAfter502(activeBookUrl, pageInfo.bookId);
            if (recheck.status === 'read') {
              pageInfo = recheck;
              currentStatus = 'read';
              didPriorPost = true;
              return;
            }
          }
          throw new Error('Mark Read failed: ' + (err && err.message ? err.message : err));
        }
      };

      if (row.devicePercent === 100 && !hasSub100JournalDays) {
        if (currentStatus !== 'read') {
          await postStatusRead();
        }
        if (unsyncedJournalDays.length > 0) {
          let histMarked = false;
          for (const d of unsyncedJournalDays) {
            if (markHistoryDaySynced(historyData, row, d.sessionId || d.date)) histMarked = true;
          }
          if (histMarked) {
            try {
              await saveHistoryData();
            } catch (_) {}
          }
        }
      } else {
        if (currentStatus !== 'currently-reading' && currentStatus !== 'rereading') {
          const tryPostStatus = async (statusSlug) => {
            const statusUrl = `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=${statusSlug}`;
            try {
              await postStoryGraphForm(
                statusUrl,
                `authenticity_token=${enc(pageInfo.csrf)}`,
                activeBookUrl,
                pageInfo.csrf
              );
              currentStatus = statusSlug;
              didPriorPost = true;
            } catch (err) {
              if (isRelay502Error(err)) {
                const recheck = await recheckBookPageAfter502(activeBookUrl, pageInfo.bookId);
                if (recheck.status === 'currently-reading' || recheck.status === 'rereading') {
                  pageInfo = recheck;
                  currentStatus = recheck.status;
                  ({ usePages, progressValue } = computeProgressTarget(pageInfo));
                  didPriorPost = true;
                  return;
                }
                throw new Error('Status update failed: ' + (err && err.message ? err.message : err));
              }
              throw err;
            }
          };

          try {
            await tryPostStatus('currently-reading');
          } catch (err) {
            if (errMsg(err).includes('422')) {
              await tryPostStatus('rereading');
            } else {
              throw err;
            }
          }
          if (!pageInfo.csrf) {
            throw new Error('Could not find fresh CSRF token on book page.');
          }
        }

        let progressHandledByJournal = false;
        if (isMultiDayHistory) {
          pageInfo.status = currentStatus;
          const jRes = await syncBookJournalCore(
            row,
            pageInfo,
            activeBookUrl,
            row.devicePercent === 100 ? { excludeHundredPercent: true } : {}
          );
          if (jRes.posted > 0) didPriorPost = true;
          if (jRes.lastPostedPercent !== null && jRes.lastPostedPercent >= row.devicePercent) {
            progressHandledByJournal = true;
            if (jRes.lastPostedPercent > row.devicePercent) {
              row.devicePercent = jRes.lastPostedPercent;
            }
          }
        }

        const alreadyAtTarget = didBookReachProgressTarget(pageInfo, {
          usePages,
          progressValue,
          devicePercent: row.devicePercent
        });
        if (row.devicePercent < 100 && !progressHandledByJournal && !alreadyAtTarget) {
          if (didPriorPost) await sleepMs(150);
          const body = buildProgressFormBody({
            bookId: pageInfo.bookId,
            csrf: pageInfo.csrf,
            progressValue,
            progressType: usePages ? 'pages' : 'percentage',
            bookNumOfPages: pageInfo.bookNumOfPages
          });
          try {
            await postStoryGraphForm(`${BASE_URL}/update-progress`, body, activeBookUrl, pageInfo.csrf);
            didPriorPost = true;
          } catch (err) {
            if (isRelay502Error(err)) {
              const recheck = await recheckBookPageAfter502(activeBookUrl, pageInfo.bookId);
              if (didBookReachProgressTarget(recheck, { usePages, progressValue, devicePercent: row.devicePercent })) {
                pageInfo = recheck;
                if (recheck.status === 'read') currentStatus = 'read';
                didPriorPost = true;
              } else {
                throw new Error('Progress update failed: ' + (err && err.message ? err.message : err));
              }
            } else {
              throw err;
            }
          }
        }

        if (!isMultiDayHistory && todayIso) {
          const tDays = getBookHistoryDays(historyData, row).filter(
            (d) => d.date === todayIso && !d.syncedToJournal && d.endPercent === row.devicePercent
          );
          if (tDays.length > 0 && markHistoryDaySynced(historyData, row, todayIso)) {
            try {
              await saveHistoryData();
            } catch (_) {}
          }
        }

        if (row.devicePercent === 100 && currentStatus !== 'read') {
          await postStatusRead();
        }
      }

      mapping.trackingMode = usePages ? 'pages' : 'percentage';
      if (!mapping.manualPageCount) {
        mapping.pageCount = pageInfo.bookNumOfPages || mapping.pageCount || 0;
      }
      mapping.status = currentStatus;
      if (pageInfo.coverUrl) mapping.coverUrl = pageInfo.coverUrl;
      mapping.lastSyncedPercent = row.devicePercent;
      mapping.lastSyncedAt = new Date().toISOString();
      invalidateBookCleanupCache(mapping);
      await saveMapData();

      if (opts.onStage) opts.onStage('syncing-dates');
      if (currentStatus === 'read' && pageInfo.status !== 'read') {
        pageInfo.readInstanceId = null;
      } else if (
        (currentStatus === 'currently-reading' || currentStatus === 'rereading') &&
        pageInfo.status !== currentStatus
      ) {
        pageInfo.startJournalEntryId = null;
      }
      pageInfo.status = currentStatus;
      const dateRes = await syncBookDates(row, pageInfo, activeBookUrl);
      if (applyDateSyncToMapping(mapping, dateRes)) {
        await saveMapData();
      }
      renderBooks();

      const unitNote = usePages ? ` (${progressValue}/${pageInfo.bookNumOfPages} pp)` : '';
      const statusNote = currentStatus === 'read' ? ' — Marked Read!' : '';
      const dateNote = dateRes.updated ? ' (dates synced)' : '';
      return {
        outcome: 'synced',
        summary: `Synced "${row.title}" → ${row.devicePercent}%${unitNote}${statusNote}${dateNote}`
      };
    }

    async function syncBook(row) {
      if (!row.mapping || !row.mapping.bookId) return;
      if (row.devicePercent === null) {
        setBanner('No device reading event recorded yet for this book.', 'err');
        return;
      }
      await runExclusive(`Syncing "${row.title}"...`, async () => {
        try {
          const res = await syncBookCore(row, {
            onStage(stage) {
              if (stage === 'fetching') {
                setSyncProgress(10, `Loading "${row.title}" from StoryGraph...`);
              } else if (stage === 'posting') {
                setSyncProgress(60, `Updating "${row.title}" to ${row.devicePercent}%...`);
              } else if (stage === 'marking-read') {
                setSyncProgress(82, `Marking "${row.title}" as Read...`);
              } else if (stage === 'syncing-dates') {
                setSyncProgress(92, `Syncing dates for "${row.title}"...`);
              }
            }
          });
          if (res.outcome === 'synced') {
            if (autoCompact && outboxBytes > 1) {
              try {
                const dr = await drainOutboxIfSafe();
                if (dr.drained) renderHeaderStats(cachedBookRows || buildBookRows());
              } catch (_) {}
            }
            setSyncProgress(
              100,
              res.summary,
              'done',
              undefined,
              row.mapping.status === 'read' ? { rateBookId: row.mapping.bookId } : null
            );
            setBanner(res.summary, 'ok');
          } else {
            hideSyncProgress();
            setBanner(res.summary, 'muted');
          }
      } catch (err) {
          failSyncProgress(err);
          throw err;
        }
      });
    }

    async function syncAllPending() {
      const pending = getPendingSyncRows(buildBookRows());
      if (pending.length === 0) {
        setBanner('All linked books are already up to date.', 'muted');
        return;
      }

      const total = pending.length;
      await runExclusive(`Starting Sync All (${total} book(s))...`, async () => {
        beginBatchCancelScope();
        try {
          let synced = 0;
          let skipped = 0;
          let failed = 0;
          let cancelled = false;
          let lastError = '';
          let batchOverwriteDecision = overwriteLowerInBatch ? 'overwrite' : null;

          const confirmOverwrite = async (detail) => {
            if (batchOverwriteDecision === 'overwrite') return true;
            if (batchOverwriteDecision === 'skip') return false;
            const ok = await confirmAction(
              `${detail}. Click OK to overwrite this and any other lower/0% books in this Sync All batch, or Cancel to skip all lower/0% books.`
            );
            batchOverwriteDecision = ok ? 'overwrite' : 'skip';
            return ok;
          };

          setSyncProgress(0, `Starting Sync All (0/${total})...`);

          for (let i = 0; i < total; i++) {
            if (syncProgState.cancelRequested) {
              cancelled = true;
              break;
            }
            const row = pending[i];
            if (i > 0) {
              await new Promise((r) => setTimeout(r, 400));
              if (syncProgState.cancelRequested) {
                cancelled = true;
                break;
              }
            }
            setBanner(`Syncing ${i + 1}/${total}: "${row.title}"...`, 'muted');
            try {
              const res = await syncBookCore(row, {
                batchMode: true,
                confirmOverwrite,
                onStage(stage) {
                  if (stage === 'fetching') {
                    const pct = Math.round(((i + 0.15) / total) * 100);
                    setSyncProgress(pct, `Syncing ${i + 1} of ${total} (${pct}%) — "${row.title}" (loading page...)`);
                  } else if (stage === 'posting') {
                    const pct = Math.round(((i + 0.65) / total) * 100);
                    setSyncProgress(pct, `Syncing ${i + 1} of ${total} (${pct}%) — "${row.title}" (saving ${row.devicePercent}%...)`);
                  } else if (stage === 'marking-read') {
                    const pct = Math.round(((i + 0.82) / total) * 100);
                    setSyncProgress(pct, `Syncing ${i + 1} of ${total} (${pct}%) — "${row.title}" (marking Read...)`);
                  } else if (stage === 'syncing-dates') {
                    const pct = Math.round(((i + 0.92) / total) * 100);
                    setSyncProgress(pct, `Syncing ${i + 1} of ${total} (${pct}%) — "${row.title}" (syncing dates...)`);
                  }
                }
              });
              if (res.outcome === 'synced') synced++;
              else skipped++;
              const donePct = Math.round(((i + 1) / total) * 100);
              setSyncProgress(
                donePct,
                `${res.outcome === 'synced' ? 'Synced' : 'Skipped'} ${i + 1} of ${total} (${donePct}%) — "${row.title}"`
              );
            } catch (err) {
              failed++;
              lastError = errMsg(err);
              const lower = lastError.toLowerCase();
              if (lower.includes('expired') || lower.includes('cloudflare') || lower.includes('blocked')) {
                break;
              }
            }
          }

          let compactedNote = '';
          if (!cancelled && autoCompact && synced > 0 && failed === 0) {
            setSyncProgress(98, 'Saving reading history & compacting events.jsonl...');
            const preHist = mergeEventsIntoHistory(historyData, outboxRaw);
            if (preHist.changed) {
              historyData = preHist.history;
              await saveHistoryData();
            }
            await writePluginText(
              EVENTS_FILE,
              compactEventsJsonl(outboxRaw, historyData, { mapData, drainArchived: true })
            );
            await loadLocalState();
            renderAll();
            compactedNote = `, compacted outbox (${outboxBytes}/${OUTBOX_LIMIT_BYTES} B)`;
          }

          if (cancelled) {
            const donePct = Math.round(((synced + skipped) / total) * 100);
            const skipPart = skipped ? `, ${skipped} skipped` : '';
            const failPart = failed ? `, ${failed} failed` : '';
            setSyncProgress(
              donePct,
              `Cancelled after ${synced + skipped}/${total}: ${synced} synced${skipPart}${failPart}`,
              'cancelled',
              'Cancelled'
            );
            setBanner(
              `Sync All cancelled (${synced} synced${skipPart}${failPart}).`,
              failed > 0 ? 'err' : 'muted'
            );
          } else if (failed > 0) {
            const failPct = Math.min(99, Math.round(((synced + skipped) / total) * 100));
            setSyncProgress(
              failPct,
              `Sync All stopped: ${synced} synced, ${skipped} skipped, ${failed} failed`,
              'err'
            );
            setBanner(
              `Sync All finished: ${synced} synced, ${skipped} skipped, ${failed} failed (${lastError}).`,
              'err'
            );
          } else if (synced === 0) {
            setSyncProgress(100, `100% — Sync All finished: ${skipped} skipped`);
            setBanner(`Sync All finished: ${skipped} skipped.`, 'muted');
          } else {
            const skipPart = skipped ? `, ${skipped} skipped` : '';
            setSyncProgress(100, `100% — Sync All complete: ${synced} synced${skipPart}${compactedNote}`);
            setBanner(`Sync All complete: ${synced} synced${skipPart}${compactedNote}.`, 'ok');
          }
        } finally {
          endBatchCancelScope();
        }
      });
    }

    async function syncAllDates() {
      const candidates = getDateSyncCandidateRows(buildBookRows());
      if (candidates.length === 0) {
        setBanner('All linked book dates are already synced.', 'muted');
        return;
      }

      const total = candidates.length;
      await runExclusive(`Starting Sync Dates (${total} book(s))...`, async () => {
        beginBatchCancelScope();
        try {
          let updated = 0;
          let matched = 0;
          let failed = 0;
          let cancelled = false;
          let lastError = '';

          setSyncProgress(0, `Syncing Dates (0/${total})...`);

          for (let i = 0; i < total; i++) {
            if (syncProgState.cancelRequested) {
              cancelled = true;
              break;
            }
            const row = candidates[i];
            const mapping = row.mapping;
            if (!mapping || !mapping.bookId) continue;
            if (i > 0) {
              await sleepMs(400);
              if (syncProgState.cancelRequested) {
                cancelled = true;
                break;
              }
            }
            setBanner(`Syncing dates ${i + 1}/${total}: "${row.title}"...`, 'muted');
            try {
              const loadingPct = Math.round(((i + 0.2) / total) * 100);
              setSyncProgress(loadingPct, `Syncing dates ${i + 1} of ${total} (${loadingPct}%) — "${row.title}" (loading page...)`);
              const bookUrl = `${BASE_URL}/books/${enc(mapping.bookId)}`;
              const html = await fetchStoryGraphHtml(bookUrl);
              let pageInfo = parseStoryGraphBookPage(html, mapping.bookId);
              if (!pageInfo.csrf) {
                throw new Error('Could not find fresh CSRF token on book page.');
              }
              const postingPct = Math.round(((i + 0.7) / total) * 100);
              setSyncProgress(postingPct, `Syncing dates ${i + 1} of ${total} (${postingPct}%) — "${row.title}" (updating dates...)`);
              const dateRes = await syncBookDates(row, pageInfo, bookUrl);
              if (dateRes.updated) updated++;
              else matched++;
              let mapDirty = applyDateSyncToMapping(mapping, dateRes);
              if (pageInfo.coverUrl && pageInfo.coverUrl !== mapping.coverUrl) {
                mapping.coverUrl = pageInfo.coverUrl;
                mapDirty = true;
              }
              if (mapDirty) {
                await saveMapData();
              }
              const donePct = Math.round(((i + 1) / total) * 100);
              setSyncProgress(
                donePct,
                `${dateRes.updated ? 'Updated dates' : 'Matched'} ${i + 1} of ${total} (${donePct}%) — "${row.title}"`
              );
            } catch (err) {
              failed++;
              lastError = errMsg(err);
              const lower = lastError.toLowerCase();
              if (lower.includes('expired') || lower.includes('cloudflare') || lower.includes('blocked')) {
                break;
              }
            }
          }

          renderBooks();

          if (cancelled) {
            const donePct = Math.round(((updated + matched) / total) * 100);
            const failPart = failed ? `, ${failed} failed` : '';
            setSyncProgress(
              donePct,
              `Cancelled after ${updated + matched}/${total}: ${updated} updated, ${matched} already matched${failPart}`,
              'cancelled',
              'Cancelled'
            );
            setBanner(
              `Date sync cancelled (${updated} updated, ${matched} already matched${failPart}).`,
              failed > 0 ? 'err' : 'muted'
            );
          } else if (failed > 0) {
            const failPct = Math.min(99, Math.round(((updated + matched) / total) * 100));
            setSyncProgress(
              failPct,
              `Date sync stopped: ${updated} updated, ${matched} already matched, ${failed} failed`,
              'err'
            );
            setBanner(
              `Date sync finished: ${updated} updated, ${matched} already matched, ${failed} failed (${lastError}).`,
              'err'
            );
          } else {
            setSyncProgress(100, `100% — Date sync complete: ${updated} updated, ${matched} already matched`);
            setBanner(`Date sync complete: ${updated} updated, ${matched} already matched.`, updated > 0 ? 'ok' : 'muted');
          }
        } finally {
          endBatchCancelScope();
        }
      });
    }

    async function cleanAllJournals() {
      const linkedRows = buildBookRows().filter((r) => r && r.mapping && r.mapping.bookId);
      if (linkedRows.length === 0) {
        setBanner('Link at least one book to StoryGraph first.', 'muted');
        return;
      }

      const pacingMs =
        typeof globalThis.__SG_CLEAN_PACING_MS === 'number'
          ? globalThis.__SG_CLEAN_PACING_MS
          : CLEAN_JOURNALS_PACING_MS;
      const total = linkedRows.length;
      await runExclusive(`Scanning & cleaning journals (${total} book(s))...`, async () => {
        beginBatchCancelScope();
        try {
          let skipped = 0;
          let verifiedClean = 0;
          let booksModified = 0;
          let totalDeleted = 0;
          let totalUpdated = 0;
          let failed = 0;
          let cancelled = false;
          let lastError = '';
          let fetchedCount = 0;
          let mapDirty = false;

          setSyncProgress(0, `Cleaning Journals (0/${total})...`);

          for (let i = 0; i < total; i++) {
            if (syncProgState.cancelRequested) {
              cancelled = true;
              break;
            }
            const row = linkedRows[i];
            if (shouldSkipJournalCleanup(row, historyData)) {
              skipped++;
              const donePct = Math.round(((i + 1) / total) * 100);
              setSyncProgress(donePct, `Skipped (cached clean) ${i + 1} of ${total} (${donePct}%) — "${row.title}"`);
              continue;
            }
            if (fetchedCount > 0 && pacingMs > 0) {
              await sleepMs(pacingMs);
              if (syncProgState.cancelRequested) {
                cancelled = true;
                break;
              }
            }
            fetchedCount++;
            const pct = Math.round(((i + 0.3) / total) * 100);
            setSyncProgress(pct, `Scanning journal ${i + 1} of ${total} (${pct}%) — "${row.title}"...`);
            setBanner(`Scanning journal ${i + 1}/${total}: "${row.title}"...`, 'muted');
            try {
              const res = await cleanBookJournalCore(row);
              if (res.deleted > 0 || res.updated > 0) {
                booksModified++;
                totalDeleted += res.deleted;
                totalUpdated += res.updated;
              } else {
                verifiedClean++;
              }
              stampBookCleanupVerified(row.mapping, historyData, row);
              mapDirty = true;
              const donePct = Math.round(((i + 1) / total) * 100);
              const actLabel =
                res.deleted > 0 || res.updated > 0
                  ? `Cleaned (${res.deleted} deleted${res.updated ? ', ' + res.updated + ' repaired' : ''})`
                  : 'Verified clean';
              setSyncProgress(donePct, `${actLabel} ${i + 1} of ${total} (${donePct}%) — "${row.title}"`);
            } catch (err) {
              failed++;
              lastError = errMsg(err);
              const lower = lastError.toLowerCase();
              if (
                lower.includes('expired') ||
                lower.includes('cloudflare') ||
                lower.includes('blocked') ||
                lower.includes('http 401') ||
                lower.includes('http 403')
              ) {
                break;
              }
            }
          }

          if (mapDirty) {
            try {
              await saveMapData();
            } catch (_) {}
          }

          const skipPart = skipped > 0 ? `, ${skipped} skipped` : '';
          if (cancelled) {
            const processed = skipped + verifiedClean + booksModified;
            const donePct = Math.round((processed / total) * 100);
            const failPart = failed ? `, ${failed} failed` : '';
            setSyncProgress(
              donePct,
              `Cancelled after ${processed}/${total}: ${booksModified} modified, ${verifiedClean} verified clean${skipPart}${failPart}`,
              'cancelled',
              'Cancelled'
            );
            setBanner(
              `Journal cleanup cancelled (${booksModified} modified, ${verifiedClean} verified clean${skipPart}${failPart}).`,
              failed > 0 ? 'err' : 'muted'
            );
          } else if (failed > 0) {
            const failPct = Math.min(99, Math.round(((skipped + verifiedClean + booksModified) / total) * 100));
            setSyncProgress(
              failPct,
              `Journal cleanup finished: ${booksModified} modified, ${verifiedClean} verified clean${skipPart}, ${failed} failed`,
              'err'
            );
            setBanner(
              `Journal cleanup finished: ${totalDeleted} deleted, ${totalUpdated} repaired across ${booksModified} modified, ${verifiedClean} verified clean${skipPart}, ${failed} failed (${lastError}).`,
              'err'
            );
          } else if (totalDeleted === 0 && totalUpdated === 0) {
            const summary =
              skipped > 0
                ? `All ${total} linked book journal(s) are clean (${verifiedClean} verified clean, ${skipped} skipped).`
                : `All ${total} linked book journal(s) are already clean (${verifiedClean} verified clean).`;
            setSyncProgress(100, `100% — ${summary}`);
            setBanner(summary, 'muted');
          } else {
            const repairNote = totalUpdated > 0 ? `, ${totalUpdated} Finished page credit(s) repaired` : '';
            const cleanPart = verifiedClean > 0 ? `, ${verifiedClean} verified clean` : '';
            const msg = `Journal cleanup complete: ${totalDeleted} redundant/0% entry(s) deleted${repairNote} across ${booksModified} book(s)${cleanPart}${skipPart}.`;
            setSyncProgress(100, `100% — ${msg}`);
            setBanner(msg, 'ok');
          }
        } finally {
          endBatchCancelScope();
        }
      });
    }

    async function cleanBookJournalAction(row) {
      if (!row || !row.mapping || !row.mapping.bookId) return;
      await runExclusive(`Scanning journal for "${row.title}"...`, async () => {
        try {
          setSyncProgress(30, `Scanning journal for "${row.title}"...`);
          const res = await cleanBookJournalCore(row);
          stampBookCleanupVerified(row.mapping, historyData, row);
          await saveMapData();
          renderBooks();
          const msg =
            res.deleted > 0 || res.updated > 0
              ? `Cleaned "${row.title}" journal: ${res.deleted} deleted${res.updated ? ', ' + res.updated + ' repaired' : ''}.`
              : `"${row.title}" journal is already clean.`;
          setSyncProgress(100, msg);
          setBanner(msg, res.deleted > 0 || res.updated > 0 ? 'ok' : 'muted');
      } catch (err) {
          failSyncProgress(err);
          throw err;
        }
      });
    }

    async function markBookRead(row) {
      const mapping = row.mapping;
      if (!mapping || !mapping.bookId) return;
      const skipConfirm = overwriteLowerInBatch || /^\/read\//i.test(String(row.sdPath || ''));
      if (!skipConfirm) {
        const ok = await confirmAction(`Mark "${row.title}" as Read (100%) on StoryGraph?`);
        if (!ok) return;
      }

      await runExclusive(`Marking "${row.title}" as Read...`, async () => {
        try {
          setSyncProgress(20, `Loading "${row.title}" from StoryGraph...`);
          let { pageInfo, bookUrl } = await fetchAndResolveBookPage(mapping, true);
          if (!pageInfo.csrf) throw new Error('Could not find fresh CSRF token on book page.');

          if (pageInfo.status !== 'read') {
            setSyncProgress(65, `Marking "${row.title}" as Read...`);
            await sleepMs(150);
            const readUrl = `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=read`;
            try {
              await postStoryGraphForm(
                readUrl,
                `authenticity_token=${enc(pageInfo.csrf)}`,
                bookUrl,
                pageInfo.csrf
              );
            } catch (err) {
              if (isRelay502Error(err)) {
                const recheck = await recheckBookPageAfter502(bookUrl, pageInfo.bookId);
                if (recheck.status !== 'read') {
                  throw new Error('Mark Read failed: ' + (err && err.message ? err.message : err));
                }
                pageInfo = recheck;
              } else {
                throw err;
              }
            }
          }

          mapping.status = 'read';
          if (pageInfo.coverUrl) mapping.coverUrl = pageInfo.coverUrl;
          mapping.lastSyncedPercent = 100;
          mapping.lastSyncedAt = new Date().toISOString();
          invalidateBookCleanupCache(mapping);
          await saveMapData();

          setSyncProgress(88, `Syncing dates for "${row.title}"...`);
          if (pageInfo.status !== 'read') {
            pageInfo.readInstanceId = null;
          }
          pageInfo.status = 'read';
          const dateRes = await syncBookDates(row, pageInfo, bookUrl);
          if (applyDateSyncToMapping(mapping, dateRes)) {
            await saveMapData();
          }

          if (outboxBooks.has(row.sdPath) && (outboxBooks.get(row.sdPath).percent ?? 0) < 100) {
            await writePluginText(EVENTS_FILE, removeBookFromEventsJsonl(outboxRaw, row.sdPath));
            await loadLocalState();
            renderAll();
          } else if (autoCompact && outboxBytes > 1) {
            try {
              await drainOutboxIfSafe();
            } catch (_) {}
            renderBooks();
          } else {
            renderBooks();
          }
          const dateNote = dateRes.updated ? ' (dates synced)' : '';
          setSyncProgress(
            100,
            `Marked "${row.title}" as Read on StoryGraph${dateNote}.`,
            'done',
            undefined,
            { rateBookId: mapping.bookId }
          );
          setBanner(`Marked "${row.title}" as Read on StoryGraph${dateNote}.`, 'ok');
      } catch (err) {
          failSyncProgress(err);
          throw err;
        }
      });
    }

    async function setBookShelfStatus(row, targetStatus) {
      const mapping = row && row.mapping;
      if (!mapping || !mapping.bookId) return;
      const folderHint = getSdFolderStatusHint(row.sdPath);
      const skipConfirm =
        targetStatus === 'currently-reading' ||
        (folderHint && folderHint === targetStatus);
      const confirmMessages = {
        paused: `Mark "${row.title}" as Paused on StoryGraph?`,
        'did-not-finish': `Mark "${row.title}" as Did Not Finish (DNF) on StoryGraph?`,
        'to-read': `Move "${row.title}" to To Be Read on StoryGraph?`,
        rereading: `Start a reread of "${row.title}" on StoryGraph?`
      };
      if (!skipConfirm && confirmMessages[targetStatus]) {
        const ok = await confirmAction(confirmMessages[targetStatus]);
        if (!ok) return;
      }

      const startLabel =
        targetStatus === 'paused'
          ? `Pausing "${row.title}"...`
          : targetStatus === 'did-not-finish'
            ? `Marking DNF for "${row.title}"...`
            : targetStatus === 'to-read'
              ? `Moving "${row.title}" to To Be Read...`
              : targetStatus === 'rereading'
                ? `Starting reread for "${row.title}"...`
                : `Resuming "${row.title}"...`;

      await runExclusive(startLabel, async () => {
        try {
          setSyncProgress(20, `Loading "${row.title}" from StoryGraph...`);
          let { pageInfo } = await fetchAndResolveBookPage(mapping, true);
          if (!pageInfo.csrf) throw new Error('Could not find fresh CSRF token on book page.');
          const activeBookUrl = `${BASE_URL}/books/${enc(pageInfo.bookId)}`;

          let appliedStatus = targetStatus;
          if (pageInfo.status !== targetStatus) {
            setSyncProgress(65, startLabel);
            await sleepMs(150);
            const postStatus = async (slug) => {
              const statusUrl = `${BASE_URL}/update-status.js?book_id=${enc(pageInfo.bookId)}&status=${enc(slug)}`;
              try {
                await postStoryGraphForm(
                  statusUrl,
                  `authenticity_token=${enc(pageInfo.csrf)}`,
                  activeBookUrl,
                  pageInfo.csrf
                );
                appliedStatus = slug;
              } catch (err) {
                if (isRelay502Error(err)) {
                  const recheck = await recheckBookPageAfter502(activeBookUrl, pageInfo.bookId);
                  if (recheck.status === slug || (targetStatus === 'currently-reading' && recheck.status === 'rereading')) {
                    pageInfo = recheck;
                    appliedStatus = recheck.status;
                    return;
                  }
                }
                throw err;
              }
            };
            try {
              await postStatus(targetStatus);
            } catch (err) {
              if (targetStatus === 'currently-reading' && errMsg(err).includes('422')) {
                await postStatus('rereading');
              } else {
                throw err;
              }
            }
          }

          mapping.status = appliedStatus;
          if (pageInfo.coverUrl) mapping.coverUrl = pageInfo.coverUrl;
          mapping.lastSyncedAt = new Date().toISOString();
          invalidateBookCleanupCache(mapping);
          if (targetStatus === 'rereading') {
            mapping.lastSyncedPercent = 0;
            mapping.lastSyncedStartDate = '';
            mapping.lastSyncedFinishDate = '';
            await saveMapData();
            if (outboxBooks.has(row.sdPath) && (outboxBooks.get(row.sdPath).percent ?? 0) >= 100) {
              const preHist = mergeEventsIntoHistory(historyData, outboxRaw);
              if (preHist.changed) {
                historyData = preHist.history;
                await saveHistoryData();
              }
              await writePluginText(EVENTS_FILE, removeBookFromEventsJsonl(outboxRaw, row.sdPath));
              await loadLocalState();
            }
            sectionOpenState.reading = true;
          } else {
            await saveMapData();
            if (targetStatus === 'did-not-finish') sectionOpenState.dnf = true;
            else if (targetStatus === 'to-read') sectionOpenState['to-read'] = true;
            else if (targetStatus === 'currently-reading') sectionOpenState.reading = true;
          }

          flashKey = row.key;
          renderBooks({ scrollToKey: row.key, scrollBlock: 'nearest' });
          renderSdBrowser();
          const doneMsg =
            targetStatus === 'paused'
              ? `Marked "${row.title}" as Paused on StoryGraph.`
              : targetStatus === 'did-not-finish'
                ? `Marked "${row.title}" as Did Not Finish on StoryGraph.`
                : targetStatus === 'to-read'
                  ? `Moved "${row.title}" to To Be Read on StoryGraph.`
                  : targetStatus === 'rereading'
                    ? `Started rereading "${row.title}" on StoryGraph.`
                    : `Resumed "${row.title}" on StoryGraph.`;
          setSyncProgress(100, doneMsg, 'done');
          setBanner(doneMsg, 'ok');
        } catch (err) {
          failSyncProgress(err, 20, 'Failed');
          throw err;
        }
      });
    }

    async function loadMyClippings() {
      const res = await fetch(`/download?path=${enc('/My Clippings.txt')}`, { cache: 'no-store' });
      if (res.status === 404) {
        clippingsCache = [];
        clippingsError = 'No /My Clippings.txt found on SD card.';
        return clippingsCache;
      }
      if (!res.ok) {
        throw new Error(`Read /My Clippings.txt failed: HTTP ${res.status}`);
      }
      clippingsCache = parseMyClippings(await res.text());
      clippingsError = '';
      return clippingsCache;
    }

    async function toggleSessionQuoteAction(row, sessionId, clipId) {
      if (!row || !clipId) return;
      if (clippingsCache === null) {
        await loadMyClippings();
      }
      const clip = (clippingsCache || []).find((c) => c && c.clipId === clipId);
      if (!clip) return;
      const sessions = getBookHistorySessions(historyData, row);
      const targetSid =
        sessionId ||
        quoteTargetSidByKey[row.key] ||
        (sessions.filter((s) => !s.syncedToJournal && s.syncStatus !== 'synced' && s.syncStatus !== 'skipped').slice(-1)[0] || {}).sessionId;
      const sess = sessions.find((s) => s.sessionId === targetSid);
      if (!sess) {
        setBanner('No pending reading session found to attach this quote to. Use Post instead.', 'muted');
        return;
      }
      await runExclusive('Updating session quote...', async () => {
        const curQuotes = Array.isArray(sess.quotes) ? sess.quotes.slice() : [];
        const idx = curQuotes.indexOf(clip.text);
        const added = idx === -1;
        if (added) curQuotes.push(clip.text);
        else curQuotes.splice(idx, 1);
        if (updateHistorySessionLedger(historyData, row, sess.sessionId, { quotes: curQuotes })) {
          await saveHistoryData();
        }
        if (row.mapping && invalidateBookCleanupCache(row.mapping)) {
          await saveMapData();
        }
        historyOpenByKey[row.key] = true;
        activeQuotesKey = row.key;
        renderBooks({ anchorKey: row.key });
        setBanner(
          added
            ? `Attached highlight to session for "${row.title}". Sync to post it to StoryGraph.`
            : `Removed highlight from session for "${row.title}".`,
          'ok'
        );
      });
    }

    async function postStandaloneQuoteAction(row, clipId) {
      const mapping = row && row.mapping;
      if (!mapping || !mapping.bookId || !clipId) return;
      if (clippingsCache === null) {
        await loadMyClippings();
      }
      const clip = (clippingsCache || []).find((c) => c && c.clipId === clipId);
      if (!clip) return;
      if (Array.isArray(mapping.postedClipIds) && mapping.postedClipIds.includes(clipId)) {
        const okAgain = await confirmAction('This highlight was already posted to StoryGraph. Post it again?');
        if (!okAgain) return;
      }
      await runExclusive(`Posting quote for "${row.title}"...`, async () => {
        try {
          setSyncProgress(25, `Posting quote for "${row.title}"...`, 'active', 'Posting');
          const { pageInfo } = await fetchAndResolveBookPage(mapping, false);
          if (!pageInfo.csrf) throw new Error('Could not find fresh CSRF token on book page.');
          const activeBookUrl = `${BASE_URL}/books/${enc(pageInfo.bookId)}`;
          const usePages = pageInfo.progressType === 'pages' && pageInfo.bookNumOfPages > 0;
          const basePct =
            mapping.lastSyncedPercent !== null && mapping.lastSyncedPercent !== undefined
              ? mapping.lastSyncedPercent
              : row.devicePercent ?? pageInfo.lastReachedPercent ?? 0;
          const progressValue = usePages
            ? Math.max(0, Math.min(pageInfo.bookNumOfPages, Math.round((basePct / 100) * pageInfo.bookNumOfPages)))
            : basePct;
          const dateIso = clip.date || localIsoDateFromTs(Math.floor(Date.now() / 1000));
          const note = formatSessionJournalNote({ quotes: [clip.text] }, false, deviceLabel);
          const lastPages =
            pageInfo.lastReachedPages !== null && pageInfo.lastReachedPages !== undefined
              ? pageInfo.lastReachedPages
              : pageInfo.bookNumOfPages > 0
                ? Math.round((basePct / 100) * pageInfo.bookNumOfPages)
                : 0;
          const lastPct =
            pageInfo.lastReachedPercent !== null && pageInfo.lastReachedPercent !== undefined
              ? pageInfo.lastReachedPercent
              : basePct;
          const body = buildDatedProgressFormBody({
            bookId: pageInfo.bookId,
            csrf: pageInfo.csrf,
            date: dateIso,
            progressValue,
            progressType: usePages ? 'pages' : 'percentage',
            bookNumOfPages: pageInfo.bookNumOfPages,
            lastReachedPages: lastPages,
            lastReachedPercent: lastPct,
            note,
            returnTo: activeBookUrl
          });
          setSyncProgress(70, `Posting quote for "${row.title}"...`, 'active', 'Posting');
          try {
            await postStoryGraphForm(`${BASE_URL}/update-progress-with-note`, body, activeBookUrl, pageInfo.csrf, {
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8'
            });
          } catch (err) {
            if (isRelay502Error(err)) {
              await sleepMs(150);
              const jHtml = await fetchStoryGraphHtml(`${BASE_URL}/journal?book_id=${enc(pageInfo.bookId)}`);
              const jParsed = parseStoryGraphJournalPage(jHtml);
              const quoteSnippet = String(clip.text || '').trim().slice(0, 40);
              const landed = (jParsed.entries || []).some(
                (e) => e && e.date === dateIso && quoteSnippet && String(e.note || '').includes(quoteSnippet)
              );
              if (!landed) throw err;
            } else {
              throw err;
            }
          }
          invalidateBookCleanupCache(mapping);
          if (!Array.isArray(mapping.postedClipIds)) mapping.postedClipIds = [];
          if (!mapping.postedClipIds.includes(clipId)) mapping.postedClipIds.push(clipId);
          await saveMapData();
          renderBooks({ anchorKey: row.key });
          const postedDateLabel = formatHumanDate(dateIso) || dateIso;
          const msg = `Posted highlight quote for "${row.title}" under ${postedDateLabel} in StoryGraph Reading Journal.`;
          setSyncProgress(100, msg, 'done', 'Quote posted');
          setBanner(msg, 'ok');
        } catch (err) {
          failSyncProgress(err, 25, 'Failed');
          throw err;
        }
      });
    }

    async function pullBookStatusCore(row) {
      const mapping = row && row.mapping;
      if (!mapping || !mapping.bookId) {
        return { changed: false, changes: [], pageInfo: null, status: 'none', remotePct: null };
      }
      const { pageInfo } = await fetchAndResolveBookPage(mapping, false);
      const res = applyPulledBookState(mapping, pageInfo);
      return Object.assign({ pageInfo }, res);
    }

    async function pullBookStatus(row) {
      if (!row || !row.mapping || !row.mapping.bookId) return;
      await runExclusive(`Pulling StoryGraph status for "${row.title}"...`, async () => {
        try {
          setSyncProgress(30, `Pulling status for "${row.title}" from StoryGraph...`, 'active', 'Pulling');
          const res = await pullBookStatusCore(row);
          if (res.changed) {
            await saveMapData();
            if (res.status === 'read') sectionOpenState.read = true;
            else if (res.status === 'did-not-finish') sectionOpenState.dnf = true;
            else if (res.status === 'to-read') sectionOpenState['to-read'] = true;
          }
          flashKey = row.key;
          renderBooks({ anchorKey: row.key });
          renderSdBrowser();
          const summary = res.changed
            ? `Pulled "${row.title}": ${res.changes.join(', ')}.`
            : `"${row.title}" already matches StoryGraph (${formatStatusLabel(res.status)}${res.remotePct !== null ? ', ' + res.remotePct + '%' : ''}).`;
          setSyncProgress(100, summary, 'done', res.changed ? 'Pulled' : 'Up to date');
          setBanner(summary, res.changed ? 'ok' : 'muted');
        } catch (err) {
          failSyncProgress(err, 20, 'Pull failed');
          throw err;
        }
      });
    }

    async function pullStatusesBatch(targetRows, opts = {}) {
      const list = Array.isArray(targetRows) ? targetRows : [];
      if (list.length === 0) {
        setBanner(opts.emptyMsg || 'Link at least one book to StoryGraph first.', 'muted');
        return;
      }

      const pacingMs =
        typeof globalThis.__SG_CLEAN_PACING_MS === 'number'
          ? globalThis.__SG_CLEAN_PACING_MS
          : CLEAN_JOURNALS_PACING_MS;
      const total = list.length;
      const titleLabel = opts.titleLabel || 'Pulling Status';
      const batchVerb = opts.batchVerb || 'Pulling';
      await runExclusive(`${titleLabel} (${total} book(s))...`, async () => {
        beginBatchCancelScope();
        let dirtySinceSave = 0;
        let updated = 0;
        let unchanged = 0;
        let failed = 0;
        let cancelled = false;
        let lastError = '';
        try {
          setSyncProgress(0, `${titleLabel} (0/${total})...`, 'active', batchVerb);

          for (let i = 0; i < total; i++) {
            if (syncProgState.cancelRequested) {
              cancelled = true;
              break;
            }
            const row = list[i];
            if (i > 0 && pacingMs > 0) {
              await sleepMs(pacingMs);
              if (syncProgState.cancelRequested) {
                cancelled = true;
                break;
              }
            }
            const pct = Math.round(((i + 0.3) / total) * 100);
            setSyncProgress(pct, `${batchVerb} ${i + 1} of ${total} (${pct}%) — "${row.title}"...`, 'active', batchVerb);
            setBanner(`${titleLabel} ${i + 1}/${total}: "${row.title}"...`, 'muted');
            try {
              const res = await pullBookStatusCore(row);
              if (res.changed) {
                updated++;
                dirtySinceSave++;
                if (dirtySinceSave >= 5) {
                  await saveMapData();
                  dirtySinceSave = 0;
                }
              } else {
                unchanged++;
              }
              const donePct = Math.round(((i + 1) / total) * 100);
              setSyncProgress(
                donePct,
                `${res.changed ? 'Updated' : 'Matched'} ${i + 1} of ${total} (${donePct}%) — "${row.title}"`,
                'active',
                batchVerb
              );
            } catch (err) {
              failed++;
              lastError = errMsg(err);
              const lower = lastError.toLowerCase();
              if (
                lower.includes('expired') ||
                lower.includes('cloudflare') ||
                lower.includes('blocked') ||
                lower.includes('http 401') ||
                lower.includes('http 403')
              ) {
                break;
              }
            }
          }
        } finally {
          if (dirtySinceSave > 0) {
            try {
              await saveMapData();
            } catch (_) {}
          }
          endBatchCancelScope();
        }

        renderBooks();
        renderSdBrowser();

        if (cancelled) {
          const donePct = Math.round(((updated + unchanged) / total) * 100);
          const failPart = failed ? `, ${failed} failed` : '';
          setSyncProgress(
            donePct,
            `Cancelled after ${updated + unchanged}/${total}: ${updated} updated, ${unchanged} unchanged${failPart}`,
            'cancelled',
            'Cancelled'
          );
          setBanner(
            `Pull status cancelled (${updated} updated, ${unchanged} unchanged${failPart}).`,
            failed > 0 ? 'err' : 'muted'
          );
        } else if (failed > 0) {
          const failPct = Math.min(99, Math.round(((updated + unchanged) / total) * 100));
          setSyncProgress(
            failPct,
            `Pull status stopped: ${updated} updated, ${unchanged} unchanged, ${failed} failed`,
            'err',
            'Pull failed'
          );
          setBanner(
            `Pull status finished: ${updated} updated, ${unchanged} unchanged, ${failed} failed (${lastError}).`,
            'err'
          );
        } else {
          const msg = `Pulled status for ${total} book(s): ${updated} updated, ${unchanged} unchanged.`;
          setSyncProgress(100, `100% — ${msg}`, 'done', updated > 0 ? 'Pulled' : 'Up to date');
          setBanner(msg, updated > 0 ? 'ok' : 'muted');
        }
      });
    }

    async function pullAllStatuses() {
      const linkedRows = buildBookRows().filter((r) => r && r.mapping && r.mapping.bookId);
      await pullStatusesBatch(linkedRows, {
        titleLabel: 'Pulling Status',
        batchVerb: 'Pulling',
        emptyMsg: 'Link at least one book to StoryGraph first.'
      });
    }

    async function fillMissingMeta() {
      const missingRows = getMissingMetaRows(buildBookRows());
      await pullStatusesBatch(missingRows, {
        titleLabel: 'Filling Missing Covers & Pages',
        batchVerb: 'Fetching',
        emptyMsg: 'All linked books already have covers and page counts.'
      });
    }

    async function drainOutboxIfSafe() {
      if (outboxBytes <= 1) return { drained: false, bytes: outboxBytes };
      const drained = compactEventsJsonl(outboxRaw, historyData, { mapData, drainArchived: true });
      const drainedBytes = new TextEncoder().encode(drained).length;
      if (drainedBytes >= outboxBytes) return { drained: false, bytes: outboxBytes };
      await writePluginText(EVENTS_FILE, drained);
      outboxRaw = drained;
      outboxBytes = drainedBytes;
      const reduced = reduceEventsJsonl(outboxRaw);
      outboxBooks = backfillCache ? mergeBackfillIntoEvents(reduced, backfillCache, historyData) : reduced;
      cachedBookRows = null;
      return { drained: true, bytes: outboxBytes };
    }

    async function compactOutbox(opts) {
      const skipConfirm = Boolean(opts && opts.skipConfirm === true);
      if (!skipConfirm) {
        let ok = false;
        try {
          ok = await confirmAction(
            `Compact events.jsonl (${outboxBytes} B) down to the latest snapshot per active book?`
          );
        } catch (err) {
          setBanner(errMsg(err), 'err');
          return;
        }
        if (!ok) return;
      }
      await runExclusive('Saving history & compacting events.jsonl...', async () => {
        setSyncProgress(35, 'Saving sessions & compacting events.jsonl...', 'active', 'Compacting');
        try {
          const preHist = mergeEventsIntoHistory(historyData, outboxRaw);
          if (preHist.changed) {
            historyData = preHist.history;
            await saveHistoryData();
          }
          const compacted = compactEventsJsonl(outboxRaw, historyData, { mapData, drainArchived: true });
          await writePluginText(EVENTS_FILE, compacted);
          await loadLocalState();
          renderAll();
          const msg = `Compacted events.jsonl (${outboxBytes} / ${OUTBOX_LIMIT_BYTES} B).`;
          setSyncProgress(100, msg, 'done', 'Compacted');
          scheduleSyncAutoHide(1200);
          setBanner(msg, 'ok');
        } catch (err) {
          failSyncProgress(err, 35, 'Compact failed');
          throw err;
        }
      });
    }

    function downloadTextFile(filename, text, mime) {
      globalThis.__SG_LAST_DOWNLOAD = { filename, text, mime };
      if (
        typeof Blob !== 'undefined' &&
        typeof URL !== 'undefined' &&
        typeof URL.createObjectURL === 'function' &&
        typeof document !== 'undefined' &&
        document.body &&
        typeof document.body.appendChild === 'function'
      ) {
        const blob = new Blob([text], { type: mime || 'application/octet-stream' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }
    }

    async function readFileAsText(file) {
      if (typeof file.text === 'function') {
        return await file.text();
      }
      return await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ''));
        reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
        reader.readAsText(file);
      });
    }

    async function exportSettingsJson() {
      const ok = await confirmAction(
        'WARNING: The exported JSON includes your StoryGraph session cookies. Keep it private and never share it. Continue?'
      );
      if (!ok) return;
      const payload = JSON.stringify(
        {
          cookieHeader: lsGet(LS_COOKIE_KEY, ''),
          userAgent: userAgent || '',
          deviceLabel: deviceLabel || DEFAULT_DEVICE_LABEL
        },
        null,
        2
      );
      downloadTextFile('storygraph-sync-settings.json', payload, 'application/json');
      setBanner('Exported browser settings JSON.', 'ok');
    }

    function getQuickLinkCandidates() {
      const seen = new Set();
      const out = [];
      for (const c of [...currentReads, ...toReadBooks]) {
        if (!c || !c.bookId || seen.has(c.bookId)) continue;
        seen.add(c.bookId);
        out.push(c);
      }
      return out;
    }

    async function syncStoryGraphGoals() {
      await runExclusive('Syncing StoryGraph Reading Goals...', async () => {
        setSyncProgress(25, 'Fetching StoryGraph Reading Goals...', 'active', 'Syncing Goals');
        try {
          let syncedYear = '';
          if (!storygraphProfileUrl) {
            const homeHtml = await fetchStoryGraphHtml(BASE_URL + '/');
            const parsedHome = parseStoryGraphHomepage(homeHtml);
            if (!parsedHome.csrf) {
              markSessionExpired();
              throw new Error('StoryGraph did not recognize your login — copy fresh cookies from your browser and try again.');
            }
            sessionVerified = true;
            sessionErrorState = false;
            currentReads = parsedHome.currentReads || currentReads;
            if (parsedHome.toReadUrl) homepageToReadUrl = parsedHome.toReadUrl;
            if (parsedHome.profileUrl) storygraphProfileUrl = parsedHome.profileUrl;
            syncedYear = applyParsedReadingGoals(parsedHome.readingGoals);
          }
          if (!syncedYear) {
            const targetUrl = storygraphProfileUrl || BASE_URL + '/';
            setSyncProgress(60, 'Loading StoryGraph profile goals...', 'active', 'Syncing Goals');
            const profileHtml = await fetchStoryGraphHtml(targetUrl);
            const parsedProfile = parseStoryGraphReadingGoals(profileHtml);
            syncedYear = applyParsedReadingGoals(parsedProfile);
          }
          if (!syncedYear) {
            setSyncProgress(100, 'No active Reading Goals found on your StoryGraph profile.', 'done', 'No Goals Found');
            setBanner('No active Reading Goals (Books/Pages/Hours) found on your StoryGraph profile.', 'muted');
            return;
          }
          statsSelectedYear = syncedYear;
          await persistPrefsToSd();
          updateCookieBadge();
          renderReadingStats(cachedBookRows || (cachedBookRows = buildBookRows()));
          const g = storygraphGoals[syncedYear] || {};
          const labels = [];
          if (g.books) labels.push('Books');
          if (g.pages) labels.push('Pages');
          if (g.hours) labels.push('Hours');
          const summary = `Synced ${syncedYear} StoryGraph Reading Goals (${labels.join(', ')}).`;
          setSyncProgress(100, summary, 'done', 'Goals Synced');
          setBanner(summary, 'ok');
        } catch (err) {
          failSyncProgress(err, 25, 'Goals sync failed');
          throw err;
        }
      });
    }

    async function fetchToReadShelf() {
      await runExclusive('Fetching StoryGraph To-Read shelf...', async () => {
        setSyncProgress(25, 'Fetching StoryGraph To-Read shelf...', 'active', 'Fetching');
        try {
          const url = homepageToReadUrl || `${BASE_URL}/to-read`;
          const html = await fetchStoryGraphHtml(url);
          const parsed = parseStoryGraphShelfPage(html, 'to-read');
          toReadBooks = parsed.books || [];
          renderBooks();
          const msg = `Loaded ${toReadBooks.length} To-Read book(s) for quick linking.`;
          setSyncProgress(100, msg, 'done', 'Loaded');
          setBanner(msg, toReadBooks.length > 0 ? 'ok' : 'muted');
        } catch (err) {
          failSyncProgress(err, 25, 'Fetch failed');
          throw err;
        }
      });
    }

    async function quickLinkAllMatched() {
      const matches = findAllCurrentReadMatches(cachedBookRows || buildBookRows(), getQuickLinkCandidates());
      if (matches.length === 0) {
        setBanner('No unlinked books match your loaded StoryGraph shelves.', 'muted');
        return;
      }
      await runExclusive(`Quick-linking ${matches.length} book(s)...`, async () => {
        setSyncProgress(40, `Quick-linking ${matches.length} book(s)...`, 'active', 'Linking');
        let linkedCount = 0;
        for (const { row, match } of matches) {
          if (!row || !match || !match.bookId) continue;
          const customPgs = mapData.customPages ? Number(mapData.customPages[row.sdPath]) || 0 : 0;
          const useCustomPgs = !match.pages && customPgs > 0;
          mapData.books[row.sdPath] = {
            bookId: match.bookId,
            title: match.title || row.title,
            author: match.author || row.author,
            sdPath: row.sdPath,
            normFilename: extractFilenameMeta(row.sdPath).normFilename,
            documentHash: row.documentHash || '',
            trackingMode: match.trackingMode || 'percentage',
            pageCount: match.pages || (useCustomPgs ? customPgs : 0),
            ...(useCustomPgs ? { manualPageCount: true } : {}),
            status: match.status || 'currently-reading',
            coverUrl: match.coverUrl || '',
            lastSyncedPercent: match.percent ?? null,
            lastSyncedAt: null
          };
          if (mapData.customPages && mapData.customPages[row.sdPath]) {
            delete mapData.customPages[row.sdPath];
          }
          unignoreBookInMap(mapData, row);
          stagedBooks.delete(row.sdPath);
          linkedCount++;
        }
        await saveMapData();
        for (const { match } of matches) {
          if (match && match.status === 'to-read') sectionOpenState['to-read'] = true;
          else if (match) sectionOpenState.reading = true;
        }
        renderBooks();
        renderSdBrowser();
        renderIgnoredBooks();
        const msg = `Quick-linked ${linkedCount} book(s) to StoryGraph.`;
        setSyncProgress(100, msg, 'done', 'Linked');
        setBanner(msg, 'ok');
      });
    }

    async function exportLibraryBackup() {
      const archYears = getArchivedYearsList();
      if (archYears.length > 0) await ensureHistoryArchivesLoaded(archYears);
      const combinedHist = getCombinedHistoryForTarget('all');
      const payload = serializePluginJson(buildLibraryBackupPayload(mapData, combinedHist));
      const stamp = localIsoDateFromTs(Math.floor(Date.now() / 1000)) || 'backup';
      downloadTextFile(`storygraph-sync-backup-${stamp}.json`, payload, 'application/json');
      setBanner('Exported cookie-free library & history backup (.json).', 'ok');
    }

    async function exportReadingLogCsv() {
      const archYears = getArchivedYearsList();
      if (archYears.length > 0) await ensureHistoryArchivesLoaded(archYears);
      const combinedHist = getCombinedHistoryForTarget('all');
      const rows = cachedBookRows || (cachedBookRows = buildBookRows());
      const csv = buildReadingLogCsv(rows, combinedHist);
      const stamp = localIsoDateFromTs(Math.floor(Date.now() / 1000)) || 'log';
      downloadTextFile(`storygraph-reading-log-${stamp}.csv`, csv, 'text/csv;charset=utf-8');
      setBanner(`Exported reading log CSV (${rows.length} book(s)).`, 'ok');
    }

    async function restoreLibraryBackupText(rawText) {
      const parsed = parseLibraryBackupPayload(rawText);
      const ok = await confirmAction(
        `Restore backup with ${parsed.bookCount} linked book(s) and ${parsed.sessionCount} session(s)? This replaces storygraph-map.json and reading-history.json on your SD card.`
      );
      if (!ok) return;
      mapData = parsed.mapData;
      delete mapData.historyArchives;
      historyData = parsed.historyData;
      for (const k of Object.keys(loadedHistoryArchives)) delete loadedHistoryArchives[k];
      applyPrefsFromMap();
      await saveMapData();
      await saveHistoryData();
      cachedBookRows = null;
      renderAll();
      setBanner(`Restored ${parsed.bookCount} book(s) and ${parsed.sessionCount} session(s) from backup.`, 'ok');
    }

    async function handleBackupFileSelect(e) {
      const file = e && e.target && e.target.files && e.target.files[0];
      if (!file) return;
      await runExclusive('Restoring SD backup...', async () => {
        const text = await readFileAsText(file);
        await restoreLibraryBackupText(text);
      });
    }

    async function pruneSkippedHistoryAction() {
      const skippedCount = countSkippedSessions(historyData);
      if (skippedCount === 0) {
        setBanner('No skipped sessions to prune.', 'muted');
        return;
      }
      const ok = await confirmAction(
        `Permanently remove ${skippedCount} skipped session(s) from reading-history.json? (Cannot be undone.)`
      );
      if (!ok) return;
      await runExclusive('Pruning skipped sessions...', async () => {
        const res = pruneSkippedSessions(historyData);
        historyData = res.history;
        await saveHistoryData();
        renderAll();
        setBanner(`Pruned ${res.prunedCount} skipped session(s) from reading-history.json.`, 'ok');
      });
    }

    function importSettingsFromText(raw) {
      if (!raw || !String(raw).trim()) return;
      try {
        const parsed = JSON.parse(raw);
        if (typeof parsed.cookieHeader === 'string') {
          saveCookieMap(parseCookieHeader(parsed.cookieHeader));
          sessionVerified = false;
        }
        if (typeof parsed.userAgent === 'string') {
          userAgent = parsed.userAgent.trim();
          lsSet(LS_UA_KEY, userAgent);
        }
        if (typeof parsed.deviceLabel === 'string') {
          deviceLabel = parsed.deviceLabel.trim() || DEFAULT_DEVICE_LABEL;
          lsSet(LS_DEVICE_LABEL_KEY, deviceLabel);
          persistPrefsToSd();
        }
        syncSettingsInputs();
        setBanner('Imported browser settings.', 'ok');
      } catch (err) {
        setBanner('Invalid settings JSON: ' + err.message, 'err');
      }
    }

    function importSettingsJson() {
      const fileInput = $('#sg-settings-file');
      if (fileInput && typeof fileInput.click === 'function') {
        fileInput.value = '';
        fileInput.click();
        return;
      }
      if (typeof window !== 'undefined' && typeof window.prompt === 'function') {
        importSettingsFromText(window.prompt('Paste exported StoryGraph settings JSON:'));
      }
    }

    async function handleSettingsFileSelect(e) {
      const file = e && e.target && e.target.files && e.target.files[0];
      if (!file) return;
      try {
        importSettingsFromText(await readFileAsText(file));
      } catch (err) {
        setBanner('Failed to read settings file: ' + (err && err.message ? err.message : err), 'err');
      }
    }

    function toggleSessionHistoryImportBox(forceOpen) {
      const box = $('#sg-history-import-box');
      if (!box) return;
      const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : !box.classList.contains('show');
      box.classList.toggle('show', shouldOpen);
      if (shouldOpen) {
        const ta = $('#sg-history-textarea');
        if (ta && typeof ta.focus === 'function') ta.focus();
      }
    }

    async function handleSessionHistoryFileSelect(e) {
      const input = e && e.target;
      const file = input && input.files && input.files[0];
      const statusEl = $('#sg-history-file-status');
      const ta = $('#sg-history-textarea');
      if (!file) {
        if (statusEl) statusEl.textContent = '';
        return;
      }
      try {
        const text = await readFileAsText(file);
        if (ta) ta.value = text;
        if (statusEl) {
          statusEl.textContent = `Loaded ${file.name || 'file'} (${text.length} chars) — click Import`;
        }
        toggleSessionHistoryImportBox(true);
      } catch (err) {
        setBanner('Failed to read history file: ' + (err && err.message ? err.message : err), 'err');
      }
    }

    async function runSessionHistoryImport() {
      const ta = $('#sg-history-textarea');
      const raw = ta ? String(ta.value || '').trim() : '';
      if (!raw) {
        setBanner('Paste session history JSON/JSONL or choose a file first.', 'err');
        if (ta && typeof ta.focus === 'function') ta.focus();
        return;
      }
      await runExclusive('Importing session history...', async () => {
        const parsed = parseSessionHistoryText(raw);
        const res = importSessionHistoryPayload(historyData, parsed, buildBookRows());
        historyData = res.history;
        await saveHistoryData();
        if (res.importedSessions > 0) {
          let mapInvalidated = false;
          for (const row of buildBookRows()) {
            if (
              row &&
              row.mapping &&
              row.mapping.lastJournalCleanedWatermark &&
              row.mapping.lastJournalCleanedWatermark !== computeBookJournalWatermark(historyData, row)
            ) {
              if (invalidateBookCleanupCache(row.mapping)) mapInvalidated = true;
            }
          }
          if (mapInvalidated) await saveMapData();
        }
        renderBooks();
        if (res.importedSessions > 0) {
          if (ta) ta.value = '';
          const fileInput = $('#sg-history-file');
          const statusEl = $('#sg-history-file-status');
          if (fileInput) fileInput.value = '';
          if (statusEl) statusEl.textContent = '';
          toggleSessionHistoryImportBox(false);
          setBanner(
            `Imported ${res.importedSessions} session(s) across ${res.importedBooks} book(s) into reading-history.json.`,
            'ok'
          );
        } else {
          setBanner(
            'Parsed valid JSON, but matched 0 reading session(s). Verify book path/hash/title and date/timestamp fields (or paste 1 sample line so its schema can be added).',
            'muted'
          );
        }
      });
    }

    function syncViewToggle() {
      const listEl = $('#sg-books-list');
      if (listEl && listEl.classList) {
        listEl.classList.toggle('sg-view-shelf', bookViewMode === 'shelf');
        listEl.classList.toggle('sg-view-list', bookViewMode === 'list');
      }
      const toggleEl = $('#sg-view-toggle');
      if (toggleEl) {
        for (const btn of toggleEl.querySelectorAll('button[data-view]')) {
          const isAct = btn.getAttribute('data-view') === bookViewMode;
          if (btn.classList) btn.classList.toggle('sg-view-active', isAct);
          btn.setAttribute('aria-pressed', isAct ? 'true' : 'false');
        }
      }
    }

    function syncSettingsInputs() {
      const cInput = $('#sg-cookie-input');
      const uInput = $('#sg-ua-input');
      const acInput = $('#sg-auto-compact');
      const owInput = $('#sg-overwrite-lower');
      const jnInput = $('#sg-journal-notes');
      const dlInput = $('#sg-device-label');
      if (cInput) cInput.value = lsGet(LS_COOKIE_KEY, '');
      if (uInput) uInput.value = userAgent || '';
      if (acInput) acInput.checked = autoCompact;
      if (owInput) owInput.checked = overwriteLowerInBatch;
      if (jnInput) jnInput.checked = includeJournalNotes;
      if (dlInput) dlInput.value = deviceLabel || DEFAULT_DEVICE_LABEL;
      const sortEl = $('#sg-book-sort');
      if (sortEl) sortEl.value = VALID_SORTS.includes(bookSort) ? bookSort : 'smart';
      syncViewToggle();
      updateCookieBadge();
      updateJournalNotePreview();
    }

    function renderReadingStats(rows) {
      const badgeEl = $('#sg-stats-badge');
      const bodyEl = $('#sg-stats-body');
      const archYears = getArchivedYearsList();
      const sgGoalYears = Object.keys(storygraphGoals || {});
      const targetHist = getCombinedHistoryForTarget(statsSelectedYear || String(new Date().getFullYear()));
      const stats = computeReadingStats(rows, targetHist, {
        year: statsSelectedYear || undefined,
        extraYears: Array.from(new Set([...archYears, ...sgGoalYears]))
      });
      if (!statsSelectedYear && stats.year) statsSelectedYear = stats.year;

      const timeLabel = formatDuration(stats.totalSeconds) || '0m';
      const yearTag = stats.year === 'all' ? 'All Time' : stats.year;
      const sgGoalObj = stats.year !== 'all' && storygraphGoals ? storygraphGoals[stats.year] : null;
      if (badgeEl) {
        const streakPart = stats.currentStreak > 0 ? ` · ${stats.currentStreak}d streak` : '';
        if (stats.booksRead === 0 && stats.totalSeconds === 0 && stats.pagesRead === 0 && sgGoalObj) {
          const g = sgGoalObj.pages || sgGoalObj.books || sgGoalObj.hours;
          const unit = sgGoalObj.pages ? 'pages' : sgGoalObj.books ? 'books' : 'hrs';
          badgeEl.textContent = g ? `${yearTag}: ${g.current.toLocaleString()} / ${g.target.toLocaleString()} ${unit}` : 'Goals synced';
        } else {
          badgeEl.textContent =
            stats.booksRead === 0 && stats.totalSeconds === 0 && stats.pagesRead === 0
              ? 'No reading data yet'
              : `${yearTag}: ${stats.booksRead} read · ${timeLabel}${streakPart}`;
        }
      }
      if (!bodyEl) return;
      bodyEl.innerHTML = renderReadingStatsHtml(stats, {
        yearlyGoals,
        storygraphGoals,
        profileUrl: storygraphProfileUrl,
        formatDuration
      });
    }

    function renderHeaderStats(precomputedRows) {
      const statsEl = $('#sg-header-stats');
      const rows = Array.isArray(precomputedRows)
        ? precomputedRows
        : (cachedBookRows || (cachedBookRows = buildBookRows()));
      let readingCount = 0;
      let toReadCount = 0;
      let readCount = 0;
      let dnfCount = 0;
      let unlinkedCount = 0;
      let pendingCount = 0;
      let pendingDatesCount = 0;
      let missingMetaCount = 0;
      for (const r of rows) {
        const cls = classifyBookRow(r);
        if (cls === 'reading') readingCount++;
        else if (cls === 'to-read') toReadCount++;
        else if (cls === 'read') readCount++;
        else if (cls === 'dnf') dnfCount++;
        else unlinkedCount++;
        if (isRowNeedsSync(r)) pendingCount++;
        if (isRowNeedsDateSync(r)) pendingDatesCount++;
        if (r && r.mapping && r.mapping.bookId && (!r.mapping.coverUrl || resolveBookPageCount(r) <= 0)) {
          missingMetaCount++;
        }
      }
      if (statsEl) {
        const warn = outboxBytes >= OUTBOX_WARN_BYTES ? ' (near 4 KB cap!)' : '';
        const showOutboxInHeader = outboxBytes >= Math.floor(OUTBOX_LIMIT_BYTES / 2);
        if (rows.length === 0) {
          statsEl.textContent = showOutboxInHeader
            ? `0 books · outbox ${outboxBytes}/${OUTBOX_LIMIT_BYTES} B${warn}`
            : '0 books tracked yet';
        } else {
          const parts = [`${readingCount} reading`];
          if (toReadCount) parts.push(`${toReadCount} TBR`);
          parts.push(`${readCount} read`);
          if (dnfCount) parts.push(`${dnfCount} DNF`);
          if (unlinkedCount) parts.push(`${unlinkedCount} unlinked`);
          if (showOutboxInHeader) parts.push(`outbox ${outboxBytes}/${OUTBOX_LIMIT_BYTES} B${warn}`);
          statsEl.textContent = parts.join(' · ');
        }
        statsEl.className = outboxBytes >= OUTBOX_WARN_BYTES ? 'sg-err' : 'sg-muted';
      }
      const toolsBadge = $('#sg-tools-badge');
      if (toolsBadge) {
        const nearCap = outboxBytes >= OUTBOX_WARN_BYTES;
        const ignoredCount = Object.keys((mapData && mapData.ignored) || {}).length;
        const ignNote = ignoredCount > 0 ? ` · ${ignoredCount} ignored` : '';
        toolsBadge.textContent = nearCap
          ? `Outbox near 4 KB (${outboxBytes}/${OUTBOX_LIMIT_BYTES} B)!`
          : `Clean Journals · Outbox ${outboxBytes} B${ignNote}`;
        toolsBadge.className = nearCap ? 'sg-err' : 'sg-muted';
      }
      const outboxAlertEl = $('#sg-outbox-alert');
      if (outboxAlertEl) {
        const showAlert = outboxBytes >= OUTBOX_WARN_BYTES;
        outboxAlertEl.classList.toggle('show', showAlert);
        const alertTextEl = $('#sg-outbox-alert-text');
        if (alertTextEl) {
          alertTextEl.textContent =
            outboxBytes >= OUTBOX_LIMIT_BYTES
              ? `Outbox reached 4 KB cap (${outboxBytes}/${OUTBOX_LIMIT_BYTES} B) — compact now so firmware keeps recording new sessions.`
              : `Outbox near 4 KB cap (${outboxBytes}/${OUTBOX_LIMIT_BYTES} B) — compact soon so firmware does not drop new reading events.`;
        }
      }
      const tabsEl = $('#sg-filter-tabs');
      if (tabsEl) {
        const counts = {
          all: rows.length,
          reading: readingCount,
          'to-read': toReadCount,
          'needs-sync': pendingCount,
          read: readCount,
          dnf: dnfCount,
          unlinked: unlinkedCount
        };
        const labels = {
          all: 'All',
          reading: 'Reading',
          'to-read': 'To Be Read',
          'needs-sync': 'Needs Sync',
          read: 'Read',
          dnf: 'DNF',
          unlinked: 'Unlinked'
        };
        for (const tabBtn of tabsEl.querySelectorAll('button')) {
          const f = tabBtn.getAttribute('data-filter');
          if (!f || !Object.prototype.hasOwnProperty.call(labels, f)) continue;
          const isActive = f === activeFilter;
          tabBtn.textContent = `${labels[f]} (${counts[f] ?? 0})`;
          tabBtn.classList.toggle('sg-tab-active', isActive);
          tabBtn.setAttribute('aria-selected', isActive ? 'true' : 'false');
          if (f === 'dnf' && tabBtn.style) {
            tabBtn.style.display = dnfCount > 0 || activeFilter === 'dnf' ? '' : 'none';
          }
        }
      }
      const setBtnDisabled = (btn, shouldDisable) => {
        if (!btn) return;
        if (busyLock) {
          if (shouldDisable) delete btn.dataset.sgWasEnabled;
          else btn.dataset.sgWasEnabled = '1';
          btn.disabled = true;
        } else {
          btn.disabled = shouldDisable;
        }
      };
      const syncAllBtn = $('#sg-sync-all');
      if (syncAllBtn) {
        syncAllBtn.textContent = pendingCount > 0 ? `Sync All (${pendingCount})` : 'Sync All';
        syncAllBtn.title =
          pendingCount > 0
            ? 'Sequentially sync all linked books with unsynced progress or journal sessions'
            : 'All linked books are up to date';
        setBtnDisabled(syncAllBtn, pendingCount === 0);
      }
      const syncDatesBtn = $('#sg-sync-dates');
      if (syncDatesBtn) {
        syncDatesBtn.textContent = pendingDatesCount > 0 ? `Sync Dates (${pendingDatesCount})` : 'Sync Dates';
        setBtnDisabled(syncDatesBtn, pendingDatesCount === 0);
      }
      const fillMissingBtn = $('#sg-fill-missing');
      if (fillMissingBtn) {
        fillMissingBtn.textContent = `Fill Missing (${missingMetaCount})`;
        setBtnDisabled(fillMissingBtn, missingMetaCount === 0);
      }
      const storageHealthEl = $('#sg-storage-health');
      if (storageHealthEl) {
        const highFile = Math.max(mapBytes, historyBytes);
        const capNote =
          highFile >= PLUGIN_FILE_LIMIT_BYTES
            ? ' (over 256 KB cap!)'
            : highFile >= PLUGIN_FILE_WARN_BYTES
              ? ' (near 256 KB cap)'
              : '';
        const archList = getArchivedYearsList();
        const archNote = archList.length > 0 ? ` · Archives: ${archList.join(', ')}` : '';
        storageHealthEl.textContent = `Storage: Map ${formatByteSize(mapBytes)} · History ${formatByteSize(historyBytes)} / 256 KB · Outbox ${formatByteSize(outboxBytes)}${capNote}${archNote}`;
        storageHealthEl.className =
          highFile >= PLUGIN_FILE_LIMIT_BYTES
            ? 'sg-err'
            : highFile >= PLUGIN_FILE_WARN_BYTES
              ? 'sg-warn'
              : 'sg-muted';
      }
      const archiveYearsBtn = $('#sg-archive-years');
      if (archiveYearsBtn) {
        const archTotal = countArchivableSessions(historyData, String(new Date().getFullYear()));
        archiveYearsBtn.textContent = `Archive Old Years (${archTotal})`;
        setBtnDisabled(archiveYearsBtn, archTotal === 0);
      }
      const pruneSkippedBtn = $('#sg-prune-skipped');
      if (pruneSkippedBtn) {
        const skippedTotal = countSkippedSessions(historyData);
        pruneSkippedBtn.textContent = `Prune Skipped (${skippedTotal})`;
        setBtnDisabled(pruneSkippedBtn, skippedTotal === 0);
      }
      renderReadingStats(rows);
      updateSettingsDot();
    }

    function bookMonogram(title) {
      const cleaned = String(title || '').replace(/[^\p{L}\p{N}\s]+/gu, ' ').trim();
      const words = cleaned.split(/\s+/).filter(Boolean);
      if (words.length > 1 && /^(the|a|an)$/i.test(words[0])) {
        words.shift();
      }
      if (words.length >= 2) {
        return (words[0][0] + words[1][0]).toUpperCase();
      }
      if (words.length === 1) {
        return words[0].slice(0, 2).toUpperCase();
      }
      return 'BK';
    }

    function setMenuOpenClasses(menuEl, isOpen) {
      if (!menuEl || typeof menuEl.closest !== 'function') return;
      const card = menuEl.closest('.sg-book');
      if (card && card.classList) card.classList.toggle('sg-menu-open', Boolean(isOpen));
      const shelf = menuEl.closest('.sg-case-shelf');
      if (shelf && shelf.classList) shelf.classList.toggle('sg-shelf-menu-open', Boolean(isOpen));
      const sec = menuEl.closest('details.sg-section');
      if (sec && sec.classList) sec.classList.toggle('sg-section-menu-open', Boolean(isOpen));
    }

    function closeOpenMenus(exceptEl) {
      if (!container) return;
      for (const m of container.querySelectorAll('details.sg-menu')) {
        if (m !== exceptEl && m.open) {
          m.open = false;
          setMenuOpenClasses(m, false);
        }
      }
    }

    function renderBookCard(row, opts = {}) {
      const m = row.mapping;
      const syncedPct =
        m && m.lastSyncedPercent !== null && m.lastSyncedPercent !== undefined
          ? `${m.lastSyncedPercent}%`
          : '—';
      const realHistSessions = getBookHistorySessions(historyData, row);
      const realHistDays = getBookHistoryDays(historyData, row);
      const histItems = getBookDisplayHistorySessions(historyData, row);
      const pace = computeBookReadingPace(row, realHistSessions);
      const dur = formatDuration(row.durationSeconds);
      const fallbackDate = formatHumanDate(row.lastReadTs);
      const dateRange = formatHumanDateRange(row.startDate, row.lastDate, fallbackDate);
      const extraMetaParts = [
        dur ? `${esc(dur)} read` : '',
        pace ? esc(pace.etaLabel) : '',
        row.pagesTurned ? `${row.pagesTurned} pp` : '',
        dateRange ? `<span class="sg-nowrap">read ${esc(dateRange)}</span>` : '',
        !m && row.staged ? 'Added from SD · link to Mark Read or pre-link' : ''
      ].filter(Boolean);
      const metaLine = row.author
        ? `<span class="sg-meta-author">${esc(row.author)}</span>${extraMetaParts.length ? `<span class="sg-meta-extra"> · ${extraMetaParts.join(' · ')}</span>` : ''}`
        : extraMetaParts.join(' · ');
      const metaTitle =
        [
          row.author || '',
          dur ? `${dur} read` : '',
          pace ? pace.summary : '',
          row.pagesTurned ? `${row.pagesTurned} pp` : '',
          dateRange ? `read ${dateRange}` : ''
        ]
          .filter(Boolean)
          .join(' · ') || row.sdPath;

      let pill = row.staged
        ? '<span class="sg-pill sg-pill-unlinked">From SD</span>'
        : '<span class="sg-pill sg-pill-unlinked">Unlinked</span>';
      if (m) {
        if (m.status === 'read') {
          pill = '<span class="sg-pill sg-pill-done">Read</span>';
        } else if (m.status === 'paused') {
          pill = '<span class="sg-pill sg-pill-muted">Paused</span>';
        } else if (m.status === 'did-not-finish') {
          pill = '<span class="sg-pill sg-pill-muted">DNF</span>';
        } else if (m.status === 'to-read' && !(row.devicePercent > 0)) {
          pill = '<span class="sg-pill sg-pill-muted">To Be Read</span>';
        } else if (row.devicePercent !== null && row.devicePercent === 100) {
          pill = '<span class="sg-pill sg-pill-ready">100% — Ready</span>';
        } else if (row.devicePercent !== null && row.devicePercent === m.lastSyncedPercent && isRowNeedsSync(row)) {
          pill = `<span class="sg-pill sg-pill-pending" title="Progress matches StoryGraph, but ${row.unsyncedJournalCount} reading session(s) are not yet in the Reading Journal">Journal unsynced</span>`;
        } else if (row.devicePercent !== null && row.devicePercent === m.lastSyncedPercent) {
          pill = '<span class="sg-pill sg-pill-done">Up to date</span>';
        } else if (row.devicePercent !== null) {
          pill = '<span class="sg-pill sg-pill-pending">Needs sync</span>';
        } else {
          pill = '<span class="sg-pill sg-pill-muted">Linked</span>';
        }
      }
      const folderHint = getSdFolderStatusHint(row.sdPath);
      const datesPill =
        m && isRowNeedsDateSync(row)
          ? '<span class="sg-pill sg-pill-dates" title="Device start/finish dates not yet pushed to StoryGraph">Dates unsynced</span>'
          : '';
      const folderHintLabel =
        folderHint === 'paused' ? 'Paused' : folderHint === 'did-not-finish' ? 'DNF' : folderHint === 'to-read' ? 'To-Read' : '';
      const hasFolderHint = Boolean(m && folderHintLabel && m.status !== folderHint);
      const statusExtraPills =
        (m && m.status === 'rereading' ? '<span class="sg-pill sg-pill-dates">Rereading</span>' : '') +
        (hasFolderHint
          ? `<span class="sg-pill sg-pill-dates" title="Book is inside /${folderHintLabel}/ on SD card">In /${folderHintLabel}/</span>`
          : '');

      const hasHint = hasFolderHint;
      const needsAction = Boolean(m && (isRowNeedsSync(row) || (row.devicePercent === 100 && m.status !== 'read')));
      const menuItem = (cls, attrs, label) =>
        `<button type="button" class="sg-btn sg-menu-item${cls ? ' ' + cls : ''}" role="menuitem" ${attrs}>${label}</button>`;
      let actionsHtml = '';
      if (m) {
        const isOpen = activeLinkKey === row.key;
        const syncCls = needsAction ? 'sg-btn-sm sg-btn-primary' : 'sg-btn-sm';
        const syncLabel = needsAction ? 'Sync Now' : 'Re-sync';
        const syncTitle = needsAction
          ? 'Push current device progress to StoryGraph'
          : 'Re-check status &amp; sync dates on StoryGraph';
        const k = esc(row.key);
        const dnfCls = folderHint === 'did-not-finish' ? 'sg-btn-primary' : '';
        const pauseCls = folderHint === 'paused' ? 'sg-btn-primary' : '';
        const toReadCls = folderHint === 'to-read' ? 'sg-btn-primary' : '';
        const markReadItem =
          m.status === 'read'
            ? ''
            : menuItem('', `data-act="mark-read" data-key="${k}" title="Mark this book Read (100%) on StoryGraph"`, 'Mark Read');
        const toReadItem =
          m.status === 'to-read'
            ? ''
            : menuItem(toReadCls, `data-act="mark-to-read" data-key="${k}" title="Move to To Be Read on StoryGraph"`, 'To Be Read');
        let statusItems = '';
        if (m.status === 'read') {
          statusItems = menuItem('', `data-act="start-reread" data-key="${k}" title="Start a reread on StoryGraph"`, 'Start Reread');
        } else if (m.status === 'to-read') {
          statusItems =
            menuItem('', `data-act="resume-reading" data-key="${k}" title="Start reading on StoryGraph"`, 'Start Reading') +
            markReadItem +
            menuItem(dnfCls, `data-act="mark-dnf" data-key="${k}" title="Mark as Did Not Finish (DNF) on StoryGraph"`, 'DNF');
        } else if (m.status === 'paused') {
          statusItems =
            menuItem('', `data-act="resume-reading" data-key="${k}" title="Resume reading on StoryGraph"`, 'Resume') +
            markReadItem +
            menuItem(dnfCls, `data-act="mark-dnf" data-key="${k}" title="Mark as Did Not Finish (DNF) on StoryGraph"`, 'DNF') +
            toReadItem;
        } else if (m.status === 'did-not-finish') {
          statusItems =
            menuItem('', `data-act="resume-reading" data-key="${k}" title="Resume reading on StoryGraph"`, 'Resume') +
            markReadItem +
            toReadItem;
        } else {
          statusItems =
            markReadItem +
            menuItem(pauseCls, `data-act="mark-paused" data-key="${k}" title="Mark as Paused on StoryGraph"`, 'Pause') +
            menuItem(dnfCls, `data-act="mark-dnf" data-key="${k}" title="Mark as Did Not Finish (DNF) on StoryGraph"`, 'DNF') +
            toReadItem;
        }
        const menuPopHtml =
          statusItems +
          '<div class="sg-menu-sep" role="separator"></div>' +
          menuItem('', `data-act="pull-status" data-key="${k}" title="Pull current shelf status, progress, cover, and dates from StoryGraph"`, 'Pull Status') +
          menuItem('', `data-act="set-pages" data-key="${k}" title="Manually set or clear page count (scales 3D book thickness)"`, 'Set Pages') +
          menuItem('', `data-act="toggle-link" data-key="${k}" title="Switch to a different StoryGraph edition without unlinking"`, isOpen ? 'Close Linker' : 'Change Edition') +
          '<div class="sg-menu-sep" role="separator"></div>' +
          menuItem('sg-btn-danger', `data-act="unlink" data-key="${k}" title="Unlink from StoryGraph"`, 'Unlink');
        actionsHtml =
          sgBtn(syncCls, `data-act="sync" data-key="${k}" title="${syncTitle}"${row.devicePercent === null ? ' disabled' : ''}`, syncLabel) +
          `<details class="sg-menu" data-menu-key="${k}">` +
            `<summary class="sg-btn sg-btn-sm sg-menu-btn${hasHint ? ' sg-menu-hint' : ''}" title="${hasHint ? 'More options (folder suggestion inside)' : 'More book options'}" aria-label="More options">⋯</summary>` +
            `<div class="sg-menu-pop" role="menu">${menuPopHtml}</div>` +
          `</details>`;
      } else {
        const isOpen = activeLinkKey === row.key;
        const k = esc(row.key);
        const crMatch = isOpen ? null : findCurrentReadSuggestion(row, getQuickLinkCandidates());
        const setPagesItem = menuItem('', `data-act="set-pages" data-key="${k}" title="Manually set page count (scales 3D book thickness)"`, 'Set Pages');
        const toggleLinkItem = crMatch
          ? menuItem('', `data-act="toggle-link" data-key="${k}"`, 'Link Book')
          : '';
        const unlinkedMenuItem = row.staged
          ? `<button type="button" class="sg-btn sg-menu-item" role="menuitem" data-act="remove-staged" data-key="${k}">Remove</button>`
          : `<button type="button" class="sg-btn sg-menu-item" role="menuitem" data-act="ignore-book" data-key="${k}" title="Hide this book from the list (can be restored under Tools &amp; Preferences)">Ignore</button>`;
        const primaryUnlinkedBtn = crMatch
          ? sgBtn('sg-btn-sm sg-btn-primary', `data-act="quick-link" data-key="${k}" data-bookid="${esc(crMatch.bookId)}" title="One-click link to ${esc(crMatch.title)}"`, 'Quick Link')
          : sgBtn('sg-btn-sm sg-btn-primary', `data-act="toggle-link" data-key="${k}"`, isOpen ? 'Close Linker' : 'Link Book');
        actionsHtml =
          primaryUnlinkedBtn +
          `<details class="sg-menu" data-menu-key="${k}">` +
            `<summary class="sg-btn sg-btn-sm sg-menu-btn" title="More book options" aria-label="More options">⋯</summary>` +
            `<div class="sg-menu-pop" role="menu">${toggleLinkItem}${setPagesItem}${unlinkedMenuItem}</div>` +
          `</details>`;
      }

      let linkerHtml = '';
      if (activeLinkKey === row.key) {
        const isChanging = Boolean(m);
        const defaultQuery = [row.title, row.author].filter(Boolean).join(' ');
        const queryValue = searchQueryByKey[row.key] != null ? searchQueryByKey[row.key] : defaultQuery;
        const isSearching = searchingKey === row.key;
        const hasSearched = Object.prototype.hasOwnProperty.call(searchResultsByKey, row.key);
        const results = searchResultsByKey[row.key] || [];
        const crPart = currentReads.length
          ? '<div class="sg-subsec"><strong>Quick link from Current Reads:</strong><div class="sg-chip-list">' +
            currentReads
              .map(
                (cr) => {
                  const isCurrent = isChanging && cr.bookId === m.bookId;
                  return sgBtn('sg-btn-sm', `data-act="pick-cr" data-key="${esc(row.key)}" data-bookid="${esc(cr.bookId)}"${isCurrent ? ' disabled' : ''}`, `${esc(cr.title)}${cr.author ? ' — ' + esc(cr.author) : ''}${isCurrent ? ' (Current)' : ''}`);
                }
              )
              .join('') +
            '</div></div>'
          : '';
        const toReadPart = toReadBooks.length
          ? '<div class="sg-subsec"><strong>Quick link from To-Read:</strong><div class="sg-chip-list">' +
            toReadBooks
              .slice(0, 12)
              .map(
                (tr) => {
                  const isCurrent = isChanging && tr.bookId === m.bookId;
                  return sgBtn('sg-btn-sm', `data-act="pick-cr" data-key="${esc(row.key)}" data-bookid="${esc(tr.bookId)}"${isCurrent ? ' disabled' : ''}`, `${esc(tr.title)}${tr.author ? ' — ' + esc(tr.author) : ''}${isCurrent ? ' (Current)' : ''}`);
                }
              )
              .join('') +
            '</div></div>'
          : '';
        const crHtml = crPart + toReadPart;

        let resHtml = '';
        if (isSearching) {
          resHtml =
            '<div class="sg-searching sg-muted" role="status"><span class="sg-spinner" aria-hidden="true"></span>Searching StoryGraph…</div>';
        } else if (results.length) {
          resHtml =
            `<div class="sg-results${resultsEnterKey === row.key ? ' sg-enter' : ''}">` +
            results
              .map((r) => {
                const isCurrent = isChanging && r.bookId === m.bookId;
                const btnLabel = isCurrent ? 'Current' : isChanging ? 'Switch' : 'Link';
                const resCover = r.coverUrl ? normalizeCoverUrl(r.coverUrl) : '';
                const resThumbHtml = resCover
                  ? `<img class="sg-res-cover" src="${esc(resCover)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />`
                  : '';
                return (
                  `<div class="sg-res-row"><div class="sg-res-info">${resThumbHtml}<div><strong>${esc(r.title)}</strong> <span class="sg-muted">by ${esc(r.author)}${r.pages ? ' · ' + r.pages + ' pp' : ''}${r.format ? ' · ' + esc(r.format) : ''}</span></div></div>` +
                  sgBtn('sg-btn-sm sg-btn-primary', `data-act="pick-res" data-key="${esc(row.key)}" data-bookid="${esc(r.bookId)}"${isCurrent ? ' disabled' : ''}`, btnLabel) +
                  `</div>`
                );
              })
              .join('') +
            '</div>';
        } else if (hasSearched) {
          resHtml =
            `<div class="sg-muted${resultsEnterKey === row.key ? ' sg-enter' : ''}">No matching editions found. Try a shorter title, or paste a StoryGraph book URL below.</div>`;
        }

        const linkerHeadHtml = isChanging
          ? `<span>Change edition for <strong>${esc(row.title)}</strong> <span class="sg-muted">(current: ${esc(m.bookId)}${m.pageCount ? ' · ' + m.pageCount + ' pp' : ''})</span></span>`
          : `<span>Link edition for <strong>${esc(row.title)}</strong></span>`;
        const linkerCloseHtml = sgBtn('sg-btn-sm sg-btn-ghost', `data-act="toggle-link" data-key="${esc(row.key)}" title="Close edition linker"`, 'Close');
        const directBtnLabel = isChanging ? 'Switch ID' : 'Link ID';

        linkerHtml =
          `<div class="sg-linker${linkerEnterKey === row.key ? ' sg-enter' : ''}">` +
            `<div class="sg-linker-head">${linkerHeadHtml}${linkerCloseHtml}</div>` +
            crHtml +
            `<div class="sg-subsec">` +
              `<div class="sg-row">` +
                `<input type="text" class="sg-input" data-role="search-q" data-key="${esc(row.key)}" value="${esc(queryValue)}" placeholder="Search title / author..." />` +
                sgBtn('sg-btn-primary', `data-act="search" data-key="${esc(row.key)}"`, isSearching ? 'Searching…' : 'Search') +
              `</div>` +
              `<label class="sg-muted"><input type="checkbox" data-role="include-audio" data-key="${esc(row.key)}"${includeAudioByKey[row.key] ? ' checked' : ''} /> Include audiobooks</label>` +
              resHtml +
            `</div>` +
            `<div class="sg-subsec sg-row">` +
              `<input type="text" class="sg-input" data-role="direct-id" data-key="${esc(row.key)}" placeholder="Or paste StoryGraph URL / book ID" />` +
              sgBtn('', `data-act="link-direct" data-key="${esc(row.key)}"`, directBtnLabel) +
            `</div>` +
          `</div>`;
      }

      const titleHtml =
        m && m.bookId
          ? `<a class="sg-book-link" href="${BASE_URL}/books/${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Open on The StoryGraph (${esc(row.sdPath)})">${esc(row.title)}<span class="sg-ext" aria-hidden="true">↗</span></a>`
          : `<span class="sg-book-name" title="${esc(row.sdPath)}">${esc(row.title)}</span>`;

      let pctLabel = '';
      if (row.devicePercent !== null) {
        if (!m) {
          pctLabel = `<strong>${row.devicePercent}%</strong>`;
        } else if (row.devicePercent === m.lastSyncedPercent) {
          pctLabel = `<strong>${row.devicePercent}%</strong>`;
        } else if (m.lastSyncedPercent !== null && m.lastSyncedPercent !== undefined) {
          pctLabel = `<span class="sg-muted">${m.lastSyncedPercent}% synced →</span> <strong>${row.devicePercent}%</strong>`;
        } else {
          pctLabel = `<strong>${row.devicePercent}%</strong> <span class="sg-muted">· Not synced</span>`;
        }
      } else if (m) {
        pctLabel = `<span class="sg-muted">Synced ${esc(syncedPct)}</span>`;
      }

      let barHtml = '';
      if (row.devicePercent !== null) {
        const devPct = Math.max(0, Math.min(100, Number(row.devicePercent) || 0));
        const hasSynced = Boolean(m) && m.lastSyncedPercent !== null && m.lastSyncedPercent !== undefined;
        const syncedBarPct = hasSynced ? Math.max(0, Math.min(devPct, Number(m.lastSyncedPercent) || 0)) : 0;
        const prevBar = renderedBarPctByKey[row.key];
        const startDev = prevBar ? prevBar.device : devPct;
        const startSynced = prevBar ? prevBar.synced : syncedBarPct;
        renderedBarPctByKey[row.key] = { device: devPct, synced: syncedBarPct };
        const ahead = Boolean(m) && syncedBarPct < devPct;
        const isDoneBar = Boolean(m) && (m.status === 'read' || (devPct === 100 && syncedBarPct === 100));
        const fillCls = ahead ? ' sg-progress-ahead' : isDoneBar ? ' sg-progress-done' : '';
        const syncedCls = isDoneBar ? ' sg-progress-done' : '';
        const barTip = !m
          ? `On device: ${devPct}% (not linked)`
          : ahead
            ? `On device: ${devPct}% · On StoryGraph: ${hasSynced ? m.lastSyncedPercent + '%' : 'not synced yet'}`
            : `On device: ${devPct}% · Synced to StoryGraph`;
        barHtml =
          `<div class="sg-progress" title="${esc(barTip)}" aria-hidden="true">` +
            `<div class="sg-progress-fill${fillCls}" data-w="${devPct}" style="width:${startDev}%"></div>` +
            (m ? `<div class="sg-progress-synced${syncedCls}" data-w="${syncedBarPct}" style="width:${startSynced}%"></div>` : '') +
          `</div>`;
      }

      const footHtml =
        row.devicePercent !== null || m
          ? `<div class="sg-book-foot">` +
              barHtml +
              `<div class="sg-book-pct">${pctLabel}</div>` +
            `</div>`
          : '';

      let historyHtml = '';
      if (histItems.length > 0) {
        const activeHistSessions = realHistSessions.filter((s) => s.syncStatus !== 'skipped');
        const skippedHistCount = realHistSessions.length - activeHistSessions.length;
        const unsyncedHistCount = getUnsyncedJournalSessions(historyData, row).length;
        const reconcileCount = realHistSessions.filter((s) => s.syncStatus === 'needs_reconciliation').length;
        const isSyntheticOnly = histItems.every((d) => d.synthetic);
        const totalDurSec = activeHistSessions.reduce((sum, s) => sum + (s.durationSeconds || 0), 0);
        const totalDurLabel = formatDurationLabel(totalDurSec);
        const rowsHtml = histItems
          .slice()
          .reverse()
          .map((d) => {
            let dateHeader = formatHumanDate(d.date);
            if (!d.synthetic && d.recordType === 'reading_session' && (d.startTime !== null || d.endTime !== null)) {
              const clockRange = formatSessionTimeRangeLabel(d);
              const period = getTimeOfDayPeriodFromTs(d.startTime ?? d.endTime);
              dateHeader = [dateHeader, clockRange, period].filter(Boolean).join(' · ');
            }
            let metaText = '';
            if (d.isStartMilestone) {
              const stLabel = !m ? '' : d.syncedToJournal ? '<span class="sg-ok">Synced</span>' : '<span class="sg-muted">Start date</span>';
              metaText = ['<strong>Started reading</strong>', stLabel].filter(Boolean).join(' · ');
            } else {
              const pctStr = d.endPercent !== null && d.endPercent !== undefined ? `${d.endPercent}%` : '—';
              const estPages =
                m && m.pageCount > 0 && d.endPercent !== null && d.endPercent !== undefined
                  ? ` (~${Math.round((d.endPercent / 100) * m.pageCount)}/${m.pageCount} pp)`
                  : '';
              const hasTransition =
                !d.synthetic &&
                d.startPercent !== null &&
                d.startPercent !== undefined &&
                d.endPercent !== null &&
                d.endPercent !== undefined;
              const deltaPct =
                d.startPercent !== null && d.startPercent !== undefined && d.endPercent !== null && d.endPercent > d.startPercent
                  ? ` (+${d.endPercent - d.startPercent}%)`
                  : '';
              const progDisplay = hasTransition
                ? `${esc(String(d.startPercent))}% → <strong>${esc(pctStr)}</strong>${esc(estPages)}${esc(deltaPct)}`
                : `<strong>${esc(pctStr)}</strong>${esc(estPages)}${esc(deltaPct)}`;
              const dayDurRaw = formatDurationLabel(d.durationSeconds);
              const dayDur = (d.isSummary || d.recordType === 'legacy_daily_summary') && dayDurRaw ? `${dayDurRaw} total` : dayDurRaw;
              let recordLabel = '';
              if (!d.synthetic) {
                if (d.recordType === 'reading_session') {
                  recordLabel = `<strong>Reading session${d.sessionNumber ? ' ' + d.sessionNumber : ''}</strong>`;
                } else if (d.recordType === 'progress_checkpoint') {
                  recordLabel = '<strong>Progress checkpoint</strong>';
                } else if (d.recordType === 'legacy_daily_summary') {
                  const legCnt = d.legacySessionCount || 0;
                  recordLabel = `<strong>Daily summary${legCnt > 0 ? ' (' + legCnt + ' session' + (legCnt === 1 ? '' : 's') + ')' : ''}</strong>`;
                }
              }
              const sessStr =
                d.synthetic && (d.sessions > 0 || d.pagesTurned > 0)
                  ? [
                      d.sessions > 0 ? `${d.sessions} session${d.sessions === 1 ? '' : 's'}` : '',
                      d.pagesTurned > 0 ? `${d.pagesTurned} pp turned` : ''
                    ]
                      .filter(Boolean)
                      .join(', ')
                  : '';
              let stText = '';
              if (!d.synthetic && d.syncStatus === 'skipped') {
                const sid = esc(d.sessionId);
                const k = esc(row.key);
                stText =
                  `<span class="sg-muted">Skipped</span> ` +
                  sgBtn('sg-btn-sm sg-btn-ghost', `data-act="unskip-session" data-key="${k}" data-sid="${sid}" title="Restore this session so it will be included in StoryGraph sync"`, 'Restore');
              } else if (d.syncStatus === 'needs_reconciliation') {
                stText = '<span class="sg-err">Needs reconciliation</span>';
                if (m) {
                  const sid = esc(d.sessionId);
                  const k = esc(row.key);
                  stText +=
                    ' ' +
                    sgBtn('sg-btn-sm', `data-act="recon-mark" data-key="${k}" data-sid="${sid}" title="The entry is already on StoryGraph: mark this session synced without posting again"`, 'Mark Synced') +
                    sgBtn('sg-btn-sm sg-btn-ghost', `data-act="recon-retry" data-key="${k}" data-sid="${sid}" title="The entry is missing on StoryGraph: re-queue this session so the next sync posts it"`, 'Retry') +
                    sgBtn('sg-btn-sm sg-btn-ghost', `data-act="skip-session" data-key="${k}" data-sid="${sid}" title="Skip this accidental session so it will not post to StoryGraph"`, 'Skip');
                }
              } else if (!d.synthetic && (d.syncedToJournal || d.syncStatus === 'synced')) {
                if (m) stText = '<span class="sg-ok">Journaled</span>';
              } else if (
                !d.synthetic &&
                d.syncStatus !== 'in_flight' &&
                (d.recordType === 'reading_session' || (d.endPercent !== null && d.endPercent > 0))
              ) {
                const sid = esc(d.sessionId);
                const k = esc(row.key);
                const skipBtn = sgBtn('sg-btn-sm sg-btn-ghost', `data-act="skip-session" data-key="${k}" data-sid="${sid}" title="Skip this accidental session so it will not post to StoryGraph"`, 'Skip');
                stText = m ? `<span class="sg-muted">Pending</span> ${skipBtn}` : skipBtn;
              } else if (m && d.synthetic) {
                if (m.status === 'read' && d.endPercent === 100) {
                  stText = '<span class="sg-ok">Finished</span>';
                } else if (d.syncedToJournal) {
                  stText = '<span class="sg-ok">Synced</span>';
                } else if (d.endPercent !== null && d.endPercent > 0) {
                  stText = '<span class="sg-muted">Pending</span>';
                }
              }
              const quoteCountBadge =
                !d.synthetic && Array.isArray(d.quotes) && d.quotes.length > 0
                  ? ` · <span class="sg-pill sg-pill-muted">${d.quotes.length} quote${d.quotes.length === 1 ? '' : 's'}</span>`
                  : '';
              metaText = [
                recordLabel,
                dayDur ? `<strong>${esc(dayDur)}</strong>` : '',
                progDisplay,
                sessStr ? esc(sessStr) : '',
                stText
              ]
                .filter(Boolean)
                .join(' · ') + quoteCountBadge;
            }
            const rowSkippedCls = !d.synthetic && d.syncStatus === 'skipped' ? ' sg-history-skipped' : '';
            return (
              `<div class="sg-history-row${rowSkippedCls}">` +
                `<span class="sg-history-date">${esc(dateHeader)}</span>` +
                `<span class="sg-history-meta">${metaText}</span>` +
              `</div>`
            );
          })
          .join('');
        const matchedQuotes = m && Array.isArray(clippingsCache) ? matchClippingsForBook(clippingsCache, row) : [];
        const matchedCountLabel = Array.isArray(clippingsCache) && matchedQuotes.length > 0 ? ` (${matchedQuotes.length})` : '';
        const quotesBtnHtml = m
          ? `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" data-act="toggle-quotes" data-key="${esc(row.key)}" title="Attach highlights from /My Clippings.txt to journal notes">${activeQuotesKey === row.key ? 'Hide Quotes' : 'Quotes'}${matchedCountLabel}</button>`
          : '';
        let quotesBoxHtml = '';
        if (m && activeQuotesKey === row.key) {
          if (clippingsError) {
            quotesBoxHtml = `<div class="sg-quotes-box sg-muted">${esc(clippingsError)}</div>`;
          } else if (matchedQuotes.length === 0) {
            quotesBoxHtml = `<div class="sg-quotes-box sg-muted">No highlights found for "${esc(row.title)}" in /My Clippings.txt.</div>`;
          } else {
            const pendingQuoteSessions = realHistSessions.filter(
              (s) =>
                !s.syncedToJournal &&
                s.syncStatus !== 'synced' &&
                s.syncStatus !== 'skipped' &&
                (s.recordType === 'reading_session' || (s.endPercent !== null && s.endPercent > 0))
            );
            const selectedSid =
              quoteTargetSidByKey[row.key] && pendingQuoteSessions.some((s) => s.sessionId === quoteTargetSidByKey[row.key])
                ? quoteTargetSidByKey[row.key]
                : (pendingQuoteSessions[pendingQuoteSessions.length - 1] || {}).sessionId || '';
            if (selectedSid) quoteTargetSidByKey[row.key] = selectedSid;
            const selectedSess = pendingQuoteSessions.find((s) => s.sessionId === selectedSid) || null;
            const targetSelectHtml =
              pendingQuoteSessions.length > 0
                ? `<div class="sg-row" style="margin-bottom:6px"><span class="sg-muted">Attach to:</span><select class="sg-select" data-role="quote-target-sid" data-key="${esc(row.key)}">` +
                  pendingQuoteSessions
                    .map(
                      (s) =>
                        `<option value="${esc(s.sessionId)}"${s.sessionId === selectedSid ? ' selected' : ''}>${esc(formatHumanDate(s.date))}${s.sessionNumber ? ' · Session ' + s.sessionNumber : ''}${s.endPercent !== null && s.endPercent !== undefined ? ' (' + s.endPercent + '%)' : ''}</option>`
                    )
                    .join('') +
                  `</select></div>`
                : `<div class="sg-muted" style="margin-bottom:6px">No pending sessions — click <strong>Post</strong> to add a highlight directly to your StoryGraph journal.</div>`;
            const quotesHelpHtml =
              `<div class="sg-muted" style="margin-bottom:4px">Quotes are saved as notes in your StoryGraph Reading Journal — click <strong>Open Journal ↗</strong> to view them.</div>`;
            const quoteRowsHtml = matchedQuotes
              .map((c) => {
                const isAttached = Boolean(selectedSess && Array.isArray(selectedSess.quotes) && selectedSess.quotes.includes(c.text));
                const isPosted = Boolean(m && Array.isArray(m.postedClipIds) && m.postedClipIds.includes(c.clipId));
                const metaParts = [c.date ? formatHumanDate(c.date) : '', c.page ? `p. ${c.page}` : ''].filter(Boolean).join(' · ');
                const preview = c.text.length > 180 ? c.text.slice(0, 177) + '…' : c.text;
                const attachBtn = selectedSess
                  ? sgBtn(isAttached ? 'sg-btn-sm sg-btn-primary' : 'sg-btn-sm', `data-act="toggle-quote" data-key="${esc(row.key)}" data-cid="${esc(c.clipId)}"`, isAttached ? 'Attached ✓' : 'Attach')
                  : '';
                const postBtn = sgBtn(
                  isPosted ? 'sg-btn-sm' : 'sg-btn-sm sg-btn-ghost',
                  `data-act="post-quote" data-key="${esc(row.key)}" data-cid="${esc(c.clipId)}" title="${isPosted ? 'Already posted to StoryGraph Reading Journal — click to post again' : 'Post this highlight directly to StoryGraph Reading Journal'}"`,
                  isPosted ? 'Posted ✓' : 'Post'
                );
                return (
                  `<div class="sg-quote-row">` +
                    `<div class="sg-quote-text">${metaParts ? `<div class="sg-muted">${esc(metaParts)}</div>` : ''}“${esc(preview.replace(/^[“"]+|[”"]+$/g, ''))}”</div>` +
                    `<div class="sg-row" style="flex-shrink:0">${attachBtn}${postBtn}</div>` +
                  `</div>`
                );
              })
              .join('');
            quotesBoxHtml = `<div class="sg-quotes-box">${quotesHelpHtml}${targetSelectHtml}${quoteRowsHtml}</div>`;
          }
        }
        const journalLinkHtml = m
          ? `<a class="sg-journal-link" href="${BASE_URL}/journal?book_id=${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Open this book's Reading Journal on StoryGraph">Open Journal<span class="sg-ext" aria-hidden="true">↗</span></a>`
          : '';
        const reviewLinkHtml =
          m && m.status === 'read'
            ? `<a class="sg-journal-link" href="${BASE_URL}/books/${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Rate or review this book on The StoryGraph">Rate / Review<span class="sg-ext" aria-hidden="true">↗</span></a>`
            : '';
        const cleanJournalBtnHtml = m
          ? sgBtn('sg-btn-sm sg-btn-ghost', `data-act="clean-journal" data-key="${esc(row.key)}" title="Scan and clean stray 0% or duplicate 100% entries in this book's StoryGraph journal"`, 'Clean Journal')
          : '';
        const syncJournalBtnHtml =
          m && unsyncedHistCount > 0
            ? sgBtn('sg-btn-sm', `data-act="sync-journal" data-key="${esc(row.key)}" title="Post unsynced reading sessions to StoryGraph Reading Journal"`, `Sync Journal (${unsyncedHistCount})`)
            : '';
        const histBtnHtml =
          journalLinkHtml || reviewLinkHtml || quotesBtnHtml || cleanJournalBtnHtml || syncJournalBtnHtml
            ? `<div class="sg-history-foot"><div class="sg-row">${journalLinkHtml}${reviewLinkHtml}</div><div class="sg-row">${quotesBtnHtml}${cleanJournalBtnHtml}${syncJournalBtnHtml}</div></div>`
            : '';
        const unsyncedBadge =
          reconcileCount > 0
            ? `<span class="sg-pill sg-pill-pending">${reconcileCount} needs reconciliation</span>`
            : m && unsyncedHistCount > 0
              ? `<span class="sg-pill sg-pill-pending">${unsyncedHistCount} unsynced</span>`
              : '';
        const dayCount = isSyntheticOnly
          ? histItems.length
          : realHistDays.length || new Set(realHistSessions.map((s) => s.date)).size;
        const totalSessCount = activeHistSessions.reduce(
          (sum, s) =>
            sum +
            (s.recordType === 'reading_session'
              ? 1
              : s.recordType === 'legacy_daily_summary'
                ? Math.max(1, s.legacySessionCount || 1)
                : 0),
          0
        );
        const durWord = totalDurSec > 0 && (row.durationSeconds || 0) > totalDurSec + 30 ? 'logged' : 'total';
        const skippedNote = skippedHistCount > 0 ? ` · ${skippedHistCount} skipped` : '';
        const sessSummary = isSyntheticOnly
          ? row.sessions > 0
            ? ` · ${row.sessions} session${row.sessions === 1 ? '' : 's'}`
            : ''
          : (totalSessCount > 0
              ? ` · ${totalSessCount} session${totalSessCount === 1 ? '' : 's'}${totalDurLabel ? ' · ' + totalDurLabel + ' ' + durWord : ''}`
              : totalDurLabel
                ? ` · ${totalDurLabel} ${durWord}`
                : '') + skippedNote;
        const histDayLabel = `${dayCount} day${dayCount === 1 ? '' : 's'}`;
        const paceNote = pace ? ` · ${pace.summary}` : '';
        const histFullText = `Reading history · ${histDayLabel}${sessSummary}${paceNote}`;
        historyHtml =
          `<details class="sg-history" data-history-key="${esc(row.key)}"${historyOpenByKey[row.key] ? ' open' : ''}>` +
            `<summary class="sg-history-sum"><span class="sg-history-label" title="${esc(histFullText)}"><span class="sg-history-prefix">Reading history · </span>${histDayLabel}<span class="sg-history-extra">${esc(sessSummary + paceNote)}</span></span>${unsyncedBadge}</summary>` +
            `<div class="sg-history-list">${rowsHtml}${histBtnHtml}${quotesBoxHtml}</div>` +
          `</details>`;
      } else if (m && m.bookId && m.status === 'read') {
        historyHtml =
          `<div class="sg-history-foot" style="border-top:1px dashed var(--b);padding-top:6px"><a class="sg-journal-link" href="${BASE_URL}/books/${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Rate or review this book on The StoryGraph">Rate / Review<span class="sg-ext" aria-hidden="true">↗</span></a></div>`;
      }

      const coverUrl = m && m.coverUrl ? normalizeCoverUrl(m.coverUrl) : '';
      const monogram = bookMonogram(row.title);
      const pageCount = resolveBookPageCount(row);
      const pageThick = computeBookPageThickness(pageCount);
      const pageCountSuffix = pageCount > 0 ? ` (${pageCount} pp)` : '';
      const pageVars = `--sg-pages:${pageThick.shelfPx}px;--sg-case-pages:${pageThick.casePx}px;--sg-list-pages:${pageThick.listPx}px`;
      const pageDataAttrs = ` data-pages="${pageCount}"${pageThick.isEstimated ? ' data-pages-estimated="true"' : ''}`;
      const coverWrapCls = 'sg-cover-wrap' + (coverUrl ? '' : ' sg-cover-empty');
      const coverInnerHtml = coverUrl
        ? `<img class="sg-cover-img" src="${esc(coverUrl)}" alt="${esc(row.title)} cover" loading="lazy" decoding="async" referrerpolicy="no-referrer" /><span class="sg-cover-ph sg-cover-ph-hidden" aria-hidden="true">${esc(monogram)}</span>`
        : `<span class="sg-cover-ph" title="${m ? 'Book cover loads on Pull Status or Sync' : 'Link to StoryGraph to show book cover'}">${esc(monogram)}</span>`;
      const coverHtml =
        m && m.bookId
          ? `<a class="${coverWrapCls}" href="${BASE_URL}/books/${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(row.title)}${esc(pageCountSuffix)} on The StoryGraph">${coverInnerHtml}</a>`
          : `<div class="${coverWrapCls}">${coverInnerHtml}</div>`;

      const asSpine = Boolean(opts && opts.asSpine);
      const isSpineOpen =
        asSpine && (selectedSpineKey === row.key || activeLinkKey === row.key || Boolean(historyOpenByKey[row.key]));
      const isShelfCard = !asSpine && activeLinkKey !== row.key && !historyOpenByKey[row.key];
      let spinePrefixHtml = '';
      if (asSpine) {
        const sp = computeBookSpineStyle(row);
        const spineStyle = `--sp-bg:${sp.bg};--sp-accent:${sp.accent};--sp-fg:${sp.text};--sp-foil:${sp.foil}`;
        const spineTip = `${row.title || 'Untitled'}${row.author ? ' — ' + row.author : ''}${pageCountSuffix}`;
        const fbHtml =
          `<span class="sg-case-cover-fb${coverUrl ? ' sg-cover-ph-hidden' : ''}">` +
            `<span class="sg-case-fb-title">${esc(row.title)}</span>` +
            (row.author ? `<span class="sg-case-fb-author">${esc(row.author)}</span>` : '') +
          `</span>`;
        const tileInnerHtml = coverUrl
          ? `<img class="sg-case-cover-img" src="${esc(coverUrl)}" alt="${esc(row.title)} cover" loading="lazy" decoding="async" referrerpolicy="no-referrer" />${fbHtml}`
          : fbHtml;
        const peekMeta = [
          pageCount > 0 ? `${pageCount} pp` : '',
          syncedPct !== '—' ? syncedPct : '100%',
          dateRange || 'Read'
        ].filter(Boolean).join(' · ');
        spinePrefixHtml =
          `<button type="button" class="sg-spine${isSpineOpen ? ' sg-spine-active' : ''}${needsAction ? ' sg-spine-needs-sync' : ''}"` +
            ` data-spine-key="${esc(row.key)}"${pageDataAttrs} aria-expanded="${isSpineOpen ? 'true' : 'false'}"` +
            ` title="${esc(spineTip)}" style="${spineStyle}">` +
            `<span class="sg-book-back sg-spine-back" aria-hidden="true"></span>` +
            `<span class="sg-book-pages-top sg-spine-pages-top" aria-hidden="true"></span>` +
            `<span class="sg-book-pages sg-spine-pages" aria-hidden="true"></span>` +
            `<span class="sg-spine-face">${tileInnerHtml}</span>` +
          `</button>` +
          `<div class="sg-spine-peek" aria-hidden="true">` +
            `<div class="sg-peek-info">` +
              `<div class="sg-peek-title">${esc(row.title)}</div>` +
              (row.author ? `<div class="sg-peek-author">${esc(row.author)}</div>` : '') +
              `<div class="sg-peek-meta">${esc(peekMeta)}</div>` +
            `</div>` +
          `</div>`;
      }
      const spineCloseHtml = asSpine
        ? `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost sg-spine-close" data-spine-close="${esc(row.key)}" title="Put book back on shelf" aria-label="Close">✕</button>`
        : '';

      return (
        `<div class="sg-book${asSpine ? ' sg-spine-item' : ''}${isSpineOpen ? ' sg-spine-open' : ''}${isShelfCard ? ' sg-shelf-card' : ''}${activeLinkKey === row.key ? ' sg-linking' : ''}${historyOpenByKey[row.key] ? ' sg-history-open' : ''}${hasHint ? ' sg-has-hint' : ''}${needsAction ? ' sg-needs-sync' : ''}${flashKey === row.key ? ' sg-flash' : ''}" data-book-key="${esc(row.key)}" style="${pageVars}">` +
          spinePrefixHtml +
          `<div class="sg-book-top">` +
            `<div class="sg-cover-stage"${pageDataAttrs}><span class="sg-book-back" aria-hidden="true"></span><span class="sg-book-pages-top" aria-hidden="true"></span><span class="sg-book-pages" aria-hidden="true"></span>${coverHtml}</div>` +
            `<div class="sg-shelf-plank" aria-hidden="true"></div>` +
            `<div class="sg-book-main">` +
              `<div class="sg-book-head">` +
                `<div class="sg-book-title-wrap">${titleHtml} ${pill}${datesPill ? ' ' + datesPill : ''}${statusExtraPills ? ' ' + statusExtraPills : ''}</div>` +
                spineCloseHtml +
              `</div>` +
              `<div class="sg-book-meta" title="${esc(metaTitle)}">${metaLine || esc(row.sdPath)}</div>` +
              footHtml +
            `</div>` +
            `<div class="sg-book-actions">${actionsHtml}</div>` +
          `</div>` +
          historyHtml +
          linkerHtml +
        `</div>`
      );
    }

    function renderReadBookcase(items) {
      if (!items || items.length === 0) return '';
      const { years, hasUndated, counts } = groupReadRowsByYear(items);
      if (readBookcaseYear !== 'all' && !(counts[readBookcaseYear] > 0)) {
        readBookcaseYear = 'all';
      }
      const showYearBar = years.length >= 2 || (years.length >= 1 && hasUndated);
      let yearBarHtml = '';
      if (showYearBar) {
        const chipOrder = ['all', ...years, ...(hasUndated ? ['undated'] : [])];
        yearBarHtml =
          `<div class="sg-case-years" role="group" aria-label="Filter read bookcase by year">` +
            chipOrder
              .map((yr) => {
                const lbl = yr === 'all' ? 'All' : yr === 'undated' ? 'Undated' : yr;
                const active = readBookcaseYear === yr;
                return `<button type="button" class="sg-tab${active ? ' sg-tab-active' : ''}" data-read-year="${esc(yr)}" aria-pressed="${active ? 'true' : 'false'}">${esc(lbl)} (${counts[yr] || 0})</button>`;
              })
              .join('') +
          `</div>`;
      }
      const filteredItems =
        readBookcaseYear === 'all' ? items : items.filter((r) => getRowFinishYear(r) === readBookcaseYear);
      const total = filteredItems.length;
      if (total === 0) return yearBarHtml;
      const visibleCount = Math.min(total, readBookcaseLimit);
      const visible = filteredItems.slice(0, visibleCount);
      const shelves = [];
      for (let i = 0; i < visible.length; i += READ_SPINES_PER_SHELF) {
        const chunk = visible.slice(i, i + READ_SPINES_PER_SHELF);
        const decorHtml = chunk.length < READ_SPINES_PER_SHELF ? renderCaseDecorHtml() : '';
        shelves.push(
          `<div class="sg-case-shelf">` +
            `<div class="sg-case-row">${chunk.map((row) => renderBookCard(row, { asSpine: true })).join('')}${decorHtml}</div>` +
            `<div class="sg-case-plank" aria-hidden="true"></div>` +
          `</div>`
        );
      }
      const moreHtml =
        total > visibleCount
          ? `<div class="sg-case-more">` +
              `<span class="sg-muted">Showing ${visibleCount} of ${total} read books</span>` +
              `<div class="sg-row">` +
                `<button type="button" class="sg-btn sg-btn-sm" data-read-more="page">Show ${Math.min(READ_BOOKCASE_PAGE_SIZE, total - visibleCount)} more</button>` +
                `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" data-read-more="all">Show all (${total})</button>` +
              `</div>` +
            `</div>`
          : '';
      return yearBarHtml + shelves.join('') + moreHtml;
    }

    function findBookCardEl(listEl, key) {
      if (!listEl || !key) return null;
      for (const el of listEl.querySelectorAll('.sg-book')) {
        if (el.getAttribute('data-book-key') === key) return el;
      }
      return null;
    }

    function animateProgressBars(listEl) {
      if (!listEl) return;
      const bars = [];
      for (const el of listEl.querySelectorAll('.sg-progress-fill, .sg-progress-synced')) {
        const target = el.getAttribute('data-w');
        if (target === null || target === undefined || target === '') continue;
        const targetWidth = `${target}%`;
        if (el.style && el.style.width !== targetWidth) {
          bars.push({ el, targetWidth });
        }
      }
      if (bars.length === 0) return;
      const apply = () => {
        for (const item of bars) {
          if (item.el && item.el.style) item.el.style.width = item.targetWidth;
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => requestAnimationFrame(apply));
      } else {
        apply();
      }
    }

    function focusLinkerUi(key) {
      const run = () => {
        const listEl = $('#sg-books-list');
        const card = findBookCardEl(listEl, key);
        if (!card) return;
        if (typeof card.closest === 'function') {
          const sec = card.closest('details.sg-section');
          if (sec) sec.open = true;
        }
        const linker = card.querySelector('.sg-linker');
        const qInp = Array.from(card.querySelectorAll('input')).find(
          (el) => el.getAttribute('data-role') === 'search-q'
        );
        if (qInp && typeof qInp.focus === 'function') {
          try {
            qInp.focus({ preventScroll: true });
          } catch (_) {
            qInp.focus();
          }
        }
        let scrollTarget = card;
        let scrollBlock = 'center';
        if (
          linker &&
          typeof card.getBoundingClientRect === 'function' &&
          typeof window !== 'undefined' &&
          typeof window.innerHeight === 'number'
        ) {
          const rect = card.getBoundingClientRect();
          if (rect.height > window.innerHeight * 0.85) {
            scrollTarget = linker;
            scrollBlock = 'start';
          }
        }
        if (scrollTarget && typeof scrollTarget.scrollIntoView === 'function') {
          scrollTarget.scrollIntoView({ behavior: 'smooth', block: scrollBlock });
        } else if (linker && typeof linker.scrollIntoView === 'function') {
          linker.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run);
      } else {
        run();
      }
    }

    function wireBookDetails(listEl) {
      if (!listEl) return;
      for (const det of listEl.querySelectorAll('details')) {
        det.addEventListener('toggle', () => {
          const sec = det.getAttribute('data-section');
          if (sec) sectionOpenState[sec] = Boolean(det.open);
          const hKey = det.getAttribute('data-history-key');
          if (hKey) {
            historyOpenByKey[hKey] = Boolean(det.open);
            const card = typeof det.closest === 'function' ? det.closest('.sg-book') : null;
            if (card && card.classList) {
              card.classList.toggle('sg-history-open', Boolean(det.open));
              card.classList.toggle(
                'sg-shelf-card',
                !card.classList.contains('sg-spine-item') &&
                  !card.classList.contains('sg-linking') &&
                  !card.classList.contains('sg-history-open')
              );
              if (det.open) {
                card.classList.add('sg-expanding');
                const expandTimer = setTimeout(() => {
                  if (card.classList) card.classList.remove('sg-expanding');
                }, 300);
                if (expandTimer && typeof expandTimer.unref === 'function') expandTimer.unref();
                const scrollToExpanded = () => {
                  if (typeof card.scrollIntoView !== 'function') return;
                  const rect = typeof card.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : null;
                  const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0;
                  if (!rect || !vh || bookViewMode === 'shelf' || rect.top < 16 || rect.bottom > vh - 16) {
                    const block = rect && vh && rect.height > vh - 32 ? 'start' : 'center';
                    card.scrollIntoView({ behavior: 'smooth', block });
                  }
                };
                if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scrollToExpanded);
                else scrollToExpanded();
              } else {
                card.classList.remove('sg-expanding');
                if (bookViewMode === 'shelf') {
                  const scrollOnCollapse = () => {
                    if (typeof card.scrollIntoView !== 'function') return;
                    const rect = typeof card.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : null;
                    const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0;
                    if (rect && vh && (rect.top < 16 || rect.bottom > vh - 16)) {
                      card.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                    }
                  };
                  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(scrollOnCollapse);
                  else scrollOnCollapse();
                }
              }
            }
          }
          const menuKey = det.getAttribute('data-menu-key');
          if (menuKey) {
            if (det.open) closeOpenMenus(det);
            setMenuOpenClasses(det, Boolean(det.open));
          }
        });
      }
    }

    function renderBooks(opts = {}) {
      const listEl = $('#sg-books-list');
      const allRows = opts && opts.reuseRows && cachedBookRows ? cachedBookRows : (cachedBookRows = buildBookRows());
      renderHeaderStats(allRows);
      if (!listEl) return;
      syncViewToggle();
      const anchorKey = opts && opts.anchorKey ? opts.anchorKey : null;
      let prevTop = null;
      if (anchorKey) {
        const prevEl = findBookCardEl(listEl, anchorKey);
        if (prevEl && typeof prevEl.getBoundingClientRect === 'function') {
          prevTop = prevEl.getBoundingClientRect().top;
        }
      }

      if (allRows.length === 0) {
        listEl.innerHTML =
          '<div class="sg-empty-card">' +
            '<strong>Get started with StoryGraph Sync</strong>' +
            '<div class="sg-muted">1. Connect your StoryGraph cookies in <strong>Account Settings</strong>.<br/>2. Open a book on your e-reader, read a few pages, and exit back to Home — or pick any existing book from your SD card below.<br/>3. Link the edition and click <strong>Sync All</strong>.</div>' +
            '<div class="sg-row">' +
              '<button type="button" class="sg-btn sg-btn-sm sg-btn-primary" data-empty-act="open-account">Open Account Settings</button>' +
              '<button type="button" class="sg-btn sg-btn-sm" data-empty-act="open-sd">Browse SD Library</button>' +
            '</div>' +
          '</div>';
        linkerEnterKey = null;
        resultsEnterKey = null;
        flashKey = null;
        return;
      }

      const filtered = filterAndSortBookRows(allRows, {
        filter: activeFilter,
        query: bookSearchQuery,
        sort: bookSort
      });

      const quickMatches =
        (activeFilter === 'all' || activeFilter === 'unlinked' || activeFilter === 'to-read') && !bookSearchQuery.trim()
          ? findAllCurrentReadMatches(allRows, getQuickLinkCandidates())
          : [];
      const quickBarHtml =
        quickMatches.length >= 2
          ? `<div class="sg-quick-bar"><span><strong>${quickMatches.length} unlinked books</strong> match your StoryGraph shelves.</span><button type="button" class="sg-btn sg-btn-sm sg-btn-primary" data-quick-all="1">Quick Link All (${quickMatches.length})</button></div>`
          : '';

      if (filtered.length === 0) {
        const qTrim = bookSearchQuery.trim();
        if (activeFilter === 'to-read' && !qTrim) {
          listEl.innerHTML =
            quickBarHtml +
            `<div class="sg-empty-card sg-empty-inline"><span class="sg-muted">No books in To Be Read yet.</span>` +
            `<div class="sg-row" style="justify-content:center">` +
              `<button type="button" class="sg-btn sg-btn-sm sg-btn-primary" data-empty-act="fetch-toread">Fetch To-Read</button>` +
              `<button type="button" class="sg-btn sg-btn-sm" data-empty-act="open-sd">Browse SD Library</button>` +
              `<button type="button" class="sg-btn sg-btn-sm" data-empty-act="reset-filter">Show all books</button>` +
            `</div></div>`;
        } else {
          const msg = qTrim
            ? `No books match "${esc(qTrim)}".`
            : 'No books in this category.';
          listEl.innerHTML =
            `<div class="sg-empty-card sg-empty-inline"><span class="sg-muted">${msg}</span>` +
            `<button type="button" class="sg-btn sg-btn-sm" data-empty-act="reset-filter">${qTrim ? 'Clear search' : 'Show all books'}</button></div>`;
        }
        linkerEnterKey = null;
        resultsEnterKey = null;
        flashKey = null;
        return;
      }

      if (activeFilter === 'all' && !bookSearchQuery.trim()) {
        const readingRows = filtered.filter((r) => classifyBookRow(r) === 'reading');
        const toReadRows = filtered.filter((r) => classifyBookRow(r) === 'to-read');
        const unlinkedRows = filtered.filter((r) => classifyBookRow(r) === 'unlinked');
        const readRows = filtered.filter((r) => classifyBookRow(r) === 'read');
        const dnfRows = filtered.filter((r) => classifyBookRow(r) === 'dnf');
        const unlinkedPriority = unlinkedRows.some((r) => r.staged);
        const toReadSec = {
          key: 'to-read',
          label: 'To Be Read',
          items: toReadRows,
          open: sectionOpenState['to-read'] !== false
        };
        const readSec = {
          key: 'read',
          label: 'Read',
          items: readRows,
          open:
            sectionOpenState.read === null
              ? readingRows.length === 0 && toReadRows.length === 0 && unlinkedRows.length === 0
              : Boolean(sectionOpenState.read)
        };
        const dnfSec = {
          key: 'dnf',
          label: 'Did Not Finish',
          items: dnfRows,
          open:
            sectionOpenState.dnf === null
              ? readingRows.length === 0 && toReadRows.length === 0 && unlinkedRows.length === 0 && readRows.length === 0
              : Boolean(sectionOpenState.dnf)
        };
        const sections = unlinkedPriority
          ? [
              { key: 'unlinked', label: 'Unlinked & From SD', items: unlinkedRows, open: sectionOpenState.unlinked !== false },
              { key: 'reading', label: 'Currently Reading', items: readingRows, open: sectionOpenState.reading !== false },
              toReadSec,
              readSec,
              dnfSec
            ]
          : [
              { key: 'reading', label: 'Currently Reading', items: readingRows, open: sectionOpenState.reading !== false },
              toReadSec,
              { key: 'unlinked', label: 'Unlinked & From SD', items: unlinkedRows, open: sectionOpenState.unlinked !== false },
              readSec,
              dnfSec
            ];

        listEl.innerHTML =
          quickBarHtml +
          sections
          .filter((s) => s.items.length > 0)
          .map((s) => {
            const isReadCase = s.key === 'read';
            const bodyCls = isReadCase ? 'sg-section-body sg-bookcase' : 'sg-section-body';
            const bodyHtml = isReadCase ? renderReadBookcase(s.items) : s.items.map(renderBookCard).join('');
            return (
              `<details class="sg-section" data-section="${s.key}"${s.open ? ' open' : ''}>` +
                `<summary class="sg-section-sum"><span class="sg-section-title">${s.label}</span><span class="sg-section-count">${s.items.length}</span></summary>` +
                `<div class="${bodyCls}">${bodyHtml}</div>` +
              `</details>`
            );
          })
          .join('');

        wireBookDetails(listEl);
      } else if (activeFilter === 'read' && !bookSearchQuery.trim()) {
        listEl.innerHTML = `<div class="sg-shelf-grid sg-bookcase">${renderReadBookcase(filtered)}</div>`;
        wireBookDetails(listEl);
      } else {
        listEl.innerHTML = quickBarHtml + `<div class="sg-shelf-grid">${filtered.map(renderBookCard).join('')}</div>`;
        wireBookDetails(listEl);
      }

      if (busyLock) {
        for (const btn of listEl.querySelectorAll('button')) {
          if (!btn.disabled) {
            btn.dataset.sgWasEnabled = '1';
            btn.disabled = true;
          }
        }
      }

      const scrollToKey = opts && opts.scrollToKey ? opts.scrollToKey : null;
      const scrollBlock = (opts && opts.scrollBlock) || 'nearest';
      const forceScroll = Boolean(opts && opts.forceScroll);
      linkerEnterKey = null;
      resultsEnterKey = null;
      flashKey = null;
      animateProgressBars(listEl);

      if (anchorKey && prevTop !== null && typeof window !== 'undefined' && typeof window.scrollBy === 'function') {
        const nextEl = findBookCardEl(listEl, anchorKey);
        if (nextEl && typeof nextEl.getBoundingClientRect === 'function') {
          const nextTop = nextEl.getBoundingClientRect().top;
          if (Math.abs(nextTop - prevTop) > 1) {
            window.scrollBy(0, nextTop - prevTop);
          }
        }
      } else if (scrollToKey) {
        const runScroll = () => {
          const curList = $('#sg-books-list');
          const targetEl = findBookCardEl(curList, scrollToKey);
          if (targetEl && typeof targetEl.scrollIntoView === 'function') {
            let shouldScroll = forceScroll;
            if (!shouldScroll) {
              if (typeof targetEl.getBoundingClientRect === 'function' && typeof window !== 'undefined' && typeof window.innerHeight === 'number') {
                const rect = targetEl.getBoundingClientRect();
                shouldScroll = rect.top < 0 || rect.bottom > window.innerHeight;
              } else {
                shouldScroll = true;
              }
            }
            if (shouldScroll) {
              targetEl.scrollIntoView({ behavior: 'smooth', block: scrollBlock });
            }
          }
        };
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(runScroll);
        } else {
          runScroll();
        }
      }
    }

    async function loadSdFolder(dirPath) {
      if (sdBrowserLoading) return;
      const target = dirPath && String(dirPath).startsWith('/') ? String(dirPath).replace(/\/+$/, '') || '/' : '/';
      sdBrowserLoading = true;
      sdBrowserError = '';
      renderSdBrowser();
      try {
        const res = await fetch('/api/files?path=' + enc(target), { cache: 'no-store' });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        if (!Array.isArray(data)) throw new Error('Unexpected /api/files response');
        sdBrowserPath = target;
        sdBrowserEntries = filterAndSortSdEntries(data);
        sdBrowserLoaded = true;
      } catch (err) {
        sdBrowserError = errMsg(err);
        setBanner(`Could not list SD folder ${target}: ${sdBrowserError}`, 'err');
      } finally {
        sdBrowserLoading = false;
        renderSdBrowser();
      }
    }

    function renderSdBrowser() {
      const badge = $('#sg-sd-badge');
      if (badge) {
        badge.textContent = sdBrowserLoading
          ? `loading ${sdBrowserPath}...`
          : sdBrowserLoaded
            ? sdBrowserPath
            : 'expand to pick older/finished books';
      }
      const box = $('#sg-sd-browser');
      if (!box) return;

      const segs = sdBrowserPath === '/' ? [] : sdBrowserPath.slice(1).split('/').filter(Boolean);
      const crumbs = [
        `<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="/">/</button>`
      ];
      let acc = '';
      for (const seg of segs) {
        acc += '/' + seg;
        crumbs.push(
          `<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="${esc(acc)}">${esc(seg)}</button>`
        );
      }

      const upTarget = parentSdPath(sdBrowserPath);
      const barHtml =
        `<div class="sg-sd-bar">` +
          `<div class="sg-sd-crumbs">${crumbs.join('')}</div>` +
          `<div class="sg-row">` +
            `<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="${esc(upTarget)}" ${sdBrowserPath === '/' || sdBrowserLoading ? 'disabled' : ''}>Up</button>` +
            `<button type="button" class="sg-btn" data-sd-act="reload" ${sdBrowserLoading ? 'disabled' : ''}>Reload</button>` +
          `</div>` +
        `</div>`;

      let bodyHtml = '';
      if (sdBrowserLoading) {
        bodyHtml = `<p class="sg-muted">Loading ${esc(sdBrowserPath)}...</p>`;
      } else if (sdBrowserError) {
        bodyHtml = `<p class="sg-err">Failed to read folder: ${esc(sdBrowserError)}</p>`;
      } else if (!sdBrowserLoaded) {
        bodyHtml = `<p class="sg-muted">Expand to load folders from your SD card.</p>`;
      } else if (sdBrowserEntries.length === 0) {
        bodyHtml = `<p class="sg-muted">No subfolders or supported books in this folder.</p>`;
      } else {
        const qNorm = sdFilterQuery.trim().toLowerCase();
        const itemRows = [];
        for (const entry of sdBrowserEntries) {
          const fullPath = joinSdPath(sdBrowserPath, entry.name);
          if (entry.isDirectory) {
            if (qNorm && !String(entry.name || '').toLowerCase().includes(qNorm)) continue;
            itemRows.push(
              `<div class="sg-sd-row">` +
                `<button type="button" class="sg-btn sg-sd-dir" data-sd-act="open-dir" data-path="${esc(fullPath)}">📁 ${esc(entry.name)}</button>` +
                `<span class="sg-muted">Folder</span>` +
              `</div>`
            );
            continue;
          }
          const meta = extractFilenameMeta(fullPath);
          const mapped = Boolean(
            findMappingForBook(mapData, {
              sdPath: fullPath,
              documentHash: '',
              normFilename: meta.normFilename,
              normTitle: meta.normTitle,
              normAuthor: meta.normAuthor
            })
          );
          if (sdHideLinked && mapped) continue;
          if (
            qNorm &&
            !String(entry.name || '').toLowerCase().includes(qNorm) &&
            !String(meta.title || '').toLowerCase().includes(qNorm) &&
            !String(meta.author || '').toLowerCase().includes(qNorm)
          ) {
            continue;
          }
          const ignored =
            !mapped &&
            isBookIgnored(mapData, {
              sdPath: fullPath,
              normFilename: meta.normFilename,
              documentHash: ''
            });
          const inList = outboxBooks.has(fullPath) || stagedBooks.has(fullPath);
          let ctrlHtml = '';
          if (mapped) {
            ctrlHtml = `<span class="sg-pill sg-pill-done">Linked</span>`;
          } else if (ignored) {
            ctrlHtml = `<div class="sg-row"><span class="sg-pill sg-pill-muted">Ignored</span><button type="button" class="sg-btn sg-btn-sm" data-sd-act="unignore-book" data-path="${esc(fullPath)}">Restore</button></div>`;
          } else if (inList) {
            ctrlHtml = `<button type="button" class="sg-btn" data-sd-act="add-book" data-path="${esc(fullPath)}">Open Linker</button>`;
          } else {
            ctrlHtml = `<button type="button" class="sg-btn sg-btn-primary" data-sd-act="add-book" data-path="${esc(fullPath)}">Add &amp; Link</button>`;
          }
          itemRows.push(
            `<div class="sg-sd-row">` +
              `<div><strong>${esc(meta.title)}</strong>${meta.author ? ' <span class="sg-muted">by ' + esc(meta.author) + '</span>' : ''}</div>` +
              ctrlHtml +
            `</div>`
          );
        }
        bodyHtml =
          itemRows.length > 0
            ? `<div class="sg-sd-list">${itemRows.join('')}</div>`
            : `<p class="sg-muted">No items match current filter in this folder.</p>`;
      }

      const noteHtml =
        `<div class="sg-muted">Pick any book on your SD card to link and Mark Read, or pre-link before your next reading session. Progress % for untouched books appears after you open &amp; exit the book once on your e-reader.</div>`;

      box.innerHTML = noteHtml + barHtml + bodyHtml;

      if (busyLock) {
        for (const btn of box.querySelectorAll('button')) {
          if (!btn.disabled) {
            btn.dataset.sgWasEnabled = '1';
            btn.disabled = true;
          }
        }
      }
    }

    function renderIgnoredBooks() {
      const ignored = mapData && mapData.ignored && typeof mapData.ignored === 'object' ? mapData.ignored : {};
      const entries = Object.entries(ignored)
        .filter(([, entry]) => entry && typeof entry === 'object')
        .sort((a, b) => String((a[1] && a[1].title) || a[0]).localeCompare(String((b[1] && b[1].title) || b[0])));
      const countEl = $('#sg-ignored-count');
      if (countEl) countEl.textContent = `(${entries.length})`;
      const listEl = $('#sg-ignored-list');
      if (!listEl) return;
      if (entries.length === 0) {
        listEl.innerHTML =
          '<div class="sg-muted">No ignored books. Click Ignore on any unlinked book to hide samples, manuals, or non-books without deleting files on your SD card.</div>';
        return;
      }
      const rowsHtml = entries
        .map(([key, entry]) => {
          const sdPath = String(entry.sdPath || key);
          const meta = extractFilenameMeta(sdPath);
          const title = entry.title || meta.title || sdPath;
          const author = entry.author || meta.author || '';
          return (
            `<div class="sg-res-row">` +
              `<div><strong>${esc(title)}</strong>${author ? ' <span class="sg-muted">by ' + esc(author) + '</span>' : ''} <span class="sg-muted">· ${esc(sdPath)}</span></div>` +
              `<button type="button" class="sg-btn sg-btn-sm" data-ign-act="restore" data-path="${esc(sdPath)}">Restore</button>` +
            `</div>`
          );
        })
        .join('');
      const restoreAllHtml =
        entries.length > 1
          ? '<div class="sg-row" style="margin-top:8px"><button type="button" class="sg-btn sg-btn-sm" data-ign-act="restore-all">Restore All</button></div>'
          : '';
      listEl.innerHTML = `<div class="sg-results">${rowsHtml}</div>${restoreAllHtml}`;
      if (busyLock) {
        for (const btn of listEl.querySelectorAll('button')) {
          if (!btn.disabled) {
            btn.dataset.sgWasEnabled = '1';
            btn.disabled = true;
          }
        }
      }
    }

    function renderAll() {
      renderBooks();
      renderSdBrowser();
      renderIgnoredBooks();
      syncSettingsInputs();
    }

    container.innerHTML =
      '<style>' + PLUGIN_CSS + '</style>' +
      '<div class="sg-wrap">' +
        '<div class="sg-head">' +
          '<div>' +
            '<div class="sg-head-title"><h2>StoryGraph Sync</h2><button type="button" id="sg-session-pill" class="sg-pill sg-pill-btn sg-pill-unlinked" aria-controls="sg-settings-modal"></button></div>' +
            '<div id="sg-header-stats" class="sg-muted">Loading...</div>' +
          '</div>' +
          '<div class="sg-row">' +
            '<button type="button" class="sg-btn sg-btn-primary" id="sg-sync-all" title="Sequentially sync all linked books with unsynced progress or journal sessions" disabled>Sync All</button>' +
            '<button type="button" class="sg-btn" id="sg-sync-dates" title="Push device start &amp; finish dates to StoryGraph for linked books" disabled>Sync Dates</button>' +
            '<button type="button" class="sg-btn" id="sg-refresh">Refresh</button>' +
            '<button type="button" class="sg-btn sg-icon-btn" id="sg-settings-btn" title="Settings, Tools &amp; SD Library" aria-label="Settings, Tools &amp; SD Library" aria-haspopup="dialog" aria-expanded="false" aria-controls="sg-settings-modal"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg><span id="sg-settings-dot" class="sg-settings-dot" aria-hidden="true"></span></button>' +
          '</div>' +
        '</div>' +
        '<div id="sg-banner" class="sg-banner sg-muted">Ready.</div>' +
        '<div id="sg-outbox-alert" class="sg-outbox-alert" role="alert">' +
          '<span id="sg-outbox-alert-text" class="sg-err"></span>' +
          '<button type="button" class="sg-btn sg-btn-sm sg-btn-primary" id="sg-quick-compact" title="Save all sessions to reading-history.json and shrink events.jsonl now">Compact Now</button>' +
        '</div>' +
        '<details class="sg-details sg-stats-panel" id="sg-stats-details">' +
          '<summary><span class="sg-stats-title">Reading Stats</span><span id="sg-stats-badge" class="sg-muted" style="font-weight:400"></span></summary>' +
          '<div id="sg-stats-body" class="sg-stats-body"></div>' +
        '</details>' +
        '<div id="sg-books-toolbar" class="sg-toolbar">' +
          '<div id="sg-filter-tabs" class="sg-tabs" role="tablist" aria-label="Filter books">' +
            '<button type="button" class="sg-tab sg-tab-active" data-filter="all" role="tab" aria-selected="true">All</button>' +
            '<button type="button" class="sg-tab" data-filter="reading" role="tab" aria-selected="false">Reading</button>' +
            '<button type="button" class="sg-tab" data-filter="to-read" role="tab" aria-selected="false">To Be Read</button>' +
            '<button type="button" class="sg-tab" data-filter="needs-sync" role="tab" aria-selected="false">Needs Sync</button>' +
            '<button type="button" class="sg-tab" data-filter="read" role="tab" aria-selected="false">Read</button>' +
            '<button type="button" class="sg-tab" data-filter="dnf" role="tab" aria-selected="false" style="display:none">DNF</button>' +
            '<button type="button" class="sg-tab" data-filter="unlinked" role="tab" aria-selected="false">Unlinked</button>' +
          '</div>' +
          '<div class="sg-toolbar-controls">' +
            '<input type="search" id="sg-book-search" class="sg-input sg-search-input" placeholder="Search title or author..." aria-label="Filter books by title or author" />' +
            '<select id="sg-book-sort" class="sg-select" aria-label="Sort books">' +
              '<option value="smart">Sort: Smart</option>' +
              '<option value="recent">Sort: Recent</option>' +
              '<option value="progress">Sort: Progress</option>' +
              '<option value="title">Sort: Title</option>' +
              '<option value="author">Sort: Author</option>' +
              '<option value="pages-desc">Sort: Pages (Thickest)</option>' +
              '<option value="pages-asc">Sort: Pages (Thinnest)</option>' +
            '</select>' +
            '<div id="sg-view-toggle" class="sg-view-toggle" role="group" aria-label="Book layout view">' +
              '<button type="button" class="sg-view-btn sg-view-active" data-view="shelf" aria-pressed="true" title="Bookshelf view with larger covers and hover actions">Shelf</button>' +
              '<button type="button" class="sg-view-btn" data-view="list" aria-pressed="false" title="Compact list view">List</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div id="sg-books-list" class="sg-view-shelf"></div>' +
      '</div>' +
      '<div id="sg-settings-modal" class="sg-modal" role="dialog" aria-modal="true" aria-labelledby="sg-settings-title" aria-hidden="true">' +
        '<div class="sg-modal-card">' +
          '<div class="sg-modal-head">' +
            '<h3 id="sg-settings-title" class="sg-modal-title">Settings &amp; Tools</h3>' +
            '<button type="button" id="sg-settings-close" class="sg-modal-close" title="Close settings (Esc)" aria-label="Close settings">×</button>' +
          '</div>' +
          '<div id="sg-settings-tabs" class="sg-modal-tabs" role="tablist" aria-label="Settings sections">' +
            '<button type="button" class="sg-modal-tab sg-modal-tab-active" data-settings-tab="account" role="tab" aria-selected="true">Account</button>' +
            '<button type="button" class="sg-modal-tab" data-settings-tab="tools" role="tab" aria-selected="false">Tools</button>' +
            '<button type="button" class="sg-modal-tab" data-settings-tab="sd" role="tab" aria-selected="false">SD Library</button>' +
          '</div>' +
          '<div class="sg-modal-body">' +
            '<details class="sg-details sg-modal-pane sg-pane-active" id="sg-account-details">' +
              '<summary>Account Settings <span id="sg-cookie-badge" class="sg-muted" style="font-weight:400;margin-left:8px"></span></summary>' +
              '<details class="sg-subdetails" id="sg-cookie-help">' +
                '<summary>How to get cookies? (Desktop &amp; Phone)</summary>' +
                '<div class="sg-help-body">' +
                  '<div><a class="sg-journal-link" href="https://app.thestorygraph.com/" target="_blank" rel="noopener noreferrer">Open StoryGraph<span class="sg-ext" aria-hidden="true">↗</span></a> and make sure you are signed in.</div>' +
                  '<div><strong>Desktop:</strong> Press <strong>F12</strong> → <strong>Network</strong> → reload (<strong>F5</strong>) → click <code>app.thestorygraph.com</code> → copy the <code>cookie</code> header (or Copy as cURL) and paste below.</div>' +
                  '<div><strong>Phone (no PC):</strong> Open StoryGraph in <strong>Firefox</strong> (Android) or <strong>Safari</strong> (iOS) with the <strong>Cookie-Editor</strong> extension → tap <strong>Export → JSON</strong> (or <strong>Header String</strong>) → paste below. <em>(Open this page in the same browser, or Export Settings on desktop and Import Settings on phone.)</em></div>' +
                '</div>' +
              '</details>' +
              '<div class="sg-field">' +
                '<div class="sg-field-head">' +
                  '<label for="sg-cookie-input">StoryGraph Cookies (saved in browser only — never on SD)</label>' +
                  '<span id="sg-header-meter" class="sg-muted"></span>' +
                '</div>' +
                '<div class="sg-row">' +
                  '<input type="password" id="sg-cookie-input" class="sg-input" placeholder="Paste cookie header, Cookie-Editor JSON, or cURL..." />' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-cookie-toggle" title="Show or hide cookie header">Show</button>' +
                '</div>' +
                '<div id="sg-cookie-hint" class="sg-muted"></div>' +
              '</div>' +
              '<div class="sg-row">' +
                '<button type="button" class="sg-btn sg-btn-primary" id="sg-verify">Verify Session</button>' +
                '<button type="button" class="sg-btn sg-btn-ghost sg-btn-danger" id="sg-clear-cfg">Clear Cookies</button>' +
              '</div>' +
              '<div class="sg-subblock">' +
                '<label class="sg-muted sg-check" title="Save session duration (e.g. 20m read on CrossPoint) inside StoryGraph reading journal notes"><input type="checkbox" id="sg-journal-notes" /> Include reading duration in StoryGraph journal notes</label>' +
                '<div class="sg-field" style="margin:8px 0 4px 0">' +
                  '<label for="sg-device-label">Journal device label (saved to SD; default: CrossPoint)</label>' +
                  '<input type="text" id="sg-device-label" class="sg-input" placeholder="CrossPoint" />' +
                '</div>' +
                '<div id="sg-note-preview" class="sg-muted"></div>' +
              '</div>' +
              '<details class="sg-subdetails" id="sg-advanced-details" style="margin-top:10px">' +
                '<summary>Advanced &amp; Backup</summary>' +
                '<div class="sg-field">' +
                  '<label for="sg-ua-input">User-Agent (auto-filled; edit only if cookies came from another browser)</label>' +
                  '<input type="text" id="sg-ua-input" class="sg-input" />' +
                '</div>' +
                '<div class="sg-row">' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-export-cfg" title="Download settings JSON (contains session cookies)">Export Settings</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-import-cfg" title="Import a previously exported settings JSON file">Import Settings</button>' +
                  '<input type="file" id="sg-settings-file" accept=".json,application/json" style="display:none" />' +
                '</div>' +
                '<div class="sg-muted" style="margin-top:8px">Tip: Use <code>http://crosspoint.local/files</code> so browser localStorage survives router IP changes (and avoid VPN mismatches if Cloudflare challenges requests).</div>' +
              '</details>' +
            '</details>' +
            '<details class="sg-details sg-modal-pane" id="sg-tools-details">' +
              '<summary>Tools &amp; Preferences <span id="sg-tools-badge" class="sg-muted" style="font-weight:400;margin-left:8px"></span></summary>' +
              '<div class="sg-row" style="margin-top:10px">' +
                '<button type="button" class="sg-btn" id="sg-pull-all" title="Pull latest StoryGraph shelf status, progress, book covers, and dates for all linked books">Pull Status &amp; Covers</button>' +
                '<button type="button" class="sg-btn" id="sg-fill-missing" title="Fast-fetch covers and page counts only for linked books missing them">Fill Missing (0)</button>' +
                '<button type="button" class="sg-btn" id="sg-fetch-toread" title="Load your StoryGraph To-Read shelf for quick pre-linking">Fetch To-Read</button>' +
                '<button type="button" class="sg-btn" id="sg-load-clippings" title="Load highlights from /My Clippings.txt on SD card">Load Clippings</button>' +
                '<button type="button" class="sg-btn" id="sg-clean-journals" title="Scan linked StoryGraph Reading Journals and remove bogus 0% or duplicate 100% entries">Clean Journals</button>' +
                '<button type="button" class="sg-btn" id="sg-compact" title="Shrink events.jsonl down to 1 latest snapshot per book (keeps outbox under 4 KB)">Compact Outbox</button>' +
                '<button type="button" class="sg-btn" id="sg-import-history" title="Import per-day sessions from a file or multi-line paste (CrossPoint Sync export, reading-history.json, or events.jsonl)">Import Session History</button>' +
              '</div>' +
              '<div class="sg-row" style="gap:14px;margin-top:10px">' +
                '<label class="sg-muted sg-check" title="Automatically shrink events.jsonl to 1 B once sessions are safely saved to reading-history.json"><input type="checkbox" id="sg-auto-compact" /> Auto-compact outbox (drain on load &amp; sync)</label>' +
                '<label class="sg-muted sg-check" title="During Sync All, overwrite StoryGraph when device progress is 0% or lower without asking"><input type="checkbox" id="sg-overwrite-lower" /> Overwrite lower/0% without asking</label>' +
              '</div>' +
              '<div id="sg-history-import-box" class="sg-import-box">' +
                '<div class="sg-muted">Choose a <code>.json</code> / <code>.jsonl</code> export file or paste multi-line JSON / JSONL below (supports CrossPoint Sync exports, <code>reading-history.json</code>, or <code>events.jsonl</code>):</div>' +
                '<div class="sg-row">' +
                  '<input type="file" id="sg-history-file" accept=".json,.jsonl,.ndjson,.txt,application/json,text/plain" />' +
                  '<span id="sg-history-file-status" class="sg-muted"></span>' +
                '</div>' +
                '<textarea id="sg-history-textarea" class="sg-textarea" rows="5" placeholder="Paste JSON array/object or multi-line JSONL here..."></textarea>' +
                '<div class="sg-row">' +
                  '<button type="button" class="sg-btn sg-btn-primary sg-btn-sm" id="sg-history-import-run">Import</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-history-import-cancel">Close</button>' +
                '</div>' +
              '</div>' +
              '<div class="sg-subblock">' +
                '<div id="sg-storage-health" class="sg-muted" style="margin-bottom:8px"></div>' +
                '<div class="sg-row">' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-backup-sd" title="Download cookie-free backup of storygraph-map.json and reading-history.json">Backup SD (.json)</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-restore-sd" title="Restore mappings and history from a backup JSON file">Restore SD (.json)</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-export-csv" title="Export your full reading log as a CSV spreadsheet">Export Log (.csv)</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm" id="sg-archive-years" title="Move synced prior-year sessions into per-year reading-history-YYYY.json files" disabled>Archive Old Years (0)</button>' +
                  '<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" id="sg-prune-skipped" title="Remove skipped accidental sessions from reading-history.json" disabled>Prune Skipped (0)</button>' +
                  '<input type="file" id="sg-backup-file" accept=".json,application/json" style="display:none" />' +
                '</div>' +
              '</div>' +
              '<details class="sg-subdetails" id="sg-ignored-details" style="margin-top:10px">' +
                '<summary>Ignored Books <span id="sg-ignored-count" class="sg-muted" style="font-weight:400;margin-left:6px">(0)</span></summary>' +
                '<div id="sg-ignored-list" style="margin-top:8px"></div>' +
              '</details>' +
            '</details>' +
            '<details class="sg-details sg-modal-pane" id="sg-sd-details">' +
              '<summary>Browse SD Library <span id="sg-sd-badge" class="sg-muted" style="font-weight:400;margin-left:8px"></span></summary>' +
              '<div class="sg-row" style="margin-top:8px"><input type="search" id="sg-sd-filter" class="sg-input sg-search-input" placeholder="Filter this folder..." aria-label="Filter SD folder entries" /><label class="sg-muted sg-check"><input type="checkbox" id="sg-sd-hide-linked" /> Hide linked</label></div>' +
              '<div id="sg-sd-browser" style="margin-top:8px"></div>' +
            '</details>' +
          '</div>' +
        '</div>' +
      '</div>' +
      '<div id="sg-sync-progress" class="sg-sync-prog" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-hidden="true">' +
        '<div class="sg-sync-card">' +
          '<div class="sg-sync-head">' +
            '<div class="sg-sync-status">' +
              '<span class="sg-sync-icon" aria-hidden="true"></span>' +
              '<span id="sg-sync-op" class="sg-sync-op">Syncing</span>' +
            '</div>' +
            '<div class="sg-sync-right">' +
              '<span id="sg-sync-pct" class="sg-sync-pct">0%</span>' +
              '<button type="button" id="sg-sync-dismiss" class="sg-sync-dismiss" title="Dismiss progress bar" aria-label="Dismiss progress bar">×</button>' +
            '</div>' +
          '</div>' +
          '<div class="sg-sync-bar"><div id="sg-sync-fill" class="sg-sync-fill"></div></div>' +
          '<div id="sg-sync-text" class="sg-sync-text"></div>' +
          '<div id="sg-sync-rate-row" class="sg-sync-rate-row"><a id="sg-sync-rate-link" class="sg-journal-link" href="#" target="_blank" rel="noopener noreferrer" title="Rate or review this book on The StoryGraph">Rate / Review<span class="sg-ext" aria-hidden="true">↗</span></a></div>' +
          '<div class="sg-sync-foot"><button type="button" id="sg-sync-cancel" class="sg-btn sg-btn-sm sg-btn-danger" title="Stop batch cleanly after the current book finishes">Cancel</button></div>' +
        '</div>' +
      '</div>';

    const sessionPillBtn = $('#sg-session-pill');
    if (sessionPillBtn) {
      sessionPillBtn.addEventListener('click', () => {
        const acc = $('#sg-account-details');
        const isAccOpen = settingsModalOpen && activeSettingsTab === 'account' && (!acc || acc.open);
        if (isAccOpen) closeSettingsModal();
        else openSettingsModal('account', { focusCookie: true });
      });
    }
    const settingsBtn = $('#sg-settings-btn');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => {
        if (settingsModalOpen) closeSettingsModal();
        else openSettingsModal();
      });
    }
    const settingsCloseBtn = $('#sg-settings-close');
    if (settingsCloseBtn) {
      settingsCloseBtn.addEventListener('click', () => closeSettingsModal({ restoreFocus: true }));
    }
    const settingsModalEl = $('#sg-settings-modal');
    if (settingsModalEl) {
      settingsModalEl.addEventListener('click', (e) => {
        if (e && e.target === settingsModalEl) closeSettingsModal({ restoreFocus: true });
      });
    }
    const settingsTabsEl = $('#sg-settings-tabs');
    if (settingsTabsEl) {
      settingsTabsEl.addEventListener('click', (e) => {
        const btn = e && e.target ? e.target.closest('button') : null;
        const tab = btn ? btn.getAttribute('data-settings-tab') : '';
        if (tab) openSettingsModal(tab);
      });
    }
    $('#sg-cookie-input').addEventListener('input', (e) => {
      const raw = e && e.target ? String(e.target.value || '') : '';
      const parsed = parseCookieHeader(raw);
      saveCookieMap(parsed);
      if (
        e &&
        e.target &&
        Object.keys(parsed).length > 0 &&
        (/^\s*[\[{]/.test(raw) || raw.includes('\t') || /^(?:request\s+)?cookie\s*:/i.test(raw.trim()) || /^\s*curl\b/i.test(raw) || raw.includes('\n'))
      ) {
        e.target.value = lsGet(LS_COOKIE_KEY, '');
      }
      sessionVerified = false;
      sessionErrorState = false;
      updateCookieBadge();
    });
    $('#sg-cookie-toggle').addEventListener('click', (e) => {
      const inp = $('#sg-cookie-input');
      if (!inp) return;
      const show = (inp.getAttribute ? inp.getAttribute('type') : inp.type) === 'password' || inp.type === 'password';
      inp.type = show ? 'text' : 'password';
      if (typeof inp.setAttribute === 'function') inp.setAttribute('type', show ? 'text' : 'password');
      if (e && e.target) e.target.textContent = show ? 'Hide' : 'Show';
    });
    $('#sg-ua-input').addEventListener('input', (e) => {
      userAgent = e.target.value.trim();
      lsSet(LS_UA_KEY, userAgent);
      updateCookieBadge();
    });
    $('#sg-auto-compact').addEventListener('change', (e) => {
      autoCompact = Boolean(e.target.checked);
      lsSet(LS_AUTO_COMPACT_KEY, autoCompact ? '1' : '0');
      persistPrefsToSd();
    });
    $('#sg-overwrite-lower').addEventListener('change', (e) => {
      overwriteLowerInBatch = Boolean(e.target.checked);
      lsSet(LS_OVERWRITE_LOWER_KEY, overwriteLowerInBatch ? '1' : '0');
      persistPrefsToSd();
    });
    $('#sg-journal-notes').addEventListener('change', (e) => {
      includeJournalNotes = Boolean(e.target.checked);
      lsSet(LS_JOURNAL_NOTES_KEY, includeJournalNotes ? '1' : '0');
      updateJournalNotePreview();
      persistPrefsToSd();
    });
    const deviceLabelEl = $('#sg-device-label');
    deviceLabelEl.addEventListener('input', (e) => {
      deviceLabel = String(e.target.value || '').trim() || DEFAULT_DEVICE_LABEL;
      lsSet(LS_DEVICE_LABEL_KEY, deviceLabel);
      updateJournalNotePreview();
      schedulePrefsSave();
    });
    deviceLabelEl.addEventListener('change', () => {
      deviceLabel = String(deviceLabelEl.value || '').trim() || DEFAULT_DEVICE_LABEL;
      lsSet(LS_DEVICE_LABEL_KEY, deviceLabel);
      updateJournalNotePreview();
      if (prefsSaveTimer) {
        clearTimeout(prefsSaveTimer);
        prefsSaveTimer = null;
      }
      persistPrefsToSd();
    });
    deviceLabelEl.addEventListener('blur', flushPendingPrefsSave);
    $('#sg-clear-cfg').addEventListener('click', async () => {
      if (Object.keys(cookieMap || {}).filter((k) => Boolean(cookieMap[k])).length === 0) {
        setBanner('No stored cookies to clear.', 'muted');
        return;
      }
      if (!(await confirmAction('Clear stored StoryGraph cookies from this browser?'))) return;
      saveCookieMap({});
      $('#sg-cookie-input').value = '';
      sessionVerified = false;
      sessionErrorState = false;
      updateCookieBadge();
      setBanner('Cleared stored StoryGraph cookies.', 'muted');
    });
    $('#sg-verify').addEventListener('click', verifySession);
    $('#sg-export-cfg').addEventListener('click', async () => {
      try {
        await exportSettingsJson();
      } catch (err) {
        setBanner(errMsg(err), 'err');
      }
    });
    $('#sg-import-cfg').addEventListener('click', importSettingsJson);
    $('#sg-settings-file').addEventListener('change', handleSettingsFileSelect);
    $('#sg-import-history').addEventListener('click', () => toggleSessionHistoryImportBox());
    $('#sg-history-file').addEventListener('change', handleSessionHistoryFileSelect);
    $('#sg-history-import-run').addEventListener('click', runSessionHistoryImport);
    $('#sg-history-import-cancel').addEventListener('click', () => toggleSessionHistoryImportBox(false));
    $('#sg-sync-all').addEventListener('click', syncAllPending);
    $('#sg-sync-dates').addEventListener('click', syncAllDates);
    $('#sg-pull-all').addEventListener('click', pullAllStatuses);
    const fillMissingBtnEl = $('#sg-fill-missing');
    if (fillMissingBtnEl) fillMissingBtnEl.addEventListener('click', fillMissingMeta);
    const fetchToReadBtnEl = $('#sg-fetch-toread');
    if (fetchToReadBtnEl) fetchToReadBtnEl.addEventListener('click', fetchToReadShelf);
    const statsBodyEl = $('#sg-stats-body');
    if (statsBodyEl) {
      statsBodyEl.addEventListener('click', async (e) => {
        const syncGoalsBtn = e && e.target ? e.target.closest('button[data-stats-sync-goals]') : null;
        if (syncGoalsBtn) {
          await syncStoryGraphGoals();
          return;
        }
        const goalBtn = e && e.target ? e.target.closest('button[data-stats-goal]') : null;
        if (goalBtn) {
          const yr = goalBtn.getAttribute('data-stats-goal');
          if (!yr) return;
          const curGoal = Number(yearlyGoals && yearlyGoals[yr]) || 0;
          const raw = await promptAction(
            `Book goal for ${yr} (enter 0 or leave blank to clear):`,
            curGoal > 0 ? String(curGoal) : ''
          );
          if (raw === null || raw === undefined) return;
          const trimmed = String(raw).trim();
          const parsed = trimmed === '' ? 0 : Number(trimmed);
          if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 0 || parsed > 1000) {
            setBanner('Enter a whole number of books between 0 and 1,000.', 'err');
            return;
          }
          if (parsed === 0) delete yearlyGoals[yr];
          else yearlyGoals[yr] = parsed;
          renderReadingStats(cachedBookRows || (cachedBookRows = buildBookRows()));
          await persistPrefsToSd();
          setBanner(parsed > 0 ? `Set ${yr} reading goal to ${parsed} book(s).` : `Cleared ${yr} reading goal.`, 'ok');
          return;
        }
        const btn = e && e.target ? e.target.closest('button[data-stats-year]') : null;
        if (!btn) return;
        const yr = btn.getAttribute('data-stats-year');
        if (yr && yr !== statsSelectedYear) {
          statsSelectedYear = yr;
          const archYears = getArchivedYearsList();
          const needLoad = yr === 'all' ? archYears : archYears.includes(yr) ? [yr] : [];
          if (needLoad.length > 0 && needLoad.some((y) => !loadedHistoryArchives[y])) {
            await ensureHistoryArchivesLoaded(needLoad);
          }
          renderReadingStats(cachedBookRows || (cachedBookRows = buildBookRows()));
        }
      });
    }
    const backupSdBtn = $('#sg-backup-sd');
    if (backupSdBtn) {
      backupSdBtn.addEventListener('click', async () => {
        try {
          await exportLibraryBackup();
        } catch (err) {
          setBanner(errMsg(err), 'err');
        }
      });
    }
    const restoreSdBtn = $('#sg-restore-sd');
    const backupFileEl = $('#sg-backup-file');
    if (restoreSdBtn) {
      restoreSdBtn.addEventListener('click', async () => {
        if (backupFileEl && typeof backupFileEl.click === 'function') {
          backupFileEl.value = '';
          backupFileEl.click();
          return;
        }
        const pasted = await promptAction('Paste exported StoryGraph Sync backup JSON:', '');
        if (pasted) {
          await runExclusive('Restoring SD backup...', async () => {
            await restoreLibraryBackupText(pasted);
          });
        }
      });
    }
    if (backupFileEl) backupFileEl.addEventListener('change', handleBackupFileSelect);
    const exportCsvBtn = $('#sg-export-csv');
    if (exportCsvBtn) {
      exportCsvBtn.addEventListener('click', async () => {
        try {
          await exportReadingLogCsv();
        } catch (err) {
          setBanner(errMsg(err), 'err');
        }
      });
    }
    const archiveYearsBtnEl = $('#sg-archive-years');
    if (archiveYearsBtnEl) {
      archiveYearsBtnEl.addEventListener('click', async () => {
        await runExclusive('Archiving prior reading years...', async () => {
          const res = await archiveOldHistoryYears({ silent: false });
          if (res.archivedCount > 0) {
            renderAll();
            setBanner(
              `Archived ${res.archivedCount} session(s) into ${res.archivedYears.length} yearly file(s).`,
              'ok'
            );
          }
        });
      });
    }
    const pruneSkippedBtnEl = $('#sg-prune-skipped');
    if (pruneSkippedBtnEl) pruneSkippedBtnEl.addEventListener('click', pruneSkippedHistoryAction);
    const sdFilterEl = $('#sg-sd-filter');
    if (sdFilterEl) {
      sdFilterEl.addEventListener('input', (e) => {
        sdFilterQuery = e && e.target ? String(e.target.value || '') : '';
        renderSdBrowser();
      });
    }
    const sdHideLinkedEl = $('#sg-sd-hide-linked');
    if (sdHideLinkedEl) {
      sdHideLinkedEl.addEventListener('change', (e) => {
        sdHideLinked = Boolean(e && e.target && e.target.checked);
        renderSdBrowser();
      });
    }
    const loadClippingsBtn = $('#sg-load-clippings');
    if (loadClippingsBtn) {
      loadClippingsBtn.addEventListener('click', async () => {
        await runExclusive('Loading /My Clippings.txt...', async () => {
          const items = await loadMyClippings();
          renderBooks();
          setBanner(
            clippingsError || `Loaded ${items.length} highlight(s) from /My Clippings.txt.`,
            clippingsError ? 'muted' : 'ok'
          );
        });
      });
    }
    $('#sg-clean-journals').addEventListener('click', cleanAllJournals);
    $('#sg-compact').addEventListener('click', compactOutbox);
    const quickCompactBtn = $('#sg-quick-compact');
    if (quickCompactBtn) quickCompactBtn.addEventListener('click', () => compactOutbox({ skipConfirm: true }));
    $('#sg-filter-tabs').addEventListener('click', (e) => {
      const btn = e && e.target ? e.target.closest('button[data-filter]') : null;
      if (!btn) return;
      const next = btn.getAttribute('data-filter');
      if (next && next !== activeFilter) {
        activeFilter = next;
        renderBooks({ reuseRows: true });
      }
    });
    $('#sg-book-search').addEventListener('input', (e) => {
      bookSearchQuery = e && e.target ? String(e.target.value || '') : '';
      renderBooks({ reuseRows: true });
    });
    $('#sg-book-sort').addEventListener('change', (e) => {
      const next = (e && e.target && e.target.value) || 'smart';
      bookSort = VALID_SORTS.includes(next) ? next : 'smart';
      lsSet(LS_SORT_KEY, bookSort);
      renderBooks({ reuseRows: true });
      persistPrefsToSd();
    });
    const viewToggleEl = $('#sg-view-toggle');
    if (viewToggleEl) {
      viewToggleEl.addEventListener('click', (e) => {
        const btn = e && e.target ? e.target.closest('button[data-view]') : null;
        if (!btn) return;
        const next = btn.getAttribute('data-view') === 'list' ? 'list' : 'shelf';
        if (next !== bookViewMode) {
          bookViewMode = next;
          lsSet(LS_VIEW_MODE_KEY, bookViewMode);
          syncViewToggle();
          renderBooks({ reuseRows: true });
          persistPrefsToSd();
        }
      });
    }
    $('#sg-refresh').addEventListener('click', async () => {
      try {
        hideSyncProgress();
        await loadLocalState();
        renderAll();
        if (localLoadWarnings.length > 0) setBanner(localLoadWarnings.join(' '), 'err');
        else setBanner('Refreshed local outbox and mappings.', 'ok');
      } catch (err) {
        setBanner(errMsg(err), 'err');
      }
    });
    const syncDismissBtn = $('#sg-sync-dismiss');
    if (syncDismissBtn) syncDismissBtn.addEventListener('click', hideSyncProgress);
    const syncCancelBtn = $('#sg-sync-cancel');
    if (syncCancelBtn) syncCancelBtn.addEventListener('click', requestBatchCancel);
    const syncProgBox = $('#sg-sync-progress');
    if (syncProgBox) {
      syncProgBox.addEventListener('click', (e) => {
        if (e && e.target === syncProgBox && !syncProgBox.classList.contains('active')) {
          hideSyncProgress();
        }
      });
    }
    const ignoredListEl = $('#sg-ignored-list');
    if (ignoredListEl) {
      ignoredListEl.addEventListener('click', async (e) => {
        const btn = e && e.target ? e.target.closest('button[data-ign-act]') : null;
        if (!btn) return;
        const act = btn.getAttribute('data-ign-act');
        try {
          if (act === 'restore') {
            const sdPath = btn.getAttribute('data-path');
            if (!sdPath) return;
            const meta = extractFilenameMeta(sdPath);
            if (unignoreBookInMap(mapData, { sdPath, normFilename: meta.normFilename })) {
              await saveMapData();
            }
            flashKey = sdPath;
            renderBooks();
            renderSdBrowser();
            renderIgnoredBooks();
            setBanner(`Restored "${meta.title}" to book list.`, 'ok');
          } else if (act === 'restore-all') {
            const count = Object.keys((mapData && mapData.ignored) || {}).length;
            if (!count) return;
            mapData.ignored = {};
            await saveMapData();
            renderBooks();
            renderSdBrowser();
            renderIgnoredBooks();
            setBanner(`Restored ${count} ignored book(s).`, 'ok');
          }
        } catch (err) {
          setBanner(errMsg(err), 'err');
        }
      });
    }

    $('#sg-sd-details').addEventListener('toggle', (e) => {
      const target = e && e.target ? e.target : $('#sg-sd-details');
      if (target && target.open && !sdBrowserLoaded && !sdBrowserLoading) {
        loadSdFolder(sdBrowserPath);
      }
    });

    $('#sg-sd-browser').addEventListener('click', async (e) => {
      const btn = e && e.target ? e.target.closest('button[data-sd-act]') : null;
      if (!btn) return;
      const act = btn.getAttribute('data-sd-act');
      if (act === 'open-dir') {
        await loadSdFolder(btn.getAttribute('data-path') || '/');
      } else if (act === 'reload') {
        await loadSdFolder(sdBrowserPath);
      } else if (act === 'unignore-book') {
        const sdPath = btn.getAttribute('data-path');
        if (!sdPath) return;
        const meta = extractFilenameMeta(sdPath);
        if (unignoreBookInMap(mapData, { sdPath, normFilename: meta.normFilename })) {
          await saveMapData();
        }
        flashKey = sdPath;
        renderBooks();
        renderSdBrowser();
        renderIgnoredBooks();
        setBanner(`Restored "${meta.title}" to book list.`, 'ok');
      } else if (act === 'add-book') {
        const sdPath = btn.getAttribute('data-path');
        if (!sdPath) return;
        const meta = extractFilenameMeta(sdPath);
        if (unignoreBookInMap(mapData, { sdPath, normFilename: meta.normFilename, documentHash: '' })) {
          await saveMapData();
          renderIgnoredBooks();
        }
        if (!outboxBooks.has(sdPath) && !findMappingForBook(mapData, {
          sdPath,
          documentHash: '',
          normFilename: meta.normFilename,
          normTitle: meta.normTitle,
          normAuthor: meta.normAuthor
        })) {
          stagedBooks.set(sdPath, {
            sdPath,
            title: meta.title,
            author: meta.author,
            normFilename: meta.normFilename,
            documentHash: ''
          });
        }
        activeLinkKey = sdPath;
        if (bookSearchQuery) {
          bookSearchQuery = '';
          const bookSearchInp = $('#sg-book-search');
          if (bookSearchInp) bookSearchInp.value = '';
        }
        if (activeFilter !== 'all' && activeFilter !== 'unlinked') {
          activeFilter = 'all';
        }
        sectionOpenState.unlinked = true;
        linkerEnterKey = sdPath;
        flashKey = sdPath;
        closeSettingsModal();
        renderSdBrowser();
        renderBooks();
        focusLinkerUi(sdPath);
        setBanner(`Ready to link "${meta.title}" — choose an edition below.`, 'muted');
      }
    });

    async function handleBookAction(act, key, btn) {
      const row = buildBookRows().find((r) => r.key === key);
      if (!row) return;

      try {
        if (act === 'sync') {
          await syncBook(row);
        } else if (act === 'pull-status') {
          await pullBookStatus(row);
        } else if (act === 'set-pages') {
          const curPages = resolveBookPageCount(row);
          const rawInput = await promptAction(
            `Page count for "${row.title}" (enter 0 or leave blank to reset to auto):`,
            curPages > 0 ? String(curPages) : ''
          );
          if (rawInput === null || rawInput === undefined) return;
          const trimmed = String(rawInput).trim();
          const parsedPages = trimmed === '' ? 0 : Number(trimmed);
          if (!Number.isFinite(parsedPages) || parsedPages < 0 || parsedPages > 20000 || !Number.isInteger(parsedPages)) {
            setBanner('Enter a whole number of pages between 0 and 20,000.', 'err');
            return;
          }
          if (row.mapping) {
            if (parsedPages === 0) {
              row.mapping.pageCount = 0;
              delete row.mapping.manualPageCount;
            } else {
              row.mapping.pageCount = parsedPages;
              row.mapping.manualPageCount = true;
            }
          } else {
            if (!mapData.customPages || typeof mapData.customPages !== 'object') {
              mapData.customPages = {};
            }
            if (parsedPages === 0) delete mapData.customPages[row.sdPath];
            else mapData.customPages[row.sdPath] = parsedPages;
          }
          await saveMapData();
          flashKey = row.key;
          renderBooks({ anchorKey: row.key });
          setBanner(
            parsedPages > 0
              ? `Set "${row.title}" to ${parsedPages} pages.`
              : `Cleared manual page count for "${row.title}".`,
            'ok'
          );
        } else if (act === 'sync-journal') {
          await syncBookJournalAction(row);
        } else if (act === 'clean-journal') {
          await cleanBookJournalAction(row);
        } else if (act === 'recon-mark' || act === 'recon-retry') {
          await resolveReconciliation(row, btn && btn.getAttribute('data-sid'), act === 'recon-mark');
        } else if (act === 'skip-session' || act === 'unskip-session') {
          await skipSessionAction(row, btn && btn.getAttribute('data-sid'), act === 'skip-session');
        } else if (act === 'mark-read') {
          await markBookRead(row);
        } else if (act === 'mark-paused') {
          await setBookShelfStatus(row, 'paused');
        } else if (act === 'mark-dnf') {
          await setBookShelfStatus(row, 'did-not-finish');
        } else if (act === 'mark-to-read') {
          await setBookShelfStatus(row, 'to-read');
        } else if (act === 'start-reread') {
          await setBookShelfStatus(row, 'rereading');
        } else if (act === 'resume-reading') {
          await setBookShelfStatus(row, 'currently-reading');
        } else if (act === 'toggle-quotes') {
          if (activeQuotesKey === key) {
            activeQuotesKey = null;
            renderBooks({ anchorKey: key });
          } else {
            if (clippingsCache === null) {
              await runExclusive('Loading /My Clippings.txt...', async () => {
                await loadMyClippings();
              });
            }
            activeQuotesKey = key;
            historyOpenByKey[key] = true;
            renderBooks({ anchorKey: key });
          }
        } else if (act === 'toggle-quote') {
          await toggleSessionQuoteAction(row, quoteTargetSidByKey[key], btn && btn.getAttribute('data-cid'));
        } else if (act === 'post-quote') {
          await postStandaloneQuoteAction(row, btn && btn.getAttribute('data-cid'));
        } else if (act === 'unlink') {
          if (await confirmAction(`Unlink "${row.title}" from StoryGraph?`)) {
            delete mapData.books[row.sdPath];
            await saveMapData();
            flashKey = row.key;
            renderBooks({ scrollToKey: row.key, scrollBlock: 'nearest' });
            renderSdBrowser();
            setBanner(`Unlinked "${row.title}".`, 'muted');
          }
        } else if (act === 'toggle-link') {
          const opening = activeLinkKey !== key;
          activeLinkKey = opening ? key : null;
          if (opening) {
            linkerEnterKey = key;
            const secKey = classifyBookRow(row);
            sectionOpenState[secKey] = true;
            renderBooks();
            focusLinkerUi(key);
          } else {
            renderBooks({ anchorKey: key });
          }
        } else if (act === 'remove-staged') {
          stagedBooks.delete(key);
          if (activeLinkKey === key) activeLinkKey = null;
          renderBooks();
          renderSdBrowser();
          setBanner(`Removed "${row.title}" from list.`, 'muted');
        } else if (act === 'ignore-book') {
          ignoreBookInMap(mapData, row);
          if (activeLinkKey === key) activeLinkKey = null;
          await saveMapData();
          if (autoCompact && outboxBytes > 1) {
            try {
              await drainOutboxIfSafe();
            } catch (_) {}
          }
          renderBooks();
          renderSdBrowser();
          renderIgnoredBooks();
          setBanner(`Ignored "${row.title}". Restore anytime under Tools & Preferences.`, 'muted');
        } else if (act === 'pick-cr' || act === 'quick-link') {
          const bid = btn && btn.getAttribute('data-bookid');
          const cr = getQuickLinkCandidates().find((c) => c.bookId === bid);
          if (cr) await linkBook(row, cr);
        } else if (act === 'search') {
          const qInput = Array.from(container.querySelectorAll('input[data-role="search-q"]')).find(
            (el) => el.getAttribute('data-key') === key
          );
          const audioCb = Array.from(container.querySelectorAll('input[data-role="include-audio"]')).find(
            (el) => el.getAttribute('data-key') === key
          );
          const query = (qInput && qInput.value ? qInput.value : searchQueryByKey[key] || row.title).trim();
          const includeAudio = audioCb ? Boolean(audioCb.checked) : Boolean(includeAudioByKey[key]);
          searchQueryByKey[key] = query;
          includeAudioByKey[key] = includeAudio;
          await runExclusive(`Searching StoryGraph for "${query}"...`, async () => {
            searchingKey = key;
            renderBooks({ anchorKey: key });
            setSyncProgress(25, `Searching StoryGraph for "${query}"...`, 'active', 'Searching');
            try {
              const url = `${BASE_URL}/browse?search_term=${enc(query)}`;
              const html = await fetchStoryGraphHtml(url);
              const parsed = parseStoryGraphSearch(html, includeAudio);
              searchResultsByKey[key] = parsed.results || [];
              resultsEnterKey = key;
              setSyncProgress(
                100,
                `100% — Found ${searchResultsByKey[key].length} edition(s) for "${query}"`,
                'done',
                'Search complete'
              );
              scheduleSyncAutoHide(1100);
              setBanner(`Found ${searchResultsByKey[key].length} edition(s) for "${query}".`, 'ok');
            } catch (err) {
              failSyncProgress(err, 25, 'Search failed');
              throw err;
            } finally {
              searchingKey = null;
              renderBooks({ anchorKey: key });
              if (activeLinkKey === key) {
                const ensureLinkerVisible = () => {
                  const card = findBookCardEl($('#sg-books-list'), key);
                  const linker = card ? card.querySelector('.sg-linker') : null;
                  if (
                    linker &&
                    typeof linker.getBoundingClientRect === 'function' &&
                    typeof window !== 'undefined' &&
                    typeof window.innerHeight === 'number' &&
                    typeof linker.scrollIntoView === 'function' &&
                    linker.getBoundingClientRect().bottom > window.innerHeight
                  ) {
                    linker.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                  }
                };
                if (typeof requestAnimationFrame === 'function') {
                  requestAnimationFrame(ensureLinkerVisible);
                } else {
                  ensureLinkerVisible();
                }
              }
            }
          });
        } else if (act === 'pick-res') {
          const bid = btn && btn.getAttribute('data-bookid');
          const res = (searchResultsByKey[key] || []).find((r) => r.bookId === bid);
          if (res) await linkBook(row, res);
        } else if (act === 'link-direct') {
          const idInput = Array.from(container.querySelectorAll('input[data-role="direct-id"]')).find(
            (el) => el.getAttribute('data-key') === key
          );
          const parsedId = parseBookIdInput(idInput ? idInput.value : '');
          if (!parsedId) {
            setBanner('Enter a valid StoryGraph book ID or https://app.thestorygraph.com/books/<id> URL.', 'err');
            return;
          }
          await linkBook(row, { bookId: parsedId, title: row.title, author: row.author });
        }
      } catch (err) {
        setBanner(errMsg(err), 'err');
      }
    }

    const booksListEl = $('#sg-books-list');
    booksListEl.addEventListener('input', (e) => {
      const inp = e && e.target;
      const role = inp && typeof inp.getAttribute === 'function' ? inp.getAttribute('data-role') : null;
      if (role !== 'search-q') return;
      const key = inp.getAttribute('data-key');
      if (key) searchQueryByKey[key] = String(inp.value || '');
    });
    booksListEl.addEventListener('change', (e) => {
      const inp = e && e.target;
      const role = inp && typeof inp.getAttribute === 'function' ? inp.getAttribute('data-role') : null;
      const key = inp && typeof inp.getAttribute === 'function' ? inp.getAttribute('data-key') : null;
      if (role === 'include-audio' && key) includeAudioByKey[key] = Boolean(inp.checked);
      else if (role === 'quote-target-sid' && key) {
        quoteTargetSidByKey[key] = String(inp.value || '');
        renderBooks({ anchorKey: key });
      }
    });
    booksListEl.addEventListener('keydown', async (e) => {
      if (!e || e.key !== 'Enter') return;
      const inp = e.target;
      const role = inp && typeof inp.getAttribute === 'function' ? inp.getAttribute('data-role') : null;
      if (role !== 'search-q' && role !== 'direct-id') return;
      const key = inp.getAttribute('data-key');
      if (!key || busyLock) return;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      await handleBookAction(role === 'search-q' ? 'search' : 'link-direct', key, null);
    });

    booksListEl.addEventListener('click', async (e) => {
      const quickAllBtn = e && e.target ? e.target.closest('button[data-quick-all]') : null;
      if (quickAllBtn) {
        await quickLinkAllMatched();
        return;
      }
      const spineBtn = e && e.target ? e.target.closest('button[data-spine-key]') : null;
      if (spineBtn) {
        const sk = spineBtn.getAttribute('data-spine-key');
        if (sk) {
          const closing = selectedSpineKey === sk;
          selectedSpineKey = closing ? null : sk;
          renderBooks(closing ? { reuseRows: true, anchorKey: sk } : { reuseRows: true, scrollToKey: sk, scrollBlock: 'center' });
          if (!closing) {
            const cardEl = findBookCardEl(booksListEl, sk);
            if (cardEl && cardEl.classList) cardEl.classList.add('sg-expanding');
          }
        }
        return;
      }
      const closeBtn = e && e.target ? e.target.closest('button[data-spine-close]') : null;
      if (closeBtn) {
        const sk = closeBtn.getAttribute('data-spine-close');
        selectedSpineKey = null;
        if (sk && activeLinkKey === sk) activeLinkKey = null;
        if (sk && historyOpenByKey[sk]) delete historyOpenByKey[sk];
        renderBooks(sk ? { reuseRows: true, anchorKey: sk } : { reuseRows: true });
        return;
      }
      const yearBtn = e && e.target ? e.target.closest('button[data-read-year]') : null;
      if (yearBtn) {
        const yr = yearBtn.getAttribute('data-read-year');
        if (yr && yr !== readBookcaseYear) {
          readBookcaseYear = yr;
          readBookcaseLimit = READ_BOOKCASE_PAGE_SIZE;
          renderBooks({ reuseRows: true });
        }
        return;
      }
      const moreBtn = e && e.target ? e.target.closest('button[data-read-more]') : null;
      if (moreBtn) {
        const mode = moreBtn.getAttribute('data-read-more');
        if (mode === 'all') readBookcaseLimit = Infinity;
        else readBookcaseLimit += READ_BOOKCASE_PAGE_SIZE;
        renderBooks({ reuseRows: true });
        return;
      }
      const emptyBtn = e && e.target ? e.target.closest('button[data-empty-act]') : null;
      if (emptyBtn) {
        const emptyAct = emptyBtn.getAttribute('data-empty-act');
        if (emptyAct === 'open-account') {
          openSettingsModal('account', { focusCookie: true });
        } else if (emptyAct === 'open-sd') {
          openSettingsModal('sd');
        } else if (emptyAct === 'fetch-toread') {
          await fetchToReadShelf();
        } else if (emptyAct === 'reset-filter') {
          bookSearchQuery = '';
          const inp = $('#sg-book-search');
          if (inp) inp.value = '';
          activeFilter = 'all';
          renderBooks();
        }
        return;
      }
      const btn = e.target.closest('button[data-act]');
      if (!btn) return;
      const parentMenu = typeof btn.closest === 'function' ? btn.closest('details.sg-menu') : null;
      if (parentMenu) {
        parentMenu.open = false;
        setMenuOpenClasses(parentMenu, false);
      }
      await handleBookAction(btn.getAttribute('data-act'), btn.getAttribute('data-key'), btn);
    });
    booksListEl.addEventListener(
      'error',
      (e) => {
        const img = e && e.target;
        if (!img || !img.classList) return;
        if (img.classList.contains('sg-cover-img')) {
          img.style.display = 'none';
          if (img.parentElement && img.parentElement.classList) img.parentElement.classList.add('sg-cover-empty');
          const ph = img.parentElement && img.parentElement.querySelector ? img.parentElement.querySelector('.sg-cover-ph') : null;
          if (ph && ph.classList) ph.classList.remove('sg-cover-ph-hidden');
        } else if (img.classList.contains('sg-case-cover-img')) {
          img.style.display = 'none';
          const fb = img.parentElement && img.parentElement.querySelector ? img.parentElement.querySelector('.sg-case-cover-fb') : null;
          if (fb && fb.classList) fb.classList.remove('sg-cover-ph-hidden');
        } else if (img.classList.contains('sg-res-cover')) {
          img.style.display = 'none';
        }
      },
      true
    );
    if (typeof container.__sgCleanup === 'function') {
      try {
        container.__sgCleanup();
      } catch (_) {}
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const onDocClick = (e) => {
        if (container.isConnected === false) return;
        if (!e || !e.target || typeof e.target.closest !== 'function' || !e.target.closest('details.sg-menu')) {
          closeOpenMenus(null);
        }
      };
      const onDocKeydown = (e) => {
        if (container.isConnected === false) return;
        if (!e || e.ctrlKey || e.metaKey || e.altKey) return;
        const t = e.target;
        const tag = t && t.tagName ? String(t.tagName).toUpperCase() : '';
        const isTyping = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || Boolean(t && t.isContentEditable);
        if (e.key === '/' && !isTyping) {
          const searchEl = $('#sg-book-search');
          if (searchEl && typeof searchEl.focus === 'function') {
            if (typeof e.preventDefault === 'function') e.preventDefault();
            searchEl.focus();
          }
          return;
        }
        if (e.key === 'Escape') {
          if (t && t.id === 'sg-book-search' && bookSearchQuery) {
            bookSearchQuery = '';
            t.value = '';
            renderBooks({ reuseRows: true });
            return;
          }
          const hasOpenMenu = Array.from(container.querySelectorAll('details.sg-menu')).some((m) => m.open);
          if (hasOpenMenu) {
            closeOpenMenus(null);
            return;
          }
          const prog = $('#sg-sync-progress');
          if (prog && prog.classList && prog.classList.contains('show') && !prog.classList.contains('active')) {
            hideSyncProgress();
            return;
          }
          if (settingsModalOpen) {
            closeSettingsModal({ restoreFocus: true });
            return;
          }
          if (selectedSpineKey) {
            const prevSpine = selectedSpineKey;
            selectedSpineKey = null;
            renderBooks({ reuseRows: true, anchorKey: prevSpine });
          }
        }
      };
      document.addEventListener('click', onDocClick);
      document.addEventListener('keydown', onDocKeydown);
      container.__sgCleanup = () => {
        if (typeof document.removeEventListener === 'function') {
          document.removeEventListener('click', onDocClick);
          document.removeEventListener('keydown', onDocKeydown);
        }
      };
    }

    await loadLocalState();
    renderAll();
    syncSettingsModalDom();
    updateSettingsDot();
    if (localLoadWarnings.length > 0) {
      setBanner(localLoadWarnings.join(' '), 'err');
    }
  });
})();

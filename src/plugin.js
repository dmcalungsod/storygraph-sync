// StoryGraph Sync — CrossPoint / CrossInk Browser Plugin (v1.0.5)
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
    let stagedBooks = new Map();
    let sdBrowserPath = '/';
    let sdBrowserEntries = [];
    let sdBrowserLoaded = false;
    let sdBrowserLoading = false;
    let sdBrowserError = '';
    let currentReads = [];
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
    let bookSort = 'smart';
    const READ_SPINES_PER_SHELF = 8;
    const READ_BOOKCASE_PAGE_SIZE = 48;
    let selectedSpineKey = null;
    let readBookcaseLimit = READ_BOOKCASE_PAGE_SIZE;
    const sectionOpenState = { unlinked: true, reading: true, read: null, dnf: null };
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
    }

    async function persistPrefsToSd() {
      mapData.prefs = {
        deviceLabel: (deviceLabel || DEFAULT_DEVICE_LABEL).trim() || DEFAULT_DEVICE_LABEL,
        includeJournalNotes: Boolean(includeJournalNotes),
        autoCompact: Boolean(autoCompact),
        overwriteLowerInBatch: Boolean(overwriteLowerInBatch),
        viewMode: bookViewMode === 'list' ? 'list' : 'shelf'
      };
      try {
        await saveMapData();
      } catch (_) {}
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

    function setSyncProgress(percent, text, state, opLabel) {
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
    }

    function setBusy(isBusy) {
      busyLock = isBusy;
      const wrap = $('.sg-wrap');
      if (wrap) wrap.classList.toggle('sg-busy', isBusy);
      for (const btn of container.querySelectorAll('button')) {
        if (btn.id === 'sg-sync-cancel') continue;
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

    async function readPluginText(filename) {
      const res = await fetch(api.pluginFile(filename), { cache: 'no-store' });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Read ${filename} failed: HTTP ${res.status}`);
      return res.text();
    }

    async function writePluginText(filename, text) {
      return api.writeFile(pluginPath(PLUGIN_DIR, filename), utf8ToBase64(text));
    }

    async function saveMapData() {
      await writePluginText(MAP_FILE, JSON.stringify(mapData, null, 2));
    }

    async function saveHistoryData() {
      await writePluginText(HISTORY_FILE, JSON.stringify(historyData, null, 2));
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
      const [eventsText, mapText, backfillText, historyText] = await Promise.all([
        readPluginText(EVENTS_FILE),
        readPluginText(MAP_FILE),
        readPluginText(BACKFILL_FILE),
        readPluginText(HISTORY_FILE)
      ]);

      outboxRaw = eventsText || '';
      outboxBytes = new TextEncoder().encode(outboxRaw).length;
      outboxBooks = reduceEventsJsonl(outboxRaw);

      if (backfillText) {
        try {
          const parsedBackfill = JSON.parse(backfillText);
          if (parsedBackfill && typeof parsedBackfill === 'object') {
            outboxBooks = mergeBackfillIntoEvents(outboxBooks, parsedBackfill);
          }
        } catch (_) {}
      }

      if (mapText) {
        try {
          const parsed = JSON.parse(mapText);
          if (parsed && typeof parsed === 'object' && parsed.books && typeof parsed.books === 'object') {
            mapData = parsed;
          }
        } catch (_) {}
      }

      if (mapData.prefs && typeof mapData.prefs === 'object') {
        applyPrefsFromMap();
      } else if (
        deviceLabel !== DEFAULT_DEVICE_LABEL ||
        !includeJournalNotes ||
        !autoCompact ||
        overwriteLowerInBatch
      ) {
        await persistPrefsToSd();
      }

      if (historyText) {
        try {
          const parsedHist = JSON.parse(historyText);
          if (parsedHist && typeof parsedHist === 'object' && parsedHist.books && typeof parsedHist.books === 'object') {
            historyData = cloneHistoryData(parsedHist);
          }
        } catch (_) {}
      }
      const histMerge = mergeEventsIntoHistory(historyData, outboxRaw);
      if (histMerge.changed) {
        historyData = histMerge.history;
        try {
          await saveHistoryData();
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
        } catch (_) {}
      }
    }

    function buildBookRows() {
      const rows = [];
      const seenKeys = new Set();

      for (const book of outboxBooks.values()) {
        const match = findMappingForBook(mapData, book);
        const mapping = match ? match.entry : null;
        if (!mapping && isBookIgnored(mapData, book)) continue;
        seenKeys.add(book.sdPath);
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
          fromBackfillOnly: book.lastEvent === 'backfill',
          mapping
        });
      }

      for (const [key, mapping] of Object.entries(mapData.books || {})) {
        if (!mapping || seenKeys.has(key) || seenKeys.has(mapping.sdPath)) continue;
        const meta = extractFilenameMeta(mapping.sdPath || key);
        rows.push({
          key: mapping.sdPath || key,
          sdPath: mapping.sdPath || key,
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
          mapping
        });
      }

      for (const book of stagedBooks.values()) {
        if (!book || seenKeys.has(book.sdPath)) continue;
        seenKeys.add(book.sdPath);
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
      const acc = $('#sg-account-details');
      if (acc) acc.open = true;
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
          if (coverSaved) {
            try {
              await saveMapData();
            } catch (_) {}
          }
          const accDet = $('#sg-account-details');
          if (accDet) accDet.open = false;
          updateCookieBadge();
          renderBooks();
          setSyncProgress(
            100,
            `100% — Connected (${currentReads.length} Current Read(s))`,
            'done',
            'Connected'
          );
          setBanner(
            `Session verified. Found ${currentReads.length} Current Read(s) for quick linking.`,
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
      mapData.books[row.sdPath] = {
        bookId: selection.bookId,
        title: selection.title || (prev && prev.title) || row.title,
        author: selection.author || (prev && prev.author) || row.author,
        sdPath: row.sdPath,
        normFilename: extractFilenameMeta(row.sdPath).normFilename,
        documentHash: row.documentHash || (prev && prev.documentHash) || '',
        trackingMode: selection.trackingMode || (prev && prev.trackingMode) || 'percentage',
        pageCount: selection.pages || 0,
        status: selection.status || (prev && prev.status) || 'currently-reading',
        coverUrl: isChanging ? (selection.coverUrl || '') : (selection.coverUrl || (prev && prev.coverUrl) || ''),
        lastSyncedPercent: selection.percent ?? null,
        lastSyncedAt: null
      };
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
      mapping.pageCount = pageInfo.bookNumOfPages || mapping.pageCount || 0;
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
            setSyncProgress(100, res.summary);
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
            await writePluginText(EVENTS_FILE, compactEventsJsonl(outboxRaw, historyData));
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
          } else {
            renderBooks();
          }
          const dateNote = dateRes.updated ? ' (dates synced)' : '';
          setSyncProgress(100, `Marked "${row.title}" as Read on StoryGraph${dateNote}.`);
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

    async function pullAllStatuses() {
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
      await runExclusive(`Pulling status from StoryGraph (${total} book(s))...`, async () => {
        beginBatchCancelScope();
        try {
          let updated = 0;
          let unchanged = 0;
          let failed = 0;
          let cancelled = false;
          let lastError = '';

          setSyncProgress(0, `Pulling Status (0/${total})...`, 'active', 'Pulling');

          for (let i = 0; i < total; i++) {
            if (syncProgState.cancelRequested) {
              cancelled = true;
              break;
            }
            const row = linkedRows[i];
            if (i > 0 && pacingMs > 0) {
              await sleepMs(pacingMs);
              if (syncProgState.cancelRequested) {
                cancelled = true;
                break;
              }
            }
            const pct = Math.round(((i + 0.3) / total) * 100);
            setSyncProgress(pct, `Pulling ${i + 1} of ${total} (${pct}%) — "${row.title}"...`, 'active', 'Pulling');
            setBanner(`Pulling status ${i + 1}/${total}: "${row.title}"...`, 'muted');
            try {
              const res = await pullBookStatusCore(row);
              if (res.changed) {
                updated++;
                await saveMapData();
              } else {
                unchanged++;
              }
              const donePct = Math.round(((i + 1) / total) * 100);
              setSyncProgress(
                donePct,
                `${res.changed ? 'Updated' : 'Matched'} ${i + 1} of ${total} (${donePct}%) — "${row.title}"`,
                'active',
                'Pulling'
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
        } finally {
          endBatchCancelScope();
        }
      });
    }

    async function compactOutbox(opts) {
      const skipConfirm = Boolean(opts && opts.skipConfirm === true);
      if (!skipConfirm) {
        let ok = false;
        try {
          ok = await confirmAction(
            `Compact events.jsonl (${outboxBytes} B) down to the latest snapshot per book?`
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
          const compacted = compactEventsJsonl(outboxRaw, historyData);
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
      const blob = new Blob([payload], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'storygraph-sync-settings.json';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setBanner('Exported browser settings JSON.', 'ok');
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
        const text =
          typeof file.text === 'function'
            ? await file.text()
            : await new Promise((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result || ''));
                reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
                reader.readAsText(file);
              });
        importSettingsFromText(text);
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
        let text = '';
        if (typeof file.text === 'function') {
          text = await file.text();
        } else if (typeof FileReader !== 'undefined') {
          text = await new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result || ''));
            reader.onerror = () => reject(reader.error || new Error('Failed to read file'));
            reader.readAsText(file);
          });
        }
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
      syncViewToggle();
      updateCookieBadge();
      updateJournalNotePreview();
    }

    function renderHeaderStats() {
      const statsEl = $('#sg-header-stats');
      const rows = buildBookRows();
      const readingCount = rows.filter((r) => classifyBookRow(r) === 'reading').length;
      const readCount = rows.filter((r) => classifyBookRow(r) === 'read').length;
      const dnfCount = rows.filter((r) => classifyBookRow(r) === 'dnf').length;
      const unlinkedCount = rows.filter((r) => classifyBookRow(r) === 'unlinked').length;
      const pendingCount = getPendingSyncRows(rows).length;
      const pendingDatesCount = getDateSyncCandidateRows(rows).length;
      if (statsEl) {
        const warn = outboxBytes >= OUTBOX_WARN_BYTES ? ' (near 4 KB cap!)' : '';
        const showOutboxInHeader = outboxBytes >= Math.floor(OUTBOX_LIMIT_BYTES / 2);
        if (rows.length === 0) {
          statsEl.textContent = showOutboxInHeader
            ? `0 books · outbox ${outboxBytes}/${OUTBOX_LIMIT_BYTES} B${warn}`
            : '0 books tracked yet';
        } else {
          const parts = [`${readingCount} reading`, `${readCount} read`];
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
          'needs-sync': pendingCount,
          read: readCount,
          dnf: dnfCount,
          unlinked: unlinkedCount
        };
        const labels = {
          all: 'All',
          reading: 'Reading',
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

    function closeOpenMenus(exceptEl) {
      if (!container) return;
      for (const m of container.querySelectorAll('details.sg-menu')) {
        if (m !== exceptEl && m.open) {
          m.open = false;
          const card = typeof m.closest === 'function' ? m.closest('.sg-book') : null;
          if (card && card.classList) card.classList.remove('sg-menu-open');
        }
      }
    }

    function renderBookCard(row, opts = {}) {
      const m = row.mapping;
      const syncedPct =
        m && m.lastSyncedPercent !== null && m.lastSyncedPercent !== undefined
          ? `${m.lastSyncedPercent}%`
          : '—';
      const dur = formatDuration(row.durationSeconds);
      const fallbackDate = formatHumanDate(row.lastReadTs);
      const dateRange = formatHumanDateRange(row.startDate, row.lastDate, fallbackDate);
      const extraMetaParts = [
        dur ? `${esc(dur)} read` : '',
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
        } else if (row.devicePercent !== null && row.devicePercent === 100) {
          pill = '<span class="sg-pill sg-pill-ready">100% — Ready</span>';
        } else if (row.devicePercent !== null && row.devicePercent === m.lastSyncedPercent && isRowNeedsSync(row)) {
          pill = `<span class="sg-pill sg-pill-pending" title="Progress matches StoryGraph, but ${row.unsyncedJournalCount} reading session(s) are not yet in the Reading Journal">Journal unsynced</span>`;
        } else if (row.devicePercent !== null && row.devicePercent === m.lastSyncedPercent) {
          pill = '<span class="sg-pill sg-pill-done">Up to date</span>';
        } else if (row.devicePercent !== null) {
          pill = '<span class="sg-pill sg-pill-pending">Needs sync</span>';
        } else if (m.status === 'to-read') {
          pill = '<span class="sg-pill sg-pill-muted">To Read</span>';
        } else {
          pill = '<span class="sg-pill sg-pill-muted">Linked</span>';
        }
      }
      const folderHint = getSdFolderStatusHint(row.sdPath);
      const datesPill =
        m && isRowNeedsDateSync(row)
          ? '<span class="sg-pill sg-pill-dates" title="Device start/finish dates not yet pushed to StoryGraph">Dates unsynced</span>'
          : '';
      const statusExtraPills =
        (m && m.status === 'rereading' ? '<span class="sg-pill sg-pill-dates">Rereading</span>' : '') +
        (m && (folderHint === 'paused' || folderHint === 'did-not-finish') && m.status !== folderHint
          ? `<span class="sg-pill sg-pill-dates" title="Book is inside /${folderHint === 'paused' ? 'Paused' : 'DNF'}/ on SD card">In /${folderHint === 'paused' ? 'Paused' : 'DNF'}/</span>`
          : '');

      const hasHint = Boolean(m && (folderHint === 'paused' || folderHint === 'did-not-finish') && m.status !== folderHint);
      const needsAction = Boolean(m && (isRowNeedsSync(row) || (row.devicePercent === 100 && m.status !== 'read')));
      let actionsHtml = '';
      if (m) {
        const isOpen = activeLinkKey === row.key;
        const syncCls = needsAction ? 'sg-btn-sm sg-btn-primary' : 'sg-btn-sm';
        const syncLabel = needsAction ? 'Sync Now' : 'Re-sync';
        const syncTitle = needsAction
          ? 'Push current device progress to StoryGraph'
          : 'Re-check status &amp; sync dates on StoryGraph';
        const k = esc(row.key);
        const menuItem = (cls, attrs, label) =>
          `<button type="button" class="sg-btn sg-menu-item${cls ? ' ' + cls : ''}" role="menuitem" ${attrs}>${label}</button>`;
        const dnfCls = folderHint === 'did-not-finish' ? 'sg-btn-primary' : '';
        const pauseCls = folderHint === 'paused' ? 'sg-btn-primary' : '';
        const markReadItem =
          m.status === 'read'
            ? ''
            : menuItem('', `data-act="mark-read" data-key="${k}" title="Mark this book Read (100%) on StoryGraph"`, 'Mark Read');
        let statusItems = '';
        if (m.status === 'read') {
          statusItems = menuItem('', `data-act="start-reread" data-key="${k}" title="Start a reread on StoryGraph"`, 'Start Reread');
        } else if (m.status === 'paused') {
          statusItems =
            menuItem('', `data-act="resume-reading" data-key="${k}" title="Resume reading on StoryGraph"`, 'Resume') +
            markReadItem +
            menuItem(dnfCls, `data-act="mark-dnf" data-key="${k}" title="Mark as Did Not Finish (DNF) on StoryGraph"`, 'DNF');
        } else if (m.status === 'did-not-finish') {
          statusItems =
            menuItem('', `data-act="resume-reading" data-key="${k}" title="Resume reading on StoryGraph"`, 'Resume') +
            markReadItem;
        } else {
          statusItems =
            markReadItem +
            menuItem(pauseCls, `data-act="mark-paused" data-key="${k}" title="Mark as Paused on StoryGraph"`, 'Pause') +
            menuItem(dnfCls, `data-act="mark-dnf" data-key="${k}" title="Mark as Did Not Finish (DNF) on StoryGraph"`, 'DNF');
        }
        const menuPopHtml =
          statusItems +
          '<div class="sg-menu-sep" role="separator"></div>' +
          menuItem('', `data-act="pull-status" data-key="${k}" title="Pull current shelf status, progress, cover, and dates from StoryGraph"`, 'Pull Status') +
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
        const unlinkedMenuItem = row.staged
          ? `<button type="button" class="sg-btn sg-menu-item" role="menuitem" data-act="remove-staged" data-key="${k}">Remove</button>`
          : `<button type="button" class="sg-btn sg-menu-item" role="menuitem" data-act="ignore-book" data-key="${k}" title="Hide this book from the list (can be restored under Tools &amp; Preferences)">Ignore</button>`;
        actionsHtml =
          sgBtn('sg-btn-sm sg-btn-primary', `data-act="toggle-link" data-key="${k}"`, isOpen ? 'Close Linker' : 'Link Book') +
          `<details class="sg-menu" data-menu-key="${k}">` +
            `<summary class="sg-btn sg-btn-sm sg-menu-btn" title="More book options" aria-label="More options">⋯</summary>` +
            `<div class="sg-menu-pop" role="menu">${unlinkedMenuItem}</div>` +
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
        const crHtml = currentReads.length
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
                  ? `<img class="sg-res-cover" src="${esc(resCover)}" alt="" loading="lazy" referrerpolicy="no-referrer" />`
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

      const realHistSessions = getBookHistorySessions(historyData, row);
      const realHistDays = getBookHistoryDays(historyData, row);
      const histItems = getBookDisplayHistorySessions(historyData, row);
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
        const cleanJournalBtnHtml = m
          ? sgBtn('sg-btn-sm sg-btn-ghost', `data-act="clean-journal" data-key="${esc(row.key)}" title="Scan and clean stray 0% or duplicate 100% entries in this book's StoryGraph journal"`, 'Clean Journal')
          : '';
        const syncJournalBtnHtml =
          m && unsyncedHistCount > 0
            ? sgBtn('sg-btn-sm', `data-act="sync-journal" data-key="${esc(row.key)}" title="Post unsynced reading sessions to StoryGraph Reading Journal"`, `Sync Journal (${unsyncedHistCount})`)
            : '';
        const histBtnHtml =
          journalLinkHtml || quotesBtnHtml || cleanJournalBtnHtml || syncJournalBtnHtml
            ? `<div class="sg-history-foot">${journalLinkHtml}<div class="sg-row">${quotesBtnHtml}${cleanJournalBtnHtml}${syncJournalBtnHtml}</div></div>`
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
        const histFullText = `Reading history · ${histDayLabel}${sessSummary}`;
        historyHtml =
          `<details class="sg-history" data-history-key="${esc(row.key)}"${historyOpenByKey[row.key] ? ' open' : ''}>` +
            `<summary class="sg-history-sum"><span class="sg-history-label" title="${esc(histFullText)}"><span class="sg-history-prefix">Reading history · </span>${histDayLabel}<span class="sg-history-extra">${esc(sessSummary)}</span></span>${unsyncedBadge}</summary>` +
            `<div class="sg-history-list">${rowsHtml}${histBtnHtml}${quotesBoxHtml}</div>` +
          `</details>`;
      }

      const coverUrl = m && m.coverUrl ? normalizeCoverUrl(m.coverUrl) : '';
      const monogram = bookMonogram(row.title);
      const coverWrapCls = 'sg-cover-wrap' + (coverUrl ? '' : ' sg-cover-empty');
      const coverInnerHtml = coverUrl
        ? `<img class="sg-cover-img" src="${esc(coverUrl)}" alt="${esc(row.title)} cover" loading="lazy" referrerpolicy="no-referrer" /><span class="sg-cover-ph sg-cover-ph-hidden" aria-hidden="true">${esc(monogram)}</span>`
        : `<span class="sg-cover-ph" title="${m ? 'Book cover loads on Pull Status or Sync' : 'Link to StoryGraph to show book cover'}">${esc(monogram)}</span>`;
      const coverHtml =
        m && m.bookId
          ? `<a class="${coverWrapCls}" href="${BASE_URL}/books/${enc(m.bookId)}" target="_blank" rel="noopener noreferrer" title="Open ${esc(row.title)} on The StoryGraph">${coverInnerHtml}</a>`
          : `<div class="${coverWrapCls}">${coverInnerHtml}</div>`;

      const asSpine = Boolean(opts && opts.asSpine);
      const isSpineOpen =
        asSpine && (selectedSpineKey === row.key || activeLinkKey === row.key || Boolean(historyOpenByKey[row.key]));
      let spinePrefixHtml = '';
      if (asSpine) {
        const sp = computeBookSpineStyle(row);
        const spineStyle = `--sp-bg:${sp.bg};--sp-accent:${sp.accent};--sp-fg:${sp.text};--sp-foil:${sp.foil}`;
        const spineTip = `${row.title || 'Untitled'}${row.author ? ' — ' + row.author : ''}`;
        const fbHtml =
          `<span class="sg-case-cover-fb${coverUrl ? ' sg-cover-ph-hidden' : ''}">` +
            `<span class="sg-case-fb-title">${esc(row.title)}</span>` +
            (row.author ? `<span class="sg-case-fb-author">${esc(row.author)}</span>` : '') +
          `</span>`;
        const tileInnerHtml = coverUrl
          ? `<img class="sg-case-cover-img" src="${esc(coverUrl)}" alt="${esc(row.title)} cover" loading="lazy" referrerpolicy="no-referrer" />${fbHtml}`
          : fbHtml;
        const peekMeta = [syncedPct !== '—' ? syncedPct : '100%', dateRange || 'Read'].filter(Boolean).join(' · ');
        spinePrefixHtml =
          `<button type="button" class="sg-spine${isSpineOpen ? ' sg-spine-active' : ''}${needsAction ? ' sg-spine-needs-sync' : ''}"` +
            ` data-spine-key="${esc(row.key)}" aria-expanded="${isSpineOpen ? 'true' : 'false'}"` +
            ` title="${esc(spineTip)}" style="${spineStyle}">` +
            tileInnerHtml +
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
        `<div class="sg-book${asSpine ? ' sg-spine-item' : ''}${isSpineOpen ? ' sg-spine-open' : ''}${activeLinkKey === row.key ? ' sg-linking' : ''}${historyOpenByKey[row.key] ? ' sg-history-open' : ''}${hasHint ? ' sg-has-hint' : ''}${needsAction ? ' sg-needs-sync' : ''}${flashKey === row.key ? ' sg-flash' : ''}" data-book-key="${esc(row.key)}">` +
          spinePrefixHtml +
          `<div class="sg-book-top">` +
            `<div class="sg-cover-stage">${coverHtml}</div>` +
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

    function renderCaseDecorHtml() {
      return (
        '<div class="sg-case-decor" aria-hidden="true" title="Room to grow">' +
          '<svg viewBox="0 0 36 48" width="42" height="56" fill="none">' +
            '<path d="M18 28c-1-8-8-14-13-13 1 7 7 12 13 13z" fill="#6e9a82"/>' +
            '<path d="M18 28c1-10 8-17 13-15-1 8-7 13-13 15z" fill="#527d66"/>' +
            '<path d="M18 28c-2-11-1-19 1-23 3 5 4 13-1 23z" fill="#82ad95"/>' +
            '<path d="M10 29h16l-2.2 17H12.2L10 29z" fill="#c26d48"/>' +
            '<rect x="8.5" y="26.5" width="19" height="4" rx="1.5" fill="#d4805a"/>' +
          '</svg>' +
        '</div>'
      );
    }

    function renderReadBookcase(items) {
      const total = items.length;
      if (total === 0) return '';
      const visibleCount = Math.min(total, readBookcaseLimit);
      const visible = items.slice(0, visibleCount);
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
      return shelves.join('') + moreHtml;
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
            const card = typeof det.closest === 'function' ? det.closest('.sg-book') : null;
            if (det.open) {
              closeOpenMenus(det);
              if (card && card.classList) card.classList.add('sg-menu-open');
            } else if (card && card.classList) {
              card.classList.remove('sg-menu-open');
            }
          }
        });
      }
    }

    function renderBooks(opts = {}) {
      renderHeaderStats();
      const listEl = $('#sg-books-list');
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
      const allRows = buildBookRows();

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

      if (filtered.length === 0) {
        const qTrim = bookSearchQuery.trim();
        const msg = qTrim
          ? `No books match "${esc(qTrim)}".`
          : 'No books in this category.';
        listEl.innerHTML =
          `<div class="sg-empty-card sg-empty-inline"><span class="sg-muted">${msg}</span>` +
          `<button type="button" class="sg-btn sg-btn-sm" data-empty-act="reset-filter">${qTrim ? 'Clear search' : 'Show all books'}</button></div>`;
        linkerEnterKey = null;
        resultsEnterKey = null;
        flashKey = null;
        return;
      }

      if (activeFilter === 'all' && !bookSearchQuery.trim()) {
        const readingRows = filtered.filter((r) => classifyBookRow(r) === 'reading');
        const unlinkedRows = filtered.filter((r) => classifyBookRow(r) === 'unlinked');
        const readRows = filtered.filter((r) => classifyBookRow(r) === 'read');
        const dnfRows = filtered.filter((r) => classifyBookRow(r) === 'dnf');
        const unlinkedPriority = unlinkedRows.some((r) => r.staged);
        const readSec = {
          key: 'read',
          label: 'Read',
          items: readRows,
          open: sectionOpenState.read === null ? (readingRows.length === 0 && unlinkedRows.length === 0) : Boolean(sectionOpenState.read)
        };
        const dnfSec = {
          key: 'dnf',
          label: 'Did Not Finish',
          items: dnfRows,
          open:
            sectionOpenState.dnf === null
              ? readingRows.length === 0 && unlinkedRows.length === 0 && readRows.length === 0
              : Boolean(sectionOpenState.dnf)
        };
        const sections = unlinkedPriority
          ? [
              { key: 'unlinked', label: 'Unlinked & From SD', items: unlinkedRows, open: sectionOpenState.unlinked !== false },
              { key: 'reading', label: 'Currently Reading', items: readingRows, open: sectionOpenState.reading !== false },
              readSec,
              dnfSec
            ]
          : [
              { key: 'reading', label: 'Currently Reading', items: readingRows, open: sectionOpenState.reading !== false },
              { key: 'unlinked', label: 'Unlinked & From SD', items: unlinkedRows, open: sectionOpenState.unlinked !== false },
              readSec,
              dnfSec
            ];

        listEl.innerHTML = sections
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
        listEl.innerHTML = `<div class="sg-shelf-grid">${filtered.map(renderBookCard).join('')}</div>`;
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
        const itemsHtml = sdBrowserEntries
          .map((entry) => {
            const fullPath = joinSdPath(sdBrowserPath, entry.name);
            if (entry.isDirectory) {
              return (
                `<div class="sg-sd-row">` +
                  `<button type="button" class="sg-btn sg-sd-dir" data-sd-act="open-dir" data-path="${esc(fullPath)}">📁 ${esc(entry.name)}</button>` +
                  `<span class="sg-muted">Folder</span>` +
                `</div>`
              );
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
            return (
              `<div class="sg-sd-row">` +
                `<div><strong>${esc(meta.title)}</strong>${meta.author ? ' <span class="sg-muted">by ' + esc(meta.author) + '</span>' : ''}</div>` +
                ctrlHtml +
              `</div>`
            );
          })
          .join('');
        bodyHtml = `<div class="sg-sd-list">${itemsHtml}</div>`;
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
      '<style>' +
      '.sg-wrap,.sg-sync-prog{--b:var(--border-color,#d1d5db);--a:var(--accent-color,#6e9a82);--ah:var(--accent-hover-color,#5a8c73);--m:var(--label-color,#6b7280);--c:var(--card-bg,#fff);--g:var(--bg,#f3f4f6);--f:var(--font-color,#1f2933);--t:var(--title-color,#111827);--s:var(--accent-soft,rgba(110,154,130,0.12));--shelf-top:#e8dfd1;--shelf-face:#d4c5ae;--shelf-edge:#bba78c;--shelf-shadow:rgba(28,25,23,0.16);--case-wall:#ede4d6;--case-back:#f7f2ea;--case-trim:#c8b69b;font-size:0.93em;color:var(--f)}' +
      '.sg-wrap{display:flex;flex-direction:column;gap:10px}' +
      '.sg-wrap.sg-busy{opacity:0.88}' +
      '.sg-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:10px}' +
      '.sg-head-title{display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-bottom:2px}' +
      '.sg-head h2{margin:0;color:var(--t);font-size:1.22em}' +
      '.sg-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}' +
      '.sg-btn{padding:6px 12px;border:1px solid var(--b);border-radius:6px;background:var(--g);color:var(--f);font:inherit;font-size:0.88em;font-weight:500;cursor:pointer;transition:background-color .15s,border-color .15s,color .15s}' +
      '.sg-btn:hover:not(:disabled){background:var(--s);border-color:var(--a)}' +
      '.sg-btn:focus-visible{outline:2px solid var(--a);outline-offset:2px}' +
      '.sg-btn:disabled{opacity:0.48;cursor:not-allowed}' +
      '.sg-btn-primary{background:var(--a);border-color:var(--a);color:#fff}' +
      '.sg-btn-primary:hover:not(:disabled){background:var(--ah);border-color:var(--ah)}' +
      '.sg-btn-sm{padding:4px 10px;font-size:0.82em}' +
      '.sg-btn-ghost{background:transparent;border-color:transparent;color:var(--m)}' +
      '.sg-btn-ghost:hover:not(:disabled){background:var(--g);border-color:var(--b);color:var(--f)}' +
      '.sg-btn-danger:hover:not(:disabled),.sg-btn-ghost.sg-btn-danger:hover:not(:disabled){background:rgba(220,38,38,0.12);border-color:var(--danger-color,#dc2626);color:var(--danger-color,#dc2626)}' +
      '.sg-input{flex:1;min-width:180px;padding:7px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g);color:var(--f);font:inherit;font-size:0.94em}' +
      '.sg-input:focus{outline:none;border-color:var(--a);box-shadow:0 0 0 2px var(--s)}' +
      '.sg-select{padding:5px 9px;border:1px solid var(--b);border-radius:6px;background:var(--g);color:var(--f);font:inherit;font-size:0.84em;cursor:pointer;flex-shrink:0}' +
      '.sg-select:focus{outline:none;border-color:var(--a)}' +
      '.sg-view-toggle{display:inline-flex;border:1px solid var(--b);border-radius:6px;background:var(--g);padding:2px;gap:2px;flex-shrink:0}' +
      '.sg-view-btn{padding:3px 9px;border:none;border-radius:4px;background:transparent;color:var(--m);font:inherit;font-size:0.82em;font-weight:500;cursor:pointer;transition:background-color .15s,color .15s}' +
      '.sg-view-btn:hover:not(:disabled){color:var(--f)}' +
      '.sg-view-btn.sg-view-active{background:var(--c);color:var(--t);font-weight:600;box-shadow:0 1px 2px rgba(0,0,0,0.08)}' +
      '.sg-drawers{display:flex;flex-direction:column;gap:6px}' +
      '.sg-details{border:1px solid var(--b);border-radius:8px;padding:7px 12px;background:var(--c)}' +
      '.sg-details summary{cursor:pointer;font-weight:600;color:var(--t);font-size:0.94em}' +
      '.sg-subdetails{border:1px solid var(--b);border-radius:6px;padding:6px 10px;background:var(--g);margin:8px 0}' +
      '.sg-subdetails summary{cursor:pointer;font-size:0.86em;font-weight:600;color:var(--t)}' +
      '.sg-help-body{display:flex;flex-direction:column;gap:5px;margin-top:7px;font-size:0.84em;color:var(--m);line-height:1.45}' +
      '.sg-subblock{border-top:1px dashed var(--b);margin-top:10px;padding-top:10px}' +
      '.sg-field{display:flex;flex-direction:column;gap:4px;margin:10px 0}' +
      '.sg-field-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:8px}' +
      '.sg-field label{font-size:0.86em;color:var(--m)}' +
      '.sg-toolbar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px 10px;padding:2px 0 0 0}' +
      '.sg-tabs{display:flex;flex-wrap:wrap;gap:6px;align-items:center}' +
      '.sg-tab{padding:5px 10px;border:1px solid var(--b);border-radius:999px;background:transparent;color:var(--m);font:inherit;font-size:0.82em;font-weight:500;cursor:pointer;transition:background-color .15s,border-color .15s,color .15s}' +
      '.sg-tab:hover:not(:disabled){color:var(--f);border-color:var(--a)}' +
      '.sg-tab-active,.sg-tab-active:hover:not(:disabled){background:var(--s);border-color:var(--a);color:var(--t);font-weight:600}' +
      '.sg-toolbar-controls{display:flex;flex-wrap:nowrap;gap:6px;align-items:center;flex:1 1 310px;justify-content:flex-end;min-width:0}' +
      '.sg-search-input{flex:1 1 130px;min-width:110px;max-width:240px;padding:5px 10px;font-size:0.86em}' +
      '#sg-books-list{display:flex;flex-direction:column;gap:10px}' +
      '.sg-section{border:1px solid var(--b);border-radius:8px;background:var(--g);overflow:visible}' +
      '.sg-section-sum{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:9px 14px;cursor:pointer;font-weight:600;color:var(--t);list-style:none;user-select:none;border-radius:8px}' +
      '.sg-section[open]>.sg-section-sum{border-radius:8px 8px 0 0}' +
      '.sg-section-sum::-webkit-details-marker,.sg-history-sum::-webkit-details-marker,.sg-menu-btn::-webkit-details-marker{display:none}' +
      '.sg-section-title{display:inline-flex;align-items:center;gap:7px}' +
      '.sg-section-title::before{content:"▸";font-size:0.85em;color:var(--m)}' +
      '.sg-section[open] .sg-section-title::before,.sg-history[open] .sg-history-label::before{content:"▾"}' +
      '.sg-section-count{font-size:0.8em;font-weight:600;padding:1px 8px;border-radius:999px;background:var(--c);border:1px solid var(--b);color:var(--m)}' +
      '.sg-section-body{display:flex;flex-direction:column;gap:8px;padding:8px 10px 10px 10px;border-top:1px solid var(--b);border-radius:0 0 8px 8px}' +
      '.sg-shelf-grid{display:flex;flex-direction:column;gap:8px}' +
      '.sg-book{border:1px solid var(--b);border-radius:8px;padding:12px 14px;display:flex;flex-direction:column;gap:7px;background:var(--c);transition:border-color .15s}' +
      '.sg-book:hover{border-color:var(--a)}' +
      '.sg-book.sg-menu-open{position:relative;z-index:30}' +
      '.sg-book-top{display:grid;grid-template-columns:auto minmax(0,1fr) auto;gap:0 14px;align-items:start}' +
      '.sg-shelf-plank{display:none}' +
      '.sg-book-main{min-width:0;display:flex;flex-direction:column;gap:7px}' +
      '.sg-cover-stage{width:60px;height:90px;flex-shrink:0;position:relative}' +
      '.sg-cover-wrap{width:100%;height:100%;border-radius:3px 6px 6px 3px;border:1px solid var(--b);background:var(--g);overflow:hidden;display:flex;align-items:center;justify-content:center;text-decoration:none;color:var(--m);position:relative;box-shadow:0 2px 6px rgba(0,0,0,0.12);transition:transform .24s cubic-bezier(.22,1,.36,1),box-shadow .24s cubic-bezier(.22,1,.36,1),border-color .18s ease}' +
      '.sg-cover-wrap::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(90deg,rgba(255,255,255,0.22) 0%,rgba(255,255,255,0.05) 4px,rgba(0,0,0,0.16) 6px,rgba(255,255,255,0.08) 8px,transparent 14px)}' +
      '.sg-cover-wrap.sg-cover-empty{background:linear-gradient(145deg,var(--c) 0%,var(--s) 100%)}' +
      'a.sg-cover-wrap:hover{border-color:var(--a)}' +
      '.sg-cover-img{width:100%;height:100%;object-fit:cover;display:block}' +
      '.sg-cover-ph{font-size:0.95em;font-weight:700;letter-spacing:0.05em;color:var(--m);user-select:none}' +
      '.sg-cover-ph-hidden{display:none}' +
      '.sg-book-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:flex-start;gap:10px}' +
      '.sg-book-title-wrap{flex:1;min-width:0;display:flex;flex-wrap:wrap;align-items:center;gap:7px;font-weight:600;color:var(--t);line-height:1.35}' +
      '.sg-book-link{color:var(--t);text-decoration:none;display:inline-flex;align-items:baseline;gap:4px}' +
      '.sg-book-link:hover,.sg-journal-link:hover{color:var(--a);text-decoration:underline}' +
      '.sg-journal-link{color:var(--m);text-decoration:none;display:inline-flex;align-items:baseline;gap:3px;font-size:0.82em;font-weight:500}' +
      '.sg-ext{font-size:0.78em;opacity:0.62}' +
      '.sg-book-meta{color:var(--m);font-size:0.86em;line-height:1.45}' +
      '.sg-nowrap{white-space:nowrap}' +
      '.sg-book-foot{display:flex;align-items:center;gap:12px;margin-top:2px}' +
      '.sg-book-pct{font-size:0.86em;white-space:nowrap;color:var(--f)}' +
      '.sg-book-actions{display:flex;flex-wrap:wrap;gap:6px;align-items:center;flex-shrink:0}' +
      '.sg-menu{position:relative;display:inline-block}' +
      '.sg-menu-btn{list-style:none;display:inline-flex;align-items:center;justify-content:center;min-width:30px;padding:4px 8px;line-height:1.25;user-select:none}' +
      '.sg-menu-btn.sg-menu-hint{border-color:var(--a);color:var(--a);background:var(--s)}' +
      '.sg-wrap.sg-busy .sg-menu-btn{opacity:0.48;pointer-events:none}' +
      '.sg-menu-pop{position:absolute;right:0;top:calc(100% + 4px);min-width:168px;padding:4px;border-radius:8px;border:1px solid var(--b);background:var(--c);box-shadow:0 10px 28px rgba(0,0,0,0.16),0 2px 6px rgba(0,0,0,0.08);z-index:40;display:flex;flex-direction:column;gap:2px}' +
      '.sg-menu[open] .sg-menu-pop{animation:sg-pop .16s cubic-bezier(.22,1,.36,1);transform-origin:top right}' +
      '.sg-menu-item{width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:5px;padding:6px 10px;font-size:0.84em;font-weight:500;color:var(--f)}' +
      '.sg-menu-item:hover:not(:disabled){background:var(--s);border-color:transparent;color:var(--t)}' +
      '.sg-menu-item.sg-btn-primary{background:var(--s);color:var(--t);font-weight:600}' +
      '.sg-menu-item.sg-btn-danger{color:var(--danger-color,#dc2626)}' +
      '.sg-menu-item.sg-btn-danger:hover:not(:disabled){background:rgba(220,38,38,0.12);border-color:transparent;color:var(--danger-color,#dc2626)}' +
      '.sg-menu-sep{height:1px;background:var(--b);margin:3px 4px}' +
      '.sg-res-info{display:flex;align-items:center;gap:10px;min-width:0;flex:1}' +
      '.sg-res-cover{width:36px;height:54px;object-fit:cover;border-radius:4px;border:1px solid var(--b);background:var(--c);flex-shrink:0}' +
      '.sg-view-shelf .sg-section-body,.sg-view-shelf .sg-shelf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(156px,1fr));column-gap:0;row-gap:22px;padding:18px 10px 14px 10px;align-items:start;overflow:visible;background:linear-gradient(180deg,rgba(0,0,0,0.035) 0%,transparent 22px),var(--g)}' +
      '.sg-view-shelf .sg-shelf-grid{border:1px solid var(--b);border-radius:8px}' +
      '.sg-bookcase,.sg-case-shelf,.sg-case-row{display:contents}' +
      '.sg-case-plank,.sg-case-decor,.sg-spine,.sg-spine-peek,.sg-spine-close{display:none}' +
      '.sg-case-more{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;margin-top:4px;border-top:1px dashed var(--b);background:var(--c);border-radius:0 0 6px 6px}' +
      '.sg-view-shelf .sg-section-body.sg-bookcase,.sg-view-shelf .sg-shelf-grid.sg-bookcase{display:flex;flex-direction:column;align-items:stretch;gap:0;padding:12px;background:var(--case-wall)}' +
      '.sg-view-shelf .sg-case-shelf{display:flex;flex-direction:column;width:100%;box-sizing:border-box;background:linear-gradient(180deg,var(--case-back) 0%,var(--case-wall) 100%);border:2px solid var(--case-trim);border-bottom:none;box-shadow:inset 0 6px 14px -6px rgba(0,0,0,0.14);position:relative}' +
      '.sg-view-shelf .sg-case-shelf:first-child{border-radius:6px 6px 0 0}' +
      '.sg-view-shelf .sg-case-shelf:last-child{border-radius:0 0 6px 6px}' +
      '.sg-view-shelf .sg-case-shelf:only-child{border-radius:6px}' +
      '.sg-view-shelf .sg-case-shelf+.sg-case-shelf{border-top:none}' +
      '.sg-view-shelf .sg-case-row{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));column-gap:10px;row-gap:12px;align-items:end;justify-items:center;padding:16px 14px 0 14px;min-height:134px;box-sizing:border-box;width:100%;position:relative}' +
      '.sg-view-shelf .sg-case-decor{display:flex;align-items:flex-end;justify-content:center;width:100%;opacity:0.94;pointer-events:none}' +
      '.sg-view-shelf .sg-case-plank{display:block;width:100%;height:14px;position:relative;z-index:2;background:linear-gradient(180deg,var(--shelf-top) 0px,var(--shelf-top) 4px,var(--shelf-face) 4px,var(--shelf-edge) 14px);border-top:1px solid rgba(255,255,255,0.34);box-shadow:0 6px 12px -4px var(--shelf-shadow)}' +
      '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open){position:relative;width:100%;max-width:88px;border:none;border-radius:0;padding:0;margin:0;background:transparent;display:flex;flex-direction:column;align-items:center;gap:0}' +
      '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):hover,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):focus-within{z-index:25}' +
      '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-book-top,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-history,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-linker{display:none}' +
      '.sg-view-shelf .sg-spine{display:flex;width:100%;aspect-ratio:2 / 3;padding:0;box-sizing:border-box;border:1px solid rgba(0,0,0,0.18);border-radius:2px 6px 6px 2px;background:linear-gradient(145deg,var(--sp-bg),var(--sp-accent));color:var(--sp-fg);font:inherit;cursor:pointer;position:relative;overflow:hidden;box-shadow:0 1px 2px rgba(0,0,0,0.2),2px 5px 12px -2px rgba(0,0,0,0.34);transition:transform .22s cubic-bezier(.22,1,.36,1),box-shadow .22s ease,border-color .18s ease}' +
      '.sg-view-shelf .sg-spine::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(90deg,rgba(255,255,255,0.22) 0%,rgba(255,255,255,0.06) 3px,rgba(0,0,0,0.18) 5px,rgba(255,255,255,0.08) 7px,transparent 12px)}' +
      '.sg-view-shelf .sg-spine.sg-spine-needs-sync::before{content:"";position:absolute;top:5px;right:5px;width:9px;height:9px;border-radius:50%;background:#fbbf24;border:1.5px solid var(--c);box-shadow:0 1px 4px rgba(0,0,0,0.45);z-index:3;pointer-events:none}' +
      '.sg-view-shelf .sg-spine:hover,.sg-view-shelf .sg-spine:focus-visible{transform:translateY(-6px);border-color:var(--a);box-shadow:0 14px 24px -5px rgba(0,0,0,0.38),0 4px 8px -2px rgba(0,0,0,0.2);outline:none}' +
      '.sg-case-cover-img{width:100%;height:100%;object-fit:cover;display:block}' +
      '.sg-case-cover-fb{display:flex;flex-direction:column;justify-content:center;align-items:center;gap:4px;width:100%;height:100%;padding:10px 7px;box-sizing:border-box;text-align:center;position:relative}' +
      '.sg-case-cover-fb::before,.sg-case-cover-fb::after{content:"";position:absolute;left:8px;right:8px;height:1.5px;background:var(--sp-foil);opacity:0.55;pointer-events:none}' +
      '.sg-case-cover-fb::before{top:7px}' +
      '.sg-case-cover-fb::after{bottom:7px}' +
      '.sg-case-fb-title{font-size:0.72em;font-weight:700;line-height:1.2;display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden;word-break:break-word}' +
      '.sg-case-fb-author{font-size:0.62em;opacity:0.84;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}' +
      '.sg-case-cover-fb.sg-cover-ph-hidden{display:none}' +
      '.sg-view-shelf .sg-spine-peek{display:none;position:absolute;left:50%;bottom:calc(100% + 10px);transform:translateX(-50%);width:190px;padding:7px 10px;border-radius:8px;border:1px solid var(--b);background:var(--c);color:var(--f);box-shadow:0 12px 26px rgba(0,0,0,0.28);z-index:35;pointer-events:none;flex-direction:column;gap:2px}' +
      '.sg-peek-info{min-width:0;display:flex;flex-direction:column;gap:2px;text-align:left}' +
      '.sg-peek-title{font-size:0.8em;font-weight:600;color:var(--t);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}' +
      '.sg-peek-author,.sg-peek-meta{font-size:0.72em;color:var(--m);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
      '.sg-view-shelf .sg-book.sg-spine-item.sg-spine-open{grid-column:1 / -1;order:2;width:100%;box-sizing:border-box;margin:6px 0 10px 0;border:1px solid var(--a);border-radius:8px;padding:12px 14px;background:var(--c);box-shadow:0 10px 26px rgba(0,0,0,0.16);z-index:10}' +
      '.sg-view-shelf .sg-book.sg-spine-item.sg-spine-open>.sg-spine,.sg-view-shelf .sg-book.sg-spine-item.sg-spine-open>.sg-spine-peek{display:none}' +
      '.sg-view-shelf .sg-book.sg-spine-item.sg-spine-open .sg-spine-close{display:inline-flex;flex-shrink:0;margin-left:auto}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item){border:none;border-radius:0;padding:0;background:transparent;gap:0;position:relative;z-index:1}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):hover,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):focus-within{z-index:20}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item).sg-menu-open{z-index:40}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-top{display:grid;grid-template-columns:1fr;grid-template-rows:auto auto auto;gap:0;align-items:end}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-stage{grid-column:1;grid-row:1;width:calc(100% - 24px);max-width:152px;height:auto;aspect-ratio:2 / 3;justify-self:center;z-index:2;transition:transform .28s cubic-bezier(.22,1,.36,1)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):hover .sg-cover-stage,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):focus-within .sg-cover-stage,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item).sg-menu-open .sg-cover-stage{transform:translateY(-7px)}' +
      '.sg-view-shelf .sg-book.sg-needs-sync:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-stage::after{content:"";position:absolute;top:-4px;right:-4px;width:10px;height:10px;border-radius:50%;background:#d97706;border:2px solid var(--c);box-shadow:0 2px 6px rgba(0,0,0,0.35);z-index:5;pointer-events:none}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-wrap{border-radius:2px 7px 7px 2px;border-color:rgba(0,0,0,0.14);box-shadow:0 1px 2px rgba(0,0,0,0.16),3px 6px 14px -3px rgba(0,0,0,0.26),0 6px 6px -5px rgba(0,0,0,0.34)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):hover .sg-cover-wrap,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):focus-within .sg-cover-wrap,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item).sg-menu-open .sg-cover-wrap{border-color:var(--a);box-shadow:0 16px 28px -6px rgba(0,0,0,0.34),0 4px 10px -2px rgba(0,0,0,0.18)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-ph{font-size:1.5em;letter-spacing:0.08em}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-shelf-plank{display:block;grid-column:1;grid-row:2;width:100%;height:12px;position:relative;z-index:1;background:linear-gradient(180deg,var(--shelf-top) 0px,var(--shelf-top) 3px,var(--shelf-face) 3px,var(--shelf-edge) 12px);border-top:1px solid rgba(255,255,255,0.32);box-shadow:0 5px 10px -3px var(--shelf-shadow),0 2px 4px -1px var(--shelf-shadow)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions{grid-column:1;grid-row:1;align-self:end;justify-self:center;width:calc(100% - 24px);max-width:152px;z-index:4;box-sizing:border-box;padding:28px 8px 9px 8px;justify-content:center;flex-wrap:nowrap;gap:6px;border-radius:0 0 7px 2px;background:linear-gradient(to top,rgba(15,23,42,0.92) 0%,rgba(15,23,42,0.72) 62%,rgba(15,23,42,0) 100%);opacity:0;transform:translateY(8px);pointer-events:none;transition:opacity .22s cubic-bezier(.22,1,.36,1),transform .28s cubic-bezier(.22,1,.36,1)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):hover .sg-book-actions,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item):focus-within .sg-book-actions,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item).sg-menu-open .sg-book-actions,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item).sg-has-hint .sg-book-actions{opacity:1;transform:translateY(-7px);pointer-events:auto}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions>.sg-btn:not(.sg-btn-primary),.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions .sg-menu-btn{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.38);color:#fff;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions>.sg-btn:not(.sg-btn-primary):hover:not(:disabled),.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions .sg-menu-btn:hover:not(:disabled){background:rgba(255,255,255,0.32);border-color:#fff}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions .sg-menu-btn.sg-menu-hint{background:var(--a);border-color:#fff;color:#fff}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-main{grid-column:1;grid-row:3;padding:9px 10px 2px 10px;gap:4px}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-title-wrap{min-width:0;gap:4px;font-size:0.88em;line-height:1.3}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-link,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;width:100%;min-height:2.6em}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-pill{font-size:0.68em;padding:1px 6px}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-meta{font-size:0.78em;line-height:1.35;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:1.35em}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-meta-extra{display:none}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-foot{gap:6px;margin-top:2px}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-progress{min-width:44px;height:5px}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-pct{font-size:0.76em}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history{margin:4px 10px 0 10px;padding-top:5px}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history-sum{font-size:0.75em;gap:4px;flex-wrap:nowrap}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history-label{display:block;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history-label::before{content:"▸ History · ";font-size:1em}' +
      '.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history-prefix,.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-history-extra{display:none}' +
      '.sg-view-shelf .sg-book.sg-flash:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item){animation:none}' +
      '.sg-view-shelf .sg-book.sg-flash:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-wrap{animation:sg-flash 1.4s ease}' +
      '.sg-view-shelf .sg-book.sg-linking:not(.sg-spine-item),.sg-view-shelf .sg-book.sg-history-open:not(.sg-spine-item){grid-column:1 / -1;margin:4px 10px;border:1px solid var(--a);border-radius:8px;padding:12px 14px;background:var(--c);box-shadow:0 6px 20px rgba(0,0,0,0.08)}' +
      '.sg-history{border-top:1px dashed var(--b);padding-top:7px;margin-top:2px}' +
      '.sg-history-sum{display:flex;justify-content:space-between;align-items:center;gap:8px;cursor:pointer;font-size:0.82em;font-weight:500;color:var(--m);list-style:none;user-select:none}' +
      '.sg-history-sum:hover{color:var(--f)}' +
      '.sg-history-label{display:inline-flex;align-items:center;gap:5px}' +
      '.sg-history-label::before{content:"▸";font-size:0.85em}' +
      '.sg-history-list{display:flex;flex-direction:column;gap:5px;margin-top:7px;padding:8px 10px;border-radius:6px;background:var(--g);border:1px solid var(--b)}' +
      '.sg-history-row{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:0.82em}' +
      '.sg-history-skipped{opacity:0.62}' +
      '.sg-history-skipped .sg-history-date{text-decoration:line-through}' +
      '.sg-history-date{color:var(--f);font-weight:500;white-space:nowrap}' +
      '.sg-history-meta{color:var(--m)}' +
      '.sg-history-foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin-top:4px;padding-top:5px;border-top:1px solid var(--b)}' +
      '.sg-quotes-box{display:flex;flex-direction:column;gap:6px;margin-top:6px;padding-top:6px;border-top:1px dashed var(--b)}' +
      '.sg-quote-row{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;padding:6px 8px;border:1px solid var(--b);border-radius:6px;background:var(--c);font-size:0.82em}' +
      '.sg-quote-text{flex:1;line-height:1.4;word-break:break-word}' +
      '.sg-progress{position:relative;flex:1;height:7px;border-radius:999px;background:var(--b);overflow:hidden;max-width:260px;min-width:80px}' +
      '.sg-progress-fill,.sg-progress-synced{position:absolute;top:0;left:0;bottom:0;border-radius:999px;background:var(--a);transition:width .45s cubic-bezier(.22,1,.36,1),background-color .25s ease,opacity .25s ease}' +
      '.sg-progress-fill.sg-progress-ahead{opacity:0.35}' +
      '.sg-progress-done{background:#16a34a}' +
      '.sg-book.sg-linking{border-color:var(--a);box-shadow:0 0 0 2px var(--s)}' +
      '.sg-linker{border-top:1px dashed var(--b);padding-top:10px;display:flex;flex-direction:column;gap:10px}' +
      '.sg-linker-head{font-size:0.84em;color:var(--m);display:flex;justify-content:space-between;align-items:center}' +
      '.sg-enter,.sg-book.sg-expanding,.sg-history[open] .sg-history-list{animation:sg-reveal .24s cubic-bezier(.22,1,.36,1)}' +
      '.sg-flash{animation:sg-flash 1.4s ease}' +
      '.sg-searching{display:flex;align-items:center;gap:8px;padding:8px 10px;border:1px dashed var(--b);border-radius:6px;background:var(--g)}' +
      '.sg-spinner{width:14px;height:14px;border:2px solid var(--b);border-top-color:var(--a);border-radius:50%;flex-shrink:0;animation:sg-spin .75s linear infinite}' +
      '.sg-subsec{display:flex;flex-direction:column;gap:6px}' +
      '.sg-chip-list{display:flex;flex-wrap:wrap;gap:6px}' +
      '.sg-results{display:flex;flex-direction:column;gap:6px;max-height:220px;overflow:auto}' +
      '.sg-res-row,.sg-sd-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g)}' +
      '.sg-pill{font-size:0.74em;font-weight:600;padding:2px 8px;border-radius:999px;border:1px solid transparent;white-space:nowrap}' +
      '.sg-pill-btn{cursor:pointer;font-family:inherit;line-height:1.3;transition:filter .15s,border-color .15s}' +
      '.sg-pill-btn:hover{filter:brightness(0.95);border-color:var(--a)}' +
      '.sg-pill-done{background:rgba(22,163,74,0.14);border-color:rgba(22,163,74,0.3);color:#15803d}' +
      '.sg-pill-pending{background:rgba(217,119,6,0.14);border-color:rgba(217,119,6,0.3);color:#b45309}' +
      '.sg-pill-ready{background:rgba(37,99,235,0.14);border-color:rgba(37,99,235,0.3);color:#1d4ed8}' +
      '.sg-pill-dates{background:rgba(37,99,235,0.1);border-color:rgba(37,99,235,0.28);color:#1d4ed8}' +
      '.sg-pill-err{background:rgba(220,38,38,0.14);border-color:rgba(220,38,38,0.35);color:#b91c1c}' +
      '.sg-pill-unlinked,.sg-pill-muted{background:var(--s);border-color:var(--b);color:var(--m)}' +
      '.sg-empty-card{display:flex;flex-direction:column;gap:8px;padding:14px 16px;border:1px dashed var(--b);border-radius:8px;background:var(--c);line-height:1.5}' +
      '.sg-empty-inline{flex-direction:row;flex-wrap:wrap;align-items:center;justify-content:space-between;padding:10px 14px}' +
      '.sg-banner{padding:6px 10px;border-radius:6px;border:1px solid var(--b);background:var(--g);font-size:0.86em;transition:background-color .2s,border-color .2s}' +
      '.sg-banner.sg-ok{background:rgba(22,163,74,0.1);border-color:rgba(22,163,74,0.35)}' +
      '.sg-banner.sg-err{background:rgba(220,38,38,0.1);border-color:rgba(220,38,38,0.35)}' +
      '.sg-outbox-alert{display:none;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;padding:8px 12px;border-radius:8px;border:1px solid rgba(220,38,38,0.4);background:rgba(220,38,38,0.08);font-size:0.86em}' +
      '.sg-outbox-alert.show{display:flex}' +
      '.sg-sd-bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;margin:10px 0}' +
      '.sg-sd-crumbs{display:flex;flex-wrap:wrap;gap:4px;align-items:center}' +
      '.sg-sd-list{display:flex;flex-direction:column;gap:6px;max-height:260px;overflow:auto}' +
      '.sg-sd-dir{font-weight:600}' +
      '.sg-sync-prog{position:fixed;inset:0;width:100%;height:100%;margin:0;padding:16px;box-sizing:border-box;z-index:9999;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.48);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);opacity:0;visibility:hidden;pointer-events:none;transition:opacity .2s ease,visibility .2s}' +
      '.sg-sync-prog.show{opacity:1;visibility:visible;pointer-events:auto}' +
      '.sg-sync-card{width:min(440px,100%);background:var(--c);border:1px solid var(--b);border-radius:12px;padding:18px 20px;box-sizing:border-box;box-shadow:0 18px 48px rgba(0,0,0,0.32),0 2px 8px rgba(0,0,0,0.14);transform:scale(0.96);transition:transform .22s cubic-bezier(.22,1,.36,1),border-color .22s ease}' +
      '.sg-sync-prog.show .sg-sync-card{transform:scale(1)}' +
      '.sg-sync-prog.active .sg-sync-card{border-color:var(--a)}' +
      '.sg-sync-prog.done .sg-sync-card{border-color:rgba(22,163,74,0.5)}' +
      '.sg-sync-prog.err .sg-sync-card{border-color:rgba(220,38,38,0.55)}' +
      '.sg-sync-head{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-bottom:7px}' +
      '.sg-sync-status{display:inline-flex;align-items:center;gap:7px;font-weight:600;font-size:0.88em;color:var(--t);min-width:0}' +
      '.sg-sync-icon{width:14px;height:14px;display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;font-size:0.82em;font-weight:700;border-radius:50%}' +
      '.sg-sync-prog.active .sg-sync-icon{border:2px solid var(--b);border-top-color:var(--a);box-sizing:border-box;animation:sg-spin .75s linear infinite}' +
      '.sg-sync-prog.done .sg-sync-icon{background:rgba(22,163,74,0.16);color:#15803d}' +
      '.sg-sync-prog.done .sg-sync-icon::before{content:"✓"}' +
      '.sg-sync-prog.err .sg-sync-icon{background:rgba(220,38,38,0.16);color:#b91c1c}' +
      '.sg-sync-prog.err .sg-sync-icon::before{content:"!"}' +
      '.sg-sync-prog.cancelled .sg-sync-card{border-color:rgba(217,119,6,0.5)}' +
      '.sg-sync-prog.cancelled .sg-sync-icon{background:rgba(217,119,6,0.16);color:#b45309}' +
      '.sg-sync-prog.cancelled .sg-sync-icon::before{content:"■"}' +
      '.sg-sync-bar{width:100%;height:8px;background-color:var(--b);border-radius:999px;overflow:hidden;position:relative}' +
      '.sg-sync-fill{height:100%;background-color:var(--a);border-radius:999px;width:0%;position:relative;overflow:hidden;transition:width .42s cubic-bezier(.22,1,.36,1),background-color .25s ease}' +
      '.sg-sync-fill.sg-no-anim{transition:none!important}' +
      '.sg-sync-prog.active .sg-sync-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent 0%,rgba(255,255,255,0.32) 50%,transparent 100%);animation:sg-shimmer 1.3s ease-in-out infinite}' +
      '.sg-sync-prog.done .sg-sync-fill{background-color:#16a34a}' +
      '.sg-sync-prog.err .sg-sync-fill{background-color:var(--danger-color,#dc2626)}' +
      '.sg-sync-prog.cancelled .sg-sync-fill{background-color:#d97706}' +
      '.sg-sync-text{margin-top:6px;font-size:.82em;color:var(--m);line-height:1.35;word-break:break-word}' +
      '.sg-sync-foot{display:none;justify-content:flex-end;margin-top:10px}' +
      '.sg-sync-prog.active.cancellable .sg-sync-foot{display:flex}' +
      '.sg-sync-right{display:flex;align-items:center;gap:6px;flex-shrink:0}' +
      '.sg-sync-pct{font-variant-numeric:tabular-nums;font-weight:600;font-size:0.86em;color:var(--f)}' +
      '.sg-sync-dismiss{display:none;background:transparent;border:none;color:var(--m);cursor:pointer;font-size:1.15em;line-height:1;padding:0 4px;border-radius:4px}' +
      '.sg-sync-dismiss:hover{color:var(--f);background:var(--g)}' +
      '.sg-sync-prog.done .sg-sync-dismiss,.sg-sync-prog.err .sg-sync-dismiss,.sg-sync-prog.cancelled .sg-sync-dismiss{display:inline-block}' +
      '.sg-import-box{display:none;margin-top:10px;padding:10px 12px;border-radius:6px;border:1px solid var(--b);background:var(--g);flex-direction:column;gap:8px}' +
      '.sg-import-box.show{display:flex}' +
      '.sg-textarea{width:100%;min-height:96px;padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--c);color:var(--f);box-sizing:border-box;font-family:monospace;font-size:0.84em;resize:vertical}' +
      '.sg-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer}' +
      '.sg-muted{color:var(--m);font-size:0.86em}.sg-ok{color:#15803d;font-weight:600}.sg-warn{color:#b45309;font-size:0.86em;font-weight:600}.sg-err{color:#b91c1c;font-weight:600}' +
      '@keyframes sg-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}' +
      '@keyframes sg-reveal{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}' +
      '@keyframes sg-pop{from{opacity:0;transform:translateY(-4px) scale(0.96)}to{opacity:1;transform:translateY(0) scale(1)}}' +
      '@keyframes sg-flash{0%{border-color:var(--a);box-shadow:0 0 0 3px var(--s)}100%{border-color:var(--b);box-shadow:none}}' +
      '@keyframes sg-spin{to{transform:rotate(360deg)}}' +
      '@media(hover:hover){.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):hover .sg-spine-peek,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):focus-within .sg-spine-peek{display:flex}}' +
      '@media(hover:none),(pointer:coarse){.sg-view-shelf .sg-book:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-book-actions{opacity:1;transform:none;pointer-events:auto}}' +
      '@media(max-width:560px){.sg-toolbar-controls{flex-wrap:wrap;flex:1 1 100%}.sg-search-input{flex:1 1 100%;max-width:none}.sg-view-shelf .sg-section-body:not(.sg-bookcase),.sg-view-shelf .sg-shelf-grid:not(.sg-bookcase){grid-template-columns:repeat(2,minmax(0,1fr));padding:14px 6px 12px 6px}.sg-view-shelf .sg-case-row{grid-template-columns:repeat(4,minmax(0,1fr));column-gap:8px;padding:12px 10px 0 10px;min-height:110px}.sg-view-list .sg-book-top,.sg-view-shelf .sg-book.sg-linking .sg-book-top,.sg-view-shelf .sg-book.sg-history-open .sg-book-top,.sg-view-shelf .sg-book.sg-spine-open .sg-book-top{grid-template-columns:auto minmax(0,1fr)}.sg-view-list .sg-book-actions,.sg-view-shelf .sg-book.sg-linking .sg-book-actions,.sg-view-shelf .sg-book.sg-history-open .sg-book-actions,.sg-view-shelf .sg-book.sg-spine-open .sg-book-actions{grid-column:2 / 3;margin-top:6px}}' +
      '@media(prefers-reduced-motion:reduce){.sg-progress-fill,.sg-progress-synced,.sg-sync-prog,.sg-sync-card,.sg-sync-fill,.sg-banner,.sg-cover-stage,.sg-cover-wrap,.sg-book-actions,.sg-spine{transition:none}.sg-sync-prog.active .sg-sync-fill::after,.sg-sync-prog.active .sg-sync-icon,.sg-enter,.sg-book.sg-expanding,.sg-history[open] .sg-history-list,.sg-flash,.sg-spinner,.sg-menu[open] .sg-menu-pop{animation:none}}' +
      '@media(prefers-color-scheme:dark){' +
      '.sg-wrap,.sg-sync-prog{--shelf-top:#443b33;--shelf-face:#302923;--shelf-edge:#211c18;--shelf-shadow:rgba(0,0,0,0.55);--case-wall:#29231d;--case-back:#1f1b17;--case-trim:#4d4237}' +
      '.sg-pill-done,.sg-ok{color:#4ade80}' +
      '.sg-pill-pending,.sg-warn{color:#fbbf24}' +
      '.sg-view-shelf .sg-book.sg-needs-sync:not(.sg-linking):not(.sg-history-open):not(.sg-spine-item) .sg-cover-stage::after{background:#fbbf24}' +
      '.sg-pill-ready,.sg-pill-dates{color:#93c5fd}' +
      '.sg-progress-done,.sg-sync-prog.done .sg-sync-fill{background-color:#22c55e}' +
      '.sg-sync-prog.err .sg-sync-fill{background-color:#f87171}' +
      '.sg-sync-prog.cancelled .sg-sync-fill{background-color:#fbbf24}' +
      '.sg-sync-card{box-shadow:0 20px 56px rgba(0,0,0,0.62),0 2px 10px rgba(0,0,0,0.35)}' +
      '.sg-sync-prog.done .sg-sync-icon{color:#4ade80}' +
      '.sg-sync-prog.err .sg-sync-icon{color:#f87171}' +
      '.sg-sync-prog.cancelled .sg-sync-icon{color:#fbbf24}' +
      '.sg-err,.sg-pill-err,.sg-btn-ghost.sg-btn-danger:hover:not(:disabled),.sg-menu-item.sg-btn-danger,.sg-menu-item.sg-btn-danger:hover:not(:disabled){color:#f87171}' +
      '.sg-menu-pop{box-shadow:0 12px 32px rgba(0,0,0,0.52),0 2px 8px rgba(0,0,0,0.3)}' +
      '}' +
      '</style>' +
      '<div class="sg-wrap">' +
        '<div class="sg-head">' +
          '<div>' +
            '<div class="sg-head-title"><h2>StoryGraph Sync</h2><button type="button" id="sg-session-pill" class="sg-pill sg-pill-btn sg-pill-unlinked" aria-controls="sg-account-details"></button></div>' +
            '<div id="sg-header-stats" class="sg-muted">Loading...</div>' +
          '</div>' +
          '<div class="sg-row">' +
            '<button type="button" class="sg-btn sg-btn-primary" id="sg-sync-all" title="Sequentially sync all linked books with unsynced progress or journal sessions" disabled>Sync All</button>' +
            '<button type="button" class="sg-btn" id="sg-sync-dates" title="Push device start &amp; finish dates to StoryGraph for linked books" disabled>Sync Dates</button>' +
            '<button type="button" class="sg-btn" id="sg-refresh">Refresh</button>' +
          '</div>' +
        '</div>' +
        '<div id="sg-banner" class="sg-banner sg-muted">Ready.</div>' +
        '<div id="sg-outbox-alert" class="sg-outbox-alert" role="alert">' +
          '<span id="sg-outbox-alert-text" class="sg-err"></span>' +
          '<button type="button" class="sg-btn sg-btn-sm sg-btn-primary" id="sg-quick-compact" title="Save all sessions to reading-history.json and shrink events.jsonl now">Compact Now</button>' +
        '</div>' +
        '<div class="sg-drawers">' +
          '<details class="sg-details" id="sg-account-details">' +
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
          '<details class="sg-details" id="sg-tools-details">' +
            '<summary>Tools &amp; Preferences <span id="sg-tools-badge" class="sg-muted" style="font-weight:400;margin-left:8px"></span></summary>' +
            '<div class="sg-row" style="margin-top:10px">' +
              '<button type="button" class="sg-btn" id="sg-pull-all" title="Pull latest StoryGraph shelf status, progress, book covers, and dates for all linked books">Pull Status &amp; Covers</button>' +
              '<button type="button" class="sg-btn" id="sg-load-clippings" title="Load highlights from /My Clippings.txt on SD card">Load Clippings</button>' +
              '<button type="button" class="sg-btn" id="sg-clean-journals" title="Scan linked StoryGraph Reading Journals and remove bogus 0% or duplicate 100% entries">Clean Journals</button>' +
              '<button type="button" class="sg-btn" id="sg-compact" title="Shrink events.jsonl down to 1 latest snapshot per book (keeps outbox under 4 KB)">Compact Outbox</button>' +
              '<button type="button" class="sg-btn" id="sg-import-history" title="Import per-day sessions from a file or multi-line paste (CrossPoint Sync export, reading-history.json, or events.jsonl)">Import Session History</button>' +
            '</div>' +
            '<div class="sg-row" style="gap:14px;margin-top:10px">' +
              '<label class="sg-muted sg-check" title="Automatically compact events.jsonl after a successful Sync All"><input type="checkbox" id="sg-auto-compact" /> Auto-compact after Sync All</label>' +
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
            '<details class="sg-subdetails" id="sg-ignored-details" style="margin-top:10px">' +
              '<summary>Ignored Books <span id="sg-ignored-count" class="sg-muted" style="font-weight:400;margin-left:6px">(0)</span></summary>' +
              '<div id="sg-ignored-list" style="margin-top:8px"></div>' +
            '</details>' +
          '</details>' +
          '<details class="sg-details" id="sg-sd-details">' +
            '<summary>Browse SD Library <span id="sg-sd-badge" class="sg-muted" style="font-weight:400;margin-left:8px"></span></summary>' +
            '<div id="sg-sd-browser" style="margin-top:10px"></div>' +
          '</details>' +
        '</div>' +
        '<div id="sg-books-toolbar" class="sg-toolbar">' +
          '<div id="sg-filter-tabs" class="sg-tabs" role="tablist" aria-label="Filter books">' +
            '<button type="button" class="sg-tab sg-tab-active" data-filter="all" role="tab" aria-selected="true">All</button>' +
            '<button type="button" class="sg-tab" data-filter="reading" role="tab" aria-selected="false">Reading</button>' +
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
            '</select>' +
            '<div id="sg-view-toggle" class="sg-view-toggle" role="group" aria-label="Book layout view">' +
              '<button type="button" class="sg-view-btn sg-view-active" data-view="shelf" aria-pressed="true" title="Bookshelf view with larger covers and hover actions">Shelf</button>' +
              '<button type="button" class="sg-view-btn" data-view="list" aria-pressed="false" title="Compact list view">List</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div id="sg-books-list" class="sg-view-shelf"></div>' +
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
          '<div class="sg-sync-foot"><button type="button" id="sg-sync-cancel" class="sg-btn sg-btn-sm sg-btn-danger" title="Stop batch cleanly after the current book finishes">Cancel</button></div>' +
        '</div>' +
      '</div>';

    const sessionPillBtn = $('#sg-session-pill');
    if (sessionPillBtn) {
      sessionPillBtn.addEventListener('click', () => {
        const acc = $('#sg-account-details');
        if (!acc) return;
        acc.open = !acc.open;
        if (acc.open) {
          const inp = $('#sg-cookie-input');
          if (inp && typeof inp.focus === 'function') inp.focus();
        }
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
        renderBooks();
      }
    });
    $('#sg-book-search').addEventListener('input', (e) => {
      bookSearchQuery = e && e.target ? String(e.target.value || '') : '';
      renderBooks();
    });
    $('#sg-book-sort').addEventListener('change', (e) => {
      bookSort = (e && e.target && e.target.value) || 'smart';
      renderBooks();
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
          renderBooks();
          persistPrefsToSd();
        }
      });
    }
    $('#sg-refresh').addEventListener('click', async () => {
      try {
        hideSyncProgress();
        await loadLocalState();
        renderAll();
        setBanner('Refreshed local outbox and mappings.', 'ok');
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
          renderBooks();
          renderSdBrowser();
          renderIgnoredBooks();
          setBanner(`Ignored "${row.title}". Restore anytime under Tools & Preferences.`, 'muted');
        } else if (act === 'pick-cr') {
          const bid = btn && btn.getAttribute('data-bookid');
          const cr = currentReads.find((c) => c.bookId === bid);
          if (cr) await linkBook(row, Object.assign({ status: 'currently-reading' }, cr));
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
      const spineBtn = e && e.target ? e.target.closest('button[data-spine-key]') : null;
      if (spineBtn) {
        const sk = spineBtn.getAttribute('data-spine-key');
        if (sk) {
          const closing = selectedSpineKey === sk;
          selectedSpineKey = closing ? null : sk;
          renderBooks(closing ? { anchorKey: sk } : { scrollToKey: sk, scrollBlock: 'center' });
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
        renderBooks(sk ? { anchorKey: sk } : {});
        return;
      }
      const moreBtn = e && e.target ? e.target.closest('button[data-read-more]') : null;
      if (moreBtn) {
        const mode = moreBtn.getAttribute('data-read-more');
        if (mode === 'all') readBookcaseLimit = Infinity;
        else readBookcaseLimit += READ_BOOKCASE_PAGE_SIZE;
        renderBooks();
        return;
      }
      const emptyBtn = e && e.target ? e.target.closest('button[data-empty-act]') : null;
      if (emptyBtn) {
        const emptyAct = emptyBtn.getAttribute('data-empty-act');
        if (emptyAct === 'open-account') {
          const acc = $('#sg-account-details');
          if (acc) acc.open = true;
          const inp = $('#sg-cookie-input');
          if (inp && typeof inp.focus === 'function') inp.focus();
        } else if (emptyAct === 'open-sd') {
          const sdDet = $('#sg-sd-details');
          if (sdDet) sdDet.open = true;
          if (!sdBrowserLoaded && !sdBrowserLoading) await loadSdFolder(sdBrowserPath);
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
        const card = typeof parentMenu.closest === 'function' ? parentMenu.closest('.sg-book') : null;
        if (card && card.classList) card.classList.remove('sg-menu-open');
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
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('click', (e) => {
        if (!e || !e.target || typeof e.target.closest !== 'function' || !e.target.closest('details.sg-menu')) {
          closeOpenMenus(null);
        }
      });
      document.addEventListener('keydown', (e) => {
        if (e && e.key === 'Escape') closeOpenMenus(null);
      });
    }

    await loadLocalState();
    renderAll();
    if (!cookieMap._storygraph_session) {
      const details = $('#sg-account-details');
      if (details) details.open = true;
    }
  });
})();

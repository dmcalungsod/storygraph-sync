// StoryGraph Sync — Pure Core Helpers (core.js)
// Loaded dynamically by plugin.js via api.pluginFile("core.js"); exports globalThis.__StoryGraphSync.
(function () {
  'use strict';

  const BASE_URL = 'https://app.thestorygraph.com';
  const DEFAULT_DEVICE_LABEL = 'CrossPoint';
  const OUTBOX_LIMIT_BYTES = 4096;
  const OUTBOX_WARN_BYTES = 3072;
  const PLUGIN_FILE_LIMIT_BYTES = 262144;
  const PLUGIN_FILE_WARN_BYTES = 204800;
  const HISTORY_ARCHIVE_THRESHOLD_BYTES = 184320;
  const FETCH_RETRY_DELAYS_MS = [900, 1800];
  const CLEAN_JOURNALS_PACING_MS = 600;
  const enc = encodeURIComponent;

  function computePercentFromBp(bpVal, scaleVal) {
    const bp = toFiniteNumber(bpVal);
    if (bp === null) return null;
    if (bp <= 0) return 0;
    const scaleRaw = toFiniteNumber(scaleVal);
    const scale = scaleRaw && scaleRaw > 0 ? scaleRaw : 10000;
    return Math.max(1, Math.min(100, Math.round((bp / scale) * 100)));
  }

  function isTransientFetchError(err, fetchRes) {
    const st =
      (fetchRes && typeof fetchRes.status === 'number' ? fetchRes.status : null) ??
      (err && typeof err.status === 'number' ? err.status : null);
    if (st === 401 || st === 403 || st === 503 || st === 422) return false;
    const rawMsg =
      (fetchRes && fetchRes.error ? String(fetchRes.error) + ' ' : '') +
      (err && err.message ? String(err.message) : err ? String(err) : '');
    const lower = rawMsg.toLowerCase();
    if (
      lower.includes('cloudflare') ||
      lower.includes('sign_in') ||
      lower.includes('expired') ||
      lower.includes('blocked') ||
      /\b(401|403|503|422)\b/.test(lower)
    ) {
      return false;
    }
    if (st === 502 || st === 504 || st === 408 || st === 500) return true;
    if (fetchRes && fetchRes.complete === false) return true;
    return (
      lower.includes('transport failure') ||
      lower.includes('timeout') ||
      lower.includes('timed out') ||
      lower.includes('socket') ||
      lower.includes('econnreset') ||
      lower.includes('econnrefused') ||
      lower.includes('epipe') ||
      lower.includes('network') ||
      lower.includes('failed to fetch') ||
      lower.includes('incomplete') ||
      /\b(502|504)\b/.test(lower)
    );
  }

  function pluginPath(dir, filename) {
    const cleanDir =
      typeof dir === 'string' && dir.startsWith('/')
        ? dir.replace(/\/+$/, '')
        : '/.crosspoint/plugins/storygraph-sync';
    const cleanFile = String(filename || '').replace(/^\/+/, '');
    return `${cleanDir}/${cleanFile}`;
  }

  function utf8ToBase64(str) {
    const bytes = new TextEncoder().encode(String(str ?? ''));
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return btoa(bin);
  }

  function toFiniteNumber(val) {
    if (val === null || val === undefined || val === '') return null;
    const n = Number(val);
    return Number.isFinite(n) ? n : null;
  }

  function normalizeText(value) {
    return String(value || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
  }

  function extractFilenameMeta(sdPath) {
    const raw = String(sdPath || '');
    const filename = raw.split('/').pop() || raw;
    const stem = filename.replace(/\.(epub|txt|xtc|kepub|pdf|md)$/i, '').trim();
    const sepIdx = stem.lastIndexOf(' - ');
    const title = sepIdx > 0 ? stem.slice(0, sepIdx).trim() : stem;
    const author = sepIdx > 0 ? stem.slice(sepIdx + 3).trim() : '';
    return {
      filename,
      title: title || filename,
      author,
      normFilename: normalizeText(filename),
      normTitle: normalizeText(title || filename),
      normAuthor: normalizeText(author)
    };
  }

  function isBookFileEntry(entry) {
    if (!entry || entry.isDirectory) return false;
    const name = String(entry.name || '').trim();
    if (!name || name.startsWith('.') || name.toLowerCase() === 'my clippings.txt') return false;
    return Boolean(entry.isEpub || /\.(epub|xtc|xtch|kepub|txt|md|pdf|fb2|mobi|cbz)$/i.test(name));
  }

  function joinSdPath(dirPath, name) {
    const rawDir = String(dirPath || '/').trim() || '/';
    const cleanDir = rawDir === '/' ? '/' : ('/' + rawDir.replace(/^\/+|\/+$/g, ''));
    const cleanName = String(name || '').trim().replace(/^\/+|\/+$/g, '');
    if (!cleanName) return cleanDir;
    return cleanDir === '/' ? '/' + cleanName : cleanDir + '/' + cleanName;
  }

  function parentSdPath(dirPath) {
    const clean = String(dirPath || '/').trim().replace(/\/+$/g, '');
    if (!clean || clean === '/') return '/';
    const idx = clean.lastIndexOf('/');
    return idx > 0 ? clean.slice(0, idx) : '/';
  }

  function filterAndSortSdEntries(entries) {
    const filtered = [];
    for (const entry of entries || []) {
      if (!entry) continue;
      const name = String(entry.name || '').trim();
      if (!name || name.startsWith('.')) continue;
      if (entry.isDirectory || isBookFileEntry(entry)) {
        filtered.push(entry);
      }
    }
    filtered.sort((a, b) => {
      if (Boolean(a.isDirectory) !== Boolean(b.isDirectory)) {
        return a.isDirectory ? -1 : 1;
      }
      return String(a.name || '').toLowerCase().localeCompare(String(b.name || '').toLowerCase());
    });
    return filtered;
  }

  function parseCookieHeader(rawInput) {
    const input = String(rawInput || '').trim();
    const map = {};
    if (!input) return map;

    // 1. Cookie-Editor JSON export: array of { name, value, domain? } or { cookies: [...] }
    if (input.startsWith('[') || input.startsWith('{')) {
      try {
        const parsed = JSON.parse(input);
        const list = Array.isArray(parsed)
          ? parsed
          : parsed && Array.isArray(parsed.cookies)
            ? parsed.cookies
            : null;
        if (list) {
          const sgOnly = list.filter(
            (c) => c && typeof c.domain === 'string' && /storygraph/i.test(c.domain)
          );
          const source = sgOnly.length > 0 ? sgOnly : list;
          for (const c of source) {
            if (!c || !c.name) continue;
            const name = String(c.name).trim();
            const value = c.value === undefined || c.value === null ? '' : String(c.value).trim();
            if (name && value) map[name] = value;
          }
          if (Object.keys(map).length > 0) return map;
        }
      } catch (_) {}
    }

    // 2. Netscape cookies.txt (tab-separated, 7+ columns; keep #HttpOnly_ lines)
    if (input.includes('\t')) {
      const lines = input.split(/\r?\n/);
      const netscapeRows = [];
      for (const rawLine of lines) {
        let line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('#')) {
          if (/^#HttpOnly_/i.test(line)) line = line.slice('#HttpOnly_'.length);
          else continue;
        }
        const cols = line.split('\t');
        if (cols.length >= 7 && cols[5] && cols[6] !== undefined) {
          netscapeRows.push({
            domain: cols[0].trim(),
            name: cols[5].trim(),
            value: cols[6].trim()
          });
        }
      }
      if (netscapeRows.length > 0) {
        const sgRows = netscapeRows.filter((r) => /storygraph/i.test(r.domain));
        const source = sgRows.length > 0 ? sgRows : netscapeRows;
        for (const r of source) {
          if (r.name && r.value) map[r.name] = r.value;
        }
        if (Object.keys(map).length > 0) return map;
      }
    }

    // 3. Copy as cURL (-H 'cookie: ...' or -b '...' / --cookie "...")
    let headerStr = input;
    if (/^\s*curl\b/i.test(headerStr) || /(?:^|\s)(?:-H\s+['"]?cookie:|-b\s+|--cookie\s+)/i.test(headerStr)) {
      const hMatch = headerStr.match(/-H\s+(['"])\s*cookie\s*:\s*([\s\S]*?)\1/i);
      const bMatch = headerStr.match(/(?:^|\s)(?:-b|--cookie)\s+(['"])([\s\S]*?)\1/i);
      const unquotedH = headerStr.match(/-H\s+cookie\s*:\s*([^\s]+)/i);
      if (hMatch) headerStr = hMatch[2];
      else if (bMatch) headerStr = bMatch[2];
      else if (unquotedH) headerStr = unquotedH[1];
    }

    // 4. DevTools "cookie:" / "Cookie:" prefix, wrapping quotes, and wrapped line breaks
    headerStr = headerStr
      .replace(/\r?\n/g, ' ')
      .trim()
      .replace(/^(?:request\s+)?cookie\s*:\s*/i, '')
      .trim();
    if (
      (headerStr.startsWith('"') && headerStr.endsWith('"')) ||
      (headerStr.startsWith("'") && headerStr.endsWith("'"))
    ) {
      headerStr = headerStr.slice(1, -1).trim();
    }
    if (!headerStr) return map;

    // 5. Bare session token or standard name=value; ... header
    if (!headerStr.includes('=') && !headerStr.includes(';')) {
      map._storygraph_session = headerStr;
      return map;
    }

    for (const part of headerStr.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq <= 0) continue;
      const name = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim();
      if (name && value) {
        map[name] = value;
      }
    }
    return map;
  }

  function serializeCookieMap(cookieMap) {
    const merged = Object.assign(
      { cookies_popup_seen: 'yes', plus_popup_seen: 'yes' },
      cookieMap || {}
    );
    const parts = [];
    for (const [k, v] of Object.entries(merged)) {
      if (k && v !== undefined && v !== null && String(v) !== '') {
        parts.push(`${k}=${String(v)}`);
      }
    }
    return parts.join('; ');
  }

  function mergeSetCookieHeaders(cookieMap, headerPairs) {
    const next = Object.assign({}, cookieMap || {});
    let changed = false;
    for (const pair of headerPairs || []) {
      const name = String(pair[0] || '').toLowerCase();
      if (name !== 'set-cookie') continue;
      const cookiePart = String(pair[1] || '').split(';', 1)[0];
      const eq = cookiePart.indexOf('=');
      if (eq <= 0) continue;
      const cName = cookiePart.slice(0, eq).trim();
      const cVal = cookiePart.slice(eq + 1).trim();
      if (cName && cVal && next[cName] !== cVal) {
        next[cName] = cVal;
        changed = true;
      }
    }
    return { map: next, changed };
  }

  function measureHeaderBytes(headers) {
    let total = 0;
    for (const [k, v] of Object.entries(headers || {})) {
      total += String(k).length + String(v ?? '').length + 4;
    }
    return total;
  }

  function serializeEssentialCookies(cookieMap) {
    const essential = {};
    for (const [k, v] of Object.entries(cookieMap || {})) {
      if (!k || v === undefined || v === null || String(v) === '') continue;
      if (
        k === '_storygraph_session' ||
        k === 'remember_user_token' ||
        k === 'cookies_popup_seen' ||
        k === 'plus_popup_seen' ||
        /^(__)?cf/i.test(k)
      ) {
        essential[k] = v;
      }
    }
    return serializeCookieMap(essential);
  }

  function fitHeadersForCrossInk(headers, cookieMap, maxBytes = 3900) {
    const next = Object.assign({}, headers || {});
    const cookieKey = Object.keys(next).find((k) => k.toLowerCase() === 'cookie');
    if (measureHeaderBytes(next) > maxBytes && cookieKey && next[cookieKey]) {
      next[cookieKey] = serializeEssentialCookies(cookieMap);
    }
    const bytes = measureHeaderBytes(next);
    if (Object.keys(next).length > 16 || bytes > 4096) {
      throw new Error(
        `Request headers (${bytes} B) exceed CrossInk's 4 KB limit. Trim extra cookies in Account Settings (keep _storygraph_session and cf_clearance).`
      );
    }
    return next;
  }

  function isRelay502Error(err) {
    if (!err) return false;
    if (err.status === 502) return true;
    const msg = String(err.message || err).toLowerCase();
    return msg.includes('/api/relay') && (msg.includes('502') || msg.includes('relay failed'));
  }

  function didBookReachProgressTarget(pageInfo, { usePages, progressValue, devicePercent } = {}) {
    if (!pageInfo) return false;
    if (devicePercent === 100 && pageInfo.status === 'read') return true;
    if (usePages) {
      if (pageInfo.lastReachedPages !== null && pageInfo.lastReachedPages !== undefined) {
        return pageInfo.lastReachedPages === progressValue;
      }
      if (pageInfo.lastReachedPercent !== null && pageInfo.lastReachedPercent !== undefined) {
        return Math.abs(pageInfo.lastReachedPercent - devicePercent) <= 1;
      }
      return false;
    }
    return (
      pageInfo.lastReachedPercent !== null &&
      pageInfo.lastReachedPercent !== undefined &&
      pageInfo.lastReachedPercent === devicePercent
    );
  }

  const MONTH_NAMES = [
    'January',
    'February',
    'March',
    'April',
    'May',
    'June',
    'July',
    'August',
    'September',
    'October',
    'November',
    'December'
  ];

  function formatHumanDate(val) {
    if (val === null || val === undefined || val === '') return '';
    if (typeof val === 'string') {
      const trimmed = val.trim();
      const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(trimmed);
      if (m) {
        const year = parseInt(m[1], 10);
        const month = parseInt(m[2], 10);
        const day = parseInt(m[3], 10);
        if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
          return `${MONTH_NAMES[month - 1]} ${day}, ${year}`;
        }
      }
      if (/^[A-Za-z]+\s+\d{1,2},\s+\d{4}$/.test(trimmed)) {
        return trimmed;
      }
    }
    try {
      const d = typeof val === 'number' ? new Date(val * 1000) : new Date(val);
      if (Number.isNaN(d.getTime())) return typeof val === 'string' ? val : '';
      return `${MONTH_NAMES[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
    } catch (_) {
      return typeof val === 'string' ? val : '';
    }
  }

  function formatHumanDateRange(startVal, endVal, fallbackVal) {
    const startParts = parseIsoDateParts(startVal);
    const endParts = parseIsoDateParts(endVal);
    if (startParts && endParts && startParts.iso !== endParts.iso) {
      if (startParts.year === endParts.year) {
        return `${MONTH_NAMES[startParts.month - 1]} ${startParts.day} → ${MONTH_NAMES[endParts.month - 1]} ${endParts.day}, ${endParts.year}`;
      }
      return `${MONTH_NAMES[startParts.month - 1]} ${startParts.day}, ${startParts.year} → ${MONTH_NAMES[endParts.month - 1]} ${endParts.day}, ${endParts.year}`;
    }
    const startStr = formatHumanDate(startVal);
    const endStr = formatHumanDate(endVal);
    const fallbackStr = formatHumanDate(fallbackVal);
    if (startStr && endStr && startStr !== endStr) {
      return `${startStr} → ${endStr}`;
    }
    return endStr || startStr || fallbackStr || '';
  }

  const SG_MONTH_MAP = {
    jan: 1,
    january: 1,
    feb: 2,
    february: 2,
    mar: 3,
    march: 3,
    apr: 4,
    april: 4,
    may: 5,
    jun: 6,
    june: 6,
    jul: 7,
    july: 7,
    aug: 8,
    august: 8,
    sep: 9,
    sept: 9,
    september: 9,
    oct: 10,
    october: 10,
    nov: 11,
    november: 11,
    dec: 12,
    december: 12
  };

  function pad2DatePart(n) {
    return String(n).padStart(2, '0');
  }

  function formatIsoDateParts(year, month, day) {
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
    if (year < 1900 || year > 2999 || month < 1 || month > 12 || day < 1 || day > 31) return null;
    return {
      year,
      month,
      day,
      iso: `${String(year).padStart(4, '0')}-${pad2DatePart(month)}-${pad2DatePart(day)}`
    };
  }

  function parseIsoDateParts(val) {
    if (val === null || val === undefined || val === '') return null;
    if (typeof val === 'object' && val.year && val.month && val.day) {
      return formatIsoDateParts(Number(val.year), Number(val.month), Number(val.day));
    }
    const trimmed = String(val).trim();
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s]|$)/.exec(trimmed);
    if (!m) return null;
    return formatIsoDateParts(parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10));
  }

  function parseStoryGraphDisplayDate(text) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    const m = /\b([A-Za-z]+)\.?\s+(\d{1,2}),\s*(\d{4})\b/.exec(cleaned);
    if (!m) return null;
    const month = SG_MONTH_MAP[m[1].toLowerCase()];
    if (!month) return null;
    const parts = formatIsoDateParts(parseInt(m[3], 10), month, parseInt(m[2], 10));
    return parts ? parts.iso : null;
  }

  function resolveBookTargetDates(row, status) {
    let start = parseIsoDateParts(row && row.startDate);
    let end = parseIsoDateParts(row && row.lastDate);
    if (!start && !end) {
      const ts = toFiniteNumber(row && row.lastReadTs);
      if (ts !== null && ts > 0) {
        const d = new Date(ts * 1000);
        if (!Number.isNaN(d.getTime())) {
          end = formatIsoDateParts(d.getFullYear(), d.getMonth() + 1, d.getDate());
        }
      }
    }
    if (start && end && start.iso > end.iso) {
      start = end;
    }
    if (status === 'read') {
      return {
        startDate: start || end || null,
        finishDate: end || start || null
      };
    }
    if (status === 'currently-reading' || status === 'rereading') {
      return {
        startDate: start || end || null,
        finishDate: null
      };
    }
    return { startDate: null, finishDate: null };
  }

  function buildReadInstanceDateBody({ bookId, readInstanceId, csrf, startDate, finishDate }) {
    const start = parseIsoDateParts(startDate);
    const finish = parseIsoDateParts(finishDate);
    const params = new URLSearchParams();
    params.set('_method', 'patch');
    params.set('authenticity_token', String(csrf || ''));
    params.set('read_instance[start_day]', start ? String(start.day) : '');
    params.set('read_instance[start_month]', start ? String(start.month) : '');
    params.set('read_instance[start_year]', start ? String(start.year) : '');
    params.set('read_instance[day]', finish ? String(finish.day) : '');
    params.set('read_instance[month]', finish ? String(finish.month) : '');
    params.set('read_instance[year]', finish ? String(finish.year) : '');
    params.set('book_id', String(bookId || ''));
    params.set('read_instance_id', String(readInstanceId || ''));
    params.set('commit', 'Update');
    return params.toString();
  }

  function buildStartJournalDateBody({ bookId, journalEntryId, csrf, startDate }) {
    const start = parseIsoDateParts(startDate);
    const params = new URLSearchParams();
    params.set('_method', 'patch');
    params.set('authenticity_token', String(csrf || ''));
    params.set('journal_entry[day]', start ? String(start.day) : '');
    params.set('journal_entry[month]', start ? String(start.month) : '');
    params.set('journal_entry[year]', start ? String(start.year) : '');
    params.set('book_id', String(bookId || ''));
    params.set('journal_entry_id', String(journalEntryId || ''));
    params.set('commit', 'Update');
    return params.toString();
  }

  function getDateSyncCandidateRows(rows) {
    return (rows || []).filter((r) => {
      if (!r || !r.mapping || !r.mapping.bookId) return false;
      const st = r.mapping.status;
      if (st === 'read') {
        const target = resolveBookTargetDates(r, 'read');
        if (!target.finishDate) return false;
        const targetStartIso = target.startDate ? target.startDate.iso : '';
        return (
          r.mapping.lastSyncedFinishDate !== target.finishDate.iso ||
          r.mapping.lastSyncedStartDate !== targetStartIso
        );
      }
      if (st === 'currently-reading' || st === 'rereading') {
        const target = resolveBookTargetDates(r, st);
        if (!target.startDate) return false;
        return r.mapping.lastSyncedStartDate !== target.startDate.iso;
      }
      return false;
    });
  }

  function getPendingSyncRows(rows) {
    return (rows || []).filter(isRowNeedsSync);
  }

  function classifyBookRow(row) {
    if (!row || !row.mapping || !row.mapping.bookId) return 'unlinked';
    if (row.mapping.status === 'read') return 'read';
    if (row.mapping.status === 'did-not-finish') return 'dnf';
    if (row.mapping.status === 'to-read') return 'to-read';
    return 'reading';
  }

  // Unsynced journal sessions (row.unsyncedJournalCount) count as pending even when % is unchanged.
  function isRowNeedsSync(row) {
    return Boolean(
      row &&
        row.mapping &&
        row.mapping.bookId &&
        row.mapping.status !== 'read' &&
        row.mapping.status !== 'paused' &&
        row.mapping.status !== 'did-not-finish' &&
        row.devicePercent !== null &&
        row.devicePercent !== undefined &&
        row.devicePercent > 0 &&
        (row.devicePercent !== row.mapping.lastSyncedPercent || (row.unsyncedJournalCount || 0) > 0)
    );
  }

  function isRowNeedsDateSync(row) {
    return row ? getDateSyncCandidateRows([row]).length > 0 : false;
  }

  function rowDateSortKey(row) {
    if (!row) return 0;
    const ts = toFiniteNumber(row.lastReadTs);
    if (ts !== null && ts > 0) return ts;
    const dStr = row.lastDate || row.startDate;
    if (dStr) {
      const parsed = Date.parse(dStr);
      if (Number.isFinite(parsed)) return parsed / 1000;
    }
    return 0;
  }

  function filterAndSortBookRows(rows, opts = {}) {
    const filter = opts.filter || 'all';
    const q = String(opts.query || '').trim().toLowerCase();
    const sort = opts.sort || 'smart';

    const list = (rows || []).filter((r) => {
      if (!r) return false;
      if (filter === 'reading' && classifyBookRow(r) !== 'reading') return false;
      if (filter === 'to-read' && classifyBookRow(r) !== 'to-read') return false;
      if (filter === 'needs-sync' && !isRowNeedsSync(r)) return false;
      if (filter === 'read' && classifyBookRow(r) !== 'read') return false;
      if (filter === 'dnf' && classifyBookRow(r) !== 'dnf') return false;
      if (filter === 'unlinked' && classifyBookRow(r) !== 'unlinked') return false;
      if (q) {
        const hay = `${r.title || ''} ${r.author || ''} ${r.sdPath || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const smartPriority = (r) => {
      if (r.staged) return 0;
      if (isRowNeedsSync(r)) return 1;
      const cls = classifyBookRow(r);
      if (cls === 'reading') return 2;
      if (cls === 'to-read') return 3;
      if (cls === 'unlinked') return 4;
      if (cls === 'read') return 5;
      return 6;
    };

    return list.slice().sort((a, b) => {
      if (sort === 'title') {
        return String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
      }
      if (sort === 'author') {
        const authCmp = String(a.author || '\uffff').localeCompare(String(b.author || '\uffff'), undefined, {
          sensitivity: 'base'
        });
        if (authCmp !== 0) return authCmp;
        return String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
      }
      if (sort === 'pages-desc') {
        const pageDiff = resolveBookPageCount(b) - resolveBookPageCount(a);
        if (pageDiff !== 0) return pageDiff;
      } else if (sort === 'pages-asc') {
        const pa = resolveBookPageCount(a);
        const pb = resolveBookPageCount(b);
        if ((pa > 0) !== (pb > 0)) return pa > 0 ? -1 : 1;
        if (pa !== pb) return pa - pb;
      } else if (sort === 'progress') {
        const pctDiff = (b.devicePercent ?? -1) - (a.devicePercent ?? -1);
        if (pctDiff !== 0) return pctDiff;
      } else if (sort === 'smart') {
        const priDiff = smartPriority(a) - smartPriority(b);
        if (priDiff !== 0) return priDiff;
      } else if (Boolean(a.staged) !== Boolean(b.staged)) {
        return a.staged ? -1 : 1;
      }
      const timeDiff = rowDateSortKey(b) - rowDateSortKey(a);
      if (timeDiff !== 0) return timeDiff;
      return String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
    });
  }

  /**
   * Serialize plugin JSON with pretty formatting under 64 KB and compact JSON above to save 256 KB headroom.
   */
  function serializePluginJson(obj, compactThresholdBytes = 65536) {
    const pretty = JSON.stringify(obj, null, 2);
    if (pretty.length < compactThresholdBytes) return pretty;
    return JSON.stringify(obj);
  }

  /**
   * Linked books missing a StoryGraph cover URL or known page count.
   */
  function getMissingMetaRows(rows) {
    return (rows || []).filter((r) =>
      Boolean(r && r.mapping && r.mapping.bookId && (!r.mapping.coverUrl || resolveBookPageCount(r) <= 0))
    );
  }

  function extractRowFinishDateStr(row) {
    if (!row || typeof row !== 'object') return '';
    const m = row.mapping && typeof row.mapping === 'object' ? row.mapping : null;
    const candidates = [
      m && m.lastSyncedFinishDate,
      row.lastDate,
      row.startDate,
      m && m.lastSyncedAt
    ];
    for (const c of candidates) {
      const s = String(c || '').trim();
      if (/^(?:19|20)\d{2}/.test(s)) return s;
    }
    return '';
  }

  function getRowFinishYear(row) {
    const s = extractRowFinishDateStr(row);
    const m = s.match(/^((?:19|20)\d{2})/);
    return m ? m[1] : 'undated';
  }

  function groupReadRowsByYear(readRows) {
    const counts = { all: 0 };
    const yearSet = new Set();
    let hasUndated = false;
    for (const row of readRows || []) {
      if (!row) continue;
      counts.all++;
      const yr = getRowFinishYear(row);
      counts[yr] = (counts[yr] || 0) + 1;
      if (yr === 'undated') hasUndated = true;
      else yearSet.add(yr);
    }
    const years = Array.from(yearSet).sort((a, b) => Number(b) - Number(a));
    return { years, hasUndated, counts };
  }

  function isoDateToUtcDay(iso) {
    const parts = parseIsoDateParts(iso);
    if (!parts) return null;
    return Math.floor(Date.UTC(parts.year, parts.month - 1, parts.day) / 86400000);
  }

  function utcDayToIsoDate(dayNum) {
    if (!Number.isFinite(dayNum)) return '';
    return new Date(Math.round(dayNum) * 86400000).toISOString().slice(0, 10);
  }

  function escHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"]/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;'
    }[ch]));
  }

  /**
   * Compute offline reading statistics (books, pages, time, streaks, sparkbars, heatmap, time-of-day) from rows and history.
   */
  function computeReadingStats(rows, historyData, opts = {}) {
    const todayIso = opts.todayIso || localIsoDateFromTs(Date.now() / 1000) || '';
    const currentCalendarYear = /^\d{4}/.test(todayIso) ? todayIso.slice(0, 4) : '';
    const rowList = Array.isArray(rows) ? rows : [];

    const pageByPath = new Map();
    const pageByFile = new Map();
    for (const r of rowList) {
      if (!r || r.staged) continue;
      const pg = resolveBookPageCount(r);
      if (pg > 0) {
        if (r.sdPath) pageByPath.set(r.sdPath, pg);
        if (r.mapping && r.mapping.sdPath) pageByPath.set(r.mapping.sdPath, pg);
        const fn = (r.sdPath || (r.mapping && r.mapping.sdPath)) ? extractFilenameMeta(r.sdPath || r.mapping.sdPath).normFilename : '';
        if (fn) pageByFile.set(fn, pg);
      }
    }

    const allSessions = [];
    const seenBookFiles = new Set();
    const seenBookPaths = new Set();
    for (const r of rowList) {
      if (!r || r.staged) continue;
      const pg = resolveBookPageCount(r);
      const bTitle = r.title || (r.mapping && r.mapping.title) || (r.sdPath ? extractFilenameMeta(r.sdPath).title : '');
      const sessions = getBookHistorySessions(historyData, r);
      for (const s of sessions) {
        if (!s || s.syncStatus === 'skipped') continue;
        allSessions.push({ s, pages: pg, title: bTitle });
      }
      if (r.sdPath) seenBookPaths.add(r.sdPath);
      if (r.mapping && r.mapping.sdPath) seenBookPaths.add(r.mapping.sdPath);
      const ref = r.sdPath || (r.mapping && r.mapping.sdPath) || '';
      if (ref) seenBookFiles.add(extractFilenameMeta(ref).normFilename);
    }
    if (historyData && historyData.books && typeof historyData.books === 'object') {
      for (const [bPath, rec] of Object.entries(historyData.books)) {
        if (!rec || seenBookPaths.has(bPath)) continue;
        const normFn = extractFilenameMeta(bPath).normFilename;
        if (normFn && seenBookFiles.has(normFn)) continue;
        seenBookPaths.add(bPath);
        if (normFn) seenBookFiles.add(normFn);
        const pg = pageByPath.get(bPath) || (normFn ? pageByFile.get(normFn) : 0) || 0;
        const bTitle = extractFilenameMeta(bPath).title || bPath;
        const sessions = getBookHistorySessions(historyData, { sdPath: bPath });
        for (const s of sessions) {
          if (!s || s.syncStatus === 'skipped') continue;
          allSessions.push({ s, pages: pg, title: bTitle });
        }
      }
    }

    const yearSet = new Set();
    if (Array.isArray(opts.extraYears)) {
      for (const y of opts.extraYears) {
        if (/^(?:19|20)\d{2}$/.test(String(y || ''))) yearSet.add(String(y));
      }
    }
    const activeDayNums = new Set();
    for (const { s } of allSessions) {
      const ym = String(s.date || '').match(/^((?:19|20)\d{2})-(\d{2})-(\d{2})/);
      if (ym) {
        yearSet.add(ym[1]);
        if ((s.durationSeconds || 0) > 0 || (s.endPercent !== null && s.endPercent > 0)) {
          const dayNum = isoDateToUtcDay(s.date);
          if (dayNum !== null) activeDayNums.add(dayNum);
        }
      }
    }

    const readRows = [];
    const activeRows = [];
    for (const r of rowList) {
      if (!r || r.staged) continue;
      const cls = classifyBookRow(r);
      if (cls === 'read') {
        readRows.push(r);
        const yr = getRowFinishYear(r);
        if (yr !== 'undated') yearSet.add(yr);
      } else {
        activeRows.push(r);
      }
    }

    const availableYears = Array.from(yearSet).sort((a, b) => Number(b) - Number(a));
    let selectedYear = 'all';
    if (opts.year === 'all') {
      selectedYear = 'all';
    } else if (opts.year && /^\d{4}$/.test(String(opts.year))) {
      selectedYear = String(opts.year);
    } else if (currentCalendarYear && availableYears.includes(currentCalendarYear)) {
      selectedYear = currentCalendarYear;
    } else if (availableYears.length > 0) {
      selectedYear = availableYears[0];
    } else if (currentCalendarYear) {
      selectedYear = currentCalendarYear;
    }

    const months = [];
    for (let i = 0; i < 12; i++) {
      months.push({ index: i, label: MONTH_NAMES[i].slice(0, 3), seconds: 0, booksFinished: 0 });
    }

    const utcDow = (dayNum) => ((dayNum + 4) % 7 + 7) % 7;

    let booksRead = 0;
    let finishedPages = 0;
    let finishedWithPagesCount = 0;
    let thickestBook = null;
    let thinnestBook = null;
    let fastestBook = null;
    for (const r of readRows) {
      const fDate = extractRowFinishDateStr(r);
      const yr = getRowFinishYear(r);
      if (selectedYear !== 'all' && yr !== selectedYear) continue;
      booksRead++;
      const pages = resolveBookPageCount(r);
      const bookTitle = r.title || (r.mapping && r.mapping.title) || (r.sdPath ? extractFilenameMeta(r.sdPath).title : '') || 'Book';
      if (pages > 0) {
        finishedPages += pages;
        finishedWithPagesCount++;
        if (!thickestBook || pages > thickestBook.pages) thickestBook = { title: bookTitle, pages };
        if (!thinnestBook || pages < thinnestBook.pages) thinnestBook = { title: bookTitle, pages };
      }
      const startStr = (r && r.startDate) || (r && r.mapping && r.mapping.lastSyncedStartDate) || '';
      const finishStr = (r && r.lastDate) || (r && r.mapping && r.mapping.lastSyncedFinishDate) || '';
      const sDay = startStr ? isoDateToUtcDay(startStr) : null;
      const fDay = finishStr ? isoDateToUtcDay(finishStr) : null;
      if (sDay !== null && fDay !== null && fDay >= sDay) {
        const days = Math.max(1, fDay - sDay + 1);
        const pagesPerDay = pages > 0 ? Math.round(pages / days) : 0;
        if (!fastestBook || days < fastestBook.days || (days === fastestBook.days && pages > (fastestBook.pages || 0))) {
          fastestBook = { title: bookTitle, days, pages, pagesPerDay };
        }
      }
      const mm = fDate.match(/^(?:19|20)\d{2}-(\d{2})/);
      if (mm) {
        const mIdx = Number(mm[1]) - 1;
        if (mIdx >= 0 && mIdx < 12) months[mIdx].booksFinished++;
      }
    }

    let inProgressPages = 0;
    if (selectedYear === 'all' || (currentCalendarYear && selectedYear === currentCalendarYear)) {
      for (const r of activeRows) {
        const pages = resolveBookPageCount(r);
        if (pages <= 0) continue;
        const pct =
          r.devicePercent !== null && r.devicePercent !== undefined
            ? r.devicePercent
            : r.mapping && r.mapping.lastSyncedPercent !== null && r.mapping.lastSyncedPercent !== undefined
              ? r.mapping.lastSyncedPercent
              : 0;
        if (pct > 0) {
          inProgressPages += Math.round((Math.min(100, Math.max(0, pct)) / 100) * pages);
        }
      }
    }

    let totalSeconds = 0;
    let sessionCount = 0;
    const secondsByIso = Object.create(null);
    const timeOfDay = { Morning: 0, Afternoon: 0, Evening: 0, Night: 0 };
    let timeOfDayTotal = 0;
    const dayOfWeek = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].map((label, index) => ({
      index,
      label,
      seconds: 0,
      sessions: 0
    }));
    let longestSession = null;
    let speedPagesSum = 0;
    let speedSecSum = 0;

    for (const { s, pages, title } of allSessions) {
      const ym = String(s.date || '').match(/^((?:19|20)\d{2})-(\d{2})/);
      const sYear = ym ? ym[1] : '';
      if (selectedYear !== 'all' && sYear !== selectedYear) continue;
      const dur = Math.max(0, Number(s.durationSeconds) || 0);
      totalSeconds += dur;
      if (s.date && dur > 0) {
        secondsByIso[s.date] = (secondsByIso[s.date] || 0) + dur;
        const dNum = isoDateToUtcDay(s.date);
        if (dNum !== null) {
          const mi = (utcDow(dNum) + 6) % 7;
          dayOfWeek[mi].seconds += dur;
          dayOfWeek[mi].sessions +=
            s.recordType === 'legacy_daily_summary' ? Math.max(1, Number(s.legacySessionCount) || 1) : 1;
        }
      }
      if (s.recordType === 'reading_session') {
        sessionCount++;
        if (dur > 0 && (!longestSession || dur > longestSession.durationSeconds)) {
          longestSession = { durationSeconds: dur, title: title || 'Book', date: s.date || '' };
        }
      } else if (s.recordType === 'legacy_daily_summary') {
        sessionCount += Math.max(1, Number(s.legacySessionCount) || 1);
      }
      if (ym) {
        const mIdx = Number(ym[2]) - 1;
        if (mIdx >= 0 && mIdx < 12) months[mIdx].seconds += dur;
      }
      if (dur > 0 && (s.startTime || s.endTime)) {
        const period = getTimeOfDayPeriodFromTs(s.startTime ?? s.endTime);
        if (period && Object.prototype.hasOwnProperty.call(timeOfDay, period)) {
          timeOfDay[period] += dur;
          timeOfDayTotal += dur;
        }
      }
      if (pages > 0 && dur >= 60) {
        const sp = toFiniteNumber(s.startPercent);
        const ep = toFiniteNumber(s.endPercent);
        if (sp !== null && ep !== null && ep > sp) {
          speedPagesSum += ((ep - sp) / 100) * pages;
          speedSecSum += dur;
        }
      }
    }

    if (selectedYear === 'all' && totalSeconds === 0) {
      for (const r of rowList) {
        if (!r || r.staged) continue;
        totalSeconds += Math.max(0, Number(r.durationSeconds) || 0);
        sessionCount += Math.max(0, Number(r.sessions) || 0);
      }
    }

    let avgPagesPerHour = 0;
    if (speedSecSum >= 300 && speedPagesSum > 0) {
      const rawRate = Math.round((speedPagesSum / speedSecSum) * 3600);
      if (Number.isFinite(rawRate) && rawRate > 0 && rawRate <= 500) {
        avgPagesPerHour = rawRate;
      }
    }

    let startDayNum = null;
    let endDayNum = null;
    if (selectedYear !== 'all' && /^\d{4}$/.test(selectedYear)) {
      startDayNum = isoDateToUtcDay(`${selectedYear}-01-01`);
      endDayNum = isoDateToUtcDay(`${selectedYear}-12-31`);
    } else {
      endDayNum = isoDateToUtcDay(todayIso || '2026-12-31');
      if (endDayNum !== null) {
        startDayNum = endDayNum - (utcDow(endDayNum) + 52 * 7);
      }
    }
    const heatmapDays = [];
    let heatmapActiveDays = 0;
    if (startDayNum !== null && endDayNum !== null && endDayNum >= startDayNum) {
      for (let d = startDayNum; d <= endDayNum; d++) {
        const iso = utcDayToIsoDate(d);
        const sec = secondsByIso[iso] || 0;
        const level = sec <= 0 ? 0 : sec < 900 ? 1 : sec < 1800 ? 2 : sec < 3600 ? 3 : 4;
        if (sec > 0) heatmapActiveDays++;
        heatmapDays.push({
          date: iso,
          seconds: sec,
          level,
          dow: utcDow(d),
          month: Number(iso.slice(5, 7)) - 1
        });
      }
    }

    const sortedDays = Array.from(activeDayNums).sort((a, b) => a - b);
    let bestStreak = 0;
    let run = 0;
    let prevDay = null;
    for (const day of sortedDays) {
      if (prevDay !== null && day === prevDay + 1) run++;
      else run = 1;
      if (run > bestStreak) bestStreak = run;
      prevDay = day;
    }

    let currentStreak = 0;
    if (sortedDays.length > 0) {
      const todayDay = isoDateToUtcDay(todayIso);
      const lastDay = sortedDays[sortedDays.length - 1];
      if (todayDay === null || lastDay >= todayDay - 1) {
        currentStreak = 1;
        for (let i = sortedDays.length - 2; i >= 0; i--) {
          if (sortedDays[i] === sortedDays[i + 1] - 1) currentStreak++;
          else break;
        }
      }
    }

    let maxMonthSeconds = 0;
    for (const m of months) {
      if (m.seconds > maxMonthSeconds) maxMonthSeconds = m.seconds;
    }

    let biggestDay = null;
    for (const [iso, sec] of Object.entries(secondsByIso)) {
      if (sec > 0 && (!biggestDay || sec > biggestDay.seconds)) {
        biggestDay = { date: iso, seconds: sec };
      }
    }

    let maxDowSeconds = 0;
    let topDow = null;
    for (const d of dayOfWeek) {
      if (d.seconds > maxDowSeconds) {
        maxDowSeconds = d.seconds;
        topDow = d;
      }
    }

    return {
      year: selectedYear,
      availableYears,
      booksRead,
      pagesRead: finishedPages + inProgressPages,
      avgPages: finishedWithPagesCount > 0 ? Math.round(finishedPages / finishedWithPagesCount) : 0,
      avgPagesPerHour,
      totalSeconds,
      sessionCount,
      currentStreak,
      bestStreak,
      months,
      maxMonthSeconds,
      dayOfWeek,
      maxDowSeconds,
      topDow,
      records: {
        longestSession,
        biggestDay,
        thickestBook,
        thinnestBook,
        fastestBook
      },
      heatmapDays,
      heatmapActiveDays,
      timeOfDay,
      timeOfDayTotal
    };
  }

  function formatByteSize(bytes) {
    const n = Math.max(0, Math.round(Number(bytes) || 0));
    if (n < 1024) return `${n} B`;
    return `${(n / 1024).toFixed(1)} KB`;
  }

  function formatCompactEtaDuration(sec) {
    const mTotal = Math.max(1, Math.round((Number(sec) || 0) / 60));
    if (mTotal < 60) return `${mTotal}m`;
    const h = Math.floor(mTotal / 60);
    const m = mTotal % 60;
    return m > 0 ? `${h}h ${m}m` : `${h}h`;
  }

  function computeBookReadingPace(row, histSessions) {
    if (!row || typeof row !== 'object') return null;
    if (row.mapping && (row.mapping.status === 'read' || row.mapping.status === 'did-not-finish')) {
      return null;
    }
    const devPct = toFiniteNumber(row.devicePercent);
    if (devPct === null || devPct < 5 || devPct >= 100) return null;

    let sessionDurSec = 0;
    let deltaDurSec = 0;
    let deltaPctSum = 0;
    if (Array.isArray(histSessions)) {
      for (const s of histSessions) {
        if (!s || s.synthetic || s.syncStatus === 'skipped') continue;
        const dur = Math.max(0, Number(s.durationSeconds) || 0);
        sessionDurSec += dur;
        const sp = toFiniteNumber(s.startPercent);
        const ep = toFiniteNumber(s.endPercent);
        if (dur > 0 && sp !== null && ep !== null && ep > sp) {
          deltaDurSec += dur;
          deltaPctSum += ep - sp;
        }
      }
    }

    const totalSec = sessionDurSec > 0 ? sessionDurSec : Math.max(0, Number(row.durationSeconds) || 0);
    let secPerPct = 0;
    if (deltaPctSum >= 5 && deltaDurSec >= 300) {
      secPerPct = deltaDurSec / deltaPctSum;
    } else if (totalSec >= 300 && devPct > 0) {
      secPerPct = totalSec / devPct;
    } else {
      return null;
    }

    if (!Number.isFinite(secPerPct) || secPerPct <= 0) return null;
    const remainingPercent = Math.max(0, 100 - devPct);
    const estimatedSecondsLeft = Math.round(secPerPct * remainingPercent);
    if (!Number.isFinite(estimatedSecondsLeft) || estimatedSecondsLeft < 60) return null;

    const etaLabel = `~${formatCompactEtaDuration(estimatedSecondsLeft)} left`;
    const pageCount = resolveBookPageCount(row);
    let pagesPerHour = pageCount > 0 ? Math.round((pageCount / (secPerPct * 100)) * 3600) : 0;
    if (!Number.isFinite(pagesPerHour) || pagesPerHour <= 0 || pagesPerHour > 500) {
      pagesPerHour = 0;
    }
    const summary = pagesPerHour > 0 ? `${etaLabel} · ${pagesPerHour} pp/hr` : etaLabel;
    return { estimatedSecondsLeft, etaLabel, pagesPerHour, summary };
  }

  function computeYearlyGoalProgress(currentRaw, goalRaw, yearStr, nowDate, unit = 'books') {
    const isHours = unit === 'hours';
    const goal = isHours ? Math.round((Number(goalRaw) || 0) * 10) / 10 : Math.floor(Number(goalRaw) || 0);
    if (goal <= 0) return null;
    const current = isHours
      ? Math.max(0, Math.round((Number(currentRaw) || 0) * 10) / 10)
      : Math.max(0, Math.floor(Number(currentRaw) || 0));
    const pct = Math.min(100, Math.round((current / goal) * 100));
    const remaining = isHours ? Math.max(0, Math.round((goal - current) * 10) / 10) : Math.max(0, goal - current);
    const fmtNum = (v) => (isHours ? Number(v).toLocaleString(undefined, { maximumFractionDigits: 1 }) : Number(v).toLocaleString());
    const unitWord = (v) => {
      const n = Number(v);
      if (unit === 'pages') return n === 1 ? 'page' : 'pages';
      if (isHours) return n === 1 ? 'hr' : 'hrs';
      return n === 1 ? 'book' : 'books';
    };
    const now = nowDate && typeof nowDate.getTime === 'function' && Number.isFinite(nowDate.getTime()) ? nowDate : new Date();
    const curYear = String(now.getFullYear());
    let expectedPct = null;
    let elapsedFrac = null;
    if (String(yearStr || '') === curYear) {
      const startOfYear = new Date(now.getFullYear(), 0, 1);
      const nextYear = new Date(now.getFullYear() + 1, 0, 1);
      const dayMs = 86400000;
      const dayOfYear = Math.max(1, Math.floor((now - startOfYear) / dayMs) + 1);
      const daysInYear = Math.max(365, Math.round((nextYear - startOfYear) / dayMs));
      elapsedFrac = Math.max(1 / daysInYear, Math.min(1, dayOfYear / daysInYear));
      expectedPct = Math.round(elapsedFrac * 100);
    }
    let paceLabel = '';
    if (current >= goal) {
      paceLabel = 'Goal reached!';
    } else if (elapsedFrac !== null) {
      const diff = isHours ? Math.round((current - goal * elapsedFrac) * 10) / 10 : Math.round(current - goal * elapsedFrac);
      if (diff > 0) paceLabel = `${fmtNum(diff)} ${unitWord(diff)} ahead`;
      else if (diff < 0) paceLabel = `${fmtNum(Math.abs(diff))} ${unitWord(Math.abs(diff))} behind`;
      else paceLabel = 'On track';
    } else {
      paceLabel = `${fmtNum(remaining)} short of goal`;
    }
    return { goal, current, unit, booksRead: current, pct, remaining, paceLabel, expectedPct };
  }

  function authorsShareToken(normA, normB) {
    if (!normA || !normB) return true;
    const tokA = normA.split(' ').filter((w) => w.length >= 3);
    const tokB = normB.split(' ').filter((w) => w.length >= 3);
    if (tokA.length === 0 || tokB.length === 0) return normA === normB;
    const setB = new Set(tokB);
    return tokA.some((w) => setB.has(w));
  }

  function findCurrentReadSuggestion(row, currentReads) {
    if (!row || row.mapping || !Array.isArray(currentReads) || currentReads.length === 0) return null;
    const rowTitle = normalizeText(row.title);
    if (!rowTitle) return null;
    const rowAuthor = normalizeText(row.author);

    let bestScore = 0;
    let bestCandidate = null;
    let tie = false;

    for (const cr of currentReads) {
      if (!cr || !cr.bookId) continue;
      const crTitle = normalizeText(cr.title);
      if (!crTitle) continue;
      const crAuthor = normalizeText(cr.author);
      const authorOk = authorsShareToken(rowAuthor, crAuthor);

      let score = 0;
      if (crTitle === rowTitle) {
        if (rowAuthor && crAuthor && !authorOk) continue;
        score = rowAuthor && crAuthor && authorOk ? 105 : 100;
      } else if (
        Math.min(crTitle.length, rowTitle.length) >= 6 &&
        (rowTitle.startsWith(crTitle) || crTitle.startsWith(rowTitle)) &&
        rowAuthor &&
        crAuthor &&
        authorOk
      ) {
        score = 80;
      }

      if (score >= 80) {
        if (score > bestScore) {
          bestScore = score;
          bestCandidate = cr;
          tie = false;
        } else if (score === bestScore) {
          tie = true;
        }
      }
    }
    return bestCandidate && !tie ? bestCandidate : null;
  }

  function stripSensitiveKeys(obj) {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};
    const out = {};
    for (const [k, v] of Object.entries(obj)) {
      if (/cookie|token|session|secret|auth/i.test(k)) continue;
      out[k] = v;
    }
    return out;
  }

  function cloneCleanMapForBackup(rawMap) {
    const src = rawMap && typeof rawMap === 'object' ? rawMap : {};
    const clean = {
      version: Number(src.version) || 1,
      books: src.books && typeof src.books === 'object' && !Array.isArray(src.books)
        ? JSON.parse(JSON.stringify(src.books))
        : {}
    };
    if (src.ignored && typeof src.ignored === 'object' && !Array.isArray(src.ignored)) {
      clean.ignored = JSON.parse(JSON.stringify(src.ignored));
    }
    if (src.customPages && typeof src.customPages === 'object' && !Array.isArray(src.customPages)) {
      clean.customPages = JSON.parse(JSON.stringify(src.customPages));
    }
    if (src.prefs && typeof src.prefs === 'object' && !Array.isArray(src.prefs)) {
      clean.prefs = stripSensitiveKeys(JSON.parse(JSON.stringify(src.prefs)));
    }
    return clean;
  }

  function buildLibraryBackupPayload(mapData, historyData, nowIso) {
    return {
      format: 'storygraph-sync-backup',
      version: 1,
      exportedAt: nowIso || new Date().toISOString(),
      mapData: cloneCleanMapForBackup(mapData),
      historyData: cloneHistoryData(historyData)
    };
  }

  function parseLibraryBackupPayload(rawText) {
    let parsed;
    try {
      parsed = typeof rawText === 'string' ? JSON.parse(rawText) : rawText;
    } catch (err) {
      throw new Error('Invalid backup JSON: ' + (err && err.message ? err.message : err));
    }
    if (!parsed || typeof parsed !== 'object' || parsed.format !== 'storygraph-sync-backup') {
      throw new Error('Unrecognized backup format (expected storygraph-sync-backup JSON).');
    }
    if (!parsed.mapData || typeof parsed.mapData !== 'object' || !parsed.mapData.books || typeof parsed.mapData.books !== 'object' || Array.isArray(parsed.mapData.books)) {
      throw new Error('Backup is missing valid mapData.books.');
    }
    if (!parsed.historyData || typeof parsed.historyData !== 'object' || !parsed.historyData.books || typeof parsed.historyData.books !== 'object' || Array.isArray(parsed.historyData.books)) {
      throw new Error('Backup is missing valid historyData.books.');
    }
    const cleanMap = cloneCleanMapForBackup(parsed.mapData);
    const cleanHist = cloneHistoryData(parsed.historyData);
    const mapStr = serializePluginJson(cleanMap);
    const histStr = serializePluginJson(cleanHist);
    const encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
    const mapLen = encoder ? encoder.encode(mapStr).length : Buffer.byteLength(mapStr, 'utf8');
    const histLen = encoder ? encoder.encode(histStr).length : Buffer.byteLength(histStr, 'utf8');
    if (mapLen > PLUGIN_FILE_LIMIT_BYTES) {
      throw new Error(`Backup mapData exceeds device 256 KB cap (${formatByteSize(mapLen)}).`);
    }
    if (histLen > PLUGIN_FILE_LIMIT_BYTES) {
      throw new Error(`Backup historyData exceeds device 256 KB cap (${formatByteSize(histLen)}).`);
    }
    const bookCount = Object.keys(cleanMap.books).length;
    let sessionCount = 0;
    for (const rec of Object.values(cleanHist.books)) {
      if (rec && Array.isArray(rec.sessions)) sessionCount += rec.sessions.length;
    }
    return {
      mapData: cleanMap,
      historyData: cleanHist,
      bookCount,
      sessionCount,
      exportedAt: String(parsed.exportedAt || '')
    };
  }

  function csvEscapeCell(val) {
    let s = String(val == null ? '' : val).replace(/\r+$/, '');
    const trimmed = s.trim();
    if (
      trimmed.length > 0 &&
      /^[=+\-@\t\r]/.test(trimmed) &&
      !/^-?\d+(?:\.\d+)?$/.test(trimmed)
    ) {
      s = `'${s}`;
    }
    if (/[,"\n\r]/.test(s)) {
      return `"${s.replace(/"/g, '""')}"`;
    }
    return s;
  }

  function buildReadingLogCsv(rows, historyData) {
    const header = 'date,title,author,status,duration_min,start_pct,end_pct,pages,sync_status,quotes';
    const entries = [];
    for (const r of Array.isArray(rows) ? rows : []) {
      if (!r || r.staged) continue;
      const status = (r.mapping && r.mapping.status) || (r.devicePercent === 100 ? 'read' : r.mapping ? 'linked' : 'unlinked');
      const pages = resolveBookPageCount(r) || '';
      const sessions = getBookHistorySessions(historyData, r).filter((s) => s && s.syncStatus !== 'skipped');
      if (sessions.length > 0) {
        for (const s of sessions) {
          const durMin = s.durationSeconds ? Math.round((Number(s.durationSeconds) / 60) * 10) / 10 : 0;
          const quotes = Array.isArray(s.quotes) && s.quotes.length > 0 ? s.quotes.join(' | ') : '';
          entries.push({
            date: String(s.date || ''),
            title: String(r.title || ''),
            cells: [
              s.date || '',
              r.title || '',
              r.author || '',
              status,
              durMin,
              s.startPercent ?? '',
              s.endPercent ?? '',
              pages,
              s.syncStatus || (s.syncedToJournal ? 'synced' : 'pending'),
              quotes
            ]
          });
        }
      } else if ((r.devicePercent !== null && r.devicePercent > 0) || status === 'read') {
        const dStr = extractRowFinishDateStr(r) || (r.lastReadTs ? localIsoDateFromTs(r.lastReadTs) : '');
        const durMin = r.durationSeconds ? Math.round((Number(r.durationSeconds) / 60) * 10) / 10 : 0;
        entries.push({
          date: dStr,
          title: String(r.title || ''),
          cells: [
            dStr,
            r.title || '',
            r.author || '',
            status,
            durMin,
            '',
            r.devicePercent ?? (status === 'read' ? 100 : ''),
            pages,
            r.mapping ? (isRowNeedsSync(r) ? 'pending' : 'synced') : 'unlinked',
            ''
          ]
        });
      }
    }
    entries.sort((a, b) => {
      const dc = String(a.date).localeCompare(String(b.date));
      return dc !== 0 ? dc : String(a.title).localeCompare(String(b.title));
    });
    return [header, ...entries.map((e) => e.cells.map(csvEscapeCell).join(','))].join('\n');
  }

  function countSkippedSessions(historyData) {
    if (!historyData || !historyData.books || typeof historyData.books !== 'object') return 0;
    let count = 0;
    for (const rec of Object.values(historyData.books)) {
      if (!rec || !Array.isArray(rec.sessions)) continue;
      for (const s of rec.sessions) {
        if (s && s.syncStatus === 'skipped') count++;
      }
    }
    return count;
  }

  function pruneSkippedSessions(historyData) {
    const history = cloneHistoryData(historyData);
    let prunedCount = 0;
    for (const [bPath, rec] of Object.entries(history.books)) {
      if (!rec || !Array.isArray(rec.sessions)) continue;
      const before = rec.sessions.length;
      rec.sessions = rec.sessions.filter((s) => !s || s.syncStatus !== 'skipped');
      const removed = before - rec.sessions.length;
      if (removed > 0) {
        prunedCount += removed;
        if (rec.sessions.length === 0) {
          delete history.books[bPath];
        } else {
          rebuildDerivedDaysForBook(rec);
        }
      }
    }
    return { history, prunedCount };
  }

  function findAllCurrentReadMatches(rows, candidates) {
    const matched = [];
    const claimedIds = new Set();
    for (const row of Array.isArray(rows) ? rows : []) {
      if (!row || row.mapping) continue;
      const suggestion = findCurrentReadSuggestion(row, candidates);
      if (!suggestion || !suggestion.bookId || claimedIds.has(suggestion.bookId)) continue;
      claimedIds.add(suggestion.bookId);
      matched.push({ row, match: suggestion });
    }
    return matched;
  }

  function historyArchiveFilename(year) {
    const y = String(year || '').trim();
    return /^\d{4}$/.test(y) ? `reading-history-${y}.json` : '';
  }

  function isSessionArchivableForYear(s, currentYearStr) {
    if (!s || typeof s !== 'object' || !s.date) return '';
    const m = String(s.date).match(/^((?:19|20)\d{2})/);
    if (!m) return '';
    const yr = m[1];
    if (currentYearStr && yr >= currentYearStr) return '';
    const isSynced = s.syncedToJournal === true || s.syncStatus === 'synced';
    if (!isSynced || s.syncStatus === 'needs_reconciliation' || s.syncStatus === 'in_flight') return '';
    return yr;
  }

  function countArchivableSessions(historyData, currentYearStr) {
    if (!historyData || !historyData.books || typeof historyData.books !== 'object') return 0;
    const curYr = String(currentYearStr || new Date().getFullYear());
    let count = 0;
    for (const rec of Object.values(historyData.books)) {
      if (!rec || !Array.isArray(rec.sessions)) continue;
      for (const s of rec.sessions) {
        if (isSessionArchivableForYear(s, curYr)) count++;
      }
    }
    return count;
  }

  function planYearlyHistoryArchive(historyData, currentYearStr) {
    const curYr = String(currentYearStr || new Date().getFullYear());
    const trimmedHistory = cloneHistoryData(historyData);
    const archivesByYear = Object.create(null);
    let archivedCount = 0;

    for (const [bookPath, rec] of Object.entries(trimmedHistory.books)) {
      if (!rec || !Array.isArray(rec.sessions)) continue;
      const keep = [];
      let touchedActive = false;
      for (const s of rec.sessions) {
        const yr = isSessionArchivableForYear(s, curYr);
        if (yr) {
          if (!archivesByYear[yr]) archivesByYear[yr] = { version: 2, books: {} };
          if (!archivesByYear[yr].books[bookPath]) {
            archivesByYear[yr].books[bookPath] = { sessions: [], days: {} };
          }
          archivesByYear[yr].books[bookPath].sessions.push(JSON.parse(JSON.stringify(s)));
          archivedCount++;
          touchedActive = true;
        } else {
          keep.push(s);
        }
      }
      if (touchedActive) {
        if (keep.length === 0) {
          delete trimmedHistory.books[bookPath];
        } else {
          rec.sessions = keep;
          rebuildDerivedDaysForBook(rec);
        }
      }
    }

    for (const archObj of Object.values(archivesByYear)) {
      for (const rec of Object.values(archObj.books)) {
        rec.sessions.sort(compareSessionRecords);
        rebuildDerivedDaysForBook(rec);
      }
    }

    const archivedYears = Object.keys(archivesByYear).sort((a, b) => Number(b) - Number(a));
    return { archivesByYear, trimmedHistory, archivedCount, archivedYears };
  }

  function mergeArchivedHistoryData(activeHistory, archiveList) {
    const combined = cloneHistoryData(activeHistory);
    for (const arch of Array.isArray(archiveList) ? archiveList : []) {
      if (!arch || !arch.books || typeof arch.books !== 'object') continue;
      for (const [bPath, rec] of Object.entries(arch.books)) {
        if (!rec || !Array.isArray(rec.sessions)) continue;
        for (const s of rec.sessions) {
          upsertHistorySessionRecord(combined, bPath, s);
        }
      }
    }
    return combined;
  }

  function pxEdgeShadow(step, rows, rgbExpr, vertical) {
    const alphas = [
      [0.88, 0.42, 0.16],
      [0.68, 0.62, 0.26],
      [0.9, 0.36, 0.12],
      [0.74, 0.54, 0.24]
    ];
    const parts = [];
    for (let c = 0; c < 3; c++) {
      for (let r = 0; r < rows; r++) {
        if (c === 0 && r === 0) continue;
        const x = vertical ? r * step : c * step;
        const y = vertical ? -c * step : r * step;
        parts.push(`${x ? x + 'px' : 0} ${y ? y + 'px' : 0} 0 rgba(${rgbExpr},${alphas[r][c]})`);
      }
    }
    return `background:rgba(${rgbExpr},${alphas[0][0]});box-shadow:${parts.join(',')}`;
  }

  const PLUGIN_CSS =
    '.sg-wrap,.sg-sync-prog,.sg-modal{--b:var(--border-color,#d1d5db);--a:var(--accent-color,#6e9a82);--ah:var(--accent-hover-color,#5a8c73);--m:var(--label-color,#6b7280);--c:var(--card-bg,#fff);--g:var(--bg,#f3f4f6);--f:var(--font-color,#1f2933);--t:var(--title-color,#111827);--s:var(--accent-soft,rgba(110,154,130,0.12));--shelf-top:#e8dfd1;--shelf-face:#d4c5ae;--shelf-edge:#bba78c;--shelf-shadow:rgba(28,25,23,0.16);--case-wall:#ede4d6;--case-back:#f7f2ea;--case-trim:#c8b69b;--page-hi:#faf6ee;--page-top:#f4efe3;--page-line:#dfd5c2;--page-border:#c4b69e;--book-board:#52483e;--book-board-rim:#3d352d;--hm0:var(--c);--hm1:rgba(110,154,130,0.32);--hm2:rgba(110,154,130,0.55);--hm3:rgba(110,154,130,0.78);--hm4:var(--a);--goal-pale:#c6f6d5;--goal-mid:#48bb78;--goal-rgb:30,142,78;--goal-track:#e8ede9;--goal-border:#9ca8a0;--goal-glow:rgba(30,142,78,0.16);--goal-pace:rgba(17,24,39,0.42);font-size:0.93em;color:var(--f)}' +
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
    '.sg-icon-btn{position:relative;display:inline-flex;align-items:center;justify-content:center;padding:6px 8px;min-width:34px;min-height:32px}' +
    '.sg-settings-dot{display:none;position:absolute;top:4px;right:4px;width:7px;height:7px;border-radius:50%;border:1.5px solid var(--c)}' +
    '.sg-settings-dot.sg-dot-show{display:block}' +
    '.sg-settings-dot.sg-dot-warn{background:#d97706}' +
    '.sg-settings-dot.sg-dot-err{background:#dc2626}' +
    '.sg-modal{position:fixed;inset:0;width:100%;height:100%;margin:0;padding:16px;box-sizing:border-box;z-index:9990;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.48);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);opacity:0;visibility:hidden;pointer-events:none;transition:opacity .2s ease,visibility .2s}' +
    '.sg-modal.show{opacity:1;visibility:visible;pointer-events:auto}' +
    '.sg-modal-card{width:min(680px,100%);max-height:min(86vh,760px);display:flex;flex-direction:column;background:var(--c);border:1px solid var(--b);border-radius:12px;box-sizing:border-box;box-shadow:0 20px 56px rgba(0,0,0,0.34),0 2px 8px rgba(0,0,0,0.14);overflow:hidden;transform:scale(0.96);transition:transform .22s cubic-bezier(.22,1,.36,1)}' +
    '.sg-modal.show .sg-modal-card{transform:scale(1)}' +
    '.sg-modal-head{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--b)}' +
    '.sg-modal-title{margin:0;font-size:1.05em;color:var(--t)}' +
    '.sg-modal-close{background:transparent;border:none;color:var(--m);cursor:pointer;font-size:1.3em;line-height:1;padding:2px 6px;border-radius:6px}' +
    '.sg-modal-close:hover{color:var(--f);background:var(--g)}' +
    '.sg-modal-tabs{display:flex;gap:4px;padding:8px 16px 0 16px;border-bottom:1px solid var(--b);background:var(--g);overflow-x:auto}' +
    '.sg-modal-tab{padding:7px 12px;border:none;border-bottom:2px solid transparent;border-radius:6px 6px 0 0;background:transparent;color:var(--m);font:inherit;font-size:0.86em;font-weight:500;cursor:pointer;white-space:nowrap;transition:color .15s,border-color .15s,background-color .15s}' +
    '.sg-modal-tab:hover{color:var(--f)}' +
    '.sg-modal-tab.sg-modal-tab-active{color:var(--t);font-weight:600;border-bottom-color:var(--a);background:var(--c)}' +
    '.sg-modal-body{padding:14px 16px 16px 16px;overflow-y:auto;flex:1;min-height:0}' +
    '.sg-modal-pane{display:none;border:none;border-radius:0;padding:0;background:transparent}' +
    '.sg-modal-pane.sg-pane-active{display:block}' +
    '.sg-modal-pane>summary{list-style:none;pointer-events:none;font-size:0.84em;font-weight:600;color:var(--m);padding:0 0 8px 0;margin:0 0 6px 0;border-bottom:1px dashed var(--b);display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:6px}' +
    '.sg-modal-pane>summary::-webkit-details-marker{display:none}' +
    '.sg-details{border:1px solid var(--b);border-radius:8px;padding:7px 12px;background:var(--c)}' +
    '.sg-details summary{cursor:pointer;font-weight:600;color:var(--t);font-size:0.94em}' +
    '.sg-stats-panel{border:1px solid var(--b);border-radius:8px;padding:0;background:var(--c)}' +
    '.sg-stats-panel>summary{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:9px 14px;cursor:pointer;font-weight:600;color:var(--t);font-size:0.94em;list-style:none;user-select:none}' +
    '.sg-stats-panel>summary::-webkit-details-marker{display:none}' +
    '.sg-stats-title{display:inline-flex;align-items:center;gap:7px}' +
    '.sg-stats-title::before{content:"▸";font-size:0.85em;color:var(--m)}' +
    '.sg-stats-panel[open] .sg-stats-title::before{content:"▾"}' +
    '.sg-stats-panel>.sg-stats-body,.sg-stats-panel>.sg-qbrowser-body{margin-top:0;padding:10px 14px 12px 14px;border-top:1px solid var(--b)}' +
    '.sg-qbrowser-body{display:flex;flex-direction:column;gap:10px}' +
    '.sg-qbrowser-bar{display:flex;flex-wrap:wrap;gap:8px;align-items:center}' +
    '.sg-qbrowser-list{display:flex;flex-direction:column;gap:10px}' +
    '.sg-qgroup{border:1px solid var(--b);border-radius:8px;background:var(--g);padding:10px 12px;display:flex;flex-direction:column;gap:8px}' +
    '.sg-qgroup-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;padding-bottom:6px;border-bottom:1px dashed var(--b)}' +
    '.sg-qitem{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--c)}' +
    '.sg-qitem-main{flex:1;min-width:0;display:flex;flex-direction:column;gap:4px}' +
    '.sg-qitem-text{margin:0;padding-left:10px;border-left:3px solid var(--a);line-height:1.45;white-space:pre-wrap;word-break:break-word;font-size:0.88em}' +
    '.sg-qitem-meta{font-size:0.78em;color:var(--m)}' +
    '.sg-qitem-acts{display:flex;flex-wrap:wrap;gap:6px;flex-shrink:0;align-items:center}' +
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
    '.sg-quick-bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:8px 12px;border:1px solid var(--a);border-radius:8px;background:var(--s);font-size:0.86em}' +
    '#sg-books-list{display:flex;flex-direction:column;gap:10px}' +
    '.sg-section{position:relative;border:1px solid var(--b);border-radius:8px;background:var(--g);overflow:visible}' +
    '.sg-section.sg-section-menu-open,.sg-section:has(.sg-menu[open]){z-index:50}' +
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
    '.sg-cover-stage{--sg-d:var(--sg-list-pages,3px);width:60px;height:90px;flex-shrink:0;position:relative;margin:3px 6px 0 0}' +
    '.sg-cover-wrap{width:100%;height:100%;border-radius:2px 3px 3px 2px;border:1px solid var(--b);background:var(--g);overflow:hidden;display:flex;align-items:center;justify-content:center;text-decoration:none;color:var(--m);position:relative;z-index:2;box-shadow:inset -1px 0 0 rgba(255,255,255,0.2),inset 0 1px 0 rgba(255,255,255,0.2),0 2px 6px rgba(0,0,0,0.16);transition:transform .24s cubic-bezier(.22,1,.36,1),box-shadow .24s cubic-bezier(.22,1,.36,1),border-color .18s ease}' +
    '.sg-book-back{position:absolute;inset:0;z-index:0;pointer-events:none;border-radius:2px 3px 3px 2px;background:var(--book-board);border:1px solid var(--book-board-rim);box-sizing:border-box;transform:translate(var(--sg-d,3px),calc(var(--sg-d,3px) * -0.5));box-shadow:2px 5px 12px -2px rgba(0,0,0,0.34);transition:box-shadow .24s cubic-bezier(.22,1,.36,1)}' +
    '.sg-book-pages-top{position:absolute;left:0;bottom:100%;width:calc(100% - 1px);height:calc(var(--sg-d,3px) * 0.5);z-index:1;pointer-events:none;box-sizing:border-box;transform-origin:bottom left;transform:skewX(-63.435deg);border-top:1.5px solid var(--book-board-rim);border-left:2.5px solid var(--book-board);background-image:linear-gradient(180deg,rgba(0,0,0,0.34) 0%,rgba(0,0,0,0.06) 34%,rgba(255,255,255,0.08) 58%,rgba(0,0,0,0.14) 80%,rgba(0,0,0,0.44) 100%),linear-gradient(90deg,rgba(0,0,0,0.26) 0%,transparent 12%,transparent 92%,rgba(0,0,0,0.22) 100%),repeating-linear-gradient(0deg,var(--page-top) 0px,var(--page-top) 1px,var(--page-line) 1px,var(--page-line) 2px)}' +
    '.sg-book-pages{position:absolute;top:1px;bottom:1px;left:calc(100% - 1px);width:var(--sg-d,3px);z-index:1;pointer-events:none;box-sizing:border-box;transform-origin:left top;transform:skewY(-26.565deg);border-top:1px solid var(--page-border);border-bottom:1px solid var(--book-board-rim);border-right:1.5px solid var(--book-board-rim);background-image:linear-gradient(180deg,rgba(0,0,0,0.26) 0%,transparent 10%,transparent 88%,rgba(0,0,0,0.32) 100%),linear-gradient(90deg,rgba(0,0,0,0.48) 0%,rgba(0,0,0,0.14) 28%,rgba(255,255,255,0.06) 54%,rgba(0,0,0,0.12) 82%,rgba(0,0,0,0.36) 100%),repeating-linear-gradient(90deg,var(--page-hi) 0px,var(--page-hi) 1.5px,var(--page-line) 1.5px,var(--page-line) 3px);box-shadow:2px 4px 10px -2px rgba(0,0,0,0.28);transition:box-shadow .24s cubic-bezier(.22,1,.36,1)}' +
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
    '.sg-menu-pop{position:absolute;right:0;top:calc(100% + 4px);min-width:168px;padding:4px;border-radius:8px;border:1px solid var(--b);background:var(--c);box-shadow:0 10px 28px rgba(0,0,0,0.16),0 2px 6px rgba(0,0,0,0.08);z-index:80;display:flex;flex-direction:column;gap:2px}' +
    '.sg-menu[open] .sg-menu-pop{animation:sg-pop .16s cubic-bezier(.22,1,.36,1);transform-origin:top right}' +
    '.sg-menu-item{width:100%;text-align:left;background:transparent;border:1px solid transparent;border-radius:5px;padding:6px 10px;font-size:0.84em;font-weight:500;color:var(--f)}' +
    '.sg-menu-item:hover:not(:disabled){background:var(--s);border-color:transparent;color:var(--t)}' +
    '.sg-menu-item.sg-btn-primary{background:var(--s);color:var(--t);font-weight:600}' +
    '.sg-menu-item.sg-btn-danger{color:var(--danger-color,#dc2626)}' +
    '.sg-menu-item.sg-btn-danger:hover:not(:disabled){background:rgba(220,38,38,0.12);border-color:transparent;color:var(--danger-color,#dc2626)}' +
    '.sg-menu-sep{height:1px;background:var(--b);margin:3px 4px}' +
    '.sg-res-info{display:flex;align-items:center;gap:10px;min-width:0;flex:1}' +
    '.sg-res-cover{width:36px;height:54px;object-fit:cover;border-radius:4px;border:1px solid var(--b);background:var(--c);flex-shrink:0}' +
    '.sg-view-shelf .sg-section-body,.sg-view-shelf .sg-shelf-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(156px,1fr));column-gap:0;row-gap:26px;padding:22px 10px 14px 10px;align-items:start;overflow:visible;background:linear-gradient(180deg,rgba(0,0,0,0.035) 0%,transparent 22px),var(--g)}' +
    '.sg-view-shelf .sg-shelf-grid{border:1px solid var(--b);border-radius:8px}' +
    '.sg-bookcase,.sg-case-shelf,.sg-case-row{display:contents}' +
    '.sg-case-plank,.sg-case-decor,.sg-spine,.sg-spine-peek,.sg-spine-close{display:none}' +
    '.sg-case-more{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px;padding:10px 12px;margin-top:4px;border-top:1px dashed var(--b);background:var(--c);border-radius:0 0 6px 6px}' +
    '.sg-view-shelf .sg-section-body.sg-bookcase,.sg-view-shelf .sg-shelf-grid.sg-bookcase{display:flex;flex-direction:column;align-items:stretch;gap:0;padding:12px;background:var(--case-wall)}' +
    '.sg-view-shelf .sg-case-shelf{display:flex;flex-direction:column;width:100%;box-sizing:border-box;background:linear-gradient(180deg,var(--case-back) 0%,var(--case-wall) 100%);border:2px solid var(--case-trim);border-bottom:none;box-shadow:inset 0 6px 14px -6px rgba(0,0,0,0.14);position:relative;z-index:1}' +
    '.sg-view-shelf .sg-case-shelf.sg-shelf-menu-open,.sg-view-shelf .sg-case-shelf:has(.sg-menu[open]),.sg-view-shelf .sg-case-shelf:has(.sg-spine-item:hover),.sg-view-shelf .sg-case-shelf:has(.sg-spine-item:focus-within){z-index:60}' +
    '.sg-case-years{display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-bottom:10px}' +
    '.sg-view-shelf .sg-case-shelf:first-child{border-radius:6px 6px 0 0}' +
    '.sg-view-shelf .sg-case-shelf:last-child{border-radius:0 0 6px 6px}' +
    '.sg-view-shelf .sg-case-shelf:only-child{border-radius:6px}' +
    '.sg-view-shelf .sg-case-shelf+.sg-case-shelf{border-top:none}' +
    '.sg-view-shelf .sg-case-row{display:grid;grid-template-columns:repeat(8,minmax(0,1fr));column-gap:10px;row-gap:12px;align-items:end;justify-items:center;padding:20px 14px 0 14px;min-height:134px;box-sizing:border-box;width:100%;position:relative}' +
    '.sg-view-shelf .sg-case-decor{display:flex;align-items:flex-end;justify-content:center;width:100%;opacity:0.94;pointer-events:none}' +
    '.sg-view-shelf .sg-case-plank{display:block;width:100%;height:14px;position:relative;z-index:2;background:linear-gradient(180deg,var(--shelf-top) 0px,var(--shelf-top) 4px,var(--shelf-face) 4px,var(--shelf-edge) 14px);border-top:1px solid rgba(255,255,255,0.34);box-shadow:0 6px 12px -4px var(--shelf-shadow)}' +
    '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open){position:relative;width:100%;max-width:94px;padding:4px 10px 0 0;box-sizing:border-box;border:none;border-radius:0;margin:0;background:transparent;display:flex;flex-direction:column;align-items:center;gap:0}' +
    '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):hover,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):focus-within{z-index:25}' +
    '.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-book-top,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-history,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open)>.sg-linker{display:none}' +
    '.sg-view-shelf .sg-spine{--sg-d:var(--sg-case-pages,4px);display:flex;width:100%;aspect-ratio:2 / 3;padding:0;box-sizing:border-box;border:none;border-radius:2px 3px 3px 2px;background:transparent;color:var(--sp-fg);font:inherit;cursor:pointer;position:relative;overflow:visible;box-shadow:none;transition:transform .22s cubic-bezier(.22,1,.36,1)}' +
    '.sg-view-shelf .sg-spine-face{position:relative;z-index:2;display:flex;width:100%;height:100%;box-sizing:border-box;border:1px solid rgba(0,0,0,0.18);border-radius:inherit;background:linear-gradient(145deg,var(--sp-bg),var(--sp-accent));overflow:hidden;box-shadow:inset -1px 0 0 rgba(255,255,255,0.18),inset 0 1px 0 rgba(255,255,255,0.18),0 1px 2px rgba(0,0,0,0.22),2px 5px 12px -2px rgba(0,0,0,0.34);transition:box-shadow .22s ease,border-color .18s ease}' +
    '.sg-view-shelf .sg-spine-face::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(90deg,rgba(255,255,255,0.22) 0%,rgba(255,255,255,0.06) 3px,rgba(0,0,0,0.18) 5px,rgba(255,255,255,0.08) 7px,transparent 12px)}' +
    '.sg-view-shelf .sg-spine-back{background:var(--sp-accent,var(--book-board));border-color:var(--book-board-rim)}' +
    '.sg-view-shelf .sg-spine-pages-top{border-left-color:var(--sp-accent,var(--book-board))}' +
    '.sg-view-shelf .sg-spine.sg-spine-needs-sync::before{content:"";position:absolute;top:5px;right:5px;width:9px;height:9px;border-radius:50%;background:#fbbf24;border:1.5px solid var(--c);box-shadow:0 1px 4px rgba(0,0,0,0.45);z-index:3;pointer-events:none}' +
    '.sg-view-shelf .sg-spine:hover,.sg-view-shelf .sg-spine:focus-visible{transform:translateY(-6px);outline:none}' +
    '.sg-view-shelf .sg-spine:hover .sg-spine-face,.sg-view-shelf .sg-spine:focus-visible .sg-spine-face{border-color:var(--a);box-shadow:inset -1px 0 0 rgba(255,255,255,0.24),inset 0 1px 0 rgba(255,255,255,0.24),0 14px 24px -5px rgba(0,0,0,0.38),0 4px 8px -2px rgba(0,0,0,0.2)}' +
    '.sg-view-shelf .sg-spine:hover .sg-spine-back,.sg-view-shelf .sg-spine:focus-visible .sg-spine-back{box-shadow:4px 16px 24px -5px rgba(0,0,0,0.42)}' +
    '.sg-view-shelf .sg-spine:hover .sg-spine-pages,.sg-view-shelf .sg-spine:focus-visible .sg-spine-pages{box-shadow:3px 11px 18px -4px rgba(0,0,0,0.36)}' +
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
    '.sg-view-shelf .sg-shelf-card{border:none;border-radius:0;padding:0;background:transparent;gap:0;position:relative;z-index:1}' +
    '.sg-view-shelf .sg-shelf-card:hover,.sg-view-shelf .sg-shelf-card:focus-within{z-index:20}' +
    '.sg-view-shelf .sg-shelf-card.sg-menu-open,.sg-view-shelf .sg-book.sg-spine-item.sg-spine-open.sg-menu-open,.sg-book.sg-menu-open{position:relative;z-index:60}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-top{display:grid;grid-template-columns:1fr;grid-template-rows:auto auto auto;gap:0;align-items:end}' +
    '.sg-view-shelf .sg-shelf-card .sg-cover-stage{--sg-d:var(--sg-pages,7px);grid-column:1;grid-row:1;width:calc(100% - 30px);max-width:144px;height:auto;aspect-ratio:2 / 3;justify-self:center;margin:0 calc(var(--sg-pages,7px) * 0.55) 0 0;z-index:2;transition:transform .28s cubic-bezier(.22,1,.36,1)}' +
    '.sg-view-shelf .sg-shelf-card:hover .sg-cover-stage,.sg-view-shelf .sg-shelf-card:focus-within .sg-cover-stage,.sg-view-shelf .sg-shelf-card.sg-menu-open .sg-cover-stage{transform:translateY(-7px)}' +
    '.sg-view-shelf .sg-shelf-card.sg-needs-sync .sg-cover-stage::after{content:"";position:absolute;top:-4px;right:-4px;width:10px;height:10px;border-radius:50%;background:#d97706;border:2px solid var(--c);box-shadow:0 2px 6px rgba(0,0,0,0.35);z-index:5;pointer-events:none}' +
    '.sg-view-shelf .sg-shelf-card .sg-cover-wrap{border-radius:2px 3px 3px 2px;border-color:rgba(255,255,255,0.12);box-shadow:inset -1px 0 0 rgba(255,255,255,0.22),inset 0 1px 0 rgba(255,255,255,0.22),0 2px 4px rgba(0,0,0,0.22),4px 7px 14px -3px rgba(0,0,0,0.32)}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-pages-top{border-top-width:2px;border-left-width:3px}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-pages{top:1.5px;bottom:1.5px;border-right-width:2px;border-bottom-width:2px}' +
    '.sg-view-shelf .sg-shelf-card:hover .sg-book-back,.sg-view-shelf .sg-shelf-card:focus-within .sg-book-back,.sg-view-shelf .sg-shelf-card.sg-menu-open .sg-book-back{box-shadow:4px 16px 26px -6px rgba(0,0,0,0.42)}' +
    '.sg-view-shelf .sg-shelf-card:hover .sg-book-pages,.sg-view-shelf .sg-shelf-card:focus-within .sg-book-pages,.sg-view-shelf .sg-shelf-card.sg-menu-open .sg-book-pages{box-shadow:4px 14px 22px -6px rgba(0,0,0,0.34)}' +
    '.sg-view-shelf .sg-shelf-card:hover .sg-cover-wrap,.sg-view-shelf .sg-shelf-card:focus-within .sg-cover-wrap,.sg-view-shelf .sg-shelf-card.sg-menu-open .sg-cover-wrap{border-color:var(--a);box-shadow:inset -1px 0 0 rgba(255,255,255,0.26),inset 0 1px 0 rgba(255,255,255,0.26),0 16px 28px -6px rgba(0,0,0,0.36),0 4px 10px -2px rgba(0,0,0,0.18)}' +
    '.sg-view-shelf .sg-shelf-card .sg-cover-ph{font-size:1.5em;letter-spacing:0.08em}' +
    '.sg-view-shelf .sg-shelf-card .sg-shelf-plank{display:block;grid-column:1;grid-row:2;width:100%;height:12px;position:relative;z-index:1;background:linear-gradient(180deg,var(--shelf-top) 0px,var(--shelf-top) 3px,var(--shelf-face) 3px,var(--shelf-edge) 12px);border-top:1px solid rgba(255,255,255,0.32);box-shadow:0 5px 10px -3px var(--shelf-shadow),0 2px 4px -1px var(--shelf-shadow)}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-actions{grid-column:1;grid-row:1;align-self:end;justify-self:center;width:calc(100% - 30px);max-width:144px;margin-right:calc(var(--sg-pages,7px) * 0.55);z-index:4;box-sizing:border-box;padding:28px 8px 9px 8px;justify-content:center;flex-wrap:nowrap;gap:6px;border-radius:0 0 3px 2px;background:linear-gradient(to top,rgba(15,23,42,0.92) 0%,rgba(15,23,42,0.72) 62%,rgba(15,23,42,0) 100%);opacity:0;transform:translateY(8px);pointer-events:none;transition:opacity .22s cubic-bezier(.22,1,.36,1),transform .28s cubic-bezier(.22,1,.36,1)}' +
    '.sg-view-shelf .sg-shelf-card:hover .sg-book-actions,.sg-view-shelf .sg-shelf-card:focus-within .sg-book-actions,.sg-view-shelf .sg-shelf-card.sg-menu-open .sg-book-actions,.sg-view-shelf .sg-shelf-card.sg-has-hint .sg-book-actions{opacity:1;transform:translateY(-7px);pointer-events:auto}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-actions>.sg-btn:not(.sg-btn-primary),.sg-view-shelf .sg-shelf-card .sg-book-actions .sg-menu-btn{background:rgba(255,255,255,0.2);border-color:rgba(255,255,255,0.38);color:#fff;backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px)}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-actions>.sg-btn:not(.sg-btn-primary):hover:not(:disabled),.sg-view-shelf .sg-shelf-card .sg-book-actions .sg-menu-btn:hover:not(:disabled){background:rgba(255,255,255,0.32);border-color:#fff}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-actions .sg-menu-btn.sg-menu-hint{background:var(--a);border-color:#fff;color:#fff}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-main{grid-column:1;grid-row:3;padding:9px 10px 2px 10px;gap:4px}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-title-wrap{min-width:0;gap:4px;font-size:0.88em;line-height:1.3}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-link,.sg-view-shelf .sg-shelf-card .sg-book-name{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;width:100%;min-height:2.6em}' +
    '.sg-view-shelf .sg-shelf-card .sg-pill{font-size:0.68em;padding:1px 6px}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-meta{font-size:0.78em;line-height:1.35;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:1.35em}' +
    '.sg-view-shelf .sg-shelf-card .sg-meta-extra{display:none}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-foot{gap:6px;margin-top:2px}' +
    '.sg-view-shelf .sg-shelf-card .sg-progress{min-width:44px;height:8px;border-radius:3px}' +
    '.sg-view-shelf .sg-shelf-card .sg-progress-fill::after,.sg-view-shelf .sg-shelf-card .sg-progress-synced::after{width:2px;height:2px;' + pxEdgeShadow(2, 3, 'var(--bar-rgb,var(--goal-rgb))', false) + '}' +
    '.sg-view-shelf .sg-shelf-card .sg-book-pct{font-size:0.76em}' +
    '.sg-view-shelf .sg-shelf-card .sg-history{margin:4px 10px 0 10px;padding-top:5px}' +
    '.sg-view-shelf .sg-shelf-card .sg-history-sum{font-size:0.75em;gap:4px;flex-wrap:nowrap}' +
    '.sg-view-shelf .sg-shelf-card .sg-history-label{display:block;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
    '.sg-view-shelf .sg-shelf-card .sg-history-label::before{content:"▸ History · ";font-size:1em}' +
    '.sg-view-shelf .sg-shelf-card .sg-history-prefix,.sg-view-shelf .sg-shelf-card .sg-history-extra{display:none}' +
    '.sg-view-shelf .sg-shelf-card.sg-flash{animation:none}' +
    '.sg-view-shelf .sg-shelf-card.sg-flash .sg-cover-wrap{animation:sg-flash 1.4s ease}' +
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
    '.sg-progress{position:relative;flex:1;height:10px;box-sizing:border-box;border-radius:3px;background:var(--goal-track);border:1px solid var(--goal-border);box-shadow:0 0 5px 0 var(--goal-glow);overflow:hidden;max-width:260px;min-width:80px}' +
    '.sg-progress-fill,.sg-progress-synced{position:absolute;top:0;left:0;bottom:0;border-radius:2px 0 0 2px;background:linear-gradient(90deg,var(--bar-pale,var(--goal-pale)) 0%,var(--bar-mid,var(--goal-mid)) 55%,rgb(var(--bar-rgb,var(--goal-rgb))) 100%);transition:width .45s cubic-bezier(.22,1,.36,1),background-color .25s ease,opacity .25s ease}' +
    '.sg-progress-fill::after,.sg-progress-synced::after{content:"";position:absolute;top:0;left:100%;width:2px;height:2px;pointer-events:none;' + pxEdgeShadow(2, 4, 'var(--bar-rgb,var(--goal-rgb))', false) + '}' +
    '.sg-progress-fill.sg-progress-ahead{opacity:0.4}' +
    '.sg-progress-done{--bar-pale:#86efac;--bar-mid:#22c55e;--bar-rgb:21,128,61;border-radius:2px}' +
    '.sg-bar-full{border-radius:2px}' +
    '.sg-bar-empty::after,.sg-bar-full::after,.sg-bar-under::after,.sg-progress-done::after{display:none}' +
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
    '.sg-sync-bar{width:100%;height:10px;box-sizing:border-box;background:var(--goal-track);border:1px solid var(--goal-border);box-shadow:0 0 7px 0 var(--goal-glow);border-radius:3px;overflow:hidden;position:relative}' +
    '.sg-sync-fill{height:100%;background:linear-gradient(90deg,var(--sync-pale,var(--goal-pale)) 0%,var(--sync-mid,var(--goal-mid)) 55%,rgb(var(--sync-rgb,var(--goal-rgb))) 100%);border-radius:2px 0 0 2px;width:0%;position:relative;transition:width .42s cubic-bezier(.22,1,.36,1),background-color .25s ease}' +
    '.sg-sync-fill.sg-no-anim{transition:none!important}' +
    '.sg-sync-fill::after{content:"";position:absolute;top:0;left:100%;width:2px;height:2px;pointer-events:none;' + pxEdgeShadow(2, 4, 'var(--sync-rgb,var(--goal-rgb))', false) + '}' +
    '.sg-sync-prog.active .sg-sync-fill::after{animation:sg-goal-edge 1.6s ease-in-out infinite}' +
    '.sg-sync-prog.done .sg-sync-fill{--sync-pale:#86efac;--sync-mid:#22c55e;--sync-rgb:21,128,61;border-radius:2px}' +
    '.sg-sync-prog.done .sg-sync-fill::after{display:none}' +
    '.sg-sync-prog.err .sg-sync-fill{--sync-pale:#fecaca;--sync-mid:#ef4444;--sync-rgb:220,38,38}' +
    '.sg-sync-prog.cancelled .sg-sync-fill{--sync-pale:#fde68a;--sync-mid:#f59e0b;--sync-rgb:217,119,6}' +
    '.sg-sync-text{margin-top:6px;font-size:.82em;color:var(--m);line-height:1.35;word-break:break-word}' +
    '.sg-sync-rate-row{display:none;justify-content:flex-end;margin-top:8px}' +
    '.sg-sync-rate-row.show{display:flex}' +
    '.sg-sync-foot{display:none;justify-content:flex-end;margin-top:10px}' +
    '.sg-sync-prog.active.cancellable .sg-sync-foot{display:flex}' +
    '.sg-sync-right{display:flex;align-items:center;gap:6px;flex-shrink:0}' +
    '.sg-sync-pct{font-variant-numeric:tabular-nums;font-weight:600;font-size:0.86em;color:var(--f)}' +
    '.sg-sync-dismiss{display:none;background:transparent;border:none;color:var(--m);cursor:pointer;font-size:1.15em;line-height:1;padding:0 4px;border-radius:4px}' +
    '.sg-sync-dismiss:hover{color:var(--f);background:var(--g)}' +
    '.sg-sync-prog.done .sg-sync-dismiss,.sg-sync-prog.err .sg-sync-dismiss,.sg-sync-prog.cancelled .sg-sync-dismiss{display:inline-block}' +
    '.sg-wrapup-modal{position:fixed;inset:0;width:100%;height:100%;margin:0;padding:16px;box-sizing:border-box;z-index:9998;display:flex;align-items:center;justify-content:center;background:rgba(0,0,0,0.58);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);opacity:0;visibility:hidden;pointer-events:none;transition:opacity .2s ease,visibility .2s}' +
    '.sg-wrapup-modal.show{opacity:1;visibility:visible;pointer-events:auto}' +
    '.sg-wrapup-dialog{width:min(520px,100%);max-height:92vh;display:flex;flex-direction:column;gap:10px;background:var(--c);border:1px solid var(--b);border-radius:12px;padding:14px 16px;box-sizing:border-box;box-shadow:0 20px 56px rgba(0,0,0,0.42)}' +
    '.sg-wrapup-head,.sg-wrapup-bar{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}' +
    '.sg-wrapup-stage{display:flex;justify-content:center;align-items:center;overflow:auto;background:var(--g);border:1px solid var(--b);border-radius:8px;padding:8px;min-height:220px}' +
    '#sg-wrapup-img{max-height:62vh;max-width:100%;width:auto;height:auto;border-radius:8px;display:block}' +
    '.sg-wrapup-foot{display:flex;justify-content:flex-end;align-items:center;gap:8px}' +
    '.sg-import-box{display:none;margin-top:10px;padding:10px 12px;border-radius:6px;border:1px solid var(--b);background:var(--g);flex-direction:column;gap:8px}' +
    '.sg-import-box.show{display:flex}' +
    '.sg-textarea{width:100%;min-height:96px;padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--c);color:var(--f);box-sizing:border-box;font-family:monospace;font-size:0.84em;resize:vertical}' +
    '.sg-check{display:inline-flex;align-items:center;gap:6px;cursor:pointer}' +
    '.sg-muted{color:var(--m);font-size:0.86em}.sg-ok{color:#15803d;font-weight:600}.sg-warn{color:#b45309;font-size:0.86em;font-weight:600}.sg-err{color:#b91c1c;font-weight:600}' +
    '.sg-stats-body{display:flex;flex-direction:column;gap:10px;margin-top:10px}' +
    '.sg-stats-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}' +
    '.sg-goal-box{padding:10px 12px;border:1px solid var(--b);border-radius:6px;background:var(--g);font-size:0.86em;display:flex;flex-direction:column;gap:8px}' +
    '.sg-goal-row{display:flex;flex-direction:column;gap:5px}' +
    '.sg-goal-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}' +
    '.sg-goal-foot{display:flex;justify-content:flex-end}' +
    '.sg-goal-bar{position:relative;width:100%;height:14px;flex:none;box-sizing:border-box;border-radius:4px;background:var(--goal-track);border:1px solid var(--goal-border);box-shadow:0 0 7px 0 var(--goal-glow);overflow:hidden}' +
    '.sg-goal-fill{position:relative;height:100%;background:linear-gradient(90deg,var(--goal-pale) 0%,var(--goal-mid) 55%,rgb(var(--goal-rgb)) 100%);border-radius:2px 0 0 2px;transition:width .45s cubic-bezier(.22,1,.36,1),background-color .25s ease}' +
    '.sg-goal-fill.sg-goal-done{--goal-pale:#86efac;--goal-mid:#22c55e;--goal-rgb:21,128,61;border-radius:2px}' +
    '.sg-goal-fill::after{content:"";position:absolute;top:0;left:100%;width:3px;height:3px;pointer-events:none;' + pxEdgeShadow(3, 4, 'var(--goal-rgb)', false) + ';animation:sg-goal-edge 2.2s ease-in-out infinite}' +
    '.sg-goal-fill.sg-goal-empty::after,.sg-goal-fill.sg-goal-done::after{display:none}' +
    '.sg-goal-pace{position:absolute;top:0;bottom:0;width:2px;background:var(--goal-pace);transform:translateX(-1px);z-index:2}' +
    '.sg-stats-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}' +
    '.sg-stat-card,.sg-rec-card{padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g);display:flex;flex-direction:column;gap:2px}' +
    '.sg-rec-card{background:var(--c)}' +
    '.sg-stat-val{font-size:1.18em;font-weight:700;color:var(--t);font-variant-numeric:tabular-nums}' +
    '.sg-stat-lbl{font-size:0.78em;font-weight:600;color:var(--f)}' +
    '.sg-stat-sub{font-size:0.74em;color:var(--m)}' +
    '.sg-stats-chart{padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g)}' +
    '.sg-mbar-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:5px;align-items:end;height:52px;padding-top:4px}' +
    '.sg-mbar-col,.sg-dow-col{display:flex;flex-direction:column;align-items:center;gap:3px;height:100%}' +
    '.sg-mbar-track{flex:1;width:100%;max-width:14px;box-sizing:border-box;display:flex;align-items:flex-end;background:var(--goal-track);border-radius:3px;overflow:hidden;border:1px solid var(--goal-border);box-shadow:0 0 5px 0 var(--goal-glow)}' +
    '.sg-mbar-fill{position:relative;width:100%;height:0%;background:linear-gradient(0deg,var(--goal-pale) 0%,var(--goal-mid) 55%,rgb(var(--goal-rgb)) 100%);border-radius:0;transition:height .35s ease}' +
    '.sg-mbar-fill.sg-mbar-has::before{content:"";position:absolute;left:0;bottom:100%;width:3px;height:3px;pointer-events:none;' + pxEdgeShadow(3, 4, 'var(--goal-rgb)', true) + '}' +
    '.sg-mbar-lbl{font-size:0.68em;color:var(--m);line-height:1}' +
    '.sg-chart-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:baseline;gap:6px;margin-bottom:4px}' +
    '.sg-dow-grid{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:8px;align-items:end;height:52px;padding-top:4px}' +
    '.sg-records-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(135px,1fr));gap:8px}' +
    '.sg-rec-sub{font-size:0.74em;color:var(--m);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}' +
    '.sg-hm-scroll{overflow-x:auto;padding:2px 0}' +
    '.sg-hm-layout{display:inline-grid;grid-template-columns:auto max-content;grid-template-rows:auto auto;column-gap:6px;row-gap:4px;align-items:start}' +
    '.sg-hm-months{display:grid;gap:3px;height:13px;align-items:end}' +
    '.sg-hm-month{font-size:0.68em;color:var(--m);line-height:1;white-space:nowrap;overflow:visible}' +
    '.sg-hm-days{display:grid;grid-template-rows:repeat(7,10px);gap:3px;align-items:center;font-size:0.66em;color:var(--m);line-height:1;user-select:none;padding-right:2px}' +
    '.sg-heatmap-grid{display:grid;grid-template-rows:repeat(7,10px);grid-auto-flow:column;grid-auto-columns:10px;gap:3px}' +
    '.sg-hm-cell,.sg-hm-sw{width:10px;height:10px;box-sizing:border-box;border-radius:2px;border:1px solid var(--b);background:var(--hm0)}' +
    '.sg-hm-pad{width:10px;height:10px;visibility:hidden}' +
    '.sg-hm-l1{background:var(--hm1);border-color:transparent}' +
    '.sg-hm-l2{background:var(--hm2);border-color:transparent}' +
    '.sg-hm-l3{background:var(--hm3);border-color:transparent}' +
    '.sg-hm-l4{background:var(--hm4);border-color:transparent}' +
    '.sg-hm-foot{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px;margin-top:6px;font-size:0.74em;color:var(--m)}' +
    '.sg-hm-legend{display:inline-flex;align-items:center;gap:3px}' +
    '.sg-tod-bar{display:flex;height:10px;box-sizing:border-box;border-radius:3px;overflow:hidden;background:var(--goal-track);border:1px solid var(--goal-border);box-shadow:0 0 6px 0 var(--goal-glow);margin:5px 0}' +
    '.sg-tod-seg{height:100%;min-width:2px;background-image:linear-gradient(90deg,rgba(0,0,0,0.16) 1px,transparent 1px),linear-gradient(180deg,rgba(0,0,0,0.16) 1px,transparent 1px);background-size:4px 4px}' +
    '.sg-tod-seg:not(:last-child){box-shadow:inset -1px 0 0 rgba(0,0,0,0.32)}' +
    '.sg-tod-m{background-color:#f59e0b}.sg-tod-a{background-color:rgb(var(--goal-rgb))}.sg-tod-e{background-color:#6366f1}.sg-tod-n{background-color:#475569}' +
    '.sg-tod-legend{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:0.75em;color:var(--m)}' +
    '.sg-tod-item{display:inline-flex;align-items:center;gap:4px}' +
    '.sg-tod-swatch{width:8px;height:8px;border-radius:1px;display:inline-block}' +
    '.sg-sec-act{margin-left:auto;margin-right:8px;flex-shrink:0}' +
    '.sg-tbr-bar{grid-column:1 / -1;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px}' +
    '.sg-tbr-picker{grid-column:1 / -1;display:flex;flex-direction:column;gap:8px;padding:10px 12px;border:1px solid var(--a);border-radius:8px;background:var(--c);box-shadow:0 6px 18px rgba(0,0,0,0.08)}' +
    '.sg-tbr-head{display:flex;align-items:center;justify-content:space-between;gap:8px}' +
    '.sg-tbr-pills{display:flex;flex-wrap:wrap;gap:5px;align-items:center}' +
    '.sg-tbr-card{display:flex;align-items:center;gap:12px;flex-wrap:wrap}' +
    '.sg-tbr-thumb{width:46px;height:68px;border-radius:4px;border:1px solid var(--b);object-fit:cover;flex-shrink:0;background:var(--g)}' +
    '.sg-tbr-thumb-fb{display:flex;align-items:center;justify-content:center;padding:4px;text-align:center;font-size:0.62em;font-weight:700;line-height:1.15;box-sizing:border-box;overflow:hidden}' +
    '.sg-tbr-rolling{padding:10px 12px;border:1px dashed var(--a);border-radius:6px;background:var(--s);font-style:italic;color:var(--t);font-weight:600}' +
    '.sg-tbr-remote{grid-column:1 / -1;border:1px solid var(--b);border-radius:8px;background:var(--c);padding:10px 12px;display:flex;flex-direction:column;gap:8px;text-align:left}' +
    '.sg-tbr-remote-list{display:flex;flex-direction:column;gap:5px;max-height:220px;overflow:auto}' +
    '.sg-tbr-remote-row{display:flex;justify-content:space-between;align-items:center;gap:8px;padding:5px 8px;border:1px solid var(--b);border-radius:6px;background:var(--g);font-size:0.84em}' +
    '@keyframes sg-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}' +
    '@keyframes sg-reveal{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}' +
    '@keyframes sg-pop{from{opacity:0;transform:translateY(-4px) scale(0.96)}to{opacity:1;transform:translateY(0) scale(1)}}' +
    '@keyframes sg-flash{0%{border-color:var(--a);box-shadow:0 0 0 3px var(--s)}100%{border-color:var(--b);box-shadow:none}}' +
    '@keyframes sg-spin{to{transform:rotate(360deg)}}' +
    '@keyframes sg-goal-edge{0%,100%{opacity:1}50%{opacity:0.72}}' +
    '@media(hover:hover){.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):hover .sg-spine-peek,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):focus-within .sg-spine-peek{display:flex}}' +
    '@media(hover:none),(pointer:coarse){.sg-view-shelf .sg-shelf-card .sg-book-actions{opacity:1;transform:none;pointer-events:auto}}' +
    '@media(max-width:560px){.sg-modal{padding:8px}.sg-modal-card{max-height:92vh}.sg-modal-tabs{padding:6px 10px 0 10px}.sg-modal-body{padding:12px}.sg-stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.sg-toolbar-controls{flex-wrap:wrap;flex:1 1 100%}.sg-search-input{flex:1 1 100%;max-width:none}.sg-view-shelf .sg-section-body:not(.sg-bookcase),.sg-view-shelf .sg-shelf-grid:not(.sg-bookcase){grid-template-columns:repeat(2,minmax(0,1fr));padding:18px 6px 12px 6px}.sg-view-shelf .sg-shelf-card .sg-cover-stage{--sg-d:calc(var(--sg-pages,7px) * 0.72);margin-right:calc(var(--sg-pages,7px) * 0.4)}.sg-view-shelf .sg-shelf-card .sg-book-actions{margin-right:calc(var(--sg-pages,7px) * 0.4)}.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open){padding:3px 7px 0 0}.sg-view-shelf .sg-spine{--sg-d:calc(var(--sg-case-pages,4px) * 0.75)}.sg-view-shelf .sg-case-row{grid-template-columns:repeat(4,minmax(0,1fr));column-gap:8px;padding:16px 10px 0 10px;min-height:110px}.sg-view-list .sg-book-top,.sg-view-shelf .sg-book.sg-linking .sg-book-top,.sg-view-shelf .sg-book.sg-history-open .sg-book-top,.sg-view-shelf .sg-book.sg-spine-open .sg-book-top{grid-template-columns:auto minmax(0,1fr)}.sg-view-list .sg-book-actions,.sg-view-shelf .sg-book.sg-linking .sg-book-actions,.sg-view-shelf .sg-book.sg-history-open .sg-book-actions,.sg-view-shelf .sg-book.sg-spine-open .sg-book-actions{grid-column:2 / 3;margin-top:6px}}' +
    '@media(prefers-reduced-motion:reduce){.sg-progress-fill,.sg-progress-synced,.sg-goal-fill,.sg-sync-prog,.sg-sync-card,.sg-sync-fill,.sg-modal,.sg-modal-card,.sg-banner,.sg-cover-stage,.sg-cover-wrap,.sg-book-actions,.sg-spine,.sg-spine-face,.sg-book-back,.sg-book-pages{transition:none}.sg-sync-prog.active .sg-sync-fill::after,.sg-sync-prog.active .sg-sync-icon,.sg-goal-fill::after,.sg-enter,.sg-book.sg-expanding,.sg-history[open] .sg-history-list,.sg-flash,.sg-spinner,.sg-menu[open] .sg-menu-pop{animation:none}}' +
    '.sg-wrap[data-shelf-theme="walnut"]{--shelf-top:#c8a483;--shelf-face:#9d7350;--shelf-edge:#6f4c30;--case-wall:#d6b89a;--case-back:#efe2d3;--case-trim:#8c6443}' +
    '.sg-wrap[data-shelf-theme="slate"]{--shelf-top:#e2e8f0;--shelf-face:#cbd5e1;--shelf-edge:#94a3b8;--case-wall:#e8edf3;--case-back:#f4f7fa;--case-trim:#94a3b8}' +
    '.sg-wrap[data-bar-theme="amber"],.sg-sync-prog[data-bar-theme="amber"]{--goal-pale:#fef3c7;--goal-mid:#f59e0b;--goal-rgb:217,119,6;--goal-glow:rgba(217,119,6,0.18);--hm1:rgba(217,119,6,0.26);--hm2:rgba(217,119,6,0.48);--hm3:rgba(217,119,6,0.72);--hm4:#d97706}' +
    '.sg-wrap[data-bar-theme="ocean"],.sg-sync-prog[data-bar-theme="ocean"]{--goal-pale:#cffafe;--goal-mid:#38bdf8;--goal-rgb:2,132,199;--goal-glow:rgba(2,132,199,0.18);--hm1:rgba(2,132,199,0.24);--hm2:rgba(2,132,199,0.46);--hm3:rgba(2,132,199,0.7);--hm4:#0284c7}' +
    '.sg-wrap[data-bar-theme="sakura"],.sg-sync-prog[data-bar-theme="sakura"]{--goal-pale:#fce7f3;--goal-mid:#f472b6;--goal-rgb:219,39,119;--goal-glow:rgba(219,39,119,0.18);--hm1:rgba(219,39,119,0.24);--hm2:rgba(219,39,119,0.46);--hm3:rgba(219,39,119,0.7);--hm4:#db2777}' +
    '@media(prefers-color-scheme:dark){' +
    '.sg-wrap,.sg-sync-prog,.sg-modal{--shelf-top:#443b33;--shelf-face:#302923;--shelf-edge:#211c18;--shelf-shadow:rgba(0,0,0,0.55);--case-wall:#29231d;--case-back:#1f1b17;--case-trim:#4d4237;--page-hi:#ddd6c7;--page-top:#ebe5d8;--page-line:#b8ae9c;--page-border:#7e7567;--book-board:#3a3530;--book-board-rim:#665f56;--hm0:#1f242b;--hm1:rgba(110,154,130,0.34);--hm2:rgba(110,154,130,0.56);--hm3:rgba(110,154,130,0.78);--hm4:#82ad95;--goal-pale:#bbf7d0;--goal-mid:#4ade80;--goal-rgb:29,185,84;--goal-track:#0b0e12;--goal-border:rgba(255,255,255,0.58);--goal-glow:rgba(29,185,84,0.2);--goal-pace:rgba(255,255,255,0.55)}' +
    '.sg-wrap[data-shelf-theme="walnut"]{--shelf-top:#3b271a;--shelf-face:#281910;--shelf-edge:#190f0a;--case-wall:#24170f;--case-back:#180f0a;--case-trim:#4a3121}' +
    '.sg-wrap[data-shelf-theme="slate"]{--shelf-top:#2d3644;--shelf-face:#1f2631;--shelf-edge:#141921;--case-wall:#202733;--case-back:#161b23;--case-trim:#3c4758}' +
    '.sg-wrap[data-bar-theme="amber"],.sg-sync-prog[data-bar-theme="amber"]{--goal-pale:#fde68a;--goal-mid:#fbbf24;--goal-rgb:245,158,11;--goal-glow:rgba(245,158,11,0.22);--hm1:rgba(245,158,11,0.28);--hm2:rgba(245,158,11,0.5);--hm3:rgba(245,158,11,0.74);--hm4:#fbbf24}' +
    '.sg-wrap[data-bar-theme="ocean"],.sg-sync-prog[data-bar-theme="ocean"]{--goal-pale:#bae6fd;--goal-mid:#38bdf8;--goal-rgb:14,165,233;--goal-glow:rgba(14,165,233,0.22);--hm1:rgba(56,189,248,0.26);--hm2:rgba(56,189,248,0.48);--hm3:rgba(56,189,248,0.72);--hm4:#38bdf8}' +
    '.sg-wrap[data-bar-theme="sakura"],.sg-sync-prog[data-bar-theme="sakura"]{--goal-pale:#fbcfe8;--goal-mid:#f472b6;--goal-rgb:236,72,153;--goal-glow:rgba(236,72,153,0.22);--hm1:rgba(244,114,182,0.26);--hm2:rgba(244,114,182,0.48);--hm3:rgba(244,114,182,0.72);--hm4:#f472b6}' +
    '.sg-pill-done,.sg-ok{color:#4ade80}' +
    '.sg-pill-pending,.sg-warn,.sg-settings-dot.sg-dot-warn{color:#fbbf24}' +
    '.sg-settings-dot.sg-dot-warn{background:#fbbf24}' +
    '.sg-settings-dot.sg-dot-err{background:#f87171}' +
    '.sg-view-shelf .sg-shelf-card.sg-needs-sync .sg-cover-stage::after{background:#fbbf24}' +
    '.sg-pill-ready,.sg-pill-dates{color:#93c5fd}' +
    '.sg-progress-done{--bar-pale:#86efac;--bar-mid:#22c55e;--bar-rgb:22,163,74}' +
    '.sg-goal-fill.sg-goal-done{--goal-pale:#86efac;--goal-mid:#22c55e;--goal-rgb:22,163,74}' +
    '.sg-sync-prog.done .sg-sync-fill{--sync-pale:#86efac;--sync-mid:#22c55e;--sync-rgb:22,163,74}' +
    '.sg-sync-prog.err .sg-sync-fill{--sync-pale:#fecaca;--sync-mid:#f87171;--sync-rgb:239,68,68}' +
    '.sg-sync-prog.cancelled .sg-sync-fill{--sync-pale:#fef08a;--sync-mid:#fbbf24;--sync-rgb:245,158,11}' +
    '.sg-sync-card,.sg-modal-card{box-shadow:0 20px 56px rgba(0,0,0,0.62),0 2px 10px rgba(0,0,0,0.35)}' +
    '.sg-sync-prog.done .sg-sync-icon{color:#4ade80}' +
    '.sg-sync-prog.err .sg-sync-icon{color:#f87171}' +
    '.sg-sync-prog.cancelled .sg-sync-icon{color:#fbbf24}' +
    '.sg-err,.sg-pill-err,.sg-btn-ghost.sg-btn-danger:hover:not(:disabled),.sg-menu-item.sg-btn-danger,.sg-menu-item.sg-btn-danger:hover:not(:disabled){color:#f87171}' +
    '.sg-menu-pop{box-shadow:0 12px 32px rgba(0,0,0,0.52),0 2px 8px rgba(0,0,0,0.3)}' +
    '}';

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

  function renderPluginShellHtml() {
    return (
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
        '<details class="sg-details sg-stats-panel" id="sg-quotes-details">' +
          '<summary><span class="sg-stats-title">Highlights &amp; Quotes</span><span id="sg-quotes-badge" class="sg-muted" style="font-weight:400">Expand to browse /My Clippings.txt</span></summary>' +
          '<div id="sg-quotes-body" class="sg-qbrowser-body">' +
            '<div class="sg-qbrowser-bar">' +
              '<input type="search" id="sg-quotes-search" class="sg-input sg-search-input" placeholder="Search highlights, notes, or books..." aria-label="Search highlights and quotes" />' +
              '<select id="sg-quotes-book" class="sg-select" aria-label="Filter highlights by book"><option value="">All books</option></select>' +
              '<select id="sg-quotes-type" class="sg-select" aria-label="Filter by clipping type" style="display:none"><option value="all">All types</option><option value="highlight">Highlights</option><option value="note">Notes</option></select>' +
              '<button type="button" class="sg-btn sg-btn-sm" id="sg-quotes-reload" title="Reload highlights from /My Clippings.txt">Reload</button>' +
              '<button type="button" class="sg-btn sg-btn-sm" id="sg-quotes-export" title="Download filtered highlights as Markdown (.md)" disabled>Export (.md)</button>' +
            '</div>' +
            '<div id="sg-quotes-list" class="sg-qbrowser-list"><div class="sg-muted">Expand to load highlights from <code>/My Clippings.txt</code> on your SD card.</div></div>' +
          '</div>' +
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
              '</div>' +
              '<div class="sg-row" style="gap:12px;margin-top:10px">' +
                '<label class="sg-muted sg-check" for="sg-shelf-theme">Shelf theme ' +
                  '<select id="sg-shelf-theme" class="sg-select" aria-label="Bookshelf wood theme">' +
                    '<option value="oak">Warm Oak</option>' +
                    '<option value="walnut">Dark Walnut</option>' +
                    '<option value="slate">Minimal Slate</option>' +
                  '</select>' +
                '</label>' +
                '<label class="sg-muted sg-check" for="sg-bar-theme">Bar accent ' +
                  '<select id="sg-bar-theme" class="sg-select" aria-label="Pixelated bar accent theme">' +
                    '<option value="emerald">Emerald</option>' +
                    '<option value="amber">Amber</option>' +
                    '<option value="ocean">Ocean</option>' +
                    '<option value="sakura">Sakura</option>' +
                  '</select>' +
                '</label>' +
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
          '<div class="sg-sync-bar"><div id="sg-sync-fill" class="sg-sync-fill sg-bar-empty"></div></div>' +
          '<div id="sg-sync-text" class="sg-sync-text"></div>' +
          '<div id="sg-sync-rate-row" class="sg-sync-rate-row"><a id="sg-sync-rate-link" class="sg-journal-link" href="#" target="_blank" rel="noopener noreferrer" title="Rate or review this book on The StoryGraph">Rate / Review<span class="sg-ext" aria-hidden="true">↗</span></a></div>' +
          '<div class="sg-sync-foot"><button type="button" id="sg-sync-cancel" class="sg-btn sg-btn-sm sg-btn-danger" title="Stop batch cleanly after the current book finishes">Cancel</button></div>' +
        '</div>' +
      '</div>' +
      '<div id="sg-wrapup-modal" class="sg-wrapup-modal" role="dialog" aria-modal="true" aria-labelledby="sg-wrapup-title" aria-hidden="true">' +
        '<div class="sg-wrapup-dialog">' +
          '<div class="sg-wrapup-head"><strong id="sg-wrapup-title">Reading Wrap-Up</strong><button type="button" id="sg-wrapup-x" class="sg-btn sg-btn-sm sg-btn-ghost" aria-label="Close preview" title="Close (Esc)">✕</button></div>' +
          '<div class="sg-wrapup-bar">' +
            '<div id="sg-wrapup-style-tabs" class="sg-tabs" role="group" aria-label="Wrap-Up card style">' +
              '<button type="button" class="sg-tab sg-tab-active" data-wrapup-style="gallery" aria-pressed="true">Gallery</button>' +
              '<button type="button" class="sg-tab" data-wrapup-style="eink" aria-pressed="false">E-Ink</button>' +
              '<button type="button" class="sg-tab" data-wrapup-style="shelf" aria-pressed="false">Shelf</button>' +
              '<button type="button" class="sg-tab" data-wrapup-style="obsidian" aria-pressed="false">Obsidian</button>' +
            '</div>' +
            '<div id="sg-wrapup-mode-tabs" class="sg-tabs" role="group" aria-label="Books shown on card">' +
              '<button type="button" class="sg-tab sg-tab-active" data-wrapup-max="all" aria-pressed="true">All</button>' +
              '<button type="button" class="sg-tab" data-wrapup-max="8" aria-pressed="false">Top 8</button>' +
            '</div>' +
            '<span id="sg-wrapup-meta" class="sg-muted"></span>' +
          '</div>' +
          '<div class="sg-wrapup-stage"><img id="sg-wrapup-img" alt="Reading Wrap-Up Card preview" /></div>' +
          '<div class="sg-wrapup-foot">' +
            '<button type="button" id="sg-wrapup-close" class="sg-btn sg-btn-sm sg-btn-ghost">Close</button>' +
            '<button type="button" id="sg-wrapup-save" class="sg-btn sg-btn-sm sg-btn-primary">Save PNG</button>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderReadBookcaseHtml(items, opts = {}) {
    let activeYear = opts.readBookcaseYear || 'all';
    if (!items || items.length === 0) return { html: '', activeYear };
    const { years, hasUndated, counts } = groupReadRowsByYear(items);
    if (activeYear !== 'all' && !(counts[activeYear] > 0)) {
      activeYear = 'all';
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
              const active = activeYear === yr;
              return `<button type="button" class="sg-tab${active ? ' sg-tab-active' : ''}" data-read-year="${escHtml(yr)}" aria-pressed="${active ? 'true' : 'false'}">${escHtml(lbl)} (${counts[yr] || 0})</button>`;
            })
            .join('') +
        `</div>`;
    }
    const filteredItems =
      activeYear === 'all' ? items : items.filter((r) => getRowFinishYear(r) === activeYear);
    const total = filteredItems.length;
    if (total === 0) return { html: yearBarHtml, activeYear };
    const perShelf = Number(opts.perShelf) > 0 ? Number(opts.perShelf) : 8;
    const pageSize = Number(opts.pageSize) > 0 ? Number(opts.pageSize) : 48;
    const limit = Number(opts.readBookcaseLimit) > 0 ? Number(opts.readBookcaseLimit) : pageSize;
    const visibleCount = Math.min(total, limit);
    const visible = filteredItems.slice(0, visibleCount);
    const renderCard = typeof opts.renderCard === 'function' ? opts.renderCard : () => '';
    const shelves = [];
    for (let i = 0; i < visible.length; i += perShelf) {
      const chunk = visible.slice(i, i + perShelf);
      const decorHtml = chunk.length < perShelf ? renderCaseDecorHtml() : '';
      shelves.push(
        `<div class="sg-case-shelf">` +
          `<div class="sg-case-row">${chunk.map((row) => renderCard(row, { asSpine: true })).join('')}${decorHtml}</div>` +
          `<div class="sg-case-plank" aria-hidden="true"></div>` +
        `</div>`
      );
    }
    const moreHtml =
      total > visibleCount
        ? `<div class="sg-case-more">` +
            `<span class="sg-muted">Showing ${visibleCount} of ${total} read books</span>` +
            `<div class="sg-row">` +
              `<button type="button" class="sg-btn sg-btn-sm" data-read-more="page">Show ${Math.min(pageSize, total - visibleCount)} more</button>` +
              `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" data-read-more="all">Show all (${total})</button>` +
            `</div>` +
          `</div>`
        : '';
    return { html: yearBarHtml + shelves.join('') + moreHtml, activeYear };
  }

  function renderSdBrowserHtml(opts = {}) {
    const dirPath = opts.path || '/';
    const loading = Boolean(opts.loading);
    const loaded = Boolean(opts.loaded);
    const error = opts.error || '';
    const entries = Array.isArray(opts.entries) ? opts.entries : [];
    const filterQuery = String(opts.filterQuery || '');
    const hideLinked = Boolean(opts.hideLinked);
    const mapData = opts.mapData || { books: {} };
    const outboxBooks = opts.outboxBooks || new Map();
    const stagedBooks = opts.stagedBooks || new Map();

    const badgeText = loading
      ? `loading ${dirPath}...`
      : loaded
        ? dirPath
        : 'expand to pick older/finished books';

    const segs = dirPath === '/' ? [] : dirPath.slice(1).split('/').filter(Boolean);
    const crumbs = [`<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="/">/</button>`];
    let acc = '';
    for (const seg of segs) {
      acc += '/' + seg;
      crumbs.push(`<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="${escHtml(acc)}">${escHtml(seg)}</button>`);
    }

    const upTarget = parentSdPath(dirPath);
    const barHtml =
      `<div class="sg-sd-bar">` +
        `<div class="sg-sd-crumbs">${crumbs.join('')}</div>` +
        `<div class="sg-row">` +
          `<button type="button" class="sg-btn" data-sd-act="open-dir" data-path="${escHtml(upTarget)}" ${dirPath === '/' || loading ? 'disabled' : ''}>Up</button>` +
          `<button type="button" class="sg-btn" data-sd-act="reload" ${loading ? 'disabled' : ''}>Reload</button>` +
        `</div>` +
      `</div>`;

    let bodyHtml = '';
    if (loading) {
      bodyHtml = `<p class="sg-muted">Loading ${escHtml(dirPath)}...</p>`;
    } else if (error) {
      bodyHtml = `<p class="sg-err">Failed to read folder: ${escHtml(error)}</p>`;
    } else if (!loaded) {
      bodyHtml = `<p class="sg-muted">Expand to load folders from your SD card.</p>`;
    } else if (entries.length === 0) {
      bodyHtml = `<p class="sg-muted">No subfolders or supported books in this folder.</p>`;
    } else {
      const qNorm = filterQuery.trim().toLowerCase();
      const itemRows = [];
      for (const entry of entries) {
        const fullPath = joinSdPath(dirPath, entry.name);
        if (entry.isDirectory) {
          if (qNorm && !String(entry.name || '').toLowerCase().includes(qNorm)) continue;
          itemRows.push(
            `<div class="sg-sd-row">` +
              `<button type="button" class="sg-btn sg-sd-dir" data-sd-act="open-dir" data-path="${escHtml(fullPath)}">📁 ${escHtml(entry.name)}</button>` +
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
        if (hideLinked && mapped) continue;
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
          ctrlHtml = `<div class="sg-row"><span class="sg-pill sg-pill-muted">Ignored</span><button type="button" class="sg-btn sg-btn-sm" data-sd-act="unignore-book" data-path="${escHtml(fullPath)}">Restore</button></div>`;
        } else if (inList) {
          ctrlHtml = `<button type="button" class="sg-btn" data-sd-act="add-book" data-path="${escHtml(fullPath)}">Open Linker</button>`;
        } else {
          ctrlHtml = `<button type="button" class="sg-btn sg-btn-primary" data-sd-act="add-book" data-path="${escHtml(fullPath)}">Add &amp; Link</button>`;
        }
        itemRows.push(
          `<div class="sg-sd-row">` +
            `<div><strong>${escHtml(meta.title)}</strong>${meta.author ? ' <span class="sg-muted">by ' + escHtml(meta.author) + '</span>' : ''}</div>` +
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
    return { badgeText, html: noteHtml + barHtml + bodyHtml };
  }

  function renderIgnoredBooksHtml(mapData) {
    const ignored = mapData && mapData.ignored && typeof mapData.ignored === 'object' ? mapData.ignored : {};
    const entries = Object.entries(ignored)
      .filter(([, entry]) => entry && typeof entry === 'object')
      .sort((a, b) => String((a[1] && a[1].title) || a[0]).localeCompare(String((b[1] && b[1].title) || b[0])));
    if (entries.length === 0) {
      return {
        count: 0,
        html: '<div class="sg-muted">No ignored books. Click Ignore on any unlinked book to hide samples, manuals, or non-books without deleting files on your SD card.</div>'
      };
    }
    const rowsHtml = entries
      .map(([key, entry]) => {
        const sdPath = String(entry.sdPath || key);
        const meta = extractFilenameMeta(sdPath);
        const title = entry.title || meta.title || sdPath;
        const author = entry.author || meta.author || '';
        return (
          `<div class="sg-res-row">` +
            `<div><strong>${escHtml(title)}</strong>${author ? ' <span class="sg-muted">by ' + escHtml(author) + '</span>' : ''} <span class="sg-muted">· ${escHtml(sdPath)}</span></div>` +
            `<button type="button" class="sg-btn sg-btn-sm" data-ign-act="restore" data-path="${escHtml(sdPath)}">Restore</button>` +
          `</div>`
        );
      })
      .join('');
    const restoreAllHtml =
      entries.length > 1
        ? '<div class="sg-row" style="margin-top:8px"><button type="button" class="sg-btn sg-btn-sm" data-ign-act="restore-all">Restore All</button></div>'
        : '';
    return { count: entries.length, html: `<div class="sg-results">${rowsHtml}</div>${restoreAllHtml}` };
  }

  function filterAndGroupClippings(clippings, opts = {}) {
    const clips = Array.isArray(clippings) ? clippings.filter((c) => c && c.text) : [];
    const query = String(opts.query || '').trim().toLowerCase();
    const bookNorm = String(opts.bookNorm || '').trim();
    const typeFilter = opts.typeFilter === 'highlight' || opts.typeFilter === 'note' ? opts.typeFilter : 'all';
    const rows = Array.isArray(opts.rows) ? opts.rows : [];

    const bookMap = new Map();
    let hasNotes = false;
    for (const c of clips) {
      if (c.type === 'note') hasNotes = true;
      const nt = c.normTitle || normalizeText(c.title) || 'unknown';
      const existing = bookMap.get(nt);
      if (!existing) {
        bookMap.set(nt, { normTitle: nt, title: c.title || 'Untitled', author: c.author || '', count: 1 });
      } else {
        existing.count += 1;
        if (!existing.author && c.author) existing.author = c.author;
      }
    }
    const books = Array.from(bookMap.values()).sort((a, b) => a.title.localeCompare(b.title));

    const filtered = [];
    for (const c of clips) {
      const nt = c.normTitle || normalizeText(c.title) || 'unknown';
      if (bookNorm && nt !== bookNorm) continue;
      if (typeFilter !== 'all' && c.type !== typeFilter) continue;
      if (query) {
        const hay = `${c.text || ''} ${c.title || ''} ${c.author || ''} ${c.chapter || ''}`.toLowerCase();
        if (!hay.includes(query)) continue;
      }
      filtered.push(c);
    }

    const groupMap = new Map();
    for (const c of filtered) {
      const nt = c.normTitle || normalizeText(c.title) || 'unknown';
      let g = groupMap.get(nt);
      if (!g) {
        let matchedRow = null;
        for (const r of rows) {
          if (matchClippingsForBook([c], r).length > 0) {
            if (!matchedRow || (r.mapping && r.mapping.bookId && !(matchedRow.mapping && matchedRow.mapping.bookId))) {
              matchedRow = r;
            }
          }
        }
        g = {
          normTitle: nt,
          title: (matchedRow && matchedRow.title) || c.title || 'Untitled',
          author: (matchedRow && matchedRow.author) || c.author || '',
          matchedRow,
          items: []
        };
        groupMap.set(nt, g);
      }
      g.items.push(c);
    }
    const groups = Array.from(groupMap.values());
    return { totalCount: clips.length, filteredCount: filtered.length, hasNotes, books, groups };
  }

  function buildClippingsMarkdown(groups) {
    const lines = ['# Reading Highlights & Quotes'];
    for (const g of Array.isArray(groups) ? groups : []) {
      lines.push('');
      lines.push(`## ${g.title}${g.author ? ' — ' + g.author : ''}`);
      for (const c of g.items || []) {
        lines.push('');
        for (const textLine of String(c.text || '').split(/\r?\n/)) {
          lines.push(`> ${textLine}`);
        }
        const meta = [];
        meta.push(c.type === 'note' ? 'Note' : 'Highlight');
        if (c.page) meta.push(`Page ${c.page}`);
        if (c.chapter) meta.push(c.chapter);
        if (c.date) meta.push(formatHumanDate(c.date) || c.date);
        lines.push(`*${meta.join(' · ')}*`);
      }
    }
    return lines.join('\n') + '\n';
  }

  function renderQuotesBrowserHtml(clippings, opts = {}) {
    const loading = Boolean(opts.loading);
    const loaded = Boolean(opts.loaded);
    const error = String(opts.error || '');
    const grouped = filterAndGroupClippings(clippings, opts);
    const pageSize = Number(opts.pageSize) > 0 ? Number(opts.pageSize) : 40;
    const limit = Number(opts.limit) > 0 ? Number(opts.limit) : pageSize;

    let badgeText = 'Expand to browse /My Clippings.txt';
    if (loading) {
      badgeText = 'Loading /My Clippings.txt...';
      return {
        badgeText,
        html: '<div class="sg-searching"><span class="sg-spinner" aria-hidden="true"></span><span>Reading highlights from <code>/My Clippings.txt</code>...</span></div>',
        grouped
      };
    }
    if (error && !loaded) {
      return { badgeText: 'Clippings unavailable', html: `<div class="sg-err">${escHtml(error)}</div>`, grouped };
    }
    if (!loaded) {
      return {
        badgeText,
        html: '<div class="sg-muted">Expand to load highlights from <code>/My Clippings.txt</code> on your SD card.</div>',
        grouped
      };
    }
    if (error) {
      return { badgeText: error, html: `<div class="sg-muted">${escHtml(error)}</div>`, grouped };
    }
    if (grouped.totalCount === 0) {
      return {
        badgeText: '0 highlights',
        html: '<div class="sg-muted">No highlights or notes found in <code>/My Clippings.txt</code>.</div>',
        grouped
      };
    }

    const bookCount = grouped.books.length;
    badgeText = `${grouped.totalCount} highlight${grouped.totalCount === 1 ? '' : 's'} · ${bookCount} book${bookCount === 1 ? '' : 's'}`;
    if (grouped.filteredCount === 0) {
      return {
        badgeText,
        html: '<div class="sg-muted">No highlights match the current search or filter.</div>',
        grouped
      };
    }

    let remaining = limit;
    let visibleCount = 0;
    const groupsHtml = [];
    for (const g of grouped.groups) {
      if (remaining <= 0) break;
      const slice = g.items.slice(0, remaining);
      remaining -= slice.length;
      visibleCount += slice.length;
      const m = g.matchedRow && g.matchedRow.mapping && g.matchedRow.mapping.bookId ? g.matchedRow.mapping : null;
      const postedIds = m && Array.isArray(m.postedClipIds) ? m.postedClipIds : [];
      const linkPill = m ? '<span class="sg-pill sg-pill-done">Linked</span>' : '';
      const countBadge = `<span class="sg-muted">${g.items.length} highlight${g.items.length === 1 ? '' : 's'}</span>`;
      const itemsHtml = slice
        .map((c) => {
          const metaParts = [];
          if (c.type === 'note') metaParts.push('Note');
          if (c.page) metaParts.push(`p. ${c.page}`);
          if (c.chapter) metaParts.push(c.chapter);
          if (c.date) metaParts.push(formatHumanDate(c.date) || c.date);
          const posted = m && postedIds.includes(c.clipId);
          const copyBtn = `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" data-quotes-act="copy" data-cid="${escHtml(c.clipId)}" title="Copy highlight to clipboard">Copy</button>`;
          const postBtn = m
            ? `<button type="button" class="sg-btn sg-btn-sm${posted ? '' : ' sg-btn-primary'}" data-quotes-act="post" data-key="${escHtml(g.matchedRow.key)}" data-cid="${escHtml(c.clipId)}" title="${posted ? 'Already posted to StoryGraph — click to post again' : 'Post this highlight to StoryGraph Reading Journal'}">${posted ? 'Posted ✓' : 'Post'}</button>`
            : '';
          return (
            `<div class="sg-qitem">` +
              `<div class="sg-qitem-main">` +
                `<blockquote class="sg-qitem-text">${escHtml(c.text)}</blockquote>` +
                (metaParts.length > 0 ? `<div class="sg-qitem-meta">${escHtml(metaParts.join(' · '))}</div>` : '') +
              `</div>` +
              `<div class="sg-qitem-acts">${copyBtn}${postBtn}</div>` +
            `</div>`
          );
        })
        .join('');
      groupsHtml.push(
        `<div class="sg-qgroup">` +
          `<div class="sg-qgroup-head"><div><strong>${escHtml(g.title)}</strong>${g.author ? ' <span class="sg-muted">by ' + escHtml(g.author) + '</span>' : ''}</div><div class="sg-row">${countBadge}${linkPill}</div></div>` +
          itemsHtml +
        `</div>`
      );
    }

    const moreHtml =
      grouped.filteredCount > visibleCount
        ? `<div class="sg-case-more">` +
            `<span class="sg-muted">Showing ${visibleCount} of ${grouped.filteredCount} highlights</span>` +
            `<div class="sg-row">` +
              `<button type="button" class="sg-btn sg-btn-sm" data-quotes-more="page">Show ${Math.min(pageSize, grouped.filteredCount - visibleCount)} more</button>` +
              `<button type="button" class="sg-btn sg-btn-sm sg-btn-ghost" data-quotes-more="all">Show all (${grouped.filteredCount})</button>` +
            `</div>` +
          `</div>`
        : '';

    return { badgeText, html: groupsHtml.join('') + moreHtml, grouped };
  }

  function formatCompactHmDuration(sec) {
    const s = Math.round(Number(sec) || 0);
    if (s <= 0) return '0m';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    if (m < 60) return `${m}m`;
    return `${Math.floor(m / 60)}h ${m % 60}m`;
  }

  function renderReadingStatsHtml(stats, opts = {}) {
    if (!stats) return '';
    const yearlyGoals = opts.yearlyGoals || {};
    const sgGoalsByYear = opts.storygraphGoals || {};
    const profileUrl = typeof opts.profileUrl === 'string' ? opts.profileUrl : '';
    const fmtDur = typeof opts.formatDuration === 'function' ? opts.formatDuration : formatCompactHmDuration;
    const timeLabel = fmtDur(stats.totalSeconds) || '0m';
    const yearTag = stats.year === 'all' ? 'All Time' : stats.year;

    const yearChips = ['all', ...(stats.availableYears || [])].map((yr) => {
      const label = yr === 'all' ? 'All Time' : yr;
      const active = stats.year === yr;
      return `<button type="button" class="sg-tab${active ? ' sg-tab-active' : ''}" data-stats-year="${escHtml(yr)}" aria-pressed="${active ? 'true' : 'false'}">${escHtml(label)}</button>`;
    });

    const curGoal = stats.year !== 'all' ? Number(yearlyGoals[stats.year]) || 0 : 0;
    const goalProg = stats.year !== 'all' ? computeYearlyGoalProgress(stats.booksRead, curGoal, stats.year, undefined, 'books') : null;
    const sgYearGoals = stats.year !== 'all' ? sgGoalsByYear[stats.year] || null : null;
    const renderGoalBarHtml = (prog, ariaLabel) => {
      const pct = Math.max(0, Math.min(100, Number(prog.pct) || 0));
      const fillCls = 'sg-goal-fill' + (pct >= 100 ? ' sg-goal-done' : pct <= 0 ? ' sg-goal-empty' : '');
      const hasPace = Number.isFinite(prog.expectedPct) && prog.expectedPct > 0 && prog.expectedPct < 100;
      const tip = hasPace ? `${pct}% complete (expected pace today: ${prog.expectedPct}%)` : `${pct}% complete`;
      const paceHtml = hasPace
        ? `<div class="sg-goal-pace" style="left:${prog.expectedPct}%" title="Expected pace today (${prog.expectedPct}%)"></div>`
        : '';
      return (
        `<div class="sg-goal-bar" role="progressbar" aria-label="${escHtml(ariaLabel)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}" title="${escHtml(tip)}">` +
          `<div class="${fillCls}" style="width:${pct}%"></div>${paceHtml}` +
        `</div>`
      );
    };
    const sgRowsHtml = [];
    if (sgYearGoals) {
      const specs = [
        { key: 'books', title: 'Books', unit: 'books' },
        { key: 'pages', title: 'Pages', unit: 'pages' },
        { key: 'hours', title: 'Hours', unit: 'hours' }
      ];
      for (const sp of specs) {
        const g = sgYearGoals[sp.key];
        if (!g || !(Number(g.target) > 0)) continue;
        const p = computeYearlyGoalProgress(g.current, g.target, stats.year, undefined, sp.unit);
        if (!p) continue;
        const curFmt = sp.key === 'hours' ? p.current.toLocaleString(undefined, { maximumFractionDigits: 1 }) : p.current.toLocaleString();
        const tgtFmt = sp.key === 'hours' ? p.goal.toLocaleString(undefined, { maximumFractionDigits: 1 }) : p.goal.toLocaleString();
        const uWord = sp.key === 'hours' ? (p.goal === 1 ? 'hr' : 'hrs') : sp.key === 'pages' ? (p.goal === 1 ? 'page' : 'pages') : p.goal === 1 ? 'book' : 'books';
        sgRowsHtml.push(
          `<div class="sg-goal-row">` +
            `<div class="sg-goal-head"><span><strong>${escHtml(stats.year)} ${sp.title} Goal (StoryGraph):</strong> ${escHtml(curFmt)} / ${escHtml(tgtFmt)} ${uWord} (${p.pct}%)</span><span class="sg-muted">${escHtml(p.paceLabel)}</span></div>` +
            renderGoalBarHtml(p, `${stats.year} ${sp.title} Goal`) +
          `</div>`
        );
      }
    }
    const localGoalHtml = goalProg
      ? `<div class="sg-goal-row">` +
          `<div class="sg-goal-head"><span><strong>${escHtml(stats.year)} Goal:</strong> ${goalProg.booksRead} / ${goalProg.goal} books (${goalProg.pct}%)</span><span class="sg-muted">${escHtml(goalProg.paceLabel)}</span></div>` +
          renderGoalBarHtml(goalProg, `${stats.year} Book Goal`) +
        `</div>`
      : '';
    const goalBtnHtml =
      (stats.year !== 'all'
        ? `<button type="button" class="sg-btn sg-btn-sm" data-stats-sync-goals="1" title="Pull your Books, Pages &amp; Hours Reading Goals from StoryGraph">Sync Goals</button>` +
          `<button type="button" class="sg-btn sg-btn-sm" data-stats-goal="${escHtml(stats.year)}" title="Set or clear local book target for ${escHtml(stats.year)}">${curGoal > 0 ? 'Edit Goal' : 'Set Goal'}</button>`
        : '');
    const activeMonths =
      stats.year !== 'all' && Array.isArray(stats.months)
        ? stats.months.filter((m) => m && ((m.seconds || 0) > 0 || (m.booksFinished || 0) > 0)).sort((a, b) => b.index - a.index)
        : [];
    const scopeSelHtml =
      activeMonths.length > 0
        ? `<select id="sg-wrapup-scope" class="sg-input" style="font-size:0.78em;padding:3px 7px;min-height:0;width:auto" aria-label="Wrap-Up Card Period" title="Choose full year or a specific month for the PNG wrap-up card">` +
            `<option value="year">${escHtml(stats.year)} (Year)</option>` +
            activeMonths
              .map((m) => {
                const mm = String(m.index + 1).padStart(2, '0');
                const mName = MONTH_NAMES[m.index] || m.label;
                return `<option value="${escHtml(`${stats.year}-${mm}`)}">${escHtml(`${mName} ${stats.year}`)}</option>`;
              })
              .join('') +
          `</select>`
        : '';
    const shareBtnHtml = `<button type="button" class="sg-btn sg-btn-sm" data-stats-share-card="1" title="Preview and download a shareable reading wrap-up PNG card">Share Card (.png)</button>`;
    const headActionsHtml = `<div class="sg-row" style="gap:6px">${goalBtnHtml}${scopeSelHtml}${shareBtnHtml}</div>`;
    const sgFootHtml =
      sgRowsHtml.length > 0 && profileUrl
        ? `<div class="sg-goal-foot"><a class="sg-journal-link" href="${escHtml(profileUrl)}" target="_blank" rel="noopener noreferrer">Edit on StoryGraph<span class="sg-ext" aria-hidden="true">↗</span></a></div>`
        : '';
    const goalBarHtml =
      sgRowsHtml.length > 0 || localGoalHtml
        ? `<div class="sg-goal-box">${sgRowsHtml.join('')}${localGoalHtml}${sgFootHtml}</div>`
        : '';

    const timeSub =
      stats.avgPagesPerHour > 0
        ? `${stats.sessionCount} session${stats.sessionCount === 1 ? '' : 's'} · ${stats.avgPagesPerHour} pp/hr`
        : `${stats.sessionCount} session${stats.sessionCount === 1 ? '' : 's'}`;

    const kpiHtml =
      `<div class="sg-stats-grid">` +
        `<div class="sg-stat-card"><div class="sg-stat-val">${stats.booksRead}</div><div class="sg-stat-lbl">Books Finished</div><div class="sg-stat-sub">${stats.avgPages > 0 ? `Avg ${stats.avgPages} pp` : escHtml(yearTag)}</div></div>` +
        `<div class="sg-stat-card"><div class="sg-stat-val">${stats.pagesRead.toLocaleString()}</div><div class="sg-stat-lbl">Pages Read</div><div class="sg-stat-sub">${stats.year === 'all' || stats.year === (stats.availableYears[0] || stats.year) ? 'Incl. current reads' : 'Finished books'}</div></div>` +
        `<div class="sg-stat-card"><div class="sg-stat-val">${escHtml(timeLabel)}</div><div class="sg-stat-lbl">Time Read</div><div class="sg-stat-sub">${escHtml(timeSub)}</div></div>` +
        `<div class="sg-stat-card"><div class="sg-stat-val">${stats.currentStreak}d</div><div class="sg-stat-lbl">Current Streak</div><div class="sg-stat-sub">Best ${stats.bestStreak}d</div></div>` +
      `</div>`;

    const barsHtml = (stats.months || [])
      .map((m) => {
        const pct =
          stats.maxMonthSeconds > 0 && m.seconds > 0
            ? Math.max(8, Math.round((m.seconds / stats.maxMonthSeconds) * 84))
            : m.booksFinished > 0
              ? 10
              : 0;
        const mTime = fmtDur(m.seconds) || '0m';
        const finNote = m.booksFinished > 0 ? ` · ${m.booksFinished} finished` : '';
        const tip = `${m.label}: ${mTime}${finNote}`;
        return (
          `<div class="sg-mbar-col" title="${escHtml(tip)}">` +
            `<div class="sg-mbar-track"><div class="sg-mbar-fill${pct > 0 ? ' sg-mbar-has' : ''}" style="height:${pct}%"></div></div>` +
            `<div class="sg-mbar-lbl">${escHtml(m.label)}</div>` +
          `</div>`
        );
      })
      .join('');

    let heatmapHtml = '';
    if (Array.isArray(stats.heatmapDays) && stats.heatmapDays.length > 0) {
      const days = stats.heatmapDays;
      const firstDow = Number.isInteger(days[0].dow) ? days[0].dow : 0;
      const weekCount = Math.max(1, Math.ceil((firstDow + days.length) / 7));
      const padHtml = firstDow > 0 ? '<div class="sg-hm-pad" aria-hidden="true"></div>'.repeat(firstDow) : '';
      const monthSpans = [];
      let prevMonth = -1;
      let lastLabelCol = -10;
      for (let w = 0; w < weekCount; w++) {
        const wStart = w * 7 - firstDow;
        const wEnd = wStart + 6;
        let labelMonth = -1;
        for (let idx = Math.max(0, wStart); idx <= Math.min(days.length - 1, wEnd); idx++) {
          const m = Number.isInteger(days[idx].month) ? days[idx].month : -1;
          if (m >= 0 && m !== prevMonth && (w === 0 || Number(String(days[idx].date || '').slice(8, 10)) <= 7)) {
            labelMonth = m;
            break;
          }
        }
        if (labelMonth >= 0 && labelMonth !== prevMonth) {
          prevMonth = labelMonth;
          if (w - lastLabelCol >= 3 && w <= weekCount - 2) {
            const mName = (MONTH_NAMES[labelMonth] || '').slice(0, 3);
            if (mName) {
              monthSpans.push(`<span class="sg-hm-month" style="grid-column:${w + 1}">${escHtml(mName)}</span>`);
              lastLabelCol = w;
            }
          }
        }
      }
      const cellsHtml = days
        .map((c) => {
          const tip = `${formatHumanDate(c.date) || c.date}: ${c.seconds > 0 ? fmtDur(c.seconds) : 'No reading'}`;
          return `<div class="sg-hm-cell${c.level > 0 ? ' sg-hm-l' + c.level : ''}" title="${escHtml(tip)}"></div>`;
        })
        .join('');
      const activeDays = typeof stats.heatmapActiveDays === 'number' ? stats.heatmapActiveDays : days.filter((c) => c.seconds > 0).length;
      heatmapHtml =
        `<div class="sg-stats-chart">` +
          `<div class="sg-muted" style="font-size:0.8em;margin-bottom:4px">Daily reading activity (${escHtml(yearTag)})</div>` +
          `<div class="sg-hm-scroll">` +
            `<div class="sg-hm-layout">` +
              `<div aria-hidden="true"></div>` +
              `<div class="sg-hm-months" style="grid-template-columns:repeat(${weekCount},10px)">${monthSpans.join('')}</div>` +
              `<div class="sg-hm-days" aria-hidden="true"><span></span><span>Mon</span><span></span><span>Wed</span><span></span><span>Fri</span><span></span></div>` +
              `<div class="sg-heatmap-grid">${padHtml}${cellsHtml}</div>` +
            `</div>` +
          `</div>` +
          `<div class="sg-hm-foot">` +
            `<span>${activeDays} active day${activeDays === 1 ? '' : 's'} in ${escHtml(yearTag === 'All Time' ? 'the last year' : yearTag)}</span>` +
            `<span class="sg-hm-legend">Less <span class="sg-hm-sw"></span><span class="sg-hm-sw sg-hm-l1"></span><span class="sg-hm-sw sg-hm-l2"></span><span class="sg-hm-sw sg-hm-l3"></span><span class="sg-hm-sw sg-hm-l4"></span> More</span>` +
          `</div>` +
        `</div>`;
    }

    let todHtml = '';
    if (stats.timeOfDayTotal > 0 && stats.timeOfDay) {
      const periods = [
        { key: 'Morning', cls: 'sg-tod-m' },
        { key: 'Afternoon', cls: 'sg-tod-a' },
        { key: 'Evening', cls: 'sg-tod-e' },
        { key: 'Night', cls: 'sg-tod-n' }
      ];
      const segs = [];
      const legend = [];
      for (const p of periods) {
        const sec = stats.timeOfDay[p.key] || 0;
        if (sec <= 0) continue;
        const pct = Math.max(1, Math.round((sec / stats.timeOfDayTotal) * 100));
        segs.push(`<div class="sg-tod-seg ${p.cls}" style="width:${pct}%" title="${p.key}: ${escHtml(fmtDur(sec))} (${pct}%)"></div>`);
        legend.push(`<span class="sg-tod-item"><span class="sg-tod-swatch ${p.cls}"></span>${p.key} ${pct}%</span>`);
      }
      if (segs.length > 0) {
        todHtml =
          `<div class="sg-stats-chart">` +
            `<div class="sg-muted" style="font-size:0.8em">When you read</div>` +
            `<div class="sg-tod-bar" aria-hidden="true">${segs.join('')}</div>` +
            `<div class="sg-tod-legend">${legend.join('')}</div>` +
          `</div>`;
      }
    }

    let dowHtml = '';
    if (stats.maxDowSeconds > 0 && Array.isArray(stats.dayOfWeek) && stats.dayOfWeek.length === 7) {
      const dowCols = stats.dayOfWeek
        .map((d) => {
          const pct = d.seconds > 0 ? Math.max(8, Math.round((d.seconds / stats.maxDowSeconds) * 84)) : 0;
          const dTime = fmtDur(d.seconds) || '0m';
          const sessPart = d.sessions > 0 ? ` · ${d.sessions} session${d.sessions === 1 ? '' : 's'}` : '';
          const tip = `${d.label}: ${dTime}${sessPart}`;
          return (
            `<div class="sg-dow-col" title="${escHtml(tip)}">` +
              `<div class="sg-mbar-track"><div class="sg-mbar-fill${pct > 0 ? ' sg-mbar-has' : ''}" style="height:${pct}%"></div></div>` +
              `<div class="sg-mbar-lbl">${escHtml(d.label)}</div>` +
            `</div>`
          );
        })
        .join('');
      const topDowNote =
        stats.topDow && stats.topDow.seconds > 0
          ? `<span class="sg-muted" style="font-size:0.76em">Top: ${escHtml(stats.topDow.label)} (${escHtml(fmtDur(stats.topDow.seconds))})</span>`
          : '';
      dowHtml =
        `<div class="sg-stats-chart">` +
          `<div class="sg-chart-head"><span class="sg-muted" style="font-size:0.8em">Reading by day of week (${escHtml(yearTag)})</span>${topDowNote}</div>` +
          `<div class="sg-dow-grid">${dowCols}</div>` +
        `</div>`;
    }

    let recordsHtml = '';
    const rec = stats.records || {};
    const recCards = [];
    if (rec.longestSession && rec.longestSession.durationSeconds > 0) {
      const r = rec.longestSession;
      const dLbl = r.date ? formatHumanDate(r.date) || r.date : '';
      const sub = dLbl ? `${r.title} · ${dLbl}` : r.title;
      recCards.push(
        `<div class="sg-rec-card" title="${escHtml(sub)}"><div class="sg-stat-val">${escHtml(fmtDur(r.durationSeconds))}</div><div class="sg-stat-lbl">Longest Sitting</div><div class="sg-rec-sub">${escHtml(sub)}</div></div>`
      );
    }
    if (rec.biggestDay && rec.biggestDay.seconds > 0) {
      const r = rec.biggestDay;
      const dLbl = formatHumanDate(r.date) || r.date;
      recCards.push(
        `<div class="sg-rec-card" title="${escHtml(dLbl)}"><div class="sg-stat-val">${escHtml(fmtDur(r.seconds))}</div><div class="sg-stat-lbl">Biggest Day</div><div class="sg-rec-sub">${escHtml(dLbl)}</div></div>`
      );
    }
    if (rec.thickestBook && rec.thickestBook.pages > 0) {
      const r = rec.thickestBook;
      const thinNote =
        rec.thinnestBook && rec.thinnestBook.title !== r.title
          ? `${r.title} (Thinnest: ${rec.thinnestBook.title}, ${rec.thinnestBook.pages} pp)`
          : r.title;
      recCards.push(
        `<div class="sg-rec-card" title="${escHtml(thinNote)}"><div class="sg-stat-val">${r.pages.toLocaleString()} pp</div><div class="sg-stat-lbl">Thickest Book</div><div class="sg-rec-sub">${escHtml(r.title)}</div></div>`
      );
    }
    if (rec.fastestBook && rec.fastestBook.days > 0) {
      const r = rec.fastestBook;
      const sub = r.pagesPerDay > 0 ? `${r.title} · ${r.pagesPerDay} pp/d` : r.title;
      recCards.push(
        `<div class="sg-rec-card" title="${escHtml(sub)}"><div class="sg-stat-val">${r.days} day${r.days === 1 ? '' : 's'}</div><div class="sg-stat-lbl">Fastest Finish</div><div class="sg-rec-sub">${escHtml(sub)}</div></div>`
      );
    }
    if (recCards.length > 0) {
      recordsHtml =
        `<div class="sg-stats-chart sg-records-box">` +
          `<div class="sg-muted" style="font-size:0.8em;margin-bottom:6px">Personal records (${escHtml(yearTag)})</div>` +
          `<div class="sg-records-grid">${recCards.join('')}</div>` +
        `</div>`;
    }

    return (
      `<div class="sg-stats-head">` +
        `<div class="sg-tabs" role="group" aria-label="Stats timeframe">${yearChips.join('')}</div>` +
        headActionsHtml +
      `</div>` +
      goalBarHtml +
      kpiHtml +
      `<div class="sg-stats-chart">` +
        `<div class="sg-muted" style="font-size:0.8em;margin-bottom:4px">Monthly reading activity (${escHtml(yearTag)})</div>` +
        `<div class="sg-mbar-grid">${barsHtml}</div>` +
      `</div>` +
      heatmapHtml +
      todHtml +
      dowHtml +
      recordsHtml
    );
  }

  const SPINE_PALETTE = [
    { bg: '#7c2d12', accent: '#5a1e0a', text: '#fef3c7', foil: '#f3d078' },
    { bg: '#1e3a5f', accent: '#142843', text: '#f1f5f9', foil: '#e2c275' },
    { bg: '#1e4d3b', accent: '#133528', text: '#ecfdf5', foil: '#e7c97f' },
    { bg: '#581c45', accent: '#3d1130', text: '#fdf2f8', foil: '#eccb82' },
    { bg: '#3f3f46', accent: '#27272a', text: '#f4f4f5', foil: '#d4b46a' },
    { bg: '#8a4b20', accent: '#623313', text: '#fef3c7', foil: '#f6d98e' },
    { bg: '#155e75', accent: '#0e4152', text: '#ecfeff', foil: '#e6ca83' },
    { bg: '#4c1d95', accent: '#35126b', text: '#f5f3ff', foil: '#e8cb86' },
    { bg: '#7f1d1d', accent: '#581212', text: '#fef2f2', foil: '#eccb80' },
    { bg: '#365314', accent: '#23370c', text: '#f7fee7', foil: '#dfc27a' },
    { bg: '#92400e', accent: '#682c07', text: '#fffbeb', foil: '#fde68a' },
    { bg: '#334155', accent: '#1e293b', text: '#f8fafc', foil: '#cbd5e1' }
  ];

  /**
   * Resolve the best known positive integer page count for a book row/mapping.
   */
  function resolveBookPageCount(row) {
    if (!row || typeof row !== 'object') return 0;
    const candidates = [
      row.mapping && row.mapping.pageCount,
      row.mapping && row.mapping.totalPages,
      row.pageCount,
      row.totalPages
    ];
    for (const raw of candidates) {
      const n = toFiniteNumber(raw);
      if (n !== null && n > 0) return Math.round(n);
    }
    return 0;
  }

  /**
   * Compute proportional page-edge thickness (in px) for Shelf, Read Bookcase, and List views.
   * Uses a clamped sqrt curve over [50, 1200] pages; unknown page counts get a subtle neutral baseline.
   */
  function computeBookPageThickness(pageCount) {
    const raw = toFiniteNumber(pageCount);
    const pages = raw !== null && raw > 0 ? Math.round(raw) : 0;
    if (pages <= 0) {
      return { pages: 0, shelfPx: 7, casePx: 4, listPx: 3, isEstimated: true };
    }
    const minP = 50;
    const maxP = 1200;
    const clamped = Math.max(minP, Math.min(maxP, pages));
    const t = (Math.sqrt(clamped) - Math.sqrt(minP)) / (Math.sqrt(maxP) - Math.sqrt(minP));
    const shelfPx = Math.round(5 + t * 15);
    const casePx = Math.round(3 + t * 8);
    const listPx = Math.round(3 + t * 4);
    return { pages, shelfPx, casePx, listPx, isEstimated: false };
  }

  /**
   * Deterministically compute tactile book-spine styling from a book row.
   */
  function computeBookSpineStyle(row) {
    const seedStr = String((row && (row.bookId || row.key || row.sdPath || row.title)) || 'book');
    let h = 2166136261;
    for (let i = 0; i < seedStr.length; i++) {
      h ^= seedStr.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    const swatch = SPINE_PALETTE[h % SPINE_PALETTE.length];
    const totalPages = resolveBookPageCount(row);
    const widthSteps = [28, 30, 32, 34, 36, 38];
    let width = widthSteps[(h >>> 4) % widthSteps.length];
    if (totalPages >= 550) width = 38;
    else if (totalPages >= 400) width = 36;
    else if (totalPages >= 260) width = 32;
    else if (totalPages > 0 && totalPages < 180) width = 28;
    const height = 114 + (((h >>> 8) % 6) * 4);
    const variant = (h >>> 12) % 3;
    return {
      bg: swatch.bg,
      accent: swatch.accent,
      text: swatch.text,
      foil: swatch.foil,
      width,
      height,
      variant
    };
  }

  function pickRandomTbrBook(candidates, opts = {}) {
    const rawBucket = typeof opts.lengthBucket === 'string' ? opts.lengthBucket.trim().toLowerCase() : 'any';
    const bucket = ['any', 'short', 'medium', 'long'].includes(rawBucket) ? rawBucket : 'any';
    const excludeKey = opts.excludeKey !== undefined && opts.excludeKey !== null ? String(opts.excludeKey) : '';
    const rng = typeof opts.rng === 'function' ? opts.rng : Math.random;
    const list = Array.isArray(candidates) ? candidates : [];
    const tbrAll = list.filter((r) => r && (r.isRemote || classifyBookRow(r) === 'to-read'));
    const getPages = (r) => {
      if (!r) return 0;
      if (r.isRemote) {
        const n = toFiniteNumber(r.pages);
        return n !== null && n > 0 ? Math.round(n) : 0;
      }
      return resolveBookPageCount(r);
    };
    const matched = tbrAll.filter((r) => {
      if (bucket === 'any') return true;
      const p = getPages(r);
      if (bucket === 'short') return p > 0 && p < 250;
      if (bucket === 'medium') return p >= 250 && p < 450;
      return p >= 450;
    });
    if (matched.length === 0) {
      return { pick: null, matchedCount: 0, totalTbr: tbrAll.length, bucket };
    }
    let pool = matched;
    if (excludeKey && matched.length >= 2) {
      const filtered = matched.filter((r) => String(r.key || r.sdPath || r.bookId || '') !== excludeKey);
      if (filtered.length > 0) pool = filtered;
    }
    const idx = Math.min(pool.length - 1, Math.max(0, Math.floor(rng() * pool.length)));
    return { pick: pool[idx], matchedCount: matched.length, totalTbr: tbrAll.length, bucket };
  }

  function renderTbrPickerHtml(pickState = {}) {
    const bucket = ['any', 'short', 'medium', 'long'].includes(pickState.bucket) ? pickState.bucket : 'any';
    const matchedCount = Number(pickState.matchedCount) || 0;
    const totalTbr = Number(pickState.totalTbr) || 0;
    const buckets = [
      { id: 'any', label: 'Any' },
      { id: 'short', label: 'Short <250p' },
      { id: 'medium', label: 'Medium' },
      { id: 'long', label: 'Long 450+p' }
    ];
    const pillsHtml = buckets
      .map((b) => {
        const active = b.id === bucket;
        return `<button type="button" class="sg-tab${active ? ' sg-tab-active' : ''}" data-tbr-bucket="${b.id}" aria-pressed="${active ? 'true' : 'false'}">${b.label}</button>`;
      })
      .join('');
    let bodyHtml = '';
    if (pickState.rolling) {
      bodyHtml = `<div class="sg-tbr-rolling" role="status">Rolling… ${escHtml(pickState.rollingTitle || 'Picking your next read')}</div>`;
    } else if (pickState.pick) {
      const p = pickState.pick;
      const title = p.title || (p.mapping && p.mapping.title) || 'Untitled';
      const author = p.author || (p.mapping && p.mapping.author) || '';
      const pages = p.isRemote ? (toFiniteNumber(p.pages) > 0 ? Math.round(Number(p.pages)) : 0) : resolveBookPageCount(p);
      const rawCover = p.isRemote ? p.coverUrl : p.mapping && p.mapping.coverUrl;
      const coverUrl = normalizeCoverUrl(rawCover) || '';
      const spine = computeBookSpineStyle(p);
      const thumbHtml = coverUrl
        ? `<img class="sg-tbr-thumb" src="${escHtml(coverUrl)}" alt="${escHtml(title)}" loading="lazy" />`
        : `<div class="sg-tbr-thumb sg-tbr-thumb-fb" style="background:${escHtml(spine.bg)};color:${escHtml(spine.text)};border-color:${escHtml(spine.accent)}">${escHtml(title.slice(0, 28))}</div>`;
      const actionBtn = !p.isRemote
        ? `<button type="button" class="sg-btn sg-btn-sm sg-btn-primary" data-act="resume-reading" data-key="${escHtml(p.key || p.sdPath || '')}">Start Reading</button>`
        : p.bookId
          ? `<a class="sg-btn sg-btn-sm sg-btn-primary" href="${BASE_URL}/books/${encodeURIComponent(p.bookId)}" target="_blank" rel="noopener noreferrer">View on StoryGraph &#8599;</a>`
          : '';
      bodyHtml =
        `<div class="sg-tbr-card">` +
          thumbHtml +
          `<div style="flex:1;min-width:140px;display:flex;flex-direction:column;gap:4px">` +
            `<strong>${escHtml(title)}</strong>` +
            `<div class="sg-muted" style="font-size:0.84em">${author ? escHtml(author) : 'Unknown author'}${pages > 0 ? ` · ${pages} pp` : ''}</div>` +
            `<div class="sg-row" style="margin-top:4px">` +
              `<button type="button" class="sg-btn sg-btn-sm" data-tbr-act="spin">Spin Again</button>` +
              actionBtn +
            `</div>` +
          `</div>` +
        `</div>`;
    } else {
      bodyHtml =
        `<div class="sg-row" style="justify-content:space-between">` +
          `<span class="sg-muted" style="font-size:0.86em">No To-Read books match this length filter.</span>` +
          (bucket !== 'any' ? `<button type="button" class="sg-btn sg-btn-sm" data-tbr-bucket="any">Show Any</button>` : '') +
        `</div>`;
    }
    return (
      `<div id="sg-tbr-picker" class="sg-tbr-picker">` +
        `<div class="sg-tbr-head">` +
          `<div class="sg-row"><strong>Pick My Next Read</strong><span class="sg-muted" style="font-size:0.82em">${matchedCount} of ${totalTbr} matching</span></div>` +
          `<button type="button" class="sg-btn sg-btn-sm" data-tbr-act="close" aria-label="Close picker">&#215;</button>` +
        `</div>` +
        `<div class="sg-tbr-pills" role="group" aria-label="Filter by book length">${pillsHtml}</div>` +
        bodyHtml +
      `</div>`
    );
  }

  function renderFetchedToReadPanelHtml(toReadBooks, allRows, opts = {}) {
    const list = Array.isArray(toReadBooks) ? toReadBooks : [];
    if (list.length === 0) return '';
    const linkedIds = new Set();
    for (const r of Array.isArray(allRows) ? allRows : []) {
      if (r && r.mapping && r.mapping.bookId) linkedIds.add(String(r.mapping.bookId));
    }
    const unlinked = list.filter((b) => b && b.bookId && !linkedIds.has(String(b.bookId)));
    if (unlinked.length === 0) return '';
    const maxShow = 20;
    const rowsHtml = unlinked
      .slice(0, maxShow)
      .map((b) => {
        const pg = toFiniteNumber(b.pages);
        const pgTxt = pg !== null && pg > 0 ? `<span class="sg-pill sg-pill-muted">${Math.round(pg)} pp</span>` : '';
        return (
          `<div class="sg-tbr-remote-row">` +
            `<div style="min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">` +
              `<a href="${BASE_URL}/books/${encodeURIComponent(b.bookId)}" target="_blank" rel="noopener noreferrer"><strong>${escHtml(b.title || 'Untitled')}</strong></a>` +
              (b.author ? `<span class="sg-muted"> — ${escHtml(b.author)}</span>` : '') +
            `</div>` +
            pgTxt +
          `</div>`
        );
      })
      .join('');
    const extraHtml = unlinked.length > maxShow ? `<div class="sg-muted" style="font-size:0.8em">+${unlinked.length - maxShow} more on StoryGraph</div>` : '';
    const innerHtml =
      `<div class="sg-muted" style="font-size:0.82em">Fetched from your StoryGraph To-Read shelf (${unlinked.length} not yet linked to an SD file). Open any unlinked book's <strong>Link Book</strong> or browse SD Library to match it.</div>` +
      `<div class="sg-tbr-remote-list">${rowsHtml}${extraHtml}</div>` +
      `<div class="sg-row"><button type="button" class="sg-btn sg-btn-sm" data-empty-act="open-sd">Browse SD Library</button></div>`;
    if (opts.collapsible) {
      return (
        `<details class="sg-tbr-remote">` +
          `<summary style="cursor:pointer;font-weight:600;font-size:0.86em">StoryGraph To-Read shelf (${unlinked.length} unlinked on SD)</summary>` +
          innerHtml +
        `</details>`
      );
    }
    return (
      `<div class="sg-tbr-remote">` +
        `<strong style="font-size:0.9em">StoryGraph To-Read shelf (${unlinked.length})</strong>` +
        innerHtml +
      `</div>`
    );
  }

  const WRAPUP_THEMES = {
    emerald: {
      bg1: '#0b1410',
      bg2: '#13221a',
      card: '#17261e',
      border: '#274233',
      pale: '#c6f6d5',
      mid: '#48bb78',
      rich: '#22c55e',
      rgb: [34, 197, 94]
    },
    amber: {
      bg1: '#151009',
      bg2: '#231a0d',
      card: '#281e10',
      border: '#47341a',
      pale: '#fde68a',
      mid: '#fbbf24',
      rich: '#f59e0b',
      rgb: [245, 158, 11]
    },
    ocean: {
      bg1: '#09131a',
      bg2: '#0f202c',
      card: '#142735',
      border: '#224259',
      pale: '#bae6fd',
      mid: '#38bdf8',
      rich: '#0ea5e9',
      rgb: [14, 165, 233]
    },
    sakura: {
      bg1: '#170c13',
      bg2: '#26131f',
      card: '#2d1725',
      border: '#4e2740',
      pale: '#fbcfe8',
      mid: '#f472b6',
      rich: '#ec4899',
      rgb: [236, 72, 153]
    }
  };

  /**
   * Build pure data for a 1080x1350 monthly, yearly, or all-time Shareable Reading Wrap-Up Card.
   */
  function buildWrapUpCardData(stats, rows, historyData, opts = {}) {
    const fmtDur = typeof opts.formatDuration === 'function' ? opts.formatDuration : formatCompactHmDuration;
    const themeName = typeof opts.barTheme === 'string' && WRAPUP_THEMES[opts.barTheme] ? opts.barTheme : 'emerald';
    const theme = WRAPUP_THEMES[themeName];
    const cardStyle = ['gallery', 'eink', 'shelf', 'obsidian'].includes(opts.cardStyle) ? opts.cardStyle : 'gallery';
    const shelfTheme = ['oak', 'walnut', 'slate'].includes(opts.shelfTheme) ? opts.shelfTheme : 'oak';
    const deviceLabel = (typeof opts.deviceLabel === 'string' && opts.deviceLabel.trim()) || 'CrossInk';
    const summarizeTod = (tc) => {
      if (!tc) return null;
      const pairs = [
        ['Morning', 'morning', 'Early Bird'],
        ['Afternoon', 'afternoon', 'Daytime Reader'],
        ['Evening', 'evening', 'Evening Reader'],
        ['Night', 'night', 'Night Owl']
      ];
      const vals = pairs.map(([K, k]) => Math.max(0, Number(tc[K] !== undefined ? tc[K] : tc[k]) || 0));
      const total = vals.reduce((a, b) => a + b, 0);
      if (total <= 0) return null;
      let bestI = 0;
      for (let i = 1; i < vals.length; i++) if (vals[i] > vals[bestI]) bestI = i;
      return { dominant: pairs[bestI][1], persona: pairs[bestI][2], pct: Math.round((vals[bestI] / total) * 100), shares: vals.map((v) => v / total) };
    };
    const generatedDate = opts.todayIso || localIsoDateFromTs(Date.now() / 1000) || '';
    const rowList = Array.isArray(rows) ? rows.filter((r) => r && !r.staged) : [];
    const readRows = rowList.filter((r) => classifyBookRow(r) === 'read');
    const rawMax = opts.maxBooks;
    const maxBooksLimit =
      rawMax === 'all' || rawMax === 0 || rawMax === undefined || rawMax === null
        ? Infinity
        : Math.max(1, Number(rawMax) || 8);

    const toCardBook = (r) => ({
      title: r.title || (r.mapping && r.mapping.title) || (r.sdPath ? extractFilenameMeta(r.sdPath).title : '') || 'Untitled',
      author: r.author || (r.mapping && r.mapping.author) || '',
      pages: resolveBookPageCount(r),
      coverUrl: normalizeCoverUrl(r.mapping && r.mapping.coverUrl) || '',
      finishDate: extractRowFinishDateStr(r) || '',
      spineStyle: computeBookSpineStyle(r)
    });

    const scopeStr = typeof opts.scope === 'string' ? opts.scope.trim() : 'year';
    const monthMatch = /^((?:19|20)\d{2})-(\d{2})$/.exec(scopeStr);

    if (monthMatch) {
      const yearStr = monthMatch[1];
      const monthIdx = Number(monthMatch[2]) - 1;
      const monthName = MONTH_NAMES[monthIdx] || monthMatch[2];
      const periodKey = scopeStr;
      const periodTitle = `${monthName} ${yearStr} Wrap-Up`;

      const matchedBooks = readRows
        .filter((r) => extractRowFinishDateStr(r).startsWith(periodKey))
        .sort((a, b) => extractRowFinishDateStr(b).localeCompare(extractRowFinishDateStr(a)));

      let finishedPages = 0;
      let thickestBook = null;
      const finishedPaths = new Set();
      const finishedFiles = new Set();
      for (const r of matchedBooks) {
        if (r.sdPath) finishedPaths.add(r.sdPath);
        if (r.mapping && r.mapping.sdPath) finishedPaths.add(r.mapping.sdPath);
        const fRef = r.sdPath || (r.mapping && r.mapping.sdPath) || '';
        if (fRef) finishedFiles.add(extractFilenameMeta(fRef).normFilename);
        const pg = resolveBookPageCount(r);
        const title = r.title || (r.mapping && r.mapping.title) || 'Book';
        if (pg > 0) {
          finishedPages += pg;
          if (!thickestBook || pg > thickestBook.pages) thickestBook = { title, pages: pg };
        }
      }

      const monthSessions = [];
      const seenPaths = new Set();
      const seenFiles = new Set();
      const collectSess = (r, sList) => {
        const pg = resolveBookPageCount(r);
        const bTitle = r.title || (r.mapping && r.mapping.title) || (r.sdPath ? extractFilenameMeta(r.sdPath).title : '') || 'Book';
        const rRef = (r && (r.sdPath || (r.mapping && r.mapping.sdPath))) || '';
        const rNorm = rRef ? extractFilenameMeta(rRef).normFilename : '';
        const isFinishedInMonth =
          Boolean(r && r.sdPath && finishedPaths.has(r.sdPath)) ||
          Boolean(r && r.mapping && r.mapping.sdPath && finishedPaths.has(r.mapping.sdPath)) ||
          Boolean(rNorm && finishedFiles.has(rNorm));
        for (const s of sList) {
          if (!s || s.syncStatus === 'skipped') continue;
          if (!String(s.date || '').startsWith(periodKey)) continue;
          monthSessions.push({ s, pages: pg, title: bTitle, isFinishedInMonth });
        }
      };
      for (const r of rowList) {
        collectSess(r, getBookHistorySessions(historyData, r));
        if (r.sdPath) seenPaths.add(r.sdPath);
        if (r.mapping && r.mapping.sdPath) seenPaths.add(r.mapping.sdPath);
        const ref = r.sdPath || (r.mapping && r.mapping.sdPath) || '';
        if (ref) seenFiles.add(extractFilenameMeta(ref).normFilename);
      }
      if (historyData && historyData.books && typeof historyData.books === 'object') {
        for (const [bPath, rec] of Object.entries(historyData.books)) {
          if (!rec || seenPaths.has(bPath)) continue;
          const normFn = extractFilenameMeta(bPath).normFilename;
          if (normFn && seenFiles.has(normFn)) continue;
          seenPaths.add(bPath);
          if (normFn) seenFiles.add(normFn);
          collectSess({ sdPath: bPath }, getBookHistorySessions(historyData, { sdPath: bPath }));
        }
      }

      let totalSeconds = 0;
      let sessionCount = 0;
      let activeSessionPagesEst = 0;
      let speedPagesSum = 0;
      let speedSecSum = 0;
      let longestSession = null;
      const secondsByIso = Object.create(null);
      const activeDaysSet = new Set();
      const todCounts = { Morning: 0, Afternoon: 0, Evening: 0, Night: 0 };

      for (const { s, pages, title, isFinishedInMonth } of monthSessions) {
        const dur = Math.max(0, Number(s.durationSeconds) || 0);
        totalSeconds += dur;
        const todKey = getTimeOfDayPeriodFromTs(s.endTime || s.startTime || s.timestamp);
        if (todKey && Object.prototype.hasOwnProperty.call(todCounts, todKey)) {
          todCounts[todKey] += dur > 0 ? dur : 60;
        }
        if (s.date && (dur > 0 || (s.endPercent !== null && s.endPercent > 0))) {
          activeDaysSet.add(s.date);
        }
        if (s.date && dur > 0) {
          secondsByIso[s.date] = (secondsByIso[s.date] || 0) + dur;
        }
        if (s.recordType === 'reading_session') {
          sessionCount++;
          if (dur > 0 && (!longestSession || dur > longestSession.durationSeconds)) {
            longestSession = { durationSeconds: dur, title, date: s.date || '' };
          }
        } else if (s.recordType === 'legacy_daily_summary') {
          sessionCount += Math.max(1, Number(s.legacySessionCount) || 1);
        }
        if (pages > 0) {
          const sp = toFiniteNumber(s.startPercent);
          const ep = toFiniteNumber(s.endPercent);
          if (sp !== null && ep !== null && ep > sp) {
            const pDelta = ((ep - sp) / 100) * pages;
            if (!isFinishedInMonth) {
              activeSessionPagesEst += pDelta;
            }
            if (dur >= 60) {
              speedPagesSum += pDelta;
              speedSecSum += dur;
            }
          }
        }
      }

      let avgPagesPerHour = 0;
      if (speedSecSum >= 300 && speedPagesSum > 0) {
        const rawRate = Math.round((speedPagesSum / speedSecSum) * 3600);
        if (Number.isFinite(rawRate) && rawRate > 0 && rawRate <= 500) avgPagesPerHour = rawRate;
      }

      let biggestDay = null;
      for (const [iso, sec] of Object.entries(secondsByIso)) {
        if (sec > 0 && (!biggestDay || sec > biggestDay.seconds)) biggestDay = { date: iso, seconds: sec };
      }

      let topRecord = '';
      if (biggestDay) {
        topRecord = `Peak day: ${fmtDur(biggestDay.seconds)} (${formatShortMonthDay(biggestDay.date)})`;
      } else if (longestSession) {
        topRecord = `Longest sitting: ${fmtDur(longestSession.durationSeconds)} · ${longestSession.title}`;
      } else if (thickestBook) {
        topRecord = `Thickest finished: ${thickestBook.title} (${thickestBook.pages} pp)`;
      }

      const daysInMonth =
        monthIdx >= 0 && monthIdx < 12 ? new Date(Date.UTC(Number(yearStr), monthIdx + 1, 0)).getUTCDate() : 30;
      const dailyVals = new Array(daysInMonth).fill(0);
      const dowSeconds = [0, 0, 0, 0, 0, 0, 0];
      for (const [iso, sec] of Object.entries(secondsByIso)) {
        const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
        if (!dm) continue;
        const dayNum = Number(dm[3]);
        if (dayNum >= 1 && dayNum <= daysInMonth) dailyVals[dayNum - 1] += sec;
        const wd = (new Date(Date.UTC(Number(dm[1]), Number(dm[2]) - 1, dayNum)).getUTCDay() + 6) % 7;
        dowSeconds[wd] += sec;
      }
      const activeDays = activeDaysSet.size;
      const pagesRead = finishedPages + Math.round(activeSessionPagesEst);
      const timeLabel = fmtDur(totalSeconds) || '0m';
      const subtitle =
        `${sessionCount} session${sessionCount === 1 ? '' : 's'}` +
        (avgPagesPerHour > 0 ? ` · ${avgPagesPerHour} pp/hr` : '');
      const shownBooks = Number.isFinite(maxBooksLimit) ? matchedBooks.slice(0, maxBooksLimit) : matchedBooks;

      return {
        scope: 'month',
        periodKey,
        periodTitle,
        subtitle,
        booksFinished: matchedBooks.length,
        totalFinishedBooks: matchedBooks.length,
        pagesRead,
        totalSeconds,
        timeLabel,
        fourthKpiLabel: 'Active Days',
        streakLabel: `${activeDays} / ${daysInMonth}d`,
        goalBar:
          daysInMonth > 0 && activeDays > 0
            ? {
                label: `${monthName} reading days: ${activeDays} / ${daysInMonth}`,
                pct: Math.min(100, Math.round((activeDays / daysInMonth) * 100))
              }
            : null,
        topRecord,
        books: shownBooks.map(toCardBook),
        extraBooksCount: Math.max(0, matchedBooks.length - shownBooks.length),
        barTheme: themeName,
        theme,
        cardStyle,
        shelfTheme,
        deviceLabel,
        avgPagesPerBook: matchedBooks.length > 0 && finishedPages > 0 ? Math.round(finishedPages / matchedBooks.length) : 0,
        todSummary: summarizeTod(todCounts),
        cadence: { kind: 'month', values: dailyVals, maxVal: Math.max(0, ...dailyVals) },
        dowSeconds,
        generatedDate
      };
    }

    // Yearly / All-Time branch
    const yr = (stats && stats.year) || 'all';
    const periodKey = yr === 'all' ? 'all-time' : String(yr);
    const periodTitle = yr === 'all' ? 'All-Time Reading Wrap-Up' : `${yr} Reading Wrap-Up`;
    const booksFinished = (stats && stats.booksRead) || 0;
    const pagesRead = (stats && stats.pagesRead) || 0;
    const totalSeconds = (stats && stats.totalSeconds) || 0;
    const timeLabel = fmtDur(totalSeconds) || '0m';
    const curStreak = (stats && stats.currentStreak) || 0;
    const bestStreak = (stats && stats.bestStreak) || 0;
    const streakLabel = bestStreak > 0 ? `${curStreak}d (Best ${bestStreak}d)` : `${curStreak}d`;
    const sessCount = (stats && stats.sessionCount) || 0;
    const avgPph = (stats && stats.avgPagesPerHour) || 0;
    const subtitle = `${sessCount} session${sessCount === 1 ? '' : 's'}${avgPph > 0 ? ` · ${avgPph} pp/hr` : ''}`;

    let goalBar = null;
    if (yr !== 'all') {
      const sgGoalsByYear = opts.storygraphGoals || {};
      const sgY = sgGoalsByYear[yr] || null;
      const sgPick =
        sgY && sgY.books && Number(sgY.books.target) > 0
          ? { title: 'Books', g: sgY.books, unit: 'books' }
          : sgY && sgY.pages && Number(sgY.pages.target) > 0
            ? { title: 'Pages', g: sgY.pages, unit: 'pages' }
            : sgY && sgY.hours && Number(sgY.hours.target) > 0
              ? { title: 'Hours', g: sgY.hours, unit: 'hours' }
              : null;
      if (sgPick) {
        const cur = Number(sgPick.g.current) || 0;
        const tgt = Number(sgPick.g.target) || 0;
        const pct = Math.min(100, Math.round((cur / tgt) * 100));
        const fmtNum = (v) =>
          sgPick.unit === 'hours' ? v.toLocaleString(undefined, { maximumFractionDigits: 1 }) : v.toLocaleString();
        goalBar = { label: `${yr} ${sgPick.title} Goal: ${fmtNum(cur)} / ${fmtNum(tgt)} (${pct}%)`, pct };
      } else {
        const localGoal = Number(opts.yearlyGoals && opts.yearlyGoals[yr]) || 0;
        if (localGoal > 0) {
          const pct = Math.min(100, Math.round((booksFinished / localGoal) * 100));
          goalBar = { label: `${yr} Book Goal: ${booksFinished} / ${localGoal} (${pct}%)`, pct };
        }
      }
    }

    const rec = (stats && stats.records) || {};
    let topRecord = '';
    if (rec.biggestDay) {
      topRecord = `Peak day: ${fmtDur(rec.biggestDay.seconds)} (${formatShortMonthDay(rec.biggestDay.date)})`;
    } else if (rec.longestSession) {
      topRecord = `Longest sitting: ${fmtDur(rec.longestSession.durationSeconds)} · ${rec.longestSession.title}`;
    } else if (rec.thickestBook) {
      topRecord = `Thickest finished: ${rec.thickestBook.title} (${rec.thickestBook.pages} pp)`;
    } else if (rec.fastestBook) {
      topRecord = `Fastest finish: ${rec.fastestBook.title} (${rec.fastestBook.days}d)`;
    }

    const matchedBooks = readRows
      .filter((r) => yr === 'all' || getRowFinishYear(r) === yr)
      .sort((a, b) => extractRowFinishDateStr(b).localeCompare(extractRowFinishDateStr(a)));
    const shownBooks = Number.isFinite(maxBooksLimit) ? matchedBooks.slice(0, maxBooksLimit) : matchedBooks;

    const rawMonths = Array.isArray(stats && stats.months) && stats.months.length === 12 ? stats.months : null;
    const secVals = rawMonths ? rawMonths.map((m) => Math.max(0, Number(m && m.seconds) || 0)) : new Array(12).fill(0);
    const bkVals = rawMonths ? rawMonths.map((m) => Math.max(0, Number(m && m.booksFinished) || 0)) : new Array(12).fill(0);
    const monthlyVals = secVals.some((v) => v > 0) ? secVals : bkVals;
    const dowSeconds = Array.isArray(stats && stats.dayOfWeek) && stats.dayOfWeek.length === 7
      ? stats.dayOfWeek.map((d) => Math.max(0, Number(d && d.seconds) || 0))
      : [0, 0, 0, 0, 0, 0, 0];

    return {
      scope: yr === 'all' ? 'all' : 'year',
      periodKey,
      periodTitle,
      subtitle,
      booksFinished,
      totalFinishedBooks: matchedBooks.length,
      pagesRead,
      totalSeconds,
      timeLabel,
      fourthKpiLabel: 'Reading Streak',
      streakLabel,
      goalBar,
      topRecord,
      books: shownBooks.map(toCardBook),
      extraBooksCount: Math.max(0, matchedBooks.length - shownBooks.length),
      barTheme: themeName,
      theme,
      cardStyle,
      shelfTheme,
      deviceLabel,
      avgPagesPerBook:
        stats && stats.avgPages > 0
          ? stats.avgPages
          : booksFinished > 0 && pagesRead > 0
            ? Math.round(pagesRead / booksFinished)
            : 0,
      todSummary: summarizeTod(stats && stats.timeOfDay),
      cadence: { kind: 'year', values: monthlyVals, maxVal: Math.max(0, ...monthlyVals) },
      dowSeconds,
      generatedDate
    };
  }

  function localIsoDateFromTs(tsSec) {
    const n = toFiniteNumber(tsSec);
    if (n === null || n <= 0) return '';
    const sec = n > 1e12 ? Math.floor(n / 1000) : n;
    const d = new Date(sec * 1000);
    if (Number.isNaN(d.getTime())) return '';
    const parts = formatIsoDateParts(d.getFullYear(), d.getMonth() + 1, d.getDate());
    return parts ? parts.iso : '';
  }

  function parseStoryGraphJournalDate(text) {
    const cleaned = String(text || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) return null;
    const dmy = /\b(\d{1,2})\s+([A-Za-z]+)\.?\s+(\d{4})\b/.exec(cleaned);
    if (dmy) {
      const month = SG_MONTH_MAP[dmy[2].toLowerCase()];
      if (month) {
        const parts = formatIsoDateParts(parseInt(dmy[3], 10), month, parseInt(dmy[1], 10));
        if (parts) return parts.iso;
      }
    }
    return parseStoryGraphDisplayDate(cleaned);
  }

  function extractNodeSpacedText(node) {
    if (!node) return '';
    if (typeof node === 'string') return node;
    if (node.nodeType === 3) return String(node.textContent || '');
    if (Array.isArray(node._textParts) && node._textParts.length > 0) {
      return node._textParts.map((part) => extractNodeSpacedText(part)).join(' ');
    }
    if (node.childNodes && node.childNodes.length > 0) {
      const parts = [];
      for (let i = 0; i < node.childNodes.length; i++) {
        parts.push(extractNodeSpacedText(node.childNodes[i]));
      }
      return parts.join(' ');
    }
    return String(node.textContent || '');
  }

  function parseStoryGraphJournalPage(html) {
    const doc = parseHtmlDocument(html);
    const guards = detectHtmlGuards(doc, html);
    const entries = [];
    const seenBlocks = new Set();

    for (const link of doc.querySelectorAll('a[href*="/journal_entries/"]')) {
      const block =
        link.closest('.mb-3') ||
        link.parentElement?.parentElement?.parentElement?.parentElement ||
        link.parentElement?.parentElement ||
        link.parentElement;
      if (!block || seenBlocks.has(block)) continue;
      seenBlocks.add(block);

      const href = link.getAttribute('href') || '';
      const idMatch = href.match(/\/journal_entries\/([^/?#"]+)\/edit/i);
      const entryId = idMatch ? idMatch[1] : null;

      const text = extractNodeSpacedText(block).replace(/\s+/g, ' ').trim();
      const date = parseStoryGraphJournalDate(text);
      const noDate = !date && (/^no\s+date\b/i.test(text) || /\bno\s+date\s+Edit\b/i.test(text));
      if (!date && !noDate) continue;

      const pctMatch = text.match(/\b(\d{1,3})%/);
      const rawPercent = pctMatch ? Number(pctMatch[1]) : null;
      const pagesMatch = text.match(/\((\d+)\s+pages?\s+out\s+of\s+(\d+)\)/i);
      const pages = pagesMatch ? Number(pagesMatch[1]) : null;
      const totalPages = pagesMatch ? Number(pagesMatch[2]) : null;
      const deltaMatch = text.match(/\b(\d+)\s+pages?\s+read\b/i);
      const pagesDelta = deltaMatch ? Number(deltaMatch[1]) : null;

      let statusKind = null;
      if (
        /\bEdit\s+Started reading\b/i.test(text) ||
        (rawPercent === null && pages === null && /\bStarted reading\b/i.test(text))
      ) {
        statusKind = 'started';
      } else if (
        /\bEdit\s+Finished\b/i.test(text) ||
        (rawPercent === null && /\bFinished\b/i.test(text))
      ) {
        statusKind = 'finished';
      } else if (/\bEdit\s+(Paused|Resumed|Did not finish)\b/i.test(text)) {
        statusKind = 'other-status';
      }
      const isStatus = Boolean(statusKind);
      const percent = rawPercent !== null ? rawPercent : statusKind === 'finished' ? 100 : null;

      let note = '';
      const trixEls = block.querySelectorAll('.trix-content');
      if (trixEls && trixEls.length > 0) {
        const lastTrix = trixEls[trixEls.length - 1];
        note = extractNodeSpacedText(lastTrix).replace(/\s+/g, ' ').trim();
      }

      entries.push({
        entryId,
        date: date || null,
        noDate,
        statusKind,
        isStatus,
        percent,
        pages,
        pagesDelta,
        totalPages,
        note
      });
    }

    return Object.assign({}, guards, { entries });
  }

  function buildJournalEntryUpdateBody({
    csrf,
    date,
    pagesRead,
    pagesReadTotal,
    percentReached,
    note,
    returnTo
  }) {
    const parts = parseIsoDateParts(date);
    const params = new URLSearchParams();
    params.set('_method', 'put');
    params.set('authenticity_token', String(csrf || ''));
    params.set('journal_entry[day]', parts ? String(parts.day) : '');
    params.set('journal_entry[month]', parts ? String(parts.month) : '');
    params.set('journal_entry[year]', parts ? String(parts.year) : '');
    params.set('journal_entry[pages_read]', String(pagesRead ?? 0));
    params.set('journal_entry[pages_read_total]', String(pagesReadTotal ?? 0));
    params.set('journal_entry[percent_reached]', String(percentReached ?? 100));
    params.set('journal_entry[note]', String(note || ''));
    params.set('return_to', String(returnTo || ''));
    return params.toString();
  }

  function buildJournalEntryDeleteBody(csrf) {
    const params = new URLSearchParams();
    params.set('_method', 'delete');
    params.set('authenticity_token', String(csrf || ''));
    return params.toString();
  }

  function planJournalCleanup(entries, opts = {}) {
    const list = Array.isArray(entries) ? entries.filter((e) => e && e.entryId && (e.date || e.noDate)) : [];
    const claimedSet =
      opts && opts.claimedEntryIds instanceof Set
        ? opts.claimedEntryIds
        : new Set(Array.isArray(opts && opts.claimedEntryIds) ? opts.claimedEntryIds : []);
    const hasZeroPctSession = Boolean(opts && opts.hasZeroPctSession);
    const updates = [];
    const deletes = [];
    const toDeleteIds = new Set();

    const markDelete = (entry, reason) => {
      if (!entry || !entry.entryId || toDeleteIds.has(entry.entryId) || claimedSet.has(entry.entryId)) return;
      toDeleteIds.add(entry.entryId);
      deletes.push({
        entryId: entry.entryId,
        date: entry.date,
        percent: entry.percent,
        pages: entry.pages,
        pagesDelta: entry.pagesDelta,
        reason
      });
    };

    const isGenuineFinalSession = (e) => {
      if (!e || e.isStatus) return false;
      if (e.entryId && claimedSet.has(e.entryId)) return true;
      if (e.note && String(e.note).trim().length > 0) return true;
      if (
        e.pagesDelta !== null &&
        e.pagesDelta !== undefined &&
        e.pagesDelta > 0 &&
        e.totalPages &&
        e.pagesDelta < e.totalPages
      ) {
        return true;
      }
      return false;
    };

    // Rule 4 (runs first): Remove duplicate/spurious undated ("No date") Finished / Started reading entries
    const hasDatedFinished = list.some((e) => e.statusKind === 'finished' && Boolean(e.date));
    const hasDatedStarted = list.some((e) => e.statusKind === 'started' && Boolean(e.date));
    let keptUndatedFinished = false;
    let keptUndatedStarted = false;
    for (const e of list) {
      if (!e.noDate || (e.note && String(e.note).trim())) continue;
      if (e.statusKind === 'finished') {
        if (hasDatedFinished || keptUndatedFinished) {
          markDelete(e, 'duplicate undated Finished entry');
        } else {
          keptUndatedFinished = true;
        }
      } else if (e.statusKind === 'started') {
        if (hasDatedStarted || keptUndatedStarted) {
          markDelete(e, 'duplicate undated Started reading entry');
        } else {
          keptUndatedStarted = true;
        }
      }
    }

    // Rule 1: Bogus 0% reset entries (un-ledgered, no note, 0% and 0 pages)
    if (!hasZeroPctSession) {
      for (const e of list) {
        if (!e.date) continue;
        if (
          !e.isStatus &&
          !claimedSet.has(e.entryId) &&
          !e.note &&
          e.percent === 0 &&
          (e.pages === 0 || e.pages === null) &&
          (e.pagesDelta === 0 || e.pagesDelta === null)
        ) {
          markDelete(e, '0% progress entry');
        }
      }
    }

    // Rule 2: 100% progress entries alongside a Finished status entry
    const datedFinishedEntries = list.filter(
      (e) => e.statusKind === 'finished' && !toDeleteIds.has(e.entryId) && Boolean(e.date)
    );
    const finishedEntries =
      datedFinishedEntries.length > 0
        ? datedFinishedEntries
        : list.filter((e) => e.statusKind === 'finished' && !toDeleteIds.has(e.entryId));
    const hundredProgressEntries = list.filter(
      (e) =>
        Boolean(e.date) &&
        !e.isStatus &&
        !toDeleteIds.has(e.entryId) &&
        (e.percent === 100 || (e.totalPages && e.pages === e.totalPages))
    );
    if (finishedEntries.length > 0 && hundredProgressEntries.length > 0) {
      const fin = finishedEntries[finishedEntries.length - 1];
      const genuineHundred = hundredProgressEntries.filter(isGenuineFinalSession);
      const strayHundred = hundredProgressEntries.filter((e) => !isGenuineFinalSession(e));

      if (genuineHundred.length > 0) {
        // Genuine final reading session(s) exist: preserve them and prevent Finished from double-counting pages
        if ((fin.pagesDelta || 0) > 0) {
          const totalPgs =
            fin.totalPages ||
            genuineHundred[genuineHundred.length - 1].totalPages ||
            fin.pages ||
            genuineHundred[genuineHundred.length - 1].pages ||
            0;
          updates.push({
            entryId: fin.entryId,
            date: fin.date,
            pagesRead: 0,
            pagesReadTotal: totalPgs,
            percentReached: 100,
            note: fin.note || '',
            reason: 'clear duplicate page credit on Finished alongside genuine final reading session'
          });
        }
        for (const h of strayHundred) {
          markDelete(h, 'duplicate 100% progress entry alongside Finished');
        }
      } else if (strayHundred.length > 0) {
        const strayWithPages = strayHundred.find((e) => (e.pagesDelta || 0) > 0);
        if ((fin.pagesDelta === 0 || fin.pagesDelta === null) && strayWithPages) {
          const totalPgs =
            fin.totalPages ||
            strayWithPages.totalPages ||
            fin.pages ||
            strayWithPages.pages ||
            strayWithPages.pagesDelta;
          updates.push({
            entryId: fin.entryId,
            date: fin.date,
            pagesRead: strayWithPages.pagesDelta,
            pagesReadTotal: totalPgs,
            percentReached: 100,
            note: fin.note || strayWithPages.note || '',
            reason: 'transfer page credit to Finished entry'
          });
        }
        for (const h of strayHundred) {
          markDelete(h, 'duplicate 100% progress entry alongside Finished');
        }
      }
    }

    // Rule 3: Same-day intermediate progress entry when Finished on that date credits full book pages
    for (const fin of finishedEntries) {
      const fullPages = fin.totalPages || fin.pages || 0;
      if (fullPages > 0 && fin.pagesDelta !== null && fin.pagesDelta >= fullPages) {
        const sameDayIntermediates = list.filter(
          (e) =>
            !e.isStatus &&
            !toDeleteIds.has(e.entryId) &&
            e.date === fin.date &&
            (e.pagesDelta || 0) > 0 &&
            (e.percent === null || e.percent < 100)
        );
        const genuineIntermediates = sameDayIntermediates.filter(
          (e) => claimedSet.has(e.entryId) || Boolean(e.note && String(e.note).trim())
        );
        if (genuineIntermediates.length > 0) {
          const lastGenuine = genuineIntermediates[genuineIntermediates.length - 1];
          const reachedPages = lastGenuine.pages || lastGenuine.pagesDelta || 0;
          const remainingDelta = Math.max(0, fullPages - reachedPages);
          if (fin.pagesDelta !== remainingDelta && !updates.some((u) => u.entryId === fin.entryId)) {
            updates.push({
              entryId: fin.entryId,
              date: fin.date,
              pagesRead: remainingDelta,
              pagesReadTotal: fullPages,
              percentReached: 100,
              note: fin.note || '',
              reason: 'adjust Finished sitting delta to preserve same-day intermediate session'
            });
          }
        }
        for (const e of sameDayIntermediates) {
          if (!claimedSet.has(e.entryId) && !(e.note && String(e.note).trim())) {
            markDelete(e, 'same-day progress already credited in Finished entry');
          }
        }
      }
    }

    // Rule 5: Repair cumulative pages_read deltas on dated progress entries
    const progressEntries = list
      .map((e, idx) => ({ e, idx }))
      .filter(
        ({ e }) =>
          Boolean(e.date) &&
          !e.isStatus &&
          !toDeleteIds.has(e.entryId) &&
          e.pages !== null &&
          e.pages !== undefined &&
          e.pages > 0 &&
          e.pagesDelta !== null &&
          e.pagesDelta !== undefined
      )
      .sort((a, b) => a.e.date.localeCompare(b.e.date) || a.e.pages - b.e.pages || a.idx - b.idx);
    let prevPages = 0;
    for (const { e } of progressEntries) {
      if (e.pages < prevPages) prevPages = 0;
      if (prevPages > 0) {
        const expectedDelta = Math.max(0, e.pages - prevPages);
        if (e.pagesDelta === e.pages && e.pagesDelta > expectedDelta && !updates.some((u) => u.entryId === e.entryId)) {
          updates.push({
            entryId: e.entryId,
            date: e.date,
            pagesRead: expectedDelta,
            pagesReadTotal: e.pages,
            percentReached:
              e.percent !== null && e.percent !== undefined
                ? e.percent
                : e.totalPages > 0
                  ? Math.round((e.pages / e.totalPages) * 100)
                  : 100,
            note: e.note || '',
            reason: 'fix cumulative pages_read delta'
          });
        }
      }
      prevPages = e.pages;
    }

    return { updates, deletes };
  }

  function buildDatedProgressFormBody({
    bookId,
    csrf,
    date,
    progressValue,
    progressType,
    bookNumOfPages,
    lastReachedPages,
    lastReachedPercent,
    note,
    returnTo
  }) {
    const parts = parseIsoDateParts(date);
    const params = new URLSearchParams();
    params.set('authenticity_token', String(csrf || ''));
    params.set('progress_update_date[day]', parts ? String(parts.day) : '');
    params.set('progress_update_date[month]', parts ? String(parts.month) : '');
    params.set('progress_update_date[year]', parts ? String(parts.year) : '');
    params.set('progress_number', String(progressValue ?? 0));
    params.set('progress_type', progressType === 'pages' ? 'pages' : 'percentage');
    params.set('last_reached_pages', String(lastReachedPages ?? 0));
    params.set('book_num_of_pages', String(bookNumOfPages || 0));
    params.set('last_reached_percent', String(lastReachedPercent ?? 0));
    params.set('note', String(note || ''));
    params.set('book_id', String(bookId || ''));
    params.set('return_to', String(returnTo || ''));
    return params.toString();
  }

  function formatLocalClockFromTs(tsSeconds) {
    const n = toFiniteNumber(tsSeconds);
    if (n === null || n <= 0) return '';
    const d = new Date(n * 1000);
    if (!Number.isFinite(d.getTime())) return '';
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }

  function getTimeOfDayPeriodFromTs(tsSeconds) {
    const n = toFiniteNumber(tsSeconds);
    if (n === null || n <= 0) return '';
    const d = new Date(n * 1000);
    if (!Number.isFinite(d.getTime())) return '';
    const h = d.getHours();
    if (h >= 5 && h < 12) return 'Morning';
    if (h >= 12 && h < 17) return 'Afternoon';
    if (h >= 17 && h < 21) return 'Evening';
    return 'Night';
  }

  function formatShortMonthDay(isoDate) {
    const parts = parseIsoDateParts(isoDate);
    if (!parts) return '';
    const shortMonths = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `${shortMonths[parts.month - 1]} ${parts.day}`;
  }

  function formatDurationLabel(sec) {
    const s = Math.round(Number(sec) || 0);
    if (s <= 0) return '';
    if (s < 60) return `${s}s`;
    const m = Math.floor(s / 60);
    const remS = s % 60;
    if (m < 60) return remS > 0 ? `${m}m ${remS}s` : `${m}m`;
    const h = Math.floor(m / 60);
    const remM = m % 60;
    return `${h}h ${remM}m`;
  }

  function formatSessionTimeRangeLabel(session) {
    if (!session) return '';
    const startClock = formatLocalClockFromTs(session.startTime);
    const endClock = formatLocalClockFromTs(session.endTime);
    if (!startClock && !endClock) return '';
    const startIso = session.startDate || (session.startTime ? localIsoDateFromTs(session.startTime) : '');
    const endIso = session.date || (session.endTime ? localIsoDateFromTs(session.endTime) : '');
    if (startClock && endClock) {
      if (startIso && endIso && startIso !== endIso) {
        return `${startClock} (${formatShortMonthDay(startIso)})–${endClock}`;
      }
      if (startClock !== endClock) {
        return `${startClock}–${endClock}`;
      }
    }
    return startClock || endClock;
  }

  function formatQuoteLine(q) {
    const s = String(q || '').trim();
    if (!s) return '';
    return /^[“"]/.test(s) ? `> ${s}` : `> "${s}"`;
  }

  function formatSessionJournalNote(session, includeDurationNotes, deviceLabel) {
    if (!session) return '';
    let header = '';
    if (includeDurationNotes) {
      const label = String(deviceLabel || '').trim() || DEFAULT_DEVICE_LABEL;
      const durStr = formatDurationLabel(session.durationSeconds);
      const rangeStr = formatSessionTimeRangeLabel(session);
      if (rangeStr && durStr) {
        header = `${rangeStr} · ${durStr} read on ${label}`;
      } else if (durStr) {
        header = `${durStr} read on ${label}`;
      } else if (rangeStr) {
        header = `${rangeStr} · read on ${label}`;
      }
    }
    const quotes = Array.isArray(session.quotes)
      ? session.quotes.map(formatQuoteLine).filter(Boolean).join('\n\n')
      : '';
    return [header, quotes].filter(Boolean).join('\n\n');
  }

  function compareSessionRecords(a, b) {
    const aStart = a.startTime ?? a.endTime ?? a.sortTs ?? 0;
    const bStart = b.startTime ?? b.endTime ?? b.sortTs ?? 0;
    const aDate = String(a.date || '');
    const bDate = String(b.date || '');
    if (aStart > 0 && bStart > 0 && aStart !== bStart) {
      return aStart - bStart;
    }
    if (aDate !== bDate) {
      return aDate.localeCompare(bDate);
    }
    const aEnd = a.endTime ?? a.startTime ?? a.sortTs ?? 0;
    const bEnd = b.endTime ?? b.startTime ?? b.sortTs ?? 0;
    if (aEnd !== bEnd) {
      return aEnd - bEnd;
    }
    return String(a.sessionId || '').localeCompare(String(b.sessionId || ''));
  }

  function normalizeSessionRecord(raw, fallbackIdx = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const endTime = toFiniteNumber(raw.endTime ?? raw.end_time);
    const startTime = toFiniteNumber(raw.startTime ?? raw.start_time);
    const sortTs = toFiniteNumber(raw.sortTs ?? raw.ts) ?? endTime ?? startTime ?? null;
    const dateParts = parseIsoDateParts(raw.date);
    const date = (dateParts && dateParts.iso) || localIsoDateFromTs(endTime ?? sortTs ?? startTime);
    if (!date) return null;
    const startDateParts = parseIsoDateParts(raw.startDate);
    const startDate =
      (startDateParts && startDateParts.iso) ||
      (startTime !== null ? localIsoDateFromTs(startTime) || date : date);
    const recordType =
      raw.recordType === 'progress_checkpoint' ||
      raw.recordType === 'legacy_daily_summary' ||
      raw.recordType === 'reading_session'
        ? raw.recordType
        : 'reading_session';
    const durationSeconds = Math.max(0, Math.round(toFiniteNumber(raw.durationSeconds ?? raw.duration_seconds) || 0));
    const startProgressBp = toFiniteNumber(raw.startProgressBp ?? raw.start_progress_bp);
    const endProgressBp = toFiniteNumber(raw.endProgressBp ?? raw.end_progress_bp);
    const progressScale = toFiniteNumber(raw.progressScale ?? raw.progress_scale) || 10000;
    let startPercent = toFiniteNumber(raw.startPercent);
    if (startProgressBp !== null && (startPercent === null || (startPercent === 0 && startProgressBp > 0))) {
      startPercent = computePercentFromBp(startProgressBp, progressScale);
    }
    let endPercent = toFiniteNumber(raw.endPercent);
    if (endProgressBp !== null && (endPercent === null || (endPercent === 0 && endProgressBp > 0))) {
      endPercent = computePercentFromBp(endProgressBp, progressScale);
    }
    const synced = Boolean(raw.syncedToJournal || raw.syncStatus === 'synced');
    const syncStatus =
      raw.syncStatus === 'in_flight' || raw.syncStatus === 'needs_reconciliation' || raw.syncStatus === 'skipped'
        ? raw.syncStatus
        : synced
          ? 'synced'
          : 'pending';
    const sessionId = String(raw.sessionId || raw.id || `sess:${date}:${fallbackIdx}`);
    return {
      sessionId,
      id: sessionId,
      recordType,
      date,
      startDate,
      startTime,
      endTime,
      sortTs,
      durationSeconds,
      startProgressBp,
      endProgressBp,
      progressScale,
      startPercent,
      endPercent,
      legacySessionCount: toFiniteNumber(raw.legacySessionCount ?? raw.sessions) || 0,
      seenIds: Array.isArray(raw.seenIds) ? raw.seenIds.map(String).slice(-40) : [sessionId],
      syncStatus,
      journalEntryId: raw.journalEntryId ? String(raw.journalEntryId) : null,
      syncedToJournal: syncStatus === 'synced',
      quotes: Array.isArray(raw.quotes) ? raw.quotes.map((q) => String(q || '').trim()).filter(Boolean) : [],
      prePostRemoteIds: Array.isArray(raw.prePostRemoteIds) ? raw.prePostRemoteIds.map(String) : null,
      candidateJournalEntryIds: Array.isArray(raw.candidateJournalEntryIds)
        ? raw.candidateJournalEntryIds.map(String)
        : null
    };
  }

  function rebuildDerivedDaysForBook(bookRec) {
    if (!bookRec || typeof bookRec !== 'object') return;
    const sessions = Array.isArray(bookRec.sessions) ? bookRec.sessions : [];
    sessions.sort(compareSessionRecords);
    const days = {};
    for (const s of sessions) {
      if (!s || !s.date) continue;
      if (s.syncStatus === 'skipped') continue;
      if (
        s.recordType !== 'reading_session' &&
        (s.endPercent === null || s.endPercent === undefined || s.endPercent <= 0) &&
        !(s.durationSeconds > 0) &&
        !s.syncedToJournal
      ) {
        continue;
      }
      if (!days[s.date]) {
        days[s.date] = {
          date: s.date,
          startPercent: s.startPercent ?? null,
          endPercent: s.endPercent ?? null,
          durationSeconds: 0,
          sessions: 0,
          syncedToJournal: true,
          seenIds: []
        };
      }
      const d = days[s.date];
      if (s.startPercent !== null && s.startPercent !== undefined) {
        if (d.startPercent === null || s.startPercent < d.startPercent) {
          d.startPercent = s.startPercent;
        }
      }
      if (s.endPercent !== null && s.endPercent !== undefined) {
        if (d.endPercent === null || s.endPercent > d.endPercent) {
          d.endPercent = s.endPercent;
        }
      }
      d.durationSeconds += s.durationSeconds || 0;
      if (s.recordType === 'legacy_daily_summary') {
        d.sessions += Math.max(1, s.legacySessionCount || 1);
      } else if (s.recordType === 'reading_session') {
        d.sessions += 1;
      }
      if (!s.syncedToJournal && s.syncStatus !== 'synced') {
        d.syncedToJournal = false;
      }
      for (const sid of s.seenIds || [s.sessionId]) {
        if (sid && !d.seenIds.includes(sid)) {
          d.seenIds.push(sid);
        }
      }
      if (d.seenIds.length > 40) d.seenIds = d.seenIds.slice(-40);
    }
    bookRec.days = days;
  }

  function cloneHistoryData(historyData) {
    const out = { version: 2, books: {} };
    const srcBooks = historyData && historyData.books && typeof historyData.books === 'object' ? historyData.books : {};
    for (const [sdPath, rec] of Object.entries(srcBooks)) {
      if (!rec || typeof rec !== 'object') continue;
      const sessions = [];
      const bySessionId = new Map();
      const coveredDates = new Map();
      const realSessionSeenIds = new Set();

      if (Array.isArray(rec.sessions)) {
        for (let i = 0; i < rec.sessions.length; i++) {
          const norm = normalizeSessionRecord(rec.sessions[i], i + 1);
          if (!norm) continue;
          if (bySessionId.has(norm.sessionId)) continue;
          bySessionId.set(norm.sessionId, norm);
          sessions.push(norm);
          if (!coveredDates.has(norm.date)) coveredDates.set(norm.date, []);
          coveredDates.get(norm.date).push(norm);
          if (norm.recordType !== 'legacy_daily_summary') {
            realSessionSeenIds.add(norm.sessionId);
            for (const sid of norm.seenIds || []) realSessionSeenIds.add(sid);
          }
        }
      }

      if (rec.days && typeof rec.days === 'object') {
        for (const [dateKey, d] of Object.entries(rec.days)) {
          if (!d || typeof d !== 'object') continue;
          const iso = String(d.date || dateKey);
          if (!iso) continue;
          const existingForDate = coveredDates.get(iso) || [];
          const dEndPct = toFiniteNumber(d.endPercent);
          const dDur = toFiniteNumber(d.durationSeconds) || 0;
          const dSynced = Boolean(d.syncedToJournal);
          if (existingForDate.length > 0) {
            const maxSessPct = existingForDate.reduce(
              (acc, s) => (s.endPercent !== null && (acc === null || s.endPercent > acc) ? s.endPercent : acc),
              null
            );
            if (!dSynced && existingForDate.every((s) => s.syncedToJournal)) {
              for (const s of existingForDate) {
                s.syncedToJournal = false;
                s.syncStatus = 'pending';
                s.journalEntryId = null;
              }
            } else if (dSynced && existingForDate.some((s) => !s.syncedToJournal && s.syncStatus === 'pending')) {
              for (const s of existingForDate) {
                if (s.syncStatus === 'pending') {
                  s.syncedToJournal = true;
                  s.syncStatus = 'synced';
                }
              }
            }
            if (dEndPct !== null && (maxSessPct === null || dEndPct > maxSessPct)) {
              const legId = `legacy:${iso}:${dEndPct}`;
              if (!bySessionId.has(legId)) {
                const leg = normalizeSessionRecord({
                  sessionId: legId,
                  recordType: 'legacy_daily_summary',
                  date: iso,
                  startPercent: toFiniteNumber(d.startPercent),
                  endPercent: dEndPct,
                  durationSeconds: dDur,
                  legacySessionCount: toFiniteNumber(d.sessions) || 1,
                  seenIds: Array.isArray(d.seenIds) ? d.seenIds : [],
                  syncedToJournal: dSynced
                });
                if (leg) {
                  bySessionId.set(leg.sessionId, leg);
                  sessions.push(leg);
                }
              }
            }
            continue;
          }
          if ((dEndPct === null || dEndPct <= 0) && !(dDur > 0) && !dSynced) {
            continue;
          }
          const leg = normalizeSessionRecord({
            sessionId: `legacy:${iso}`,
            recordType: 'legacy_daily_summary',
            date: iso,
            startPercent: toFiniteNumber(d.startPercent),
            endPercent: dEndPct,
            durationSeconds: dDur,
            legacySessionCount: toFiniteNumber(d.sessions) || (dDur > 0 ? 1 : 0),
            seenIds: Array.isArray(d.seenIds) ? d.seenIds : [],
            syncedToJournal: dSynced
          });
          if (leg && !bySessionId.has(leg.sessionId)) {
            bySessionId.set(leg.sessionId, leg);
            sessions.push(leg);
          }
        }
      }

      // Filter out legacy_daily_summary records that have been superseded by real individual sessions covering their seenIds
      const filteredSessions = sessions.filter((s) => {
        if (s.recordType !== 'legacy_daily_summary') return true;
        const nonLegacyIds = (s.seenIds || []).filter((id) => !String(id).startsWith('legacy:'));
        if (nonLegacyIds.length > 0 && nonLegacyIds.every((id) => realSessionSeenIds.has(id))) {
          return false;
        }
        return true;
      });

      const bookRec = { sessions: filteredSessions, days: {} };
      rebuildDerivedDaysForBook(bookRec);
      if (bookRec.sessions.length > 0 || Object.keys(bookRec.days).length > 0) {
        out.books[sdPath] = bookRec;
      }
    }
    return out;
  }

  function upsertHistorySessionRecord(history, sdPath, rawSession) {
    if (!sdPath || !rawSession) return false;
    const norm = normalizeSessionRecord(rawSession);
    if (!norm) return false;
    if (
      norm.recordType !== 'reading_session' &&
      (norm.endPercent === null || norm.endPercent <= 0) &&
      !(norm.durationSeconds > 0) &&
      !norm.syncedToJournal
    ) {
      return false;
    }

    let changed = false;
    if (!history.books[sdPath]) {
      history.books[sdPath] = { sessions: [], days: {} };
      changed = true;
    }
    const bookRec = history.books[sdPath];
    if (!Array.isArray(bookRec.sessions)) {
      bookRec.sessions = [];
      changed = true;
    }

    const existing = bookRec.sessions.find(
      (s) => s.sessionId === norm.sessionId || (norm.sessionId && (s.seenIds || []).includes(norm.sessionId) && s.recordType !== 'legacy_daily_summary')
    );
    if (existing) {
      if (norm.endPercent !== null && (existing.endPercent === null || norm.endPercent > existing.endPercent)) {
        existing.endPercent = norm.endPercent;
        changed = true;
      }
      if (norm.startPercent !== null && existing.startPercent === null) {
        existing.startPercent = norm.startPercent;
        changed = true;
      }
      if (norm.durationSeconds > existing.durationSeconds) {
        existing.durationSeconds = norm.durationSeconds;
        changed = true;
      }
      if (norm.startTime !== null && existing.startTime === null) {
        existing.startTime = norm.startTime;
        existing.startDate = norm.startDate;
        changed = true;
      }
      if (norm.endTime !== null && existing.endTime === null) {
        existing.endTime = norm.endTime;
        changed = true;
      }
      if (changed) rebuildDerivedDaysForBook(bookRec);
      return changed;
    }

    // If a verified reading_session matches a legacy_daily_summary seenId, remove that seenId (and drop the legacy summary once all seenIds are covered)
    if (norm.recordType === 'reading_session') {
      for (let i = bookRec.sessions.length - 1; i >= 0; i--) {
        const s = bookRec.sessions[i];
        if (s.recordType === 'legacy_daily_summary' && Array.isArray(s.seenIds) && s.seenIds.includes(norm.sessionId)) {
          s.seenIds = s.seenIds.filter((id) => id !== norm.sessionId && !String(id).startsWith('legacy:'));
          if (s.seenIds.length === 0) {
            bookRec.sessions.splice(i, 1);
          } else if (s.legacySessionCount > 1) {
            s.legacySessionCount = Math.max(1, s.legacySessionCount - 1);
          }
          changed = true;
        }
      }
    }

    bookRec.sessions.push(norm);
    rebuildDerivedDaysForBook(bookRec);
    return true;
  }

  function mergeEventsIntoHistory(historyData, jsonlText) {
    const history = cloneHistoryData(historyData);
    const srcBookKeys =
      historyData && historyData.books && typeof historyData.books === 'object'
        ? Object.keys(historyData.books)
        : [];
    let changed = srcBookKeys.some((k) => !history.books[k]);

    for (const [bookPath, rec] of Object.entries(history.books)) {
      if (!rec) continue;
      const beforeLen = Array.isArray(rec.sessions) ? rec.sessions.length : 0;
      rec.sessions = (rec.sessions || []).filter(
        (s) =>
          s &&
          (s.recordType === 'reading_session' ||
            s.syncStatus === 'skipped' ||
            (s.endPercent !== null && s.endPercent !== undefined && s.endPercent > 0) ||
            (s.durationSeconds || 0) > 0 ||
            s.syncedToJournal)
      );
      if (rec.sessions.length !== beforeLen) {
        rebuildDerivedDaysForBook(rec);
        changed = true;
      }
      if (rec.sessions.length === 0) {
        delete history.books[bookPath];
        changed = true;
      }
    }

    if (!jsonlText) return { history, changed };

    for (const rawLine of String(jsonlText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;
      const vars = ev.vars && typeof ev.vars === 'object' ? ev.vars : ev;
      const sdPath = vars.book || vars.path || vars.book_path || vars.sdPath;
      if (!sdPath || typeof sdPath !== 'string') continue;

      const startTime = toFiniteNumber(vars.start_time) ?? toFiniteNumber(ev.start_time);
      const endTime = toFiniteNumber(vars.end_time) ?? toFiniteNumber(ev.end_time);
      const evTs = toFiniteNumber(ev.ts);
      const canonicalTs = endTime ?? evTs ?? startTime;
      const date = localIsoDateFromTs(canonicalTs);
      if (!date) continue;
      const startDate = startTime !== null ? localIsoDateFromTs(startTime) || date : date;

      const endPct = computePercentFromVars(vars);
      let startPct = toFiniteNumber(vars.start_percent ?? vars.startPercent);
      const startBp = toFiniteNumber(vars.start_progress_bp);
      const endBp = toFiniteNumber(vars.end_progress_bp);
      const scaleRaw = toFiniteNumber(vars.progress_scale);
      const scale = scaleRaw && scaleRaw > 0 ? scaleRaw : 10000;
      if (startPct === null && startBp !== null) {
        startPct = computePercentFromBp(startBp, scale);
      }
      const dur = Math.max(0, Math.round(toFiniteNumber(vars.duration_seconds) || 0));
      const evId = ev.id ? String(ev.id) : '';
      const isCompact = evId.startsWith('compact-');
      const isSession = (ev.e || ev.event) === 'reader.session';

      if (!isSession && (endPct === null || endPct <= 0) && dur <= 0) continue;
      if (isSession && (endPct === null || endPct < 0) && dur <= 0 && startBp === null && endBp === null) continue;

      const bookRec = history.books[sdPath];
      const existingSessions = bookRec && Array.isArray(bookRec.sessions) ? bookRec.sessions : [];

      if (isCompact) {
        // Compact snapshot: only create/update a record if history has no record on or reaching this snapshot
        const maxPct = existingSessions.reduce(
          (acc, s) => (s.endPercent !== null && (acc === null || s.endPercent > acc) ? s.endPercent : acc),
          null
        );
        if (existingSessions.length > 0 && maxPct !== null && (endPct === null || maxPct >= endPct)) {
          const sameDateSess = existingSessions.filter((s) => s.date === date);
          if (sameDateSess.length === 1 && dur > (sameDateSess[0].durationSeconds || 0)) {
            sameDateSess[0].durationSeconds = dur;
            rebuildDerivedDaysForBook(bookRec);
            changed = true;
          }
          continue;
        }
        const compactId = evId || `compact:${date}:${endPct ?? 0}`;
        if (
          upsertHistorySessionRecord(history, sdPath, {
            sessionId: compactId,
            recordType: dur > 0 ? 'reading_session' : 'progress_checkpoint',
            date,
            startDate,
            startTime,
            endTime,
            sortTs: canonicalTs,
            durationSeconds: dur,
            startProgressBp: startBp,
            endProgressBp: endBp,
            progressScale: scale,
            startPercent: startPct,
            endPercent: endPct
          })
        ) {
          changed = true;
        }
        continue;
      }

      if (!isSession) {
        // Companion reader.exit check: if a reading_session from the same sitting already exists, attach seenId instead of duplicating
        const evPrefix = evId.includes('-') ? evId.split('-')[0] : '';
        const companion = existingSessions.find(
          (s) =>
            s.recordType === 'reading_session' &&
            ((evId && (s.seenIds || []).includes(evId)) ||
              (canonicalTs !== null && (s.endTime === canonicalTs || s.sortTs === canonicalTs) && s.endPercent === endPct) ||
              (evPrefix && String(s.sessionId || '').startsWith(evPrefix + '-') && s.date === date && s.endPercent === endPct))
        );
        if (companion) {
          if (evId && !companion.seenIds.includes(evId)) {
            companion.seenIds.push(evId);
            rebuildDerivedDaysForBook(bookRec);
            changed = true;
          }
          continue;
        }
        const maxPct = existingSessions.reduce(
          (acc, s) => (s.endPercent !== null && (acc === null || s.endPercent > acc) ? s.endPercent : acc),
          null
        );
        if (endPct !== null && maxPct !== null && endPct <= maxPct && dur <= 0) {
          continue;
        }
        const chkId = evId || `chk:${date}:${canonicalTs || 0}:${endPct ?? 0}`;
        if (
          upsertHistorySessionRecord(history, sdPath, {
            sessionId: chkId,
            recordType: 'progress_checkpoint',
            date,
            startDate,
            startTime: null,
            endTime: null,
            sortTs: canonicalTs,
            durationSeconds: dur,
            startProgressBp: startBp,
            endProgressBp: endBp,
            progressScale: scale,
            startPercent: startPct !== null ? startPct : maxPct,
            endPercent: endPct
          })
        ) {
          changed = true;
        }
        continue;
      }

      // Actual reader.session sitting
      const sessId =
        evId ||
        `sess:${startTime ?? canonicalTs ?? date}:${endTime ?? ''}:${dur}:${startBp ?? startPct ?? ''}:${endBp ?? endPct ?? ''}`;
      if (
        upsertHistorySessionRecord(history, sdPath, {
          sessionId: sessId,
          recordType: 'reading_session',
          date,
          startDate,
          startTime,
          endTime,
          sortTs: canonicalTs,
          durationSeconds: dur,
          startProgressBp: startBp,
          endProgressBp: endBp,
          progressScale: scale,
          startPercent: startPct,
          endPercent: endPct ?? 0
        })
      ) {
        changed = true;
      }
    }
    return { history, changed };
  }

  function parseSessionHistoryText(rawText) {
    let cleaned = String(rawText == null ? '' : rawText).replace(/^\uFEFF/, '').trim();
    if (!cleaned) {
      throw new Error('Paste session history JSON/JSONL or select a file first.');
    }
    const fenceMatch = cleaned.match(/^```[a-zA-Z0-9_-]*\r?\n([\s\S]*?)\r?\n```\s*$/);
    if (fenceMatch) {
      cleaned = fenceMatch[1].trim();
    }
    if (!cleaned) {
      throw new Error('Paste session history JSON/JSONL or select a file first.');
    }

    let firstErr = null;
    try {
      const direct = JSON.parse(cleaned);
      if (direct && typeof direct === 'object') {
        return direct;
      }
      firstErr = new Error('Expected JSON object, array, or JSONL lines.');
    } catch (err) {
      firstErr = err;
    }

    const items = [];
    let i = 0;
    const len = cleaned.length;
    while (i < len) {
      while (i < len && /[\s,]/.test(cleaned[i])) i++;
      if (i >= len) break;
      const openCh = cleaned[i];
      if (openCh !== '{' && openCh !== '[') {
        throw new Error('Invalid session history JSON: ' + (firstErr ? firstErr.message : 'unexpected character'));
      }
      const start = i;
      let depth = 0;
      let inString = false;
      let escaped = false;
      while (i < len) {
        const ch = cleaned[i];
        if (inString) {
          if (escaped) {
            escaped = false;
          } else if (ch === '\\') {
            escaped = true;
          } else if (ch === '"') {
            inString = false;
          }
        } else {
          if (ch === '"') {
            inString = true;
          } else if (ch === '{' || ch === '[') {
            depth += 1;
          } else if (ch === '}' || ch === ']') {
            depth -= 1;
            if (depth === 0) {
              i += 1;
              break;
            }
          }
        }
        i += 1;
      }
      if (depth !== 0) {
        throw new Error('Invalid session history JSON: incomplete/truncated object or array.');
      }
      const chunk = cleaned.slice(start, i);
      let parsedChunk;
      try {
        parsedChunk = JSON.parse(chunk);
      } catch (chunkErr) {
        throw new Error('Invalid session history JSON: ' + chunkErr.message);
      }
      if (Array.isArray(parsedChunk)) {
        for (const el of parsedChunk) {
          if (el && typeof el === 'object') items.push(el);
        }
      } else if (parsedChunk && typeof parsedChunk === 'object') {
        items.push(parsedChunk);
      }
    }

    if (items.length === 0) {
      throw new Error('Invalid session history JSON: no JSON objects found.');
    }
    return items.length === 1 ? items[0] : items;
  }

  function importSessionHistoryPayload(historyData, payload, knownRows = []) {
    const history = cloneHistoryData(historyData);
    let changed = false;
    let importedSessions = 0;
    const touchedBooks = new Set();

    const knownPaths = new Set();
    const byHash = new Map();
    const byFile = new Map();
    const byTitle = new Map();
    for (const r of knownRows || []) {
      if (!r || !r.sdPath) continue;
      knownPaths.add(r.sdPath);
      if (r.documentHash) byHash.set(String(r.documentHash).toLowerCase(), r.sdPath);
      const meta = extractFilenameMeta(r.sdPath);
      if (meta.normFilename && !byFile.has(meta.normFilename)) byFile.set(meta.normFilename, r.sdPath);
      const nt = normalizeText(r.title || meta.title);
      if (nt && !byTitle.has(nt)) byTitle.set(nt, r.sdPath);
    }

    if (
      payload &&
      !Array.isArray(payload) &&
      typeof payload === 'object' &&
      payload.books &&
      !Array.isArray(payload.books) &&
      typeof payload.books === 'object'
    ) {
      for (const [sdPath, rec] of Object.entries(payload.books)) {
        if (!rec || typeof rec !== 'object') continue;
        if (Array.isArray(rec.sessions)) {
          for (let idx = 0; idx < rec.sessions.length; idx++) {
            const norm = normalizeSessionRecord(rec.sessions[idx], idx + 1);
            if (!norm) continue;
            if (upsertHistorySessionRecord(history, sdPath, norm)) {
              changed = true;
            }
            importedSessions += 1;
            touchedBooks.add(sdPath);
          }
        } else if (rec.days && typeof rec.days === 'object') {
          for (const [dateKey, d] of Object.entries(rec.days)) {
            const parts = parseIsoDateParts(d?.date || dateKey);
            if (!parts) continue;
            const didUpsert = upsertHistorySessionRecord(history, sdPath, {
              sessionId: `legacy:${parts.iso}`,
              recordType: 'legacy_daily_summary',
              date: parts.iso,
              startPercent: d.startPercent,
              endPercent: d.endPercent,
              durationSeconds: d.durationSeconds,
              legacySessionCount: toFiniteNumber(d.sessions) || 1,
              seenIds: Array.isArray(d.seenIds) ? d.seenIds : [],
              syncedToJournal: Boolean(d.syncedToJournal)
            });
            if (didUpsert) changed = true;
            importedSessions += 1;
            touchedBooks.add(sdPath);
          }
        }
      }
      return { history, importedSessions, importedBooks: touchedBooks.size, changed };
    }

    let rawList = null;
    if (Array.isArray(payload)) {
      rawList = payload;
    } else if (payload && typeof payload === 'object') {
      rawList =
        payload.sessions ||
        payload.reading_sessions ||
        payload.readingSessions ||
        payload.events ||
        payload.history ||
        payload.items ||
        payload.data ||
        (Array.isArray(payload.books) ? payload.books : null);
      if (
        !rawList &&
        (payload.sdPath ||
          payload.book ||
          payload.path ||
          payload.book_path ||
          payload.file_path ||
          payload.filePath ||
          payload.document ||
          payload.documentHash ||
          payload.book_hash ||
          payload.title ||
          payload.vars)
      ) {
        rawList = [payload];
      }
    }
    if (!Array.isArray(rawList)) {
      throw new Error('Expected a sessions array, JSONL lines, { sessions: [...] }, or reading-history.json object.');
    }

    const flatList = [];
    for (const entry of rawList) {
      if (!entry || typeof entry !== 'object') continue;
      const nested = Array.isArray(entry.sessions)
        ? entry.sessions
        : (Array.isArray(entry.reading_sessions)
            ? entry.reading_sessions
            : (Array.isArray(entry.readingSessions) ? entry.readingSessions : null));
      if (nested) {
        const parentBook = {
          sdPath: entry.sdPath || entry.book || entry.path || entry.book_path || entry.file_path || entry.filePath || '',
          document: entry.document || entry.documentHash || entry.book_hash || entry.hash || '',
          title: entry.title || entry.book_title || entry.bookTitle || '',
          author: entry.author || ''
        };
        for (const child of nested) {
          if (!child || typeof child !== 'object') continue;
          const mergedChild = Object.assign({}, child);
          if (!mergedChild.sdPath && !mergedChild.book && !mergedChild.path && !mergedChild.book_path && !mergedChild.file_path && !mergedChild.filePath && parentBook.sdPath) {
            mergedChild.sdPath = parentBook.sdPath;
          }
          if (!mergedChild.document && !mergedChild.documentHash && !mergedChild.book_hash && !mergedChild.hash && parentBook.document) {
            mergedChild.document = parentBook.document;
          }
          if (!mergedChild.title && !mergedChild.book_title && !mergedChild.bookTitle && parentBook.title) {
            mergedChild.title = parentBook.title;
          }
          if (!mergedChild.author && parentBook.author) {
            mergedChild.author = parentBook.author;
          }
          flatList.push(mergedChild);
        }
      } else {
        flatList.push(entry);
      }
    }

    const baseKeyOccurrences = new Map();

    for (let i = 0; i < flatList.length; i++) {
      const rawItem = flatList[i];
      if (!rawItem || typeof rawItem !== 'object') continue;
      let s = rawItem;
      let evType = '';
      if (rawItem.vars && typeof rawItem.vars === 'object') {
        evType = rawItem.e || rawItem.event || '';
        if (evType && evType !== 'reader.session' && evType !== 'reader.exit') continue;
        s = Object.assign({}, rawItem.vars, {
          id: rawItem.id !== undefined ? rawItem.id : rawItem.vars.id,
          ts: rawItem.ts !== undefined ? rawItem.ts : rawItem.vars.ts
        });
      }

      let sdPath = s.sdPath || s.book || s.path || s.book_path || s.file_path || s.filePath || '';
      if (!sdPath || (knownPaths.size > 0 && !knownPaths.has(sdPath))) {
        const hash = String(s.document || s.documentHash || s.book_hash || s.hash || '').toLowerCase();
        let matchedPath = '';
        if (hash && byHash.has(hash)) {
          matchedPath = byHash.get(hash);
        }
        if (!matchedPath) {
          const fileCandidate = sdPath || s.filename || s.file || s.file_name || '';
          if (fileCandidate) {
            const nf = extractFilenameMeta(fileCandidate).normFilename;
            if (nf && byFile.has(nf)) matchedPath = byFile.get(nf);
          }
        }
        if (!matchedPath) {
          const titleCandidate = s.title || s.book_title || s.bookTitle || '';
          if (titleCandidate) {
            const nt = normalizeText(titleCandidate);
            if (nt && byTitle.has(nt)) matchedPath = byTitle.get(nt);
          }
        }
        if (matchedPath) sdPath = matchedPath;
      }
      if (!sdPath) continue;

      const parseTsField = (val) => {
        let num = toFiniteNumber(val);
        if (num !== null) return num > 1e11 ? Math.floor(num / 1000) : num;
        if (typeof val === 'string') {
          const trimmed = val.trim();
          if (trimmed.includes('T') || /\d{2}:\d{2}/.test(trimmed)) {
            const ms = Date.parse(trimmed);
            if (Number.isFinite(ms)) return Math.floor(ms / 1000);
          }
        }
        return null;
      };

      const startTime = parseTsField(s.start_time ?? s.startTime ?? s.started_at ?? s.startedAt);
      const endTime = parseTsField(s.end_time ?? s.endTime ?? s.ended_at ?? s.endedAt);
      const tsRaw =
        s.end_time ??
        s.endTime ??
        s.ended_at ??
        s.endedAt ??
        s.ts ??
        s.timestamp ??
        s.start_time ??
        s.startTime ??
        s.started_at ??
        s.startedAt ??
        s.created_at ??
        s.createdAt;
      let ts = parseTsField(tsRaw);
      let dateParts = parseIsoDateParts(s.date);
      if (!dateParts && typeof tsRaw === 'string' && ts === null) {
        const trimmedTs = tsRaw.trim();
        dateParts = parseIsoDateParts(trimmedTs.slice(0, 10));
        if (!dateParts && trimmedTs) {
          const parsedMs = Date.parse(trimmedTs);
          if (Number.isFinite(parsedMs)) {
            ts = Math.floor(parsedMs / 1000);
          }
        }
      }
      const date = (dateParts && dateParts.iso) || localIsoDateFromTs(endTime ?? ts ?? startTime);
      if (!date) continue;
      const startDate = startTime !== null ? localIsoDateFromTs(startTime) || date : date;

      let endPct = computePercentFromVars(s);
      if (endPct === null) {
        const rawP = toFiniteNumber(
          s.progress ?? s.endPercent ?? s.end_pct ?? s.progress_percent ?? s.progressPercent
        );
        if (rawP !== null) endPct = Math.max(0, Math.min(100, Math.round(rawP)));
      }
      let startPct = toFiniteNumber(s.startPercent ?? s.start_pct ?? s.start_percent);
      const startBp = toFiniteNumber(s.start_progress_bp ?? s.startProgressBp);
      const endBp = toFiniteNumber(s.end_progress_bp ?? s.endProgressBp);
      const scaleRaw = toFiniteNumber(s.progress_scale ?? s.progressScale);
      const scale = scaleRaw && scaleRaw > 0 ? scaleRaw : 10000;
      if (startPct === null && startBp !== null) {
        startPct = computePercentFromBp(startBp, scale);
      }
      const dur = Math.max(
        0,
        Math.round(toFiniteNumber(s.duration_seconds ?? s.durationSeconds ?? s.duration_sec ?? s.duration ?? s.seconds) || 0)
      );
      const isSession = evType ? evType === 'reader.session' : (s.recordType ? s.recordType === 'reading_session' : true);
      const recordType = isSession ? 'reading_session' : 'progress_checkpoint';

      const explicitId = s.sessionId || s.session_id || s.id;
      let sessionId = '';
      if (explicitId) {
        sessionId = String(explicitId);
      } else {
        const baseKey = `imp:${sdPath}|${recordType}|${startTime ?? ts ?? date}|${endTime ?? ''}|${dur}|${startBp ?? startPct ?? ''}|${endBp ?? endPct ?? ''}`;
        const occ = (baseKeyOccurrences.get(baseKey) || 0) + 1;
        baseKeyOccurrences.set(baseKey, occ);
        sessionId = `${baseKey}#${occ}`;
      }

      if (
        upsertHistorySessionRecord(history, sdPath, {
          sessionId,
          recordType,
          date,
          startDate,
          startTime,
          endTime,
          sortTs: endTime ?? ts ?? startTime,
          durationSeconds: dur,
          startProgressBp: startBp,
          endProgressBp: endBp,
          progressScale: scale,
          startPercent: startPct,
          endPercent: endPct ?? 0
        })
      ) {
        changed = true;
      }
      importedSessions += 1;
      touchedBooks.add(sdPath);
    }

    return { history, importedSessions, importedBooks: touchedBooks.size, changed };
  }

  function getBookHistorySessions(historyData, row) {
    if (!historyData || !historyData.books || !row) return [];
    const targetPaths = new Set();
    if (row.sdPath) targetPaths.add(row.sdPath);
    if (row.mapping && row.mapping.sdPath) targetPaths.add(row.mapping.sdPath);
    const refPath = row.sdPath || (row.mapping && row.mapping.sdPath) || '';
    const targetNormFile = refPath ? extractFilenameMeta(refPath).normFilename : '';

    const bySessionId = new Map();
    for (const [bookPath, rec] of Object.entries(historyData.books)) {
      if (!rec || typeof rec !== 'object') continue;
      const matchesPath = targetPaths.has(bookPath);
      const matchesFile = Boolean(targetNormFile) && extractFilenameMeta(bookPath).normFilename === targetNormFile;
      if (!matchesPath && !matchesFile) continue;

      if (Array.isArray(rec.sessions) && rec.sessions.length > 0) {
        for (let i = 0; i < rec.sessions.length; i++) {
          const norm = normalizeSessionRecord(rec.sessions[i], i + 1);
          if (!norm) continue;
          if (!bySessionId.has(norm.sessionId)) {
            bySessionId.set(norm.sessionId, norm);
          }
        }
      } else if (rec.days && typeof rec.days === 'object') {
        for (const [dateKey, d] of Object.entries(rec.days)) {
          if (!d) continue;
          const iso = String(d.date || dateKey);
          if (!iso) continue;
          const leg = normalizeSessionRecord({
            sessionId: `legacy:${iso}`,
            recordType: 'legacy_daily_summary',
            date: iso,
            startPercent: d.startPercent,
            endPercent: d.endPercent,
            durationSeconds: d.durationSeconds,
            legacySessionCount: d.sessions,
            seenIds: d.seenIds,
            syncedToJournal: d.syncedToJournal
          });
          if (leg && !bySessionId.has(leg.sessionId)) {
            bySessionId.set(leg.sessionId, leg);
          }
        }
      }
    }

    const realSeenIds = new Set();
    for (const s of bySessionId.values()) {
      if (s.recordType !== 'legacy_daily_summary') {
        realSeenIds.add(s.sessionId);
        for (const sid of s.seenIds || []) realSeenIds.add(sid);
      }
    }

    const sorted = Array.from(bySessionId.values())
      .filter((s) => {
        if (!s || !s.date) return false;
        if (s.recordType === 'legacy_daily_summary') {
          const nonLeg = (s.seenIds || []).filter((id) => !String(id).startsWith('legacy:'));
          if (nonLeg.length > 0 && nonLeg.every((id) => realSeenIds.has(id))) return false;
        }
        return (
          s.recordType === 'reading_session' ||
          s.syncStatus === 'skipped' ||
          (s.endPercent !== null && s.endPercent > 0) ||
          (s.durationSeconds || 0) > 0 ||
          s.syncedToJournal
        );
      })
      .sort(compareSessionRecords);

    let sessionNum = 0;
    let runningPrevPct = null;
    for (const s of sorted) {
      if (s.syncStatus === 'skipped') {
        s.sessionNumber = null;
        continue;
      }
      if (s.recordType === 'reading_session') {
        sessionNum += 1;
        s.sessionNumber = sessionNum;
      } else {
        s.sessionNumber = null;
      }
      if (s.startPercent === null && runningPrevPct !== null) {
        s.startPercent = runningPrevPct;
      }
      if (s.endPercent !== null && s.endPercent !== undefined) {
        runningPrevPct = s.endPercent;
      }
    }
    return sorted;
  }

  function getBookHistoryDays(historyData, row) {
    const sessions = getBookHistorySessions(historyData, row);
    const mergedByDate = new Map();
    for (const s of sessions) {
      if (!s || !s.date || s.syncStatus === 'skipped') continue;
      const iso = s.date;
      if (!mergedByDate.has(iso)) {
        mergedByDate.set(iso, {
          date: iso,
          startPercent: s.startPercent ?? null,
          endPercent: s.endPercent ?? null,
          durationSeconds: 0,
          sessions: 0,
          syncedToJournal: true,
          seenIds: []
        });
      }
      const d = mergedByDate.get(iso);
      if (s.startPercent !== null && s.startPercent !== undefined) {
        if (d.startPercent === null || s.startPercent < d.startPercent) {
          d.startPercent = s.startPercent;
        }
      }
      if (s.endPercent !== null && s.endPercent !== undefined) {
        if (d.endPercent === null || s.endPercent > d.endPercent) {
          d.endPercent = s.endPercent;
        }
      }
      d.durationSeconds += s.durationSeconds || 0;
      if (s.recordType === 'legacy_daily_summary') {
        d.sessions += Math.max(1, s.legacySessionCount || 1);
      } else if (s.recordType === 'reading_session') {
        d.sessions += 1;
      }
      if (!s.syncedToJournal && s.syncStatus !== 'synced') {
        d.syncedToJournal = false;
      }
      for (const sid of s.seenIds || [s.sessionId]) {
        if (sid && !d.seenIds.includes(sid)) d.seenIds.push(sid);
      }
    }
    return Array.from(mergedByDate.values()).sort((a, b) => String(a.date).localeCompare(String(b.date)));
  }

  function getBookDisplayHistorySessions(historyData, row) {
    if (!row) return [];
    const realSessions = getBookHistorySessions(historyData, row);
    const startParts = parseIsoDateParts(row.startDate);
    const startIso = startParts ? startParts.iso : '';
    const endParts = parseIsoDateParts(row.lastDate);
    let endIso = endParts ? endParts.iso : '';
    if (!endIso && row.lastReadTs) {
      endIso = localIsoDateFromTs(row.lastReadTs);
    }
    if (!endIso) endIso = startIso;

    const ignoreExitOnlyReal =
      realSessions.length > 0 &&
      realSessions.every((s) => s.recordType !== 'reading_session' && !(s.durationSeconds > 0)) &&
      ((row.durationSeconds || 0) > 0 ||
        (row.sessions || 0) > 0 ||
        ((row.devicePercent === 100 || (row.mapping && row.mapping.status === 'read')) &&
          Boolean(endIso) &&
          endIso < realSessions[0].date));

    if (realSessions.length > 0 && !ignoreExitOnlyReal) {
      const out = realSessions.slice();
      const firstDate = out[0].startDate || out[0].date;
      if (startIso && firstDate && startIso < firstDate) {
        out.unshift({
          sessionId: `milestone:start:${startIso}`,
          date: startIso,
          isStartMilestone: true,
          synthetic: true,
          syncedToJournal: Boolean(
            row.mapping && (row.mapping.lastSyncedStartDate === startIso || row.mapping.status === 'read')
          )
        });
      }
      return out;
    }

    if (!startIso && !endIso) return [];
    const pct = toFiniteNumber(row.devicePercent);
    const dur = toFiniteNumber(row.durationSeconds) || 0;
    const pgs = toFiniteNumber(row.pagesTurned) || 0;
    const sess = toFiniteNumber(row.sessions) || 0;
    if ((pct === null || pct <= 0) && dur <= 0 && pgs <= 0) return [];

    const out = [];
    if (startIso && endIso && startIso < endIso) {
      out.push({
        sessionId: `milestone:start:${startIso}`,
        date: startIso,
        isStartMilestone: true,
        synthetic: true,
        syncedToJournal: Boolean(
          row.mapping && (row.mapping.lastSyncedStartDate === startIso || row.mapping.status === 'read')
        )
      });
    }
    out.push({
      sessionId: `milestone:summary:${endIso || startIso}`,
      date: endIso || startIso,
      startPercent: null,
      endPercent: pct,
      durationSeconds: dur,
      pagesTurned: pgs,
      sessions: sess,
      synthetic: true,
      isSummary: Boolean(startIso && endIso && startIso < endIso),
      syncedToJournal: Boolean(
        row.mapping &&
          (row.mapping.status === 'read' ||
            (pct !== null && row.mapping.lastSyncedPercent === pct))
      )
    });
    return out;
  }

  function getBookDisplayHistoryDays(historyData, row) {
    return getBookDisplayHistorySessions(historyData, row);
  }

  function getUnsyncedJournalSessions(historyData, row) {
    return getBookHistorySessions(historyData, row).filter(
      (s) =>
        !s.syncedToJournal &&
        s.syncStatus !== 'synced' &&
        s.syncStatus !== 'needs_reconciliation' &&
        s.syncStatus !== 'skipped' &&
        (s.recordType === 'reading_session' || (s.endPercent !== null && s.endPercent > 0))
    );
  }

  function getUnsyncedJournalDays(historyData, row) {
    return getUnsyncedJournalSessions(historyData, row);
  }

  function updateHistorySessionLedger(historyData, row, sessionId, patch) {
    if (!historyData || !historyData.books || !row || !sessionId || !patch) return false;
    const targetPaths = new Set();
    if (row.sdPath) targetPaths.add(row.sdPath);
    if (row.mapping && row.mapping.sdPath) targetPaths.add(row.mapping.sdPath);
    const refPath = row.sdPath || (row.mapping && row.mapping.sdPath) || '';
    const targetNormFile = refPath ? extractFilenameMeta(refPath).normFilename : '';
    let changed = false;
    for (const [bookPath, rec] of Object.entries(historyData.books)) {
      if (!rec || typeof rec !== 'object') continue;
      const matchesPath = targetPaths.has(bookPath);
      const matchesFile = Boolean(targetNormFile) && extractFilenameMeta(bookPath).normFilename === targetNormFile;
      if (!matchesPath && !matchesFile) continue;
      if (Array.isArray(rec.sessions)) {
        for (const s of rec.sessions) {
          if (s && s.sessionId === sessionId) {
            Object.assign(s, patch);
            if (patch.syncStatus === 'synced') s.syncedToJournal = true;
            else if (patch.syncStatus && patch.syncStatus !== 'synced') s.syncedToJournal = false;
            else if (patch.syncedToJournal !== undefined) s.syncStatus = patch.syncedToJournal ? 'synced' : 'pending';
            changed = true;
          }
        }
      }
      if (changed) rebuildDerivedDaysForBook(rec);
    }
    return changed;
  }

  function markHistoryDaySynced(historyData, row, dateOrSessionId, journalEntryId = null) {
    if (!historyData || !historyData.books || !row || !dateOrSessionId) return false;
    const byId = updateHistorySessionLedger(historyData, row, dateOrSessionId, {
      syncStatus: 'synced',
      syncedToJournal: true,
      journalEntryId: journalEntryId || null,
      prePostRemoteIds: null,
      candidateJournalEntryIds: null
    });
    if (byId) return true;

    const targetPaths = new Set();
    if (row.sdPath) targetPaths.add(row.sdPath);
    if (row.mapping && row.mapping.sdPath) targetPaths.add(row.mapping.sdPath);
    const refPath = row.sdPath || (row.mapping && row.mapping.sdPath) || '';
    const targetNormFile = refPath ? extractFilenameMeta(refPath).normFilename : '';
    let changed = false;
    for (const [bookPath, rec] of Object.entries(historyData.books)) {
      if (!rec || typeof rec !== 'object') continue;
      const matchesPath = targetPaths.has(bookPath);
      const matchesFile = Boolean(targetNormFile) && extractFilenameMeta(bookPath).normFilename === targetNormFile;
      if (!matchesPath && !matchesFile) continue;
      if (Array.isArray(rec.sessions)) {
        for (const s of rec.sessions) {
          if (s && s.date === dateOrSessionId && !s.syncedToJournal && s.syncStatus !== 'skipped') {
            s.syncedToJournal = true;
            s.syncStatus = 'synced';
            changed = true;
          }
        }
      }
      if (rec.days && rec.days[dateOrSessionId] && !rec.days[dateOrSessionId].syncedToJournal) {
        rec.days[dateOrSessionId].syncedToJournal = true;
        changed = true;
      }
      if (changed) rebuildDerivedDaysForBook(rec);
    }
    return changed;
  }

  // After switching StoryGraph editions, every non-skipped session must be re-posted to the new edition's journal.
  function requeueHistoryForEditionSwitch(historyData, row) {
    if (!historyData || !historyData.books || !row) return 0;
    const targetPaths = new Set();
    if (row.sdPath) targetPaths.add(row.sdPath);
    if (row.mapping && row.mapping.sdPath) targetPaths.add(row.mapping.sdPath);
    const refPath = row.sdPath || (row.mapping && row.mapping.sdPath) || '';
    const targetNormFile = refPath ? extractFilenameMeta(refPath).normFilename : '';
    let count = 0;
    for (const [bookPath, rec] of Object.entries(historyData.books)) {
      if (!rec || typeof rec !== 'object' || !Array.isArray(rec.sessions)) continue;
      const matches =
        targetPaths.has(bookPath) ||
        (Boolean(targetNormFile) && extractFilenameMeta(bookPath).normFilename === targetNormFile);
      if (!matches) continue;
      let touched = false;
      for (const s of rec.sessions) {
        if (!s || s.syncStatus === 'skipped') continue;
        s.syncStatus = 'pending';
        s.syncedToJournal = false;
        s.journalEntryId = null;
        s.prePostRemoteIds = null;
        s.candidateJournalEntryIds = null;
        touched = true;
        count++;
      }
      if (touched) rebuildDerivedDaysForBook(rec);
    }
    return count;
  }

  function collectClaimedJournalEntryIds(historyData) {
    const claimed = new Set();
    if (!historyData || !historyData.books || typeof historyData.books !== 'object') return claimed;
    for (const rec of Object.values(historyData.books)) {
      if (!rec || !Array.isArray(rec.sessions)) continue;
      for (const s of rec.sessions) {
        if (s && s.journalEntryId) {
          claimed.add(String(s.journalEntryId));
        }
      }
    }
    return claimed;
  }

  function isJournalDayAlreadyOnStoryGraph(journalEntries, dateIso, targetVal, usePages) {
    return (journalEntries || []).some((e) => {
      if (!e || e.date !== dateIso) return false;
      if (e.statusKind === 'finished') return true;
      if (e.isStatus) return false;
      if (usePages && e.pages !== null && e.pages !== undefined) {
        return e.pages >= targetVal;
      }
      if (!usePages && e.percent !== null && e.percent !== undefined) {
        return e.percent >= targetVal;
      }
      return false;
    });
  }

  function getSdFolderStatusHint(sdPath) {
    const p = String(sdPath || '');
    if (/^\/read\//i.test(p)) return 'read';
    if (/^\/paused\//i.test(p)) return 'paused';
    if (/^\/(dnf|did[-_\s]?not[-_\s]?finish)\//i.test(p)) return 'did-not-finish';
    if (/^\/(to[-_\s]?read|to[-_\s]?be[-_\s]?read|tbr)\//i.test(p)) return 'to-read';
    return null;
  }

  function isReadFolderPath(sdPath) {
    return getSdFolderStatusHint(sdPath) === 'read';
  }

  function parseMyClippings(text) {
    const cleaned = String(text == null ? '' : text).replace(/^\uFEFF/, '');
    if (!cleaned.trim()) return [];
    const blocks = cleaned.split(/^\s*={5,}\s*$/m);
    const out = [];
    const seenKeys = new Set();

    for (const rawBlock of blocks) {
      const lines = rawBlock.split(/\r?\n/);
      while (lines.length > 0 && !lines[0].trim()) lines.shift();
      while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop();
      if (lines.length < 3) continue;

      const headerLine = lines[0].trim();
      const metaLine = lines[1].trim();
      if (!headerLine || !metaLine.startsWith('-')) continue;

      const bodyText = lines.slice(2).join('\n').trim();
      if (!bodyText) continue;

      const type = /\bbookmark\b/i.test(metaLine)
        ? 'bookmark'
        : /\bnote\b/i.test(metaLine)
          ? 'note'
          : 'highlight';
      if (type === 'bookmark') continue;

      let title = headerLine;
      let author = '';
      const headerMatch = headerLine.match(/^(.*?)\s*\(([^()]+)\)\s*$/);
      if (headerMatch && headerMatch[1].trim()) {
        title = headerMatch[1].trim();
        author = headerMatch[2].trim();
      }
      const normTitle = normalizeText(title);
      if (!normTitle) continue;

      const pageMatch = metaLine.match(/\bPage\s+(\d+)/i);
      const page = pageMatch ? Number(pageMatch[1]) : null;
      const date = parseStoryGraphDisplayDate(metaLine);
      let chapter = '';
      for (const seg of metaLine.replace(/^-\s*/, '').split('|')) {
        const s = seg.trim();
        if (!s || /^(Your\s+(Highlight|Note|Bookmark)|Page\s+|Location\s+|Loc\.\s+|Added\s+on\b)/i.test(s)) {
          continue;
        }
        chapter = s;
        break;
      }

      const normBody = normalizeText(bodyText);
      const dedupeKey = `${normTitle}|${normBody}`;
      if (seenKeys.has(dedupeKey)) continue;

      let h = 0x811c9dc5;
      const sig = `${normTitle}|${date || ''}|${page ?? ''}|${bodyText.slice(0, 120)}`;
      for (let k = 0; k < sig.length; k++) {
        h ^= sig.charCodeAt(k);
        h = Math.imul(h, 0x01000193);
      }
      const clipId = 'c-' + (h >>> 0).toString(16).padStart(8, '0');
      const item = { clipId, title, author, normTitle, type, page, chapter, date, text: bodyText };

      if (out.length > 0) {
        const prev = out[out.length - 1];
        if (prev.normTitle === normTitle && prev.date === date && prev.page === page) {
          if (bodyText.startsWith(prev.text) && bodyText.length > prev.text.length) {
            out[out.length - 1] = item;
            seenKeys.add(dedupeKey);
            continue;
          }
          if (prev.text.startsWith(bodyText)) {
            seenKeys.add(dedupeKey);
            continue;
          }
        }
      }

      seenKeys.add(dedupeKey);
      out.push(item);
    }
    return out;
  }

  function matchClippingsForBook(clippings, row) {
    if (!Array.isArray(clippings) || clippings.length === 0 || !row) return [];
    const candidates = [];
    const pushNorm = (raw) => {
      const nt = normalizeText(raw);
      if (nt && !candidates.includes(nt)) candidates.push(nt);
    };
    pushNorm(row.title);
    if (row.mapping && row.mapping.title) pushNorm(row.mapping.title);
    if (row.sdPath) pushNorm(extractFilenameMeta(row.sdPath).title);
    if (candidates.length === 0) return [];

    return clippings.filter((c) => {
      if (!c || !c.normTitle) return false;
      return candidates.some(
        (t) =>
          c.normTitle === t ||
          (Math.min(c.normTitle.length, t.length) >= 4 && (c.normTitle.startsWith(t) || t.startsWith(c.normTitle)))
      );
    });
  }

  function computePercentFromVars(vars) {
    if (!vars || typeof vars !== 'object') return null;
    const endPct = toFiniteNumber(vars.end_percent);
    if (endPct !== null) {
      return Math.max(0, Math.min(100, Math.round(endPct)));
    }
    const endBp = toFiniteNumber(vars.end_progress_bp);
    if (endBp !== null) {
      return computePercentFromBp(endBp, vars.progress_scale);
    }
    const pct = toFiniteNumber(vars.percent);
    if (pct !== null) {
      return Math.max(0, Math.min(100, Math.round(pct)));
    }
    return null;
  }

  function computeBookJournalWatermark(historyData, row) {
    const sessions = getBookHistorySessions(historyData, row);
    const tokens = sessions.map(
      (s) =>
        `${s.sessionId || ''}:${s.recordType || ''}:${s.syncStatus || (s.syncedToJournal ? 'synced' : 'pending')}:${s.journalEntryId || ''}:${s.endPercent ?? ''}:${s.durationSeconds || 0}:${(s.quotes && s.quotes.length) || 0}`
    );
    return `v1|${sessions.length}|${tokens.join(';')}`;
  }

  function invalidateBookCleanupCache(mapping) {
    if (!mapping || typeof mapping !== 'object') return false;
    let changed = false;
    for (const k of [
      'lastJournalCleanedAt',
      'lastJournalCleanedBookId',
      'lastJournalCleanedSessionCount',
      'lastJournalCleanedWatermark'
    ]) {
      if (Object.prototype.hasOwnProperty.call(mapping, k)) {
        delete mapping[k];
        changed = true;
      }
    }
    return changed;
  }

  function stampBookCleanupVerified(mapping, historyData, row, timestampIso) {
    if (!mapping || typeof mapping !== 'object') return false;
    const sessions = getBookHistorySessions(historyData, row);
    mapping.lastJournalCleanedAt = timestampIso || new Date().toISOString();
    mapping.lastJournalCleanedBookId = mapping.bookId || '';
    mapping.lastJournalCleanedSessionCount = sessions.length;
    mapping.lastJournalCleanedWatermark = computeBookJournalWatermark(historyData, row);
    return true;
  }

  function shouldSkipJournalCleanup(row, historyData) {
    const mapping = row && row.mapping;
    if (!mapping || !mapping.bookId) return false;
    if (mapping.status !== 'read') return false;
    if (!mapping.lastJournalCleanedAt) return false;
    if (mapping.lastJournalCleanedBookId !== mapping.bookId) return false;
    const sessions = getBookHistorySessions(historyData, row);
    const hasActiveSyncState = sessions.some(
      (s) =>
        s &&
        (s.syncStatus === 'pending' ||
          s.syncStatus === 'in_flight' ||
          s.syncStatus === 'needs_reconciliation' ||
          (!s.syncedToJournal && s.syncStatus !== 'synced' && s.syncStatus !== 'skipped'))
    );
    if (hasActiveSyncState) return false;
    return mapping.lastJournalCleanedWatermark === computeBookJournalWatermark(historyData, row);
  }

  function reduceEventsJsonl(jsonlText) {
    const byBook = new Map();
    if (!jsonlText) return byBook;

    for (const rawLine of String(jsonlText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      let ev;
      try {
        ev = JSON.parse(line);
      } catch (_) {
        continue;
      }
      if (!ev || typeof ev !== 'object') continue;

      const vars = ev.vars && typeof ev.vars === 'object' ? ev.vars : ev;
      const sdPath = vars.book || vars.path || vars.book_path || vars.sdPath;
      if (!sdPath || typeof sdPath !== 'string') continue;

      const rawPercent = computePercentFromVars(vars);
      const endPct = toFiniteNumber(vars.end_percent);
      const inReadFolder = isReadFolderPath(sdPath);
      const isReadZeroReset = inReadFolder && (rawPercent === null || rawPercent === 0);
      const meta = extractFilenameMeta(sdPath);
      let prev = byBook.get(sdPath);
      if (!prev) {
        const docHash = vars.document ? String(vars.document) : '';
        for (const [oldKey, existing] of byBook.entries()) {
          if (
            (docHash && existing.documentHash && existing.documentHash === docHash) ||
            (meta.normFilename && existing.normFilename === meta.normFilename)
          ) {
            prev = existing;
            byBook.delete(oldKey);
            break;
          }
        }
      }
      let percent = isReadZeroReset ? 100 : rawPercent;
      if (prev && prev.percent !== null && (percent === null || percent < prev.percent)) {
        percent = prev.percent;
      }
      const isFinished = endPct === 100 || percent === 100 || isReadZeroReset || (prev?.finished ?? false);
      if (isFinished) {
        percent = 100;
      }
      const ts = toFiniteNumber(ev.ts) ?? toFiniteNumber(vars.end_time) ?? prev?.lastReadTs ?? null;

      byBook.set(sdPath, {
        sdPath,
        filename: meta.filename,
        title: meta.title || (prev ? prev.title : ''),
        author: meta.author || (prev ? prev.author : ''),
        normFilename: meta.normFilename,
        normTitle: meta.normTitle || (prev ? prev.normTitle : ''),
        normAuthor: meta.normAuthor || (prev ? prev.normAuthor : ''),
        documentHash: vars.document || prev?.documentHash || '',
        percent: percent !== null ? percent : (prev?.percent ?? null),
        finished: isFinished,
        inferredFromReadFolder: isReadZeroReset
          ? true
          : (rawPercent !== null && rawPercent > 0 ? false : Boolean(prev?.inferredFromReadFolder)),
        lastEvent: ev.e || ev.event || prev?.lastEvent || '',
        lastReadTs: ts,
        durationSeconds: (prev?.durationSeconds || 0) + (toFiniteNumber(vars.duration_seconds) || 0)
      });
    }
    return byBook;
  }

  function compactEventsJsonl(jsonlText, historyData, opts) {
    const reduced = reduceEventsJsonl(jsonlText);
    if (reduced.size === 0) return '\n';
    const drainArchived = Boolean(opts && opts.drainArchived);
    const mapObj = opts && opts.mapData ? opts.mapData : null;
    const lines = [];
    let idx = 1;
    for (const book of reduced.values()) {
      let pct = book.percent;
      let fin = Boolean(book.finished);
      let histMaxPct = null;
      let hasHistory = false;
      if (historyData && historyData.books) {
        const histSess = getBookHistorySessions(historyData, { sdPath: book.sdPath });
        if (histSess.length > 0) hasHistory = true;
        const hDays = getBookHistoryDays(historyData, { sdPath: book.sdPath });
        if (hDays.length > 0) hasHistory = true;
        for (const d of hDays) {
          if (d.endPercent !== null && d.endPercent !== undefined && (histMaxPct === null || d.endPercent > histMaxPct)) {
            histMaxPct = d.endPercent;
          }
        }
        for (const s of histSess) {
          if (s.endPercent !== null && s.endPercent !== undefined && (histMaxPct === null || s.endPercent > histMaxPct)) {
            histMaxPct = s.endPercent;
          }
        }
        if (histMaxPct !== null && (pct === null || histMaxPct > pct)) {
          pct = histMaxPct;
        }
        if (pct === 100) fin = true;
      }
      if (drainArchived) {
        const mapMatch = mapObj ? findMappingForBook(mapObj, book) : null;
        const mapping = mapMatch ? mapMatch.entry : null;
        const ignored = Boolean(mapObj && isBookIgnored(mapObj, book));
        const isTerminalStatus = Boolean(mapping && (mapping.status === 'read' || mapping.status === 'did-not-finish'));
        const archivedInHistory =
          hasHistory && histMaxPct !== null && (book.percent === null || book.percent === undefined || histMaxPct >= book.percent);
        if (ignored || isTerminalStatus || archivedInHistory) {
          continue;
        }
      }
      const vars = { book: book.sdPath };
      if (pct !== null) vars.percent = String(pct);
      if (fin) vars.end_percent = '100';
      if (book.documentHash) vars.document = book.documentHash;
      if (book.durationSeconds > 0) vars.duration_seconds = String(Math.round(book.durationSeconds));
      lines.push(
        JSON.stringify({
          e: book.lastEvent || 'reader.exit',
          id: `compact-${idx++}`,
          ts: book.lastReadTs || 0,
          vars
        })
      );
    }
    return lines.length > 0 ? lines.join('\n') + '\n' : '\n';
  }

  function removeBookFromEventsJsonl(jsonlText, targetSdPath) {
    if (!jsonlText || !targetSdPath) return jsonlText || '\n';
    const kept = [];
    for (const rawLine of String(jsonlText).split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        const vars = ev && typeof ev.vars === 'object' && ev.vars ? ev.vars : ev;
        const sdPath = vars && (vars.book || vars.path || vars.book_path || vars.sdPath);
        if (sdPath === targetSdPath) continue;
      } catch (_) {}
      kept.push(line);
    }
    return kept.length > 0 ? kept.join('\n') + '\n' : '\n';
  }

  function mergeBackfillIntoEvents(eventsMap, backfillData, historyData) {
    const merged = new Map();
    if (eventsMap && typeof eventsMap.forEach === 'function') {
      eventsMap.forEach((v, k) => {
        merged.set(k, Object.assign({}, v));
      });
    }
    const books = backfillData && backfillData.books && typeof backfillData.books === 'object'
      ? backfillData.books
      : {};

    for (const entry of Object.values(books)) {
      if (!entry || typeof entry !== 'object' || !entry.sdPath) continue;
      const meta = extractFilenameMeta(entry.sdPath);
      const entryPct = toFiniteNumber(entry.percent);
      const entryRawPct = toFiniteNumber(entry.rawPercent);
      const entryDur = toFiniteNumber(entry.durationSeconds) || 0;
      const entryPages = toFiniteNumber(entry.pagesTurned) || 0;
      const entrySessions = toFiniteNumber(entry.sessions) || 0;
      const entryTs = toFiniteNumber(entry.lastReadTs);
      const entryStartDate = entry.startDate ? String(entry.startDate) : '';
      const entryDate = entry.lastDate ? String(entry.lastDate) : '';
      const entryFinished = Boolean(entry.finished) || entryPct === 100;

      let existingKey = merged.has(entry.sdPath) ? entry.sdPath : null;
      if (!existingKey) {
        for (const [k, existing] of merged.entries()) {
          if (
            existing.normFilename === meta.normFilename ||
            (meta.normTitle && existing.normTitle === meta.normTitle && existing.normAuthor === meta.normAuthor)
          ) {
            existingKey = k;
            break;
          }
        }
      }

      if (!existingKey && historyData && historyData.books) {
        const hDays = getBookHistoryDays(historyData, { sdPath: entry.sdPath });
        if (hDays.length > 0) {
          let maxHistPct = null;
          let histDur = 0;
          for (const d of hDays) {
            if (d.endPercent !== null && d.endPercent !== undefined && (maxHistPct === null || d.endPercent > maxHistPct)) {
              maxHistPct = d.endPercent;
            }
            histDur += d.durationSeconds || 0;
          }
          if (maxHistPct !== null && maxHistPct > 0) {
            existingKey = entry.sdPath;
            merged.set(existingKey, {
              sdPath: entry.sdPath,
              filename: meta.filename,
              title: entry.title || meta.title,
              author: entry.author || meta.author,
              normFilename: meta.normFilename,
              normTitle: meta.normTitle,
              normAuthor: meta.normAuthor,
              documentHash: entry.documentHash || '',
              percent: maxHistPct,
              rawPercent: null,
              finished: maxHistPct === 100,
              lastEvent: 'history',
              lastReadTs: null,
              startDate: '',
              lastDate: '',
              durationSeconds: histDur,
              pagesTurned: 0,
              sessions: 0
            });
          }
        }
      }

      if (!existingKey) {
        merged.set(entry.sdPath, {
          sdPath: entry.sdPath,
          filename: meta.filename,
          title: entry.title || meta.title,
          author: entry.author || meta.author,
          normFilename: meta.normFilename,
          normTitle: meta.normTitle,
          normAuthor: meta.normAuthor,
          documentHash: entry.documentHash || '',
          percent: entryPct,
          rawPercent: entryRawPct,
          finished: entryFinished,
          lastEvent: 'backfill',
          lastReadTs: entryTs,
          startDate: entryStartDate,
          lastDate: entryDate,
          durationSeconds: entryDur,
          pagesTurned: entryPages,
          sessions: entrySessions
        });
      } else {
        const cur = merged.get(existingKey);
        const restoredFromBackfill =
          (cur.percent === null || cur.percent === undefined || cur.percent === 0) &&
          entryPct !== null &&
          entryPct > 0;
        if (restoredFromBackfill) {
          cur.percent = entryPct;
          cur.finished = entryFinished;
        }
        if (isReadFolderPath(existingKey)) {
          cur.finished = true;
          if (cur.percent === null || cur.percent === undefined || cur.percent === 0) {
            cur.percent = 100;
          }
        }
        cur.durationSeconds = Math.max(cur.durationSeconds || 0, entryDur);
        cur.pagesTurned = entryPages || cur.pagesTurned || 0;
        cur.sessions = entrySessions || cur.sessions || 0;
        if (cur.rawPercent === null || cur.rawPercent === undefined) {
          cur.rawPercent = entryRawPct;
        }
        if (!cur.startDate && entryStartDate) {
          cur.startDate = entryStartDate;
        }
        if (cur.inferredFromReadFolder) {
          if (entryFinished) {
            if (entryDate) cur.lastDate = entryDate;
            if (entryTs) cur.lastReadTs = entryTs;
          } else {
            const liveDate = localIsoDateFromTs(cur.lastReadTs);
            if (liveDate && (!entryDate || liveDate >= entryDate)) {
              cur.lastDate = liveDate;
            } else if (entryDate) {
              cur.lastDate = entryDate;
              if (entryTs) cur.lastReadTs = entryTs;
            }
          }
        } else {
          if ((!cur.lastDate || restoredFromBackfill) && entryDate) {
            cur.lastDate = entryDate;
          }
          if ((!cur.lastReadTs || restoredFromBackfill) && entryTs) {
            cur.lastReadTs = entryTs;
          }
        }
      }
    }
    return merged;
  }

  function findMappingForBook(mapData, book) {
    const books = (mapData && mapData.books && typeof mapData.books === 'object') ? mapData.books : {};
    if (books[book.sdPath]) {
      return { key: book.sdPath, entry: books[book.sdPath], migrated: false };
    }

    for (const [key, entry] of Object.entries(books)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.sdPath === book.sdPath) {
        return { key, entry, migrated: key !== book.sdPath };
      }
    }

    if (book.documentHash) {
      for (const [key, entry] of Object.entries(books)) {
        if (entry && entry.documentHash && entry.documentHash === book.documentHash) {
          return { key, entry, migrated: true };
        }
      }
    }

    if (book.normFilename) {
      for (const [key, entry] of Object.entries(books)) {
        if (!entry) continue;
        const entryNormFile = entry.normFilename || extractFilenameMeta(entry.sdPath || key).normFilename;
        if (entryNormFile && entryNormFile === book.normFilename) {
          return { key, entry, migrated: true };
        }
      }
    }

    if (book.normTitle) {
      for (const [key, entry] of Object.entries(books)) {
        if (!entry) continue;
        const meta = extractFilenameMeta(entry.sdPath || key);
        const entryTitle = normalizeText(entry.title || meta.title);
        const entryAuthor = normalizeText(entry.author || meta.author);
        if (
          entryTitle &&
          entryTitle === book.normTitle &&
          (!book.normAuthor || !entryAuthor || entryAuthor === book.normAuthor)
        ) {
          return { key, entry, migrated: true };
        }
      }
    }

    return null;
  }

  function parseBookIdInput(rawInput) {
    const val = String(rawInput || '').trim();
    if (!val) return null;
    const match = val.match(/\/books\/([^/?#\s]+)/i);
    if (match) return match[1];
    if (/^[a-zA-Z0-9_-]{4,128}$/.test(val)) return val;
    return null;
  }

  function buildProgressFormBody({ bookId, csrf, progressValue, progressType, bookNumOfPages }) {
    const params = new URLSearchParams();
    params.set('read_status[progress_number]', String(progressValue));
    params.set('read_status[progress_type]', progressType === 'pages' ? 'pages' : 'percentage');
    params.set('read_status[book_num_of_pages]', String(bookNumOfPages || 0));
    params.set('book_id', String(bookId));
    params.set('on_book_page', 'true');
    params.set('authenticity_token', String(csrf || ''));
    return params.toString();
  }

  function parseHtmlDocument(html) {
    if (typeof DOMParser === 'undefined') {
      throw new Error('DOMParser is unavailable in this environment');
    }
    return new DOMParser().parseFromString(String(html || ''), 'text/html');
  }

  function detectHtmlGuards(doc, rawHtml) {
    const text = String(rawHtml || '');
    const lower = text.toLowerCase();
    const title = (doc.querySelector('title')?.textContent || '').trim();
    const hasSignInForm = Boolean(doc.querySelector('form[action*="/users/sign_in"]'));
    const cloudflareBlocked =
      lower.includes('just a moment...') ||
      lower.includes('/cdn-cgi/challenge-platform') ||
      lower.includes('cf-chl-') ||
      lower.includes('enable javascript and cookies to continue');
    const redirectedToSignIn =
      hasSignInForm || (title.toLowerCase().includes('sign in') && lower.includes('the storygraph'));

    const csrfMeta = doc.querySelector('meta[name="csrf-token"]')?.getAttribute('content') || '';
    const csrfInput = doc.querySelector('input[name="authenticity_token"]')?.getAttribute('value') || '';
    const csrf = csrfMeta || csrfInput || null;

    return { title, csrf, cloudflareBlocked, redirectedToSignIn };
  }

  function normalizeCoverUrl(raw) {
    const val = String(raw || '').trim();
    if (!val || val.startsWith('//') || /^(javascript|data|vbscript):/i.test(val)) return '';
    const full = val.startsWith('/') ? BASE_URL + val : val;
    if (!/^https?:\/\//i.test(full)) return '';
    if (/assets\.thestorygraph\.com|logo-no-text|favicon|\/avatar/i.test(full)) return '';
    return full;
  }

  function extractCoverFromImg(img) {
    if (!img) return '';
    const alt = String((typeof img.getAttribute === 'function' ? img.getAttribute('alt') : '') || '');
    if (/profile picture/i.test(alt)) return '';
    const src = typeof img.getAttribute === 'function' ? img.getAttribute('src') : '';
    return normalizeCoverUrl(src);
  }

  function parseStoryGraphReadingGoals(html) {
    const doc = parseHtmlDocument(html);
    let year = '';
    let blockText = '';
    const ratioRe = /([0-9][0-9,]*(?:\.[0-9]+)?)\s*\/\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(books?|pages?|hours?|hrs?)\b/i;

    for (const el of doc.querySelectorAll('h1, h2, h3, h4, p, div, span')) {
      const txt = extractNodeSpacedText(el).replace(/\s+/g, ' ').trim();
      const hm = txt.match(/^((?:19|20)\d{2})\s+Reading\s+Goals?$/i);
      if (!hm) continue;
      year = hm[1];
      let box = el.parentElement;
      for (let i = 0; i < 4 && box; i++) {
        const boxTxt = extractNodeSpacedText(box).replace(/\s+/g, ' ').trim();
        if (ratioRe.test(boxTxt)) {
          blockText = boxTxt;
          break;
        }
        box = box.parentElement;
      }
      if (blockText) break;
    }

    if (!blockText) {
      const fullTxt = extractNodeSpacedText(doc.body || doc).replace(/\s+/g, ' ').trim();
      const idxMatch = fullTxt.match(/((?:19|20)\d{2})\s+Reading\s+Goals?\b/i);
      if (idxMatch) {
        year = year || idxMatch[1];
        const pos = idxMatch.index || 0;
        blockText = fullTxt.slice(pos, pos + 500);
      }
    }

    const goals = {};
    if (blockText) {
      const parseNum = (raw) => Number(String(raw || '').replace(/,/g, ''));
      const pagesM = blockText.match(/([0-9][0-9,]*)\s*\/\s*([0-9][0-9,]*)\s*pages?\b/i);
      if (pagesM) {
        const cur = parseNum(pagesM[1]);
        const tgt = parseNum(pagesM[2]);
        if (Number.isFinite(cur) && cur >= 0 && Number.isFinite(tgt) && tgt > 0) {
          goals.pages = { current: cur, target: tgt };
        }
      }
      const booksM = blockText.match(/([0-9][0-9,]*)\s*\/\s*([0-9][0-9,]*)\s*books?\b/i);
      if (booksM) {
        const cur = parseNum(booksM[1]);
        const tgt = parseNum(booksM[2]);
        if (Number.isFinite(cur) && cur >= 0 && Number.isFinite(tgt) && tgt > 0) {
          goals.books = { current: cur, target: tgt };
        }
      }
      const hoursM = blockText.match(/([0-9][0-9,]*(?:\.[0-9]+)?)\s*\/\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:hours?|hrs?)\b/i);
      if (hoursM) {
        const cur = parseNum(hoursM[1]);
        const tgt = parseNum(hoursM[2]);
        if (Number.isFinite(cur) && cur >= 0 && Number.isFinite(tgt) && tgt > 0) {
          goals.hours = { current: cur, target: tgt };
        }
      }
    }

    const hasGoals = Object.keys(goals).length > 0;
    return { year, goals, hasGoals };
  }

  function parseStoryGraphHomepage(html) {
    const doc = parseHtmlDocument(html);
    const guards = detectHtmlGuards(doc, html);
    const currentReads = [];
    const seen = new Set();

    let heading = null;
    for (const h2 of doc.querySelectorAll('h2')) {
      if ((h2.textContent || '').toLowerCase().includes('current reads')) {
        heading = h2;
        break;
      }
    }

    if (heading) {
      let section = heading.parentElement;
      if (section && section.querySelectorAll('a[href^="/books/"]').length === 0 && section.parentElement) {
        section = section.parentElement;
      }
      if (section) {
        for (const link of section.querySelectorAll('a[href^="/books/"]')) {
          const href = link.getAttribute('href') || '';
          const match = href.match(/^\/books\/([^/?#]+)/);
          if (!match) continue;
          const bookId = match[1];
          if (seen.has(bookId)) continue;
          seen.add(bookId);

          const card = link.closest('.book-pane, .current-read-card, div') || link.parentElement || section;
          const img = link.querySelector('img') || card.querySelector('img');
          const coverUrl = extractCoverFromImg(img);
          let title = '';
          let author = '';
          if (img) {
            const alt = (img.getAttribute('alt') || '').trim();
            if (alt.includes(' by ')) {
              const idx = alt.lastIndexOf(' by ');
              title = alt.slice(0, idx).trim();
              author = alt.slice(idx + 4).trim();
            } else if (alt) {
              title = alt;
            }
          }
          if (!title) {
            const titleLink = card.querySelector('a.standard-link') || link;
            title = (titleLink.textContent || '').replace(/\s+/g, ' ').trim();
          }
          if (!author) {
            const authorEl = card.querySelector('a[href^="/authors/"], p.text-darkerGrey');
            author = (authorEl?.textContent || '').replace(/\s+/g, ' ').trim();
          }

          let percent = null;
          for (const span of card.querySelectorAll('span')) {
            const m = (span.textContent || '').trim().match(/^(\d{1,3})%$/);
            if (m) {
              percent = Number(m[1]);
              break;
            }
          }

          if (title) {
            currentReads.push({ bookId, title, author, percent, coverUrl });
          }
        }
      }
    }

    let toReadUrl = '';
    let hasUserToRead = false;
    let profileUrl = '';
    for (const a of doc.querySelectorAll('a')) {
      const href = String(a.getAttribute('href') || '').trim();
      const isUserToRead =
        /^\/to-read\/[^/?#\s]+(?:[?#]|$)/i.test(href) || /^https?:\/\/[^/]+\/to-read\/[^/?#\s]+/i.test(href);
      const isBareToRead =
        /^\/to-read(?:[?#]|$)/i.test(href) || /^https?:\/\/[^/]+\/to-read(?:[?#]|$)/i.test(href);
      if (isUserToRead && !hasUserToRead) {
        toReadUrl = href.startsWith('http') ? href : BASE_URL + href;
        hasUserToRead = true;
      } else if (isBareToRead && !toReadUrl) {
        toReadUrl = href.startsWith('http') ? href : BASE_URL + href;
      }
      if (!profileUrl) {
        const pm = href.match(/^(?:https?:\/\/[^/]+)?\/profile\/([^/?#]+)(?:[?#]|$)/i);
        if (pm && !/^(?:edit|settings|sign_in|sign_out)$/i.test(pm[1])) {
          profileUrl = href.startsWith('http') ? href : BASE_URL + href;
        }
      }
      if (hasUserToRead && profileUrl) break;
    }

    const readingGoals = parseStoryGraphReadingGoals(html);
    return Object.assign({}, guards, { currentReads, toReadUrl, profileUrl, readingGoals });
  }

  function parseStoryGraphShelfPage(html, defaultStatus = 'to-read') {
    const doc = parseHtmlDocument(html);
    const guards = detectHtmlGuards(doc, html);
    const books = [];
    const seen = new Set();

    const panes = doc.querySelectorAll('.book-pane');
    const blocks = panes.length > 0 ? panes : doc.querySelectorAll('.book-title-author-and-series');
    for (const card of blocks) {
      const link = card.querySelector('a[href^="/books/"]');
      if (!link) continue;
      const href = link.getAttribute('href') || '';
      const match = href.match(/\/books\/([^/?#]+)/);
      if (!match) continue;
      const bookId = match[1];
      if (seen.has(bookId)) continue;
      seen.add(bookId);

      const titleEl = card.querySelector('.book-title-author-and-series a[href^="/books/"], a.standard-link') || link;
      let title = (titleEl.textContent || '').replace(/\s+/g, ' ').trim();
      const img = card.querySelector('img');
      const coverUrl = extractCoverFromImg(img);
      let author = (card.querySelector('a[href^="/authors/"], p.text-darkerGrey')?.textContent || '')
        .replace(/\s+/g, ' ')
        .trim();

      if ((!title || !author) && img) {
        const alt = (img.getAttribute('alt') || '').trim();
        if (alt.includes(' by ')) {
          const idx = alt.lastIndexOf(' by ');
          if (!title) title = alt.slice(0, idx).trim();
          if (!author) author = alt.slice(idx + 4).trim();
        } else if (!title && alt) {
          title = alt;
        }
      }

      let pages = null;
      const pMatch = (card.textContent || '').match(/\b(\d{1,5})\s+pages?\b/i);
      if (pMatch) {
        const pVal = Number(pMatch[1]);
        if (Number.isFinite(pVal) && pVal > 0 && pVal < 20000) pages = pVal;
      }

      if (title) {
        books.push({ bookId, title, author, coverUrl, pages, status: defaultStatus || 'to-read' });
      }
    }

    return Object.assign({}, guards, { books });
  }

  function parseStoryGraphSearch(html, includeAudio) {
    const doc = parseHtmlDocument(html);
    const guards = detectHtmlGuards(doc, html);
    const results = [];
    const seen = new Set();

    const blocks = doc.querySelectorAll('.book-title-author-and-series');
    for (const el of blocks) {
      const titleLink = el.querySelector('a[href^="/books/"]');
      if (!titleLink) continue;
      const href = titleLink.getAttribute('href') || '';
      const match = href.match(/\/books\/([^/?#]+)/);
      if (!match) continue;
      const bookId = match[1];
      if (seen.has(bookId)) continue;
      seen.add(bookId);

      const title = (titleLink.textContent || '').replace(/\s+/g, ' ').trim();
      const authorLink = el.querySelector('a[href^="/authors/"]');
      const author = (authorLink?.textContent || '').replace(/\s+/g, ' ').trim() || 'Unknown Author';

      const pane = el.closest('.book-pane') || el.parentElement;
      let pages = 0;
      let format = '';
      let coverUrl = '';
      if (pane) {
        for (const p of pane.querySelectorAll('p')) {
          const t = (p.textContent || '').replace(/\s+/g, ' ').trim();
          const pm = t.match(/(\d+)\s+pages/i);
          if (pm && !pages) pages = Number(pm[1]) || 0;
          const fm = t.match(/Format:\s*(.+)$/i);
          if (fm && !format) format = fm[1].trim();
        }
        coverUrl =
          extractCoverFromImg(pane.querySelector('.book-cover img')) ||
          extractCoverFromImg(pane.querySelector('a[href^="/books/"] img'));
        if (!coverUrl) {
          for (const img of pane.querySelectorAll('img')) {
            const candidate = extractCoverFromImg(img);
            if (candidate) {
              coverUrl = candidate;
              break;
            }
          }
        }
      }
      const isAudio = /audio/i.test(format);
      if (title && (includeAudio || !isAudio)) {
        results.push({ bookId, title, author, pages, format, isAudio, coverUrl });
      }
    }

    if (results.length === 0) {
      for (const link of doc.querySelectorAll('a.book-list-option[href^="/books/"]')) {
        const href = link.getAttribute('href') || '';
        const match = href.match(/\/books\/([^/?#]+)/);
        if (!match) continue;
        const bookId = match[1];
        if (seen.has(bookId)) continue;
        seen.add(bookId);

        const titleEl = link.querySelector('h1 span') || link.querySelector('h1') || link;
        const authorEl = link.querySelector('h2');
        const title = (titleEl?.textContent || '').replace(/\s+/g, ' ').trim();
        const author = (authorEl?.textContent || '').replace(/\s+/g, ' ').trim() || 'Unknown Author';
        const coverUrl = extractCoverFromImg(link.querySelector('img'));
        if (title) {
          results.push({ bookId, title, author, pages: 0, format: '', isAudio: false, coverUrl });
        }
      }
    }

    return Object.assign({}, guards, { results });
  }

  function mapStatusLabel(labelText) {
    const t = String(labelText || '').toLowerCase().trim();
    if (!t) return 'none';
    if (t.includes('currently reading')) return 'currently-reading';
    if (t.includes('rereading')) return 'rereading';
    if (t.includes('to-read') || t.includes('to read')) return 'to-read';
    if (t.includes('paused')) return 'paused';
    if (t.includes('did not finish')) return 'did-not-finish';
    if (t === 'read' || /\bread$/.test(t)) return 'read';
    return 'none';
  }

  function parseStoryGraphBookPage(html, bookId) {
    const doc = parseHtmlDocument(html);
    const guards = detectHtmlGuards(doc, html);

    const statusText = doc.querySelector('.read-status-label')?.textContent || '';
    const status = mapStatusLabel(statusText);

    const pagesInput = doc.querySelector(
      'input[name="read_status[book_num_of_pages]"], input.read-status-book-num-of-pages'
    );
    let bookNumOfPages = toFiniteNumber(pagesInput?.getAttribute('value')) || 0;
    if (!bookNumOfPages) {
      for (const p of doc.querySelectorAll('p')) {
        const t = (p.textContent || '').replace(/\s+/g, ' ').trim();
        if (!t || t.length > 160 || /\bout\s+of\b|\bpages?\s+read\b/i.test(t)) continue;
        const pm = t.match(/\b(\d{1,5})\s+pages?\b/i);
        if (pm) {
          const n = toFiniteNumber(pm[1]);
          if (n !== null && n > 0) {
            bookNumOfPages = Math.round(n);
            break;
          }
        }
      }
    }

    const selectedOpt = doc.querySelector('select[name="read_status[progress_type]"] option[selected]');
    const progressType = selectedOpt?.getAttribute('value') === 'pages' ? 'pages' : 'percentage';

    let lastReachedPercent = null;
    const barDiv = doc.querySelector('.edit-progress div[style*="width"]');
    if (barDiv) {
      const m = (barDiv.getAttribute('style') || '').match(/width:\s*(\d+)%/i);
      if (m) lastReachedPercent = Number(m[1]);
    }
    if (lastReachedPercent === null) {
      const pctInput = doc.querySelector(
        'input[name="read_status[last_reached_percent]"], input.read-status-last-reached-percent'
      );
      lastReachedPercent = toFiniteNumber(pctInput?.getAttribute('value'));
    }

    const lastPagesInput = doc.querySelector(
      'input[name="read_status[last_reached_pages]"], input.read-status-last-reached-pages'
    );
    const lastReachedPages = toFiniteNumber(lastPagesInput?.getAttribute('value'));

    let otherEditionId = null;
    if (status === 'none') {
      for (const a of doc.querySelectorAll('a[href^="/books/"]')) {
        const txt = (a.textContent || '').toLowerCase();
        if (txt.includes('currently reading another edition') || txt.includes('want to read another edition')) {
          const m = (a.getAttribute('href') || '').match(/^\/books\/([^/?#]+)$/);
          if (m && m[1] !== bookId) {
            otherEditionId = m[1];
            break;
          }
        }
      }
    }

    let pageTitle = '';
    const h3 = doc.querySelector('h3');
    if (h3) pageTitle = (h3.textContent || '').replace(/\s+/g, ' ').trim();

    let coverUrl = extractCoverFromImg(doc.querySelector('.book-cover img'));
    if (!coverUrl) {
      coverUrl = normalizeCoverUrl(doc.querySelector('meta[property="og:image"]')?.getAttribute('content'));
    }
    if (!coverUrl) {
      for (const img of doc.querySelectorAll('img[src*="cdn.thestorygraph.com"]')) {
        const candidate = extractCoverFromImg(img);
        if (candidate) {
          coverUrl = candidate;
          break;
        }
      }
    }

    let readInstanceId = null;
    let finishedDate = null;
    const readInstLink = doc.querySelector('a[href*="/edit-read-instance-from-book"]');
    if (readInstLink) {
      const rawHref = (readInstLink.getAttribute('href') || '').replace(/&amp;/gi, '&');
      const qIdx = rawHref.indexOf('?');
      if (qIdx !== -1) {
        const rid = new URLSearchParams(rawHref.slice(qIdx + 1)).get('read_instance_id');
        if (rid) readInstanceId = rid.trim();
      }
      finishedDate = parseStoryGraphDisplayDate(readInstLink.textContent);
    }

    let startJournalEntryId = null;
    let startedDate = null;
    const startJournalLink = doc.querySelector('a[href*="/edit-journal-entry-from-book"]');
    if (startJournalLink) {
      const rawHref = (startJournalLink.getAttribute('href') || '').replace(/&amp;/gi, '&');
      const qIdx = rawHref.indexOf('?');
      if (qIdx !== -1) {
        const jid = new URLSearchParams(rawHref.slice(qIdx + 1)).get('journal_entry_id');
        if (jid) startJournalEntryId = jid.trim();
      }
      startedDate = parseStoryGraphDisplayDate(startJournalLink.textContent);
    }

    let removeBookAction = null;
    for (const form of doc.querySelectorAll('form')) {
      const action = String(form.getAttribute('action') || '').trim();
      const formTxt = (form.textContent || '').replace(/\s+/g, ' ').trim();
      if (/remove[-_]?book|status=(?:remove|none)/i.test(action) || /\bremove\s+book\b/i.test(formTxt)) {
        const url = action.startsWith('http') ? action : action.startsWith('/') ? BASE_URL + action : '';
        if (url) {
          const methodAttr =
            form.querySelector('input[name="_method"]')?.getAttribute('value') ||
            form.getAttribute('method') ||
            'post';
          const fields = [];
          for (const inp of form.querySelectorAll('input[type="hidden"]')) {
            const name = String(inp.getAttribute('name') || '').trim();
            if (!name || name === 'authenticity_token' || name === '_method') continue;
            fields.push([name, String(inp.getAttribute('value') || '')]);
          }
          removeBookAction = { url, method: String(methodAttr || 'post').toLowerCase(), fields };
          break;
        }
      }
    }
    if (!removeBookAction) {
      for (const a of doc.querySelectorAll('a')) {
        const href = String(a.getAttribute('href') || '').trim();
        const aTxt = (a.textContent || '').replace(/\s+/g, ' ').trim();
        if (/remove[-_]?book|status=(?:remove|none)/i.test(href) || /\bremove\s+book\b/i.test(aTxt)) {
          const url = href.startsWith('http') ? href : href.startsWith('/') ? BASE_URL + href : '';
          if (url) {
            const methodAttr = a.getAttribute('data-turbo-method') || a.getAttribute('data-method') || 'post';
            removeBookAction = { url, method: String(methodAttr || 'post').toLowerCase(), fields: [] };
            break;
          }
        }
      }
    }

    return Object.assign({}, guards, {
      bookId,
      pageTitle,
      coverUrl,
      status,
      bookNumOfPages,
      progressType,
      lastReachedPercent,
      lastReachedPages,
      otherEditionId,
      readInstanceId,
      finishedDate,
      startJournalEntryId,
      startedDate,
      removeBookAction
    });
  }

  function formatStatusLabel(status) {
    switch (status) {
      case 'currently-reading':
        return 'Currently Reading';
      case 'rereading':
        return 'Rereading';
      case 'read':
        return 'Read';
      case 'paused':
        return 'Paused';
      case 'did-not-finish':
        return 'Did Not Finish';
      case 'to-read':
        return 'To Read';
      default:
        return 'None';
    }
  }

  function applyPulledBookState(mapping, pageInfo, nowIso) {
    if (!mapping || !pageInfo) {
      return { changed: false, changes: [], remotePct: null, status: mapping ? mapping.status : 'none' };
    }
    let remotePct = null;
    if (pageInfo.status === 'read') {
      remotePct = 100;
    } else if (pageInfo.lastReachedPercent !== null && pageInfo.lastReachedPercent !== undefined) {
      remotePct = Math.max(0, Math.min(100, Math.round(Number(pageInfo.lastReachedPercent) || 0)));
    } else if (
      pageInfo.lastReachedPages !== null &&
      pageInfo.lastReachedPages !== undefined &&
      pageInfo.bookNumOfPages > 0
    ) {
      remotePct = Math.max(
        0,
        Math.min(100, Math.round((Number(pageInfo.lastReachedPages) / Number(pageInfo.bookNumOfPages)) * 100))
      );
    }

    let changed = false;
    const changes = [];
    if (pageInfo.bookId && pageInfo.bookId !== mapping.bookId) {
      mapping.bookId = pageInfo.bookId;
      invalidateBookCleanupCache(mapping);
      changed = true;
      changes.push(`edition → ${pageInfo.bookId}`);
    }
    if (pageInfo.coverUrl && pageInfo.coverUrl !== mapping.coverUrl) {
      mapping.coverUrl = pageInfo.coverUrl;
      changed = true;
      changes.push('cover');
    }
    if (pageInfo.status && pageInfo.status !== 'none' && pageInfo.status !== mapping.status) {
      const wasRead = mapping.status === 'read';
      const nowRead = pageInfo.status === 'read';
      mapping.status = pageInfo.status;
      if (wasRead !== nowRead) invalidateBookCleanupCache(mapping);
      changed = true;
      changes.push(`status → ${formatStatusLabel(pageInfo.status)}`);
    }
    if (remotePct !== null && remotePct !== mapping.lastSyncedPercent) {
      mapping.lastSyncedPercent = remotePct;
      changed = true;
      changes.push(`progress → ${remotePct}%`);
    }
    if (!mapping.manualPageCount && pageInfo.bookNumOfPages > 0 && pageInfo.bookNumOfPages !== mapping.pageCount) {
      mapping.pageCount = pageInfo.bookNumOfPages;
      changed = true;
      changes.push(`${pageInfo.bookNumOfPages} pp`);
    }
    if (
      (pageInfo.progressType === 'pages' || pageInfo.progressType === 'percentage') &&
      pageInfo.progressType !== mapping.trackingMode
    ) {
      mapping.trackingMode = pageInfo.progressType;
      changed = true;
    }
    const startedParts = parseIsoDateParts(
      pageInfo.startedDate && typeof pageInfo.startedDate === 'object' ? pageInfo.startedDate.iso : pageInfo.startedDate
    );
    if (startedParts && startedParts.iso !== mapping.lastSyncedStartDate) {
      mapping.lastSyncedStartDate = startedParts.iso;
      changed = true;
      changes.push(`started ${startedParts.iso}`);
    }
    const finishedParts = parseIsoDateParts(
      pageInfo.finishedDate && typeof pageInfo.finishedDate === 'object' ? pageInfo.finishedDate.iso : pageInfo.finishedDate
    );
    if (finishedParts && finishedParts.iso !== mapping.lastSyncedFinishDate) {
      mapping.lastSyncedFinishDate = finishedParts.iso;
      changed = true;
      changes.push(`finished ${finishedParts.iso}`);
    }
    mapping.lastPulledAt = nowIso || new Date().toISOString();
    if (remotePct !== null && !mapping.lastSyncedAt) {
      mapping.lastSyncedAt = mapping.lastPulledAt;
    }
    return { changed, changes, remotePct, status: mapping.status };
  }

  function isBookIgnored(map, book) {
    const ignored = map && map.ignored && typeof map.ignored === 'object' ? map.ignored : null;
    if (!ignored || !book) return false;
    const sdPath = String(book.sdPath || book.key || '');
    const hash = String(book.documentHash || '');
    const normFn = book.normFilename || (sdPath ? extractFilenameMeta(sdPath).normFilename : '');
    if (sdPath && ignored[sdPath]) return true;
    for (const [k, entry] of Object.entries(ignored)) {
      if (!entry || typeof entry !== 'object') continue;
      const ePath = String(entry.sdPath || k || '');
      if (sdPath && ePath === sdPath) return true;
      if (hash && entry.documentHash && entry.documentHash === hash) return true;
      if (normFn && entry.normFilename && entry.normFilename === normFn) return true;
    }
    return false;
  }

  function ignoreBookInMap(map, book) {
    if (!map || typeof map !== 'object' || !book) return false;
    const sdPath = String(book.sdPath || book.key || '');
    if (!sdPath) return false;
    if (!map.ignored || typeof map.ignored !== 'object') map.ignored = {};
    const meta = extractFilenameMeta(sdPath);
    map.ignored[sdPath] = {
      sdPath,
      title: book.title || meta.title,
      author: book.author || meta.author || '',
      normFilename: book.normFilename || meta.normFilename || '',
      documentHash: book.documentHash || '',
      ignoredAt: new Date().toISOString()
    };
    return true;
  }

  function unignoreBookInMap(map, target) {
    const ignored = map && map.ignored && typeof map.ignored === 'object' ? map.ignored : null;
    if (!ignored || !target) return false;
    const sdPath = typeof target === 'string' ? target : String(target.sdPath || target.key || '');
    const hash = typeof target === 'object' ? String(target.documentHash || '') : '';
    const normFn =
      typeof target === 'object' && target.normFilename
        ? target.normFilename
        : sdPath
          ? extractFilenameMeta(sdPath).normFilename
          : '';
    let removed = false;
    for (const [k, entry] of Object.entries(ignored)) {
      const ePath = entry && typeof entry === 'object' ? String(entry.sdPath || k || '') : k;
      if (
        (sdPath && (k === sdPath || ePath === sdPath)) ||
        (hash && entry && entry.documentHash === hash) ||
        (normFn && entry && entry.normFilename === normFn)
      ) {
        delete ignored[k];
        removed = true;
      }
    }
    return removed;
  }

  if (typeof globalThis !== 'undefined') {
    globalThis.__StoryGraphSync = {
      pluginPath,
      utf8ToBase64,
      toFiniteNumber,
      normalizeText,
      extractFilenameMeta,
      parseCookieHeader,
      serializeCookieMap,
      serializeEssentialCookies,
      measureHeaderBytes,
      fitHeadersForCrossInk,
      isRelay502Error,
      didBookReachProgressTarget,
      MONTH_NAMES,
      formatHumanDate,
      formatHumanDateRange,
      formatShortDate: formatHumanDate,
      parseIsoDateParts,
      parseStoryGraphDisplayDate,
      resolveBookTargetDates,
      buildReadInstanceDateBody,
      buildStartJournalDateBody,
      getDateSyncCandidateRows,
      mergeSetCookieHeaders,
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
      renderPluginShellHtml,
      renderReadBookcaseHtml,
      renderSdBrowserHtml,
      renderIgnoredBooksHtml,
      filterAndGroupClippings,
      buildClippingsMarkdown,
      renderQuotesBrowserHtml,
      renderReadingStatsHtml,
      resolveBookPageCount,
      computeBookPageThickness,
      computeBookSpineStyle,
      pickRandomTbrBook,
      renderTbrPickerHtml,
      renderFetchedToReadPanelHtml,
      WRAPUP_THEMES,
      buildWrapUpCardData,
      localIsoDateFromTs,
      parseStoryGraphJournalDate,
      parseStoryGraphJournalPage,
      buildJournalEntryUpdateBody,
      buildJournalEntryDeleteBody,
      planJournalCleanup,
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
      computePercentFromBp,
      computeBookJournalWatermark,
      invalidateBookCleanupCache,
      stampBookCleanupVerified,
      shouldSkipJournalCleanup,
      buildDatedProgressFormBody,
      cloneHistoryData,
      upsertHistorySessionRecord,
      mergeEventsIntoHistory,
      parseSessionHistoryText,
      importSessionHistoryPayload,
      formatLocalClockFromTs,
      getTimeOfDayPeriodFromTs,
      formatDurationLabel,
      formatSessionTimeRangeLabel,
      formatSessionJournalNote,
      getBookHistorySessions,
      getBookDisplayHistorySessions,
      getUnsyncedJournalSessions,
      updateHistorySessionLedger,
      markHistoryDaySynced,
      collectClaimedJournalEntryIds,
    requeueHistoryForEditionSwitch,
      getBookHistoryDays,
      getBookDisplayHistoryDays,
      getUnsyncedJournalDays,
      isJournalDayAlreadyOnStoryGraph,
      getSdFolderStatusHint,
      isReadFolderPath,
      parseMyClippings,
      matchClippingsForBook,
      computePercentFromVars,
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
      isBookFileEntry,
      joinSdPath,
      parentSdPath,
      filterAndSortSdEntries,
      isBookIgnored,
      ignoreBookInMap,
      unignoreBookInMap,
      formatStatusLabel,
      applyPulledBookState
    };
  }
})();

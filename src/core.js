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
      const sessions = getBookHistorySessions(historyData, r);
      for (const s of sessions) {
        if (!s || s.syncStatus === 'skipped') continue;
        allSessions.push({ s, pages: pg });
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
        const sessions = getBookHistorySessions(historyData, { sdPath: bPath });
        for (const s of sessions) {
          if (!s || s.syncStatus === 'skipped') continue;
          allSessions.push({ s, pages: pg });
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

    let booksRead = 0;
    let finishedPages = 0;
    let finishedWithPagesCount = 0;
    for (const r of readRows) {
      const fDate = extractRowFinishDateStr(r);
      const yr = getRowFinishYear(r);
      if (selectedYear !== 'all' && yr !== selectedYear) continue;
      booksRead++;
      const pages = resolveBookPageCount(r);
      if (pages > 0) {
        finishedPages += pages;
        finishedWithPagesCount++;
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
    let speedPagesSum = 0;
    let speedSecSum = 0;

    for (const { s, pages } of allSessions) {
      const ym = String(s.date || '').match(/^((?:19|20)\d{2})-(\d{2})/);
      const sYear = ym ? ym[1] : '';
      if (selectedYear !== 'all' && sYear !== selectedYear) continue;
      const dur = Math.max(0, Number(s.durationSeconds) || 0);
      totalSeconds += dur;
      if (s.date && dur > 0) {
        secondsByIso[s.date] = (secondsByIso[s.date] || 0) + dur;
      }
      if (s.recordType === 'reading_session') sessionCount++;
      else if (s.recordType === 'legacy_daily_summary') sessionCount += Math.max(1, Number(s.legacySessionCount) || 1);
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

    const utcDow = (dayNum) => ((dayNum + 4) % 7 + 7) % 7;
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
    let paceLabel = '';
    if (current >= goal) {
      paceLabel = 'Goal reached!';
    } else if (String(yearStr || '') === curYear) {
      const startOfYear = new Date(now.getFullYear(), 0, 1);
      const nextYear = new Date(now.getFullYear() + 1, 0, 1);
      const dayMs = 86400000;
      const dayOfYear = Math.max(1, Math.floor((now - startOfYear) / dayMs) + 1);
      const daysInYear = Math.max(365, Math.round((nextYear - startOfYear) / dayMs));
      const elapsedFrac = Math.max(1 / daysInYear, Math.min(1, dayOfYear / daysInYear));
      const diff = isHours ? Math.round((current - goal * elapsedFrac) * 10) / 10 : Math.round(current - goal * elapsedFrac);
      if (diff > 0) paceLabel = `${fmtNum(diff)} ${unitWord(diff)} ahead`;
      else if (diff < 0) paceLabel = `${fmtNum(Math.abs(diff))} ${unitWord(Math.abs(diff))} behind`;
      else paceLabel = 'On track';
    } else {
      paceLabel = `${fmtNum(remaining)} short of goal`;
    }
    return { goal, current, unit, booksRead: current, pct, remaining, paceLabel };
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

  const PLUGIN_CSS =
    '.sg-wrap,.sg-sync-prog,.sg-modal{--b:var(--border-color,#d1d5db);--a:var(--accent-color,#6e9a82);--ah:var(--accent-hover-color,#5a8c73);--m:var(--label-color,#6b7280);--c:var(--card-bg,#fff);--g:var(--bg,#f3f4f6);--f:var(--font-color,#1f2933);--t:var(--title-color,#111827);--s:var(--accent-soft,rgba(110,154,130,0.12));--shelf-top:#e8dfd1;--shelf-face:#d4c5ae;--shelf-edge:#bba78c;--shelf-shadow:rgba(28,25,23,0.16);--case-wall:#ede4d6;--case-back:#f7f2ea;--case-trim:#c8b69b;--page-hi:#faf6ee;--page-top:#f4efe3;--page-line:#dfd5c2;--page-border:#c4b69e;--book-board:#52483e;--book-board-rim:#3d352d;--hm0:var(--c);--hm1:rgba(110,154,130,0.32);--hm2:rgba(110,154,130,0.55);--hm3:rgba(110,154,130,0.78);--hm4:var(--a);font-size:0.93em;color:var(--f)}' +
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
    '.sg-stats-panel>.sg-stats-body{margin-top:0;padding:10px 14px 12px 14px;border-top:1px solid var(--b)}' +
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
    '.sg-view-shelf .sg-shelf-card .sg-progress{min-width:44px;height:5px}' +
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
    '.sg-sync-rate-row{display:none;justify-content:flex-end;margin-top:8px}' +
    '.sg-sync-rate-row.show{display:flex}' +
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
    '.sg-stats-body{display:flex;flex-direction:column;gap:10px;margin-top:10px}' +
    '.sg-stats-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px}' +
    '.sg-goal-box{padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g);font-size:0.86em;display:flex;flex-direction:column;gap:7px}' +
    '.sg-goal-row{display:flex;flex-direction:column;gap:4px}' +
    '.sg-goal-head{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:6px}' +
    '.sg-goal-foot{display:flex;justify-content:flex-end}' +
    '.sg-stats-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}' +
    '.sg-stat-card{padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g);display:flex;flex-direction:column;gap:2px}' +
    '.sg-stat-val{font-size:1.18em;font-weight:700;color:var(--t);font-variant-numeric:tabular-nums}' +
    '.sg-stat-lbl{font-size:0.78em;font-weight:600;color:var(--f)}' +
    '.sg-stat-sub{font-size:0.74em;color:var(--m)}' +
    '.sg-stats-chart{padding:8px 10px;border:1px solid var(--b);border-radius:6px;background:var(--g)}' +
    '.sg-mbar-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:5px;align-items:end;height:52px;padding-top:4px}' +
    '.sg-mbar-col{display:flex;flex-direction:column;align-items:center;gap:3px;height:100%}' +
    '.sg-mbar-track{flex:1;width:100%;max-width:16px;display:flex;align-items:flex-end;background:var(--c);border-radius:3px;overflow:hidden;border:1px solid var(--b)}' +
    '.sg-mbar-fill{width:100%;height:0%;background:var(--a);border-radius:2px 2px 0 0;transition:height .35s ease}' +
    '.sg-mbar-lbl{font-size:0.68em;color:var(--m);line-height:1}' +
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
    '.sg-tod-bar{display:flex;height:8px;border-radius:999px;overflow:hidden;background:var(--c);border:1px solid var(--b);margin:5px 0}' +
    '.sg-tod-seg{height:100%;min-width:2px}' +
    '.sg-tod-m{background:#f59e0b}.sg-tod-a{background:#6e9a82}.sg-tod-e{background:#6366f1}.sg-tod-n{background:#334155}' +
    '.sg-tod-legend{display:flex;flex-wrap:wrap;gap:6px 12px;font-size:0.75em;color:var(--m)}' +
    '.sg-tod-item{display:inline-flex;align-items:center;gap:4px}' +
    '.sg-tod-swatch{width:8px;height:8px;border-radius:2px;display:inline-block}' +
    '@keyframes sg-shimmer{0%{transform:translateX(-100%)}100%{transform:translateX(100%)}}' +
    '@keyframes sg-reveal{from{opacity:0;transform:translateY(-4px)}to{opacity:1;transform:translateY(0)}}' +
    '@keyframes sg-pop{from{opacity:0;transform:translateY(-4px) scale(0.96)}to{opacity:1;transform:translateY(0) scale(1)}}' +
    '@keyframes sg-flash{0%{border-color:var(--a);box-shadow:0 0 0 3px var(--s)}100%{border-color:var(--b);box-shadow:none}}' +
    '@keyframes sg-spin{to{transform:rotate(360deg)}}' +
    '@media(hover:hover){.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):hover .sg-spine-peek,.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open):focus-within .sg-spine-peek{display:flex}}' +
    '@media(hover:none),(pointer:coarse){.sg-view-shelf .sg-shelf-card .sg-book-actions{opacity:1;transform:none;pointer-events:auto}}' +
    '@media(max-width:560px){.sg-modal{padding:8px}.sg-modal-card{max-height:92vh}.sg-modal-tabs{padding:6px 10px 0 10px}.sg-modal-body{padding:12px}.sg-stats-grid{grid-template-columns:repeat(2,minmax(0,1fr))}.sg-toolbar-controls{flex-wrap:wrap;flex:1 1 100%}.sg-search-input{flex:1 1 100%;max-width:none}.sg-view-shelf .sg-section-body:not(.sg-bookcase),.sg-view-shelf .sg-shelf-grid:not(.sg-bookcase){grid-template-columns:repeat(2,minmax(0,1fr));padding:18px 6px 12px 6px}.sg-view-shelf .sg-shelf-card .sg-cover-stage{--sg-d:calc(var(--sg-pages,7px) * 0.72);margin-right:calc(var(--sg-pages,7px) * 0.4)}.sg-view-shelf .sg-shelf-card .sg-book-actions{margin-right:calc(var(--sg-pages,7px) * 0.4)}.sg-view-shelf .sg-book.sg-spine-item:not(.sg-spine-open){padding:3px 7px 0 0}.sg-view-shelf .sg-spine{--sg-d:calc(var(--sg-case-pages,4px) * 0.75)}.sg-view-shelf .sg-case-row{grid-template-columns:repeat(4,minmax(0,1fr));column-gap:8px;padding:16px 10px 0 10px;min-height:110px}.sg-view-list .sg-book-top,.sg-view-shelf .sg-book.sg-linking .sg-book-top,.sg-view-shelf .sg-book.sg-history-open .sg-book-top,.sg-view-shelf .sg-book.sg-spine-open .sg-book-top{grid-template-columns:auto minmax(0,1fr)}.sg-view-list .sg-book-actions,.sg-view-shelf .sg-book.sg-linking .sg-book-actions,.sg-view-shelf .sg-book.sg-history-open .sg-book-actions,.sg-view-shelf .sg-book.sg-spine-open .sg-book-actions{grid-column:2 / 3;margin-top:6px}}' +
    '@media(prefers-reduced-motion:reduce){.sg-progress-fill,.sg-progress-synced,.sg-sync-prog,.sg-sync-card,.sg-sync-fill,.sg-modal,.sg-modal-card,.sg-banner,.sg-cover-stage,.sg-cover-wrap,.sg-book-actions,.sg-spine,.sg-spine-face,.sg-book-back,.sg-book-pages{transition:none}.sg-sync-prog.active .sg-sync-fill::after,.sg-sync-prog.active .sg-sync-icon,.sg-enter,.sg-book.sg-expanding,.sg-history[open] .sg-history-list,.sg-flash,.sg-spinner,.sg-menu[open] .sg-menu-pop{animation:none}}' +
    '@media(prefers-color-scheme:dark){' +
    '.sg-wrap,.sg-sync-prog,.sg-modal{--shelf-top:#443b33;--shelf-face:#302923;--shelf-edge:#211c18;--shelf-shadow:rgba(0,0,0,0.55);--case-wall:#29231d;--case-back:#1f1b17;--case-trim:#4d4237;--page-hi:#ddd6c7;--page-top:#ebe5d8;--page-line:#b8ae9c;--page-border:#7e7567;--book-board:#3a3530;--book-board-rim:#665f56;--hm0:#1f242b;--hm1:rgba(110,154,130,0.34);--hm2:rgba(110,154,130,0.56);--hm3:rgba(110,154,130,0.78);--hm4:#82ad95}' +
    '.sg-pill-done,.sg-ok{color:#4ade80}' +
    '.sg-pill-pending,.sg-warn,.sg-settings-dot.sg-dot-warn{color:#fbbf24}' +
    '.sg-settings-dot.sg-dot-warn{background:#fbbf24}' +
    '.sg-settings-dot.sg-dot-err{background:#f87171}' +
    '.sg-view-shelf .sg-shelf-card.sg-needs-sync .sg-cover-stage::after{background:#fbbf24}' +
    '.sg-pill-ready,.sg-pill-dates{color:#93c5fd}' +
    '.sg-progress-done,.sg-sync-prog.done .sg-sync-fill{background-color:#22c55e}' +
    '.sg-sync-prog.err .sg-sync-fill{background-color:#f87171}' +
    '.sg-sync-prog.cancelled .sg-sync-fill{background-color:#fbbf24}' +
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
            `<div class="sg-progress" style="max-width:none" aria-hidden="true"><div class="sg-progress-fill${p.pct >= 100 ? ' sg-progress-done' : ''}" style="width:${p.pct}%"></div></div>` +
          `</div>`
        );
      }
    }
    const localGoalHtml = goalProg
      ? `<div class="sg-goal-row">` +
          `<div class="sg-goal-head"><span><strong>${escHtml(stats.year)} Goal:</strong> ${goalProg.booksRead} / ${goalProg.goal} books (${goalProg.pct}%)</span><span class="sg-muted">${escHtml(goalProg.paceLabel)}</span></div>` +
          `<div class="sg-progress" style="max-width:none" aria-hidden="true"><div class="sg-progress-fill${goalProg.pct >= 100 ? ' sg-progress-done' : ''}" style="width:${goalProg.pct}%"></div></div>` +
        `</div>`
      : '';
    const goalBtnHtml =
      stats.year !== 'all'
        ? `<div class="sg-row" style="gap:6px">` +
            `<button type="button" class="sg-btn sg-btn-sm" data-stats-sync-goals="1" title="Pull your Books, Pages &amp; Hours Reading Goals from StoryGraph">Sync Goals</button>` +
            `<button type="button" class="sg-btn sg-btn-sm" data-stats-goal="${escHtml(stats.year)}" title="Set or clear local book target for ${escHtml(stats.year)}">${curGoal > 0 ? 'Edit Goal' : 'Set Goal'}</button>` +
          `</div>`
        : '';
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
            ? Math.max(8, Math.round((m.seconds / stats.maxMonthSeconds) * 100))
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

    return (
      `<div class="sg-stats-head">` +
        `<div class="sg-tabs" role="group" aria-label="Stats timeframe">${yearChips.join('')}</div>` +
        goalBtnHtml +
      `</div>` +
      goalBarHtml +
      kpiHtml +
      `<div class="sg-stats-chart">` +
        `<div class="sg-muted" style="font-size:0.8em;margin-bottom:4px">Monthly reading activity (${escHtml(yearTag)})</div>` +
        `<div class="sg-mbar-grid">${barsHtml}</div>` +
      `</div>` +
      heatmapHtml +
      todHtml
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
      if (!date) continue;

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
        date,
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
    const list = Array.isArray(entries) ? entries.filter((e) => e && e.entryId && e.date) : [];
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

    // Rule 1: Bogus 0% reset entries (un-ledgered, no note, 0% and 0 pages)
    if (!hasZeroPctSession) {
      for (const e of list) {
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
    const finishedEntries = list.filter((e) => e.statusKind === 'finished');
    const hundredProgressEntries = list.filter(
      (e) =>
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
    let profileUrl = '';
    for (const a of doc.querySelectorAll('a')) {
      const href = String(a.getAttribute('href') || '').trim();
      if (!toReadUrl && (/^\/to-read(?:\/[^?#\s]+)?(?:[?#]|$)/i.test(href) || /^https?:\/\/[^/]+\/to-read/i.test(href))) {
        toReadUrl = href.startsWith('http') ? href : BASE_URL + href;
      }
      if (!profileUrl) {
        const pm = href.match(/^(?:https?:\/\/[^/]+)?\/profile\/([^/?#]+)(?:[?#]|$)/i);
        if (pm && !/^(?:edit|settings|sign_in|sign_out)$/i.test(pm[1])) {
          profileUrl = href.startsWith('http') ? href : BASE_URL + href;
        }
      }
      if (toReadUrl && profileUrl) break;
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
      startedDate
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
      renderReadingStatsHtml,
      resolveBookPageCount,
      computeBookPageThickness,
      computeBookSpineStyle,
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

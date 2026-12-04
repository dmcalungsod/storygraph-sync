// StoryGraph Sync — Pure Core Helpers (core.js)
// Loaded dynamically by plugin.js via api.pluginFile("core.js"); exports globalThis.__StoryGraphSync.
(function () {
  'use strict';

  const BASE_URL = 'https://app.thestorygraph.com';
  const DEFAULT_DEVICE_LABEL = 'CrossPoint';
  const OUTBOX_LIMIT_BYTES = 4096;
  const OUTBOX_WARN_BYTES = 3072;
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
      if (cls === 'unlinked') return 3;
      if (cls === 'read') return 4;
      return 5;
    };

    return list.slice().sort((a, b) => {
      if (sort === 'title') {
        return String(a.title || '').localeCompare(String(b.title || ''), undefined, { sensitivity: 'base' });
      }
      if (sort === 'progress') {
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
    const totalPages = row && Number(row.totalPages) > 0 ? Number(row.totalPages) : 0;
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

  function compactEventsJsonl(jsonlText, historyData) {
    const reduced = reduceEventsJsonl(jsonlText);
    if (reduced.size === 0) return '\n';
    const lines = [];
    let idx = 1;
    for (const book of reduced.values()) {
      let pct = book.percent;
      let fin = Boolean(book.finished);
      if (historyData && historyData.books) {
        const hDays = getBookHistoryDays(historyData, { sdPath: book.sdPath });
        for (const d of hDays) {
          if (d.endPercent !== null && d.endPercent !== undefined && (pct === null || d.endPercent > pct)) {
            pct = d.endPercent;
          }
        }
        if (pct === 100) fin = true;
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
    return lines.join('\n') + '\n';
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

  function mergeBackfillIntoEvents(eventsMap, backfillData) {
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

    return Object.assign({}, guards, { currentReads });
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
    const bookNumOfPages = toFiniteNumber(pagesInput?.getAttribute('value')) || 0;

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
    if (pageInfo.bookNumOfPages > 0 && pageInfo.bookNumOfPages !== mapping.pageCount) {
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

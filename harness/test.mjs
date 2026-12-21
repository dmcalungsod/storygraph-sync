import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createMockServer } from './server.mjs';
import { compactSource } from '../scripts/build.mjs';
import { extractReleaseNotes } from '../scripts/extract-release-notes.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CORE_JS_PATH = path.resolve(__dirname, '..', 'storygraph-sync.crosspoint-plugin', 'core.js');
const PLUGIN_JS_PATH = path.resolve(__dirname, '..', 'storygraph-sync.crosspoint-plugin', 'plugin.js');

// Minimal HTML tree + CSS selector DOMParser shim for Node tests
const VOID_TAGS = new Set(['meta', 'input', 'img', 'br', 'hr', 'link']);

function parseAttrs(raw) {
  const attrs = {};
  const rx = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = rx.exec(raw))) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  }
  return attrs;
}

class MiniElement {
  constructor(tagName, attrs = {}, parent = null) {
    this.tagName = tagName.toLowerCase();
    this.attrs = attrs;
    this.parentElement = parent;
    this.children = [];
    this._textParts = [];
  }
  getAttribute(name) {
    const k = String(name).toLowerCase();
    return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
  }
  get textContent() {
    let out = '';
    for (const item of this._textParts) {
      out += typeof item === 'string' ? item : item.textContent;
    }
    return out;
  }
  matchesSimple(sel) {
    let rest = sel.trim();
    if (!rest) return false;
    const tagMatch = rest.match(/^[a-zA-Z0-9_-]+/);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toLowerCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }
    while (rest.length > 0) {
      if (rest[0] === '.') {
        const cm = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!cm) return false;
        const classes = (this.attrs.class || '').split(/\s+/);
        if (!classes.includes(cm[0])) return false;
        rest = rest.slice(1 + cm[0].length);
      } else if (rest[0] === '#') {
        const im = rest.slice(1).match(/^[a-zA-Z0-9_-]+/);
        if (!im || this.attrs.id !== im[0]) return false;
        rest = rest.slice(1 + im[0].length);
      } else if (rest[0] === '[') {
        let end = -1;
        let quote = '';
        for (let i = 1; i < rest.length; i++) {
          const ch = rest[i];
          if (quote) {
            if (ch === quote) quote = '';
          } else if (ch === '"' || ch === "'") {
            quote = ch;
          } else if (ch === ']') {
            end = i;
            break;
          }
        }
        if (end === -1) return false;
        const inner = rest.slice(1, end);
        const am = inner.match(/^([a-zA-Z0-9_:-]+)(?:\s*([\^*]?=)\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?$/);
        if (!am) return false;
        const attrVal = this.getAttribute(am[1]);
        if (attrVal === null) return false;
        const op = am[2];
        const expected = am[3] ?? am[4] ?? am[5] ?? '';
        if (op === '=' && attrVal !== expected) return false;
        if (op === '^=' && !attrVal.startsWith(expected)) return false;
        if (op === '*=' && !attrVal.includes(expected)) return false;
        rest = rest.slice(end + 1);
      } else {
        return false;
      }
    }
    return true;
  }
  matchesGroup(selectorList) {
    for (const part of selectorList.split(',')) {
      const tokens = part.trim().split(/\s+/);
      if (tokens.length === 0) continue;
      if (!this.matchesSimple(tokens[tokens.length - 1])) continue;
      let cur = this.parentElement;
      let ok = true;
      for (let i = tokens.length - 2; i >= 0; i--) {
        while (cur && !cur.matchesSimple(tokens[i])) {
          cur = cur.parentElement;
        }
        if (!cur) {
          ok = false;
          break;
        }
        cur = cur.parentElement;
      }
      if (ok) return true;
    }
    return false;
  }
  querySelectorAll(selector) {
    const out = [];
    const walk = (node) => {
      for (const ch of node.children) {
        if (ch.matchesGroup(selector)) out.push(ch);
        walk(ch);
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest(selector) {
    let cur = this;
    while (cur && cur.tagName !== '#root') {
      if (cur.matchesGroup(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }
}

class MiniDOMParser {
  parseFromString(html) {
    const str = String(html || '');
    const lower = str.toLowerCase();
    const root = new MiniElement('#root', {}, null);
    let cur = root;
    const tokenRx = /<!--[\s\S]*?-->|<!DOCTYPE[^>]*>|<\/([a-zA-Z0-9_-]+)\s*>|<([a-zA-Z0-9_-]+)([^>]*?)(\/?)>/gi;
    let lastIndex = 0;
    let m;
    while ((m = tokenRx.exec(str))) {
      if (m.index > lastIndex) {
        cur._textParts.push(str.slice(lastIndex, m.index));
      }
      lastIndex = tokenRx.lastIndex;
      if (m[1]) {
        const closeTag = m[1].toLowerCase();
        let scan = cur;
        while (scan && scan.tagName !== '#root' && scan.tagName !== closeTag) {
          scan = scan.parentElement;
        }
        if (scan && scan.tagName === closeTag) cur = scan.parentElement;
      } else if (m[2]) {
        const tag = m[2].toLowerCase();
        if (tag === 'style' && !m[4]) {
          const closeIdx = lower.indexOf('</style', lastIndex);
          if (closeIdx === -1) {
            lastIndex = str.length;
            break;
          }
          const closeEnd = str.indexOf('>', closeIdx + 7);
          lastIndex = closeEnd === -1 ? str.length : closeEnd + 1;
          tokenRx.lastIndex = lastIndex;
          continue;
        }
        const el = new MiniElement(tag, parseAttrs(m[3] || ''), cur);
        cur.children.push(el);
        cur._textParts.push(el);
        if (!m[4] && !VOID_TAGS.has(tag)) {
          cur = el;
        }
      }
    }
    if (lastIndex < str.length) {
      cur._textParts.push(str.slice(lastIndex));
    }
    return root;
  }
}

async function runTests() {
  // 0. Builder compactSource safety tests (ASI, token spacing, template literals, string folding)
  {
    const asiSample = 'function f(){return\n{a:1}}\nconst o={a:1}\nconst b=2\nconst c=1/*\n*/const d=3';
    const asiOut = compactSource(asiSample);
    new vm.Script(asiOut);
    const fnAsi = new Function(asiOut + ';return [f(), o.a, b, c, d];');
    const asiRes = fnAsi();
    assert.equal(asiRes[0], undefined, 'compactSource must preserve ASI after return\\n{...}');
    assert.deepEqual(asiRes.slice(1), [1, 2, 1, 3], 'compactSource must preserve ASI after } and multiline /* */');

    const spaceSample = 'const r=(a,b,c)=>[a + +b, a - -b, a++ + b, typeof /foo/g, c ? .5 : 1, (1) .toString(), 1 .toString()];';
    const spaceOut = compactSource(spaceSample);
    new vm.Script(spaceOut);
    const rFn = new Function(spaceOut + ';return r(2,3,true);')();
    assert.deepEqual(rFn, [5, 5, 5, 'object', 0.5, '1', '1'], 'compactSource must preserve required token spaces and ternary decimals');

    const tplSample = 'const t=(x,y)=>`  keep\n  ${ x + y }  ` + `ok`;';
    const tplOut = compactSource(tplSample);
    new vm.Script(tplOut);
    assert.equal(new Function(tplOut + ';return t(2,3);')(), '  keep\n  5  ok', 'compactSource must preserve template literal whitespace verbatim');

    const foldSafe = compactSource("const s = 'a' +\n 'b' +\n 'c';");
    assert.ok(foldSafe.includes("'abc'"), `compactSource must fold adjacent same-quote strings, got: ${foldSafe}`);
    const foldUnsafe = compactSource("const n = 'a' + 'b'.length;");
    assert.ok(!foldUnsafe.includes("'ab'.length"), `compactSource must NOT fold string followed by .length: ${foldUnsafe}`);
    assert.equal(new Function(foldUnsafe + ';return n;')(), 'a1');

    // Release notes extractor tests
    const sampleChangelog = [
      '# Changelog',
      '',
      '## [v1.0.2] - 2026-11-27',
      '',
      '### Added',
      '- Feature A',
      '',
      '---',
      '',
      '## [1.0.1] - 2026-11-24',
      '',
      '### Fixed',
      '- Bug B'
    ].join('\n');
    assert.equal(extractReleaseNotes(sampleChangelog, 'v1.0.2'), '### Added\n- Feature A');
    assert.equal(extractReleaseNotes(sampleChangelog, '1.0.2'), '### Added\n- Feature A');
    assert.equal(extractReleaseNotes(sampleChangelog, 'v1.0.1'), '### Fixed\n- Bug B');
    assert.equal(extractReleaseNotes(sampleChangelog, 'v9.9.9'), '');

    // Safe trailing semicolon stripping before } while keeping for(;;){} and if(a);
    const semiSample = 'function fs1(){return 1;} function fs2(a){if(a);if(false)for(;;);return 2;}';
    const semiOut = compactSource(semiSample);
    new vm.Script(semiOut);
    assert.ok(semiOut.includes('return 1}'), `Expected trailing ; before } to strip, got: ${semiOut}`);
    assert.ok(semiOut.includes('if(a);') && semiOut.includes('for(;;);'), `Expected control ; preserved, got: ${semiOut}`);
    assert.deepEqual(new Function(semiOut + ';return [fs1(), fs2(true)];')(), [1, 2]);
  }

  let registeredPlugin = null;
  const coreCode = await fs.readFile(CORE_JS_PATH, 'utf8');
  const code = await fs.readFile(PLUGIN_JS_PATH, 'utf8');
  const sandbox = {
    DOMParser: MiniDOMParser,
    URLSearchParams,
    TextEncoder,
    btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    CrossPoint: {
      registerPlugin(fn) {
        registeredPlugin = fn;
      }
    }
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(coreCode, sandbox, { filename: 'core.js' });
  vm.runInNewContext(code, sandbox, { filename: 'plugin.js' });

  assert.equal(typeof registeredPlugin, 'function', 'CrossPoint.registerPlugin must be called synchronously');
  const sg = sandbox.__StoryGraphSync;
  assert.ok(sg, '__StoryGraphSync helper exports must exist');

  // 1. UTF-8 Base64 & pluginPath
  assert.equal(sg.pluginPath('/.crosspoint/plugins/storygraph-sync/', '/storygraph-map.json'),
    '/.crosspoint/plugins/storygraph-sync/storygraph-map.json');
  const roundTrip = Buffer.from(sg.utf8ToBase64('Café — 日本語'), 'base64').toString('utf8');
  assert.equal(roundTrip, 'Café — 日本語');

  // 2. Cookie parsing, serialization & rotation
  const cm = sg.parseCookieHeader('_storygraph_session=s1; remember_user_token=r1; cf_clearance=cf1');
  assert.equal(cm._storygraph_session, 's1');
  assert.equal(cm.remember_user_token, 'r1');
  assert.equal(cm.cf_clearance, 'cf1');

  // 2a. Smart-paste cookie formats (Cookie-Editor JSON, Netscape cookies.txt, cURL, DevTools prefix)
  const ceJson = sg.parseCookieHeader(JSON.stringify([
    { name: '_storygraph_session', value: 'ce_sess', domain: 'app.thestorygraph.com' },
    { name: 'cf_clearance', value: 'ce_cf', domain: '.thestorygraph.com' },
    { name: 'unrelated', value: 'skip_me', domain: '.example.com' }
  ]));
  assert.deepEqual({ ...ceJson }, { _storygraph_session: 'ce_sess', cf_clearance: 'ce_cf' });

  const devtoolsPrefixed = sg.parseCookieHeader('  cookie: "_storygraph_session=dt_sess; remember_user_token=dt_rem"  ');
  assert.deepEqual({ ...devtoolsPrefixed }, { _storygraph_session: 'dt_sess', remember_user_token: 'dt_rem' });

  const curlH = sg.parseCookieHeader("curl 'https://app.thestorygraph.com/' -H 'accept: text/html' -H 'cookie: _storygraph_session=curl_1; cf_clearance=curl_cf'");
  assert.deepEqual({ ...curlH }, { _storygraph_session: 'curl_1', cf_clearance: 'curl_cf' });

  const curlB = sg.parseCookieHeader('curl https://app.thestorygraph.com/ -b "_storygraph_session=curl_b1; cf_clearance=curl_b2"');
  assert.deepEqual({ ...curlB }, { _storygraph_session: 'curl_b1', cf_clearance: 'curl_b2' });

  const netscapeTxt = sg.parseCookieHeader([
    '# Netscape HTTP Cookie File',
    '#HttpOnly_app.thestorygraph.com\tFALSE\t/\tTRUE\t1893456000\t_storygraph_session\tns_sess',
    '.thestorygraph.com\tTRUE\t/\tTRUE\t1893456000\tcf_clearance\tns_cf',
    '.otherdomain.com\tTRUE\t/\tFALSE\t1893456000\tother\tskip'
  ].join('\n'));
  assert.deepEqual({ ...netscapeTxt }, { _storygraph_session: 'ns_sess', cf_clearance: 'ns_cf' });
  const rotated = sg.mergeSetCookieHeaders(cm, [
    ['Content-Type', 'text/javascript'],
    ['Set-Cookie', '_storygraph_session=s2; path=/; HttpOnly']
  ]);
  assert.equal(rotated.changed, true);
  assert.equal(rotated.map._storygraph_session, 's2');
  assert.equal(rotated.map.remember_user_token, 'r1');
  const serialized = sg.serializeCookieMap(rotated.map);
  assert.ok(serialized.includes('cookies_popup_seen=yes'));
  assert.ok(serialized.includes('_storygraph_session=s2'));

  // 2b. Header sizing, cookie trimming & 502/target helpers
  const smallHeaders = {
    Accept: 'text/javascript',
    'Accept-Encoding': 'gzip',
    Cookie: 'cookies_popup_seen=yes; _storygraph_session=s2; _ga=GA1.2.999'
  };
  assert.equal(
    sg.measureHeaderBytes(smallHeaders),
    ('Accept'.length + 'text/javascript'.length + 4) +
      ('Accept-Encoding'.length + 'gzip'.length + 4) +
      ('Cookie'.length + smallHeaders.Cookie.length + 4)
  );
  const passThroughHdrs = sg.fitHeadersForCrossInk(smallHeaders, {
    _storygraph_session: 's2',
    _ga: 'GA1.2.999'
  });
  assert.equal(passThroughHdrs.Cookie, smallHeaders.Cookie, 'Headers under 3900 B must pass through untouched');

  const bloatedMap = {
    _storygraph_session: 'sess_keep',
    remember_user_token: 'rem_keep',
    cf_clearance: 'cf_keep',
    __cf_bm: 'cfbm_keep',
    _ga: 'x'.repeat(2200),
    _gid: 'y'.repeat(2000)
  };
  const essentialCookieStr = sg.serializeEssentialCookies(bloatedMap);
  assert.ok(essentialCookieStr.includes('_storygraph_session=sess_keep'));
  assert.ok(essentialCookieStr.includes('remember_user_token=rem_keep'));
  assert.ok(essentialCookieStr.includes('cf_clearance=cf_keep'));
  assert.ok(essentialCookieStr.includes('__cf_bm=cfbm_keep'));
  assert.ok(!essentialCookieStr.includes('_ga='));
  assert.ok(!essentialCookieStr.includes('_gid='));

  const trimmedHdrs = sg.fitHeadersForCrossInk(
    {
      Accept: 'text/javascript',
      'Accept-Encoding': 'gzip',
      Cookie: sg.serializeCookieMap(bloatedMap)
    },
    bloatedMap
  );
  assert.ok(sg.measureHeaderBytes(trimmedHdrs) <= 4096);
  assert.ok(trimmedHdrs.Cookie.includes('_storygraph_session=sess_keep'));
  assert.ok(trimmedHdrs.Cookie.includes('cf_clearance=cf_keep'));
  assert.ok(!trimmedHdrs.Cookie.includes('_ga='));

  const hugeEssentialMap = { _storygraph_session: 'z'.repeat(4200), cf_clearance: 'cf1' };
  assert.throws(
    () => sg.fitHeadersForCrossInk({ Cookie: sg.serializeCookieMap(hugeEssentialMap) }, hugeEssentialMap),
    /4 KB limit/
  );

  assert.equal(sg.isRelay502Error(Object.assign(new Error('fail'), { status: 502 })), true);
  assert.equal(sg.isRelay502Error(new Error('/api/relay 502: relay failed; large bodies need /api/fetch')), true);
  assert.equal(sg.isRelay502Error(new Error('/api/fetch: HTTP 403')), false);
  assert.equal(sg.isRelay502Error(null), false);

  assert.equal(
    sg.didBookReachProgressTarget({ status: 'currently-reading', lastReachedPercent: 89 }, { usePages: false, progressValue: 89, devicePercent: 89 }),
    true
  );
  assert.equal(
    sg.didBookReachProgressTarget({ status: 'currently-reading', lastReachedPercent: 88 }, { usePages: false, progressValue: 89, devicePercent: 89 }),
    false
  );
  assert.equal(
    sg.didBookReachProgressTarget({ status: 'currently-reading', lastReachedPages: 345, lastReachedPercent: 83 }, { usePages: true, progressValue: 345, devicePercent: 83 }),
    true
  );
  assert.equal(
    sg.didBookReachProgressTarget({ status: 'currently-reading', lastReachedPages: null, lastReachedPercent: 84 }, { usePages: true, progressValue: 345, devicePercent: 83 }),
    true
  );
  assert.equal(
    sg.didBookReachProgressTarget({ status: 'currently-reading', lastReachedPages: 166, lastReachedPercent: 40 }, { usePages: true, progressValue: 345, devicePercent: 83 }),
    false
  );
  assert.equal(
    sg.didBookReachProgressTarget({ status: 'read', lastReachedPercent: 0 }, { usePages: false, progressValue: 100, devicePercent: 100 }),
    true
  );

  // 2c. Human-readable date formatting helpers
  assert.equal(sg.formatHumanDate('2026-10-19'), 'October 19, 2026');
  assert.equal(sg.formatHumanDate('2026-10-21'), 'October 21, 2026');
  assert.equal(sg.formatHumanDate('2026-11-02'), 'November 2, 2026');
  assert.equal(sg.formatHumanDate('2026-01-05'), 'January 5, 2026');
  assert.equal(sg.formatHumanDate(''), '');
  assert.equal(sg.formatHumanDate(null), '');
  assert.equal(sg.formatHumanDate('October 19, 2026'), 'October 19, 2026');

  assert.equal(
    sg.formatHumanDateRange('2026-10-19', '2026-10-21'),
    'October 19 → October 21, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('2026-10-31', '2026-11-02'),
    'October 31 → November 2, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('2025-12-30', '2026-01-02'),
    'December 30, 2025 → January 2, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('2026-10-30', '2026-10-30'),
    'October 30, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('', '2026-10-30'),
    'October 30, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('2026-10-30', ''),
    'October 30, 2026'
  );
  assert.equal(
    sg.formatHumanDateRange('', '', '2026-10-25'),
    'October 25, 2026'
  );

  // 3. events.jsonl reduction & compaction against real Phase 0 output
  const sampleJsonl = [
    '{"e":"reader.session","id":"bc-1","ts":1795220387,"vars":{"book":"/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub","document":"312e1b92000000000000000000000001","duration_seconds":"67","end_progress_bp":"8876","progress_scale":"10000"}}',
    '{"e":"reader.exit","id":"bc-2","ts":1795220387,"vars":{"book":"/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub","percent":"89"}}',
    '{"e":"reader.session","id":"bc-3","ts":1795220476,"vars":{"book":"/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub","document":"b55812a3000000000000000000000002","duration_seconds":"64","end_progress_bp":"8331","progress_scale":"10000"}}',
    '{"e":"reader.exit","id":"bc-4","ts":1795220476,"vars":{"book":"/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub","percent":"83"}}',
    '{"e":"reader.exit","id":"bc-5","ts":1795220510,"vars":{"book":"/Books/Light Novels/Sample Series/Sample Series Vol. 9 - Author Gamma.epub","percent":"81"}}',
    '{corrupt trailing line'
  ].join('\n');

  const reduced = sg.reduceEventsJsonl(sampleJsonl);
  assert.equal(reduced.size, 3);
  const laws = reduced.get('/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub');
  assert.equal(laws.percent, 89);
  assert.equal(laws.durationSeconds, 67);
  assert.equal(laws.documentHash, '312e1b92000000000000000000000001');
  assert.equal(reduced.get('/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub').percent, 83);
  assert.equal(reduced.get('/Books/Light Novels/Sample Series/Sample Series Vol. 9 - Author Gamma.epub').percent, 81);

  const compacted = sg.compactEventsJsonl(sampleJsonl);
  assert.equal(compacted.trim().split('\n').length, 3);
  const reReduced = sg.reduceEventsJsonl(compacted);
  assert.equal(reReduced.get(laws.sdPath).percent, 89);
  assert.equal(reReduced.get(laws.sdPath).documentHash, '312e1b92000000000000000000000001');
  assert.equal(sg.compactEventsJsonl(''), '\n');

  const withoutLaws = sg.removeBookFromEventsJsonl(
    compacted,
    '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub'
  );
  const reducedWithoutLaws = sg.reduceEventsJsonl(withoutLaws);
  assert.equal(reducedWithoutLaws.size, 2);
  assert.equal(reducedWithoutLaws.has('/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub'), false);
  assert.equal(reducedWithoutLaws.get('/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub').percent, 83);

  // 3a. Trailing 0% reader.exit after finishing a book in /Books/ must NOT overwrite 100% session progress
  assert.equal(sg.computePercentFromVars({ end_progress_bp: '25', progress_scale: '10000' }), 1);
  assert.equal(sg.computePercentFromVars({ end_progress_bp: '0', progress_scale: '10000' }), 0);
  const vol10Path = '/Books/Light Novels/Sample Series/Sample Series Vol. 10 - Author Gamma.epub';
  const vol10TrailingZeroJsonl = [
    JSON.stringify({
      e: 'reader.session',
      id: 'v10-s1',
      ts: 1795308180,
      vars: { book: vol10Path, start_progress_bp: '3800', end_progress_bp: '10000', progress_scale: '10000', duration_seconds: '8687' }
    }),
    JSON.stringify({
      e: 'reader.exit',
      id: 'v10-e1',
      ts: 1795308186,
      vars: { book: vol10Path, percent: '0' }
    })
  ].join('\n');
  const vol10Reduced = sg.reduceEventsJsonl(vol10TrailingZeroJsonl).get(vol10Path);
  assert.equal(vol10Reduced.percent, 100, 'Trailing 0% reader.exit must not overwrite 100% reader.session');
  assert.equal(vol10Reduced.finished, true);
  const vol10Compacted = sg.compactEventsJsonl(vol10TrailingZeroJsonl);
  assert.equal(sg.reduceEventsJsonl(vol10Compacted).get(vol10Path).percent, 100);

  // Invariant 1 & 2: Non-zero exit decrease ignored, moved paths coalesced in reduceEventsJsonl, and history-aware compaction
  const nonZeroDropJsonl = [
    JSON.stringify({ e: 'reader.session', id: 'inv1-1', ts: 1795308100, vars: { book: '/Books/Sub/Alpha.epub', document: 'doc-alpha-1', end_progress_bp: '10000', progress_scale: '10000', duration_seconds: '500' } }),
    JSON.stringify({ e: 'reader.exit', id: 'inv1-2', ts: 1795308110, vars: { book: '/Books/Sub/Alpha.epub', percent: '95' } }),
    JSON.stringify({ e: 'reader.exit', id: 'inv1-3', ts: 1795308120, vars: { book: '/Read/Alpha.epub', document: 'doc-alpha-1', percent: '2' } })
  ].join('\n');
  const inv1Map = sg.reduceEventsJsonl(nonZeroDropJsonl);
  assert.equal(inv1Map.size, 1, 'Moved book events in events.jsonl must coalesce into 1 entry');
  assert.equal(inv1Map.get('/Read/Alpha.epub')?.percent, 100, 'Non-zero exit decrease must not downgrade 100% finished progress');
  assert.equal(inv1Map.get('/Read/Alpha.epub')?.finished, true);
  assert.equal(inv1Map.get('/Read/Alpha.epub')?.durationSeconds, 500);

  const lowOutbox = JSON.stringify({ e: 'reader.exit', id: 'inv2-1', ts: 1795308200, vars: { book: '/Books/Sub/Beta.epub', percent: '10' } });
  const higherHist = {
    version: 1,
    books: {
      '/Books/Sub/Beta.epub': {
        days: {
          '2026-11-22': { date: '2026-11-22', startPercent: 10, endPercent: 100, durationSeconds: 900, sessions: 1, syncedToJournal: false, seenIds: [] }
        }
      }
    }
  };
  const inv2Compacted = sg.compactEventsJsonl(lowOutbox, higherHist);
  assert.equal(sg.reduceEventsJsonl(inv2Compacted).get('/Books/Sub/Beta.epub')?.percent, 100, 'compactEventsJsonl must preserve 100% from reading-history.json');

  const drainJsonl = [
    JSON.stringify({ e: 'reader.session', id: 'dr-1', ts: 1795308200, vars: { book: '/Books/Sub/Beta.epub', end_progress_bp: '10000', progress_scale: '10000', duration_seconds: '900' } }),
    JSON.stringify({ e: 'reader.exit', id: 'dr-2', ts: 1795308210, vars: { book: '/Books/IgnoredBook.epub', percent: '15' } }),
    JSON.stringify({ e: 'reader.exit', id: 'dr-3', ts: 1795308220, vars: { book: '/Books/DoneManual.epub', percent: '85' } }),
    JSON.stringify({ e: 'reader.exit', id: 'dr-4', ts: 1795308230, vars: { book: '/Books/BrandNewZero.epub', percent: '0' } })
  ].join('\n');
  const drainMap = {
    books: {
      '/Books/DoneManual.epub': { bookId: 'b-done', sdPath: '/Books/DoneManual.epub', status: 'read' }
    },
    ignored: {
      '/Books/IgnoredBook.epub': { sdPath: '/Books/IgnoredBook.epub' }
    }
  };
  const drainedPartial = sg.compactEventsJsonl(drainJsonl, higherHist, { mapData: drainMap, drainArchived: true });
  const drainedPartialMap = sg.reduceEventsJsonl(drainedPartial);
  assert.equal(drainedPartialMap.size, 1, 'drainArchived must drain archived, ignored, and Read books');
  assert.equal(drainedPartialMap.has('/Books/BrandNewZero.epub'), true, 'drainArchived must keep unlinked 0% book not yet in reading-history.json');
  const drainedAll = sg.compactEventsJsonl(
    JSON.stringify({ e: 'reader.session', id: 'dr-1', ts: 1795308200, vars: { book: '/Books/Sub/Beta.epub', end_progress_bp: '10000', progress_scale: '10000', duration_seconds: '900' } }),
    higherHist,
    { mapData: drainMap, drainArchived: true }
  );
  assert.equal(drainedAll, '\n', 'drainArchived must shrink events.jsonl to 1 B when all books are safely archived');

  const zeroReadEvents = sg.reduceEventsJsonl([
    sampleJsonl,
    '{"e":"reader.exit","id":"bc-z1","ts":1795225600,"vars":{"book":"/Read/Mystery Example - Author Delta.epub","percent":"0"}}'
  ].join('\n'));
  const mergedBackfill = sg.mergeBackfillIntoEvents(zeroReadEvents, {
    version: 1,
    books: {
      '/Read/Mystery Example - Author Delta.epub': {
        sdPath: '/Read/Mystery Example - Author Delta.epub',
        title: 'Mystery Example',
        author: 'Author Delta',
        percent: 100,
        rawPercent: 92,
        finished: true,
        durationSeconds: 10051,
        pagesTurned: 452,
        sessions: 23,
        startDate: '2026-10-28',
        lastDate: '2026-10-20',
        lastReadTs: 1792497600
      },
      '/Read/Fantasy Example - Author Epsilon.epub': {
        sdPath: '/Read/Fantasy Example - Author Epsilon.epub',
        title: 'Fantasy Example',
        author: 'Author Epsilon',
        percent: 100,
        rawPercent: 100,
        finished: true,
        durationSeconds: 297,
        pagesTurned: 14,
        sessions: 1,
        lastDate: '2026-10-19',
        lastReadTs: 1792411200
      },
      '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub': {
        sdPath: '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub',
        percent: 55,
        durationSeconds: 210,
        pagesTurned: 9,
        lastDate: '2026-10-20',
        lastReadTs: 1792497600
      }
    }
  });
  assert.equal(mergedBackfill.size, 5);
  const spMerged = mergedBackfill.get('/Read/Mystery Example - Author Delta.epub');
  assert.equal(spMerged.percent, 100);
  assert.equal(spMerged.finished, true);
  assert.equal(spMerged.durationSeconds, 10051);
  assert.equal(spMerged.pagesTurned, 452);
  assert.equal(spMerged.startDate, '2026-10-28');
  assert.equal(spMerged.lastDate, '2026-10-20');
  const alchMerged = mergedBackfill.get('/Read/Fantasy Example - Author Epsilon.epub');
  assert.equal(alchMerged.percent, 100);
  assert.equal(alchMerged.pagesTurned, 14);
  const lawsMerged = mergedBackfill.get('/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub');
  assert.equal(lawsMerged.percent, 89, 'Active higher events.jsonl percent must not be downgraded by backfill');
  assert.equal(lawsMerged.durationSeconds, 210);
  assert.equal(lawsMerged.lastDate, '2026-10-20');

  // 3b. Books moved to /Read/ after an older backfill must be treated as 100% finished
  assert.equal(sg.isReadFolderPath('/Read/foo.epub'), true);
  assert.equal(sg.isReadFolderPath('/Books/foo.epub'), false);
  const vol9FinishTs = Math.floor(Date.UTC(2026, 10, 21, 12, 0, 0) / 1000);
  const vol9Events = sg.reduceEventsJsonl(
    JSON.stringify({
      e: 'reader.exit',
      id: '7757f0e3-1',
      ts: vol9FinishTs,
      vars: {
        book: '/Read/Sample Series Vol. 9 - Author Gamma.epub',
        percent: '0'
      }
    })
  );
  const vol9MergedMap = sg.mergeBackfillIntoEvents(vol9Events, {
    version: 1,
    books: {
      '/Books/Light Novels/Sample Series/Sample Series Vol. 9 - Author Gamma.epub': {
        sdPath: '/Books/Light Novels/Sample Series/Sample Series Vol. 9 - Author Gamma.epub',
        title: 'Sample Series Vol. 9',
        author: 'Author Gamma',
        percent: 81,
        rawPercent: 81,
        finished: false,
        durationSeconds: 15231,
        pagesTurned: 919,
        sessions: 9,
        startDate: '2026-11-19',
        lastDate: '2026-11-20',
        lastReadTs: Math.floor(Date.UTC(2026, 10, 20, 12, 0, 0) / 1000)
      }
    }
  });
  const vol9Merged = vol9MergedMap.get('/Read/Sample Series Vol. 9 - Author Gamma.epub');
  assert.ok(vol9Merged, 'Vol. 9 should remain keyed at its live /Read/ path');
  assert.equal(vol9Merged.percent, 100, 'Moved /Read/ book with 0% cache reset must show 100% (not 81% from older backfill)');
  assert.equal(vol9Merged.finished, true);
  assert.equal(vol9Merged.durationSeconds, 15231);
  assert.equal(vol9Merged.pagesTurned, 919);
  assert.equal(vol9Merged.startDate, '2026-11-19');
  assert.equal(vol9Merged.lastDate, '2026-11-21', 'Finish date should use the newer live /Read/ date when backfill was unfinished');

  // 4. Move-resilient mapping lookup
  const mapData = {
    books: {
      '/Books/Author Alpha/Sample Non-Fiction A - Author Alpha.epub': {
        bookId: 'book-daily-laws',
        title: 'Sample Non-Fiction A',
        author: 'Author Alpha',
        sdPath: '/Books/Author Alpha/Sample Non-Fiction A - Author Alpha.epub',
        documentHash: '312e1b92000000000000000000000001'
      }
    }
  };
  const foundMoved = sg.findMappingForBook(mapData, laws);
  assert.ok(foundMoved);
  assert.equal(foundMoved.migrated, true);
  assert.equal(foundMoved.entry.bookId, 'book-daily-laws');

  // 5. Book ID parser & form builder
  assert.equal(sg.parseBookIdInput('https://app.thestorygraph.com/books/abc-123?ref=1'), 'abc-123');
  assert.equal(sg.parseBookIdInput('abc-123'), 'abc-123');
  assert.equal(sg.parseBookIdInput('bad id with spaces'), null);
  const bodyParams = new URLSearchParams(sg.buildProgressFormBody({
    bookId: 'book-1',
    csrf: 'tok',
    progressValue: 208,
    progressType: 'pages',
    bookNumOfPages: 416
  }));
  assert.equal(bodyParams.get('read_status[progress_number]'), '208');
  assert.equal(bodyParams.get('read_status[progress_type]'), 'pages');
  assert.equal(bodyParams.get('read_status[book_num_of_pages]'), '416');
  assert.equal(bodyParams.get('authenticity_token'), 'tok');

  // 5a-dates. StoryGraph date-sync pure helpers
  assert.deepEqual({ ...sg.parseIsoDateParts('2026-10-19') }, {
    year: 2026,
    month: 10,
    day: 19,
    iso: '2026-10-19'
  });
  assert.deepEqual({ ...sg.parseIsoDateParts('2026/11/02') }, {
    year: 2026,
    month: 11,
    day: 2,
    iso: '2026-11-02'
  });
  assert.equal(sg.parseIsoDateParts('not-a-date'), null);
  assert.equal(sg.parseIsoDateParts('2026-13-01'), null);

  assert.equal(sg.parseStoryGraphDisplayDate('Finished Nov 21, 2026\n Click to edit'), '2026-11-21');
  assert.equal(sg.parseStoryGraphDisplayDate('Started Oct 29, 2026'), '2026-10-29');
  assert.equal(sg.parseStoryGraphDisplayDate('Finished Sept 3, 2026'), '2026-09-03');
  assert.equal(sg.parseStoryGraphDisplayDate('Finished November 15, 2026'), '2026-11-15');
  assert.equal(sg.parseStoryGraphDisplayDate('Add read date'), null);

  const clampedReadDates = sg.resolveBookTargetDates(
    { startDate: '2026-10-28', lastDate: '2026-10-20' },
    'read'
  );
  assert.equal(clampedReadDates.startDate.iso, '2026-10-20');
  assert.equal(clampedReadDates.finishDate.iso, '2026-10-20');

  const singleDateRead = sg.resolveBookTargetDates({ startDate: '', lastDate: '2026-10-30' }, 'read');
  assert.equal(singleDateRead.startDate.iso, '2026-10-30');
  assert.equal(singleDateRead.finishDate.iso, '2026-10-30');

  const crDates = sg.resolveBookTargetDates({ startDate: '', lastDate: '2026-11-11' }, 'currently-reading');
  assert.equal(crDates.startDate.iso, '2026-11-11');
  assert.equal(crDates.finishDate, null);

  const readInstParams = new URLSearchParams(sg.buildReadInstanceDateBody({
    bookId: '00000000-0000-4000-8000-000000000001',
    readInstanceId: '100000001',
    csrf: 'tok-ri',
    startDate: '2026-11-09',
    finishDate: '2026-11-15'
  }));
  assert.equal(readInstParams.get('_method'), 'patch');
  assert.equal(readInstParams.get('authenticity_token'), 'tok-ri');
  assert.equal(readInstParams.get('read_instance[start_day]'), '9');
  assert.equal(readInstParams.get('read_instance[start_month]'), '11');
  assert.equal(readInstParams.get('read_instance[start_year]'), '2026');
  assert.equal(readInstParams.get('read_instance[day]'), '15');
  assert.equal(readInstParams.get('read_instance[month]'), '11');
  assert.equal(readInstParams.get('read_instance[year]'), '2026');
  assert.equal(readInstParams.get('book_id'), '00000000-0000-4000-8000-000000000001');
  assert.equal(readInstParams.get('read_instance_id'), '100000001');
  assert.equal(readInstParams.get('commit'), 'Update');

  const journalParams = new URLSearchParams(sg.buildStartJournalDateBody({
    bookId: 'ebe7ae78',
    journalEntryId: 'b6a7de43',
    csrf: 'tok-je',
    startDate: '2026-11-11'
  }));
  assert.equal(journalParams.get('_method'), 'patch');
  assert.equal(journalParams.get('authenticity_token'), 'tok-je');
  assert.equal(journalParams.get('journal_entry[day]'), '11');
  assert.equal(journalParams.get('journal_entry[month]'), '11');
  assert.equal(journalParams.get('journal_entry[year]'), '2026');
  assert.equal(journalParams.get('book_id'), 'ebe7ae78');
  assert.equal(journalParams.get('journal_entry_id'), 'b6a7de43');
  assert.equal(journalParams.get('commit'), 'Update');

  const dateCandidates = sg.getDateSyncCandidateRows([
    {
      sdPath: '/r1.epub',
      startDate: '2026-10-19',
      lastDate: '2026-10-21',
      mapping: { bookId: 'b1', status: 'read' }
    },
    {
      sdPath: '/r2.epub',
      startDate: '2026-10-19',
      lastDate: '2026-10-21',
      mapping: { bookId: 'b2', status: 'read', lastSyncedStartDate: '2026-10-19', lastSyncedFinishDate: '2026-10-21' }
    },
    {
      sdPath: '/c1.epub',
      startDate: '2026-10-20',
      lastDate: '2026-11-21',
      mapping: { bookId: 'b3', status: 'currently-reading', lastSyncedStartDate: '2026-11-21' }
    },
    {
      sdPath: '/c2.epub',
      startDate: '2026-10-31',
      lastDate: '2026-11-21',
      mapping: { bookId: 'b4', status: 'rereading', lastSyncedStartDate: '2026-10-31' }
    }
  ]);
  assert.deepEqual(
    dateCandidates.map((r) => r.sdPath),
    ['/r1.epub', '/c1.epub']
  );

  // 5b. SD Library helper unit tests
  assert.equal(sg.isBookFileEntry({ name: 'Book - Author.epub', isDirectory: false, isEpub: true }), true);
  assert.equal(sg.isBookFileEntry({ name: 'Manga.xtc', isDirectory: false, isEpub: false }), true);
  assert.equal(sg.isBookFileEntry({ name: 'My Clippings.txt', isDirectory: false, isEpub: false }), false);
  assert.equal(sg.isBookFileEntry({ name: 'sleep.bmp', isDirectory: false, isEpub: false }), false);
  assert.equal(sg.isBookFileEntry({ name: 'autorun.inf', isDirectory: false, isEpub: false }), false);
  assert.equal(sg.isBookFileEntry({ name: '.hidden.epub', isDirectory: false, isEpub: true }), false);
  assert.equal(sg.isBookFileEntry({ name: 'Books', isDirectory: true, isEpub: false }), false);
  assert.equal(sg.joinSdPath('/', 'Books'), '/Books');
  assert.equal(sg.joinSdPath('/Books/', '/Non-Fiction/'), '/Books/Non-Fiction');
  assert.equal(sg.parentSdPath('/'), '/');
  assert.equal(sg.parentSdPath('/Books'), '/');
  assert.equal(sg.parentSdPath('/Books/Non-Fiction/'), '/Books');
  const sortedEntries = sg.filterAndSortSdEntries([
    { name: 'sleep.bmp', isDirectory: false, isEpub: false },
    { name: 'Dune.epub', isDirectory: false, isEpub: true },
    { name: '.crosspoint', isDirectory: true, isEpub: false },
    { name: 'Read', isDirectory: true, isEpub: false },
    { name: 'My Clippings.txt', isDirectory: false, isEpub: false },
    { name: 'Books', isDirectory: true, isEpub: false }
  ]);
  assert.deepEqual(
    Array.from(sortedEntries, (e) => e.name),
    ['Books', 'Read', 'Dune.epub']
  );

  // 6. HTML parsers + Mock CrossInk server integration
  const { server, virtualFiles, sgState } = createMockServer({ live: false });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  try {
    const pluginsRes = await (await fetch(`${base}/api/plugins`)).json();
    assert.equal(pluginsRes[0].name, 'storygraph-sync');
    assert.equal(pluginsRes[0].mount, 'files');

    // Verify 403 on /.crosspoint/ download & 500 on /delete inside plugin space
    const dlForbidden = await fetch(`${base}/download?path=/.crosspoint/recent.json`);
    assert.equal(dlForbidden.status, 403);
    const delPlugin = await fetch(`${base}/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'path=/.crosspoint/plugins/storygraph-sync/tmp-fetch.html'
    });
    assert.equal(delPlugin.status, 500);

    // Fetch homepage via /api/fetch -> tmp-fetch.html -> /plugin?file=tmp-fetch.html
    const fetchHome = await (await fetch(`${base}/api/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        url: 'https://app.thestorygraph.com/',
        dest: '/.crosspoint/plugins/storygraph-sync/tmp-fetch.html',
        headers: {}
      })
    })).json();
    assert.equal(fetchHome.status, 200);
    const homeHtml = await (await fetch(`${base}/plugin?name=storygraph-sync&file=tmp-fetch.html`)).text();
    const homeParsed = sg.parseStoryGraphHomepage(homeHtml);
    assert.equal(homeParsed.csrf, 'mock-csrf-token-123');
    assert.equal(homeParsed.currentReads.length, 2);
    assert.equal(homeParsed.currentReads[0].bookId, 'book-daily-laws');
    assert.equal(homeParsed.currentReads[0].coverUrl, 'https://cdn.thestorygraph.com/cover-daily-laws');

    // normalizeCoverUrl validation & rejection of logos/avatars/unsafe schemes
    assert.equal(sg.normalizeCoverUrl('https://cdn.thestorygraph.com/abc123'), 'https://cdn.thestorygraph.com/abc123');
    assert.equal(sg.normalizeCoverUrl('/cover-rel.jpg'), 'https://app.thestorygraph.com/cover-rel.jpg');
    assert.equal(sg.normalizeCoverUrl('https://assets.thestorygraph.com/assets/logo-no-text-123.png'), '');
    assert.equal(sg.normalizeCoverUrl('//evil.example/x.jpg'), '');
    assert.equal(sg.normalizeCoverUrl('javascript:alert(1)'), '');
    assert.equal(sg.normalizeCoverUrl('data:image/png;base64,AAAA'), '');

    // Relay GET on large homepage must trigger 502 overflow
    const relayLarge = await fetch(`${base}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        method: 'GET',
        url: 'https://app.thestorygraph.com/'
      })
    });
    assert.equal(relayLarge.status, 502);

    // Search parsing (audiobook excluded by default, included when flag=true)
    await fetch(`${base}/api/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        url: 'https://app.thestorygraph.com/browse?search_term=',
        dest: '/.crosspoint/plugins/storygraph-sync/tmp-fetch.html',
        headers: {}
      })
    });
    const searchHtml = await (await fetch(`${base}/plugin?name=storygraph-sync&file=tmp-fetch.html`)).text();
    const searchParsedNoAudio = sg.parseStoryGraphSearch(searchHtml, false);
    assert.equal(searchParsedNoAudio.results.length, 2);
    assert.equal(searchParsedNoAudio.results[0].coverUrl, 'https://cdn.thestorygraph.com/cover-daily-laws');
    assert.equal(sg.parseStoryGraphSearch(searchHtml, true).results.length, 3);

    // Book page parsing
    await fetch(`${base}/api/fetch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        url: 'https://app.thestorygraph.com/books/book-daily-stoic',
        dest: '/.crosspoint/plugins/storygraph-sync/tmp-fetch.html',
        headers: {}
      })
    });
    const bookHtml = await (await fetch(`${base}/plugin?name=storygraph-sync&file=tmp-fetch.html`)).text();
    const bookParsed = sg.parseStoryGraphBookPage(bookHtml, 'book-daily-stoic');
    assert.equal(bookParsed.status, 'currently-reading');
    assert.equal(bookParsed.coverUrl, 'https://cdn.thestorygraph.com/cover-book-daily-stoic');
    assert.equal(bookParsed.progressType, 'pages');
    assert.equal(bookParsed.bookNumOfPages, 416);
    assert.equal(bookParsed.lastReachedPages, 166);
    assert.equal(bookParsed.startJournalEntryId, 'je-stoic-1');
    assert.equal(bookParsed.startedDate, '2026-10-29');

    const ogFallbackParsed = sg.parseStoryGraphBookPage(
      '<html><head><meta property="og:image" content="https://cdn.thestorygraph.com/og-fallback-1"></head><body>' +
        '<img alt="Your profile picture" src="https://cdn.thestorygraph.com/profile-pic">' +
        '<img src="https://assets.thestorygraph.com/assets/logo-no-text-1.png">' +
        '</body></html>',
      'book-og'
    );
    assert.equal(ogFallbackParsed.coverUrl, 'https://cdn.thestorygraph.com/og-fallback-1');

    const pulledWithCover = { bookId: 'book-og', status: 'currently-reading' };
    const pulledCoverRes = sg.applyPulledBookState(pulledWithCover, {
      bookId: 'book-og',
      status: 'currently-reading',
      coverUrl: 'https://cdn.thestorygraph.com/og-fallback-1'
    });
    assert.equal(pulledCoverRes.changed, true);
    assert.ok(pulledCoverRes.changes.includes('cover'));
    assert.equal(pulledWithCover.coverUrl, 'https://cdn.thestorygraph.com/og-fallback-1');

    const readParsed = sg.parseStoryGraphBookPage(
      '<html><head><meta name="csrf-token" content="c1"></head><body><h3>Vol 3</h3>' +
        '<button class="read-status-label">read</button>' +
        '<a data-method="get" href="/edit-read-instance-from-book?book_id=00000001&amp;read_instance_id=100000001"><p>Finished Nov 15, 2026</p></a>' +
        '</body></html>',
      '00000001'
    );
    assert.equal(readParsed.status, 'read');
    assert.equal(readParsed.readInstanceId, '100000001');
    assert.equal(readParsed.finishedDate, '2026-11-15');

    // /api/plugin-fs rejects 0-byte body and accepts JSON
    const emptyForm = new FormData();
    emptyForm.append('file', new Blob([]), 'data');
    const emptyRes = await fetch(
      `${base}/api/plugin-fs?plugin=storygraph-sync&path=${encodeURIComponent('/.crosspoint/plugins/storygraph-sync/storygraph-map.json')}`,
      { method: 'POST', body: emptyForm }
    );
    assert.equal(emptyRes.status, 400);

    const mapForm = new FormData();
    mapForm.append('file', new Blob([Buffer.from(JSON.stringify(mapData), 'utf8')]), 'data');
    const okWrite = await fetch(
      `${base}/api/plugin-fs?plugin=storygraph-sync&path=${encodeURIComponent('/.crosspoint/plugins/storygraph-sync/storygraph-map.json')}`,
      { method: 'POST', body: mapForm }
    );
    assert.equal(okWrite.status, 200);

    // Relay POST update-progress -> CSRF check + Set-Cookie rotation
    const badPost = await fetch(`${base}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        method: 'POST',
        url: 'https://app.thestorygraph.com/update-progress',
        headers: { 'X-CSRF-Token': 'wrong' },
        body: 'authenticity_token=wrong'
      })
    });
    assert.equal(badPost.headers.get('X-Relay-Status'), '422');

    // Relay POST without Accept-Encoding: gzip overflows 32 KB -> 502; with gzip succeeds -> 200 + Set-Cookie rotation
    const noGzipPost = await fetch(`${base}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        method: 'POST',
        url: 'https://app.thestorygraph.com/update-progress',
        headers: { 'X-CSRF-Token': 'mock-csrf-token-123' },
        body: sg.buildProgressFormBody({
          bookId: 'book-daily-laws',
          csrf: 'mock-csrf-token-123',
          progressValue: 88,
          progressType: 'percentage',
          bookNumOfPages: 464
        })
      })
    });
    assert.equal(noGzipPost.status, 502);

    const hugeHeaderPost = await fetch(`${base}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        method: 'POST',
        url: 'https://app.thestorygraph.com/update-progress',
        headers: {
          'Accept-Encoding': 'gzip',
          'X-CSRF-Token': 'mock-csrf-token-123',
          Cookie: '_storygraph_session=s1; _ga=' + 'x'.repeat(4200)
        },
        body: sg.buildProgressFormBody({
          bookId: 'book-daily-laws',
          csrf: 'mock-csrf-token-123',
          progressValue: 89,
          progressType: 'percentage',
          bookNumOfPages: 464
        })
      })
    });
    assert.equal(hugeHeaderPost.status, 502);

    const goodPost = await fetch(`${base}/api/relay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        plugin: 'storygraph-sync',
        method: 'POST',
        url: 'https://app.thestorygraph.com/update-progress',
        headers: {
          'Accept-Encoding': 'gzip',
          'X-CSRF-Token': 'mock-csrf-token-123'
        },
        body: sg.buildProgressFormBody({
          bookId: 'book-daily-laws',
          csrf: 'mock-csrf-token-123',
          progressValue: 89,
          progressType: 'percentage',
          bookNumOfPages: 464
        })
      })
    });
    assert.equal(goodPost.headers.get('X-Relay-Status'), '200');
    assert.equal(sgState.books['book-daily-laws'].lastReachedPercent, 89);
    const hdrPairs = JSON.parse(goodPost.headers.get('X-Relay-Headers'));
    assert.equal(sg.mergeSetCookieHeaders(cm, hdrPairs).map._storygraph_session, 'rotated_sess_999');

    // 7. v0.2.0 helpers: getPendingSyncRows & Sign-In helpers
    const pendingRows = sg.getPendingSyncRows([
      { sdPath: '/a.epub', devicePercent: 50, mapping: { bookId: 'b1', status: 'currently-reading', lastSyncedPercent: 40 } },
      { sdPath: '/b.epub', devicePercent: 60, mapping: { bookId: 'b2', status: 'currently-reading', lastSyncedPercent: 60 } },
      { sdPath: '/c.epub', devicePercent: null, mapping: { bookId: 'b3', status: 'currently-reading', lastSyncedPercent: 10 } },
      { sdPath: '/d.epub', devicePercent: 25, mapping: null },
      { sdPath: '/Read/done.epub', devicePercent: 0, mapping: { bookId: 'b4', status: 'currently-reading', lastSyncedPercent: 100 } },
      { sdPath: '/Read/read.epub', devicePercent: 40, mapping: { bookId: 'b5', status: 'read', lastSyncedPercent: 100 } }
    ]);
    assert.equal(pendingRows.length, 1);
    assert.equal(pendingRows[0].sdPath, '/a.epub');

    // 7a. Unsynced journal sessions count as pending even when % is unchanged (but never for Read / 0% / unlinked)
    const journalPending = sg.getPendingSyncRows([
      { sdPath: '/j1.epub', devicePercent: 60, unsyncedJournalCount: 1, mapping: { bookId: 'j1', status: 'currently-reading', lastSyncedPercent: 60 } },
      { sdPath: '/j2.epub', devicePercent: 60, unsyncedJournalCount: 0, mapping: { bookId: 'j2', status: 'currently-reading', lastSyncedPercent: 60 } },
      { sdPath: '/j3.epub', devicePercent: 100, unsyncedJournalCount: 2, mapping: { bookId: 'j3', status: 'read', lastSyncedPercent: 100 } },
      { sdPath: '/j4.epub', devicePercent: 0, unsyncedJournalCount: 1, mapping: { bookId: 'j4', status: 'currently-reading', lastSyncedPercent: 0 } },
      { sdPath: '/j5.epub', devicePercent: 30, unsyncedJournalCount: 1, mapping: null }
    ]);
    assert.deepEqual(journalPending.map((r) => r.sdPath), ['/j1.epub']);

    // 7b. UI filter/classify/sort helper unit tests
    const uiRowsSample = [
      {
        key: '/read.epub',
        sdPath: '/read.epub',
        title: 'Alpha Finished',
        author: 'Author A',
        devicePercent: 100,
        lastReadTs: 1794000000,
        startDate: '2026-10-19',
        lastDate: '2026-10-21',
        mapping: { bookId: 'b-read', status: 'read', lastSyncedPercent: 100, lastSyncedStartDate: '2026-10-19', lastSyncedFinishDate: '2026-10-21' }
      },
      {
        key: '/uptodate.epub',
        sdPath: '/uptodate.epub',
        title: 'Beta Current',
        author: 'Author B',
        devicePercent: 50,
        lastReadTs: 1794500000,
        startDate: '2026-10-25',
        lastDate: '2026-10-30',
        mapping: { bookId: 'b-cur', status: 'currently-reading', lastSyncedPercent: 50, lastSyncedStartDate: '2026-10-25' }
      },
      {
        key: '/needssync.epub',
        sdPath: '/needssync.epub',
        title: 'Zeta Needs Sync',
        author: 'Author C',
        devicePercent: 75,
        lastReadTs: 1794200000,
        startDate: '2026-10-20',
        lastDate: '2026-11-21',
        mapping: { bookId: 'b-ns', status: 'currently-reading', lastSyncedPercent: 40 }
      },
      {
        key: '/unlinked.epub',
        sdPath: '/unlinked.epub',
        title: 'Gamma Unlinked',
        author: 'Author D',
        devicePercent: 20,
        lastReadTs: 1794600000,
        mapping: null
      }
    ];
    assert.equal(sg.classifyBookRow(uiRowsSample[0]), 'read');
    assert.equal(sg.classifyBookRow(uiRowsSample[1]), 'reading');
    assert.equal(sg.classifyBookRow(uiRowsSample[3]), 'unlinked');
    assert.equal(sg.isRowNeedsSync(uiRowsSample[1]), false);
    assert.equal(sg.isRowNeedsSync(uiRowsSample[2]), true);
    assert.equal(sg.isRowNeedsDateSync(uiRowsSample[0]), false);
    assert.equal(sg.isRowNeedsDateSync(uiRowsSample[2]), true);
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'all', sort: 'smart' }).map((r) => r.key),
      ['/needssync.epub', '/uptodate.epub', '/unlinked.epub', '/read.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'reading', sort: 'recent' }).map((r) => r.key),
      ['/uptodate.epub', '/needssync.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'needs-sync' }).map((r) => r.key),
      ['/needssync.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'read' }).map((r) => r.key),
      ['/read.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'unlinked' }).map((r) => r.key),
      ['/unlinked.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'all', query: 'author b' }).map((r) => r.key),
      ['/uptodate.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'all', sort: 'title' }).map((r) => r.key),
      ['/read.epub', '/uptodate.epub', '/unlinked.epub', '/needssync.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows(uiRowsSample, { filter: 'all', sort: 'progress' }).map((r) => r.key),
      ['/read.epub', '/needssync.epub', '/uptodate.epub', '/unlinked.epub']
    );
    const dnfRowSample = {
      key: '/dnf.epub',
      sdPath: '/dnf.epub',
      title: 'Delta DNF',
      author: 'Author E',
      devicePercent: 30,
      lastReadTs: 1794100000,
      mapping: { bookId: 'b-dnf', status: 'did-not-finish', lastSyncedPercent: 30 }
    };
    assert.equal(sg.classifyBookRow(dnfRowSample), 'dnf');
    assert.deepEqual(
      sg.filterAndSortBookRows([...uiRowsSample, dnfRowSample], { filter: 'reading' }).map((r) => r.key),
      ['/needssync.epub', '/uptodate.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows([...uiRowsSample, dnfRowSample], { filter: 'dnf' }).map((r) => r.key),
      ['/dnf.epub']
    );

    const toReadRowSample = {
      key: '/tbr.epub',
      sdPath: '/To-Read/TBR Book.epub',
      title: 'Epsilon TBR',
      author: 'Author T',
      devicePercent: 0,
      lastReadTs: 1794000000,
      mapping: { bookId: 'b-tbr', status: 'to-read', lastSyncedPercent: null }
    };
    assert.equal(sg.classifyBookRow(toReadRowSample), 'to-read');
    assert.equal(sg.isRowNeedsSync(toReadRowSample), false);
    assert.deepEqual(
      sg.filterAndSortBookRows([...uiRowsSample, toReadRowSample], { filter: 'reading' }).map((r) => r.key),
      ['/needssync.epub', '/uptodate.epub']
    );
    assert.deepEqual(
      sg.filterAndSortBookRows([...uiRowsSample, toReadRowSample], { filter: 'to-read' }).map((r) => r.key),
      ['/tbr.epub']
    );
    assert.equal(sg.getSdFolderStatusHint('/To-Read/Book.epub'), 'to-read');
    assert.equal(sg.getSdFolderStatusHint('/TBR/Book.epub'), 'to-read');

    const spThin = sg.computeBookSpineStyle({ key: '/a.epub', bookId: 'b-thin', title: 'Thin Book', totalPages: 120 });
    const spThick = sg.computeBookSpineStyle({ key: '/a.epub', bookId: 'b-thick', title: 'Thick Book', totalPages: 640 });
    const spSame = sg.computeBookSpineStyle({ key: '/a.epub', bookId: 'b-thin', title: 'Thin Book', totalPages: 120 });
    assert.deepEqual(spThin, spSame, 'computeBookSpineStyle must be deterministic');
    assert.equal(spThin.width, 28);
    assert.equal(spThick.width, 38);
    assert.ok(spThin.height >= 114 && spThin.height <= 136);
    assert.ok(spThin.bg.startsWith('#') && spThin.foil.startsWith('#'));
    assert.ok([0, 1, 2].includes(spThin.variant));

    assert.equal(sg.resolveBookPageCount({ mapping: { pageCount: 416 } }), 416);
    assert.equal(sg.resolveBookPageCount({ mapping: { totalPages: 320 } }), 320);
    assert.equal(sg.resolveBookPageCount({ pageCount: 250 }), 250);
    assert.equal(sg.resolveBookPageCount({ totalPages: 180 }), 180);
    assert.equal(sg.resolveBookPageCount({ pageCount: 0, totalPages: -5 }), 0);
    assert.equal(sg.resolveBookPageCount(null), 0);

    const spFromMap = sg.computeBookSpineStyle({ key: '/m.epub', bookId: 'b-map', title: 'Mapped Thick', mapping: { pageCount: 600 } });
    assert.equal(spFromMap.width, 38, 'computeBookSpineStyle must read mapping.pageCount');

    const ptUnknown = sg.computeBookPageThickness(0);
    assert.deepEqual({ ...ptUnknown }, { pages: 0, shelfPx: 7, casePx: 4, listPx: 3, isEstimated: true });
    assert.deepEqual({ ...sg.computeBookPageThickness(null) }, { ...ptUnknown });

    const ptShort = sg.computeBookPageThickness(80);
    const ptMed = sg.computeBookPageThickness(350);
    const ptChunky = sg.computeBookPageThickness(450);
    const ptLong = sg.computeBookPageThickness(1000);
    const ptMax = sg.computeBookPageThickness(1200);
    const ptOver = sg.computeBookPageThickness(2400);
    assert.deepEqual({ ...ptShort }, { pages: 80, shelfPx: 6, casePx: 4, listPx: 3, isEstimated: false });
    assert.equal(ptMed.shelfPx, 11);
    assert.equal(ptChunky.shelfPx, 13);
    assert.equal(ptLong.shelfPx, 18);
    assert.deepEqual({ ...ptMax }, { pages: 1200, shelfPx: 20, casePx: 11, listPx: 7, isEstimated: false });
    assert.equal(ptOver.shelfPx, ptMax.shelfPx, 'computeBookPageThickness must clamp at 1200 pages');
    assert.equal(ptOver.casePx, ptMax.casePx);
    assert.ok(ptShort.shelfPx < ptMed.shelfPx && ptMed.shelfPx < ptChunky.shelfPx && ptChunky.shelfPx < ptLong.shelfPx && ptLong.shelfPx <= ptMax.shelfPx);

    const parsedBookPageFallback = sg.parseStoryGraphBookPage(
      '<html><body><h3>Read Edition</h3><span class="read-status-label">Read</span>' +
        '<p>25 pages read</p>' +
        '<p>' + 'Long description '.repeat(15) + ' 999 pages</p>' +
        '<p class="text-sm">416 pages • hardcover</p></body></html>',
      'book-read-fb'
    );
    assert.equal(parsedBookPageFallback.bookNumOfPages, 416, 'parseStoryGraphBookPage must fall back to edition <p> page count when form input is absent');

    // 7b2. v1.0.6 helpers: serializePluginJson, sort modes, missing meta, finish years, and reading stats
    const smallObj = { version: 1, books: { a: { title: 'Short' } } };
    assert.equal(sg.serializePluginJson(smallObj), JSON.stringify(smallObj, null, 2));
    const largeObj = { version: 1, books: {} };
    for (let i = 0; i < 60; i++) largeObj.books[`/Books/Sample-${i}.epub`] = { title: `Book ${i}`, author: 'Author', pageCount: 300 };
    const compactOut = sg.serializePluginJson(largeObj, 1024);
    assert.equal(compactOut.includes('\n'), false, 'serializePluginJson must switch to compact JSON above threshold');
    assert.deepEqual(JSON.parse(compactOut), largeObj);

    const sortPool = [
      { key: '/b1', title: 'Alpha', author: 'Zed', mapping: { bookId: '1', status: 'read', pageCount: 220, coverUrl: 'https://cdn.thestorygraph.com/c1' } },
      { key: '/b2', title: 'Beta', author: 'Amy', mapping: { bookId: '2', status: 'currently-reading', pageCount: 640 } },
      { key: '/b3', title: 'Gamma', author: 'Bob', mapping: { bookId: '3', status: 'read', pageCount: 0, coverUrl: 'https://cdn.thestorygraph.com/c3' } },
      { key: '/b4', title: 'Delta', author: 'Cara', mapping: null }
    ];
    assert.deepEqual(sg.filterAndSortBookRows(sortPool, { sort: 'pages-desc' }).map((r) => r.key), ['/b2', '/b1', '/b4', '/b3']);
    assert.deepEqual(sg.filterAndSortBookRows(sortPool, { sort: 'pages-asc' }).map((r) => r.key), ['/b1', '/b2', '/b4', '/b3']);
    assert.deepEqual(sg.filterAndSortBookRows(sortPool, { sort: 'author' }).map((r) => r.key), ['/b2', '/b3', '/b4', '/b1']);
    assert.deepEqual(sg.getMissingMetaRows(sortPool).map((r) => r.key), ['/b2', '/b3']);

    const yearRowsSample = [
      { key: '/y1', mapping: { status: 'read', lastSyncedFinishDate: '2026-03-14', pageCount: 320 } },
      { key: '/y2', mapping: { status: 'read', lastSyncedFinishDate: '2025-11-02', pageCount: 400 } },
      { key: '/y3', mapping: { status: 'read', pageCount: 200 } }
    ];
    const yrGrp = sg.groupReadRowsByYear(yearRowsSample);
    assert.deepEqual([...yrGrp.years], ['2026', '2025']);
    assert.equal(yrGrp.hasUndated, true);
    assert.deepEqual({ ...yrGrp.counts }, { all: 3, '2026': 1, '2025': 1, undated: 1 });

    const statsRows = [
      { key: '/s1.epub', sdPath: '/s1.epub', devicePercent: 100, mapping: { bookId: 'b1', status: 'read', pageCount: 320, lastSyncedFinishDate: '2026-03-14' } },
      { key: '/s2.epub', sdPath: '/s2.epub', devicePercent: 50, mapping: { bookId: 'b2', status: 'currently-reading', pageCount: 400 } },
      { key: '/s3.epub', sdPath: '/s3.epub', devicePercent: 100, mapping: { bookId: 'b3', status: 'read', pageCount: 250, lastSyncedFinishDate: '2025-12-20' } }
    ];
    const statsHist = {
      version: 1,
      books: {
        '/s1.epub': {
          sessions: [
            { sessionId: 'st1', recordType: 'reading_session', date: '2026-03-12', startPercent: 0, endPercent: 40, durationSeconds: 1800, syncStatus: 'synced' },
            { sessionId: 'st2', recordType: 'reading_session', date: '2026-03-13', startPercent: 40, endPercent: 70, durationSeconds: 1200, syncStatus: 'synced' },
            { sessionId: 'st3', recordType: 'reading_session', date: '2026-03-14', startPercent: 70, endPercent: 100, durationSeconds: 900, syncStatus: 'synced' },
            { sessionId: 'st-skip', recordType: 'reading_session', date: '2026-03-15', startPercent: 100, endPercent: 100, durationSeconds: 600, syncStatus: 'skipped' }
          ]
        },
        '/s3.epub': {
          sessions: [
            { sessionId: 'st4', recordType: 'reading_session', date: '2025-12-19', startPercent: 0, endPercent: 50, durationSeconds: 1000, syncStatus: 'synced' },
            { sessionId: 'st5', recordType: 'reading_session', date: '2025-12-20', startPercent: 50, endPercent: 100, durationSeconds: 1100, syncStatus: 'synced' }
          ]
        }
      }
    };
    const stats2026 = sg.computeReadingStats(statsRows, statsHist, { year: '2026', todayIso: '2026-03-15' });
    assert.equal(stats2026.booksRead, 1);
    assert.equal(stats2026.pagesRead, 520, '2026 pagesRead must include 320 finished + 50% of 400 current');
    assert.equal(stats2026.totalSeconds, 3900, 'Skipped session must not count toward totalSeconds');
    assert.equal(stats2026.sessionCount, 3);
    assert.equal(stats2026.currentStreak, 3, 'Yesterday-active 3-day run (Mar 12-14) must count as active streak on Mar 15');
    assert.equal(stats2026.bestStreak, 3);
    assert.equal(stats2026.months[2].seconds, 3900);
    assert.equal(stats2026.months[2].booksFinished, 1);
    const statsAll = sg.computeReadingStats(statsRows, statsHist, { year: 'all', todayIso: '2026-03-15' });
    assert.equal(statsAll.booksRead, 2);
    assert.equal(statsAll.totalSeconds, 6000);

    const manualPageEntry = { bookId: 'b-man', status: 'currently-reading', pageCount: 777, manualPageCount: true };
    const pulledOverManual = sg.applyPulledBookState(manualPageEntry, {
      bookId: 'b-man',
      status: 'currently-reading',
      bookNumOfPages: 320,
      progressType: 'percentage',
      lastReachedPercent: 25
    });
    assert.equal(manualPageEntry.pageCount, 777, 'applyPulledBookState must respect manualPageCount override');
    assert.equal(pulledOverManual.changed, true);

    // 7c. Per-day reading history, StoryGraph journal parser & CrossPoint Sync import helpers
    assert.equal(sg.parseStoryGraphJournalDate('2 January 2025 Edit'), '2025-01-02');
    assert.equal(sg.parseStoryGraphJournalDate('20 October 2026'), '2026-10-20');
    assert.equal(sg.parseStoryGraphJournalDate('November 21, 2026'), '2026-11-21');
    assert.equal(sg.parseStoryGraphJournalDate('No date here'), null);

    const parsedJournal = sg.parseStoryGraphJournalPage(
      '<html><body><span class="journal-entry-panes">' +
        '<div class="mb-3"><div class="col-span-4"><div class="mb-4"><p class="font-semibold">19 October 2026 <a href="/journal_entries/j1/edit">Edit</a></p></div><div class="mt-2"><span>Started reading</span></div></div></div>' +
        '<div class="mb-3"><div class="col-span-4"><div class="mb-4"><p class="font-semibold">20 October 2026 <a href="/journal_entries/j2/edit">Edit</a></p></div><div class="mt-2"><div class="inline">20%</div><p>(93 pages out of 464)</p></div></div></div>' +
        '</span></body></html>'
    );
    assert.equal(parsedJournal.entries.length, 2);
    assert.equal(parsedJournal.entries[0].date, '2026-10-19');
    assert.equal(parsedJournal.entries[0].isStatus, true);
    assert.equal(parsedJournal.entries[1].date, '2026-10-20');
    assert.equal(parsedJournal.entries[1].isStatus, false);
    assert.equal(parsedJournal.entries[1].percent, 20);
    assert.equal(parsedJournal.entries[1].pages, 93);

    assert.equal(sg.isJournalDayAlreadyOnStoryGraph(parsedJournal.entries, '2026-10-19', 10, false), false);
    assert.equal(sg.isJournalDayAlreadyOnStoryGraph(parsedJournal.entries, '2026-10-20', 20, false), true);
    assert.equal(sg.isJournalDayAlreadyOnStoryGraph(parsedJournal.entries, '2026-10-20', 25, false), false);
    assert.equal(sg.isJournalDayAlreadyOnStoryGraph(parsedJournal.entries, '2026-10-20', 93, true), true);

    const datedBody = new URLSearchParams(sg.buildDatedProgressFormBody({
      bookId: 'book-1',
      csrf: 'tok-j',
      date: '2026-10-22',
      progressValue: 255,
      progressType: 'pages',
      bookNumOfPages: 464,
      lastReachedPages: 93,
      lastReachedPercent: 20,
      note: '45m read on CrossPoint',
      returnTo: 'https://app.thestorygraph.com/books/book-1'
    }));
    assert.equal(datedBody.get('progress_update_date[day]'), '22');
    assert.equal(datedBody.get('progress_update_date[month]'), '10');
    assert.equal(datedBody.get('progress_update_date[year]'), '2026');
    assert.equal(datedBody.get('progress_number'), '255');
    assert.equal(datedBody.get('progress_type'), 'pages');
    assert.equal(datedBody.get('note'), '45m read on CrossPoint');

    const day1Noon = Math.floor(Date.UTC(2026, 9, 20, 12, 0, 0) / 1000);
    const day2Noon = Math.floor(Date.UTC(2026, 9, 22, 12, 0, 0) / 1000);
    const histSampleJsonl = [
      JSON.stringify({ e: 'reader.session', id: 'h1', ts: day1Noon, vars: { book: '/b.epub', start_progress_bp: '1000', end_progress_bp: '2000', progress_scale: '10000', duration_seconds: '600' } }),
      JSON.stringify({ e: 'reader.session', id: 'h2', ts: day1Noon + 60, vars: { book: '/b.epub', start_progress_bp: '2000', end_progress_bp: '3500', progress_scale: '10000', duration_seconds: '900' } }),
      JSON.stringify({ e: 'reader.exit', id: 'h3', ts: day2Noon, vars: { book: '/b.epub', percent: '55', duration_seconds: '120' } })
    ].join('\n');
    const hist1 = sg.mergeEventsIntoHistory({ version: 1, books: {} }, histSampleJsonl);
    assert.equal(hist1.changed, true);
    const bDays = sg.getBookHistoryDays(hist1.history, { sdPath: '/b.epub' });
    assert.equal(bDays.length, 2);
    assert.equal(bDays[0].date, '2026-10-20');
    assert.equal(bDays[0].startPercent, 10);
    assert.equal(bDays[0].endPercent, 35);
    assert.equal(bDays[0].durationSeconds, 1500);
    assert.equal(bDays[0].sessions, 2);
    assert.equal(bDays[1].date, '2026-10-22');
    assert.equal(bDays[1].endPercent, 55);

    const hist2 = sg.mergeEventsIntoHistory(hist1.history, histSampleJsonl);
    assert.equal(hist2.changed, false, 'Re-merging same event IDs must be strictly idempotent');
    const compactedLine = sg.compactEventsJsonl(histSampleJsonl);
    const hist3 = sg.mergeEventsIntoHistory(hist2.history, compactedLine);
    assert.equal(
      sg.getBookHistoryDays(hist3.history, { sdPath: '/b.epub' })[0].durationSeconds,
      1500,
      'Compacted line must preserve multi-day history and never overwrite higher duration'
    );

    const readZeroPath = '/Read/Sample Series Vol. 9 - Author Gamma.epub';
    const staleSeedHist = {
      version: 1,
      books: {
        [readZeroPath]: {
          days: {
            '2026-11-21': {
              date: '2026-11-21',
              startPercent: null,
              endPercent: 0,
              durationSeconds: 0,
              sessions: 0,
              syncedToJournal: false,
              seenIds: ['7757f0e3-1']
            }
          }
        }
      }
    };
    assert.equal(sg.getBookHistoryDays(staleSeedHist, { sdPath: readZeroPath }).length, 0, 'Empty 0%/0s history days must be excluded from UI list');
    const cleanedHist = sg.mergeEventsIntoHistory(
      staleSeedHist,
      JSON.stringify({ e: 'reader.exit', id: '7757f0e3-2', ts: Math.floor(Date.UTC(2026, 10, 21, 12, 0, 0) / 1000), vars: { book: readZeroPath, percent: '0' } })
    );
    assert.equal(cleanedHist.changed, true, 'Stale 0%/0s history placeholder must be pruned');
    assert.equal(sg.getBookHistoryDays(cleanedHist.history, { sdPath: readZeroPath }).length, 0);
    assert.equal(cleanedHist.history.books[readZeroPath], undefined);

    const movedHist = sg.mergeEventsIntoHistory(
      { version: 1, books: {} },
      JSON.stringify({ e: 'reader.session', id: 'mv-1', ts: day1Noon, vars: { book: '/Books/Sub/MovedBook - Author.epub', percent: '45', duration_seconds: '600' } })
    ).history;
    const movedDays = sg.getBookHistoryDays(movedHist, { sdPath: '/Read/MovedBook - Author.epub' });
    assert.equal(movedDays.length, 1, 'getBookHistoryDays must find history after moving EPUB into /Read/');
    assert.equal(movedDays[0].endPercent, 45);

    const bfDisplayMulti = sg.getBookDisplayHistoryDays(
      { version: 1, books: {} },
      {
        sdPath: '/Read/Sample Series Vol. 9.epub',
        startDate: '2026-11-19',
        lastDate: '2026-11-21',
        devicePercent: 100,
        durationSeconds: 17820,
        pagesTurned: 1141,
        sessions: 11,
        mapping: { status: 'read', lastSyncedStartDate: '2026-11-19' }
      }
    );
    assert.equal(bfDisplayMulti.length, 2, 'Backfilled multi-day finished book must show start + summary entries');
    assert.equal(bfDisplayMulti[0].date, '2026-11-19');
    assert.equal(bfDisplayMulti[0].isStartMilestone, true);
    assert.equal(bfDisplayMulti[1].date, '2026-11-21');
    assert.equal(bfDisplayMulti[1].endPercent, 100);
    assert.equal(bfDisplayMulti[1].durationSeconds, 17820);
    assert.equal(bfDisplayMulti[1].pagesTurned, 1141);
    assert.equal(bfDisplayMulti[1].sessions, 11);

    const bfDisplaySingle = sg.getBookDisplayHistoryDays(
      { version: 1, books: {} },
      {
        sdPath: '/Read/SameDay.epub',
        startDate: '2026-11-15',
        lastDate: '2026-11-15',
        devicePercent: 100,
        durationSeconds: 3600,
        pagesTurned: 200,
        sessions: 2,
        mapping: { status: 'read' }
      }
    );
    assert.equal(bfDisplaySingle.length, 1, 'Same-day finished book must show 1 summary entry');
    assert.equal(bfDisplaySingle[0].date, '2026-11-15');

    const cpImport = sg.importSessionHistoryPayload(
      { version: 1, books: {} },
      {
        sessions: [
          {
            id: 'cp-1',
            document: 'hash123',
            end_time: Math.floor(Date.UTC(2026, 9, 15, 12, 0, 0) / 1000),
            start_progress_bp: 0,
            end_progress_bp: 4200,
            progress_scale: 10000,
            duration_seconds: 1800
          }
        ]
      },
      [{ sdPath: '/Books/Imported.epub', documentHash: 'hash123', title: 'Imported' }]
    );
    assert.equal(cpImport.importedSessions, 1);
    assert.equal(cpImport.importedBooks, 1);
    assert.equal(sg.getBookHistoryDays(cpImport.history, { sdPath: '/Books/Imported.epub' })[0].endPercent, 42);

    // 7c. parseSessionHistoryText & flexible CrossPoint Sync / JSONL / fenced formats
    const lineA = JSON.stringify({ e: 'reader.session', id: 'p-1', ts: day1Noon, vars: { book: '/Books/Imported.epub', percent: '25', duration_seconds: '300' } });
    const lineB = JSON.stringify({ e: 'reader.exit', id: 'p-2', ts: day2Noon, vars: { book: '/Books/Imported.epub', percent: '60', duration_seconds: '420' } });
    const parsedJsonl = sg.parseSessionHistoryText(lineA + '\n' + lineB);
    assert.equal(Array.isArray(parsedJsonl) && parsedJsonl.length, 2, 'Multi-line JSONL should parse into array');
    const parsedSingleLineConcat = sg.parseSessionHistoryText(lineA + ' ' + lineB);
    assert.equal(Array.isArray(parsedSingleLineConcat) && parsedSingleLineConcat.length, 2, 'Space-concatenated objects (single-line paste) must parse');
    const parsedFenced = sg.parseSessionHistoryText('\uFEFF```json\n' + JSON.stringify({ sessions: [{ book: '/Books/Imported.epub', date: '2026-10-19', percent: 33 }] }) + '\n```');
    assert.equal(parsedFenced.sessions.length, 1);
    assert.throws(() => sg.parseSessionHistoryText('not json at all'), /Invalid session history JSON/);
    assert.throws(() => sg.parseSessionHistoryText('{"a": 1'), /incomplete\/truncated/);

    const rawEventsImp = sg.importSessionHistoryPayload(
      { version: 1, books: {} },
      parsedSingleLineConcat,
      [{ sdPath: '/Books/Imported.epub', title: 'Imported' }]
    );
    assert.equal(rawEventsImp.importedSessions, 2);
    assert.equal(sg.getBookHistoryDays(rawEventsImp.history, { sdPath: '/Books/Imported.epub' })[0].endPercent, 25);
    assert.equal(sg.getBookHistoryDays(rawEventsImp.history, { sdPath: '/Books/Imported.epub' })[1].endPercent, 60);

    const nestedBooksImp = sg.importSessionHistoryPayload(
      { version: 1, books: {} },
      {
        books: [
          {
            title: 'Imported',
            sessions: [
              { ended_at: '2026-10-19T12:00:00Z', progress: 35, duration: 600 },
              { timestamp: Math.floor(Date.UTC(2026, 9, 20, 12, 0, 0)), progressPercent: 70, seconds: 900 }
            ]
          }
        ]
      },
      [{ sdPath: '/Books/Imported.epub', title: 'Imported' }]
    );
    assert.equal(nestedBooksImp.importedSessions, 2);
    assert.equal(sg.getBookHistoryDays(nestedBooksImp.history, { sdPath: '/Books/Imported.epub' })[0].endPercent, 35);
    assert.equal(sg.getBookHistoryDays(nestedBooksImp.history, { sdPath: '/Books/Imported.epub' })[1].endPercent, 70);

    const rsFileImp = sg.importSessionHistoryPayload(
      { version: 1, books: {} },
      {
        reading_sessions: [
          { path: '/OtherFolder/Imported.epub', endedAt: '2026-10-21', end_pct: 88, duration_sec: 500 }
        ]
      },
      [{ sdPath: '/Books/Imported.epub', title: 'Imported' }]
    );
    assert.equal(rsFileImp.importedSessions, 1);
    assert.equal(sg.getBookHistoryDays(rsFileImp.history, { sdPath: '/Books/Imported.epub' })[0].endPercent, 88);

    // 7c. Ignore / unignore pure helpers (exact sdPath, moved normFilename, documentHash)
    const ignMap = { version: 1, books: {} };
    assert.equal(sg.isBookIgnored(ignMap, { sdPath: '/Samples/Guide.epub' }), false);
    assert.equal(
      sg.ignoreBookInMap(ignMap, {
        sdPath: '/Samples/Guide.epub',
        title: 'User Guide',
        author: 'CrossInk',
        documentHash: 'hash_guide_1'
      }),
      true
    );
    assert.equal(sg.isBookIgnored(ignMap, { sdPath: '/Samples/Guide.epub' }), true);
    assert.equal(sg.isBookIgnored(ignMap, { sdPath: '/Docs/Guide.epub' }), true, 'normFilename fallback matches moved book');
    assert.equal(sg.isBookIgnored(ignMap, { sdPath: '/Other/Renamed.epub', documentHash: 'hash_guide_1' }), true, 'documentHash fallback matches');
    assert.equal(sg.unignoreBookInMap(ignMap, { sdPath: '/Docs/Guide.epub' }), true);
    assert.equal(sg.isBookIgnored(ignMap, { sdPath: '/Samples/Guide.epub', documentHash: 'hash_guide_1' }), false);

    // 7d. Skipped session invariants & applyPulledBookState / isRowNeedsSync
    const skipRow = {
      sdPath: '/Books/SkipTest.epub',
      devicePercent: 45,
      mapping: {
        bookId: 'book-skip-1',
        status: 'read',
        lastSyncedPercent: 45,
        lastJournalCleanedAt: '2026-11-20T00:00:00.000Z',
        lastJournalCleanedBookId: 'book-skip-1'
      }
    };
    const rawSkipHist = {
      version: 2,
      books: {
        '/Books/SkipTest.epub': {
          sessions: [
            {
              sessionId: 's-synced',
              recordType: 'reading_session',
              date: '2026-11-18',
              startPercent: 0,
              endPercent: 45,
              durationSeconds: 1200,
              syncStatus: 'synced',
              journalEntryId: 'je-1'
            },
            {
              sessionId: 's-skipped',
              recordType: 'reading_session',
              date: '2026-11-19',
              startPercent: 45,
              endPercent: 60,
              durationSeconds: 30,
              syncStatus: 'skipped'
            }
          ]
        }
      }
    };
    const clonedSkip = sg.cloneHistoryData(rawSkipHist);
    assert.equal(clonedSkip.books['/Books/SkipTest.epub'].sessions[1].syncStatus, 'skipped');
    assert.equal(sg.getUnsyncedJournalSessions(clonedSkip, skipRow).length, 0, 'Skipped session must not be queued');
    const skipDays = sg.getBookHistoryDays(clonedSkip, skipRow);
    assert.equal(skipDays.length, 1, 'Skipped session day must be excluded from aggregated days');
    assert.equal(skipDays[0].endPercent, 45);
    assert.equal(skipDays[0].durationSeconds, 1200);
    const remergedSkip = sg.mergeEventsIntoHistory(
      clonedSkip,
      JSON.stringify({ e: 'reader.session', id: 's-skipped', ts: 1795100000, vars: { book: '/Books/SkipTest.epub', percent: '0', duration_seconds: '5' } }) + '\n'
    );
    assert.equal(remergedSkip.history.books['/Books/SkipTest.epub'].sessions[1].syncStatus, 'skipped');
    skipRow.mapping.lastJournalCleanedWatermark = sg.computeBookJournalWatermark(clonedSkip, skipRow);
    assert.equal(sg.shouldSkipJournalCleanup(skipRow, clonedSkip), true, 'Read book with only synced + skipped sessions can skip cleanup');

    const pullMapEntry = {
      bookId: 'book-old',
      status: 'currently-reading',
      lastSyncedPercent: 20,
      pageCount: 300,
      trackingMode: 'percentage'
    };
    const pullRes1 = sg.applyPulledBookState(
      pullMapEntry,
      {
        bookId: 'book-old',
        status: 'paused',
        lastReachedPercent: null,
        lastReachedPages: 180,
        bookNumOfPages: 360,
        progressType: 'pages',
        startedDate: '2026-11-10',
        finishedDate: null
      },
      '2026-12-01T00:00:00.000Z'
    );
    assert.equal(pullRes1.changed, true);
    assert.equal(pullMapEntry.status, 'paused');
    assert.equal(pullMapEntry.lastSyncedPercent, 50);
    assert.equal(pullMapEntry.pageCount, 360);
    assert.equal(pullMapEntry.trackingMode, 'pages');
    assert.equal(pullMapEntry.lastSyncedStartDate, '2026-11-10');
    assert.equal(sg.formatStatusLabel('did-not-finish'), 'Did Not Finish');
    assert.equal(
      sg.isRowNeedsSync({ mapping: { bookId: 'b1', status: 'paused', lastSyncedPercent: 50 }, devicePercent: 80, unsyncedJournalCount: 1 }),
      false,
      'Paused books must not be queued in Sync All'
    );
    assert.equal(
      sg.isRowNeedsSync({ mapping: { bookId: 'b2', status: 'did-not-finish', lastSyncedPercent: 50 }, devicePercent: 80, unsyncedJournalCount: 1 }),
      false,
      'DNF books must not be queued in Sync All'
    );

    // 7e. Folder status hints & My Clippings parser/matcher/quote formatter
    assert.equal(sg.getSdFolderStatusHint('/Read/Book.epub'), 'read');
    assert.equal(sg.getSdFolderStatusHint('/Paused/Book.epub'), 'paused');
    assert.equal(sg.getSdFolderStatusHint('/DNF/Book.epub'), 'did-not-finish');
    assert.equal(sg.getSdFolderStatusHint('/Did Not Finish/Book.epub'), 'did-not-finish');
    assert.equal(sg.getSdFolderStatusHint('/Books/Book.epub'), null);

    const sampleClippings = [
      '\uFEFFThe Daily Stoic (Holiday, Ryan)',
      '- Your Highlight on Page 1 | November 11th: Title | Added on Thursday, November 12, 2026, 11:10 AM',
      '',
      '“When',
      '==========',
      'The Daily Stoic (Holiday, Ryan)',
      '- Your Highlight on Page 1 | November 11th: Title | Added on Thursday, November 12, 2026, 11:12 AM',
      '',
      '“When you are distressed, check your judgment.”',
      '==========',
      'The Daily Stoic (Holiday, Ryan)',
      '- Your Bookmark on Page 2 | Added on Thursday, November 12, 2026, 11:15 AM',
      '',
      'Bookmark',
      '==========',
      'Other Book (Author)',
      '- Your Highlight on Page 9 | Added on Friday, November 13, 2026, 09:00 AM',
      '',
      'Plain highlight without quotes.'
    ].join('\n') + '\n==========\n';
    const parsedClips = sg.parseMyClippings(sampleClippings);
    assert.equal(parsedClips.length, 2, 'parseMyClippings must collapse prefix retries and skip bookmarks');
    assert.equal(parsedClips[0].title, 'The Daily Stoic');
    assert.equal(parsedClips[0].author, 'Holiday, Ryan');
    assert.equal(parsedClips[0].page, 1);
    assert.equal(parsedClips[0].date, '2026-11-12');
    assert.equal(parsedClips[0].text, '“When you are distressed, check your judgment.”');
    assert.ok(parsedClips[0].clipId.startsWith('c-'));
    const matchedStoic = sg.matchClippingsForBook(parsedClips, { title: 'The Daily Stoic: 366 Meditations' });
    assert.equal(matchedStoic.length, 1);
    assert.equal(matchedStoic[0].clipId, parsedClips[0].clipId);

    const noteWithDurationAndQuotes = sg.formatSessionJournalNote(
      {
        startTime: 1795070000,
        endTime: 1795071200,
        durationSeconds: 1200,
        quotes: ['“Already quoted.”', 'Plain quote.']
      },
      true,
      'X4 Pro'
    );
    assert.ok(noteWithDurationAndQuotes.includes('20m read on X4 Pro'));
    assert.ok(noteWithDurationAndQuotes.includes('> “Already quoted.”'));
    assert.ok(noteWithDurationAndQuotes.includes('> "Plain quote."'));
    const noteQuotesOnly = sg.formatSessionJournalNote({ quotes: ['Plain quote.'] }, false, 'X4 Pro');
    assert.equal(noteQuotesOnly, '> "Plain quote."');

    // Quotes Browser pure helpers + device.json reader.session-only check
    const groupedClips = sg.filterAndGroupClippings(parsedClips, {
      query: 'distressed',
      rows: [{ key: '/Books/Daily Stoic.epub', title: 'The Daily Stoic: 366 Meditations', mapping: { bookId: 'sg-stoic' } }]
    });
    assert.equal(groupedClips.totalCount, 2);
    assert.equal(groupedClips.filteredCount, 1);
    assert.equal(groupedClips.groups.length, 1);
    assert.equal(groupedClips.groups[0].matchedRow?.mapping?.bookId, 'sg-stoic');
    const mdClips = sg.buildClippingsMarkdown(groupedClips.groups);
    assert.ok(
      mdClips.includes('# Reading Highlights & Quotes') &&
        mdClips.includes('## The Daily Stoic: 366 Meditations') &&
        mdClips.includes('> “When you are distressed, check your judgment.”'),
      `buildClippingsMarkdown must format grouped highlights cleanly, got: ${mdClips}`
    );
    const quotesBrowserRes = sg.renderQuotesBrowserHtml(parsedClips, {
      loaded: true,
      rows: [{ key: '/Books/Daily Stoic.epub', title: 'The Daily Stoic: 366 Meditations', mapping: { bookId: 'sg-stoic', postedClipIds: [] } }]
    });
    assert.ok(
      quotesBrowserRes.html.includes('sg-qgroup') &&
        quotesBrowserRes.html.includes('sg-qitem') &&
        quotesBrowserRes.html.includes('data-quotes-act="copy"') &&
        quotesBrowserRes.html.includes('data-quotes-act="post"'),
      'renderQuotesBrowserHtml must render grouped quote cards with Copy & Post buttons'
    );
    assert.ok(sg.renderPluginShellHtml().includes('id="sg-quotes-details"'), 'renderPluginShellHtml must include standalone Quotes Browser drawer');
    const devManifest = JSON.parse(await fs.readFile(path.join(__dirname, '..', 'storygraph-sync.crosspoint-plugin', 'device.json'), 'utf8'));
    assert.ok(
      devManifest.events && devManifest.events['reader.session'] && !devManifest.events['reader.exit'],
      'device.json must subscribe to reader.session only (avoiding duplicate reader.exit outbox writes)'
    );

    // 7b. Reading pace/ETA, yearly goals, current-read auto-match, cookie-free backup, CSV export, skipped pruning
    const paceRes = sg.computeBookReadingPace(
      { devicePercent: 50, durationSeconds: 3600, mapping: { status: 'currently-reading', pageCount: 300 } },
      [{ sessionId: 'ps1', startPercent: 0, endPercent: 50, durationSeconds: 3600, syncStatus: 'synced' }]
    );
    assert.ok(paceRes && paceRes.etaLabel === '~1h left', `Expected ~1h left, got ${paceRes && paceRes.etaLabel}`);
    assert.equal(paceRes.pagesPerHour, 150);
    assert.equal(sg.computeBookReadingPace({ devicePercent: 3, durationSeconds: 1800 }, []), null);
    assert.equal(sg.computeBookReadingPace({ devicePercent: 100, mapping: { status: 'read' } }, []), null);

    const goalMid = sg.computeYearlyGoalProgress(12, 24, '2026', new Date('2026-07-02T12:00:00Z'));
    assert.ok(goalMid && goalMid.pct === 50 && goalMid.paceLabel === 'On track', `Unexpected goal progress: ${JSON.stringify(goalMid)}`);
    const goalDone = sg.computeYearlyGoalProgress(25, 24, '2026', new Date('2026-07-02T12:00:00Z'));
    assert.ok(goalDone && goalDone.pct === 100 && goalDone.paceLabel === 'Goal reached!');
    const goalPast = sg.computeYearlyGoalProgress(8, 10, '2025', new Date('2026-07-02T12:00:00Z'));
    assert.ok(goalPast && goalPast.paceLabel === '2 short of goal');

    const crCandidates = [
      { bookId: 'sg-cr-1', title: 'Dune', author: 'Frank Herbert' },
      { bookId: 'sg-cr-2', title: 'The Pragmatic Programmer: Your Journey To Mastery', author: 'David Thomas, Andrew Hunt' }
    ];
    assert.equal(
      sg.findCurrentReadSuggestion({ title: 'Dune', author: 'Frank Herbert' }, crCandidates)?.bookId,
      'sg-cr-1'
    );
    assert.equal(
      sg.findCurrentReadSuggestion({ title: 'The Pragmatic Programmer', author: 'Andrew Hunt' }, crCandidates)?.bookId,
      'sg-cr-2'
    );
    assert.equal(
      sg.findCurrentReadSuggestion({ title: 'Dune', author: 'Different Author' }, crCandidates),
      null
    );
    assert.equal(
      sg.findCurrentReadSuggestion({ title: 'Dune', author: 'Frank Herbert', mapping: { bookId: 'x' } }, crCandidates),
      null
    );

    const backupPayload = sg.buildLibraryBackupPayload(
      {
        version: 1,
        books: { '/Books/A.epub': { bookId: 'b1', title: 'A' } },
        prefs: { deviceLabel: 'X4 Pro', yearlyGoals: { 2026: 12 }, _storygraph_session: 'leaked', cookieHeader: 'bad' }
      },
      {
        version: 2,
        books: {
          '/Books/A.epub': {
            sessions: [
              { sessionId: 's1', recordType: 'reading_session', date: '2026-11-20', startPercent: 0, endPercent: 25, durationSeconds: 900, syncStatus: 'synced' },
              { sessionId: 's2', recordType: 'reading_session', date: '2026-11-21', startPercent: 25, endPercent: 25, durationSeconds: 5, syncStatus: 'skipped' }
            ]
          }
        }
      },
      '2026-12-08T00:00:00.000Z'
    );
    assert.equal(backupPayload.mapData.prefs._storygraph_session, undefined);
    assert.equal(backupPayload.mapData.prefs.cookieHeader, undefined);
    assert.equal(backupPayload.mapData.prefs.deviceLabel, 'X4 Pro');
    const parsedBackup = sg.parseLibraryBackupPayload(JSON.stringify(backupPayload));
    assert.equal(parsedBackup.bookCount, 1);
    assert.equal(parsedBackup.sessionCount, 2);
    assert.throws(() => sg.parseLibraryBackupPayload('{"format":"wrong"}'), /Unrecognized backup format/);
    const hugeMap = { version: 1, books: { '/Books/Huge.epub': { bookId: 'big', title: 'X'.repeat(270000) } } };
    assert.throws(
      () => sg.parseLibraryBackupPayload(JSON.stringify({ format: 'storygraph-sync-backup', version: 1, mapData: hugeMap, historyData: { version: 2, books: {} } })),
      /256 KB/
    );

    const csvOut = sg.buildReadingLogCsv(
      [{ title: '=cmd|Book, "Special"', author: '+EvilAuthor', devicePercent: 25, mapping: { bookId: 'b1', status: 'currently-reading', pageCount: 200 } }],
      backupPayload.historyData
    );
    assert.ok(csvOut.startsWith('date,title,author,status,duration_min,start_pct,end_pct,pages,sync_status,quotes\n'));
    assert.ok(csvOut.includes(`"'=cmd|Book, ""Special""",'+EvilAuthor`), `CSV must quote & neutralize formulas: ${csvOut}`);

    assert.equal(sg.countSkippedSessions(backupPayload.historyData), 1);
    const prunedRes = sg.pruneSkippedSessions(backupPayload.historyData);
    assert.equal(prunedRes.prunedCount, 1);
    assert.equal(sg.countSkippedSessions(prunedRes.history), 0);

    // 7c. Unit checks: Milestone 2 & 3 (Core UI builders, Stats v2, Yearly Archives, Shelf parser, Batch Quick Link)
    const caseSvg = sg.renderCaseDecorHtml();
    assert.ok(caseSvg.includes('<svg') && caseSvg.includes('viewBox="0 0 36 48"'), 'Case decor SVG must move cleanly to core');
    assert.ok(
      sg.PLUGIN_CSS.includes('.sg-heatmap-grid') &&
        sg.PLUGIN_CSS.includes('.sg-tod-bar') &&
        sg.PLUGIN_CSS.includes('.sg-quick-bar') &&
        sg.PLUGIN_CSS.includes('.sg-mbar-fill.sg-mbar-has::before') &&
        sg.PLUGIN_CSS.includes('.sg-progress-fill::after') &&
        sg.PLUGIN_CSS.includes('.sg-sync-fill::after') &&
        sg.PLUGIN_CSS.includes('.sg-bar-empty::after') &&
        sg.PLUGIN_CSS.includes('data-shelf-theme="walnut"') &&
        sg.PLUGIN_CSS.includes('data-shelf-theme="slate"') &&
        sg.PLUGIN_CSS.includes('data-bar-theme="amber"') &&
        sg.PLUGIN_CSS.includes('data-bar-theme="ocean"') &&
        sg.PLUGIN_CSS.includes('data-bar-theme="sakura"'),
      'PLUGIN_CSS must include v2, pixelated bar, and shelf/bar theme styles'
    );
    const styleSkipDoc = new MiniDOMParser().parseFromString('<style>body > .a { color: red }</style><div id="ok">Hi</div>');
    assert.equal(styleSkipDoc.children.length, 1);
    assert.equal(styleSkipDoc.textContent, 'Hi');

    const toReadHtmlUnit = `<div class="book-pane">
      <div class="book-title-author-and-series"><a href="/books/tr-1">Book One</a><a href="/authors/a1">Alice</a></div>
      <p class="text-xs">310 pages</p>
      <img src="https://cdn.thestorygraph.com/tr1" alt="Book One">
    </div>`;
    const parsedShelfUnit = sg.parseStoryGraphShelfPage(toReadHtmlUnit, 'to-read');
    assert.equal(parsedShelfUnit.books.length, 1);
    assert.equal(parsedShelfUnit.books[0].bookId, 'tr-1');
    assert.equal(parsedShelfUnit.books[0].status, 'to-read');
    assert.equal(parsedShelfUnit.books[0].pages, 310);

    const hpWithToRead = sg.parseStoryGraphHomepage('<html><a href="/to-read/reader1">To-Read</a></html>');
    assert.equal(hpWithToRead.toReadUrl, 'https://app.thestorygraph.com/to-read/reader1');

    const batchMatchesUnit = sg.findAllCurrentReadMatches(
      [
        { key: '/Books/Book One.epub', title: 'Book One', author: 'Alice', mapping: null },
        { key: '/Books/Already.epub', title: 'Already', author: 'Bob', mapping: { bookId: 'already-id' } }
      ],
      [{ bookId: 'tr-1', title: 'Book One', author: 'Alice', pages: 310, status: 'to-read' }]
    );
    assert.equal(batchMatchesUnit.length, 1);
    assert.equal(batchMatchesUnit[0].match.bookId, 'tr-1');

    const v2HistUnit = {
      version: 2,
      books: {
        '/Books/A.epub': {
          sessions: [
            { sessionId: 'y25-1', recordType: 'reading_session', date: '2025-05-10', endTime: Math.floor(new Date('2025-05-10T09:00:00').getTime() / 1000), startPercent: 0, endPercent: 50, durationSeconds: 1800, syncStatus: 'synced' },
            { sessionId: 'y26-1', recordType: 'reading_session', date: '2026-11-24', endTime: Math.floor(new Date('2026-11-24T20:00:00').getTime() / 1000), startPercent: 0, endPercent: 50, durationSeconds: 1800, syncStatus: 'synced' }
          ]
        }
      }
    };
    const v2StatsUnit = sg.computeReadingStats(
      [{ key: '/Books/A.epub', sdPath: '/Books/A.epub', mapping: { pageCount: 200, status: 'currently-reading' } }],
      v2HistUnit,
      { year: 2026, todayIso: '2026-11-24', extraYears: ['2025'] }
    );
    assert.equal(v2StatsUnit.heatmapDays.length, 365);
    assert.equal(v2StatsUnit.heatmapDays[0].dow, 4);
    assert.ok(v2StatsUnit.avgPagesPerHour > 0, 'Stats v2 must compute weighted pages/hour');
    assert.equal(v2StatsUnit.timeOfDayTotal, 1800);
    assert.ok(v2StatsUnit.availableYears.includes('2025'), 'Stats v2 must merge extraYears');
    assert.equal(v2StatsUnit.dayOfWeek.length, 7);
    assert.equal(v2StatsUnit.dayOfWeek[1].label, 'Tue');
    assert.equal(v2StatsUnit.dayOfWeek[1].seconds, 1800);
    assert.equal(v2StatsUnit.topDow && v2StatsUnit.topDow.label, 'Tue');
    assert.equal(v2StatsUnit.records.longestSession && v2StatsUnit.records.longestSession.durationSeconds, 1800);
    assert.equal(v2StatsUnit.records.biggestDay && v2StatsUnit.records.biggestDay.date, '2026-11-24');

    const recStatsUnit = sg.computeReadingStats(
      [
        {
          key: '/Books/Short Story.epub',
          sdPath: '/Books/Short Story.epub',
          title: 'Short Story',
          mapping: { bookId: 'b-short', pageCount: 120, status: 'read', lastSyncedStartDate: '2026-10-01', lastSyncedFinishDate: '2026-10-02' }
        },
        {
          key: '/Books/Long Epic.epub',
          sdPath: '/Books/Long Epic.epub',
          title: 'Long Epic',
          mapping: { bookId: 'b-long', pageCount: 640, status: 'read', lastSyncedStartDate: '2026-10-05', lastSyncedFinishDate: '2026-10-12' }
        }
      ],
      {
        version: 2,
        books: {
          '/Books/Short Story.epub': {
            sessions: [
              { sessionId: 'r1', recordType: 'reading_session', date: '2026-10-01', startPercent: 0, endPercent: 60, durationSeconds: 2400, syncStatus: 'synced' },
              { sessionId: 'r2', recordType: 'reading_session', date: '2026-10-02', startPercent: 60, endPercent: 100, durationSeconds: 900, syncStatus: 'synced' }
            ]
          }
        }
      },
      { year: 2026, todayIso: '2026-11-24' }
    );
    assert.equal(recStatsUnit.records.longestSession.durationSeconds, 2400);
    assert.equal(recStatsUnit.records.longestSession.title, 'Short Story');
    assert.equal(recStatsUnit.records.biggestDay.date, '2026-10-01');
    assert.equal(recStatsUnit.records.thickestBook.title, 'Long Epic');
    assert.equal(recStatsUnit.records.thickestBook.pages, 640);
    assert.equal(recStatsUnit.records.thinnestBook.title, 'Short Story');
    assert.equal(recStatsUnit.records.fastestBook.title, 'Short Story');
    assert.equal(recStatsUnit.records.fastestBook.days, 2);
    assert.equal(recStatsUnit.records.fastestBook.pagesPerDay, 60);
    const recHtmlUnit = sg.renderReadingStatsHtml(recStatsUnit, { yearlyGoals: {}, formatDuration: sg.formatDuration });
    assert.ok(
      recHtmlUnit.includes('sg-dow-grid') &&
        recHtmlUnit.includes('Reading by day of week') &&
        recHtmlUnit.includes('sg-records-box') &&
        recHtmlUnit.includes('Longest Sitting') &&
        recHtmlUnit.includes('Biggest Day') &&
        recHtmlUnit.includes('Thickest Book') &&
        recHtmlUnit.includes('Fastest Finish'),
      'renderReadingStatsHtml must render Day-of-Week breakdown and Personal Records'
    );
    const v2HtmlUnit = sg.renderReadingStatsHtml(v2StatsUnit, { yearlyGoals: {}, formatDuration: sg.formatDuration });
    assert.ok(
      v2HtmlUnit.includes('sg-heatmap-grid') &&
        v2HtmlUnit.includes('sg-hm-months') &&
        v2HtmlUnit.includes('sg-hm-days') &&
        v2HtmlUnit.includes('Mon') &&
        v2HtmlUnit.includes('Wed') &&
        v2HtmlUnit.includes('Fri') &&
        v2HtmlUnit.includes('Jan') &&
        v2HtmlUnit.includes('Dec') &&
        v2HtmlUnit.includes('sg-hm-legend') &&
        v2HtmlUnit.includes('sg-tod-bar') &&
        v2HtmlUnit.includes('pp/hr'),
      'Stats v2 HTML must render GitHub-style heatmap with weekday & month labels'
    );

    assert.equal(sg.countArchivableSessions(v2HistUnit, '2026'), 1);
    const archivePlanUnit = sg.planYearlyHistoryArchive(v2HistUnit, '2026');
    assert.equal(archivePlanUnit.archivedCount, 1);
    assert.equal(archivePlanUnit.archivedYears.length, 1);
    assert.equal(archivePlanUnit.archivedYears[0], '2025');
    assert.equal(sg.countArchivableSessions(archivePlanUnit.trimmedHistory, '2026'), 0);
    const mergedUnit = sg.mergeArchivedHistoryData(archivePlanUnit.trimmedHistory, [archivePlanUnit.archivesByYear['2025']]);
    assert.equal(mergedUnit.books['/Books/A.epub'].sessions.length, 2);

    const parsedGoalsHtml = `<div><h2>2026 Reading Goals</h2><div><span>PAGES</span><span>6,478</span>/10,000 pages</div><div><span>BOOKS</span><span>12</span>/24 books</div><div><span>HOURS</span><span>42.5</span>/100 hours</div></div>`;
    const sgGoalsUnit = sg.parseStoryGraphReadingGoals(parsedGoalsHtml);
    assert.equal(sgGoalsUnit.year, '2026');
    assert.equal(sgGoalsUnit.hasGoals, true);
    assert.equal(sgGoalsUnit.goals.pages.current, 6478);
    assert.equal(sgGoalsUnit.goals.pages.target, 10000);
    assert.equal(sgGoalsUnit.goals.books.current, 12);
    assert.equal(sgGoalsUnit.goals.books.target, 24);
    assert.equal(sgGoalsUnit.goals.hours.current, 42.5);
    assert.equal(sgGoalsUnit.goals.hours.target, 100);
    const hpWithProfile = sg.parseStoryGraphHomepage('<html><a href="/profile/zosick">Profile</a></html>');
    assert.equal(hpWithProfile.profileUrl, 'https://app.thestorygraph.com/profile/zosick');
    const pagesGoalUnit = sg.computeYearlyGoalProgress(6478, 10000, '2026', new Date('2026-07-02T12:00:00'), 'pages');
    assert.equal(pagesGoalUnit.pct, 65);
    assert.equal(pagesGoalUnit.expectedPct, 50);
    assert.ok(pagesGoalUnit.paceLabel.includes('pages ahead'), `Expected pages pace label, got "${pagesGoalUnit.paceLabel}"`);
    const v2WithSgGoalsHtml = sg.renderReadingStatsHtml(v2StatsUnit, {
      yearlyGoals: {},
      storygraphGoals: { 2026: sgGoalsUnit.goals },
      profileUrl: hpWithProfile.profileUrl,
      formatDuration: sg.formatDuration
    });
    assert.ok(
      v2WithSgGoalsHtml.includes('data-stats-sync-goals="1"') &&
        v2WithSgGoalsHtml.includes('6,478 / 10,000 pages (65%)') &&
        v2WithSgGoalsHtml.includes('12 / 24 books (50%)') &&
        v2WithSgGoalsHtml.includes('42.5 / 100 hrs (43%)') &&
        v2WithSgGoalsHtml.includes('Edit on StoryGraph') &&
        v2WithSgGoalsHtml.includes('class="sg-goal-bar"') &&
        v2WithSgGoalsHtml.includes('role="progressbar"') &&
        v2WithSgGoalsHtml.includes('aria-valuenow="65"') &&
        v2WithSgGoalsHtml.includes('class="sg-goal-fill"') &&
        v2WithSgGoalsHtml.includes('width:65%') &&
        v2WithSgGoalsHtml.includes('width:50%') &&
        v2WithSgGoalsHtml.includes('width:43%') &&
        (String(v2StatsUnit.year) !== String(new Date().getFullYear()) || v2WithSgGoalsHtml.includes('sg-goal-pace')),
      'Stats v2 HTML must render StoryGraph Books/Pages/Hours pixelated goal bars + Sync Goals button'
    );
    const goalEdgeHtml = sg.renderReadingStatsHtml(
      { ...v2StatsUnit, year: '2025', booksRead: 12 },
      {
        yearlyGoals: { 2025: 12 },
        storygraphGoals: { 2025: { pages: { current: 0, target: 5000 } } },
        formatDuration: sg.formatDuration
      }
    );
    assert.ok(
      goalEdgeHtml.includes('sg-goal-empty') && goalEdgeHtml.includes('sg-goal-done'),
      'Goal bars must mark 0% with sg-goal-empty and 100% with sg-goal-done'
    );

    // 8. UI regression test: Browser cookie flow, cookie badge, and Cloudflare/empty-cookie errors
    class MockUiElement {
      constructor(tagName = 'div', attrs = {}, parent = null) {
        this.tagName = tagName.toLowerCase();
        this.attrs = { ...attrs };
        this.parentElement = parent;
        this.children = [];
        this._text = '';
        this._listeners = Object.create(null);
        this.style = {};
        this.value = attrs.value != null ? String(attrs.value) : '';
        this.checked = Object.prototype.hasOwnProperty.call(attrs, 'checked');
        this.disabled = Object.prototype.hasOwnProperty.call(attrs, 'disabled');
        this.open = Object.prototype.hasOwnProperty.call(attrs, 'open');
        this.dataset = {};
        for (const [k, v] of Object.entries(this.attrs)) {
          if (k.startsWith('data-')) {
            const camel = k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            this.dataset[camel] = v;
          }
        }
        const self = this;
        this.classList = {
          contains(cls) {
            return String(self.attrs.class || '').split(/\s+/).filter(Boolean).includes(cls);
          },
          add(...classes) {
            const set = new Set(String(self.attrs.class || '').split(/\s+/).filter(Boolean));
            for (const c of classes) if (c) set.add(c);
            self.attrs.class = Array.from(set).join(' ');
          },
          remove(...classes) {
            const set = new Set(String(self.attrs.class || '').split(/\s+/).filter(Boolean));
            for (const c of classes) set.delete(c);
            self.attrs.class = Array.from(set).join(' ');
          },
          toggle(cls, force) {
            const has = this.contains(cls);
            const next = force !== undefined ? Boolean(force) : !has;
            if (next) this.add(cls);
            else this.remove(cls);
            return next;
          }
        };
      }
      get id() { return this.attrs.id || ''; }
      get className() { return this.attrs.class || ''; }
      set className(val) { this.attrs.class = String(val || ''); }
      get textContent() {
        if (this._parts && this._parts.length > 0) {
          return this._parts.map((p) => (typeof p === 'string' ? p : p.textContent)).join('');
        }
        if (this.children.length === 0) return this._text;
        return this.children.map((c) => c.textContent).join('');
      }
      set textContent(val) {
        this.children = [];
        this._parts = null;
        this._text = String(val == null ? '' : val);
      }
      set innerHTML(html) {
        const parsed = new MiniDOMParser().parseFromString(String(html || ''));
        const convert = (node, parent) => {
          const out = new MockUiElement(node.tagName, node.attrs, parent);
          const parts = [];
          for (const item of node._textParts || []) {
            if (typeof item === 'string') {
              parts.push(item);
            } else {
              const chEl = convert(item, out);
              out.children.push(chEl);
              parts.push(chEl);
            }
          }
          out._parts = parts;
          if (out.children.length === 0) {
            out._text = node.textContent;
          }
          return out;
        };
        this.children = parsed.children.map((ch) => convert(ch, this));
        this._parts = null;
        this._text = '';
      }
      get innerHTML() { return ''; }
      getAttribute(name) {
        const k = String(name).toLowerCase();
        return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null;
      }
      setAttribute(name, val) {
        this.attrs[String(name).toLowerCase()] = String(val);
      }
      matchesSimple(sel) {
        for (const part of String(sel).split(',')) {
          const s = part.trim();
          if (!s) continue;
          if (s.startsWith('#') && this.id === s.slice(1)) return true;
          if (s.startsWith('.') && this.classList.contains(s.slice(1))) return true;
          if (/^[a-z0-9_-]+$/i.test(s) && this.tagName === s.toLowerCase()) return true;
          if (MiniElement.prototype.matchesSimple.call(this, s)) return true;
        }
        return false;
      }
      querySelectorAll(sel) {
        const out = [];
        const walk = (node) => {
          for (const ch of node.children) {
            if (ch.matchesSimple(sel)) out.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) {
        return this.querySelectorAll(sel)[0] || null;
      }
      closest(sel) {
        let cur = this;
        while (cur && cur.tagName !== '#root') {
          if (cur.matchesSimple(sel)) return cur;
          cur = cur.parentElement;
        }
        return null;
      }
      addEventListener(type, fn) {
        if (!this._listeners[type]) this._listeners[type] = [];
        this._listeners[type].push(fn);
      }
      async trigger(type, extra = {}) {
        const handlers = this._listeners[type] || [];
        const ev = Object.assign({ target: this, currentTarget: this, preventDefault() {} }, extra);
        for (const fn of handlers) {
          await fn(ev);
        }
      }
      focus(opts) {
        if (typeof MockUiElement.onFocus === 'function') MockUiElement.onFocus(this, opts);
      }
      scrollIntoView(opts) {
        if (typeof MockUiElement.onScrollIntoView === 'function') MockUiElement.onScrollIntoView(this, opts);
      }
      select() {}
      setSelectionRange() {}
      getContext(type) {
        if (this.tagName !== 'canvas' || type !== '2d') return null;
        if (this._ctx2d) return this._ctx2d;
        const grad = () => ({ addColorStop() {} });
        const self = this;
        self._drawCount = 0;
        this._ctx2d = {
          fillStyle: '#000',
          strokeStyle: '#000',
          lineWidth: 1,
          font: '16px sans-serif',
          textAlign: 'left',
          createLinearGradient: grad,
          createRadialGradient: grad,
          fillRect() { self._drawCount++; },
          strokeRect() { self._drawCount++; },
          beginPath() {},
          moveTo() {},
          lineTo() {},
          quadraticCurveTo() {},
          closePath() {},
          fill() { self._drawCount++; },
          stroke() { self._drawCount++; },
          save() {},
          restore() {},
          clip() {},
          drawImage() { self._drawCount++; },
          fillText() { self._drawCount++; },
          measureText(t) { return { width: String(t || '').length * 10 }; }
        };
        return this._ctx2d;
      }
      toBlob(cb, mime = 'image/png') {
        if (this._ownerSandbox && this._ownerSandbox.__SG_MOCK_TAINT_ONCE) {
          this._ownerSandbox.__SG_MOCK_TAINT_ONCE = false;
          const err = new Error('Tainted canvases may not be exported.');
          err.name = 'SecurityError';
          throw err;
        }
        cb(new Blob(['PNGDATA'], { type: mime }));
      }
    }

    const store = new Map();
    const toasts = [];
    let sdApiCalls = 0;
    let tmpFetchReadCount = 0;
    let confirmCalls = 0;
    let confirmResult = true;
    let uiRegisteredPlugin = null;
    const nodeFetch = globalThis.fetch;
    const uiSandbox = {
      __SG_FETCH_RETRY_DELAYS_MS: [10, 20],
      __SG_CLEAN_PACING_MS: 10,
      DOMParser: MiniDOMParser,
      URLSearchParams,
      TextEncoder,
      FormData,
      Blob,
      btoa: (s) => Buffer.from(s, 'binary').toString('base64'),
      atob: (s) => Buffer.from(s, 'base64').toString('binary'),
      setTimeout: globalThis.setTimeout,
      clearTimeout: globalThis.clearTimeout,
      navigator: { userAgent: 'MockTestUA/1.0' },
      localStorage: {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: (k) => { store.delete(k); }
      },
      window: { confirm: () => true },
      URL: {
        _seq: 0,
        createObjectURL(blob) {
          this._seq += 1;
          return `blob:mock/${this._seq}/${(blob && blob.type) || 'bin'}`;
        },
        revokeObjectURL() {}
      },
      Image: class MockImage {
        set src(val) {
          this._src = val;
          if (String(val || '').startsWith('blob:')) {
            this.naturalWidth = 200;
            this.naturalHeight = 300;
            if (typeof this.onload === 'function') this.onload();
          } else {
            this.naturalWidth = 0;
            this.naturalHeight = 0;
            if (typeof this.onerror === 'function') this.onerror();
          }
        }
        get src() {
          return this._src || '';
        }
      },
      document: {
        createElement: (tag) => {
          const el = new MockUiElement(tag);
          el._ownerSandbox = uiSandbox;
          return el;
        }
      },
      showWebConfirm: async () => {
        confirmCalls += 1;
        return confirmResult;
      },
      showWebToast: (msg, isErr) => { toasts.push({ msg, isErr }); },
      fetch: (url, opts) => {
        const s = String(url);
        if (s.includes('/api/files')) sdApiCalls += 1;
        if (s.includes('tmp-fetch.html')) tmpFetchReadCount += 1;
        return nodeFetch(s.startsWith('http') ? s : base + s, opts);
      },
      CrossPoint: {
        registerPlugin(fn) {
          uiRegisteredPlugin = fn;
        }
      }
    };
    uiSandbox.globalThis = uiSandbox;
    vm.runInNewContext(code, uiSandbox, { filename: 'plugin.js' });
    assert.equal(typeof uiRegisteredPlugin, 'function', 'UI test must register plugin');

    let forceCloudflare = false;
    let force502AfterApply = false;
    let force502BeforeApply = false;
    let fetchToSdInterceptor = null;
    const fetchToSdCalls = [];
    const mockContainer = new MockUiElement('div', { id: 'plugin-storygraph-sync' });
    const mockApi = {
      name: 'storygraph-sync',
      dir: '/.crosspoint/plugins/storygraph-sync',
      pluginFile: (f) => `/plugin?name=storygraph-sync&file=${encodeURIComponent(f)}`,
      async relay(method, url, headers = {}, body = '') {
        let hdrs = headers;
        if (forceCloudflare) hdrs = Object.assign({}, hdrs, { 'X-Mock-Cloudflare': '1' });
        if (force502AfterApply) hdrs = Object.assign({}, hdrs, { 'X-Mock-Force-502-After-Apply': '1' });
        if (force502BeforeApply) hdrs = Object.assign({}, hdrs, { 'X-Mock-Relay-Fail-Before-Apply': '1' });
        const r = await nodeFetch(`${base}/api/relay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plugin: 'storygraph-sync', method, url, headers: hdrs, body })
        });
        if (!r.ok) {
          let detail = '';
          try { detail = (await r.json()).error || ''; } catch (_) {}
          const err = new Error('/api/relay ' + r.status + (detail ? ': ' + detail : ''));
          err.status = r.status;
          throw err;
        }
        return {
          status: Number(r.headers.get('X-Relay-Status')),
          headers: JSON.parse(r.headers.get('X-Relay-Headers') || '[]'),
          body: await r.text()
        };
      },
      async fetchToSd(url, dest, headers = {}) {
        fetchToSdCalls.push({ url, dest });
        if (typeof fetchToSdInterceptor === 'function') {
          const custom = await fetchToSdInterceptor(url, dest, headers);
          if (custom !== undefined) return custom;
        }
        const hdrs = forceCloudflare ? { ...headers, 'X-Mock-Cloudflare': '1' } : headers;
        const r = await nodeFetch(`${base}/api/fetch`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ plugin: 'storygraph-sync', url, dest, headers: hdrs, offset: 0, maxBytes: 2 * 1024 * 1024 })
        });
        return r.json();
      },
      async writeFile(pPath, dataB64) {
        const bytes = Buffer.from(dataB64 || '', 'base64');
        const form = new FormData();
        form.append('file', new Blob([bytes]), 'data');
        const r = await nodeFetch(
          `${base}/api/plugin-fs?plugin=storygraph-sync&path=${encodeURIComponent(pPath)}`,
          { method: 'POST', body: form }
        );
        return r.json();
      },
      async crypto() { return {}; },
      registerAction() {}
    };

    // Verify graceful error banner if core.js fails to load (e.g., 404)
    const missingContainer = new MockUiElement('div', { id: 'plugin-missing-core' });
    await uiRegisteredPlugin(missingContainer, {
      name: 'storygraph-sync',
      dir: '/.crosspoint/plugins/storygraph-sync',
      pluginFile: () => '/plugin?name=storygraph-sync&file=missing-core.js'
    });
    assert.ok(
      missingContainer.textContent.includes('failed to load core.js'),
      `Expected graceful core.js load error, got: ${missingContainer.textContent}`
    );

    await uiRegisteredPlugin(mockContainer, mockApi);

    const bannerEl = mockContainer.querySelector('#sg-banner');
    const verifyBtn = mockContainer.querySelector('#sg-verify');
    const cookieBadge = mockContainer.querySelector('#sg-cookie-badge');
    const cookieInput = mockContainer.querySelector('#sg-cookie-input');
    assert.ok(bannerEl && verifyBtn && cookieBadge && cookieInput, 'UI elements must render');
    assert.equal(mockContainer.querySelector('#sg-sign-in'), null, '#sg-sign-in must be removed');
    assert.equal(mockContainer.querySelector('#sg-login-email'), null, '#sg-login-email must be removed');
    assert.equal(mockContainer.querySelector('#sg-login-password'), null, '#sg-login-password must be removed');
    assert.equal(cookieBadge.textContent, 'Not connected');
    assert.ok(!cookieBadge.textContent.includes('remember_user_token'));

    // Verify with empty cookies must show error in #sg-banner and unlock buttons
    await verifyBtn.trigger('click');
    assert.ok(bannerEl.className.includes('sg-err'), `Expected error banner, got class="${bannerEl.className}"`);
    assert.ok(
      bannerEl.textContent.includes('Account Settings'),
      `Expected Account Settings prompt in banner, got "${bannerEl.textContent}"`
    );
    assert.ok(toasts.some((t) => t.isErr && t.msg.includes('Account Settings')), 'Expected error toast for empty cookies');
    assert.equal(verifyBtn.disabled, false);

    // Pasting cookies updates badge without mentioning remember_user_token when absent
    cookieInput.value = '_storygraph_session=sess1; cf_clearance=cf1';
    await cookieInput.trigger('input');
    assert.equal(cookieBadge.textContent, 'Cookies saved (2) · click Verify');
    assert.ok(!cookieBadge.textContent.includes('remember_user_token'));

    // Verify hitting Cloudflare 403 must show error in #sg-banner and unlock verifyBtn
    forceCloudflare = true;
    await verifyBtn.trigger('click');
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline && (verifyBtn.disabled || bannerEl.className.includes('sg-muted'))) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(bannerEl.className.includes('sg-err'), `Expected error banner on CF 403, got class="${bannerEl.className}"`);
    assert.ok(
      bannerEl.textContent.includes('403') && bannerEl.textContent.includes('Cloudflare'),
      `Expected 403/Cloudflare error in banner, got "${bannerEl.textContent}"`
    );
    assert.equal(verifyBtn.disabled, false);
    assert.ok(
      toasts.some((t) => t.isErr && t.msg.includes('403') && t.msg.includes('Cloudflare')),
      'Expected error toast for Cloudflare 403'
    );

    // Browse SD Library: on-demand only (0 eager scans on load), filters hidden/non-books, stages & links
    assert.equal(sdApiCalls, 0, 'Must NOT call /api/files automatically on plugin load');
    const sdDetails = mockContainer.querySelector('#sg-sd-details');
    const sdBrowserEl = mockContainer.querySelector('#sg-sd-browser');
    const booksListEl = mockContainer.querySelector('#sg-books-list');
    assert.ok(sdDetails && sdBrowserEl && booksListEl, 'SD Library elements must render');
    assert.equal(sdDetails.open, false, '#sg-sd-details must start collapsed');

    sdDetails.open = true;
    await sdDetails.trigger('toggle');
    const waitFor = async (pred, msg) => {
      const end = Date.now() + 2000;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(msg);
    };
    await waitFor(
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === '/Read'),
      'Expected root SD folders to load on toggle'
    );
    assert.equal(sdApiCalls, 1);
    assert.ok(sdBrowserEl.textContent.includes('Books'));
    assert.ok(sdBrowserEl.textContent.includes('Read'));
    assert.ok(!sdBrowserEl.textContent.includes('My Clippings.txt'));
    assert.ok(!sdBrowserEl.textContent.includes('sleep.bmp'));
    assert.ok(!sdBrowserEl.textContent.includes('.crosspoint'));

    const readDirBtn = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === '/Read'
    );
    await sdBrowserEl.trigger('click', { target: readDirBtn });
    await waitFor(
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'add-book' && b.getAttribute('data-path') === '/Read/Project Hail Mary - Andy Weir.epub'),
      'Expected /Read folder book entry to load'
    );
    assert.ok(sdBrowserEl.textContent.includes('Project Hail Mary'));

    const addPhmBtn = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'add-book' && b.getAttribute('data-path') === '/Read/Project Hail Mary - Andy Weir.epub'
    );
    await sdBrowserEl.trigger('click', { target: addPhmBtn });
    assert.ok(booksListEl.textContent.includes('Project Hail Mary'));
    const directIdInput = booksListEl.querySelectorAll('input').find(
      (el) => el.getAttribute('data-role') === 'direct-id' && el.getAttribute('data-key') === '/Read/Project Hail Mary - Andy Weir.epub'
    );
    const removePhmBtn = booksListEl.querySelectorAll('button').find(
      (el) => el.getAttribute('data-act') === 'remove-staged' && el.getAttribute('data-key') === '/Read/Project Hail Mary - Andy Weir.epub'
    );
    const linkDirectBtn = booksListEl.querySelectorAll('button').find(
      (el) => el.getAttribute('data-act') === 'link-direct' && el.getAttribute('data-key') === '/Read/Project Hail Mary - Andy Weir.epub'
    );
    assert.ok(directIdInput && removePhmBtn && linkDirectBtn, 'Expected inline linker + Remove button for staged book');

    directIdInput.value = 'book-phm-1';
    await booksListEl.trigger('click', { target: linkDirectBtn });
    await waitFor(
      () => bannerEl.textContent.includes('Linked') && !sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'add-book' && b.getAttribute('data-path') === '/Read/Project Hail Mary - Andy Weir.epub'),
      'Expected staged book to link and update SD Library badge'
    );
    assert.ok(sdBrowserEl.textContent.includes('Linked'));
    const savedMap = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(savedMap.books['/Read/Project Hail Mary - Andy Weir.epub']?.bookId, 'book-phm-1');

    const upBtn = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'open-dir' && b.textContent === 'Up'
    );
    await sdBrowserEl.trigger('click', { target: upBtn });
    await waitFor(
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === '/Books'),
      'Expected Up navigation back to /'
    );
    const booksDirBtn = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === '/Books'
    );
    await sdBrowserEl.trigger('click', { target: booksDirBtn });
    await waitFor(
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'add-book' && b.getAttribute('data-path') === '/Books/Dune - Frank Herbert.epub'),
      'Expected /Books/Dune entry to load'
    );
    const addDuneBtn = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'add-book' && b.getAttribute('data-path') === '/Books/Dune - Frank Herbert.epub'
    );
    await sdBrowserEl.trigger('click', { target: addDuneBtn });
    assert.ok(booksListEl.textContent.includes('Dune'));
    const removeDuneBtn = booksListEl.querySelectorAll('button').find(
      (el) => el.getAttribute('data-act') === 'remove-staged' && el.getAttribute('data-key') === '/Books/Dune - Frank Herbert.epub'
    );
    assert.ok(removeDuneBtn, 'Expected Remove button for staged Dune row');
    await booksListEl.trigger('click', { target: removeDuneBtn });
    assert.ok(!booksListEl.textContent.includes('Dune'), 'Expected staged Dune row to be removed cleanly');

    // 9. Sync All progress bar & single per-batch confirmation
    forceCloudflare = false;
    const syncAllBtn = mockContainer.querySelector('#sg-sync-all');
    const refreshBtn = mockContainer.querySelector('#sg-refresh');
    const syncProgEl = mockContainer.querySelector('#sg-sync-progress');
    const syncFillEl = mockContainer.querySelector('#sg-sync-fill');
    const syncTextEl = mockContainer.querySelector('#sg-sync-text');
    const wrapEl = mockContainer.querySelector('.sg-wrap');
    assert.equal(mockContainer.querySelector('#sg-overwrite-lower'), null, 'Overwrite lower/0% checkbox must be removed');
    assert.ok(
      syncAllBtn && refreshBtn && syncProgEl && syncFillEl && syncTextEl && wrapEl,
      'Sync progress bar must render'
    );

    const seedBothLower = async (lawsSynced = 95, stoicSynced = 95) => {
      const mapPayload = {
        version: 1,
        books: {
          '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub': {
            bookId: 'book-daily-laws',
            title: 'Sample Non-Fiction A',
            author: 'Author Alpha',
            sdPath: '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub',
            trackingMode: 'percentage',
            pageCount: 464,
            status: 'currently-reading',
            lastSyncedPercent: lawsSynced,
            lastSyncedAt: '2026-01-01T00:00:00.000Z'
          },
          '/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub': {
            bookId: 'book-daily-stoic',
            title: 'Sample Non-Fiction B',
            author: 'Author Beta',
            sdPath: '/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub',
            trackingMode: 'pages',
            pageCount: 416,
            status: 'currently-reading',
            lastSyncedPercent: stoicSynced,
            lastSyncedAt: '2026-01-01T00:00:00.000Z'
          }
        }
      };
      await mockApi.writeFile(
        '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
        Buffer.from(JSON.stringify(mapPayload), 'utf8').toString('base64')
      );
      await refreshBtn.trigger('click');
    };

    const waitForLong = async (pred, msg) => {
      const end = Date.now() + 4000;
      while (Date.now() < end) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.fail(msg);
    };

    // Case 1: Lower progress on 2 books asks AT MOST ONCE; Cancel skips all lower/0% books
    await seedBothLower(95, 95);
    assert.equal(syncAllBtn.disabled, false);
    confirmCalls = 0;
    confirmResult = false;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('2 skipped'),
      'Expected Sync All cancel-batch to finish'
    );
    assert.equal(confirmCalls, 1, 'Expected at most 1 confirmation across 2 lower-progress books (Cancel)');
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncFillEl.style.width, '100%');
    assert.ok(syncTextEl.textContent.includes('100%'));

    // Case 2: OK asks AT MOST ONCE across 2 lower-progress books and syncs both
    confirmCalls = 0;
    confirmResult = true;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Sync All overwrite-batch to finish'
    );
    assert.equal(confirmCalls, 1, 'Expected at most 1 confirmation across 2 lower-progress books (OK)');
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncFillEl.style.width, '100%');
    assert.ok(bannerEl.textContent.includes('2 synced'), `Expected 2 synced, got "${bannerEl.textContent}"`);

    // Case 3: Refresh hides completed progress bar
    sgState.books['book-daily-laws'].lastReachedPercent = 50;
    sgState.books['book-daily-laws'].lastReachedPages = 232;
    sgState.books['book-daily-stoic'].lastReachedPercent = 40;
    sgState.books['book-daily-stoic'].lastReachedPages = 166;
    await seedBothLower(95, 95);
    assert.equal(syncProgEl.classList.contains('show'), false, 'Expected Refresh to hide completed progress bar');

    // Case 4: Gzipped 45 KB StoryGraph POSTs: to-read -> currently-reading -> progress, and 100% to-read -> direct read in 1 POST
    sgState.books['book-mt-9'].statusLabel = 'to-read';
    sgState.books['book-mt-9'].lastReachedPercent = 0;
    sgState.books['book-mt-9'].lastReachedPages = 0;
    sgState.books['book-done-100'].statusLabel = 'to-read';
    sgState.books['book-done-100'].lastReachedPercent = 0;
    sgState.books['book-done-100'].lastReachedPages = 0;
    sgState.posts.length = 0;

    const mtPath = '/Books/Light Novels/Sample Series/Sample Series Vol. 9 - Author Gamma.epub';
    const donePath = '/Read/Finished Book Example.epub';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', id: 'c4-1', ts: 1795220510, vars: { book: mtPath, percent: '81' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c4-2', ts: 1795220520, vars: { book: donePath, percent: '100' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [mtPath]: {
              bookId: 'book-mt-9',
              title: 'Sample Series Vol. 9',
              author: 'Author Gamma',
              sdPath: mtPath,
              trackingMode: 'percentage',
              pageCount: 320,
              status: 'to-read',
              lastSyncedPercent: null,
              lastSyncedAt: null
            },
            [donePath]: {
              bookId: 'book-done-100',
              title: 'Finished Book Example',
              author: 'Author',
              sdPath: donePath,
              trackingMode: 'percentage',
              pageCount: 280,
              status: 'to-read',
              lastSyncedPercent: null,
              lastSyncedAt: null
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    assert.equal(syncAllBtn.textContent, 'Sync All (2)');
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 4 Sync All (to-read + 100% direct read) to finish'
    );
    assert.ok(bannerEl.textContent.includes('2 synced'), `Expected 2 synced, got "${bannerEl.textContent}"`);
    const mtPosts = sgState.posts.filter((p) => p.bid === 'book-mt-9');
    assert.equal(mtPosts.length, 2, 'Expected 2 POSTs for to-read mid-book (currently-reading + update-progress)');
    assert.equal(mtPosts[0].path, '/update-status.js');
    assert.equal(mtPosts[0].st, 'currently-reading');
    assert.ok(mtPosts[0].acceptEncoding.includes('gzip'));
    assert.equal(mtPosts[1].path, '/update-progress');
    assert.equal(mtPosts[1].val, 81);
    assert.ok(mtPosts[1].acceptEncoding.includes('gzip'));
    const donePosts = sgState.posts.filter((p) => p.bid === 'book-done-100');
    assert.equal(donePosts.length, 2, 'Expected direct status=read POST + read_instance date PATCH for 100% book');
    assert.equal(donePosts[0].path, '/update-status.js');
    assert.equal(donePosts[0].st, 'read');
    assert.ok(donePosts[0].acceptEncoding.includes('gzip'));
    assert.equal(donePosts[1].path, '/read_instances/900001');
    assert.equal(donePosts[1].method, 'patch');
    assert.ok(donePosts[1].acceptEncoding.includes('gzip'));
    assert.equal(sgState.books['book-mt-9'].lastReachedPercent, 81);
    assert.equal(sgState.books['book-done-100'].statusLabel, 'read');

    // Case 4b: Finishing an already currently-reading book at 100% must call status=read directly (0 /update-progress calls)
    sgState.posts.length = 0;
    const mtReadPath = '/Read/Sample Series Vol. 9 - Author Gamma.epub';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        JSON.stringify({ e: 'reader.exit', id: 'c4b-1', ts: 1795268657, vars: { book: mtReadPath, percent: '0' } }) + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [mtReadPath]: {
              bookId: 'book-mt-9',
              title: 'Sample Series Vol. 9',
              author: 'Author Gamma',
              sdPath: mtReadPath,
              trackingMode: 'percentage',
              pageCount: 320,
              status: 'currently-reading',
              lastSyncedPercent: 81,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 4b finishing currently-reading book to complete'
    );
    const mtFinishPosts = sgState.posts.filter((p) => p.bid === 'book-mt-9');
    assert.equal(mtFinishPosts.filter((p) => p.path === '/update-progress').length, 0, 'Must NOT post /update-progress at 100% right before status=read');
    assert.equal(mtFinishPosts[0].path, '/update-status.js');
    assert.equal(mtFinishPosts[0].st, 'read');
    assert.equal(sgState.books['book-mt-9'].statusLabel, 'read');
    assert.equal(sgState.books['book-mt-9'].lastReachedPercent, 100);

    // Case 5: Post-502 /api/fetch confirmation fallback succeeds when StoryGraph applied the update
    const lawsPath = '/Books/Non-Fiction/Author Alpha/Sample Non-Fiction A - Author Alpha.epub';
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].lastReachedPercent = 50;
    sgState.books['book-daily-laws'].lastReachedPages = 232;
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        JSON.stringify({ e: 'reader.exit', id: 'c5-1', ts: 1795220600, vars: { book: lawsPath, percent: '89' } }) + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 50,
              lastSyncedAt: '2026-01-01T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    force502AfterApply = true;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 5 post-502 confirmation fallback to succeed'
    );
    force502AfterApply = false;
    assert.ok(bannerEl.textContent.includes('1 synced'), `Expected 1 synced via 502 fallback, got "${bannerEl.textContent}"`);
    const mapAfterFallback = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterFallback.books[lawsPath].lastSyncedPercent, 89);

    // Case 6: Pre-apply 502 failure must NOT falsely mark synced and must show step label
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].lastReachedPercent = 50;
    sgState.books['book-daily-laws'].lastReachedPages = 232;
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 50,
              lastSyncedAt: '2026-01-01T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    force502BeforeApply = true;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'),
      'Expected Case 6 pre-apply 502 to report error'
    );
    force502BeforeApply = false;
    assert.ok(
      bannerEl.textContent.includes('0 synced') &&
        bannerEl.textContent.includes('1 failed') &&
        bannerEl.textContent.includes('Progress update failed'),
      `Expected Progress update failed error banner, got "${bannerEl.textContent}"`
    );
    assert.equal(sgState.books['book-daily-laws'].lastReachedPercent, 50);
    const mapAfterFailure = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterFailure.books[lawsPath].lastSyncedPercent, 50);

    // Case 7: Automatic date syncing during Sync All + header Sync Dates batch button & 502 date fallback
    const syncDatesBtn = mockContainer.querySelector('#sg-sync-dates');
    assert.ok(syncDatesBtn, '#sg-sync-dates button must render');

    // Case 7a: Unstarted 100% book with backfill startDate/lastDate automatically syncs status=read + /read_instances PATCH
    sgState.books['book-done-100'].statusLabel = 'to-read';
    sgState.books['book-done-100'].readInstanceId = null;
    sgState.books['book-done-100'].finishedLabel = null;
    sgState.books['book-done-100'].startDate = null;
    sgState.books['book-done-100'].finishDate = null;
    sgState.posts.length = 0;

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        JSON.stringify({ e: 'reader.exit', id: 'c7-1', ts: 1795220700, vars: { book: donePath, percent: '100' } }) + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/backfill.json',
      Buffer.from(
        JSON.stringify({
          books: {
            [donePath]: {
              sdPath: donePath,
              title: 'Finished Book Example',
              author: 'Author',
              percent: 100,
              rawPercent: 100,
              finished: true,
              startDate: '2026-10-19',
              lastDate: '2026-10-21',
              lastReadTs: 1792584000
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [donePath]: {
              bookId: 'book-done-100',
              title: 'Finished Book Example',
              author: 'Author',
              sdPath: donePath,
              trackingMode: 'percentage',
              pageCount: 280,
              status: 'to-read',
              lastSyncedPercent: null,
              lastSyncedAt: null
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 7a auto date sync on Sync All to finish'
    );
    const c7aPosts = sgState.posts.filter((p) => p.bid === 'book-done-100');
    assert.equal(c7aPosts.length, 2);
    assert.equal(c7aPosts[0].path, '/update-status.js');
    assert.equal(c7aPosts[0].st, 'read');
    assert.equal(c7aPosts[1].path, '/read_instances/900001');
    assert.equal(c7aPosts[1].startDate, '2026-10-19');
    assert.equal(c7aPosts[1].finishDate, '2026-10-21');
    assert.equal(sgState.books['book-done-100'].finishedLabel, 'Oct 21, 2026');
    const mapAfterC7a = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterC7a.books[donePath].lastSyncedStartDate, '2026-10-19');
    assert.equal(mapAfterC7a.books[donePath].lastSyncedFinishDate, '2026-10-21');

    // Case 7b: Sync Dates batch button updates Read & Currently Reading dates while preserving earlier Started date on Non-Fiction B
    const stoicPath = '/Books/Non-Fiction/Author Beta/Sample Non-Fiction B - Author Beta.epub';
    sgState.books['book-done-100'].statusLabel = 'read';
    sgState.books['book-done-100'].readInstanceId = '100000002';
    sgState.books['book-done-100'].finishedLabel = 'Nov 21, 2026';
    sgState.books['book-done-100'].startDate = null;
    sgState.books['book-done-100'].finishDate = null;
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].startJournalEntryId = 'je-laws-1';
    sgState.books['book-daily-laws'].startedLabel = 'Nov 21, 2026';
    sgState.books['book-daily-laws'].startDate = null;
    sgState.books['book-daily-stoic'].statusLabel = 'currently reading';
    sgState.books['book-daily-stoic'].startJournalEntryId = 'je-stoic-1';
    sgState.books['book-daily-stoic'].startedLabel = 'Oct 29, 2026';
    sgState.books['book-daily-stoic'].startDate = null;
    sgState.posts.length = 0;

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', id: 'c7b-1', ts: 1795220800, vars: { book: donePath, percent: '100' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c7b-2', ts: 1795220801, vars: { book: lawsPath, percent: '89' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c7b-3', ts: 1795220802, vars: { book: stoicPath, percent: '83' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/backfill.json',
      Buffer.from(
        JSON.stringify({
          books: {
            [donePath]: {
              sdPath: donePath,
              title: 'Finished Book Example',
              author: 'Author',
              percent: 100,
              rawPercent: 100,
              finished: true,
              startDate: '2026-11-15',
              lastDate: '2026-11-16',
              lastReadTs: 1794830400
            },
            [lawsPath]: {
              sdPath: lawsPath,
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              percent: 89,
              finished: false,
              startDate: '2026-10-20',
              lastDate: '2026-11-21',
              lastReadTs: 1795220801
            },
            [stoicPath]: {
              sdPath: stoicPath,
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              percent: 83,
              finished: false,
              startDate: '2026-10-31',
              lastDate: '2026-11-21',
              lastReadTs: 1795220802
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [donePath]: {
              bookId: 'book-done-100',
              title: 'Finished Book Example',
              author: 'Author',
              sdPath: donePath,
              status: 'read',
              lastSyncedPercent: 100,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            },
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              status: 'currently-reading',
              lastSyncedPercent: 89,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            },
            [stoicPath]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: stoicPath,
              status: 'currently-reading',
              lastSyncedPercent: 83,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    assert.equal(syncDatesBtn.disabled, false);
    assert.equal(syncDatesBtn.textContent, 'Sync Dates (3)');

    await syncDatesBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 7b Sync Dates batch to finish'
    );
    assert.ok(
      bannerEl.textContent.includes('2 updated') && bannerEl.textContent.includes('1 already matched'),
      `Expected 2 updated & 1 matched, got "${bannerEl.textContent}"`
    );
    assert.equal(syncDatesBtn.disabled, true, '#sg-sync-dates must disable once all dates are synced');
    assert.equal(syncDatesBtn.textContent, 'Sync Dates');

    const doneDatePost = sgState.posts.find((p) => p.bid === 'book-done-100');
    assert.ok(doneDatePost);
    assert.equal(doneDatePost.path, '/read_instances/100000002');
    assert.equal(doneDatePost.startDate, '2026-11-15');
    assert.equal(doneDatePost.finishDate, '2026-11-16');

    const lawsDatePost = sgState.posts.find((p) => p.bid === 'book-daily-laws');
    assert.ok(lawsDatePost);
    assert.equal(lawsDatePost.path, '/update-journal-entry-from-book');
    assert.equal(lawsDatePost.journalEntryId, 'je-laws-1');
    assert.equal(lawsDatePost.startDate, '2026-10-20');

    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-daily-stoic').length,
      0,
      'Earlier StoryGraph start date (Oct 29) must NOT be overwritten by later device date (Oct 31)'
    );
    assert.equal(sgState.books['book-daily-stoic'].startedLabel, 'Oct 29, 2026');

    // Case 7c: Post-502 fallback verification on a date PATCH succeeds when StoryGraph applied the date
    sgState.books['book-done-100'].finishedLabel = 'Nov 21, 2026';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [donePath]: {
              bookId: 'book-done-100',
              title: 'Finished Book Example',
              author: 'Author',
              sdPath: donePath,
              status: 'read',
              lastSyncedPercent: 100,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    force502AfterApply = true;
    await syncDatesBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'),
      'Expected Case 7c date PATCH post-502 fallback to succeed'
    );
    force502AfterApply = false;
    assert.ok(bannerEl.textContent.includes('1 updated'), `Expected 1 updated via 502 fallback, got "${bannerEl.textContent}"`);
    const mapAfterC7c = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterC7c.books[donePath].lastSyncedFinishDate, '2026-11-16');

    // Case 8: UI overhaul — filter tabs, collapsible sections, search/sort, state-aware actions, links & short dates
    const headerStatsEl = mockContainer.querySelector('#sg-header-stats');
    const tabsEl = mockContainer.querySelector('#sg-filter-tabs');
    const searchInput = mockContainer.querySelector('#sg-book-search');
    const sortSelect = mockContainer.querySelector('#sg-book-sort');
    assert.ok(headerStatsEl && tabsEl && searchInput && sortSelect, 'Toolbar tabs, search and sort controls must render');

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', id: 'c8-1', ts: 1795220800, vars: { book: donePath, percent: '100' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c8-2', ts: 1795220801, vars: { book: lawsPath, percent: '89' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c8-3', ts: 1795220802, vars: { book: stoicPath, percent: '83' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c8-4', ts: 1795220803, vars: { book: mtPath, percent: '81' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/backfill.json',
      Buffer.from(
        JSON.stringify({
          books: {
            [donePath]: {
              sdPath: donePath,
              title: 'Finished Book Example',
              author: 'Author',
              percent: 100,
              rawPercent: 100,
              finished: true,
              startDate: '2026-11-15',
              lastDate: '2026-11-16',
              lastReadTs: 1794830400
            },
            [lawsPath]: {
              sdPath: lawsPath,
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              percent: 89,
              finished: false,
              startDate: '2026-10-20',
              lastDate: '2026-11-21',
              lastReadTs: 1795220801
            },
            [stoicPath]: {
              sdPath: stoicPath,
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              percent: 83,
              finished: false,
              startDate: '2026-10-31',
              lastDate: '2026-11-21',
              lastReadTs: 1795220802
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [donePath]: {
              bookId: 'book-done-100',
              title: 'Finished Book Example',
              author: 'Author',
              sdPath: donePath,
              status: 'read',
              lastSyncedPercent: 100,
              lastSyncedStartDate: '2026-11-15',
              lastSyncedFinishDate: '2026-11-16',
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            },
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              status: 'currently-reading',
              lastSyncedPercent: 50,
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            },
            [stoicPath]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: stoicPath,
              status: 'currently-reading',
              lastSyncedPercent: 83,
              lastSyncedStartDate: '2026-10-31',
              lastSyncedAt: '2026-11-21T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');

    assert.ok(headerStatsEl.textContent.includes('2 reading') && headerStatsEl.textContent.includes('1 read') && headerStatsEl.textContent.includes('1 unlinked'));
    const tabButtons = tabsEl.querySelectorAll('button');
    const getTab = (f) => tabButtons.find((b) => b.getAttribute('data-filter') === f);
    assert.equal(getTab('all').textContent, 'All (4)');
    assert.equal(getTab('reading').textContent, 'Reading (2)');
    assert.equal(getTab('needs-sync').textContent, 'Needs Sync (1)');
    assert.equal(getTab('read').textContent, 'Read (1)');
    assert.equal(getTab('unlinked').textContent, 'Unlinked (1)');

    // Collapsible sections on All view
    const readingSec = booksListEl.querySelector('details[data-section="reading"]');
    const unlinkedSec = booksListEl.querySelector('details[data-section="unlinked"]');
    const readSec = booksListEl.querySelector('details[data-section="read"]');
    assert.ok(readingSec && unlinkedSec && readSec, 'All view must group into collapsible Reading, Unlinked & Read sections');
    assert.equal(readingSec.open, true);
    assert.equal(unlinkedSec.open, true);
    assert.equal(readSec.open, false, 'Read section must collapse by default when active/unlinked books exist');

    // Persisting collapsed/expanded toggle across re-renders
    readSec.open = true;
    await readSec.trigger('toggle');
    await refreshBtn.trigger('click');
    assert.equal(booksListEl.querySelector('details[data-section="read"]').open, true, 'Read section toggle state should persist');

    // Shortened same-year dates + clickable StoryGraph links + state-aware actions + backfilled Reading History
    assert.ok(booksListEl.textContent.includes('October 20 → November 21, 2026'), 'Expected shortened same-year range on Sample Non-Fiction A');
    assert.ok(booksListEl.textContent.includes('November 15 → November 16, 2026'), 'Expected shortened same-year range on Finished Book Example');
    const doneHistDet = booksListEl.querySelectorAll('details').find((d) => d.getAttribute('data-history-key') === donePath);
    assert.ok(doneHistDet, 'Finished Book Example must render collapsible Reading history from backfill dates');
    assert.ok(
      doneHistDet.textContent.includes('Started reading') &&
        doneHistDet.textContent.includes('November 15, 2026') &&
        doneHistDet.textContent.includes('November 16, 2026'),
      `Expected backfill milestones in Reading history, got "${doneHistDet.textContent}"`
    );
    const sgLinks = booksListEl.querySelectorAll('a.sg-book-link');
    assert.ok(sgLinks.some((a) => a.getAttribute('href') === 'https://app.thestorygraph.com/books/book-daily-laws'));

    const lawsSyncBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'sync' && b.getAttribute('data-key') === lawsPath);
    assert.ok(lawsSyncBtn.className.includes('sg-btn-primary') && lawsSyncBtn.textContent === 'Sync Now');

    const stoicSyncBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'sync' && b.getAttribute('data-key') === stoicPath);
    assert.ok(!stoicSyncBtn.className.includes('sg-btn-primary') && stoicSyncBtn.textContent === 'Re-sync');

    const doneSyncBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'sync' && b.getAttribute('data-key') === donePath);
    const doneMarkReadBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-read' && b.getAttribute('data-key') === donePath);
    assert.ok(doneSyncBtn && !doneSyncBtn.className.includes('sg-btn-primary') && doneSyncBtn.textContent === 'Re-sync');
    assert.equal(doneMarkReadBtn, undefined, 'Read book card must hide redundant Mark Read button');

    // Filter tabs switch cleanly between flat filtered views
    await tabsEl.trigger('click', { target: getTab('read') });
    assert.equal(booksListEl.querySelectorAll('details[data-section]').length, 0);
    assert.ok(booksListEl.textContent.includes('Finished Book Example') && !booksListEl.textContent.includes('Sample Non-Fiction A'));

    await tabsEl.trigger('click', { target: getTab('needs-sync') });
    assert.ok(booksListEl.textContent.includes('Sample Non-Fiction A') && !booksListEl.textContent.includes('Sample Non-Fiction B'));

    await tabsEl.trigger('click', { target: getTab('unlinked') });
    assert.ok(booksListEl.textContent.includes('Sample Series') && !booksListEl.textContent.includes('Sample Non-Fiction A'));

    // Search + sort
    await tabsEl.trigger('click', { target: getTab('all') });
    searchInput.value = 'Author Beta';
    await searchInput.trigger('input');
    assert.equal(booksListEl.querySelectorAll('details[data-section]').length, 0);
    assert.ok(booksListEl.textContent.includes('Sample Non-Fiction B') && !booksListEl.textContent.includes('Sample Non-Fiction A'));

    searchInput.value = '';
    await searchInput.trigger('input');
    sortSelect.value = 'title';
    await sortSelect.trigger('change');
    const readingTitles = booksListEl
      .querySelector('details[data-section="reading"]')
      .querySelectorAll('a.sg-book-link')
      .map((a) => a.textContent);
    assert.deepEqual(readingTitles, ['Sample Non-Fiction A↗', 'Sample Non-Fiction B↗']);

    // Case 9: Persistent per-day reading history UI, /update-progress-with-note journal sync & deduplication, and Compact preservation
    sortSelect.value = 'smart';
    await sortSelect.trigger('change');
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].progressType = 'percentage';
    sgState.books['book-daily-laws'].lastReachedPercent = 20;
    sgState.books['book-daily-laws'].lastReachedPages = 93;
    sgState.books['book-daily-laws'].journalEntries = [
      { date: '2026-10-20', percent: 20, pages: 93, note: '' }
    ];
    sgState.books['book-mt-9'].statusLabel = 'to-read';
    sgState.books['book-mt-9'].lastReachedPercent = 0;
    sgState.books['book-mt-9'].lastReachedPages = 0;
    sgState.books['book-mt-9'].journalEntries = [];
    sgState.posts.length = 0;

    const c9D1 = Math.floor(Date.UTC(2026, 9, 20, 12, 0, 0) / 1000);
    const c9D2 = Math.floor(Date.UTC(2026, 9, 22, 12, 0, 0) / 1000);
    const c9D3 = Math.floor(Date.UTC(2026, 9, 25, 12, 0, 0) / 1000);
    const c9M1 = Math.floor(Date.UTC(2026, 10, 18, 12, 0, 0) / 1000);
    const c9M2 = Math.floor(Date.UTC(2026, 10, 20, 12, 0, 0) / 1000);

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 1, books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/backfill.json',
      Buffer.from(JSON.stringify({ books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.session', id: 'c9-1', ts: c9D1, vars: { book: lawsPath, start_progress_bp: '0', end_progress_bp: '2000', progress_scale: '10000', duration_seconds: '600' } }),
          JSON.stringify({ e: 'reader.session', id: 'c9-2', ts: c9D2, vars: { book: lawsPath, start_progress_bp: '2000', end_progress_bp: '5500', progress_scale: '10000', duration_seconds: '1200' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c9-3', ts: c9D3, vars: { book: lawsPath, percent: '89' } }),
          JSON.stringify({ e: 'reader.session', id: 'c9-4', ts: c9M1, vars: { book: mtPath, start_progress_bp: '0', end_progress_bp: '4000', progress_scale: '10000', duration_seconds: '900' } }),
          JSON.stringify({ e: 'reader.session', id: 'c9-5', ts: c9M2, vars: { book: mtPath, start_progress_bp: '4000', end_progress_bp: '8100', progress_scale: '10000', duration_seconds: '1500' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              status: 'currently-reading',
              lastSyncedPercent: 20,
              lastSyncedStartDate: '2026-10-20'
            },
            [mtPath]: {
              bookId: 'book-mt-9',
              title: 'Sample Series Vol. 9',
              author: 'Author Gamma',
              sdPath: mtPath,
              status: 'to-read',
              lastSyncedPercent: null
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');

    const lawsHistDet = booksListEl
      .querySelectorAll('details')
      .find((d) => d.getAttribute('data-history-key') === lawsPath);
    assert.ok(lawsHistDet, 'Expected collapsible Reading history details on Sample Non-Fiction A');
    assert.ok(lawsHistDet.textContent.includes('Reading history · 3 days'));
    assert.ok(lawsHistDet.textContent.includes('October 25, 2026'));

    // Click Sync Journal on Sample Non-Fiction A -> skips existing 2026-10-20, posts 2026-10-22 (55%) & 2026-10-25 (89%)
    const syncJournalBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath);
    assert.ok(syncJournalBtn && syncJournalBtn.textContent.includes('Sync Journal (3)'));
    await booksListEl.trigger('click', { target: syncJournalBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Journal synced'),
      'Expected Sync Journal on Sample Non-Fiction A to finish'
    );
    const lawsJournalPosts = sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note');
    assert.equal(lawsJournalPosts.length, 2, 'Existing StoryGraph journal entry (2026-10-20) must not be duplicated');
    assert.equal(lawsJournalPosts[0].date, '2026-10-22');
    assert.equal(lawsJournalPosts[0].val, 55);
    assert.equal(lawsJournalPosts[1].date, '2026-10-25');
    assert.equal(lawsJournalPosts[1].val, 89);

    // Enable optional duration notes and run Sync All -> auto-syncs Sample Series Vol. 9 multi-day journal with duration notes + compacts outbox while preserving reading-history.json
    const journalNotesCheck = mockContainer.querySelector('#sg-journal-notes');
    assert.ok(journalNotesCheck);
    journalNotesCheck.checked = true;
    await journalNotesCheck.trigger('change');

    sgState.posts.length = 0;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Sync All complete'),
      'Expected Case 9 Sync All multi-day auto-journal to finish'
    );
    const mtJournalPosts = sgState.posts.filter((p) => p.bid === 'book-mt-9' && p.path === '/update-progress-with-note');
    assert.equal(mtJournalPosts.length, 2, 'Expected both multi-day sessions posted chronologically during Sync All');
    assert.equal(mtJournalPosts[0].date, '2026-11-18');
    assert.equal(mtJournalPosts[0].val, 40);
    assert.equal(mtJournalPosts[0].note, '15m read on CrossPoint');
    assert.equal(mtJournalPosts[1].date, '2026-11-20');
    assert.equal(mtJournalPosts[1].val, 81);
    assert.equal(mtJournalPosts[1].note, '25m read on CrossPoint');
    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-mt-9' && p.path === '/update-progress').length,
      0,
      'Must skip redundant /update-progress when /update-progress-with-note already pushed final 81%'
    );

    const savedHistJson = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(Object.keys(savedHistJson.books[lawsPath].days).length, 3, 'All 3 days must survive Auto-Compact in reading-history.json');
    assert.equal(savedHistJson.books[lawsPath].days['2026-10-20'].syncedToJournal, true);
    assert.equal(savedHistJson.books[lawsPath].days['2026-10-22'].syncedToJournal, true);
    assert.equal(savedHistJson.books[lawsPath].days['2026-10-25'].syncedToJournal, true);
    assert.equal(savedHistJson.books[mtPath].days['2026-11-18'].syncedToJournal, true);
    assert.equal(savedHistJson.books[mtPath].days['2026-11-20'].syncedToJournal, true);

    // Inline multi-line Session History importer (replaces single-line window.prompt)
    const importHistBtn = mockContainer.querySelector('#sg-import-history');
    const importHistBox = mockContainer.querySelector('#sg-history-import-box');
    const importHistTa = mockContainer.querySelector('#sg-history-textarea');
    const importHistRunBtn = mockContainer.querySelector('#sg-history-import-run');
    const importHistCancelBtn = mockContainer.querySelector('#sg-history-import-cancel');
    assert.ok(importHistBtn && importHistBox && importHistTa && importHistRunBtn && importHistCancelBtn, 'Inline history importer UI elements must exist');
    assert.equal(importHistBox.classList.contains('show'), false);

    await importHistBtn.trigger('click');
    assert.equal(importHistBox.classList.contains('show'), true, 'Clicking Import Session History must reveal inline box');

    importHistTa.value = [
      JSON.stringify({ e: 'reader.session', id: 'ui-imp-1', ts: Math.floor(Date.UTC(2026, 9, 18, 12, 0, 0) / 1000), vars: { book: lawsPath, percent: '12', duration_seconds: '480' } }),
      JSON.stringify({ title: 'Sample Non-Fiction A', ended_at: '2026-10-19T12:00:00Z', progress: 18, duration: 300 })
    ].join('\n');
    await importHistRunBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Imported 2 session(s)'),
      'Expected inline multi-line session history import to succeed'
    );
    assert.ok(bannerEl.className.includes('sg-ok'));
    assert.equal(importHistBox.classList.contains('show'), false, 'Inline importer box should close after successful import');
    const afterImpHist = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(afterImpHist.books[lawsPath].days['2026-10-18'].endPercent, 12);
    assert.equal(afterImpHist.books[lawsPath].days['2026-10-19'].endPercent, 18);

    // Even if events.jsonl was compacted with percent: "0", buildBookRows must roll up 100% from reading-history.json
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        JSON.stringify({ e: 'reader.exit', id: 'compact-z', ts: 1795308186, vars: { book: mtPath, percent: '0', duration_seconds: '2400' } }) + '\n',
        'utf8'
      ).toString('base64')
    );
    afterImpHist.books[mtPath].days['2026-11-22'] = {
      date: '2026-11-22',
      startPercent: 81,
      endPercent: 100,
      durationSeconds: 3600,
      sessions: 1,
      syncedToJournal: true,
      seenIds: ['v10-100']
    };
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify(afterImpHist), 'utf8').toString('base64')
    );
    await refreshBtn.trigger('click');
    assert.ok(booksListEl.textContent.includes('100% — Ready'), 'Expected 100% rolled up from reading-history.json despite 0% in events.jsonl');

    // Invariant 4 & 5: Clicking standalone Sync Journal on a 100% book delegates to syncBookCore (marks Read directly and never leaves book in Currently Reading)
    afterImpHist.books[mtPath].days['2026-11-22'].syncedToJournal = false;
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify(afterImpHist), 'utf8').toString('base64')
    );
    await refreshBtn.trigger('click');
    sgState.posts.length = 0;
    const mtSyncJournalBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === mtPath);
    assert.ok(mtSyncJournalBtn, 'Expected Sync Journal button on 100% book with unsynced 100% day');
    await booksListEl.trigger('click', { target: mtSyncJournalBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && sgState.books['book-mt-9'].statusLabel === 'read',
      'Expected standalone Sync Journal on 100% book to mark book Read on StoryGraph'
    );
    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-mt-9' && p.path === '/update-progress-with-note' && p.val === 100).length,
      0,
      'Standalone Sync Journal must not post 100% progress-with-note before status=read'
    );
    assert.ok(
      sgState.posts.some((p) => p.bid === 'book-mt-9' && p.path === '/update-status.js' && p.st === 'read'),
      'Standalone Sync Journal on 100% book must transition status to read'
    );

    // Case 10: Automated Reading Journal cleanup (parseStoryGraphJournalPage + planJournalCleanup + #sg-clean-journals)
    const sampleCleanupJournalHtml = `<!DOCTYPE html><html><head><title>Journal</title><meta name="csrf-token" content="tok-clean"></head><body>
      <span class="journal-entry-panes">
        <div class="mb-3"><p>31 October 2026 <a href="/journal_entries/je-start/edit">Edit</a></p><span>Started reading</span></div>
        <div class="mb-3"><p>2 November 2026 <a href="/journal_entries/je-fin/edit">Edit</a></p><span>Finished</span><p>0 pages read <span class="font-normal">(203 pages out of 203)</span></p></div>
        <div class="mb-3"><p>21 November 2026 <a href="/journal_entries/je-stray-100/edit">Edit</a></p><div>100%</div><p>203 pages read <span class="font-normal">(203 pages out of 203)</span></p></div>
        <div class="mb-3"><p>22 November 2026 <a href="/journal_entries/je-zero/edit">Edit</a></p><div>0%</div><p>0 pages read <span class="font-normal">(0 pages out of 203)</span></p></div>
      </span>
    </body></html>`;
    const parsedCleanupJournal = sg.parseStoryGraphJournalPage(sampleCleanupJournalHtml);
    assert.equal(parsedCleanupJournal.csrf, 'tok-clean');
    assert.equal(parsedCleanupJournal.entries.length, 4);
    assert.equal(parsedCleanupJournal.entries[0].entryId, 'je-start');
    assert.equal(parsedCleanupJournal.entries[0].statusKind, 'started');
    assert.equal(parsedCleanupJournal.entries[0].isStatus, true);
    assert.equal(parsedCleanupJournal.entries[1].entryId, 'je-fin');
    assert.equal(parsedCleanupJournal.entries[1].statusKind, 'finished');
    assert.equal(parsedCleanupJournal.entries[1].isStatus, true);
    assert.equal(parsedCleanupJournal.entries[1].pagesDelta, 0);
    assert.equal(parsedCleanupJournal.entries[1].totalPages, 203);
    assert.equal(parsedCleanupJournal.entries[2].entryId, 'je-stray-100');
    assert.equal(parsedCleanupJournal.entries[2].isStatus, false);
    assert.equal(parsedCleanupJournal.entries[2].percent, 100);
    assert.equal(parsedCleanupJournal.entries[2].pagesDelta, 203);
    assert.equal(parsedCleanupJournal.entries[3].entryId, 'je-zero');
    assert.equal(parsedCleanupJournal.entries[3].percent, 0);

    const cleanupPlanA = sg.planJournalCleanup(parsedCleanupJournal.entries);
    assert.equal(cleanupPlanA.updates.length, 1, 'Expected 1 update transferring page credit to Finished entry');
    assert.equal(cleanupPlanA.updates[0].entryId, 'je-fin');
    assert.equal(cleanupPlanA.updates[0].pagesRead, 203);
    assert.equal(cleanupPlanA.updates[0].pagesReadTotal, 203);
    assert.deepEqual(
      Array.from(cleanupPlanA.deletes, (d) => d.entryId),
      ['je-zero', 'je-stray-100'],
      'Expected bogus 0% and stray 100% entries marked for deletion'
    );

    // Same-day intermediate entry alongside Finished that already credits full book pages
    const cleanupPlanB = sg.planJournalCleanup([
      { entryId: 'je-s', date: '2026-11-19', statusKind: 'started', isStatus: true, percent: null, pages: null, pagesDelta: null, totalPages: null },
      { entryId: 'je-81', date: '2026-11-21', statusKind: null, isStatus: false, percent: 81, pages: 254, pagesDelta: 254, totalPages: 314 },
      { entryId: 'je-f', date: '2026-11-21', statusKind: 'finished', isStatus: true, percent: 100, pages: 314, pagesDelta: 314, totalPages: 314 }
    ]);
    assert.equal(cleanupPlanB.updates.length, 0);
    assert.deepEqual(Array.from(cleanupPlanB.deletes, (d) => d.entryId), ['je-81']);

    // UI button #sg-clean-journals end-to-end execution
    const cleanJournalsBtn = mockContainer.querySelector('#sg-clean-journals');
    assert.ok(cleanJournalsBtn, '#sg-clean-journals button must render');
    sgState.books['book-mt-9'].journalEntries = [
      { entryId: 'je-mt-start', date: '2026-11-01', statusKind: 'started', isStatus: true },
      { entryId: 'je-mt-fin', date: '2026-11-05', statusKind: 'finished', isStatus: true, pagesDelta: 0, pages: 320, totalPages: 320 },
      { entryId: 'je-mt-stray100', date: '2026-11-21', statusKind: null, isStatus: false, percent: 100, pagesDelta: 320, pages: 320, totalPages: 320 },
      { entryId: 'je-mt-zero', date: '2026-11-22', statusKind: null, isStatus: false, percent: 0, pagesDelta: 0, pages: 0, totalPages: 320 }
    ];
    sgState.posts.length = 0;
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Journal cleanup complete'),
      'Expected #sg-clean-journals batch cleanup to complete'
    );
    assert.ok(
      bannerEl.textContent.includes('2 redundant/0% entry(s) deleted') &&
        bannerEl.textContent.includes('1 Finished page credit(s) repaired'),
      `Expected cleanup summary banner, got "${bannerEl.textContent}"`
    );
    assert.equal(sgState.books['book-mt-9'].journalEntries.length, 2, 'Only Started and Finished entries should remain');
    assert.equal(sgState.books['book-mt-9'].journalEntries[1].pagesDelta, 320, 'Finished entry should receive 320 pages credit');

    // Case 11: All 15 Per-Session Reading Diary Acceptance Criteria (v3)
    // Helper to build local Unix timestamps on 2026-11-22 at specific local hours/minutes
    const localTs = (year, month, day, hour, minute, second = 0) =>
      Math.floor(new Date(year, month - 1, day, hour, minute, second).getTime() / 1000);

    const t0915 = localTs(2026, 11, 22, 9, 15, 0);
    const t1340 = localTs(2026, 11, 22, 13, 40, 0);
    const t2010 = localTs(2026, 11, 22, 20, 10, 0);

    // Acceptance Test 1, 2, 3, 4:
    // - Three sessions on one day (15s, 12m, 45m)
    // - Two sessions with identical progress (32% -> 32%)
    // - Two sessions with identical duration (15s and 15s)
    // - 15-second session with 0% progress change (0% -> 0% and 32% -> 32%)
    // - Test 9: Progress checkpoint without session (reader.exit advancing % with no reader.session)
    const threeSessEvents = [
      JSON.stringify({
        e: 'reader.session',
        id: 's-day-1',
        ts: t0915 + 15,
        vars: {
          book: lawsPath,
          start_time: String(t0915),
          end_time: String(t0915 + 15),
          duration_seconds: '15',
          start_progress_bp: '3200',
          end_progress_bp: '3200',
          progress_scale: '10000'
        }
      }),
      JSON.stringify({
        e: 'reader.session',
        id: 's-day-2',
        ts: t1340 + 720,
        vars: {
          book: lawsPath,
          start_time: String(t1340),
          end_time: String(t1340 + 720),
          duration_seconds: '720',
          start_progress_bp: '3200',
          end_progress_bp: '3500',
          progress_scale: '10000'
        }
      }),
      JSON.stringify({
        e: 'reader.session',
        id: 's-day-3',
        ts: t2010 + 2700,
        vars: {
          book: lawsPath,
          start_time: String(t2010),
          end_time: String(t2010 + 2700),
          duration_seconds: '2700',
          start_progress_bp: '3500',
          end_progress_bp: '4200',
          progress_scale: '10000'
        }
      }),
      JSON.stringify({
        e: 'reader.exit',
        id: 's-chk-4',
        ts: t2010 + 3600,
        vars: {
          book: lawsPath,
          percent: '45'
        }
      })
    ].join('\n') + '\n';

    const mergedThree = sg.mergeEventsIntoHistory({ version: 2, books: {} }, threeSessEvents);
    const lawsSessions = Array.from(mergedThree.history.books[lawsPath].sessions);
    assert.equal(lawsSessions.length, 4, 'Test 1 & 9: Expected 3 reading_session records + 1 progress_checkpoint');
    assert.equal(lawsSessions[0].recordType, 'reading_session');
    assert.equal(lawsSessions[0].durationSeconds, 15);
    assert.equal(lawsSessions[0].startPercent, 32);
    assert.equal(lawsSessions[0].endPercent, 32);
    assert.equal(lawsSessions[1].recordType, 'reading_session');
    assert.equal(lawsSessions[1].durationSeconds, 720);
    assert.equal(lawsSessions[2].recordType, 'reading_session');
    assert.equal(lawsSessions[2].durationSeconds, 2700);
    assert.equal(lawsSessions[3].recordType, 'progress_checkpoint');
    assert.equal(lawsSessions[3].endPercent, 45);
    assert.equal(mergedThree.history.books[lawsPath].days['2026-11-22'].durationSeconds, 3435, 'Derived daily total must equal 57m 15s (3435s)');
    assert.equal(mergedThree.history.books[lawsPath].days['2026-11-22'].sessions, 3);

    // Test 4: 15-second session at 0% -> 0% on page 1 is preserved
    const zeroPctSess = sg.mergeEventsIntoHistory(
      { version: 2, books: {} },
      JSON.stringify({
        e: 'reader.session',
        id: 's-zero-15s',
        ts: t0915 + 15,
        vars: {
          book: lawsPath,
          start_time: String(t0915),
          end_time: String(t0915 + 15),
          duration_seconds: '15',
          start_progress_bp: '0',
          end_progress_bp: '0',
          progress_scale: '10000'
        }
      })
    );
    assert.equal(zeroPctSess.history.books[lawsPath].sessions.length, 1, 'Test 4: 15s session at 0% must be preserved');
    assert.equal(zeroPctSess.history.books[lawsPath].sessions[0].durationSeconds, 15);
    assert.equal(zeroPctSess.history.books[lawsPath].sessions[0].endPercent, 0);

    // Test 8: Historical import with reordered & repeated identical records produces deterministic sessionIds and 0 duplicates
    const impLineA = { title: 'Sample Non-Fiction A', started_at: '2026-11-20T09:00:00Z', ended_at: '2026-11-20T09:15:00Z', progress: 25, duration: 900 };
    const impLineB = { title: 'Sample Non-Fiction A', started_at: '2026-11-20T14:00:00Z', ended_at: '2026-11-20T14:15:00Z', progress: 25, duration: 900 };
    const impLineBClone = { title: 'Sample Non-Fiction A', started_at: '2026-11-20T14:00:00Z', ended_at: '2026-11-20T14:15:00Z', progress: 25, duration: 900 };
    const knownRowsMock = [{ sdPath: lawsPath, title: 'Sample Non-Fiction A' }];
    const impOrder1 = sg.importSessionHistoryPayload({ version: 2, books: {} }, [impLineA, impLineB, impLineBClone], knownRowsMock);
    const impOrder2 = sg.importSessionHistoryPayload({ version: 2, books: {} }, [impLineB, impLineA, impLineBClone], knownRowsMock);
    const idsOrder1 = Array.from(impOrder1.history.books[lawsPath].sessions, (s) => s.sessionId).sort();
    const idsOrder2 = Array.from(impOrder2.history.books[lawsPath].sessions, (s) => s.sessionId).sort();
    assert.equal(idsOrder1.length, 3, 'Test 8: Expected 3 sessions including 2 identical keyless records');
    assert.deepEqual(idsOrder1, idsOrder2, 'Test 8: Reordering import file must yield identical deterministic sessionIds');
    const reImp = sg.importSessionHistoryPayload(impOrder1.history, [impLineB, impLineA, impLineBClone], knownRowsMock);
    assert.equal(reImp.history.books[lawsPath].sessions.length, 3, 'Test 8: Re-importing same records must create 0 duplicates');

    // Test 14: Migration from v1 daily history creates legacy_daily_summary without inventing fake sessions
    const migratedV1 = sg.cloneHistoryData({
      version: 1,
      books: {
        [lawsPath]: {
          days: {
            '2026-11-10': {
              date: '2026-11-10',
              startPercent: 10,
              endPercent: 30,
              durationSeconds: 3435,
              sessions: 3,
              syncedToJournal: true,
              seenIds: ['old-1', 'old-2', 'old-3']
            }
          }
        }
      }
    });
    assert.equal(migratedV1.books[lawsPath].sessions.length, 1, 'Test 14: v1 daily aggregate must migrate as 1 legacy_daily_summary');
    assert.equal(migratedV1.books[lawsPath].sessions[0].recordType, 'legacy_daily_summary');
    assert.equal(migratedV1.books[lawsPath].sessions[0].legacySessionCount, 3);

    // Test 15: Session spanning midnight (23:40 Nov 21 -> 00:25 Nov 22)
    const tMidStart = localTs(2026, 11, 21, 23, 40, 0);
    const tMidEnd = localTs(2026, 11, 22, 0, 25, 0);
    const midHist = sg.mergeEventsIntoHistory(
      { version: 2, books: {} },
      JSON.stringify({
        e: 'reader.session',
        id: 's-midnight',
        ts: tMidEnd,
        vars: {
          book: lawsPath,
          start_time: String(tMidStart),
          end_time: String(tMidEnd),
          duration_seconds: '2700',
          start_progress_bp: '4000',
          end_progress_bp: '5000',
          progress_scale: '10000'
        }
      })
    );
    const midSess = midHist.history.books[lawsPath].sessions[0];
    assert.equal(midSess.startDate, '2026-11-21', 'Test 15: Midnight session must record startDate on Day 1');
    assert.equal(midSess.date, '2026-11-22', 'Test 15: Midnight session must assign canonical journal date on Day 2 (endTime)');
    const midNote = sg.formatSessionJournalNote(midSess, true);
    assert.equal(midNote, '23:40 (Nov 21)–00:25 · 45m read on CrossPoint', 'Test 15: Midnight note must show date crossover');
    assert.equal(
      sg.formatSessionJournalNote(midSess, true, 'X4 Pro'),
      '23:40 (Nov 21)–00:25 · 45m read on X4 Pro',
      'Custom deviceLabel must override default CrossPoint label'
    );

    // Test 1, 2, 3, 5, 7, 11: End-to-end UI rendering & StoryGraph sync of multiple same-day sessions (including identical progress/duration & disabled notes)
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].progressType = 'percentage';
    sgState.books['book-daily-laws'].lastReachedPercent = 32;
    sgState.books['book-daily-laws'].lastReachedPages = 148;
    sgState.books['book-daily-laws'].journalEntries = [];
    sgState.posts.length = 0;

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 2, books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(threeSessEvents, 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              status: 'currently-reading',
              lastSyncedPercent: 32
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');

    const lawsDiaryDet = booksListEl
      .querySelectorAll('details')
      .find((d) => d.getAttribute('data-history-key') === lawsPath);
    assert.ok(lawsDiaryDet, 'Expected Reading history details for 3 same-day sessions');
    assert.ok(
      lawsDiaryDet.textContent.includes('3 sessions') &&
        lawsDiaryDet.textContent.includes('57m 15s total') &&
        lawsDiaryDet.textContent.includes('Morning') &&
        lawsDiaryDet.textContent.includes('Afternoon') &&
        lawsDiaryDet.textContent.includes('Evening') &&
        lawsDiaryDet.textContent.includes('Reading session 1') &&
        lawsDiaryDet.textContent.includes('Reading session 2') &&
        lawsDiaryDet.textContent.includes('Reading session 3') &&
        lawsDiaryDet.textContent.includes('Progress checkpoint'),
      `Expected session-level diary UI with Morning/Afternoon/Evening, 57m 15s total & Progress checkpoint, got "${lawsDiaryDet.textContent}"`
    );

    const lawsDiarySyncBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath);
    assert.ok(lawsDiarySyncBtn && lawsDiarySyncBtn.textContent.includes('Sync Journal (4)'));
    await booksListEl.trigger('click', { target: lawsDiarySyncBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Journal synced'),
      'Expected 3 same-day sessions + 1 checkpoint to sync to StoryGraph'
    );
    const diaryPosts = sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note');
    assert.equal(diaryPosts.length, 4, 'Test 1: All 3 same-day sessions + 1 progress checkpoint must be posted independently');
    assert.equal(diaryPosts[0].note, '09:15 · 15s read on CrossPoint');
    assert.equal(diaryPosts[1].note, '13:40–13:52 · 12m read on CrossPoint');
    assert.equal(diaryPosts[2].note, '20:10–20:55 · 45m read on CrossPoint');

    // Test 7: Repeated synchronization sends 0 duplicate POSTs
    sgState.posts.length = 0;
    await syncAllBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Expected repeated sync to finish'
    );
    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note').length,
      0,
      'Test 7: Repeated synchronization must post 0 duplicate journal entries'
    );

    // Test 5 & 11: Two identical sessions on the same day with duration notes disabled (empty notes) -> both posted, bound to distinct journalEntryIds, and both survive Clean Journals
    journalNotesCheck.checked = false;
    await journalNotesCheck.trigger('change');
    sgState.books['book-daily-laws'].journalEntries = [];
    sgState.posts.length = 0;

    const twoIdenticalEmptyNoteEvents = [
      JSON.stringify({
        e: 'reader.session',
        id: 's-ident-1',
        ts: t0915 + 15,
        vars: { book: lawsPath, duration_seconds: '15', start_progress_bp: '3200', end_progress_bp: '3200', progress_scale: '10000' }
      }),
      JSON.stringify({
        e: 'reader.session',
        id: 's-ident-2',
        ts: t0915 + 45,
        vars: { book: lawsPath, duration_seconds: '15', start_progress_bp: '3200', end_progress_bp: '3200', progress_scale: '10000' }
      })
    ].join('\n') + '\n';

    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 2, books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(twoIdenticalEmptyNoteEvents, 'utf8').toString('base64')
    );
    await refreshBtn.trigger('click');
    const identSyncBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath);
    await booksListEl.trigger('click', { target: identSyncBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Journal synced'),
      'Expected 2 identical empty-note sessions to sync'
    );
    const identPosts = sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note');
    assert.equal(identPosts.length, 2, 'Test 2, 3, 5, 11: Both identical empty-note sessions must be posted');
    assert.equal(identPosts[0].note, '');
    assert.equal(identPosts[1].note, '');
    const histAfterIdent = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    const ledgerSessions = histAfterIdent.books[lawsPath].sessions;
    assert.equal(ledgerSessions.length, 2);
    assert.ok(ledgerSessions[0].journalEntryId && ledgerSessions[1].journalEntryId);
    assert.notEqual(ledgerSessions[0].journalEntryId, ledgerSessions[1].journalEntryId, 'Each identical session must bind a distinct journalEntryId');

    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Expected Clean Journals after identical empty-note sessions to finish'
    );
    assert.equal(
      sgState.books['book-daily-laws'].journalEntries.length,
      2,
      'Test 5 & 11: Clean Journals must preserve both ledger-bound identical sessions even with empty notes'
    );
    journalNotesCheck.checked = true;
    await journalNotesCheck.trigger('change');

    // Test 6 & 12: Interrupted synchronization reconciliation (single match vs ambiguous multiple matches)
    sgState.books['book-daily-laws'].journalEntries = [
      { entryId: 'je-pre-1', date: '2026-11-22', percent: 30, pages: 139, note: '' },
      { entryId: 'je-inflight-single', date: '2026-11-22', percent: 35, pages: 162, note: '12m read on CrossPoint' }
    ];
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from('\n', 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [lawsPath]: {
              sessions: [
                {
                  sessionId: 's-interrupted-1',
                  recordType: 'reading_session',
                  date: '2026-11-22',
                  startPercent: 30,
                  endPercent: 35,
                  durationSeconds: 720,
                  syncStatus: 'in_flight',
                  syncedToJournal: false,
                  prePostRemoteIds: ['je-pre-1']
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    sgState.posts.length = 0;
    const recSingleBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath);
    await booksListEl.trigger('click', { target: recSingleBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Expected single-match in_flight reconciliation to complete'
    );
    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note').length,
      0,
      'Test 6: Single matching remote entry after interrupted sync must reconcile with 0 duplicate POSTs'
    );
    const histAfterSingleRec = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(histAfterSingleRec.books[lawsPath].sessions[0].syncStatus, 'synced');
    assert.equal(histAfterSingleRec.books[lawsPath].sessions[0].journalEntryId, 'je-inflight-single');

    // Test 12: Ambiguous multiple remote matches after interrupted sync -> flags needs_reconciliation without guessing or re-posting
    sgState.books['book-daily-laws'].journalEntries = [
      { entryId: 'je-pre-1', date: '2026-11-22', percent: 30, pages: 139, note: '' },
      { entryId: 'je-ambig-a', date: '2026-11-22', percent: 40, pages: 186, note: '15m read on CrossPoint' },
      { entryId: 'je-ambig-b', date: '2026-11-22', percent: 40, pages: 186, note: '15m read on CrossPoint' }
    ];
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [lawsPath]: {
              sessions: [
                {
                  sessionId: 's-interrupted-ambig',
                  recordType: 'reading_session',
                  date: '2026-11-22',
                  startPercent: 35,
                  endPercent: 40,
                  durationSeconds: 900,
                  syncStatus: 'in_flight',
                  syncedToJournal: false,
                  prePostRemoteIds: ['je-pre-1']
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    sgState.posts.length = 0;
    const recAmbigBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath);
    await booksListEl.trigger('click', { target: recAmbigBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Expected ambiguous in_flight reconciliation to complete'
    );
    assert.equal(
      sgState.posts.filter((p) => p.bid === 'book-daily-laws' && p.path === '/update-progress-with-note').length,
      0,
      'Test 12: Ambiguous interrupted session must not re-post'
    );
    const histAfterAmbig = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(histAfterAmbig.books[lawsPath].sessions[0].syncStatus, 'needs_reconciliation');
    assert.deepEqual(histAfterAmbig.books[lawsPath].sessions[0].candidateJournalEntryIds, ['je-ambig-a', 'je-ambig-b']);
    assert.ok(booksListEl.textContent.includes('Needs reconciliation'), 'Test 12: UI must display Needs reconciliation badge');

    // Test 12b: Reconciliation actions (Open Journal link, Retry re-queues, Mark Synced binds a candidate without posting)
    assert.ok(
      booksListEl.querySelectorAll('a').some((a) => String(a.getAttribute('href') || '').includes('/journal?book_id=book-daily-laws')),
      'Test 12b: Open Journal link must be rendered for books needing reconciliation'
    );
    const findReconBtn = (act) =>
      booksListEl
        .querySelectorAll('button')
        .find((b) => b.getAttribute('data-act') === act && b.getAttribute('data-sid') === 's-interrupted-ambig');
    confirmResult = true;
    await booksListEl.trigger('click', { target: findReconBtn('recon-retry') });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Expected Retry to finish');
    const histAfterRetry = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(histAfterRetry.books[lawsPath].sessions[0].syncStatus, 'pending', 'Test 12b: Retry must re-queue as pending');
    assert.equal(histAfterRetry.books[lawsPath].sessions[0].candidateJournalEntryIds, null);
    assert.ok(
      booksListEl.querySelectorAll('button').some((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === lawsPath),
      'Test 12b: Re-queued session must offer Sync Journal'
    );
    // Restore the ambiguous state, then resolve with Mark Synced
    histAfterRetry.books[lawsPath].sessions[0].syncStatus = 'needs_reconciliation';
    histAfterRetry.books[lawsPath].sessions[0].candidateJournalEntryIds = ['je-ambig-a', 'je-ambig-b'];
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify(histAfterRetry), 'utf8').toString('base64')
    );
    await refreshBtn.trigger('click');
    sgState.posts.length = 0;
    await booksListEl.trigger('click', { target: findReconBtn('recon-mark') });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Expected Mark Synced to finish');
    const histAfterMark = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(histAfterMark.books[lawsPath].sessions[0].syncStatus, 'synced', 'Test 12b: Mark Synced must set synced');
    assert.equal(histAfterMark.books[lawsPath].sessions[0].journalEntryId, 'je-ambig-a', 'Test 12b: Mark Synced binds first unclaimed candidate');
    assert.equal(sgState.posts.length, 0, 'Test 12b: Mark Synced must not post anything to StoryGraph');
    assert.ok(!booksListEl.textContent.includes('Needs reconciliation'), 'Test 12b: badge must clear after Mark Synced');

    // Test 10 & 13: Final 100% reading session with duration note is posted, retained alongside Read status, and preserved by Clean Journals
    sgState.books['book-mt-9'].statusLabel = 'currently reading';
    sgState.books['book-mt-9'].lastReachedPercent = 76;
    sgState.books['book-mt-9'].lastReachedPages = 243;
    sgState.books['book-mt-9'].journalEntries = [
      { entryId: 'je-mt10-start', date: '2026-11-21', statusKind: 'started', isStatus: true },
      { entryId: 'je-mt10-76', date: '2026-11-22', statusKind: null, isStatus: false, percent: 76, pages: 243, pagesDelta: 121, totalPages: 320, note: '40m read on CrossPoint' }
    ];
    sgState.posts.length = 0;
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [mtPath]: {
              sessions: [
                {
                  sessionId: 's-final-100',
                  recordType: 'reading_session',
                  date: '2026-11-22',
                  startTime: t2010,
                  endTime: t2010 + 2700,
                  startPercent: 76,
                  endPercent: 100,
                  durationSeconds: 2700,
                  syncStatus: 'pending',
                  syncedToJournal: false
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [mtPath]: {
              bookId: 'book-mt-9',
              title: 'Sample Series Vol. 9',
              author: 'Author Gamma',
              sdPath: mtPath,
              status: 'currently-reading',
              lastSyncedPercent: 76
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    const final100SyncBtn = booksListEl
      .querySelectorAll('button')
      .find((b) => b.getAttribute('data-act') === 'sync-journal' && b.getAttribute('data-key') === mtPath);
    await booksListEl.trigger('click', { target: final100SyncBtn });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && sgState.books['book-mt-9'].statusLabel === 'read',
      'Expected final 100% reading session to post and mark book Read'
    );
    const final100Posts = sgState.posts.filter((p) => p.bid === 'book-mt-9' && p.path === '/update-progress-with-note' && p.val === 100);
    assert.equal(final100Posts.length, 1, 'Test 10: Genuine final 100% reading_session must be posted to StoryGraph journal');
    assert.equal(final100Posts[0].note, '20:10–20:55 · 45m read on CrossPoint');

    // Test 13: Even if StoryGraph also has a Finished status entry with duplicate pages, Clean Journals preserves the final 100% session and clears Finished duplicate page delta
    sgState.books['book-mt-9'].journalEntries.push({
      entryId: 'je-mt10-fin',
      date: '2026-11-22',
      statusKind: 'finished',
      isStatus: true,
      percent: 100,
      pages: 320,
      pagesDelta: 320,
      totalPages: 320
    });
    const planFinal100 = sg.planJournalCleanup(sgState.books['book-mt-9'].journalEntries, {
      claimedEntryIds: sg.collectClaimedJournalEntryIds(JSON.parse(virtualFiles.get('reading-history.json').toString('utf8')))
    });
    assert.equal(planFinal100.deletes.length, 0, 'Test 13: Clean Journals must never delete a genuine final 100% reading session');
    assert.equal(planFinal100.updates.length, 1, 'Test 13: Clean Journals must clear duplicate page credit on Finished alongside genuine 100% sitting');
    assert.equal(planFinal100.updates[0].entryId, 'je-mt10-fin');
    assert.equal(planFinal100.updates[0].pagesRead, 0);

    // Case 12: /api/fetch Reliability, Cleanup Verification Cache & Consistent Progress/Session Count (14 Acceptance Tests)
    // Pure helper unit checks (Tests 10, 11, 12, 13 & error classification)
    assert.equal(sg.isTransientFetchError(new Error('/api/fetch: transport failure')), true);
    assert.equal(sg.isTransientFetchError(new Error('socket ECONNRESET')), true);
    assert.equal(sg.isTransientFetchError(Object.assign(new Error('HTTP 502'), { status: 502 })), true);
    assert.equal(sg.isTransientFetchError(Object.assign(new Error('HTTP 504'), { status: 504 })), true);
    assert.equal(sg.isTransientFetchError(Object.assign(new Error('HTTP 401'), { status: 401 })), false);
    assert.equal(sg.isTransientFetchError(Object.assign(new Error('HTTP 403'), { status: 403 })), false);
    assert.equal(sg.isTransientFetchError(Object.assign(new Error('HTTP 503'), { status: 503 })), false);
    assert.equal(sg.isTransientFetchError(new Error('Cloudflare challenge detected')), false);

    // Acceptance Test 12 & 13: computePercentFromBp (15 bp -> 1%, 0 bp -> 0%) consistently across all paths
    assert.equal(sg.computePercentFromBp(15, 10000), 1, 'Test 12: 15 bp must convert to 1%');
    assert.equal(sg.computePercentFromBp(0, 10000), 0, 'Test 13: 0 bp must remain 0%');
    assert.equal(sg.computePercentFromBp(2380, 10000), 24);

    // normalizeSessionRecord via cloneHistoryData (including self-healing stored startPercent: 0 with startProgressBp: 15)
    const bpNormHist = sg.cloneHistoryData({
      version: 2,
      books: {
        [lawsPath]: {
          sessions: [
            {
              sessionId: 'bp-heal-1',
              recordType: 'reading_session',
              date: '2026-11-22',
              startProgressBp: 15,
              endProgressBp: 2380,
              progressScale: 10000,
              startPercent: 0,
              endPercent: 24,
              durationSeconds: 3315
            },
            {
              sessionId: 'bp-zero-1',
              recordType: 'reading_session',
              date: '2026-11-22',
              startProgressBp: 0,
              endProgressBp: 15,
              progressScale: 10000,
              durationSeconds: 28
            }
          ]
        }
      }
    });
    assert.equal(bpNormHist.books[lawsPath].sessions[0].startPercent, 1, 'Test 12: normalizeSessionRecord must compute/self-heal 15 bp -> 1%');
    assert.equal(bpNormHist.books[lawsPath].sessions[0].endPercent, 24);
    assert.equal(bpNormHist.books[lawsPath].sessions[1].startPercent, 0, 'Test 13: normalizeSessionRecord must keep 0 bp -> 0%');
    assert.equal(bpNormHist.books[lawsPath].sessions[1].endPercent, 1);

    // mergeEventsIntoHistory 15 bp -> 1%, 0 bp -> 0%
    const bpMergeRes = sg.mergeEventsIntoHistory(
      { version: 2, books: {} },
      [
        JSON.stringify({
          e: 'reader.session',
          id: 'bp-merge-15',
          ts: t0915 + 60,
          vars: { book: lawsPath, start_progress_bp: '15', end_progress_bp: '2380', progress_scale: '10000', duration_seconds: '60' }
        }),
        JSON.stringify({
          e: 'reader.session',
          id: 'bp-merge-0',
          ts: t0915 + 120,
          vars: { book: lawsPath, start_progress_bp: '0', end_progress_bp: '15', progress_scale: '10000', duration_seconds: '28' }
        })
      ].join('\n')
    );
    assert.equal(bpMergeRes.history.books[lawsPath].sessions[0].startPercent, 1, 'Test 12: mergeEventsIntoHistory must compute 15 bp -> 1%');
    assert.equal(bpMergeRes.history.books[lawsPath].sessions[1].startPercent, 0, 'Test 13: mergeEventsIntoHistory must keep 0 bp -> 0%');
    assert.equal(bpMergeRes.history.books[lawsPath].sessions[1].endPercent, 1);

    // importSessionHistoryPayload 15 bp -> 1%, 0 bp -> 0%
    const bpImportRes = sg.importSessionHistoryPayload(
      { version: 2, books: {} },
      [
        { sdPath: lawsPath, date: '2026-11-22', start_progress_bp: 15, end_progress_bp: 2380, progress_scale: 10000, duration_seconds: 60 },
        { sdPath: lawsPath, date: '2026-11-22', start_progress_bp: 0, end_progress_bp: 15, progress_scale: 10000, duration_seconds: 28 }
      ],
      [{ sdPath: lawsPath, title: 'Sample Non-Fiction A' }]
    );
    const bpImp15 = bpImportRes.history.books[lawsPath].sessions.find((s) => s.startProgressBp === 15);
    const bpImp0 = bpImportRes.history.books[lawsPath].sessions.find((s) => s.startProgressBp === 0);
    assert.ok(bpImp15 && bpImp0, 'Expected both imported bp records');
    assert.equal(bpImp15.startPercent, 1, 'Test 12: importSessionHistoryPayload must compute 15 bp -> 1%');
    assert.equal(bpImp15.endPercent, 24);
    assert.equal(bpImp0.startPercent, 0, 'Test 13: importSessionHistoryPayload must keep 0 bp -> 0%');
    assert.equal(bpImp0.endPercent, 1);

    // Acceptance Test 10: Single-event legacy migration retains legacy_daily_summary unless verified reader.session arrives
    const singleLegV1 = sg.cloneHistoryData({
      version: 1,
      books: {
        [lawsPath]: {
          days: {
            '2026-11-22': {
              date: '2026-11-22',
              startPercent: 0,
              endPercent: 1,
              durationSeconds: 28,
              sessions: 1,
              syncedToJournal: true,
              seenIds: ['orig-sess-1']
            }
          }
        }
      }
    });
    assert.equal(singleLegV1.books[lawsPath].sessions.length, 1);
    assert.equal(singleLegV1.books[lawsPath].sessions[0].recordType, 'legacy_daily_summary', 'Test 10: v1 single-event daily summary must remain legacy_daily_summary without fabricated reading_session');

    // A non-session reader.exit checkpoint with same id must NOT replace the legacy_daily_summary
    const afterExitOnly = sg.mergeEventsIntoHistory(
      singleLegV1,
      JSON.stringify({ e: 'reader.exit', id: 'orig-sess-1', ts: t0915 + 28, vars: { book: lawsPath, percent: '1' } })
    );
    assert.ok(
      afterExitOnly.history.books[lawsPath].sessions.some((s) => s.recordType === 'legacy_daily_summary'),
      'Test 10: reader.exit checkpoint must not replace legacy_daily_summary'
    );

    // A verified reader.session event with matching id replaces the legacy_daily_summary cleanly
    const afterVerifiedSession = sg.mergeEventsIntoHistory(
      singleLegV1,
      JSON.stringify({
        e: 'reader.session',
        id: 'orig-sess-1',
        ts: t0915 + 28,
        vars: { book: lawsPath, start_time: String(t0915), end_time: String(t0915 + 28), duration_seconds: '28', start_progress_bp: '0', end_progress_bp: '15', progress_scale: '10000' }
      })
    );
    assert.equal(afterVerifiedSession.history.books[lawsPath].sessions.length, 1, 'Test 10: Verified reader.session must replace single-event legacy_daily_summary');
    assert.equal(afterVerifiedSession.history.books[lawsPath].sessions[0].recordType, 'reading_session');
    assert.equal(afterVerifiedSession.history.books[lawsPath].sessions[0].sessionId, 'orig-sess-1');

    // Acceptance Test 11: Multiple-event legacy migration + mixed real/legacy UI session count display
    const multiLegV1 = sg.cloneHistoryData({
      version: 1,
      books: {
        [lawsPath]: {
          days: {
            '2026-11-22': {
              date: '2026-11-22',
              startPercent: 0,
              endPercent: 10,
              durationSeconds: 1800,
              sessions: 3,
              syncedToJournal: true,
              seenIds: ['m-1', 'm-2', 'm-3']
            }
          }
        }
      }
    });
    assert.equal(multiLegV1.books[lawsPath].sessions.length, 1);
    assert.equal(multiLegV1.books[lawsPath].sessions[0].recordType, 'legacy_daily_summary', 'Test 11: Multi-event v1 summary must remain legacy_daily_summary');
    assert.equal(multiLegV1.books[lawsPath].sessions[0].legacySessionCount, 3);

    // Verify UI renders honest session total for mixed real + legacy (1 real + 1 legacy = 2 sessions; 1 real + 3 legacy = 4 sessions)
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from('\n', 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [lawsPath]: {
              sessions: [
                {
                  sessionId: 'legacy:2026-11-22',
                  recordType: 'legacy_daily_summary',
                  date: '2026-11-22',
                  startPercent: 0,
                  endPercent: 1,
                  durationSeconds: 28,
                  legacySessionCount: 1,
                  seenIds: ['orig-1'],
                  syncStatus: 'synced',
                  syncedToJournal: true
                },
                {
                  sessionId: 'real-sess-2',
                  recordType: 'reading_session',
                  date: '2026-11-22',
                  startTime: t1340,
                  endTime: t1340 + 3315,
                  startProgressBp: 15,
                  endProgressBp: 2380,
                  progressScale: 10000,
                  startPercent: 0,
                  endPercent: 24,
                  durationSeconds: 3315,
                  syncStatus: 'synced',
                  syncedToJournal: true
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              status: 'currently-reading',
              lastSyncedPercent: 24
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    assert.ok(
      booksListEl.textContent.includes('2 sessions · 55m 43s total'),
      `Test 11: Expected honest 2-session total in UI header, got "${booksListEl.textContent.slice(0, 400)}"`
    );
    assert.ok(
      booksListEl.textContent.includes('1% → 24%'),
      `Test 12: Expected self-healed 1% → 24% display for 15 bp start, got "${booksListEl.textContent.slice(0, 400)}"`
    );
    assert.ok(
      booksListEl.textContent.includes('Daily summary (1 session)'),
      'Test 10/11: Expected legacy daily summary to retain honest label'
    );

    // Acceptance Tests 1-5: fetchStoryGraphHtml retry, exhaustion, non-retryable HTTP 401/403/503, and stale tmp-fetch.html guard
    // Test 1: Transient transport failure on attempt 1, then success on attempt 2
    fetchToSdCalls.length = 0;
    let t1Count = 0;
    fetchToSdInterceptor = async (url) => {
      if (url.includes('/journal?book_id=')) {
        t1Count++;
        if (t1Count === 1) throw new Error('/api/fetch: transport failure');
      }
      return undefined;
    };
    sgState.books['book-daily-laws'].journalEntries = [
      { entryId: 'je-t1-ok', date: '2026-11-22', percent: 24, pages: 111, note: '55m 15s read on CrossPoint' }
    ];
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Test 1: Expected transient transport failure to retry and succeed'
    );
    fetchToSdInterceptor = null;
    assert.equal(t1Count, 2, 'Test 1: Expected exactly 2 attempts (1 transient failure + 1 retry success)');
    assert.ok(
      !bannerEl.className.includes('sg-err') && bannerEl.textContent.includes('verified clean'),
      `Test 1: Expected successful recovery banner, got "${bannerEl.textContent}"`
    );

    // Test 2 & Test 5: Three consecutive transient failures with stale tmp-fetch.html on SD
    // Write a known stale HTML document to tmp-fetch.html before triggering failing fetch
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/tmp-fetch.html',
      Buffer.from(
        '<!DOCTYPE html><html><head><meta name="csrf-token" content="stale-tok"></head><body><span class="journal-entry-panes"><div class="mb-3"><p>22 November 2026 <a href="/journal_entries/je-stale-zero/edit">Edit</a></p><div>0%</div></div></span></body></html>',
        'utf8'
      ).toString('base64')
    );
    let t2Count = 0;
    tmpFetchReadCount = 0;
    sgState.posts.length = 0;
    fetchToSdInterceptor = async () => {
      t2Count++;
      throw new Error('/api/fetch: transport failure');
    };
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'),
      'Test 2: Expected 3 consecutive transient failures to stop and report error'
    );
    fetchToSdInterceptor = null;
    assert.equal(t2Count, 3, 'Test 2: Must stop after exactly 3 attempts (initial + 2 retries)');
    assert.ok(
      bannerEl.textContent.includes('after 3 attempts') && bannerEl.textContent.includes('transport failure'),
      `Test 2: Expected error banner with attempt count, got "${bannerEl.textContent}"`
    );
    assert.equal(tmpFetchReadCount, 0, 'Test 5: Stale tmp-fetch.html must NEVER be read when fetchToSd fails');
    assert.equal(sgState.posts.length, 0, 'Test 5: No cleanup POSTs may be triggered from stale tmp-fetch.html');

    // Test 3: HTTP 401 and HTTP 403 fail immediately with 0 retries (attempts === 1)
    for (const nonRetryStatus of [401, 403, 503]) {
      let statusAttempts = 0;
      tmpFetchReadCount = 0;
      fetchToSdInterceptor = async () => {
        statusAttempts++;
        return { status: nonRetryStatus, bytes: 0, complete: false };
      };
      await cleanJournalsBtn.trigger('click');
      await waitForLong(
        () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'),
        `Test 3/4: Expected HTTP ${nonRetryStatus} to fail immediately`
      );
      fetchToSdInterceptor = null;
      assert.equal(statusAttempts, 1, `Test 3/4: HTTP ${nonRetryStatus} must fail immediately with 0 retries (attempts === 1)`);
      assert.equal(tmpFetchReadCount, 0, `Test 5: Stale tmp-fetch.html must never be read on HTTP ${nonRetryStatus}`);
      assert.ok(
        bannerEl.textContent.includes(String(nonRetryStatus)),
        `Test 3/4: Expected HTTP ${nonRetryStatus} in error banner, got "${bannerEl.textContent}"`
      );
    }

    // Acceptance Tests 6, 7, 8, 9, 14: Watermarked cleanup cache, invalidation, pending guard, failed stamp guard, and partial batch failure
    // Setup 3 linked Read books: Book 1 (book-done-100), Book 2 (book-mt-9), Book 3 (book-daily-stoic)
    const cleanHistBase = {
      version: 2,
      books: {
        [donePath]: {
          sessions: [
            { sessionId: 'b1-s1', recordType: 'reading_session', date: '2026-11-16', startPercent: 0, endPercent: 100, durationSeconds: 1200, syncStatus: 'synced', syncedToJournal: true, journalEntryId: 'je-b1-1' }
          ]
        },
        [mtPath]: {
          sessions: [
            { sessionId: 'b2-s1', recordType: 'reading_session', date: '2026-11-18', startPercent: 0, endPercent: 100, durationSeconds: 1800, syncStatus: 'synced', syncedToJournal: true, journalEntryId: 'je-b2-1' }
          ]
        },
        [stoicPath]: {
          sessions: [
            { sessionId: 'b3-s1', recordType: 'reading_session', date: '2026-11-20', startPercent: 0, endPercent: 100, durationSeconds: 900, syncStatus: 'synced', syncedToJournal: true, journalEntryId: 'je-b3-1' }
          ]
        }
      }
    };
    const threeReadMap = {
      version: 1,
      books: {
        [donePath]: { bookId: 'book-done-100', title: 'Finished Book Example', author: 'Author', sdPath: donePath, status: 'read', lastSyncedPercent: 100 },
        [mtPath]: { bookId: 'book-mt-9', title: 'Sample Series Vol. 9', author: 'Author Gamma', sdPath: mtPath, status: 'read', lastSyncedPercent: 100 },
        [stoicPath]: { bookId: 'book-daily-stoic', title: 'Sample Non-Fiction B', author: 'Author Beta', sdPath: stoicPath, status: 'read', lastSyncedPercent: 100 }
      }
    };
    sgState.books['book-done-100'].journalEntries = [
      { entryId: 'je-b1-1', date: '2026-11-16', statusKind: 'finished', isStatus: true, pagesDelta: 280, pages: 280, totalPages: 280 }
    ];
    sgState.books['book-mt-9'].journalEntries = [
      { entryId: 'je-b2-1', date: '2026-11-18', statusKind: 'finished', isStatus: true, pagesDelta: 320, pages: 320, totalPages: 320 }
    ];
    sgState.books['book-daily-stoic'].journalEntries = [
      { entryId: 'je-b3-1', date: '2026-11-20', statusKind: 'finished', isStatus: true, pagesDelta: 400, pages: 400, totalPages: 400 }
    ];
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/reading-history.json', Buffer.from(JSON.stringify(cleanHistBase), 'utf8').toString('base64'));
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/storygraph-map.json', Buffer.from(JSON.stringify(threeReadMap), 'utf8').toString('base64'));
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/backfill.json', Buffer.from(JSON.stringify({ books: {} }), 'utf8').toString('base64'));
    await refreshBtn.trigger('click');

    // Test 9 & Test 14: Partial batch failure (Book 1 ok, Book 2 fails 3 attempts, Book 3 ok)
    fetchToSdCalls.length = 0;
    fetchToSdInterceptor = async (url) => {
      if (url.includes('book_id=book-mt-9')) {
        throw new Error('/api/fetch: transport failure');
      }
      return undefined;
    };
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'),
      'Test 14: Expected partial batch cleanup to finish with 2 verified clean and 1 failed'
    );
    fetchToSdInterceptor = null;
    assert.ok(
      bannerEl.textContent.includes('2 verified clean') && bannerEl.textContent.includes('1 failed'),
      `Test 14: Expected 2 verified clean + 1 failed breakdown, got "${bannerEl.textContent}"`
    );
    const mapAfterPartial = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.ok(mapAfterPartial.books[donePath].lastJournalCleanedAt, 'Test 14: Book 1 must be stamped after verified success');
    assert.ok(mapAfterPartial.books[stoicPath].lastJournalCleanedAt, 'Test 14: Book 3 must complete and be stamped despite Book 2 failure');
    assert.equal(mapAfterPartial.books[mtPath].lastJournalCleanedAt, undefined, 'Test 9 & 14: Failed Book 2 must NOT be stamped with lastJournalCleanedAt');

    // Test 6: Next Clean Journals run skips Book 1 and Book 3 (cached clean) and only fetches Book 2
    fetchToSdCalls.length = 0;
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Test 6: Expected cached cleanup run to finish'
    );
    assert.equal(fetchToSdCalls.length, 1, 'Test 6: Already-clean Read books (Book 1 & Book 3) must be skipped; only Book 2 fetched');
    assert.ok(fetchToSdCalls[0].url.includes('book_id=book-mt-9'), 'Test 6: Only previously failed Book 2 should be fetched');
    assert.ok(
      bannerEl.textContent.includes('1 verified clean, 2 skipped'),
      `Test 6: Expected "1 verified clean, 2 skipped" in banner, got "${bannerEl.textContent}"`
    );

    // Run once more with all 3 stamped -> 0 fetches (all 3 skipped)
    fetchToSdCalls.length = 0;
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Test 6: Expected fully cached cleanup run to finish with 0 fetches'
    );
    assert.equal(fetchToSdCalls.length, 0, 'Test 6: All 3 verified-clean Read books must require 0 /api/fetch requests');
    assert.ok(bannerEl.textContent.includes('0 verified clean, 3 skipped'), `Expected 3 skipped, got "${bannerEl.textContent}"`);

    // Test 7: Importing a new session for Book 1 invalidates/mismatches watermark and causes re-scan
    const impTextArea = mockContainer.querySelector('#sg-history-textarea');
    const impRunBtn = mockContainer.querySelector('#sg-history-import-run');
    impTextArea.value = JSON.stringify([
      { sdPath: donePath, sessionId: 'b1-s2-new', date: '2026-11-22', startPercent: 95, endPercent: 100, durationSeconds: 300, syncedToJournal: true }
    ]);
    await impRunBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.textContent.includes('Imported 1 session'),
      'Test 7: Expected session history import to complete'
    );
    const mapAfterImport = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterImport.books[donePath].lastJournalCleanedAt, undefined, 'Test 7: Importing new session must invalidate Book 1 cleanup cache');
    fetchToSdCalls.length = 0;
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Test 7: Expected Clean Journals to re-scan Book 1 after new session import'
    );
    assert.equal(fetchToSdCalls.length, 1, 'Test 7: Only Book 1 (with new session) should be re-scanned');
    assert.ok(fetchToSdCalls[0].url.includes('book_id=book-done-100'));

    // Test 8: Pending or needs_reconciliation session on a Read book prevents skip even if watermark matches
    const histWithPending = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    histWithPending.books[stoicPath].sessions[0].syncStatus = 'needs_reconciliation';
    histWithPending.books[stoicPath].sessions[0].syncedToJournal = false;
    const mapWithMatchingWatermark = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    mapWithMatchingWatermark.books[stoicPath].lastJournalCleanedWatermark = sg.computeBookJournalWatermark(
      histWithPending,
      { sdPath: stoicPath, mapping: mapWithMatchingWatermark.books[stoicPath] }
    );
    assert.equal(
      sg.shouldSkipJournalCleanup({ sdPath: stoicPath, mapping: mapWithMatchingWatermark.books[stoicPath] }, histWithPending),
      false,
      'Test 8: Read book with needs_reconciliation session must NEVER skip cleanup'
    );
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/reading-history.json', Buffer.from(JSON.stringify(histWithPending), 'utf8').toString('base64'));
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/storygraph-map.json', Buffer.from(JSON.stringify(mapWithMatchingWatermark), 'utf8').toString('base64'));
    await refreshBtn.trigger('click');
    fetchToSdCalls.length = 0;
    await cleanJournalsBtn.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled,
      'Test 8: Expected Clean Journals to scan Read book with needs_reconciliation session'
    );
    assert.equal(fetchToSdCalls.length, 2, 'Test 8: Both Book 1 (pending imported session) and Book 3 (needs_reconciliation) must NOT be skipped, while clean Book 2 is skipped');
    assert.ok(fetchToSdCalls.some((c) => c.url.includes('book_id=book-done-100')), 'Test 8: Book 1 (pending) must be fetched');
    assert.ok(fetchToSdCalls.some((c) => c.url.includes('book_id=book-daily-stoic')), 'Test 8: Book 3 (needs_reconciliation) must be fetched');
    assert.ok(!fetchToSdCalls.some((c) => c.url.includes('book_id=book-mt-9')), 'Test 8: Clean synced Book 2 must remain skipped');

    // Case 13: Tier 2 UI polish (session pill, header meter, cookie toggle, Tools drawer, history chevron/logged wording, single-book Clean Journal, file settings import, Enter key in linker)
    const sessionPill = mockContainer.querySelector('#sg-session-pill');
    const headerMeter = mockContainer.querySelector('#sg-header-meter');
    const cookieToggle = mockContainer.querySelector('#sg-cookie-toggle');
    const toolsDetails = mockContainer.querySelector('#sg-tools-details');
    const toolsBadge = mockContainer.querySelector('#sg-tools-badge');
    const settingsFile = mockContainer.querySelector('#sg-settings-file');
    assert.ok(sessionPill && headerMeter && cookieToggle && toolsDetails && toolsBadge && settingsFile, 'Case 13: Tier 2 UI controls must render');
    assert.ok(toolsDetails.querySelector('#sg-clean-journals') && toolsDetails.querySelector('#sg-compact') && toolsDetails.querySelector('#sg-auto-compact'), 'Case 13: Maintenance tools & preferences live inside Tools & Preferences drawer');
    assert.ok(headerMeter.textContent.includes('/ 4.0 KB'), `Case 13: Expected header meter text, got "${headerMeter.textContent}"`);
    assert.equal(cookieToggle.textContent, 'Show');
    await cookieToggle.trigger('click', { target: cookieToggle });
    assert.equal(cookieInput.getAttribute('type'), 'text');
    assert.equal(cookieToggle.textContent, 'Hide');
    await cookieToggle.trigger('click', { target: cookieToggle });
    assert.equal(cookieInput.getAttribute('type'), 'password');
    assert.equal(cookieToggle.textContent, 'Show');

    // Session pill transitions: Verified -> Cookies saved on edit -> Connected after Verify
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 13: Verify session');
    assert.equal(sessionPill.textContent, 'Connected');
    assert.ok(cookieBadge.textContent.includes('Connected'), `Case 13: Expected Connected in cookie badge, got "${cookieBadge.textContent}"`);
    cookieInput.value = '_storygraph_session=edited_sess; cf_clearance=cf_ok';
    await cookieInput.trigger('input', { target: cookieInput });
    assert.equal(sessionPill.textContent, 'Cookies saved');

    // Case 14: Account Settings friendliness (Cookie-Editor smart-paste normalization, help guide, live note preview, Clear Cookies confirmation, Advanced & Tools grouping)
    const cookieHelp = mockContainer.querySelector('#sg-cookie-help');
    const cookieHint = mockContainer.querySelector('#sg-cookie-hint');
    const notePreview = mockContainer.querySelector('#sg-note-preview');
    const advDetails = mockContainer.querySelector('#sg-advanced-details');
    const clearCfgBtn = mockContainer.querySelector('#sg-clear-cfg');
    assert.ok(cookieHelp && cookieHint && notePreview && advDetails && clearCfgBtn, 'Case 14: Account Settings controls must render');
    assert.ok(cookieHelp.textContent.includes('Cookie-Editor') && cookieHelp.textContent.includes('F12'), 'Case 14: Setup guide must cover both Desktop and Phone');
    assert.ok(advDetails.querySelector('#sg-ua-input') && advDetails.querySelector('#sg-export-cfg') && advDetails.querySelector('#sg-import-cfg'), 'Case 14: User-Agent and backup buttons live inside Advanced & Backup');
    assert.ok(toolsDetails.querySelector('#sg-import-history') && toolsDetails.querySelector('#sg-history-import-box'), 'Case 14: Import Session History lives inside Tools & Preferences');

    // Smart-paste Cookie-Editor JSON normalizes input and updates hint
    cookieInput.value = JSON.stringify([
      { name: '_storygraph_session', value: 'json_sess_1', domain: 'app.thestorygraph.com' },
      { name: 'cf_clearance', value: 'json_cf_1', domain: '.thestorygraph.com' }
    ]);
    await cookieInput.trigger('input', { target: cookieInput });
    assert.equal(cookieInput.value, '_storygraph_session=json_sess_1; cf_clearance=json_cf_1');
    assert.ok(cookieHint.textContent.includes('Session cookie detected') && cookieHint.textContent.includes('cf_clearance included'), `Case 14: Expected cookie hint confirmation, got "${cookieHint.textContent}"`);

    // Live Journal Note preview updates with device label and checkbox
    const dlInput = mockContainer.querySelector('#sg-device-label');
    dlInput.value = 'X4 Pro';
    await dlInput.trigger('input', { target: dlInput });
    assert.ok(notePreview.textContent.includes('33m read on X4 Pro'), `Case 14: Expected X4 Pro in note preview, got "${notePreview.textContent}"`);
    journalNotesCheck.checked = false;
    await journalNotesCheck.trigger('change', { target: journalNotesCheck });
    assert.ok(notePreview.textContent.includes('blank'), `Case 14: Expected blank note preview when unchecked, got "${notePreview.textContent}"`);
    journalNotesCheck.checked = true;
    await journalNotesCheck.trigger('change', { target: journalNotesCheck });

    // Clear Cookies respects confirmAction cancellation and clears when confirmed
    confirmResult = false;
    await clearCfgBtn.trigger('click');
    assert.ok(cookieInput.value.includes('json_sess_1'), 'Case 14: Cancelling Clear Cookies must keep cookies');
    confirmResult = true;
    await clearCfgBtn.trigger('click');
    assert.equal(cookieInput.value, '', 'Case 14: Confirming Clear Cookies must clear input');
    assert.equal(cookieBadge.textContent, 'Not connected');

    // Restore cookies for subsequent tests
    cookieInput.value = '_storygraph_session=edited_sess; cf_clearance=cf_ok';
    await cookieInput.trigger('input', { target: cookieInput });

    // File-based settings import
    await settingsFile.trigger('change', {
      target: {
        files: [{ text: async () => JSON.stringify({ cookieHeader: '_storygraph_session=imported_sess; cf_clearance=cf_ok', deviceLabel: 'X4 Pro' }) }]
      }
    });
    assert.ok(cookieInput.value.includes('imported_sess'), 'Case 13: Settings file import must apply cookieHeader');
    assert.equal(mockContainer.querySelector('#sg-device-label').value, 'X4 Pro');

    // Case 14b: Non-secret prefs (deviceLabel, toggles) persist to storygraph-map.json on SD across localStorage wipes / IP changes
    dlInput.value = 'X4 Pro Custom';
    await dlInput.trigger('change', { target: dlInput });
    await waitForLong(() => {
      const rawMap = virtualFiles.get('storygraph-map.json');
      return rawMap && JSON.parse(rawMap.toString('utf8')).prefs?.deviceLabel === 'X4 Pro Custom';
    }, 'Case 14b: deviceLabel must persist to storygraph-map.json');
    const savedMapWithPrefs = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(savedMapWithPrefs.prefs.cookieHeader, undefined, 'Case 14b: Cookies must never be saved to SD prefs');
    assert.equal(savedMapWithPrefs.prefs.userAgent, undefined, 'Case 14b: User-Agent must never be saved to SD prefs');
    for (const k of ['sgSync.deviceLabel', 'sgSync.journalNotes', 'sgSync.autoCompact']) {
      uiSandbox.localStorage.removeItem(k);
    }
    await refreshBtn.trigger('click');
    assert.equal(dlInput.value, 'X4 Pro Custom', 'Case 14b: Refresh after localStorage wipe must restore deviceLabel from SD');
    assert.ok(notePreview.textContent.includes('33m read on X4 Pro Custom'), 'Case 14b: Note preview must reflect SD-restored deviceLabel');

    // Also verify a brand-new browser/origin mount (completely empty localStorage) picks up prefs from SD
    store.clear();
    const freshContainer = new MockUiElement('div', { id: 'plugin-storygraph-sync-fresh' });
    await uiRegisteredPlugin(freshContainer, mockApi);
    assert.equal(freshContainer.querySelector('#sg-device-label').value, 'X4 Pro Custom', 'Case 14b: Fresh origin mount must restore deviceLabel from SD');
    assert.equal(freshContainer.querySelector('#sg-cookie-input').value, '', 'Case 14b: Fresh origin mount must still have empty cookies');
    // Restore cookies & default label for subsequent tests
    cookieInput.value = '_storygraph_session=imported_sess; cf_clearance=cf_ok';
    await cookieInput.trigger('input', { target: cookieInput });
    dlInput.value = 'X4 Pro';
    await dlInput.trigger('change', { target: dlInput });

    // Reading history chevron label, Open Journal link (separate from a.sg-book-link), and single-book Clean Journal
    assert.ok(booksListEl.querySelectorAll('.sg-history-label').length > 0, 'Case 13: Reading history summary must wrap label in .sg-history-label for chevron');
    assert.ok(booksListEl.querySelectorAll('a.sg-journal-link').length > 0, 'Case 13: Linked books with history must render a.sg-journal-link');
    assert.ok(!booksListEl.querySelectorAll('a.sg-book-link').some((a) => String(a.getAttribute('href') || '').includes('/journal?')), 'Case 13: Journal links must not pollute a.sg-book-link');

    sgState.books['book-done-100'].journalEntries = [
      { entryId: 'je-single-zero', date: '2026-11-22', percent: 0, pages: 0, pagesDelta: 0, totalPages: 280, note: '' },
      { entryId: 'je-single-fin', date: '2026-11-22', statusKind: 'finished', isStatus: true, pagesDelta: 280, pages: 280, totalPages: 280 }
    ];
    fetchToSdCalls.length = 0;
    const singleCleanBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'clean-journal' && b.getAttribute('data-key') === donePath);
    assert.ok(singleCleanBtn, 'Case 13: Per-book Clean Journal button must render');
    await booksListEl.trigger('click', { target: singleCleanBtn });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 13: Single-book Clean Journal');
    assert.equal(fetchToSdCalls.length, 1, 'Case 13: Single-book Clean Journal must scan only that 1 book');
    assert.ok(bannerEl.textContent.includes('1 deleted'), `Case 13: Expected 1 deleted in banner, got "${bannerEl.textContent}"`);

    // Logged vs total wording when book duration exceeds logged session duration
    const bfWithHigherDur = {
      version: 1,
      books: {
        [lawsPath]: { sdPath: lawsPath, title: 'Sample Non-Fiction A', percent: 89, durationSeconds: 1620, pagesTurned: 49, sessions: 5, startDate: '2026-10-20', lastDate: '2026-11-23' }
      }
    };
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/backfill.json', Buffer.from(JSON.stringify(bfWithHigherDur), 'utf8').toString('base64'));
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/reading-history.json', Buffer.from(JSON.stringify({
      version: 2,
      books: {
        [lawsPath]: {
          sessions: [{ sessionId: 'logged-s1', recordType: 'reading_session', date: '2026-11-23', startPercent: 88, endPercent: 89, durationSeconds: 72, syncStatus: 'synced', syncedToJournal: true }]
        }
      }
    }), 'utf8').toString('base64'));
    await refreshBtn.trigger('click');
    const lawsLoggedDet = booksListEl.querySelectorAll('details').find((d) => d.getAttribute('data-history-key') === lawsPath);
    assert.ok(lawsLoggedDet && lawsLoggedDet.textContent.includes('1m 12s logged'), `Case 13: Expected "1m 12s logged" when total book time exceeds logged sessions, got "${lawsLoggedDet && lawsLoggedDet.textContent}"`);

    // Enter key inside inline Linker triggers direct link
    const unlinkedKey = '/Books/Enter Key Test - Author Test.epub';
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/events.jsonl', Buffer.from(JSON.stringify({ e: 'reader.exit', ts: 1795300000, vars: { book: unlinkedKey, percent: '15' } }) + '\n', 'utf8').toString('base64'));
    await refreshBtn.trigger('click');
    const openLinkerBtn = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'toggle-link' && b.getAttribute('data-key') === unlinkedKey);
    await booksListEl.trigger('click', { target: openLinkerBtn });
    const enterDirectInp = booksListEl.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'direct-id' && i.getAttribute('data-key') === unlinkedKey);
    enterDirectInp.value = 'https://app.thestorygraph.com/books/book-enter-99';
    await booksListEl.trigger('keydown', { key: 'Enter', target: enterDirectInp, preventDefault() {} });
    await waitForLong(() => bannerEl.textContent.includes('book-enter-99'), 'Case 13: Enter key in direct-id input must link book');

    // Case 15: UI motion & smoothness — stable linker sections, search persistence, two-tone progress bars, and global progress bar states/dismiss
    const smoothUnlinkedKey = '/Books/Smooth Link Test - Author Smooth.epub';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', ts: 1795400000, vars: { book: lawsPath, percent: '89' } }),
          JSON.stringify({ e: 'reader.exit', ts: 1795400010, vars: { book: smoothUnlinkedKey, percent: '40' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 50,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 2, books: {} }), 'utf8').toString('base64')
    );
    await refreshBtn.trigger('click');

    // Ensure section order stays reading -> unlinked when opening/closing Linker on an outbox book
    const secOrderBefore = booksListEl.querySelectorAll('details[data-section]').map((d) => d.getAttribute('data-section'));
    assert.deepEqual(secOrderBefore.slice(0, 2), ['reading', 'unlinked'], 'Case 15: Reading section must appear before Unlinked');

    const smoothToggleBtn = booksListEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'toggle-link' && b.getAttribute('data-key') === smoothUnlinkedKey
    );
    assert.ok(smoothToggleBtn, 'Case 15: Expected Link Book button for unlinked book');
    await booksListEl.trigger('click', { target: smoothToggleBtn });

    const secOrderAfter = booksListEl.querySelectorAll('details[data-section]').map((d) => d.getAttribute('data-section'));
    assert.deepEqual(secOrderAfter.slice(0, 2), ['reading', 'unlinked'], 'Case 15: Opening Linker must not teleport Unlinked above Reading');

    const smoothCard = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === smoothUnlinkedKey);
    assert.ok(smoothCard && smoothCard.querySelector('.sg-linker'), 'Case 15: Book card must expose data-book-key and open inline linker');

    // Empty search feedback + query & include-audio checkbox persistence
    const smoothSearchInp = smoothCard.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'search-q');
    const smoothSearchBtn = smoothCard.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'search');
    smoothSearchInp.value = 'nonexistent-xyz';
    await booksListEl.trigger('input', { target: smoothSearchInp });
    await booksListEl.trigger('click', { target: smoothSearchBtn });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 15: Empty search finished');

    const smoothCardAfterEmpty = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === smoothUnlinkedKey);
    assert.ok(smoothCardAfterEmpty.textContent.includes('No matching editions found'), 'Case 15: Empty search must render clear feedback');
    const persistedSearchInp = smoothCardAfterEmpty.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'search-q');
    assert.equal(persistedSearchInp.value, 'nonexistent-xyz', 'Case 15: Typed search query must persist after re-render');

    const smoothAudioCb = smoothCardAfterEmpty.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'include-audio');
    smoothAudioCb.checked = true;
    await booksListEl.trigger('change', { target: smoothAudioCb });
    const smoothSearchBtn2 = smoothCardAfterEmpty.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'search');
    await booksListEl.trigger('click', { target: smoothSearchBtn2 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 15: Audiobook search finished');

    const smoothCardAfterAudio = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === smoothUnlinkedKey);
    assert.ok(smoothCardAfterAudio.textContent.includes('Audio Edition Example'), 'Case 15: Search with Include audiobooks must return audiobook result');
    const persistedAudioCb = smoothCardAfterAudio.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'include-audio');
    assert.equal(persistedAudioCb.checked, true, 'Case 15: Include audiobooks checkbox state must persist');

    // Two-tone per-book progress bar (ahead vs synced)
    const lawsCardBefore = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const lawsFillBefore = lawsCardBefore.querySelector('.sg-progress-fill');
    const lawsSyncedBefore = lawsCardBefore.querySelector('.sg-progress-synced');
    assert.ok(lawsFillBefore && lawsSyncedBefore, 'Case 15: Linked book must render two-tone progress bar');
    assert.ok(lawsFillBefore.classList.contains('sg-progress-ahead'), 'Case 15: Device ahead of synced must mark .sg-progress-ahead');
    assert.equal(lawsFillBefore.style.width, '89%');
    assert.equal(lawsSyncedBefore.style.width, '50%');

    // Global progress bar .done state, #sg-sync-pct, and #sg-sync-dismiss
    const syncPctEl = mockContainer.querySelector('#sg-sync-pct');
    const syncDismissBtn = mockContainer.querySelector('#sg-sync-dismiss');
    assert.ok(syncPctEl && syncDismissBtn, 'Case 15: #sg-sync-pct and #sg-sync-dismiss must render');
    sgState.books['book-daily-laws'].lastReachedPercent = 50;
    await syncAllBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-ok'), 'Case 15: Sync All done');
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncProgEl.classList.contains('done'), true, 'Case 15: Completed progress bar must have .done');
    assert.equal(syncProgEl.classList.contains('err'), false);
    assert.equal(syncPctEl.textContent, '100%');
    assert.equal(syncFillEl.style.width, '100%');

    const lawsCardAfter = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.equal(lawsCardAfter.querySelector('.sg-progress-fill').classList.contains('sg-progress-ahead'), false, 'Case 15: Caught-up bar must clear .sg-progress-ahead');
    assert.equal(lawsCardAfter.querySelector('.sg-progress-synced').style.width, '89%');

    await syncDismissBtn.trigger('click');
    assert.equal(syncProgEl.classList.contains('show'), false, 'Case 15: Dismiss button must hide progress bar');

    // Global progress bar .err state on batch failure
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 40,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');
    forceCloudflare = true;
    await syncAllBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'), 'Case 15: Sync All error state');
    forceCloudflare = false;
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncProgEl.classList.contains('err'), true, 'Case 15: Failed batch progress bar must have .err');
    assert.equal(syncProgEl.classList.contains('done'), false);
    await syncDismissBtn.trigger('click');
    assert.equal(syncProgEl.classList.contains('show'), false);

    // Case 16: Floating progress bar (#sg-sync-op states + fixed overlay CSS) and Linker auto-scroll/focus navigation
    const builtCoreSource = await fs.readFile(CORE_JS_PATH, 'utf8');
    assert.ok(builtCoreSource.includes('.sg-sync-prog{position:fixed;'), 'Case 16: Floating progress bar must use position:fixed');

    const syncOpEl = mockContainer.querySelector('#sg-sync-op');
    assert.ok(syncOpEl, 'Case 16: #sg-sync-op label must render');

    // Verify Session updates floating progress bar to Connecting -> Connected
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 16: Verify session');
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncProgEl.classList.contains('done'), true);
    assert.equal(syncOpEl.textContent, 'Connected');
    assert.equal(syncPctEl.textContent, '100%');

    // Verify Session error updates floating progress bar to Connection failed (.err)
    forceCloudflare = true;
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled && bannerEl.className.includes('sg-err'), 'Case 16: Verify session error');
    forceCloudflare = false;
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncProgEl.classList.contains('err'), true);
    assert.equal(syncOpEl.textContent, 'Connection failed');
    await syncDismissBtn.trigger('click');

    // Ensure linker starts closed before testing Link Book navigation
    const preOpenBtn16 = booksListEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'toggle-link' && b.getAttribute('data-key') === smoothUnlinkedKey
    );
    if (preOpenBtn16 && preOpenBtn16.textContent === 'Close Linker') {
      await booksListEl.trigger('click', { target: preOpenBtn16 });
    }

    // Link Book button navigates/scrolls directly to linking UI, highlights card, and focuses search input
    const scrollEvents = [];
    const focusEvents = [];
    MockUiElement.onScrollIntoView = (el, opts) => scrollEvents.push({ key: el.getAttribute('data-book-key'), cls: el.className, opts });
    MockUiElement.onFocus = (el, opts) => focusEvents.push({ role: el.getAttribute('data-role'), key: el.getAttribute('data-key'), opts });
    try {
      const linkBtn16 = booksListEl.querySelectorAll('button').find(
        (b) => b.getAttribute('data-act') === 'toggle-link' && b.getAttribute('data-key') === smoothUnlinkedKey
      );
      assert.ok(linkBtn16, 'Case 16: Expected Link Book button');
      await booksListEl.trigger('click', { target: linkBtn16 });

      const activeCard16 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === smoothUnlinkedKey);
      assert.ok(activeCard16 && activeCard16.classList.contains('sg-linking'), 'Case 16: Active linking card must have .sg-linking');
      assert.ok(activeCard16.querySelector('.sg-linker-head'), 'Case 16: Linker must render .sg-linker-head');
      assert.ok(scrollEvents.some((ev) => ev.key === smoothUnlinkedKey), 'Case 16: Clicking Link Book must scroll linking card into view');
      assert.ok(focusEvents.some((ev) => ev.role === 'search-q' && ev.key === smoothUnlinkedKey), 'Case 16: Clicking Link Book must focus linking search input');

      // Searching updates floating progress bar -> Search complete
      const searchBtn16 = activeCard16.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'search');
      const searchInp16 = activeCard16.querySelectorAll('input').find((i) => i.getAttribute('data-role') === 'search-q');
      searchInp16.value = 'Non-Fiction A';
      await booksListEl.trigger('input', { target: searchInp16 });
      await booksListEl.trigger('click', { target: searchBtn16 });
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 16: Linker search finished');
      assert.equal(syncProgEl.classList.contains('done'), true);
      assert.equal(syncOpEl.textContent, 'Search complete');

      // Linking an edition updates floating progress bar -> Linked and scrolls to linked card
      scrollEvents.length = 0;
      const pickBtn16 = booksListEl.querySelectorAll('button').find(
        (b) => b.getAttribute('data-act') === 'pick-res' && b.getAttribute('data-key') === smoothUnlinkedKey
      );
      assert.ok(pickBtn16, 'Case 16: Expected Link result button');
      await booksListEl.trigger('click', { target: pickBtn16 });
      await waitForLong(() => syncOpEl.textContent === 'Linked', 'Case 16: Expected Linked op label');
      assert.equal(syncProgEl.classList.contains('done'), true);
      assert.ok(scrollEvents.some((ev) => ev.key === smoothUnlinkedKey), 'Case 16: Linking must scroll linked card into view');

      // Add & Link from Browse SD Library clears active book search filter, opens linker, scrolls & focuses
      const bookSearchInp16 = mockContainer.querySelector('#sg-book-search');
      bookSearchInp16.value = 'filter-that-hides-everything';
      await bookSearchInp16.trigger('input', { target: bookSearchInp16 });
      assert.ok(booksListEl.textContent.includes('No books match'), 'Case 16: Search filter hides unrelated books');

      scrollEvents.length = 0;
      focusEvents.length = 0;
      const addBookBtn16 = sdBrowserEl.querySelectorAll('button').find((b) => b.getAttribute('data-sd-act') === 'add-book');
      assert.ok(addBookBtn16, 'Case 16: Expected Add & Link button in SD browser');
      const sdTargetKey16 = addBookBtn16.getAttribute('data-path');
      await sdBrowserEl.trigger('click', { target: addBookBtn16 });
      assert.equal(bookSearchInp16.value, '', 'Case 16: Add & Link must clear active book search filter');
      const sdCard16 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === sdTargetKey16);
      assert.ok(sdCard16 && sdCard16.classList.contains('sg-linking') && sdCard16.querySelector('.sg-linker'), 'Case 16: Add & Link must show and highlight linking UI');
      assert.ok(scrollEvents.some((ev) => ev.key === sdTargetKey16), 'Case 16: Add & Link must scroll linking UI into view');
      assert.ok(focusEvents.some((ev) => ev.role === 'search-q' && ev.key === sdTargetKey16), 'Case 16: Add & Link must focus linking search input');

      const removeStagedBtn16 = sdCard16.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'remove-staged');
      if (removeStagedBtn16) {
        await booksListEl.trigger('click', { target: removeStagedBtn16 });
      }
    } finally {
      MockUiElement.onScrollIntoView = null;
      MockUiElement.onFocus = null;
    }

    // Case 17: Ignore / Restore unwanted unlinked books & Safe Cancel for batch operations
    const ignSampleKey = '/Books/Dune - Frank Herbert.epub';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 1, books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', ts: 1795500000, vars: { book: lawsPath, percent: '89' } }),
          JSON.stringify({ e: 'reader.exit', ts: 1795500005, vars: { book: stoicPath, percent: '83' } }),
          JSON.stringify({ e: 'reader.exit', ts: 1795500010, vars: { book: ignSampleKey, percent: '5' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 40,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            },
            [stoicPath]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: stoicPath,
              trackingMode: 'pages',
              pageCount: 416,
              status: 'currently-reading',
              lastSyncedPercent: 40,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await refreshBtn.trigger('click');

    // Ignore an unlinked outbox book -> hidden from list, decrements Unlinked tab, appears in Tools & Preferences + SD Browser
    assert.equal(getTab('unlinked').textContent, 'Unlinked (1)');
    const ignoreBtn17 = booksListEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'ignore-book' && b.getAttribute('data-key') === ignSampleKey
    );
    assert.ok(ignoreBtn17, 'Case 17: Unlinked outbox book must render Ignore button');
    await booksListEl.trigger('click', { target: ignoreBtn17 });
    await waitForLong(() => getTab('unlinked').textContent === 'Unlinked (0)', 'Case 17: Ignoring must hide book and update Unlinked count');
    assert.ok(!booksListEl.textContent.includes('Dune'), 'Case 17: Ignored book must not render in main book list');

    const ignoredCountEl = mockContainer.querySelector('#sg-ignored-count');
    const ignoredListEl = mockContainer.querySelector('#sg-ignored-list');
    assert.equal(ignoredCountEl.textContent, '(1)');
    assert.ok(ignoredListEl.textContent.includes('Dune'), 'Case 17: Ignored book must appear inside Ignored Books drawer');
    assert.ok(toolsBadge.textContent.includes('1 ignored'), 'Case 17: Tools badge must show ignored count');

    const savedMapAfterIgn = JSON.parse((await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).status === 200
      ? await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text()
      : '{}');
    assert.ok(savedMapAfterIgn.ignored && savedMapAfterIgn.ignored[ignSampleKey], 'Case 17: Ignored book must persist in storygraph-map.json');

    // SD browser shows Ignored badge + Restore button
    const sdRestoreBtn17 = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'unignore-book' && b.getAttribute('data-path') === ignSampleKey
    );
    assert.ok(sdRestoreBtn17 && sdBrowserEl.textContent.includes('Ignored'), 'Case 17: SD browser must show Ignored + Restore button');

    // Restore from Tools & Preferences -> Ignored Books
    const drawerRestoreBtn17 = ignoredListEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-ign-act') === 'restore' && b.getAttribute('data-path') === ignSampleKey
    );
    assert.ok(drawerRestoreBtn17, 'Case 17: Ignored Books drawer must render Restore button');
    await ignoredListEl.trigger('click', { target: drawerRestoreBtn17 });
    await waitForLong(() => getTab('unlinked').textContent === 'Unlinked (1)', 'Case 17: Restoring must bring book back to Unlinked');
    assert.equal(ignoredCountEl.textContent, '(0)');
    assert.ok(booksListEl.textContent.includes('Dune'));

    // Safe batch Cancel during 2-book Sync All
    const syncCancelBtn = mockContainer.querySelector('#sg-sync-cancel');
    assert.ok(syncCancelBtn, 'Case 17: #sg-sync-cancel button must render');
    sgState.books['book-daily-laws'].lastReachedPercent = 40;
    sgState.books['book-daily-stoic'].lastReachedPercent = 40;
    fetchToSdCalls.length = 0;
    let cancelTriggeredInSync = false;
    fetchToSdInterceptor = async () => {
      if (!cancelTriggeredInSync) {
        cancelTriggeredInSync = true;
        assert.equal(syncProgEl.classList.contains('cancellable'), true, 'Case 17: Batch progress modal must be cancellable');
        assert.equal(syncCancelBtn.disabled, false, 'Case 17: Cancel button must stay enabled while busyLock is active');
        await syncCancelBtn.trigger('click');
        assert.equal(syncCancelBtn.disabled, true, 'Case 17: Cancel button must disable after click');
        assert.equal(syncOpEl.textContent, 'Cancelling…');
      }
      return undefined;
    };
    try {
      await syncAllBtn.trigger('click');
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 17: Cancelled Sync All finished');
    } finally {
      fetchToSdInterceptor = null;
    }
    assert.equal(fetchToSdCalls.length, 1, 'Case 17: Cancelling during book 1 must stop before book 2 starts');
    assert.equal(syncProgEl.classList.contains('show'), true);
    assert.equal(syncProgEl.classList.contains('cancelled'), true, 'Case 17: Cancelled progress bar must have .cancelled');
    assert.equal(syncProgEl.classList.contains('active'), false);
    assert.equal(syncOpEl.textContent, 'Cancelled');
    assert.ok(syncTextEl.textContent.includes('Cancelled after 1/2'), `Case 17: Expected partial summary, got "${syncTextEl.textContent}"`);
    assert.ok(bannerEl.textContent.includes('Sync All cancelled'), `Case 17: Expected cancelled banner, got "${bannerEl.textContent}"`);
    await syncDismissBtn.trigger('click');
    assert.equal(syncProgEl.classList.contains('show'), false);

    // Safe batch Cancel during 2-book Clean Journals
    const cleanJournalsBtn17 = mockContainer.querySelector('#sg-clean-journals');
    fetchToSdCalls.length = 0;
    let cancelTriggeredInClean = false;
    fetchToSdInterceptor = async () => {
      if (!cancelTriggeredInClean) {
        cancelTriggeredInClean = true;
        assert.equal(syncCancelBtn.disabled, false);
        await syncCancelBtn.trigger('click');
      }
      return undefined;
    };
    try {
      await cleanJournalsBtn17.trigger('click');
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 17: Cancelled Clean Journals finished');
    } finally {
      fetchToSdInterceptor = null;
    }
    assert.equal(fetchToSdCalls.length, 1, 'Case 17: Cancelling Clean Journals during book 1 must stop before book 2');
    assert.equal(syncProgEl.classList.contains('cancelled'), true);
    assert.equal(syncOpEl.textContent, 'Cancelled');
    await syncDismissBtn.trigger('click');

    // Case 18: Skip/Restore accidental session, 4 KB Quick-Compact, Change Edition, and Pull Status
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [lawsPath]: {
              sessions: [
                {
                  sessionId: 'c18-synced',
                  recordType: 'reading_session',
                  date: '2026-11-19',
                  startDate: '2026-11-19',
                  startTime: 1795070000,
                  endTime: 1795071200,
                  sortTs: 1795071200,
                  startPercent: 0,
                  endPercent: 40,
                  durationSeconds: 1200,
                  syncStatus: 'synced',
                  journalEntryId: 'je-c18-1'
                },
                {
                  sessionId: 'c18-tap',
                  recordType: 'reading_session',
                  date: '2026-11-20',
                  startDate: '2026-11-20',
                  startTime: 1795150000,
                  endTime: 1795150015,
                  sortTs: 1795150015,
                  startPercent: 40,
                  endPercent: 40,
                  durationSeconds: 15,
                  syncStatus: 'pending'
                }
              ]
            },
            [stoicPath]: {
              sessions: [
                {
                  sessionId: 'c18-stoic-synced',
                  recordType: 'reading_session',
                  date: '2026-11-19',
                  startDate: '2026-11-19',
                  startTime: 1795075000,
                  endTime: 1795076200,
                  sortTs: 1795076200,
                  startPercent: 0,
                  endPercent: 83,
                  durationSeconds: 1200,
                  syncStatus: 'synced',
                  journalEntryId: 'je-c18-2'
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.session', id: 'c18-tap', ts: 1795150015, vars: { book: lawsPath, start_percent: '40', end_percent: '40', duration_seconds: '15', start_time: '1795150000', end_time: '1795150015' } }),
          JSON.stringify({ e: 'reader.session', id: 'c18-stoic-synced', ts: 1795076200, vars: { book: stoicPath, start_percent: '0', end_percent: '83', duration_seconds: '1200', start_time: '1795075000', end_time: '1795076200' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 40,
              lastSyncedAt: '2026-11-19T00:00:00.000Z'
            },
            [stoicPath]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: stoicPath,
              trackingMode: 'pages',
              pageCount: 416,
              status: 'currently-reading',
              lastSyncedPercent: 83,
              lastSyncedAt: '2026-11-19T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    sgState.books['book-daily-laws'].lastReachedPercent = 40;
    sgState.books['book-daily-stoic'].lastReachedPercent = 83;
    await refreshBtn.trigger('click');

    // 18a. Skip accidental session clears Journal unsynced / Needs Sync, and Restore brings it back
    assert.equal(getTab('needs-sync').textContent, 'Needs Sync (1)');
    const lawsCard18 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.ok(lawsCard18 && lawsCard18.textContent.includes('Journal unsynced'));
    const skipSessBtn18 = lawsCard18.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'skip-session' && b.getAttribute('data-sid') === 'c18-tap'
    );
    assert.ok(skipSessBtn18, 'Case 18a: Pending session must render Skip button');
    await booksListEl.trigger('click', { target: skipSessBtn18 });
    await waitForLong(() => getTab('needs-sync').textContent === 'Needs Sync (0)', 'Case 18a: Skipping session clears Needs Sync');

    const lawsCardAfterSkip = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.ok(lawsCardAfterSkip.querySelector('.sg-history-skipped'), 'Case 18a: Skipped row must have .sg-history-skipped');
    assert.ok(lawsCardAfterSkip.textContent.includes('1 skipped'), 'Case 18a: History summary must note 1 skipped');
    assert.equal(syncAllBtn.disabled, true, 'Case 18a: Sync All must disable when only pending session was skipped');

    const restoreSessBtn18 = lawsCardAfterSkip.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'unskip-session' && b.getAttribute('data-sid') === 'c18-tap'
    );
    assert.ok(restoreSessBtn18, 'Case 18a: Skipped session must render Restore button');
    await booksListEl.trigger('click', { target: restoreSessBtn18 });
    await waitForLong(() => getTab('needs-sync').textContent === 'Needs Sync (1)', 'Case 18a: Restoring session restores Needs Sync');

    // 18b. 4 KB outbox alert & one-click Compact Now (when auto-compact is off), then auto-drain on load (when on)
    const autoCompactCb18 = mockContainer.querySelector('#sg-auto-compact');
    assert.ok(autoCompactCb18, 'Case 18b: #sg-auto-compact checkbox must exist');
    autoCompactCb18.checked = false;
    await autoCompactCb18.trigger('change', { target: autoCompactCb18 });

    const bigLines = [];
    for (let i = 0; i < 40; i++) {
      bigLines.push(JSON.stringify({ e: 'reader.exit', id: `c18-big-${i}`, ts: 1795160000 + i, vars: { book: lawsPath, percent: '40', padding: 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' } }));
    }
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/events.jsonl', Buffer.from(bigLines.join('\n') + '\n', 'utf8').toString('base64'));
    await refreshBtn.trigger('click');

    const outboxAlertEl = mockContainer.querySelector('#sg-outbox-alert');
    const quickCompactBtn = mockContainer.querySelector('#sg-quick-compact');
    assert.ok(outboxAlertEl && outboxAlertEl.classList.contains('show'), 'Case 18b: Outbox alert bar must show when >= 3072 B and auto-compact is off');
    assert.ok(quickCompactBtn, 'Case 18b: #sg-quick-compact button must exist');
    confirmCalls = 0;
    await quickCompactBtn.trigger('click');
    await waitForLong(() => !outboxAlertEl.classList.contains('show') && !wrapEl.classList.contains('sg-busy'), 'Case 18b: Quick-compact must clear outbox alert');
    assert.equal(confirmCalls, 0, 'Case 18b: Compact Now must not prompt for confirmation');
    assert.equal(virtualFiles.get('events.jsonl')?.toString('utf8'), '\n', 'Case 18b: Compact Now must drain archived books to 1 B');
    await syncDismissBtn.trigger('click');

    autoCompactCb18.checked = true;
    await autoCompactCb18.trigger('change', { target: autoCompactCb18 });
    await mockApi.writeFile('/.crosspoint/plugins/storygraph-sync/events.jsonl', Buffer.from(bigLines.join('\n') + '\n', 'utf8').toString('base64'));
    await refreshBtn.trigger('click');
    await waitForLong(() => virtualFiles.get('events.jsonl')?.toString('utf8') === '\n', 'Case 18b: Auto-compact must drain archived outbox to 1 B on load');
    assert.equal(outboxAlertEl.classList.contains('show'), false, 'Case 18b: Outbox alert must stay hidden after auto-drain');

    // 18c. Change Edition without unlinking preserves reading-history.json
    const lawsCard18c = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const changeEdBtn18 = lawsCard18c.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'toggle-link');
    assert.ok(changeEdBtn18 && changeEdBtn18.textContent === 'Change Edition', 'Case 18c: Linked card must have Change Edition button');
    await booksListEl.trigger('click', { target: changeEdBtn18 });

    const lawsLinkerCard18 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.ok(lawsLinkerCard18.querySelector('.sg-linker'), 'Case 18c: Linker must open inline on linked card');
    const crCurrentBtn18 = lawsLinkerCard18.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'pick-cr' && b.getAttribute('data-bookid') === 'book-daily-laws'
    );
    if (crCurrentBtn18) {
      assert.equal(crCurrentBtn18.disabled, true, 'Case 18c: Current Reads chip for current edition must be disabled');
    }
    const searchBtn18 = lawsLinkerCard18.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'search');
    await booksListEl.trigger('click', { target: searchBtn18 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 18c: Edition search 1 finished');
    await syncDismissBtn.trigger('click');

    const lawsResCard18 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const currentEdBtn18 = lawsResCard18.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'pick-res' && b.getAttribute('data-bookid') === 'book-daily-laws'
    );
    assert.ok(currentEdBtn18 && currentEdBtn18.disabled && currentEdBtn18.textContent === 'Current', 'Case 18c: Current edition button must be disabled');

    const searchInp18c = lawsResCard18.querySelectorAll('input').find((el) => el.getAttribute('data-role') === 'search-q');
    searchInp18c.value = 'Sample Series Vol. 9';
    const searchBtn18b = lawsResCard18.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'search');
    await booksListEl.trigger('click', { target: searchBtn18b });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 18c: Edition search 2 finished');
    await syncDismissBtn.trigger('click');

    const lawsResCard18b = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const switchEdBtn18 = lawsResCard18b.querySelectorAll('button').find(
      (b) => b.getAttribute('data-act') === 'pick-res' && b.getAttribute('data-bookid') === 'book-mt-9'
    );
    assert.ok(switchEdBtn18 && !switchEdBtn18.disabled && switchEdBtn18.textContent === 'Switch', 'Case 18c: Other edition button must say Switch');
    await booksListEl.trigger('click', { target: switchEdBtn18 });
    await waitForLong(() => syncOpEl.textContent === 'Edition updated', 'Case 18c: Switching edition finished');
    await syncDismissBtn.trigger('click');

    const mapAfterSwitch = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text());
    assert.equal(mapAfterSwitch.books[lawsPath].bookId, 'book-mt-9');
    assert.equal(mapAfterSwitch.books[lawsPath].pageCount, 320);
    const histAfterSwitch = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=reading-history.json`)).text());
    assert.equal(histAfterSwitch.books[lawsPath].sessions.length, 2, 'Case 18c: Changing edition must preserve reading-history.json sessions');

    // 18d. Pull Status (single-book Read + batch Paused & Cancel)
    sgState.books['book-mt-9'] = {
      title: 'Sample Series Vol. 9',
      statusLabel: 'read',
      pages: 320,
      progressType: 'percentage',
      lastReachedPercent: 100,
      lastReachedPages: 320,
      readInstanceId: 'ri-pull-1',
      finishedLabel: 'Nov 25, 2026',
      journalEntries: []
    };
    const lawsCard18d = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const pullBtn18 = lawsCard18d.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'pull-status');
    assert.ok(pullBtn18, 'Case 18d: Linked card must render Pull button');
    await booksListEl.trigger('click', { target: pullBtn18 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 18d: Single Pull finished');
    await syncDismissBtn.trigger('click');

    const mapAfterPull1 = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text());
    assert.equal(mapAfterPull1.books[lawsPath].status, 'read');
    assert.equal(mapAfterPull1.books[lawsPath].lastSyncedPercent, 100);
    assert.equal(mapAfterPull1.books[lawsPath].lastSyncedFinishDate, '2026-11-25');

    // Batch Pull Status -> updates stoicPath to Paused
    sgState.books['book-daily-stoic'].statusLabel = 'paused';
    sgState.books['book-daily-stoic'].lastReachedPercent = 60;
    const pullAllBtn18 = mockContainer.querySelector('#sg-pull-all');
    assert.ok(pullAllBtn18, 'Case 18d: #sg-pull-all button must render');
    await pullAllBtn18.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 18d: Batch Pull Status finished');
    await syncDismissBtn.trigger('click');

    const mapAfterBatchPull = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text());
    assert.equal(mapAfterBatchPull.books[stoicPath].status, 'paused');
    assert.equal(mapAfterBatchPull.books[stoicPath].lastSyncedPercent, 60);
    const stoicCard18d = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === stoicPath);
    assert.ok(stoicCard18d && stoicCard18d.textContent.includes('Paused'), 'Case 18d: Card must show Paused pill');

    // Batch Pull Status Cancel during book 1
    fetchToSdCalls.length = 0;
    let cancelPullTriggered = false;
    fetchToSdInterceptor = async () => {
      if (!cancelPullTriggered) {
        cancelPullTriggered = true;
        await syncCancelBtn.trigger('click');
      }
      return undefined;
    };
    try {
      await pullAllBtn18.trigger('click');
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 18d: Cancelled Batch Pull finished');
    } finally {
      fetchToSdInterceptor = null;
    }
    assert.equal(fetchToSdCalls.length, 1, 'Case 18d: Cancelling Pull Status during book 1 must stop before book 2');
    assert.equal(syncProgEl.classList.contains('cancelled'), true);
    assert.equal(syncOpEl.textContent, 'Cancelled');
    await syncDismissBtn.trigger('click');

    // Case 19: Paused / DNF / Resume / Start Reread (/Paused/ folder hint) & Journal Quotes from /My Clippings.txt
    const pausedPath19 = '/Paused/Sample Non-Fiction B - Author Beta.epub';
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(
        JSON.stringify({
          version: 2,
          books: {
            [lawsPath]: {
              sessions: [
                {
                  sessionId: 'c19-laws-pending',
                  recordType: 'reading_session',
                  date: '2026-11-19',
                  startDate: '2026-11-19',
                  startTime: 1795070000,
                  endTime: 1795071200,
                  sortTs: 1795071200,
                  startPercent: 20,
                  endPercent: 45,
                  durationSeconds: 1200,
                  syncStatus: 'pending'
                }
              ]
            },
            [pausedPath19]: {
              sessions: [
                {
                  sessionId: 'c19-stoic-synced',
                  recordType: 'reading_session',
                  date: '2026-11-20',
                  startDate: '2026-11-20',
                  startTime: 1795150000,
                  endTime: 1795151200,
                  sortTs: 1795151200,
                  startPercent: 0,
                  endPercent: 60,
                  durationSeconds: 1200,
                  syncStatus: 'synced',
                  journalEntryId: 'je-c19-s1'
                }
              ]
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.session', id: 'c19-laws-pending', ts: 1795071200, vars: { book: lawsPath, start_percent: '20', end_percent: '45', duration_seconds: '1200', start_time: '1795070000', end_time: '1795071200' } }),
          JSON.stringify({ e: 'reader.session', id: 'c19-stoic-synced', ts: 1795151200, vars: { book: pausedPath19, start_percent: '0', end_percent: '60', duration_seconds: '1200', start_time: '1795150000', end_time: '1795151200' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 20,
              lastSyncedAt: '2026-11-18T00:00:00.000Z'
            },
            [pausedPath19]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: pausedPath19,
              trackingMode: 'pages',
              pageCount: 416,
              status: 'currently-reading',
              lastSyncedPercent: 60,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].lastReachedPercent = 20;
    sgState.books['book-daily-laws'].journalEntries = [];
    sgState.books['book-daily-stoic'].statusLabel = 'currently reading';
    sgState.books['book-daily-stoic'].lastReachedPercent = 60;
    sgState.books['book-daily-stoic'].journalEntries = [];
    await refreshBtn.trigger('click');

    // 19a. /Paused/ folder hint + Pause (no confirm prompt) + Resume + DNF + Start Reread
    const pausedCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    assert.ok(pausedCard19 && pausedCard19.textContent.includes('In /Paused/'), 'Case 19a: Card in /Paused/ must show folder hint pill');
    const pauseBtn19 = pausedCard19.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-paused');
    assert.ok(pauseBtn19 && pauseBtn19.classList.contains('sg-btn-primary'), 'Case 19a: Pause button must be primary when inside /Paused/');
    sgState.posts.length = 0;
    confirmCalls = 0;
    await booksListEl.trigger('click', { target: pauseBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19a: Pause finished');
    await syncDismissBtn.trigger('click');
    assert.equal(confirmCalls, 0, 'Case 19a: Pause inside /Paused/ must skip confirmation');
    assert.ok(sgState.posts.some((p) => p.path === '/update-status.js' && p.bid === 'book-daily-stoic' && p.st === 'paused'));

    const pausedCardAfter = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    assert.ok(pausedCardAfter.textContent.includes('Paused'));
    const resumeBtn19 = pausedCardAfter.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'resume-reading');
    assert.ok(resumeBtn19, 'Case 19a: Paused card must show Resume button');
    await booksListEl.trigger('click', { target: resumeBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19a: Resume finished');
    await syncDismissBtn.trigger('click');
    assert.ok(sgState.posts.some((p) => p.path === '/update-status.js' && p.bid === 'book-daily-stoic' && p.st === 'currently-reading'));

    const resumedCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    const dnfBtn19 = resumedCard19.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-dnf');
    assert.ok(dnfBtn19, 'Case 19a: Active card must show DNF button');
    confirmCalls = 0;
    await booksListEl.trigger('click', { target: dnfBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19a: DNF finished');
    await syncDismissBtn.trigger('click');
    assert.equal(confirmCalls, 1, 'Case 19a: DNF outside /DNF/ must prompt once');
    assert.ok(sgState.posts.some((p) => p.path === '/update-status.js' && p.bid === 'book-daily-stoic' && p.st === 'did-not-finish'));
    const dnfCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    assert.ok(dnfCard19.textContent.includes('DNF'));

    // Mark stoic Read then Start Reread -> resets lastSyncedPercent to 0 and preserves history
    const markReadBtn19 = dnfCard19.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-read');
    await booksListEl.trigger('click', { target: markReadBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19a: Mark Read finished');
    await syncDismissBtn.trigger('click');

    const readCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    const rereadBtn19 = readCard19.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'start-reread');
    assert.ok(rereadBtn19, 'Case 19a: Read card must show Start Reread button');
    await booksListEl.trigger('click', { target: rereadBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19a: Start Reread finished');
    await syncDismissBtn.trigger('click');

    const mapAfterReread = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text());
    assert.equal(mapAfterReread.books[pausedPath19].status, 'rereading');
    assert.equal(mapAfterReread.books[pausedPath19].lastSyncedPercent, 0);
    const histAfterReread = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=reading-history.json`)).text());
    assert.equal(histAfterReread.books[pausedPath19].sessions.length, 1, 'Case 19a: Start Reread must preserve prior history sessions');
    const rereadCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    assert.ok(rereadCard19.textContent.includes('Rereading'), 'Case 19a: Reread card must render Rereading pill');

    // 19b. Journal Quotes from /My Clippings.txt: load -> attach to pending session -> Sync Journal includes quote + Post standalone quote
    const lawsCard19 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const quotesToggleBtn = lawsCard19.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'toggle-quotes');
    assert.ok(quotesToggleBtn, 'Case 19b: Linked book must render Quotes button in Reading history');
    await booksListEl.trigger('click', { target: quotesToggleBtn });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19b: Load Clippings finished');

    const lawsQuotesCard = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.ok(lawsQuotesCard.querySelector('.sg-quotes-box'), 'Case 19b: Quotes panel must open');
    assert.ok(lawsQuotesCard.textContent.includes('First real highlight from Sample Non-Fiction A'), 'Case 19b: Matched collapsed highlight must render');
    const attachQuoteBtn = lawsQuotesCard.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'toggle-quote');
    assert.ok(attachQuoteBtn, 'Case 19b: Attach button must render when pending session exists');
    await booksListEl.trigger('click', { target: attachQuoteBtn });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19b: Attach quote finished');

    const lawsCardAttached = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    assert.ok(lawsCardAttached.textContent.includes('1 quote'), 'Case 19b: Session row must display 1 quote badge');

    const syncJournalBtn19 = lawsCardAttached.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'sync-journal');
    assert.ok(syncJournalBtn19, 'Case 19b: Sync Journal button must render');
    sgState.posts.length = 0;
    await booksListEl.trigger('click', { target: syncJournalBtn19 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19b: Sync Journal finished');
    await syncDismissBtn.trigger('click');

    const postedWithQuote = sgState.posts.find((p) => p.path === '/update-progress-with-note' && p.bid === 'book-daily-laws');
    assert.ok(postedWithQuote, 'Case 19b: Sync Journal must post to /update-progress-with-note');
    assert.ok(
      String(postedWithQuote.note || '').includes('20m read') &&
        String(postedWithQuote.note || '').includes('> “First real highlight from Sample Non-Fiction A.”'),
      `Case 19b: Posted note must include duration and attached quote, got: ${postedWithQuote.note}`
    );

    // Standalone Post Quote
    sgState.posts.length = 0;
    const lawsCardPostQ = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const postQuoteBtn = lawsCardPostQ.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'post-quote');
    assert.ok(postQuoteBtn, 'Case 19b: Standalone Post quote button must render');
    await booksListEl.trigger('click', { target: postQuoteBtn });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 19b: Standalone post quote finished');
    await syncDismissBtn.trigger('click');
    const standalonePosted = sgState.posts.find((p) => p.path === '/update-progress-with-note' && p.bid === 'book-daily-laws');
    assert.ok(
      standalonePosted &&
        /^\d{4}-\d{2}-\d{2}$/.test(String(standalonePosted.date || '')) &&
        standalonePosted.bookNumOfPages === 464 &&
        String(standalonePosted.returnTo || '').includes('/books/book-daily-laws') &&
        String(standalonePosted.note || '').includes('> “First real highlight from Sample Non-Fiction A.”'),
      `Case 19b: Standalone Post must submit valid date, page count, returnTo, and formatted quote to StoryGraph journal, got ${JSON.stringify(standalonePosted)}`
    );
    assert.ok(
      sgState.books['book-daily-laws'].journalEntries.some((e) => e.date === standalonePosted.date && String(e.note || '').includes('First real highlight')),
      'Case 19b: Standalone Post must actually create a StoryGraph Reading Journal entry'
    );

    // Case 20: Paused -> DNF option, hidden ⋯ options menu, and StoryGraph book covers (cards + search results)
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/reading-history.json',
      Buffer.from(JSON.stringify({ version: 2, books: {} }), 'utf8').toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/events.jsonl',
      Buffer.from(
        [
          JSON.stringify({ e: 'reader.exit', id: 'c20-laws', ts: 1795600000, vars: { book: lawsPath, percent: '50' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c20-paused', ts: 1795600010, vars: { book: pausedPath19, percent: '60' } }),
          JSON.stringify({ e: 'reader.exit', id: 'c20-unlinked', ts: 1795600020, vars: { book: ignSampleKey, percent: '5' } })
        ].join('\n') + '\n',
        'utf8'
      ).toString('base64')
    );
    await mockApi.writeFile(
      '/.crosspoint/plugins/storygraph-sync/storygraph-map.json',
      Buffer.from(
        JSON.stringify({
          version: 1,
          books: {
            [lawsPath]: {
              bookId: 'book-daily-laws',
              title: 'Sample Non-Fiction A',
              author: 'Author Alpha',
              sdPath: lawsPath,
              trackingMode: 'percentage',
              pageCount: 464,
              status: 'currently-reading',
              lastSyncedPercent: 50,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            },
            [pausedPath19]: {
              bookId: 'book-daily-stoic',
              title: 'Sample Non-Fiction B',
              author: 'Author Beta',
              sdPath: pausedPath19,
              trackingMode: 'pages',
              pageCount: 416,
              status: 'paused',
              lastSyncedPercent: 60,
              lastSyncedAt: '2026-11-20T00:00:00.000Z'
            }
          }
        }),
        'utf8'
      ).toString('base64')
    );
    sgState.books['book-daily-laws'].statusLabel = 'currently reading';
    sgState.books['book-daily-laws'].lastReachedPercent = 50;
    sgState.books['book-daily-stoic'].statusLabel = 'paused';
    sgState.books['book-daily-stoic'].lastReachedPercent = 60;
    await refreshBtn.trigger('click');

    // 20a. Hidden options menu closed by default; primary action inline; Paused card has both Resume and DNF inside menu
    const pausedCard20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    const lawsCard20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const unlinkedCard20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === ignSampleKey);
    assert.ok(pausedCard20 && lawsCard20 && unlinkedCard20, 'Case 20a: Expected linked, paused, and unlinked cards');

    const pausedMenu = pausedCard20.querySelector('details.sg-menu');
    const lawsMenu = lawsCard20.querySelector('details.sg-menu');
    const unlinkedMenu = unlinkedCard20.querySelector('details.sg-menu');
    assert.ok(pausedMenu && lawsMenu && unlinkedMenu, 'Case 20a: Each card must render a details.sg-menu dropdown');
    assert.equal(pausedMenu.open, false, 'Case 20a: Card options menu must start closed');
    assert.equal(lawsMenu.open, false);
    assert.equal(unlinkedMenu.open, false);

    // Inline actions contain only primary action (Re-sync or Link Book) outside .sg-menu-pop
    const pausedInlineBtns = pausedCard20.querySelector('.sg-book-actions').children.filter((c) => c.tagName === 'button');
    assert.deepEqual(
      pausedInlineBtns.map((b) => b.getAttribute('data-act')),
      ['sync'],
      'Case 20a: Linked card must keep only Sync/Re-sync button inline outside dropdown menu'
    );
    const unlinkedInlineBtns = unlinkedCard20.querySelector('.sg-book-actions').children.filter((c) => c.tagName === 'button');
    assert.deepEqual(
      unlinkedInlineBtns.map((b) => b.getAttribute('data-act')),
      ['toggle-link'],
      'Case 20a: Unlinked card must keep only Link Book button inline outside dropdown menu'
    );

    const pausedMenuActs = pausedCard20.querySelector('.sg-menu-pop').querySelectorAll('button').map((b) => b.getAttribute('data-act'));
    assert.deepEqual(
      pausedMenuActs,
      ['resume-reading', 'mark-read', 'mark-dnf', 'mark-to-read', 'pull-status', 'set-pages', 'toggle-link', 'unlink'],
      'Case 20a: Paused book menu must include Resume, Mark Read, DNF, To Be Read, Pull Status, Set Pages, Change Edition, Unlink'
    );

    // Opening lawsMenu closes pausedMenu when toggled, and updates .sg-menu-open
    pausedMenu.open = true;
    await pausedMenu.trigger('toggle');
    assert.equal(pausedCard20.classList.contains('sg-menu-open'), true);
    lawsMenu.open = true;
    await lawsMenu.trigger('toggle');
    assert.equal(lawsCard20.classList.contains('sg-menu-open'), true);
    assert.equal(pausedMenu.open, false, 'Case 20a: Opening another menu must close the previously open menu');
    assert.equal(pausedCard20.classList.contains('sg-menu-open'), false);

    // Clicking DNF on Paused book closes menu and marks book did-not-finish on StoryGraph
    pausedMenu.open = true;
    await pausedMenu.trigger('toggle');
    const pausedDnfBtn = pausedCard20.querySelector('.sg-menu-pop').querySelector('button[data-act="mark-dnf"]');
    assert.ok(pausedDnfBtn, 'Case 20a: Paused card must have DNF option');
    sgState.posts.length = 0;
    confirmCalls = 0;
    confirmResult = true;
    await booksListEl.trigger('click', { target: pausedDnfBtn });
    assert.equal(pausedMenu.open, false, 'Case 20a: Clicking menu item must close dropdown menu');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 20a: Paused -> DNF finished');
    await syncDismissBtn.trigger('click');
    assert.ok(sgState.posts.some((p) => p.path === '/update-status.js' && p.bid === 'book-daily-stoic' && p.st === 'did-not-finish'));
    const dnfCard20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === pausedPath19);
    assert.ok(dnfCard20.textContent.includes('DNF'));
    const dnfSec20 = booksListEl.querySelector('details[data-section="dnf"]');
    const readingSec20 = booksListEl.querySelector('details[data-section="reading"]');
    assert.ok(dnfSec20 && dnfSec20.open, 'Case 20a: Did Not Finish section must render and open when marking a book DNF');
    assert.ok(
      dnfSec20.querySelectorAll('.sg-book').some((el) => el.getAttribute('data-book-key') === pausedPath19),
      'Case 20a: DNF book must move into details[data-section="dnf"]'
    );
    assert.ok(
      !readingSec20 || !readingSec20.querySelectorAll('.sg-book').some((el) => el.getAttribute('data-book-key') === pausedPath19),
      'Case 20a: DNF book must be removed from Currently Reading section'
    );
    assert.ok(headerStatsEl.textContent.includes('1 DNF'), 'Case 20a: Header stats must include 1 DNF');
    const dnfTab20 = tabsEl.querySelector('button[data-filter="dnf"]');
    const readingTab20 = tabsEl.querySelector('button[data-filter="reading"]');
    const allTab20 = tabsEl.querySelector('button[data-filter="all"]');
    assert.ok(dnfTab20 && dnfTab20.textContent === 'DNF (1)' && dnfTab20.style.display !== 'none', 'Case 20a: DNF filter tab must show DNF (1)');
    await tabsEl.trigger('click', { target: readingTab20 });
    assert.ok(
      !booksListEl.querySelectorAll('.sg-book').some((el) => el.getAttribute('data-book-key') === pausedPath19),
      'Case 20a: Reading filter tab must exclude DNF books'
    );
    await tabsEl.trigger('click', { target: dnfTab20 });
    assert.ok(
      booksListEl.querySelectorAll('.sg-book').some((el) => el.getAttribute('data-book-key') === pausedPath19),
      'Case 20a: DNF filter tab must show DNF books'
    );
    await tabsEl.trigger('click', { target: allTab20 });

    // 20b. Book covers: placeholder initially, Verify Session populates Current Reads covers, Pull Status populates cover, Search shows cover thumbnails
    assert.equal(lawsCard20.querySelector('img.sg-cover-img'), null, 'Case 20b: Card without coverUrl must show monogram placeholder instead of img');
    assert.ok(lawsCard20.querySelector('.sg-cover-ph'), 'Case 20b: Placeholder .sg-cover-ph must render');
    assert.equal(dnfCard20.querySelector('img.sg-cover-img')?.getAttribute('src'), 'https://cdn.thestorygraph.com/cover-book-daily-stoic', 'Case 20b: Status update saves book page coverUrl to map & card');

    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 20b: Verify session saves Current Reads covers');
    await syncDismissBtn.trigger('click');

    const mapAfterVerify20 = JSON.parse(await (await nodeFetch(`${base}/plugin?name=storygraph-sync&file=storygraph-map.json`)).text());
    assert.equal(mapAfterVerify20.books[lawsPath].coverUrl, 'https://cdn.thestorygraph.com/cover-daily-laws');
    const lawsCardCover20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const lawsCoverImg = lawsCardCover20.querySelector('img.sg-cover-img');
    assert.ok(lawsCoverImg, 'Case 20b: Card must render img.sg-cover-img after Verify Session populates coverUrl');
    assert.equal(lawsCoverImg.getAttribute('src'), 'https://cdn.thestorygraph.com/cover-daily-laws');
    assert.equal(lawsCoverImg.getAttribute('referrerpolicy'), 'no-referrer');

    // Search results render .sg-res-cover thumbnail
    const unlinkedCard20b = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === ignSampleKey);
    const linkBtn20 = unlinkedCard20b.querySelector('button[data-act="toggle-link"]');
    await booksListEl.trigger('click', { target: linkBtn20 });
    const unlinkedOpen20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === ignSampleKey);
    const qInp20 = unlinkedOpen20.querySelector('input[data-role="search-q"]');
    qInp20.value = 'Non-Fiction A';
    await booksListEl.trigger('input', { target: qInp20 });
    const searchBtn20 = unlinkedOpen20.querySelector('button[data-act="search"]');
    await booksListEl.trigger('click', { target: searchBtn20 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 20b: Search with covers finished');
    await syncDismissBtn.trigger('click');
    const unlinkedRes20 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === ignSampleKey);
    const resCover20 = unlinkedRes20.querySelector('img.sg-res-cover');
    assert.ok(resCover20 && resCover20.getAttribute('src') === 'https://cdn.thestorygraph.com/cover-daily-laws', 'Case 20b: Linker search result must render .sg-res-cover');

    // Case 21: Bookshelf UI default view, shelf planks, history expansion, filtered .sg-shelf-grid, and persisted Shelf/List toggle
    assert.equal(booksListEl.classList.contains('sg-view-shelf'), true, 'Case 21: Books list must default to sg-view-shelf');
    assert.equal(booksListEl.classList.contains('sg-view-list'), false);
    const viewToggle21 = mockContainer.querySelector('#sg-view-toggle');
    assert.ok(viewToggle21, 'Case 21: Expected #sg-view-toggle segmented control');
    const shelfBtn21 = viewToggle21.querySelector('button[data-view="shelf"]');
    const listBtn21 = viewToggle21.querySelector('button[data-view="list"]');
    assert.ok(shelfBtn21 && listBtn21, 'Case 21: Expected Shelf and List buttons in #sg-view-toggle');
    assert.equal(shelfBtn21.classList.contains('sg-view-active'), true, 'Case 21: Shelf button must start active');
    assert.equal(shelfBtn21.getAttribute('aria-pressed'), 'true');
    assert.equal(listBtn21.classList.contains('sg-view-active'), false);
    assert.equal(listBtn21.getAttribute('aria-pressed'), 'false');

    const lawsCard21 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const lawsStage21 = lawsCard21.querySelector('.sg-cover-stage');
    assert.ok(lawsStage21, 'Case 21: Book card must render .sg-cover-stage');
    assert.ok(lawsStage21.querySelector('.sg-book-back'), 'Case 21: Book cover stage must render .sg-book-back');
    assert.ok(lawsStage21.querySelector('.sg-book-pages-top'), 'Case 21: Book cover stage must render .sg-book-pages-top');
    assert.ok(lawsStage21.querySelector('.sg-book-pages'), 'Case 21: Book cover stage must render .sg-book-pages');
    assert.equal(lawsStage21.getAttribute('data-pages'), '464', 'Case 21: Known pageCount must propagate to .sg-cover-stage data-pages');
    assert.equal(lawsStage21.getAttribute('data-pages-estimated'), null);
    assert.ok(String(lawsCard21.getAttribute('style') || '').includes('--sg-pages:13px'), 'Case 21: 464pp book must set proportional --sg-pages thickness');
    assert.ok(lawsCard21.querySelector('.sg-shelf-plank'), 'Case 21: Book card must render .sg-shelf-plank');

    const unlinkedStage21 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === ignSampleKey)?.querySelector('.sg-cover-stage');
    assert.ok(unlinkedStage21, 'Case 21: Unlinked book card must render .sg-cover-stage');
    assert.equal(unlinkedStage21.getAttribute('data-pages'), '0');
    assert.equal(unlinkedStage21.getAttribute('data-pages-estimated'), 'true', 'Case 21: Unlinked book without pageCount must mark data-pages-estimated');

    const histDet21 = lawsCard21.querySelector('details.sg-history');
    assert.ok(histDet21, 'Case 21: Expected details.sg-history on card with reading history');
    assert.equal(lawsCard21.classList.contains('sg-history-open'), Boolean(histDet21.open));
    histDet21.open = false;
    await histDet21.trigger('toggle');
    assert.equal(lawsCard21.classList.contains('sg-history-open'), false, 'Case 21: Closing details.sg-history must remove .sg-history-open on .sg-book');
    const histScrolls21 = [];
    MockUiElement.onScrollIntoView = (el, opts) => histScrolls21.push({ key: el.getAttribute('data-book-key'), opts });
    try {
      histDet21.open = true;
      await histDet21.trigger('toggle');
      assert.equal(lawsCard21.classList.contains('sg-history-open'), true, 'Case 21: Opening details.sg-history must add .sg-history-open on .sg-book');
      assert.ok(
        histScrolls21.some((ev) => ev.key === lawsPath && ev.opts && ev.opts.behavior === 'smooth' && ev.opts.block === 'center'),
        'Case 21: Opening Reading history in Shelf view must smoothly scroll to the expanded book card'
      );
    } finally {
      MockUiElement.onScrollIntoView = null;
    }
    histDet21.open = false;
    await histDet21.trigger('toggle');
    assert.equal(lawsCard21.classList.contains('sg-history-open'), false, 'Case 21: Closing details.sg-history again must remove .sg-history-open on .sg-book');

    const readingTab21 = tabsEl.querySelectorAll('button').find((b) => b.getAttribute('data-filter') === 'reading');
    const allTab21 = tabsEl.querySelectorAll('button').find((b) => b.getAttribute('data-filter') === 'all');
    assert.ok(readingTab21 && allTab21, 'Case 21: Expected Reading and All filter tabs');
    await tabsEl.trigger('click', { target: readingTab21 });
    assert.ok(booksListEl.querySelector('.sg-shelf-grid'), 'Case 21: Filtered view must wrap cards in .sg-shelf-grid');
    assert.equal(booksListEl.classList.contains('sg-view-shelf'), true, 'Case 21: Filtered view must preserve sg-view-shelf');
    await tabsEl.trigger('click', { target: allTab21 });

    await viewToggle21.trigger('click', { target: listBtn21 });
    assert.equal(booksListEl.classList.contains('sg-view-list'), true, 'Case 21: Clicking List must switch books list to sg-view-list');
    assert.equal(booksListEl.classList.contains('sg-view-shelf'), false);
    assert.equal(listBtn21.classList.contains('sg-view-active'), true);
    assert.equal(listBtn21.getAttribute('aria-pressed'), 'true');
    assert.equal(shelfBtn21.getAttribute('aria-pressed'), 'false');
    await waitForLong(() => {
      const rawMap = virtualFiles.get('storygraph-map.json');
      return rawMap && JSON.parse(rawMap.toString('utf8')).prefs?.viewMode === 'list';
    }, 'Case 21: viewMode=list must persist to storygraph-map.json prefs');

    uiSandbox.localStorage.removeItem('sgSync.viewMode');
    await refreshBtn.trigger('click');
    assert.equal(booksListEl.classList.contains('sg-view-list'), true, 'Case 21: Refresh after localStorage wipe must restore list view from SD prefs');
    assert.equal(listBtn21.classList.contains('sg-view-active'), true);

    await viewToggle21.trigger('click', { target: shelfBtn21 });
    assert.equal(booksListEl.classList.contains('sg-view-shelf'), true, 'Case 21: Clicking Shelf must restore sg-view-shelf');
    await waitForLong(() => {
      const rawMap = virtualFiles.get('storygraph-map.json');
      return rawMap && JSON.parse(rawMap.toString('utf8')).prefs?.viewMode === 'shelf';
    }, 'Case 21: viewMode=shelf must persist to storygraph-map.json prefs');

    // Case 22: Quick-win UX (clickable session pill, auto-collapse on Verify, auto-open + red pill on 401, empty-search Clear filter, Posted ✓ quotes)
    const accDetails22 = mockContainer.querySelector('#sg-account-details');
    assert.ok(accDetails22, 'Case 22: Expected #sg-account-details');
    accDetails22.open = false;
    await sessionPill.trigger('click', { target: sessionPill });
    assert.equal(accDetails22.open, true, 'Case 22: Clicking #sg-session-pill must open Account Settings');
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 22: Verify session auto-collapse');
    await syncDismissBtn.trigger('click');
    assert.equal(accDetails22.open, false, 'Case 22: Verify Session success must auto-collapse Account Settings');
    assert.equal(sessionPill.textContent, 'Connected');

    fetchToSdInterceptor = async () => ({ status: 401, bytes: 0, complete: false });
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 22: HTTP 401 session expiry');
    fetchToSdInterceptor = null;
    await syncDismissBtn.trigger('click');
    assert.equal(sessionPill.textContent, 'Session expired', 'Case 22: HTTP 401 must show Session expired pill');
    assert.equal(sessionPill.classList.contains('sg-pill-err'), true, 'Case 22: HTTP 401 pill must have sg-pill-err class');
    assert.equal(accDetails22.open, true, 'Case 22: HTTP 401 must auto-open Account Settings');

    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 22: Re-verify restores Connected');
    await syncDismissBtn.trigger('click');
    assert.equal(sessionPill.textContent, 'Connected');
    assert.equal(accDetails22.open, false);

    // Search with no match renders Clear search button and clicking it restores books
    searchInput.value = 'zz-nonexistent-book-title-999';
    await searchInput.trigger('input', { target: searchInput });
    const resetFilterBtn22 = booksListEl.querySelector('button[data-empty-act="reset-filter"]');
    assert.ok(resetFilterBtn22, 'Case 22: Empty search must render Clear search button');
    await booksListEl.trigger('click', { target: resetFilterBtn22 });
    assert.equal(searchInput.value, '', 'Case 22: Clear search must empty search input');
    assert.ok(booksListEl.querySelectorAll('.sg-book').length > 0, 'Case 22: Clear search must restore book cards');

    // Posted ✓ quote indicator persists in storygraph-map.json postedClipIds
    let lawsCard22Open = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    if (!lawsCard22Open.querySelector('button[data-act="post-quote"]')) {
      const quotesBtn22 = lawsCard22Open.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'toggle-quotes');
      assert.ok(quotesBtn22, 'Case 22: Expected Quotes button');
      await booksListEl.trigger('click', { target: quotesBtn22 });
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 22: Open Quotes');
      lawsCard22Open = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    }
    const postBtn22 = lawsCard22Open.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'post-quote');
    assert.ok(postBtn22, 'Case 22: Expected Post quote button');
    const clipId22 = postBtn22.getAttribute('data-cid');
    await booksListEl.trigger('click', { target: postBtn22 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 22: Post quote finished');
    await syncDismissBtn.trigger('click');
    const lawsCard22Posted = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const postedBtn22 = lawsCard22Posted.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'post-quote' && b.getAttribute('data-cid') === clipId22);
    assert.equal(postedBtn22?.textContent, 'Posted ✓', 'Case 22: Posted standalone quote button must update to Posted ✓');
    assert.ok(
      bannerEl.textContent.includes('under ') && bannerEl.textContent.includes('StoryGraph Reading Journal'),
      `Case 22: Quote confirmation banner must include posted date and Reading Journal, got "${bannerEl.textContent}"`
    );
    const pullAllText22 = String(mockContainer.querySelector('#sg-pull-all')?.textContent || '');
    assert.ok(pullAllText22.includes('Pull Status') && pullAllText22.includes('Covers'));
    const mapAfterQuote22 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.ok(Array.isArray(mapAfterQuote22.books[lawsPath].postedClipIds) && mapAfterQuote22.books[lawsPath].postedClipIds.includes(clipId22), 'Case 22: postedClipIds must persist in storygraph-map.json');

    // Case 23: Growing Read Spine Bookcase (standing spines, click to pull out, close button, Read filter, 48+ pagination)
    const mapSeed23 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    mapSeed23.books['/__staged__/sg-read-seed'] = {
      bookId: 'seed-read-1',
      title: 'The Meditations',
      author: 'Marcus Aurelius',
      status: 'read',
      staged: true,
      totalPages: 254,
      lastSyncedPercent: 100
    };
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapSeed23, null, 2), 'utf8'));
    await refreshBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 23: Seed read refresh');

    const readSection23 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'read');
    assert.ok(readSection23, 'Case 23: Expected Read section');
    assert.ok(readSection23.querySelector('.sg-bookcase'), 'Case 23: Read section must render .sg-bookcase');
    assert.ok(readSection23.querySelector('.sg-case-shelf'), 'Case 23: Read bookcase must render .sg-case-shelf');
    assert.ok(readSection23.querySelector('.sg-case-plank'), 'Case 23: Read bookcase must render .sg-case-plank');
    assert.ok(readSection23.querySelector('.sg-case-decor'), 'Case 23: Sparse Read shelf must render minimalist .sg-case-decor plant');
    const firstSpineBtn23 = readSection23.querySelector('button[data-spine-key]');
    assert.ok(firstSpineBtn23, 'Case 23: Expected compact bookcase tile button in Read bookcase');
    assert.ok(firstSpineBtn23.querySelector('.sg-spine-face'), 'Case 23: Expected .sg-spine-face wrapper inside Read bookcase tile');
    assert.ok(firstSpineBtn23.querySelector('.sg-spine-back'), 'Case 23: Expected .sg-spine-back inside Read bookcase tile');
    assert.ok(firstSpineBtn23.querySelector('.sg-spine-pages-top'), 'Case 23: Expected .sg-spine-pages-top inside Read bookcase tile');
    assert.ok(firstSpineBtn23.querySelector('.sg-book-pages.sg-spine-pages'), 'Case 23: Expected .sg-spine-pages inside Read bookcase tile');
    assert.ok(firstSpineBtn23.querySelector('.sg-case-cover-fb'), 'Case 23: Expected clothbound cover fallback inside Read bookcase tile');
    const seedSpine23 = readSection23.querySelector('button[data-spine-key="/__staged__/sg-read-seed"]');
    assert.equal(seedSpine23?.getAttribute('data-pages'), '254');
    const seedPeekMeta23 = seedSpine23?.parentElement?.querySelector('.sg-peek-meta')?.textContent || '';
    assert.ok(seedPeekMeta23.includes('254 pp'), 'Case 23: Read bookcase hover peek must include page count when known');
    const spineKey23 = firstSpineBtn23.getAttribute('data-spine-key');
    const spineCardBefore23 = readSection23.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === spineKey23);
    assert.equal(spineCardBefore23.classList.contains('sg-spine-open'), false, 'Case 23: Spine must start closed on shelf');

    await booksListEl.trigger('click', { target: firstSpineBtn23 });
    const spineCardOpen23 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === spineKey23);
    assert.equal(spineCardOpen23.classList.contains('sg-spine-open'), true, 'Case 23: Clicking spine must pull out full card (.sg-spine-open)');

    const spineCloseBtn23 = spineCardOpen23.querySelector('button[data-spine-close]');
    assert.ok(spineCloseBtn23, 'Case 23: Open spine card must render close button');
    await booksListEl.trigger('click', { target: spineCloseBtn23 });
    const spineCardClosed23 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === spineKey23);
    assert.equal(spineCardClosed23.classList.contains('sg-spine-open'), false, 'Case 23: Clicking close button must put spine back on shelf');

    const readTab23 = tabsEl.querySelectorAll('button').find((b) => b.getAttribute('data-filter') === 'read');
    assert.ok(readTab23, 'Case 23: Expected Read filter tab');
    await tabsEl.trigger('click', { target: readTab23 });
    assert.ok(booksListEl.querySelector('.sg-shelf-grid'), 'Case 23: Read filter tab must render .sg-shelf-grid');
    assert.ok(booksListEl.querySelector('.sg-bookcase'), 'Case 23: Read filter tab must use .sg-bookcase');

    // Add 50 synthetic Read books to verify 48-book pagination and multi-shelf growth
    const mapForBulk23 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    for (let i = 1; i <= 50; i++) {
      mapForBulk23.books[`/__staged__/sg-bulk-${i}`] = {
        bookId: `bulk-read-${i}`,
        title: `Archive Volume ${i}`,
        author: `Author ${i}`,
        status: 'read',
        staged: true,
        coverUrl: i === 1 ? 'https://cdn.thestorygraph.com/archive-vol-1.jpg' : undefined,
        totalPages: 180 + (i % 6) * 80,
        lastSyncedPercent: 100
      };
    }
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapForBulk23, null, 2), 'utf8'));
    await refreshBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 23: Bulk read refresh');

    const initialSpines23 = booksListEl.querySelectorAll('.sg-spine');
    assert.equal(initialSpines23.length, 48, 'Case 23: Initial Read bookcase view must paginate at 48 books');
    assert.equal(booksListEl.querySelectorAll('.sg-case-shelf').length, 6, 'Case 23: 48 books must render 6 shelves of 8');
    assert.ok(booksListEl.querySelector('.sg-case-cover-img'), 'Case 23: Expected real cover image inside Read bookcase when coverUrl is present');
    const thinBulkCard23 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === '/__staged__/sg-bulk-50');
    const thickBulkCard23 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === '/__staged__/sg-bulk-5');
    const parseCasePx = (el) => {
      const m = String(el?.getAttribute('style') || '').match(/--sg-case-pages:(\d+)px/);
      return m ? Number(m[1]) : 0;
    };
    assert.ok(parseCasePx(thickBulkCard23) > parseCasePx(thinBulkCard23), 'Case 23: Thicker Read book (580 pp) must have larger --sg-case-pages than thinner Read book (340 pp)');
    const showMoreBtn23 = booksListEl.querySelector('button[data-read-more="page"]');
    assert.ok(showMoreBtn23, 'Case 23: Expected Show more pagination button when >48 Read books exist');
    await booksListEl.trigger('click', { target: showMoreBtn23 });
    assert.ok(booksListEl.querySelectorAll('.sg-spine').length >= 51, 'Case 23: Show more must reveal remaining Read spines');
    assert.equal(booksListEl.querySelector('button[data-read-more="page"]'), null, 'Case 23: Pagination bar must hide once all Read spines are visible');

    // Case 24: v1.0.6 features — Reading Stats drawer, Read Bookcase year chips, Sort persistence, Set Pages, and Fill Missing
    // Seed a multi-year Read library + incomplete metadata book for clean Case 24 verification
    const mapSeed24 = {
      version: 1,
      prefs: { viewMode: 'shelf', bookSort: 'smart' },
      books: {
        [lawsPath]: {
          bookId: 'book-daily-laws',
          title: 'The Daily Laws',
          author: 'Robert Greene',
          sdPath: lawsPath,
          status: 'currently-reading',
          pageCount: 464,
          coverUrl: 'https://cdn.thestorygraph.com/cover-daily-laws',
          lastSyncedPercent: 92
        },
        '/__staged__/read-2026': {
          bookId: 'book-daily-stoic',
          title: 'The Daily Stoic',
          author: 'Ryan Holiday',
          status: 'read',
          staged: true,
          pageCount: 416,
          coverUrl: 'https://cdn.thestorygraph.com/cover-book-daily-stoic',
          lastSyncedFinishDate: '2026-04-10',
          lastSyncedPercent: 100
        },
        '/__staged__/read-2025': {
          bookId: 'book-mt-9',
          title: 'Mushoku Tensei Vol. 9',
          author: 'Rifujin na Magonote',
          status: 'read',
          staged: true,
          pageCount: 0,
          coverUrl: '',
          lastSyncedFinishDate: '2025-09-18',
          lastSyncedPercent: 100
        }
      }
    };
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapSeed24, null, 2), 'utf8'));
    await tabsEl.trigger('click', { target: allTab20 });
    await refreshBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 24: Refresh for v1.0.6 suite');

    // 24a. Reading Stats drawer & year switch
    const statsDetails24 = mockContainer.querySelector('#sg-stats-details');
    const statsBadge24 = mockContainer.querySelector('#sg-stats-badge');
    const statsBody24 = mockContainer.querySelector('#sg-stats-body');
    assert.ok(statsDetails24 && statsBadge24 && statsBody24, 'Case 24a: Expected Reading Stats drawer elements');
    assert.ok(statsBadge24.textContent.length > 0 && !statsBadge24.textContent.includes('No reading data yet'), 'Case 24a: Stats badge must summarize reading stats');
    assert.equal(statsBody24.querySelectorAll('.sg-stat-card').length, 4, 'Case 24a: Stats body must render 4 KPI cards');
    assert.equal(statsBody24.querySelectorAll('.sg-mbar-col').length, 12, 'Case 24a: Stats body must render 12 monthly activity bars');
    const statsAllBtn24 = statsBody24.querySelector('button[data-stats-year="all"]');
    assert.ok(statsAllBtn24, 'Case 24a: Expected All Time chip in Reading Stats');
    await statsBody24.trigger('click', { target: statsAllBtn24 });
    assert.equal(statsBody24.querySelector('.sg-stat-val')?.textContent, '2', 'Case 24a: Switching Reading Stats to All Time must count both Read books');

    // 24b. Read Bookcase Year Filter Chips
    const readSec24 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'read');
    assert.ok(readSec24, 'Case 24b: Expected Read section');
    const yr2025Btn24 = readSec24.querySelector('button[data-read-year="2025"]');
    assert.ok(yr2025Btn24, 'Case 24b: Expected 2025 year filter chip in Read Bookcase');
    await booksListEl.trigger('click', { target: yr2025Btn24 });
    const filteredSpines24 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'read').querySelectorAll('.sg-spine');
    assert.equal(filteredSpines24.length, 1, 'Case 24b: Filtering Read Bookcase by 2025 must show only 1 book');
    assert.equal(filteredSpines24[0].getAttribute('data-spine-key'), '/__staged__/read-2025');
    const yrAllBtn24 = booksListEl.querySelector('button[data-read-year="all"]');
    await booksListEl.trigger('click', { target: yrAllBtn24 });

    // 24c. New Sort Modes + Persistence
    const sortSel24 = mockContainer.querySelector('#sg-book-sort');
    assert.ok(sortSel24.querySelector('option[value="pages-desc"]'), 'Case 24c: Expected pages-desc sort option');
    sortSel24.value = 'pages-desc';
    await sortSel24.trigger('change', { target: sortSel24 });
    const readingSecCards24 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'reading').querySelectorAll('.sg-book');
    assert.equal(readingSecCards24[0].getAttribute('data-book-key'), lawsPath);
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      return raw && JSON.parse(raw.toString('utf8')).prefs?.bookSort === 'pages-desc';
    }, 'Case 24c: bookSort=pages-desc must persist to storygraph-map.json prefs');

    // 24d. Fill Missing Covers & Pages button only fetches the 1 incomplete book
    const fillMissingBtn24 = mockContainer.querySelector('#sg-fill-missing');
    assert.ok(fillMissingBtn24, 'Case 24d: Expected #sg-fill-missing button');
    assert.equal(fillMissingBtn24.textContent, 'Fill Missing (1)', 'Case 24d: Expected Fill Missing (1) for the 1 book missing cover/pages');
    fetchToSdCalls.length = 0;
    await fillMissingBtn24.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 24d: Fill Missing finished');
    await syncDismissBtn.trigger('click');
    assert.equal(fetchToSdCalls.length, 1, 'Case 24d: Fill Missing must fetch only the 1 incomplete book');
    assert.ok(fetchToSdCalls[0].url.includes('book-mt-9'), 'Case 24d: Fill Missing must target book-mt-9');
    assert.equal(fillMissingBtn24.textContent, 'Fill Missing (0)');
    assert.equal(fillMissingBtn24.disabled, true, 'Case 24d: Fill Missing (0) must disable once all books have covers & pages');

    // 24e. Manual Set Pages override persists and survives Pull Status
    uiSandbox.__SG_PROMPT = async () => '777';
    const lawsCard24 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const setPagesBtn24 = lawsCard24.querySelector('button[data-act="set-pages"]');
    assert.ok(setPagesBtn24, 'Case 24e: Expected Set Pages menu item');
    await booksListEl.trigger('click', { target: setPagesBtn24 });
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      return raw && JSON.parse(raw.toString('utf8')).books[lawsPath]?.pageCount === 777;
    }, 'Case 24e: Set Pages must persist 777 to storygraph-map.json');
    const lawsStageAfterSet24 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath).querySelector('.sg-cover-stage');
    assert.equal(lawsStageAfterSet24.getAttribute('data-pages'), '777', 'Case 24e: Updated page count must reflect on cover stage');
    const pullBtnLaws24 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath).querySelector('button[data-act="pull-status"]');
    await booksListEl.trigger('click', { target: pullBtnLaws24 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 24e: Pull Status after Set Pages');
    const mapAfterPull24 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterPull24.books[lawsPath].pageCount, 777, 'Case 24e: Pull Status must preserve manualPageCount override');
    assert.equal(mapAfterPull24.books[lawsPath].manualPageCount, true);

    // 24f. Header Settings Icon, Unified 4-Tab Pop-Up Modal & .sg-shelf-card class sync
    const settingsBtn24 = mockContainer.querySelector('#sg-settings-btn');
    const settingsModal24 = mockContainer.querySelector('#sg-settings-modal');
    const settingsClose24 = mockContainer.querySelector('#sg-settings-close');
    const settingsTabs24 = mockContainer.querySelector('#sg-settings-tabs');
    assert.ok(settingsBtn24 && settingsModal24 && settingsClose24 && settingsTabs24, 'Case 24f: Expected header Settings button and modal controls');
    assert.equal(settingsTabs24.querySelectorAll('button').length, 3, 'Case 24f: Expected 3 tabs inside Settings modal');
    assert.equal(settingsModal24.querySelector('#sg-stats-details'), null, 'Case 24f: Reading Stats must be transferred outside Settings modal');
    assert.equal(statsDetails24.classList.contains('sg-modal-pane'), false, 'Case 24f: Reading Stats must use standalone panel outside modal');
    assert.equal(settingsModal24.classList.contains('show'), false, 'Case 24f: Settings modal must start closed');

    await settingsBtn24.trigger('click');
    assert.equal(settingsModal24.classList.contains('show'), true, 'Case 24f: Clicking #sg-settings-btn must open modal');
    assert.equal(settingsModal24.getAttribute('aria-hidden'), 'false');
    assert.equal(settingsBtn24.getAttribute('aria-expanded'), 'true');

    const paneByTab = {
      account: mockContainer.querySelector('#sg-account-details'),
      tools: mockContainer.querySelector('#sg-tools-details'),
      sd: mockContainer.querySelector('#sg-sd-details')
    };
    const statsOpenBeforeModal24 = statsDetails24.open;
    for (const tabName of ['account', 'tools', 'sd']) {
      const tBtn = settingsTabs24.querySelectorAll('button').find((b) => b.getAttribute('data-settings-tab') === tabName);
      assert.ok(tBtn, `Case 24f: Expected ${tabName} tab button`);
      await settingsTabs24.trigger('click', { target: tBtn });
      assert.equal(tBtn.getAttribute('aria-selected'), 'true', `Case 24f: ${tabName} tab must have aria-selected=true`);
      for (const [k, paneEl] of Object.entries(paneByTab)) {
        assert.equal(paneEl.classList.contains('sg-pane-active'), k === tabName, `Case 24f: Pane ${k} active state mismatch on tab ${tabName}`);
        assert.equal(paneEl.open, k === tabName, `Case 24f: Pane ${k} .open sync mismatch on tab ${tabName}`);
      }
    }

    await settingsClose24.trigger('click');
    assert.equal(settingsModal24.classList.contains('show'), false, 'Case 24f: Clicking close button must close modal');
    assert.equal(settingsModal24.getAttribute('aria-hidden'), 'true');
    for (const paneEl of Object.values(paneByTab)) {
      assert.equal(paneEl.open, false, 'Case 24f: Closing modal must close inner panes');
    }
    assert.equal(statsDetails24.open, statsOpenBeforeModal24, 'Case 24f: Settings modal must not alter standalone Stats drawer open state');

    await settingsBtn24.trigger('click');
    assert.equal(settingsModal24.classList.contains('show'), true);
    await settingsModal24.trigger('click', { target: settingsModal24 });
    assert.equal(settingsModal24.classList.contains('show'), false, 'Case 24f: Clicking modal backdrop must close modal');

    const sdTabBtn24 = settingsTabs24.querySelectorAll('button').find((b) => b.getAttribute('data-settings-tab') === 'sd');
    await settingsTabs24.trigger('click', { target: sdTabBtn24 });
    assert.equal(settingsModal24.classList.contains('show'), true);
    const readDirBtn24 = sdBrowserEl.querySelectorAll('button').find(
      (b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === '/Read'
    );
    if (readDirBtn24) {
      await sdBrowserEl.trigger('click', { target: readDirBtn24 });
      await waitForLong(
        () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-sd-act') === 'add-book'),
        'Case 24f: Load SD /Read folder in modal'
      );
    }
    const addBookBtn24 = sdBrowserEl.querySelectorAll('button').find((b) => b.getAttribute('data-sd-act') === 'add-book');
    if (addBookBtn24) {
      await sdBrowserEl.trigger('click', { target: addBookBtn24 });
      assert.equal(settingsModal24.classList.contains('show'), false, 'Case 24f: Add & Link from SD Library must close modal');
      const closeLinker24 = booksListEl.querySelector('button[data-act="toggle-link"]');
      if (closeLinker24 && closeLinker24.getAttribute('data-key') === addBookBtn24.getAttribute('data-path')) {
        await booksListEl.trigger('click', { target: closeLinker24 });
      }
    } else {
      await settingsClose24.trigger('click');
    }

    // Verify .sg-shelf-card is present on normal shelf cards and toggles cleanly with history details
    const readingCard24 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'reading')?.querySelector('.sg-book');
    if (readingCard24) {
      assert.equal(readingCard24.classList.contains('sg-shelf-card'), true, 'Case 24f: Normal shelf card must have .sg-shelf-card');
      const histDet24 = readingCard24.querySelector('details.sg-history');
      if (histDet24) {
        histDet24.open = true;
        await histDet24.trigger('toggle');
        assert.equal(readingCard24.classList.contains('sg-shelf-card'), false, 'Case 24f: Opening history must remove .sg-shelf-card');
        histDet24.open = false;
        await histDet24.trigger('toggle');
        assert.equal(readingCard24.classList.contains('sg-shelf-card'), true, 'Case 24f: Closing history must restore .sg-shelf-card');
      }
    }

    // Case 25: v1.0.6+ Enhancements & Stability (Pace/ETA, Yearly Goal, Quick Link, SD Filter, Rate/Review, Backup/CSV/Prune, Stability guards)
    // 25a. Reading Pace & ETA rendered cleanly on active book meta/title
    const histMap25 = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    histMap25.books[lawsPath] = {
      sessions: [
        { sessionId: 's-pace-1', recordType: 'reading_session', date: '2026-11-24', startPercent: 20, endPercent: 50, durationSeconds: 3600, syncStatus: 'synced', syncedToJournal: true },
        { sessionId: 's-skip-prune', recordType: 'reading_session', date: '2026-11-24', startPercent: 50, endPercent: 50, durationSeconds: 4, syncStatus: 'skipped' }
      ]
    };
    virtualFiles.set('reading-history.json', Buffer.from(JSON.stringify(histMap25, null, 2), 'utf8'));
    await refreshBtn.trigger('click');
    const lawsCard25 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === lawsPath);
    const lawsMeta25 = lawsCard25.querySelector('.sg-book-meta');
    assert.ok(lawsMeta25 && lawsMeta25.textContent.includes('left'), `Case 25a: Expected reading ETA in book meta, got "${lawsMeta25 && lawsMeta25.textContent}"`);

    // 25b. Yearly Reading Goal inside Settings -> Stats
    const yr2026StatsChip25 = statsBody24.querySelector('button[data-stats-year="2026"]');
    assert.ok(yr2026StatsChip25, 'Case 25b: Expected 2026 year chip in Stats');
    await statsBody24.trigger('click', { target: yr2026StatsChip25 });
    uiSandbox.__SG_PROMPT = async () => '10';
    const goalBtn25 = statsBody24.querySelector('button[data-stats-goal]');
    assert.ok(goalBtn25, 'Case 25b: Expected Set Goal button in Stats');
    await statsBody24.trigger('click', { target: goalBtn25 });
    const goalBox25 = statsBody24.querySelector('.sg-goal-box');
    assert.ok(goalBox25 && goalBox25.textContent.includes('/ 10 books'), `Case 25b: Expected goal progress bar, got "${goalBox25 && goalBox25.textContent}"`);
    const goalBar25 = goalBox25.querySelector('.sg-goal-bar');
    assert.ok(goalBar25 && goalBar25.querySelector('.sg-goal-fill'), 'Case 25b: Expected .sg-goal-bar .sg-goal-fill element');
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      return raw && Object.values(JSON.parse(raw.toString('utf8')).prefs?.yearlyGoals || {}).includes(10);
    }, 'Case 25b: yearlyGoals must persist to storygraph-map.json');

    // 25c. One-click Quick Link on unlinked book matching verified Current Read
    const quickBookPath = '/Books/Sample Non-Fiction B - Author Beta.epub';
    const mapForQuick25 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    delete mapForQuick25.books[stoicPath];
    delete mapForQuick25.books[quickBookPath];
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapForQuick25, null, 2), 'utf8'));
    await verifyBtn.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 25c: Verify loads Current Reads');
    await syncDismissBtn.trigger('click');
    const prevEvents25 = virtualFiles.get('events.jsonl').toString('utf8');
    virtualFiles.set(
      'events.jsonl',
      Buffer.from(prevEvents25 + JSON.stringify({ e: 'reader.exit', ts: 1795400000, vars: { book: quickBookPath, percent: '18' } }) + '\n', 'utf8')
    );
    await refreshBtn.trigger('click');
    const quickCard25 = booksListEl.querySelectorAll('.sg-book').find((el) => el.getAttribute('data-book-key') === quickBookPath);
    const quickBtn25 = quickCard25 && quickCard25.querySelector('button[data-act="quick-link"]');
    assert.ok(quickBtn25 && quickBtn25.getAttribute('data-bookid') === 'book-daily-stoic', 'Case 25c: Unlinked match must offer Quick Link button');
    assert.ok(quickCard25.querySelector('button[data-act="toggle-link"]'), 'Case 25c: More menu must still keep Link Book fallback');
    await booksListEl.trigger('click', { target: quickBtn25 });
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      return raw && JSON.parse(raw.toString('utf8')).books[quickBookPath]?.bookId === 'book-daily-stoic';
    }, 'Case 25c: Quick Link must link book in 1 click');
    await syncDismissBtn.trigger('click');

    // 25d. SD Library Filter & Hide Linked toggle (0 extra /api/files calls)
    const openSdDirAndWait = async (targetPath, waitPred, waitMsg) => {
      const dirBtn = sdBrowserEl.querySelectorAll('button').find(
        (b) => b.getAttribute('data-sd-act') === 'open-dir' && b.getAttribute('data-path') === targetPath
      );
      assert.ok(dirBtn, `Case 25d: Expected SD dir button for ${targetPath}`);
      await sdBrowserEl.trigger('click', { target: dirBtn });
      await waitForLong(waitPred, waitMsg);
    };
    await openSdDirAndWait(
      '/',
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-path') === '/Books'),
      'Case 25d: Load SD root'
    );
    await openSdDirAndWait(
      '/Books',
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-path') === '/Books/Non-Fiction'),
      'Case 25d: Load /Books'
    );
    await openSdDirAndWait(
      '/Books/Non-Fiction',
      () => sdBrowserEl.querySelectorAll('button').some((b) => b.getAttribute('data-path') === '/Books/Non-Fiction/Author Alpha'),
      'Case 25d: Load /Books/Non-Fiction'
    );
    await openSdDirAndWait(
      '/Books/Non-Fiction/Author Alpha',
      () => sdBrowserEl.textContent.includes('Sample Non-Fiction A'),
      'Case 25d: Load /Books/Non-Fiction/Author Alpha'
    );
    assert.ok(sdBrowserEl.querySelectorAll('.sg-pill-done').length > 0, 'Case 25d: Expected Linked book before Hide linked');
    const sdFilterInp25 = mockContainer.querySelector('#sg-sd-filter');
    const sdHideChk25 = mockContainer.querySelector('#sg-sd-hide-linked');
    assert.ok(sdFilterInp25 && sdHideChk25, 'Case 25d: Expected SD filter & hide-linked controls');
    const sdCallsBeforeFilter = sdApiCalls;
    sdFilterInp25.value = 'Alpha';
    await sdFilterInp25.trigger('input', { target: sdFilterInp25 });
    assert.equal(sdApiCalls, sdCallsBeforeFilter, 'Case 25d: Filtering SD browser must make 0 extra /api/files calls');
    assert.ok(sdBrowserEl.textContent.includes('Sample Non-Fiction A'));
    sdFilterInp25.value = 'NoSuchBook999';
    await sdFilterInp25.trigger('input', { target: sdFilterInp25 });
    assert.ok(sdBrowserEl.textContent.includes('No items match current filter'));
    sdFilterInp25.value = '';
    await sdFilterInp25.trigger('input', { target: sdFilterInp25 });
    sdHideChk25.checked = true;
    await sdHideChk25.trigger('change', { target: sdHideChk25 });
    assert.equal(sdApiCalls, sdCallsBeforeFilter, 'Case 25d: Hide linked must make 0 extra /api/files calls');
    assert.equal(sdBrowserEl.querySelectorAll('.sg-pill-done').length, 0, 'Case 25d: Hide linked must hide Linked entries');
    sdHideChk25.checked = false;
    await sdHideChk25.trigger('change', { target: sdHideChk25 });

    // 25e. Quick Rate / Review link on finished Read books
    const readCard25 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'read')?.querySelector('.sg-book');
    assert.ok(readCard25 && readCard25.textContent.includes('Rate / Review'), 'Case 25e: Read book must expose Rate / Review link');

    // 25f. Storage health meter, Cookie-free Backup/Restore, CSV Export & Prune Skipped
    const storageHealth25 = mockContainer.querySelector('#sg-storage-health');
    const backupSdBtn25 = mockContainer.querySelector('#sg-backup-sd');
    const exportCsvBtn25 = mockContainer.querySelector('#sg-export-csv');
    const pruneBtn25 = mockContainer.querySelector('#sg-prune-skipped');
    const backupFileInp25 = mockContainer.querySelector('#sg-backup-file');
    assert.ok(storageHealth25 && backupSdBtn25 && exportCsvBtn25 && pruneBtn25 && backupFileInp25, 'Case 25f: Expected Tools backup/health controls');
    assert.ok(storageHealth25.textContent.includes('Map ') && storageHealth25.textContent.includes('/ 256 KB'), `Case 25f: Unexpected storage meter "${storageHealth25.textContent}"`);
    assert.equal(pruneBtn25.textContent, 'Prune Skipped (1)');
    assert.equal(pruneBtn25.disabled, false);

    uiSandbox.__SG_LAST_DOWNLOAD = null;
    await backupSdBtn25.trigger('click');
    assert.ok(uiSandbox.__SG_LAST_DOWNLOAD && uiSandbox.__SG_LAST_DOWNLOAD.filename.includes('storygraph-sync-backup-'), 'Case 25f: Backup SD must generate download');
    assert.ok(!uiSandbox.__SG_LAST_DOWNLOAD.text.includes('_storygraph_session'), 'Case 25f: Backup must NEVER include cookies');
    const savedBackupText25 = uiSandbox.__SG_LAST_DOWNLOAD.text;

    uiSandbox.__SG_LAST_DOWNLOAD = null;
    await exportCsvBtn25.trigger('click');
    assert.ok(uiSandbox.__SG_LAST_DOWNLOAD && uiSandbox.__SG_LAST_DOWNLOAD.filename.endsWith('.csv'), 'Case 25f: Export CSV must generate CSV');
    assert.ok(uiSandbox.__SG_LAST_DOWNLOAD.text.includes('date,title,author,status,duration_min'));

    await pruneBtn25.trigger('click');
    await waitForLong(() => pruneBtn25.textContent === 'Prune Skipped (0)' && pruneBtn25.disabled === true, 'Case 25f: Prune Skipped must clear skipped session');

    await backupFileInp25.trigger('change', {
      target: { files: [{ text: async () => savedBackupText25 }] }
    });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && pruneBtn25.textContent === 'Prune Skipped (1)', 'Case 25f: Restore backup must bring back snapshot cleanly');

    // 25g. Stability S2: Corrupt reading-history.json pauses auto-drain and warns user
    virtualFiles.set('reading-history.json', Buffer.from('{CORRUPT_JSON', 'utf8'));
    virtualFiles.set('events.jsonl', Buffer.from(JSON.stringify({ e: 'reader.exit', ts: 1795400100, vars: { book: '/Books/KeepMe.epub', percent: '12' } }) + '\n', 'utf8'));
    await refreshBtn.trigger('click');
    assert.ok(bannerEl.className.includes('sg-err') && bannerEl.textContent.includes('reading-history.json'), `Case 25g: Expected corrupt history error banner, got "${bannerEl.textContent}"`);
    assert.ok(virtualFiles.get('events.jsonl').toString('utf8').includes('KeepMe.epub'), 'Case 25g: Corrupt history must NOT drain events.jsonl');

    // Case 26: Milestone 2 & 3 (Stats v2, Yearly History Archive, Fetch To-Read + Quick Link All, Finish & Rate prompt)
    // Restore clean history (2025 + 2026 sessions with endedAt timestamps) and clear leftover KeepMe event
    const hist26 = {
      version: 2,
      books: {
        [lawsPath]: {
          sessions: [
            { sessionId: 's-2025-old', recordType: 'reading_session', date: '2025-06-15', endTime: Math.floor(new Date('2025-06-15T10:00:00').getTime() / 1000), startPercent: 0, endPercent: 20, durationSeconds: 1800, syncStatus: 'synced', syncedToJournal: true },
            { sessionId: 's-2026-new', recordType: 'reading_session', date: '2026-11-24', endTime: Math.floor(new Date('2026-11-24T20:15:00').getTime() / 1000), startPercent: 20, endPercent: 50, durationSeconds: 3600, syncStatus: 'synced', syncedToJournal: true }
          ]
        }
      }
    };
    virtualFiles.set('reading-history.json', Buffer.from(JSON.stringify(hist26, null, 2), 'utf8'));
    virtualFiles.set('events.jsonl', Buffer.from('', 'utf8'));
    await refreshBtn.trigger('click');

    // 26a. Stats v2: Compact GitHub-style heatmap (day/month labels), time-of-day bar & weighted pp/hr
    const allChip26 = statsBody24.querySelector('button[data-stats-year="all"]');
    if (allChip26) await statsBody24.trigger('click', { target: allChip26 });
    assert.ok(statsBody24.querySelectorAll('.sg-hm-cell').length >= 365, 'Case 26a: Expected full-year GitHub-style heatmap cells');
    assert.ok(statsBody24.querySelector('.sg-hm-months') && statsBody24.querySelector('.sg-hm-days')?.textContent.includes('Mon') && statsBody24.querySelector('.sg-hm-days')?.textContent.includes('Fri'), 'Case 26a: Expected month and weekday labels on heatmap');
    assert.ok(statsBody24.querySelector('.sg-hm-legend')?.textContent.includes('Less') && statsBody24.querySelector('.sg-hm-legend')?.textContent.includes('More'), 'Case 26a: Expected Less..More legend on heatmap');
    assert.ok(statsBody24.querySelector('.sg-tod-bar'), 'Case 26a: Expected time-of-day distribution bar');
    assert.ok(statsBody24.textContent.includes('pp/hr'), `Case 26a: Expected pp/hr metric in Stats, got "${statsBody24.textContent}"`);

    // 26b. Yearly History Archive -> reading-history-2025.json + lazy load in Stats
    const archiveBtn26 = mockContainer.querySelector('#sg-archive-years');
    assert.ok(archiveBtn26 && archiveBtn26.textContent === 'Archive Old Years (1)' && archiveBtn26.disabled === false, `Case 26b: Expected Archive Old Years (1), got "${archiveBtn26 && archiveBtn26.textContent}"`);
    await archiveBtn26.trigger('click');
    await waitForLong(() => virtualFiles.has('reading-history-2025.json') && archiveBtn26.disabled === true, 'Case 26b: Archive must write reading-history-2025.json and reset count');
    const archived2025 = JSON.parse(virtualFiles.get('reading-history-2025.json').toString('utf8'));
    assert.equal(archived2025.books[lawsPath].sessions.length, 1);
    const activeAfterArch26 = JSON.parse(virtualFiles.get('reading-history.json').toString('utf8'));
    assert.equal(activeAfterArch26.books[lawsPath].sessions.length, 1);
    const yr2025Chip26 = statsBody24.querySelector('button[data-stats-year="2025"]');
    assert.ok(yr2025Chip26, 'Case 26b: Archived year 2025 must remain selectable in Stats');
    await statsBody24.trigger('click', { target: yr2025Chip26 });
    await waitForLong(() => statsBody24.textContent.includes('30m') || statsBody24.textContent.includes('93'), 'Case 26b: Selecting archived year must lazy-load reading-history-2025.json');

    // 26c. Fetch To-Read shelf + Batch Quick Link All (2)
    const trPath1 = '/Books/The Silent Patient - Alex Michaelides.epub';
    const trPath2 = '/Books/Project Hail Mary - Andy Weir.epub';
    virtualFiles.set('events.jsonl', Buffer.from(
      JSON.stringify({ e: 'reader.exit', ts: 1795400200, vars: { book: trPath1, percent: '5' } }) + '\n' +
      JSON.stringify({ e: 'reader.exit', ts: 1795400300, vars: { book: trPath2, percent: '8' } }) + '\n',
      'utf8'
    ));
    await refreshBtn.trigger('click');
    const fetchToReadBtn26 = mockContainer.querySelector('#sg-fetch-toread');
    assert.ok(fetchToReadBtn26, 'Case 26c: Expected #sg-fetch-toread button');
    await fetchToReadBtn26.trigger('click');
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && Boolean(booksListEl.querySelector('button[data-quick-all="1"]')), 'Case 26c: Fetch To-Read must surface Quick Link All (2) banner');
    const quickAllBtn26 = booksListEl.querySelector('button[data-quick-all="1"]');
    assert.ok(quickAllBtn26.textContent.includes('Quick Link All (2)'), `Case 26c: Expected Quick Link All (2), got "${quickAllBtn26.textContent}"`);
    await booksListEl.trigger('click', { target: quickAllBtn26 });
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      if (!raw) return false;
      const m = JSON.parse(raw.toString('utf8')).books || {};
      return m[trPath1]?.bookId === 'book-toread-1' && m[trPath2]?.bookId === 'book-toread-2';
    }, 'Case 26c: Quick Link All must link both matched To-Read EPUBs');
    await syncDismissBtn.trigger('click');

    // 26d. Finish & Rate ↗ prompt inside sync progress banner after marking a book Read
    const mapBeforeRate26 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    mapBeforeRate26.books[lawsPath].status = 'currently-reading';
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapBeforeRate26, null, 2), 'utf8'));
    await refreshBtn.trigger('click');
    const lawsMarkRead26 = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-read' && b.getAttribute('data-key') === lawsPath);
    assert.ok(lawsMarkRead26, 'Case 26d: Expected Mark Read button on currently-reading book');
    await booksListEl.trigger('click', { target: lawsMarkRead26 });
    const rateRow26 = mockContainer.querySelector('#sg-sync-rate-row');
    const rateLink26 = mockContainer.querySelector('#sg-sync-rate-link');
    await waitForLong(() => rateRow26 && rateRow26.classList.contains('show'), 'Case 26d: Finishing a book must reveal #sg-sync-rate-row');
    assert.ok(rateLink26 && rateLink26.getAttribute('href').includes('/books/book-daily-laws'), `Case 26d: Expected StoryGraph book URL on Rate link, got "${rateLink26 && rateLink26.getAttribute('href')}"`);
    await syncDismissBtn.trigger('click');

    // 26g. Read Bookcase & Section menu elevation (no stacking-context trap hiding '...' dropdown)
    assert.ok(!builtCoreSource.includes('.sg-case-shelf{display:flex;flex-direction:column;width:100%;box-sizing:border-box;background:linear-gradient(180deg,var(--case-back) 0%,var(--case-wall) 100%);border:2px solid var(--case-trim);border-bottom:none;box-shadow:inset 0 6px 14px -6px rgba(0,0,0,0.14);position:relative;contain:layout'), 'Case 26g: .sg-case-shelf must not isolate stacking context with contain:layout');
    assert.ok(builtCoreSource.includes('.sg-spine-open.sg-menu-open') && builtCoreSource.includes('.sg-case-shelf.sg-shelf-menu-open'), 'Case 26g: Built CSS must elevate open shelf and spine dropdowns above lower rows');
    await tabsEl.trigger('click', { target: getTab('all') });
    const readSec26g = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'read');
    assert.ok(readSec26g, 'Case 26g: Expected Read section');
    readSec26g.open = true;
    await readSec26g.trigger('toggle');
    const spineBtn26g = readSec26g.querySelector('button.sg-spine');
    assert.ok(spineBtn26g, 'Case 26g: Expected spine in Read Bookcase');
    await booksListEl.trigger('click', { target: spineBtn26g });
    const pulledCard26g = booksListEl.querySelector('.sg-book.sg-spine-open');
    const pulledMenu26g = pulledCard26g && pulledCard26g.querySelector('details.sg-menu');
    const pulledShelf26g = pulledCard26g && pulledCard26g.closest('.sg-case-shelf');
    const liveReadSec26g = pulledCard26g && pulledCard26g.closest('details.sg-section');
    assert.ok(pulledCard26g && pulledMenu26g && pulledShelf26g && liveReadSec26g, 'Case 26g: Expected pulled-out Read Bookcase card with menu, shelf & section');
    pulledMenu26g.open = true;
    await pulledMenu26g.trigger('toggle');
    assert.equal(pulledCard26g.classList.contains('sg-menu-open'), true, 'Case 26g: Opening pulled card menu must add .sg-menu-open');
    assert.equal(pulledShelf26g.classList.contains('sg-shelf-menu-open'), true, 'Case 26g: Opening pulled card menu must elevate .sg-case-shelf');
    assert.equal(liveReadSec26g.classList.contains('sg-section-menu-open'), true, 'Case 26g: Opening menu must elevate parent section');
    pulledMenu26g.open = false;
    await pulledMenu26g.trigger('toggle');
    assert.equal(pulledShelf26g.classList.contains('sg-shelf-menu-open'), false, 'Case 26g: Closing menu must clear .sg-shelf-menu-open');
    assert.equal(liveReadSec26g.classList.contains('sg-section-menu-open'), false, 'Case 26g: Closing menu must clear .sg-section-menu-open');

    // 26e. To Be Read shelf section, filter tab, and Move to To Be Read status action
    const toReadSec26 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'to-read');
    assert.ok(toReadSec26 && toReadSec26.open, 'Case 26e: Expected open To Be Read section after Quick Link All');
    assert.equal(toReadSec26.querySelectorAll('.sg-book').length, 2, 'Case 26e: Expected 2 books inside To Be Read section');
    const tbrTab26 = getTab('to-read');
    assert.ok(tbrTab26 && tbrTab26.textContent.includes('To Be Read (2)'), `Case 26e: Expected To Be Read (2) filter tab, got "${tbrTab26 && tbrTab26.textContent}"`);
    await tabsEl.trigger('click', { target: tbrTab26 });
    const tbrCards26 = booksListEl.querySelectorAll('.sg-book');
    assert.equal(tbrCards26.length, 2, 'Case 26e: Clicking To Be Read tab must filter to TBR books only');
    assert.ok(tbrCards26[0].querySelector('button[data-act="resume-reading"]')?.textContent === 'Start Reading', 'Case 26e: TBR book menu must offer Start Reading');

    // Move an active currently-reading book back to To Be Read via menu action
    await tabsEl.trigger('click', { target: getTab('all') });
    const stoicTbrBtn26 = booksListEl.querySelectorAll('button').find((b) => b.getAttribute('data-act') === 'mark-to-read' && b.getAttribute('data-key') === quickBookPath);
    if (stoicTbrBtn26) {
      confirmResult = true;
      await booksListEl.trigger('click', { target: stoicTbrBtn26 });
      await waitForLong(() => !wrapEl.classList.contains('sg-busy') && !verifyBtn.disabled, 'Case 26e: Move book to To Be Read');
      const toReadSecAfter26 = booksListEl.querySelectorAll('details.sg-section').find((el) => el.getAttribute('data-section') === 'to-read');
      assert.ok(toReadSecAfter26 && toReadSecAfter26.querySelectorAll('.sg-book').some((el) => el.getAttribute('data-book-key') === quickBookPath), 'Case 26e: Book moved to To Be Read must appear in To Be Read section');
      await syncDismissBtn.trigger('click');
    }

    // 26f. Sync StoryGraph Reading Goals (Books, Pages, Hours) into Reading Stats
    const syncGoalsBtn26 = statsBody24.querySelector('button[data-stats-sync-goals]');
    assert.ok(syncGoalsBtn26, 'Case 26f: Expected Sync Goals button in Reading Stats');
    await statsBody24.trigger('click', { target: syncGoalsBtn26 });
    await waitForLong(() => !wrapEl.classList.contains('sg-busy') && statsBody24.textContent.includes('6,478 / 10,000 pages'), 'Case 26f: Sync Goals must render StoryGraph Pages & Books goals in Stats');
    assert.ok(statsBody24.textContent.includes('12 / 24 books (50%)'), `Case 26f: Expected Books goal in Stats, got "${statsBody24.textContent}"`);
    assert.ok(statsBadge24.textContent.includes('65% goal'), `Case 26f: Expected active goal % in collapsed Stats badge, got "${statsBadge24.textContent}"`);
    assert.ok(statsBody24.textContent.includes('Edit on StoryGraph'), 'Case 26f: Expected Edit on StoryGraph profile link');
    const goalBox26 = statsBody24.querySelector('.sg-goal-box');
    const goalBar26 = goalBox26 && goalBox26.querySelector('.sg-goal-bar');
    assert.ok(goalBar26 && goalBar26.querySelector('.sg-goal-fill'), 'Case 26f: Expected .sg-goal-bar .sg-goal-fill element');
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      if (!raw) return false;
      const p = JSON.parse(raw.toString('utf8')).prefs || {};
      return p.storygraphGoals && p.storygraphGoals['2026']?.pages?.target === 10000 && p.storygraphGoals['2026']?.books?.target === 24;
    }, 'Case 26f: StoryGraph Reading Goals must persist to storygraph-map.json prefs');
    await syncDismissBtn.trigger('click');

    // Case 27: Standalone Highlights & Quotes Browser (lazy load, search, book filter, and Post to StoryGraph)
    const quotesDetails27 = mockContainer.querySelector('#sg-quotes-details');
    const quotesBadge27 = mockContainer.querySelector('#sg-quotes-badge');
    const quotesList27 = mockContainer.querySelector('#sg-quotes-list');
    const quotesSearch27 = mockContainer.querySelector('#sg-quotes-search');
    const quotesBook27 = mockContainer.querySelector('#sg-quotes-book');
    const quotesExport27 = mockContainer.querySelector('#sg-quotes-export');
    assert.ok(quotesDetails27 && quotesBadge27 && quotesList27 && quotesSearch27 && quotesBook27 && quotesExport27, 'Case 27: Quotes Browser shell elements must exist');
    quotesDetails27.open = true;
    await quotesDetails27.trigger('toggle');
    await waitForLong(
      () => quotesList27.textContent.includes('First real highlight') && quotesList27.textContent.includes('Focus on what you control.'),
      'Case 27: Expanding Highlights & Quotes must lazy-load both books from /My Clippings.txt'
    );
    assert.ok(quotesBadge27.textContent.includes('2 highlights · 2 books'), `Case 27: Expected badge count, got "${quotesBadge27.textContent}"`);
    assert.equal(quotesExport27.disabled, false, 'Case 27: Export (.md) button must enable once highlights load');

    quotesSearch27.value = 'Focus on what you control';
    await quotesSearch27.trigger('input', { target: quotesSearch27 });
    assert.ok(
      quotesList27.textContent.includes('Focus on what you control.') && !quotesList27.textContent.includes('First real highlight'),
      'Case 27: Search input must filter highlights live'
    );
    quotesSearch27.value = '';
    await quotesSearch27.trigger('input', { target: quotesSearch27 });

    quotesBook27.value = 'sample non fiction a';
    await quotesBook27.trigger('change', { target: quotesBook27 });
    assert.ok(
      quotesList27.textContent.includes('First real highlight') && !quotesList27.textContent.includes('Focus on what you control.'),
      'Case 27: Book dropdown must filter highlights to the selected book'
    );

    const postBtn27 = quotesList27.querySelector('button[data-quotes-act="post"]');
    assert.ok(postBtn27, 'Case 27: Linked book highlight must expose Post button inside Quotes Browser');
    confirmResult = true;
    const postCountBefore27 = sgState.posts.length;
    await quotesList27.trigger('click', { target: postBtn27 });
    await waitForLong(
      () =>
        !wrapEl.classList.contains('sg-busy') &&
        sgState.posts.length > postCountBefore27 &&
        quotesList27.querySelector('button[data-quotes-act="post"]')?.textContent.includes('Posted'),
      'Case 27: Posting highlight from Quotes Browser must submit to StoryGraph and mark Posted ✓'
    );
    await syncDismissBtn.trigger('click');

    // Case 28: Personal Records & Day-of-Week Breakdown rendered inside Reading Stats
    const dowGrid28 = statsBody24.querySelector('.sg-dow-grid');
    assert.ok(dowGrid28 && dowGrid28.querySelectorAll('.sg-dow-col').length === 7, 'Case 28: Expected 7 Mon-Sun columns in .sg-dow-grid');
    assert.ok(dowGrid28.textContent.includes('Mon') && dowGrid28.textContent.includes('Sun'), 'Case 28: Expected Mon-Sun labels in Day-of-Week chart');
    const recordsBox28 = statsBody24.querySelector('.sg-records-box');
    assert.ok(recordsBox28 && recordsBox28.querySelectorAll('.sg-rec-card').length >= 2, 'Case 28: Expected Personal Records cards inside #sg-stats-body');

    // Case 29: Bookshelf & Bar Theme Switcher updates DOM attributes & persists to SD prefs
    const shelfThemeSel29 = mockContainer.querySelector('#sg-shelf-theme');
    const barThemeSel29 = mockContainer.querySelector('#sg-bar-theme');
    const syncProgEl29 = mockContainer.querySelector('#sg-sync-progress');
    assert.ok(shelfThemeSel29 && barThemeSel29 && syncProgEl29, 'Case 29: Theme selectors must exist');
    shelfThemeSel29.value = 'walnut';
    await shelfThemeSel29.trigger('change', { target: shelfThemeSel29 });
    barThemeSel29.value = 'ocean';
    await barThemeSel29.trigger('change', { target: barThemeSel29 });
    assert.equal(wrapEl.getAttribute('data-shelf-theme'), 'walnut');
    assert.equal(wrapEl.getAttribute('data-bar-theme'), 'ocean');
    assert.equal(syncProgEl29.getAttribute('data-bar-theme'), 'ocean');
    await waitForLong(() => {
      const raw = virtualFiles.get('storygraph-map.json');
      if (!raw) return false;
      const p = JSON.parse(raw.toString('utf8')).prefs || {};
      return p.shelfTheme === 'walnut' && p.barTheme === 'ocean';
    }, 'Case 29: shelfTheme & barTheme must persist to storygraph-map.json prefs');

    // Case 30: Journal "No date" + cumulative delta cleanup (Rule 4 & Rule 5), removeBookAction, edition switch re-queue, and To-Read URL preference
    const spHtml =
      '<html><body><span class="journal-entry-panes">' +
      '<div class="mb-3"><p>Random undated text <a href="/journal_entries/je-bad/edit">Edit</a></p><span>note</span></div>' +
      '<div class="mb-3"><p>8 December 2026 <a href="/journal_entries/sp-start/edit">Edit</a></p><span>Started reading</span></div>' +
      '<div class="mb-3"><p>8 December 2026 <a href="/journal_entries/sp-1/edit">Edit</a></p><div>1%</div><p>3 pages read (3 pages out of 325)</p><div class="trix-content">s1</div></div>' +
      '<div class="mb-3"><p>8 December 2026 <a href="/journal_entries/sp-2/edit">Edit</a></p><div>1%</div><p>3 pages read (3 pages out of 325)</p><div class="trix-content">s2</div></div>' +
      '<div class="mb-3"><p>8 December 2026 <a href="/journal_entries/sp-3/edit">Edit</a></p><div>10%</div><p>33 pages read (33 pages out of 325)</p><div class="trix-content">s3</div></div>' +
      '<div class="mb-3"><p>9 December 2026 <a href="/journal_entries/sp-4/edit">Edit</a></p><div>21%</div><p>68 pages read (68 pages out of 325)</p><div class="trix-content">s4</div></div>' +
      '<div class="mb-3"><p>9 December 2026 <a href="/journal_entries/sp-5/edit">Edit</a></p><div>24%</div><p>78 pages read (78 pages out of 325)</p><div class="trix-content">s5</div></div>' +
      '<div class="mb-3"><p>9 December 2026 <a href="/journal_entries/sp-6/edit">Edit</a></p><div>29%</div><p>94 pages read (94 pages out of 325)</p><div class="trix-content">s6</div></div>' +
      '<div class="mb-3"><p>10 December 2026 <a href="/journal_entries/sp-7/edit">Edit</a></p><div>44%</div><p>143 pages read (143 pages out of 325)</p><div class="trix-content">s7</div></div>' +
      '<div class="mb-3"><p>10 December 2026 <a href="/journal_entries/sp-8/edit">Edit</a></p><div>53%</div><p>172 pages read (172 pages out of 325)</p><div class="trix-content">s8</div></div>' +
      '<div class="mb-3"><p>11 December 2026 <a href="/journal_entries/sp-fin/edit">Edit</a></p><span>Finished</span><p>0 pages read (325 pages out of 325)</p></div>' +
      '<div class="mb-3"><p>11 December 2026 <a href="/journal_entries/sp-9/edit">Edit</a></p><div>100%</div><p>325 pages read (325 pages out of 325)</p><div class="trix-content">s9</div></div>' +
      '<div class="mb-3"><p>No date <a href="/journal_entries/sp-nd-s/edit">Edit</a></p><span>Started reading</span></div>' +
      Array.from({ length: 9 }, (_, i) =>
        `<div class="mb-3"><p>No date <a href="/journal_entries/sp-nd-f${i}/edit">Edit</a></p><span>Finished</span><p>325 pages read (325 pages out of 325)</p></div>`
      ).join('') +
      '</span></body></html>';
    const spParsed = sg.parseStoryGraphJournalPage(spHtml);
    assert.equal(spParsed.entries.length, 21, 'Case 30: Should parse all 21 dated + No date entries and skip undated noise');
    const ndEntries30 = spParsed.entries.filter((e) => e.noDate);
    assert.equal(ndEntries30.length, 10);
    assert.equal(ndEntries30[0].date, null);
    assert.equal(ndEntries30[0].statusKind, 'started');
    assert.equal(ndEntries30[1].statusKind, 'finished');

    const spPlan = sg.planJournalCleanup(spParsed.entries);
    assert.deepEqual(
      Array.from(spPlan.deletes, (d) => d.entryId),
      ['sp-nd-s', ...Array.from({ length: 9 }, (_, i) => `sp-nd-f${i}`)],
      'Case 30: Rule 4 must delete all 10 No date status entries while keeping dated ones'
    );
    assert.equal(spPlan.updates.length, 8, 'Case 30: Rule 5 must repair all 8 cumulative progress entries');
    assert.deepEqual(
      Array.from(spPlan.updates, (u) => [u.entryId, u.pagesRead, u.note]),
      [
        ['sp-2', 0, 's2'],
        ['sp-3', 30, 's3'],
        ['sp-4', 35, 's4'],
        ['sp-5', 10, 's5'],
        ['sp-6', 16, 's6'],
        ['sp-7', 49, 's7'],
        ['sp-8', 29, 's8'],
        ['sp-9', 153, 's9']
      ]
    );
    const repairedTotal30 = 3 + spPlan.updates.reduce((acc, u) => acc + u.pagesRead, 0);
    assert.equal(repairedTotal30, 325, 'Case 30: Repaired deltas must sum exactly to 325 pages');

    // Rule 5 must not alter already-incremental entries or cross a reread boundary (pages < prevPages)
    const normalAndRereadPlan = sg.planJournalCleanup([
      { entryId: 'r1', date: '2026-10-01', isStatus: false, percent: 10, pages: 30, pagesDelta: 30, totalPages: 300, note: '' },
      { entryId: 'r2', date: '2026-10-02', isStatus: false, percent: 20, pages: 60, pagesDelta: 30, totalPages: 300, note: '' },
      { entryId: 'r3', date: '2026-11-01', isStatus: false, percent: 5, pages: 15, pagesDelta: 15, totalPages: 300, note: '' }
    ]);
    assert.equal(normalAndRereadPlan.updates.length, 0);

    // parseStoryGraphBookPage removeBookAction extraction (form + link)
    const rmFormInfo = sg.parseStoryGraphBookPage(
      '<html><body><span class="read-status-label">Read</span>' +
        '<form action="/remove-book?book_id=old-1" method="post"><input type="hidden" name="_method" value="delete"><input type="hidden" name="src" value="book"><button>Remove book</button></form>' +
        '</body></html>',
      'old-1'
    );
    assert.deepEqual(JSON.parse(JSON.stringify(rmFormInfo.removeBookAction)), {
      url: 'https://app.thestorygraph.com/remove-book?book_id=old-1',
      method: 'delete',
      fields: [['src', 'book']]
    });
    const rmLinkInfo = sg.parseStoryGraphBookPage(
      '<html><body><span class="read-status-label">Read</span>' +
        '<a href="/update-status.js?book_id=old-2&status=none" data-turbo-method="post">Remove Book</a>' +
        '</body></html>',
      'old-2'
    );
    assert.deepEqual(JSON.parse(JSON.stringify(rmLinkInfo.removeBookAction)), {
      url: 'https://app.thestorygraph.com/update-status.js?book_id=old-2&status=none',
      method: 'post',
      fields: []
    });

    // requeueHistoryForEditionSwitch resets synced while preserving skipped
    const reqHist = {
      version: 3,
      books: {
        '/Books/Switch.epub': {
          sessions: [
            { sessionId: 'a', syncStatus: 'synced', syncedToJournal: true, journalEntryId: 'je-a', prePostRemoteIds: ['x'], candidateJournalEntryIds: ['y'] },
            { sessionId: 'b', syncStatus: 'skipped', syncedToJournal: false, journalEntryId: null }
          ]
        }
      }
    };
    const reqCnt = sg.requeueHistoryForEditionSwitch(reqHist, { sdPath: '/Books/Switch.epub', mapping: { sdPath: '/Books/Switch.epub' } });
    assert.equal(reqCnt, 1);
    assert.equal(reqHist.books['/Books/Switch.epub'].sessions[0].syncStatus, 'pending');
    assert.equal(reqHist.books['/Books/Switch.epub'].sessions[0].syncedToJournal, false);
    assert.equal(reqHist.books['/Books/Switch.epub'].sessions[0].journalEntryId, null);
    assert.equal(reqHist.books['/Books/Switch.epub'].sessions[1].syncStatus, 'skipped');

    // parseStoryGraphHomepage prefers /to-read/<user> over bare /to-read
    const hpBareFirst = sg.parseStoryGraphHomepage(
      '<html><a href="/to-read">To-Read</a><a href="/profile/reader1">Profile</a><a href="/to-read/reader1">My TBR</a></html>'
    );
    assert.equal(hpBareFirst.toReadUrl, 'https://app.thestorygraph.com/to-read/reader1');
    assert.equal(hpBareFirst.profileUrl, 'https://app.thestorygraph.com/profile/reader1');

    // Case 31: Feature 5 — Shareable Monthly / Yearly Wrap-Up Card (.png) + CORS tainted-canvas fallback
    const unitWrapRows31 = [
      ...Array.from({ length: 10 }, (_, idx) => ({
        sdPath: `/Read/Finished-${idx + 1}.epub`,
        title: `Finished Book ${idx + 1}`,
        author: `Author ${idx + 1}`,
        pageCount: 250 + idx * 10,
        lastDate: idx < 3 ? `2026-11-${String(10 + idx).padStart(2, '0')}` : `2026-08-${String(10 + idx).padStart(2, '0')}`,
        mapping: {
          bookId: `wu-${idx + 1}`,
          status: 'read',
          coverUrl: idx === 0 ? 'https://cdn.thestorygraph.com/cover-wu-1' : '',
          lastSyncedFinishDate: idx < 3 ? `2026-11-${String(10 + idx).padStart(2, '0')}` : `2026-08-${String(10 + idx).padStart(2, '0')}`
        }
      })),
      {
        sdPath: '/Books/Active-Nov.epub',
        title: 'Active Nov Book',
        author: 'Author Active',
        pageCount: 400,
        devicePercent: 50,
        mapping: { bookId: 'wu-act', status: 'currently-reading' }
      }
    ];
    const nightTs31 = (iso) => Math.floor(new Date(`${iso}T22:30:00`).getTime() / 1000);
    const unitWrapHist31 = {
      version: 3,
      books: {
        '/Read/Finished-1.epub': {
          sessions: [
            { sessionId: 'wu-s1', recordType: 'reading_session', date: '2026-11-10', endTime: nightTs31('2026-11-10'), startPercent: 0, endPercent: 50, durationSeconds: 2400 },
            { sessionId: 'wu-s2', recordType: 'reading_session', date: '2026-11-12', endTime: nightTs31('2026-11-12'), startPercent: 50, endPercent: 100, durationSeconds: 3600 }
          ]
        },
        '/Books/Active-Nov.epub': {
          sessions: [
            { sessionId: 'wu-a1', recordType: 'reading_session', date: '2026-11-11', endTime: nightTs31('2026-11-11'), startPercent: 0, endPercent: 50, durationSeconds: 1800 }
          ]
        }
      }
    };
    const unitStatsYear31 = sg.computeReadingStats(unitWrapRows31, unitWrapHist31, { year: '2026', todayIso: '2026-12-12' });
    const yearCard31 = sg.buildWrapUpCardData(unitStatsYear31, unitWrapRows31, unitWrapHist31, {
      scope: 'year',
      barTheme: 'ocean',
      yearlyGoals: { 2026: 20 },
      formatDuration: sg.formatDuration,
      todayIso: '2026-12-12'
    });
    assert.equal(yearCard31.periodKey, '2026');
    assert.equal(yearCard31.periodTitle, '2026 Reading Wrap-Up');
    assert.equal(yearCard31.booksFinished, 10);
    assert.equal(yearCard31.totalFinishedBooks, 10);
    assert.equal(yearCard31.books.length, 10, 'Case 31: Wrap-up card must include all finished books by default');
    assert.equal(yearCard31.extraBooksCount, 0);
    assert.equal(yearCard31.barTheme, 'ocean');
    assert.ok(yearCard31.goalBar && yearCard31.goalBar.pct === 50, 'Case 31: Expected 10/20 = 50% yearly goal bar');
    assert.ok(yearCard31.books[0].spineStyle && yearCard31.books[0].spineStyle.bg, 'Case 31: Each book must include clothbound spineStyle fallback');
    assert.equal(yearCard31.cardStyle, 'gallery', 'Case 31: Default wrap-up card style must be gallery');
    assert.ok(Array.isArray(yearCard31.cadence?.values) && yearCard31.cadence.values.length === 12, 'Case 31: Yearly cadence must have 12 monthly bars');
    assert.ok(yearCard31.cadence.maxVal > 0 && yearCard31.cadence.values[10] > 0, 'Case 31: Yearly cadence must populate November bar from stats.months');
    assert.ok(yearCard31.todSummary && yearCard31.todSummary.persona === 'Night Owl' && yearCard31.todSummary.pct > 0, 'Case 31: Yearly card must compute Night Owl todSummary');
    assert.ok(Array.isArray(yearCard31.dowSeconds) && yearCard31.dowSeconds.length === 7, 'Case 31: dowSeconds must have 7 Mon-Sun buckets');
    assert.ok(yearCard31.avgPagesPerBook > 0, 'Case 31: Expected positive avgPagesPerBook');

    const top8Card31 = sg.buildWrapUpCardData(unitStatsYear31, unitWrapRows31, unitWrapHist31, {
      scope: 'year',
      maxBooks: 8,
      formatDuration: sg.formatDuration,
      todayIso: '2026-12-12'
    });
    assert.equal(top8Card31.books.length, 8, 'Case 31: maxBooks: 8 must slice featured books to 8');
    assert.equal(top8Card31.extraBooksCount, 2, 'Case 31: Remaining finished books must count toward extraBooksCount');
    assert.equal(top8Card31.totalFinishedBooks, 10);

    const monthCard31 = sg.buildWrapUpCardData(unitStatsYear31, unitWrapRows31, unitWrapHist31, {
      scope: '2026-11',
      barTheme: 'sakura',
      formatDuration: sg.formatDuration,
      todayIso: '2026-12-12'
    });
    assert.equal(monthCard31.periodKey, '2026-11');
    assert.equal(monthCard31.periodTitle, 'November 2026 Wrap-Up');
    assert.equal(monthCard31.booksFinished, 3);
    assert.equal(monthCard31.pagesRead, 980, 'Case 31: Monthly pagesRead must combine finished books (780p) + active book sessions (200p) without double-counting');
    assert.equal(monthCard31.fourthKpiLabel, 'Active Days');
    assert.equal(monthCard31.streakLabel, '3 / 30d');
    assert.equal(monthCard31.barTheme, 'sakura');
    assert.equal(monthCard31.cadence?.kind, 'month', 'Case 31: Monthly cadence kind must be month');
    assert.equal(monthCard31.cadence?.values.length, 30, 'Case 31: November 2026 cadence must have 30 daily bars');
    assert.ok(monthCard31.cadence.maxVal > 0, 'Case 31: Monthly cadence must have non-zero bars');
    assert.ok(monthCard31.todSummary && monthCard31.todSummary.persona === 'Night Owl', 'Case 31: Monthly card must compute Night Owl todSummary');

    const statsYearTab31 = statsBody24.querySelectorAll('button[data-stats-year]').find((b) => b.getAttribute('data-stats-year') === '2026');
    if (statsYearTab31) await statsYearTab31.trigger('click');
    const shareCardBtn31 = statsBody24.querySelector('button[data-stats-share-card]');
    const wrapScopeSel31 = statsBody24.querySelector('#sg-wrapup-scope');
    const wrapModal31 = mockContainer.querySelector('#sg-wrapup-modal');
    const wrapImg31 = mockContainer.querySelector('#sg-wrapup-img');
    const wrapSaveBtn31 = mockContainer.querySelector('#sg-wrapup-save');
    const wrapTabs31 = mockContainer.querySelector('#sg-wrapup-mode-tabs');
    const wrapStyleTabs31 = mockContainer.querySelector('#sg-wrapup-style-tabs');
    assert.ok(shareCardBtn31 && wrapScopeSel31 && wrapModal31 && wrapImg31 && wrapSaveBtn31 && wrapTabs31 && wrapStyleTabs31, 'Case 31: Expected Share Card button, scope select, and preview modal elements');
    const styleBtns31 = wrapStyleTabs31.querySelectorAll('button[data-wrapup-style]').map((b) => b.getAttribute('data-wrapup-style'));
    assert.deepEqual(styleBtns31, ['gallery', 'eink', 'shelf', 'obsidian'], 'Case 31: Expected 4 minimalist wrap-up style tabs');
    const wrapOpts31 = wrapScopeSel31.querySelectorAll('option').map((o) => o.getAttribute('value'));
    assert.ok(wrapOpts31.includes('year') && wrapOpts31.some((v) => /^\d{4}-\d{2}$/.test(v)), 'Case 31: Scope selector must offer Year and active YYYY-MM month(s)');

    fetchToSdCalls.length = 0;
    uiSandbox.__SG_LAST_DOWNLOAD = null;
    uiSandbox.__SG_LAST_WRAPUP_PREVIEW = null;
    await statsBody24.trigger('click', { target: shareCardBtn31 });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && uiSandbox.__SG_LAST_WRAPUP_PREVIEW && wrapModal31.classList.contains('show'),
      'Case 31: Clicking Share Card must open preview modal first'
    );
    assert.equal(uiSandbox.__SG_LAST_DOWNLOAD, null, 'Case 31: Share Card must preview before saving PNG');
    assert.ok(String(wrapImg31.getAttribute('src') || wrapImg31.src || '').startsWith('blob:'), 'Case 31: Preview img must use rendered PNG blob URL');
    assert.equal(uiSandbox.__SG_LAST_WRAPUP_PREVIEW.filename, 'storygraph-wrapup-2026.png');
    assert.equal(uiSandbox.__SG_LAST_WRAPUP_PREVIEW.style, 'gallery', 'Case 31: Initial preview must use gallery style');
    assert.equal(uiSandbox.__SG_LAST_WRAPUP_PREVIEW.usedClothboundFallback, false, 'Case 31: Proxied covers must render without tainting canvas');
    assert.ok(uiSandbox.__SG_LAST_WRAPUP_PREVIEW.coversLoaded >= 1, 'Case 31: Expected at least 1 real proxied cover loaded');
    const cdnFetchCount1 = fetchToSdCalls.filter((c) => String(c.url || '').includes('cdn.thestorygraph.com') && String(c.dest || '').endsWith('/tmp-cover.bin')).length;
    assert.ok(cdnFetchCount1 >= 1, 'Case 31: Expected cover image fetch via api.fetchToSd -> tmp-cover.bin');

    await wrapSaveBtn31.trigger('click');
    assert.ok(uiSandbox.__SG_LAST_DOWNLOAD && uiSandbox.__SG_LAST_DOWNLOAD.filename === 'storygraph-wrapup-2026.png', 'Case 31: Clicking Save PNG must trigger download');
    assert.equal(wrapModal31.classList.contains('show'), false, 'Case 31: Saving PNG must close preview modal');

    // Mode toggle (Top 8) + tainted-canvas fallback + cover cache reuse
    const top8Tab31 = wrapTabs31.querySelector('button[data-wrapup-max="8"]');
    assert.ok(top8Tab31, 'Case 31: Expected Top 8 toggle button in preview modal');
    uiSandbox.__SG_LAST_WRAPUP_PREVIEW = null;
    uiSandbox.__SG_MOCK_TAINT_ONCE = true;
    await wrapTabs31.trigger('click', { target: top8Tab31 });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && uiSandbox.__SG_LAST_WRAPUP_PREVIEW && uiSandbox.__SG_LAST_WRAPUP_PREVIEW.maxBooks === '8',
      'Case 31: Toggling Top 8 must re-render preview with maxBooks=8'
    );
    assert.equal(uiSandbox.__SG_LAST_WRAPUP_PREVIEW.usedClothboundFallback, true, 'Case 31: Tainted canvas must recover cleanly via clothbound fallback');
    const cdnFetchCount2 = fetchToSdCalls.filter((c) => String(c.url || '').includes('cdn.thestorygraph.com') && String(c.dest || '').endsWith('/tmp-cover.bin')).length;
    assert.equal(cdnFetchCount2, cdnFetchCount1, 'Case 31: Repeat preview/toggle must reuse wrapUpCoverCache without re-fetching CDN covers');

    for (const nextStyle31 of ['eink', 'shelf', 'obsidian']) {
      const sBtn31 = wrapStyleTabs31.querySelector(`button[data-wrapup-style="${nextStyle31}"]`);
      assert.ok(sBtn31, `Case 31: Expected ${nextStyle31} style button`);
      uiSandbox.__SG_LAST_WRAPUP_PREVIEW = null;
      await wrapStyleTabs31.trigger('click', { target: sBtn31 });
      await waitForLong(
        () => !wrapEl.classList.contains('sg-busy') && uiSandbox.__SG_LAST_WRAPUP_PREVIEW && uiSandbox.__SG_LAST_WRAPUP_PREVIEW.style === nextStyle31,
        `Case 31: Switching to ${nextStyle31} style must re-render preview`
      );
      assert.equal(store.get('sgSync.wrapUpStyle'), nextStyle31, `Case 31: Must persist selected style ${nextStyle31}`);
    }
    const cdnFetchCount3 = fetchToSdCalls.filter((c) => String(c.url || '').includes('cdn.thestorygraph.com') && String(c.dest || '').endsWith('/tmp-cover.bin')).length;
    assert.equal(cdnFetchCount3, cdnFetchCount1, 'Case 31: Switching styles must reuse wrapUpCoverCache with 0 extra fetches');

    const activeMonthVal31 = wrapOpts31.find((v) => /^\d{4}-\d{2}$/.test(v));
    wrapScopeSel31.value = activeMonthVal31;
    uiSandbox.__SG_LAST_DOWNLOAD = null;
    uiSandbox.__SG_LAST_WRAPUP_PREVIEW = null;
    await statsBody24.trigger('click', { target: shareCardBtn31 });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && uiSandbox.__SG_LAST_WRAPUP_PREVIEW && uiSandbox.__SG_LAST_WRAPUP_PREVIEW.filename === `storygraph-wrapup-${activeMonthVal31}.png`,
      'Case 31: Monthly scope must preview storygraph-wrapup-YYYY-MM.png'
    );
    await wrapSaveBtn31.trigger('click');
    assert.equal(uiSandbox.__SG_LAST_DOWNLOAD.filename, `storygraph-wrapup-${activeMonthVal31}.png`);

    // Case 32: Feature 3 — "Pick My Next Read" TBR Spinner & Fetch To-Read Shelf Visibility
    const unitTbr32 = [
      { key: 't-short', sdPath: '/TBR/Short.epub', title: 'Short Story', pageCount: 180, mapping: { bookId: 'b-short', status: 'to-read', pageCount: 180 } },
      { key: 't-med', sdPath: '/TBR/Med.epub', title: 'Medium Novel', pageCount: 320, mapping: { bookId: 'b-med', status: 'to-read', pageCount: 320 } },
      { key: 't-long', sdPath: '/TBR/Long.epub', title: 'Long Epic', pageCount: 540, mapping: { bookId: 'b-long', status: 'to-read', pageCount: 540 } },
      { key: 't-unk', sdPath: '/TBR/Unk.epub', title: 'Unknown Length', pageCount: 0, mapping: { bookId: 'b-unk', status: 'to-read' } },
      { key: 'r-cur', sdPath: '/Books/Reading.epub', title: 'Currently Reading', pageCount: 200, mapping: { bookId: 'b-cur', status: 'currently-reading', pageCount: 200 } }
    ];
    const anyRes32 = sg.pickRandomTbrBook(unitTbr32, { lengthBucket: 'any', rng: () => 0 });
    assert.equal(anyRes32.totalTbr, 4, 'Case 32: Must exclude currently-reading book from TBR pool');
    assert.equal(anyRes32.matchedCount, 4);
    assert.equal(sg.pickRandomTbrBook(unitTbr32, { lengthBucket: 'short', rng: () => 0 }).pick.key, 't-short');
    assert.equal(sg.pickRandomTbrBook(unitTbr32, { lengthBucket: 'medium', rng: () => 0 }).pick.key, 't-med');
    assert.equal(sg.pickRandomTbrBook(unitTbr32, { lengthBucket: 'long', rng: () => 0 }).pick.key, 't-long');
    const twoTbr32 = unitTbr32.slice(0, 2);
    assert.equal(
      sg.pickRandomTbrBook(twoTbr32, { lengthBucket: 'any', excludeKey: 't-short', rng: () => 0 }).pick.key,
      't-med',
      'Case 32: Spin Again must exclude previous pick when >= 2 candidates match'
    );
    assert.equal(
      sg.pickRandomTbrBook([{ key: 't-short', sdPath: '/TBR/Short.epub', mapping: { status: 'to-read', pageCount: 180 } }], { lengthBucket: 'long' }).pick,
      null,
      'Case 32: Empty bucket must return null pick'
    );

    // UI test: Pick Next Read over linked To Be Read books (with distinct lengths)
    const mapBefore32 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    mapBefore32.books[trPath1].status = 'to-read';
    mapBefore32.books[trPath1].pageCount = 190;
    mapBefore32.books[trPath2].status = 'to-read';
    mapBefore32.books[trPath2].pageCount = 520;
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapBefore32, null, 2), 'utf8'));
    await refreshBtn.trigger('click');

    await tabsEl.trigger('click', { target: getTab('to-read') });
    const openPickerBtn32 = booksListEl.querySelector('button[data-tbr-act="open"]');
    assert.ok(openPickerBtn32, 'Case 32: Expected Pick Next Read button in To Be Read tab');
    await booksListEl.trigger('click', { target: openPickerBtn32 });
    await waitForLong(
      () => Boolean(booksListEl.querySelector('#sg-tbr-picker')?.querySelector('.sg-tbr-card')),
      'Case 32: TBR picker roll must settle on a picked book'
    );

    const pickerEl32 = () => booksListEl.querySelector('#sg-tbr-picker');
    const longBucketBtn32 = pickerEl32()?.querySelector('button[data-tbr-bucket="long"]');
    assert.ok(longBucketBtn32, 'Case 32: Expected Long 450+p bucket filter');
    await booksListEl.trigger('click', { target: longBucketBtn32 });
    const longStartBtn32 = pickerEl32()?.querySelector('button[data-act="resume-reading"]');
    assert.ok(longStartBtn32 && longStartBtn32.getAttribute('data-key') === trPath2, 'Case 32: Long filter must select 520p book');

    const anyBucketBtn32 = pickerEl32()?.querySelector('button[data-tbr-bucket="any"]');
    await booksListEl.trigger('click', { target: anyBucketBtn32 });
    const firstPickedKey32 = pickerEl32()?.querySelector('button[data-act="resume-reading"]')?.getAttribute('data-key');
    const spinAgainBtn32 = pickerEl32()?.querySelector('button[data-tbr-act="spin"]');
    assert.ok(spinAgainBtn32 && firstPickedKey32, 'Case 32: Expected Spin Again button');
    await booksListEl.trigger('click', { target: spinAgainBtn32 });
    await waitForLong(
      () => {
        const b = pickerEl32()?.querySelector('button[data-act="resume-reading"]');
        return Boolean(b && b.getAttribute('data-key') !== firstPickedKey32);
      },
      'Case 32: Spin Again must pick the other TBR book when >= 2 match'
    );

    const pickedStartBtn32 = pickerEl32()?.querySelector('button[data-act="resume-reading"]');
    const pickedKey32 = pickedStartBtn32.getAttribute('data-key');
    confirmResult = true;
    await booksListEl.trigger('click', { target: pickedStartBtn32 });
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && booksListEl.querySelector('#sg-tbr-picker') === null,
      'Case 32: Start Reading from picker must update status and close picker'
    );
    const mapAfterStart32 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    assert.equal(mapAfterStart32.books[pickedKey32].status, 'currently-reading', 'Case 32: Picked book must move to currently-reading');
    await syncDismissBtn.trigger('click');

    // Fetch To-Read visibility when 0 linked SD books are on To Be Read
    const mapNoTbr32 = JSON.parse(virtualFiles.get('storygraph-map.json').toString('utf8'));
    for (const [k, v] of Object.entries(mapNoTbr32.books || {})) {
      if (v && v.status === 'to-read') delete mapNoTbr32.books[k];
    }
    virtualFiles.set('storygraph-map.json', Buffer.from(JSON.stringify(mapNoTbr32, null, 2), 'utf8'));
    await tabsEl.trigger('click', { target: getTab('all') });
    await refreshBtn.trigger('click');
    await fetchToReadBtn26.trigger('click');
    await waitForLong(
      () => !wrapEl.classList.contains('sg-busy') && Boolean(booksListEl.querySelector('.sg-tbr-remote')),
      'Case 32: Fetch To-Read with 0 linked TBR books must display fetched StoryGraph shelf'
    );
    assert.ok(
      booksListEl.textContent.includes('The Silent Patient') && booksListEl.textContent.includes('Project Hail Mary'),
      'Case 32: Fetched StoryGraph To-Read books must be visible immediately after Fetch To-Read'
    );
    const remotePickBtn32 = booksListEl.querySelector('button[data-tbr-act="open"]');
    assert.ok(remotePickBtn32, 'Case 32: Expected Pick Next Read button for fetched StoryGraph TBR');
    await booksListEl.trigger('click', { target: remotePickBtn32 });
    await waitForLong(
      () => Boolean(pickerEl32()?.querySelector('.sg-tbr-card')),
      'Case 32: TBR picker must also work on fetched remote StoryGraph books'
    );
    const remoteLink32 = pickerEl32()?.querySelector('a');
    assert.ok(remoteLink32 && String(remoteLink32.getAttribute('href') || '').includes('/books/book-toread-'), 'Case 32: Remote TBR pick must link to StoryGraph book page');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }

  console.log('ALL TESTS PASSED');
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

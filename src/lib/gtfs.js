import { cityIndexUrl, clampMinutesAfter, departureStillDue, LOOP_GAP_MIN, mavIndexUrl, maxDepartureRows, SAME_SPOT_M, tzDow, tzEpochSec, tzParts, tzShiftYmd, volanIndexUrl } from '../config.js';
import { codedError } from '../i18n.js';
import { needIndexes } from '../lib/context.js';
import { BkkLib, register } from '../lib/core.js';
import { INDEX_SCHEMA } from '../tags.js';

/* A destination stop of a trip lies no farther than this from the picked
   destination's own coordinates. */
const DEST_NEAR_M = 1500;
/* A coach stop farther than this from another source's stop is not in that
   stop's town (_coachStopTest). */
const TOWN_FAR_M = 5000;
/* How many stops the planner's search takes from the city index
   (citySearchAll). */
const CITY_HITS = 40;
/* How long past its timetable time a departure is still asked about at the
   realtime feed (gtfsDepartures' overdue). */
const OVERDUE_MIN = 30;

/* The index worker's whole program (BkkLib._startIndexWorker): its
   source text is the worker's script, so it uses nothing from outside
   itself. It answers {head, long} (the index with its long arrays
   empty, and their lengths), then {key, rows} for each slice of them,
   then {done}; or {failed} for a file it could not read. */
function indexWorkerMain(scope) {
  scope.onmessage = async (ev) => {
    const { bytes, slice } = ev.data || {};
    try {
      let text;
      if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
        const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
        text = await new Response(stream).text();
      } else {
        text = new TextDecoder().decode(bytes);
      }
      const idx = JSON.parse(text);
      if (!idx || typeof idx !== 'object' || Array.isArray(idx)) throw new Error('not an index');
      const head = {};
      const long = {};
      Object.keys(idx).forEach((k) => {
        const v = idx[k];
        if (Array.isArray(v) && v.length > slice) {
          long[k] = v.length;
          head[k] = null;
        } else {
          head[k] = v;
        }
      });
      scope.postMessage({ head, long });
      Object.keys(long).forEach((k) => {
        for (let i = 0; i < idx[k].length; i += slice) scope.postMessage({ key: k, rows: idx[k].slice(i, i + slice) });
      });
      scope.postMessage({ done: true });
    } catch (err) {
      scope.postMessage({ failed: String((err && err.message) || err) });
    }
  };
}

register({
  /* Cached per resolved URL, so two cards pointing at different index files do
     not serve each other's data. The URL carries a daily cache-buster, which
     also expires the entry on a dashboard left open overnight; the day before's
     copy of the same file gives its place to the new one, not kept for days
     (each decoded index is tens of MB on a wall tablet). The new one's
     promise holds it until it has loaded, and answers with it if it does not
     (_olderIndex): Home Assistant may be restarting at midnight. */
  _idx: new Map(),
  _indexBase(url) {
    return String(url).replace(/([?&])v=\d{8}(&|$)/, (_m, lead, tail) => (tail ? lead : '')).replace(/[?&]$/, '');
  },
  _cacheIndex(cache, url, p, max) {
    /* The file's older copy first: with the cache full, a new day would else
       push out another file's, the only one that file can fall back on. */
    const base = BkkLib._indexBase(url);
    Array.from(cache.keys()).forEach((k) => {
      if (k === url || BkkLib._indexBase(k) !== base) return;
      cache.delete(k);
      [BkkLib._idxFailedAt, BkkLib._mavEmptyAt, BkkLib._mavLoadedAt].forEach((m) => m.delete(k));
    });
    cache.set(url, p);
    while (cache.size > max) cache.delete(cache.keys().next().value);
  },
  /* The same file's latest entry under an earlier day's URL, or null: asked
     before _cacheIndex, which drops it. */
  _olderIndex(cache, url) {
    const base = BkkLib._indexBase(url);
    const keys = Array.from(cache.keys()).filter((k) => k !== url && BkkLib._indexBase(k) === base);
    return keys.length ? cache.get(keys[keys.length - 1]) : null;
  },
  /* A file that is not a usable index (an HTML page, a newer schema, bad
     gzip) stays that way: its failure is kept this long, as the MÁV index's
     is, instead of every lookup downloading and parsing it again. So is any
     failure while an index already held stands in for the file. */
  _idxFailedAt: new Map(),
  _idxFailRetryMs: 10 * 60 * 1000,
  _indexCached(url, httpKey, gunzipKey) {
    const cache = BkkLib._idx;
    const hit = cache.get(url);
    if (hit) {
      const failedAt = BkkLib._idxFailedAt.get(url);
      if (!failedAt || Date.now() - failedAt < BkkLib._idxFailRetryMs) return hit;
      cache.delete(url);
    }
    BkkLib._idxFailedAt.delete(url);
    /* What was held before: a failed entry that fell back holds it too. */
    const prev = hit || BkkLib._olderIndex(cache, url);
    const lasting = new Set(['errIndexSchema', 'errIndexParse', gunzipKey]);
    const p = BkkLib._loadGtfsIndex(url, httpKey, gunzipKey).catch(async (err) => {
      const old = prev ? await prev.catch(() => null) : null;
      if (old) {
        if (cache.get(url) === p) BkkLib._idxFailedAt.set(url, Date.now());
        console.warn('Hungarian transport: the new timetable index did not load, the one held stays:', err);
        return old;
      }
      if (err && lasting.has(err.i18nKey) && cache.get(url) === p) {
        BkkLib._idxFailedAt.set(url, Date.now());
      } else if (cache.get(url) === p) {
        cache.delete(url);
      }
      throw err;
    });
    BkkLib._cacheIndex(cache, url, p, 8);
    return p;
  },
  /* A card's index resolver (context.js): its own volanIndex / cityIndex /
     mavIndex from its config, else the integration's. Every index-reading
     function takes one, so a card's override follows its own calls across
     every await and never leaks to another card (review J-2), and none
     falls back to the default by leaving it out. indexResolver() is the
     default's, for callers outside the cards. */
  indexResolver(cfg) {
    const c = cfg || {};
    const own = { volan: String(c.volanIndex || ''), city: String(c.cityIndex || ''), mav: String(c.mavIndex || '') };
    return Object.freeze({
      volan: () => BkkLib._indexCached(volanIndexUrl(own.volan), 'errVolanHttp', 'errVolanGunzip'),
      city: () => BkkLib._indexCached(cityIndexUrl(own.city), 'errCityHttp', 'errCityGunzip'),
      mav: () => BkkLib._mavIndexAt(mavIndexUrl(own.mav)),
    });
  },
  _mavP: new Map(),
  /* When the index came back empty or failed: url -> the time of that answer.
     Opening a train map must not wait on a stalled server again for a while. */
  _mavEmptyAt: new Map(),
  _mavEmptyRetryMs: 10 * 60 * 1000,
  /* A loaded index is asked again after this: the URL changes only at
     midnight, and a wall tablet left open would keep yesterday's until then
     though a new one is installed at 06:00. The request revalidates
     (no-cache), so an unchanged index is a 304. */
  _mavLoadedAt: new Map(),
  _mavMaxAgeMs: 6 * 3600 * 1000,
  _mavIndexAt(url) {
    const cache = BkkLib._mavP;
    const hit = cache.get(url);
    let prev = hit ? null : BkkLib._olderIndex(cache, url);
    if (hit) {
      const emptyAt = BkkLib._mavEmptyAt.get(url);
      const loadedAt = BkkLib._mavLoadedAt.get(url);
      const fresh = emptyAt
        ? Date.now() - emptyAt < BkkLib._mavEmptyRetryMs
        : !loadedAt || Date.now() - loadedAt < BkkLib._mavMaxAgeMs;
      if (fresh) return hit;
      prev = hit;
      cache.delete(url);
      BkkLib._mavEmptyAt.delete(url);
      BkkLib._mavLoadedAt.delete(url);
    }
    const empty = () => ({ n: {}, l: {}, p: [] });
    const okIdx = (idx) => !!(idx && typeof idx === 'object' && Array.isArray(idx.p) && idx.p.length > 0);
    /* A refresh that fails keeps the index already held. */
    const fallback = async (idx) => {
      const old = prev ? await prev : null;
      return okIdx(old) ? old : idx;
    };
    const p = BkkLib._loadMavIndex(url).then((idx) => {
      const ok = okIdx(idx);
      if (ok) {
        BkkLib._mavEmptyAt.delete(url);
        BkkLib._mavLoadedAt.set(url, Date.now());
        BkkLib._mavLoadedAt.forEach((_t, k) => { if (!cache.has(k)) BkkLib._mavLoadedAt.delete(k); });
        return idx;
      }
      BkkLib._mavEmptyAt.set(url, Date.now());
      return fallback(idx && typeof idx === 'object' ? idx : empty());
    }).catch(() => {
      BkkLib._mavEmptyAt.set(url, Date.now());
      return fallback(empty());
    });
    BkkLib._cacheIndex(cache, url, p, 4);
    return p;
  },
  /* Headers and body under one timeout: a body that stalls after its
     headers must not leave an index promise pending until the page reloads.
     no-cache revalidates: Home Assistant answers 304 for an unchanged index,
     so a dashboard reload does not download megabytes again, while a rebuilt
     index (new ETag) is fetched at once. Resolves { status, bytes }, with
     bytes null on an HTTP error; rejects on a network error or timeout. */
  async _fetchIndexBytes(url) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), BkkLib._indexTimeoutMs) : null;
    try {
      const res = await fetch(url, { cache: 'no-cache', signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) return { status: res.status, bytes: null };
      return { status: res.status, bytes: new Uint8Array(await res.arrayBuffer()) };
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
  _indexTimeoutMs: 45000,
  /* Index text, gunzipped when gzip; null when this browser cannot gunzip. */
  async _indexText(u8) {
    if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
      if (typeof DecompressionStream !== 'function') return null;
      const stream = new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'));
      return new Response(stream).text();
    }
    return new TextDecoder().decode(u8);
  },
  async _loadMavIndex(url) {
    let got;
    try {
      got = await BkkLib._fetchIndexBytes(url);
    } catch (_err) {
      return { n: {}, l: {}, p: [] };
    }
    if (!got.bytes) return { n: {}, l: {}, p: [] };
    const text = await BkkLib._indexText(got.bytes);
    if (text == null) return { n: {}, l: {}, p: [] };
    let idx;
    try {
      idx = JSON.parse(text);
    } catch (_e) {
      return { n: {}, l: {}, p: [] };
    }
    if (!idx || typeof idx !== 'object' || !idx.n || !Array.isArray(idx.p)) {
      return { n: {}, l: {}, p: [] };
    }
    /* Schema 2 needs the station table: variants name their stations by
       index into st, and the map pins sit on those coordinates. */
    return {
      v: Number(idx.v) || 1,
      feed: String(idx.feed || ''),
      st: Array.isArray(idx.st) ? idx.st : [],
      n: idx.n && typeof idx.n === 'object' ? idx.n : {},
      l: idx.l && typeof idx.l === 'object' ? idx.l : {},
      p: idx.p,
    };
  },
  mavShapeIndexKey(row, idx) {
    const num = BkkLib.rowTrainNumber(row);
    const label = String((row && (row.label || row.route || '')) || '').trim().toUpperCase();
    if (!idx) return null;
    /* BKK suburban trip ids (G43 19707) collide with unrelated MÁV train
       numbers. Branded G/S/Z lines always use the line polyline. */
    const line = (label.match(/^[SGZ]\d{2,3}(?!\d)/) || [])[0];
    if (BkkLib.suburbanLineLabel(label) && line && idx.l && idx.l[line] != null) {
      return { kind: 'l', key: line, ix: idx.l[line] };
    }
    if (num && idx.n && idx.n[num] != null) {
      return { kind: 'n', key: num, ix: idx.n[num] };
    }
    if (label && idx.l && idx.l[label] != null) {
      return { kind: 'l', key: label, ix: idx.l[label] };
    }
    return null;
  },
  /* Schema 2 keeps every stop pattern of a train (936 sometimes runs on to
     Szombathely) with its stations: take the longest one that serves the
     card's two stations in order, else one serving the boarding station
     whose terminus is the row's headsign. The number came from a FUTÁR
     trip id by a rule of thumb, and MÁV reuses numbers: a pattern that
     serves neither the alighting station nor the headsign is another
     train's (8714 Székesfehérvár–Siófok for an Ajka–Déli train), and null
     lets the trip's own FUTÁR polyline draw instead. Without a boarding
     station to check, the first pattern. Pins go on that pattern's own
     station coordinates. */
  pickMavVariant(variants, stations, boardName, alightName, headsign) {
    const same = (i, name) => !!name && BkkLib.nameEq(((stations || [])[i] || [])[0] || '', name);
    if (!boardName) return variants && variants[0] ? { variant: variants[0], board: -1, alight: -1 } : null;
    let toHeadsign = null;
    for (const variant of variants || []) {
      const ids = (variant && variant[1]) || [];
      const b = ids.findIndex((i) => same(i, boardName));
      if (b < 0) continue;
      const a = ids.findIndex((i, k) => k > b && same(i, alightName));
      if (a > b) return { variant, board: b, alight: a };
      if (!toHeadsign && b < ids.length - 1 && same(ids[ids.length - 1], headsign)) {
        toHeadsign = { variant, board: b, alight: -1 };
      }
    }
    return toHeadsign;
  },
  async mavRouteForRow(ix, row, boardName, alightName) {
    needIndexes(ix);
    try {
      const idx = await ix.mav();
      if (!idx || !Array.isArray(idx.p)) return null;
      const hit = BkkLib.mavShapeIndexKey(row, idx);
      if (!hit) return null;
      if (!Array.isArray(hit.ix)) {
        const shape = BkkLib.validMapShape(BkkLib.decodePolyline(idx.p[hit.ix] || ''));
        return shape.length >= 2 ? { shape, board: null, alight: null } : null;
      }
      const pick = BkkLib.pickMavVariant(hit.ix, idx.st, boardName, alightName,
        String((row && (row.headsign || row.head)) || ''));
      if (!pick) return null;
      const shape = BkkLib.validMapShape(BkkLib.decodePolyline(idx.p[pick.variant[0]] || ''));
      if (shape.length < 2) return null;
      const at = (pos) => {
        const st = pos >= 0 ? (idx.st || [])[pick.variant[1][pos]] : null;
        return st ? BkkLib.mapGpsLatLon(st[1] / 1e5, st[2] / 1e5) : null;
      };
      return { shape, board: at(pick.board), alight: at(pick.alight) };
    } catch (_e) {
      return null;
    }
  },
  async _loadGtfsIndex(url, httpKey, gunzipKey) {
    let got;
    try {
      got = await BkkLib._fetchIndexBytes(url);
    } catch (_err) {
      throw codedError('errIndexFetch');
    }
    if (!got.bytes) throw codedError(httpKey, got.status);
    /* Off the page where a Web Worker can be started; here otherwise,
       and for a file the worker could not read, so every error below is
       the one it always was. */
    let idx = null;
    const job = BkkLib._startIndexWorker(got.bytes);
    if (job) {
      const late = {};
      idx = await Promise.race([job.done, job.slow.then(() => late)]);
      if (idx === late) idx = await BkkLib._raceIndexParse(got.bytes, job, gunzipKey);
    }
    if (idx == null) idx = await BkkLib._parseIndexOnPage(got.bytes, gunzipKey);
    if (!idx || typeof idx !== 'object' || !Array.isArray(idx.s) || !Array.isArray(idx.t)) {
      throw codedError('errIndexParse');
    }
    if (idx.v && Number(idx.v) > INDEX_SCHEMA) throw codedError('errIndexSchema', idx.v);
    /* Schema 29: "g" holds lat, lon per stop in 1e-5 degrees (0, 0 = unknown). */
    const g = Array.isArray(idx.g) && idx.g.length === 2 * idx.s.length ? idx.g : null;
    /* The shapes folder ("sh") sits next to the index file. A card's own
       index URL may be relative (/local/…): shape URLs resolve against it. */
    idx.url = BkkLib._absoluteUrl(url);
    idx.ops = (idx.o || []).map((row, i) => ({ i, id: row[0], name: row[1] }));
    idx.byNum = new Map();
    idx.byKey = new Map();
    idx.byId = new Map();
    /* Tens of thousands of stops, each name normalised and folded: built
       in slices that leave the page to its other work in between, as a
       wall tablet spends a good part of a second on it. */
    const rows = idx.s || [];
    const stops = new Array(rows.length);
    await BkkLib._sliced(rows.length, (i) => {
      const row = rows[i];
      const key = BkkLib.norm(row[1]);
      /* fold() of the name, from its norm() already at hand. */
      const fold = BkkLib.foldNormed(key);
      const st = {
        i,
        id: row[0],
        name: row[1],
        num: String(row[2] || ''),
        op: row.length > 3 ? Number(row[3]) : 0,
        key,
        fold,
        whole: BkkLib.wholeFoldOf(row[1], fold),
        lat: g && (g[2 * i] || g[2 * i + 1]) ? g[2 * i] / 1e5 : null,
        lon: g && (g[2 * i] || g[2 * i + 1]) ? g[2 * i + 1] / 1e5 : null,
      };
      /* The feed's own stop id when the build kept an older id for this
         stop (build_city_index.keep_stop_ids); realtime matches on it. */
      if (row.length > 4 && row[4]) st.fid = String(row[4]);
      stops[i] = st;
      const nk = st.op + ':' + st.num;
      const kk = st.op + ':' + st.key;
      if (st.num && !idx.byNum.has(nk)) idx.byNum.set(nk, st);
      if (st.key && !idx.byKey.has(kk)) idx.byKey.set(kk, st);
      if (st.id && !idx.byId.has(st.id)) idx.byId.set(st.id, st);
    });
    idx.stops = stops;
    /* "al": [old stop id, stop index] for the stops a rebuilt feed
       renumbered (Szeged's new source, November 2026). The build gives the
       new stop of the same operator and mode within 50 m the old id itself
       (the feed's own id is the row's fifth element), so cards older than
       this table find it too; "al" holds the old ids left over, such as two
       old stops that became one. A card saved with such an id finds its
       stop by it (gtfsStopById, volanMatchStop); an id the index still has
       is never an alias. */
    idx.byAlias = new Map();
    (Array.isArray(idx.al) ? idx.al : []).forEach((row) => {
      const st = Array.isArray(row) ? stops[row[1]] : null;
      const old = st && row[0] != null ? String(row[0]) : '';
      if (old && !idx.byId.has(old) && !idx.byAlias.has(old)) idx.byAlias.set(old, st);
    });
    /* The raw rows are in idx.stops now; a wall tablet keeps the index for
       the page, so the copy goes. */
    idx.g = null;
    idx.s = null;
    idx.al = null;
    return idx;
  },
  /* The index file's JSON, read on the page: null when a worker that ran
     alongside (beaten()) already has it, so its text is not parsed twice. */
  async _parseIndexOnPage(bytes, gunzipKey, beaten) {
    let text;
    try {
      text = await BkkLib._indexText(bytes);
    } catch (_e) {
      /* Corrupt or truncated gzip: as unreadable as an HTML page, and as
         lasting. */
      throw codedError('errIndexParse');
    }
    if (beaten && beaten()) return null;
    if (text == null) throw codedError(gunzipKey);
    try {
      return JSON.parse(text);
    } catch (_e) {
      /* Usually an HTML error page served in place of the index. */
      throw codedError('errIndexParse');
    }
  },
  /* A worker past its time is not given up on: a wall tablet busy
     painting may simply be slow. The page reads the file as well, the
     first of the two to have the index is used and the other stopped (the
     page skips its parse; the worker is terminated). The worker can only
     win while the page is still gunzipping: the page's JSON.parse is one
     task, and its answer is in before the next worker message is handled.
     So the worker is stopped as the page's parse starts, not after it:
     the slices it sent so far are dropped before the page builds its own
     index, and a slow tablet holds one index at its peak, not two. */
  async _raceIndexParse(bytes, job, gunzipKey) {
    let workerIdx = null;
    const fromWorker = job.done.then((out) => {
      if (out == null) return new Promise(() => {}); /* the page's answer decides */
      workerIdx = out;
      return { idx: out };
    });
    /* true when the worker has the index already (stop() says so when its
       answer is in but not yet seen here); else the worker is stopped. */
    const beaten = () => workerIdx != null || job.stop() === true;
    const fromPage = BkkLib._parseIndexOnPage(bytes, gunzipKey, beaten)
      .then((out) => ({ idx: out, page: true }), (err) => ({ err, page: true }));
    const first = await Promise.race([fromWorker, fromPage]);
    if (!first.page) return first.idx;
    if (first.err) {
      job.stop();
      throw first.err;
    }
    if (first.idx == null) return (await fromWorker).idx;
    job.stop();
    return first.idx;
  },
  /* The index file's JSON, gunzipped and parsed in a Web Worker started
     from a Blob URL (the bundle stays one file): the 11 MB indexes took
     the page 60–130 ms in one task on a laptop, most of a second on a
     wall tablet. The parsed index comes back in slices of its long
     arrays, each message its own short task: one message with the whole
     index would cost the page more to copy than the parse it saves.
     null when there is no worker to ask (no Worker or Blob URLs, or a
     worker that could not start or broke, as a Content-Security-Policy
     that blocks it does: no worker is started again on this page). Else
     {done, slow, stop}: done gives the index, or null for a file the
     worker could not read (the caller then reads it on the page, and its
     error is the one it always was); slow settles once the worker is
     past _indexWorkerTimeoutMs, which leaves it running and is no reason
     to give up on workers; stop() ends it and drops what it sent so far,
     and is true when the worker had finished with the index already. */
  _indexWorkerSlice: 1000,
  _indexWorkerTimeoutMs: 20000,
  _indexWorkerUrl: '',
  _indexWorkerBroken: false,
  _indexWorkerMain: indexWorkerMain,
  _startIndexWorker(bytes) {
    const can = !BkkLib._indexWorkerBroken
      && typeof Worker === 'function' && typeof Blob === 'function'
      && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
    if (!can) return null;
    let worker = null;
    let idx = null;
    let timer = null;
    let over = false;
    let won = false;
    let resolveDone;
    let resolveSlow;
    const done = new Promise((resolve) => { resolveDone = resolve; });
    const slow = new Promise((resolve) => { resolveSlow = resolve; });
    const finish = (out, broken) => {
      if (over) return;
      over = true;
      won = out != null;
      /* The caller keeps the job until its race is over: the slices a
         stopped worker sent are let go here, not with the job. */
      idx = null;
      if (timer) clearTimeout(timer);
      timer = null;
      if (broken) BkkLib._indexWorkerBroken = true;
      if (worker) {
        worker.onmessage = null;
        worker.onerror = null;
        try { worker.terminate(); } catch (_e) { /* already gone */ }
      }
      resolveDone(out);
    };
    const job = {
      done,
      slow,
      stop: () => {
        finish(null, false);
        return won;
      },
    };
    try {
      if (!BkkLib._indexWorkerUrl) {
        const code = '(' + BkkLib._indexWorkerMain.toString() + ')(self);';
        BkkLib._indexWorkerUrl = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
      }
      worker = new Worker(BkkLib._indexWorkerUrl);
    } catch (_e) {
      finish(null, true);
      return job;
    }
    timer = setTimeout(() => {
      timer = null;
      resolveSlow();
    }, BkkLib._indexWorkerTimeoutMs);
    /* A worker script the page's policy refused, or one that broke. */
    worker.onerror = () => finish(null, true);
    worker.onmessage = (ev) => {
      const msg = (ev && ev.data) || {};
      if (msg.head) {
        idx = msg.head;
        Object.keys(msg.long || {}).forEach((k) => { idx[k] = []; });
      } else if (msg.key) {
        const into = idx && idx[msg.key];
        const rows = msg.rows || [];
        if (Array.isArray(into)) for (let i = 0; i < rows.length; i += 1) into.push(rows[i]);
      } else {
        finish(msg.done ? idx : null, false);
      }
    };
    try {
      worker.postMessage({ bytes, slice: BkkLib._indexWorkerSlice });
    } catch (_e) {
      finish(null, true);
    }
    return job;
  },
  /* Runs step(0) … step(n - 1), handing the event loop back whenever a
     slice has run for _sliceMs, so a long build is no single long task
     that freezes taps and animations. */
  _sliceMs: 8,
  async _sliced(n, step) {
    const clock = typeof performance !== 'undefined' && performance && typeof performance.now === 'function'
      ? () => performance.now()
      : () => Date.now();
    let start = clock();
    for (let i = 0; i < n; i += 1) {
      step(i);
      if (i + 1 < n && clock() - start >= BkkLib._sliceMs) {
        await BkkLib._nextTask();
        start = clock();
      }
    }
  },
  /* A new task: scheduler.yield() where the browser has it, else a
     message to the page itself, which a background tab does not
     throttle to once a second as it does timers; a timer without
     either. */
  _nextTask() {
    const sched = globalThis.scheduler;
    if (sched && typeof sched.yield === 'function') return sched.yield();
    if (typeof MessageChannel === 'function') {
      return new Promise((resolve) => {
        const ch = new MessageChannel();
        ch.port1.onmessage = () => {
          ch.port1.close();
          resolve();
        };
        ch.port2.postMessage(0);
      });
    }
    return new Promise((resolve) => setTimeout(resolve, 0));
  },
  _absoluteUrl(url) {
    const doc = typeof document !== 'undefined' ? document : null;
    const loc = typeof location !== 'undefined' ? location : null;
    const base = (doc && doc.baseURI) || (loc && loc.href) || undefined;
    try {
      return new URL(String(url), base).href;
    } catch (_e) {
      return String(url);
    }
  },
  gtfsStopById(idx, id) {
    if (!idx || !id) return null;
    const key = String(id);
    if (idx.byId) return idx.byId.get(key) || (idx.byAlias && idx.byAlias.get(key)) || null;
    return (idx.stops || []).find((s) => s.id === key) || null;
  },
  /* The town of a city feed's operator ("Székesfehérvár — helyi" →
     Székesfehérvár); '' for the Volán index, whose names carry the town. */
  gtfsOpTown(idx, opIx) {
    const op = idx && opIx != null ? (idx.ops || [])[opIx] : null;
    return op ? String(op.name || '').split(' \u2014 ')[0].trim() : '';
  },
  /* A stop of an index as a picker hit: with its coordinates and its town,
     so planning starts from that stop and not from whatever a geocoder
     finds under the bare name (Tatabánya "Fő tér" in Budapest). */
  gtfsHit(idx, s, extra) {
    const hit = Object.assign({ id: s.id, name: s.name }, extra || {});
    if (BkkLib.finiteLatLon(s.lat, s.lon)) {
      hit.lat = s.lat;
      hit.lon = s.lon;
    }
    const area = idx && idx.ops && idx.ops.length ? BkkLib.gtfsOpTown(idx, s.op) : '';
    if (area) hit.area = area;
    return hit;
  },
  /* Picked stops that came without coordinates (a city search hit, an
     older history entry, a YAML origin) get them from the index they
     belong to. Anything else passes through. */
  async withGtfsCoords(ix, stops) {
    needIndexes(ix);
    const list = Array.isArray(stops) ? stops : [];
    const need = (s) => s && s.id && !BkkLib.finiteLatLon(s.lat, s.lon);
    const cityish = (s) => need(s) && BkkLib.stopIdFamily(s) === 'city';
    const volanish = (s) => need(s) && /^(?:hkir_|volan_)/i.test(String(s.id));
    const load = async (want, get) => {
      if (!list.some(want)) return null;
      try { return await get(); } catch (_e) { return null; }
    };
    const [city, volan] = await Promise.all([
      load(cityish, () => ix.city()),
      load(volanish, () => ix.volan()),
    ]);
    return list.map((s) => {
      const idx = cityish(s) ? city : (volanish(s) ? volan : null);
      const hit = idx ? BkkLib.gtfsStopById(idx, s.id) : null;
      if (!hit || !BkkLib.finiteLatLon(hit.lat, hit.lon)) return s;
      const out = Object.assign({}, s, { lat: hit.lat, lon: hit.lon });
      const area = idx.ops && idx.ops.length ? BkkLib.gtfsOpTown(idx, hit.op) : '';
      if (area && !out.area) out.area = area;
      return out;
    });
  },
  /* A city's operator in the index, -1 when the index has none: a feed whose
     calendar ended is left out of it (Kaposvár, December 2026). No stop is
     that city's then; null, not -1, is the Volán index without operators. */
  opIx(idx, city) {
    if (!idx || !city) return -1;
    const hit = (idx.ops || []).find((o) => o.id === city);
    return hit ? hit.i : -1;
  },
  cityStops(idx, opIx) {
    if (opIx < 0) return [];
    return (idx.stops || []).filter((s) => s.op === opIx);
  },
  /* One GTFS service day. GTFS times count from noon minus 12 h, not from
     midnight: on the two DST days midnight is an hour off that base, and
     every departure of the day would shift by an hour. `base` is that moment
     in epoch seconds and `mins` is now in the day's own GTFS minutes: about
     now + 24h for yesterday (its 24:xx trips are tonight's), negative for
     tomorrow. */
  volanDay(offset, nowMs) {
    const off = offset || 0;
    const at = nowMs == null ? Date.now() : nowMs;
    const ymd = tzShiftYmd(tzParts(new Date(at)).ymd, off);
    const base = BkkLib.gtfsDayBase(ymd);
    return {
      ymd,
      dow: tzDow(ymd),
      mins: Math.floor((at / 1000 - base) / 60),
      base,
    };
  },
  gtfsDayBase(ymd) {
    return tzEpochSec(ymd, 720) - 12 * 3600;
  },
  volanServiceOk(idx, si, ymd, dow) {
    const c = (idx.c || [])[si];
    if (!c) return false;
    const days = String(c[0] || '0000000');
    const start = String(c[1] || '');
    const end = String(c[2] || '');
    let ok = ymd >= start && ymd <= end && days.charAt(dow) === '1';
    const add = (idx.a || [])[si] || [];
    const rem = (idx.r || [])[si] || [];
    if (add.some((x) => String(x) === ymd)) ok = true;
    if (rem.some((x) => String(x) === ymd)) ok = false;
    return ok;
  },
  cityOpId(idx, stop) {
    if (!idx || !stop) return '';
    const id = String(stop.id || '');
    const hit = BkkLib.gtfsStopById(idx, id);
    if (hit && idx.ops && idx.ops[hit.op]) return idx.ops[hit.op].id;
    const colon = id.indexOf(':');
    const prefix = colon > 0 ? id.slice(0, colon) : '';
    const op = (idx.ops || []).find((o) => o.id === prefix);
    return op ? op.id : '';
  },
  /* A city card's stop with its same-named poles. By the whole name: the
     "X vasútállomás" fold() makes "X" is another stop (Debrecen's Nagymacs,
     1.3 km from Nagymacs. vasútállomás). */
  cityStopIndexes(idx, stop, opIx) {
    const origin = BkkLib.volanMatchStop(idx, stop, opIx);
    if (!origin) return [];
    const pool = BkkLib.cityStops(idx, opIx);
    const out = [];
    pool.forEach((s) => {
      if (s.fold === origin.fold && s.whole === origin.whole && s.op === origin.op) out.push(s.i);
    });
    return out.length ? out : [origin.i];
  },
  volanMatchStop(idx, stop, opIx) {
    if (!idx || !stop || (opIx != null && opIx < 0)) return null;
    const op = (opIx == null) ? 0 : opIx;
    const pool = opIx == null ? idx.stops : BkkLib.cityStops(idx, op);
    /* A stop the feed renumbered, by its old id ("al"): before the number,
       which a renumbered feed may have given another stop. */
    const moved = idx.byAlias && stop.id ? idx.byAlias.get(String(stop.id)) : null;
    if (moved && (opIx == null || moved.op === op)) return moved;
    const whole = BkkLib.wholeFold(stop.name);
    /* A city's stop by its id, while the name is still the saved one. */
    const own = opIx == null ? null : BkkLib.gtfsStopById(idx, stop.id);
    if (own && own.op === op && (!whole || own.whole === whole)) return own;
    const coach = opIx == null ? BkkLib._coachStopTest(idx, stop) : null;
    /* Volán's own numbers are the hkir_ ones: BKK's 105196 is another stop
       than hkir_105196, in Eger. */
    const num = coach && !/(?:^|:)(?:hkir_|volan_)/i.test(String(stop.id)) ? '' : BkkLib.stopNum(stop.id);
    if (num && idx.byNum.has(op + ':' + num)) {
      const hit = idx.byNum.get(op + ':' + num);
      if (opIx == null || hit.op === op) return hit;
    }
    const key = BkkLib.norm(stop.name || '');
    const named = key ? idx.byKey.get(op + ':' + key) : null;
    /* The key drops a closing "vasútállomás": the stop of that very name
       before the one it is the key of. */
    if (named && (!coach || coach(named))) {
      return named.whole === whole ? named : pool.find((s) => s.whole === whole && (!coach || coach(s))) || named;
    }
    const f = BkkLib.fold(stop.name || '');
    if (!f || f.length < 4) return null;
    const exact = pool.find((s) => s.fold === f && (!coach || coach(s)));
    if (exact) return exact;
    /* A stop picked from this city's own index (its id carries the
       operator's prefix) that the index no longer has: only its own name
       is that stop. A name it is part of is another stop ("Töltés utca" in
       "Körtöltés utca", 4 km off, when Szeged's buses left the city feed),
       so the card finds none and the stop is picked again. A stop saved by
       name alone still matches part of a name. */
    if (BkkLib._goneOwnStop(idx, stop.id, opIx)) return null;
    let hits = pool.filter((s) => s.fold.indexOf(f) >= 0 && (!coach || coach(s, true)));
    const near = coach ? hits.filter((s) => coach.off(s) <= DEST_NEAR_M) : [];
    if (near.length) hits = near;
    if (!hits.length) return null;
    hits.sort((a, b) => {
      const ah = BkkLib.isCoachStationFold(a.fold) ? 0 : 1;
      const bh = BkkLib.isCoachStationFold(b.fold) ? 0 : 1;
      if (ah !== bh) return ah - bh;
      return a.fold.length - b.fold.length;
    });
    return hits[0];
  },
  /* Whether a Volán stop is the place of another source's stop (a card of
     every operator: a city's, a BKK or a MÁV stop), as a test of a stop with
     the same name or (`part`) one the name is a part of. The coaches name
     their stops with the town, the others mostly without it: Pécs's
     "Autóbusz-állomás" is no "Fót, autóbusz-állomás". With the stop's
     coordinates one that far off is another place, and one near it is the
     stop also under a neighbouring place's name (Tatabánya's "AGC üveggyár"
     is "Környe, AGC üveggyár"). Else a part of a name counts in the stop's
     own town, or where the name itself starts with the place ("Szentendre");
     a city's stop without coordinates is looked up in its own town only.
     Null for Volán's own stops and a stop saved by name alone. */
  _coachStopTest(idx, stop) {
    const family = BkkLib.stopIdFamily(stop);
    if (family === 'volan' || family === 'other') return null;
    const at = BkkLib.mapGpsLatLon(stop.lat, stop.lon);
    const f = BkkLib.fold(stop.name || '') + ' ';
    const town = BkkLib._feedTown(idx, stop.id, family);
    const off = (s) => {
      const here = at && BkkLib.mapGpsLatLon(s.lat, s.lon);
      return here ? BkkLib.haversineMeters(at, here) : NaN;
    };
    const test = (s, part) => {
      const d = off(s);
      if (d <= DEST_NEAR_M) return true;
      if (d > TOWN_FAR_M) return false;
      const name = s.fold + ' ';
      const own = !!town && name.startsWith(town + ' ') && (' ' + name).indexOf(' ' + f) >= 0;
      /* A city's stop without coordinates is one of a city the index lacks. */
      if (own || (family === 'city' && town && Number.isNaN(d))) return own;
      return !part || name.startsWith(f);
    };
    return Object.assign(test, { off });
  },
  /* An index resolver that asks for the city index once: a failed one is not
     kept, and a second use would fetch it again. */
  cityIndexOnce(ix) {
    let p = null;
    return Object.assign({}, ix, { city: () => (p = p || ix.city()) });
  },
  /* Where a card's stop is, for its coaches: the card's own coordinates, or a
     city stop's from the city index and a MÁV station's from the MÁV index
     (its stations are listed by name). */
  async coachStopAt(ix, stop) {
    let at = stop;
    const family = BkkLib.finiteLatLon(stop.lat, stop.lon) ? '' : BkkLib.stopIdFamily(stop);
    try {
      if (family === 'city') at = BkkLib.gtfsStopById(await ix.city(), stop.id) || stop;
      if (family === 'mav' && stop.name) {
        const name = BkkLib.fold(stop.name);
        const st = ((await ix.mav()).st || []).find((s) => BkkLib.fold(s[0]) === name);
        if (st) at = { lat: st[1] / 1e5, lon: st[2] / 1e5 };
      }
    } catch (_e) { /* it goes by its town then */ }
    return { lat: at.lat, lon: at.lon };
  },
  /* The folded town of a stop's source: the town its feed's id starts with
     ("volan-szeged", "budapest-villamos-kiallas"), Budapest for BKK and MÁV
     (whose stations in other towns carry the town's name). */
  _feedTown(idx, id, family) {
    if (family === 'bkk' || family === 'mav') return 'budapest';
    const feed = BkkLib.fold(BkkLib.indexFeed(id).replace(/^volan-/i, '')) + ' ';
    let town = '';
    BkkLib.gtfsTowns(idx).forEach((t) => {
      if (t.length > town.length && feed.startsWith(t + ' ')) town = t;
    });
    return town;
  },
  /* Whether `id` is a city stop id of operator `opIx` ("szeged:…" for
     Szeged's) that the index has neither as a stop nor as an alias. */
  _goneOwnStop(idx, id, opIx) {
    if (opIx == null || !id) return false;
    const op = (idx.ops || [])[opIx];
    const s = String(id);
    const colon = s.indexOf(':');
    if (!op || colon <= 0 || s.slice(0, colon) !== op.id) return false;
    return !BkkLib.gtfsStopById(idx, s);
  },
  /* A coach station (or a "pályaudvar") by its folded name: fold() turns
     "autóbusz-állomás" into "autobusz allomas"; some feeds write it closed. */
  isCoachStationFold(folded) {
    return /autobusz ?allomas|palyaudvar/.test(String(folded || ''));
  },
  /* Folded town names of an index: the "Town, " part of its stop names
     (the Volán feed names every stop so) and its operators' towns. */
  _gtfsTowns: new WeakMap(),
  gtfsTowns(idx) {
    if (!idx || typeof idx !== 'object') return new Set();
    let towns = BkkLib._gtfsTowns.get(idx);
    if (towns) return towns;
    towns = new Set();
    (idx.stops || []).forEach((st) => {
      const split = BkkLib.splitCityPrefix(st && st.name);
      if (split) towns.add(BkkLib.fold(split.city));
    });
    (idx.ops || []).forEach((op) => {
      const town = BkkLib.fold(BkkLib.gtfsOpTown(idx, op.i));
      if (town) towns.add(town);
    });
    BkkLib._gtfsTowns.set(idx, towns);
    return towns;
  },
  /* Whether a stop of a trip is the destination. A town ("Tata", "Eger")
     is any stop of that town, as a whole word: "Tata, vasútállomás" but not
     "Tatabánya", nor "Egerszalók". Any other name has to be that place:
     "Kórház" is not "Kórház tér" nor "Megyei Kórház", and when both name a
     town it is the same one. With the destination's coordinates, a stop of
     that name in another town (11 towns have a "Kossuth tér") is too far.
     A destination picked as an index stop (`whole`: its whole folded name)
     is the stops of that very name, or of that place at the same spot
     (SAME_SPOT_M).
     opts: { town, lat, lon, whole }, and the destination's place key and
     town (`place`, `townOf`) when the caller has them worked out already. */
  volanDestHit(st, destKey, destFold, opts) {
    if (!st) return false;
    opts = opts || {};
    const fk = destFold || BkkLib.fold(destKey || '');
    if (opts.town) {
      if (destKey && (st.key === destKey || st.fold === fk)) return true;
      return !!fk && fk.length >= 4 && (' ' + st.fold + ' ').indexOf(' ' + fk + ' ') >= 0;
    }
    const want = BkkLib.mapGpsLatLon(opts.lat, opts.lon);
    const here = BkkLib.mapGpsLatLon(st.lat, st.lon);
    const off = want && here ? BkkLib.haversineMeters(want, here) : null;
    if (off != null && off > DEST_NEAR_M) return false;
    if (opts.whole) {
      const its = BkkLib._stopPlace(st);
      return its.whole === opts.whole
        || (off != null && off <= SAME_SPOT_M && !!opts.place && its.place === opts.place);
    }
    if (destKey && (st.key === destKey || st.fold === fk)) return true;
    const name = destKey || fk;
    const place = opts.place != null ? opts.place : BkkLib.placeNameKey({ name });
    const mine = BkkLib._stopPlace(st);
    if (!place || place !== mine.place) return false;
    const town = opts.townOf != null ? opts.townOf : BkkLib._townOf(name);
    return !(town && mine.town && town !== mine.town);
  },
  /* An index stop's place key, town and whole folded name, worked out once
     per stop. */
  _stopPlaces: new WeakMap(),
  _stopPlace(st) {
    let hit = BkkLib._stopPlaces.get(st);
    if (!hit) {
      const name = st.name || st.key || '';
      hit = { place: BkkLib.placeNameKey({ name }), town: BkkLib._townOf(name), whole: BkkLib.wholeFold(name) };
      BkkLib._stopPlaces.set(st, hit);
    }
    return hit;
  },
  _townOf(name) {
    const split = BkkLib.splitCityPrefix(name);
    return split ? BkkLib.fold(split.city) : '';
  },
  async volanSearchStops(ix, q) {
    needIndexes(ix);
    const idx = await ix.volan();
    return BkkLib.gtfsSearchStops(idx, q, null);
  },
  /* The stops of every city that a text finds, each city's best first, then
     each one's second and so on, CITY_HITS in all (every city's best always):
     "Nagymacs" is three stops of Debrecen's. */
  citySearchAll(idx, q) {
    const f = BkkLib.fold(q);
    if (!f || !idx) return [];
    const typed = { f, rank: BkkLib.nameSearch(q) };
    /* Operator -> how its names are searched, and its hits by whole name. */
    const ops = new Map();
    (idx.ops || []).forEach((op, i) => {
      const rest = BkkLib.withoutTown(q, BkkLib.gtfsOpTown(idx, i));
      const local = rest && BkkLib.fold(rest) ? { f: BkkLib.fold(rest), rank: BkkLib.nameSearch(rest) } : null;
      ops.set(i, { asked: local ? [typed, local] : [typed], hits: new Map() });
    });
    (idx.stops || []).forEach((s) => {
      const op = ops.get(s.op);
      if (!op) return;
      const fold = s.fold || BkkLib.fold(s.name);
      let start = -1;
      op.asked.forEach((ask) => {
        const at = fold ? ask.rank(s.name, fold, s.whole) : -1;
        if (at < 0) return;
        const score = 3 * at + (fold === ask.f ? 0 : fold.startsWith(ask.f) ? 1 : 2);
        if (start < 0 || score < start) start = score;
      });
      if (start < 0) return;
      const whole = s.whole || BkkLib.wholeFold(s.name);
      const prev = op.hits.get(whole);
      if (!prev || start < prev.start) op.hits.set(whole, { stop: s, start });
    });
    const lists = Array.from(ops.values()).map((op) => {
      const list = Array.from(op.hits.values())
        .sort((a, b) => a.start - b.start || a.stop.name.localeCompare(b.stop.name, 'hu'));
      /* "Eger, vasútállomás" found as written: not every stop of Eger too
         (nameSearch). */
      return list.length && list[0].start < 6 ? list.filter((row) => row.start < 6) : list;
    });
    const out = [];
    const rounds = Math.max(0, ...lists.map((list) => list.length));
    for (let n = 0; n < rounds; n++) {
      lists.forEach((list) => {
        if (n < list.length && (!n || out.length < CITY_HITS)) out.push(list[n].stop);
      });
    }
    return out;
  },
  async citySearchStops(ix, q, city, limit) {
    needIndexes(ix);
    if (!city) return [];
    const idx = await ix.city();
    /* No operator (-1) is a city the index lacks, not the national pool. */
    const op = BkkLib.opIx(idx, city);
    return op < 0 ? [] : BkkLib.gtfsSearchStops(idx, q, op, limit);
  },
  /* An empty query lists one city's every stop (the editor shows them on
     focus, so nobody has to know a name first); the national pool needs a
     query. */
  gtfsSearchStops(idx, q, opIx, limit) {
    const f = BkkLib.fold(q);
    const city = !(opIx == null || opIx < 0);
    if (!f && !city) return [];
    const pool = city ? BkkLib.cityStops(idx, opIx) : idx.stops;
    const rank = BkkLib.nameSearch(q);
    const at = new Map();
    pool.forEach((s) => {
      const r = f ? rank(s.name, s.fold, s.whole) : 0;
      if (r >= 0) at.set(s, r);
    });
    const hits = Array.from(at.keys());
    hits.sort((a, b) => {
      if (at.get(a) !== at.get(b)) return at.get(a) - at.get(b);
      const ah = BkkLib.isCoachStationFold(a.fold) ? 0 : 1;
      const bh = BkkLib.isCoachStationFold(b.fold) ? 0 : 1;
      if (ah !== bh) return ah - bh;
      const as = a.fold.startsWith(f) ? 0 : 1;
      const bs = b.fold.startsWith(f) ? 0 : 1;
      if (as !== bs) return as - bs;
      return a.name.localeCompare(b.name, 'hu');
    });
    return hits.slice(0, limit || 20).map((s) => BkkLib.gtfsHit(idx, s, { label: s.name, type: 'BUS' }));
  },
  async volanReachableDests(ix, stop) {
    needIndexes(ix);
    const idx = await ix.volan();
    return BkkLib.gtfsReachableDests(idx, stop, null);
  },
  async cityReachableDests(ix, stop, city) {
    needIndexes(ix);
    if (!city) return { dests: [], destRoutes: {} };
    const idx = await ix.city();
    return BkkLib.gtfsReachableDests(idx, stop, BkkLib.opIx(idx, city));
  },
  /* What a trip's stops and minutes (elements 2 and 3) do not say of its
     calls, from its optional element 7 (gtfs_compact.py _trip_calls):
     [[position, minutes, ...] of the calls it reaches that long before
     their minute, positions nobody boards at, positions nobody alights at].
     An index built before it has none: every call takes on and sets down,
     and arrives at its minute. The last call is never boarded. A fourth
     list, [position, place, ...], names the calls at a stand far from the
     stop (gtfsCallPoint). */
  gtfsArrMin(t, i) {
    const at = (t[3] || [])[i];
    const waits = (t[7] && t[7][0]) || [];
    for (let k = 0; k + 1 < waits.length; k += 2) if (waits[k] === i) return at - waits[k + 1];
    return at;
  },
  /* Where the trip's call `i` is: its own stand where that is far from the
     stop (Bátonyterenye's depot, 668 m off), else the stop; null unknown. */
  gtfsCallPoint(idx, t, i) {
    /* "pp" holds the places as "g" the stops' (lat, lon in 1e-5 degrees). */
    const far = (t && t[7] && t[7][3]) || [];
    const pp = idx.pp || [];
    for (let k = 0; k + 1 < far.length; k += 2) {
      const at = 2 * far[k + 1];
      if (far[k] === i && at + 1 < pp.length) return [pp[at] / 1e5, pp[at + 1] / 1e5];
    }
    const st = idx.stops[((t && t[2]) || [])[i]];
    return st && st.lat != null ? [st.lat, st.lon] : null;
  },
  gtfsBoards(t, i) {
    return i < (t[2] || []).length - 1 && !(t[7] && t[7][1] && t[7][1].indexOf(i) >= 0);
  },
  gtfsAlights(t, i) {
    return !(t[7] && t[7][2] && t[7][2].indexOf(i) >= 0);
  },
  /* The first call at stop `p` after call `o` that sets down; -1 none. */
  gtfsAlightAfter(t, p, o) {
    const ps = t[2] || [];
    let d = ps.indexOf(p, o + 1);
    while (d >= 0 && !BkkLib.gtfsAlights(t, d)) d = ps.indexOf(p, d + 1);
    return d;
  },
  /* Two stops may share a key: norm() drops a closing "vasútállomás", which
     leaves "Kertváros" of "Kertváros vasútállomás" too. The board tells them
     apart (volanDestHit), so both are listed: the one of the bare name (else
     the first) under the key, any other under its whole name. */
  gtfsReachableDests(idx, stop, opIx) {
    const origin = BkkLib.volanMatchStop(idx, stop, opIx == null ? null : opIx);
    if (!origin) return { dests: [], destRoutes: {} };
    const indexes = opIx == null
      ? [origin.i]
      : BkkLib.cityStopIndexes(idx, stop, opIx);
    const byKey = new Map();
    const trips = idx.t || [];
    /* The first visit reaches every stop a later one does. */
    const wanted = new Set(indexes);
    for (let i = 0; i < trips.length; i++) {
      const t = trips[i];
      const route = t[1];
      const ps = t[2] || [];
      const oidx = ps.findIndex((p, o) => wanted.has(p) && BkkLib.gtfsBoards(t, o));
      if (oidx < 0) continue;
      for (let j = oidx + 1; j < ps.length; j++) {
        if (!BkkLib.gtfsAlights(t, j)) continue;
        const st = idx.stops[ps[j]];
        if (!st || !st.key) continue;
        if (opIx != null && st.op !== opIx) continue;
        let named = byKey.get(st.key);
        if (!named) byKey.set(st.key, named = new Map());
        const { whole } = BkkLib._stopPlace(st);
        let hit = named.get(whole);
        if (!hit) named.set(whole, hit = { st, routes: new Set() });
        hit.routes.add(route);
      }
    }
    const dests = [];
    const destRoutes = {};
    byKey.forEach((named, key) => {
      const bare = named.has(BkkLib.fold(key)) ? BkkLib.fold(key) : named.keys().next().value;
      named.forEach(({ st, routes }, whole) => {
        const own = whole === bare ? key : whole;
        dests.push(BkkLib.gtfsHit(idx, st, { key: own }));
        destRoutes[own] = Array.from(routes);
      });
    });
    dests.sort((a, b) => a.name.localeCompare(b.name, 'hu'));
    return { dests, destRoutes };
  },
  /* `at` ({lat, lon}): where a stop of another source is, if known.
     `overdue`: gtfsDepartures'. */
  async volanDepartures(ix, stopId, dest, originName, minutesAfter, at, walkMinutes, overdue) {
    needIndexes(ix);
    const idx = await ix.volan();
    return BkkLib.gtfsDepartures(idx, stopId, dest, originName, null, '#F9AB13', '#000000', 'coach', 'COACH', minutesAfter, at, walkMinutes, overdue);
  },
  async cityDepartures(ix, stopId, dest, originName, city, minutesAfter, walkMinutes, overdue) {
    needIndexes(ix);
    if (!city) return [];
    const idx = await ix.city();
    return BkkLib.gtfsDepartures(idx, stopId, dest, originName, BkkLib.opIx(idx, city), '#0F6FC6', '#ffffff', 'bus', 'BUS', minutesAfter, null, walkMinutes, overdue);
  },
  /* GTFS route_type (basic and extended codes) to the card's vehicle kind.
     Buses keep the caller's default: coach for Volán, bus for city feeds.
     A cable tram (5) is a tram; the Libegő (6, aerial lift) and the Sikló
     (7, funicular) have kinds of their own. */
  gtfsRouteKind(routeType, vehicle, rawType) {
    const rt = Number(routeType);
    if (!Number.isFinite(rt)) return { vehicle, rawType };
    if (rt === 0 || rt === 5 || (rt >= 900 && rt < 1000)) return { vehicle: 'tram', rawType: 'TRAM' };
    if (rt === 6 || (rt >= 1300 && rt < 1400)) return { vehicle: 'aerial', rawType: 'AERIAL_LIFT' };
    if (rt === 7 || (rt >= 1400 && rt < 1500)) return { vehicle: 'funicular', rawType: 'FUNICULAR' };
    if (rt === 1 || (rt >= 400 && rt < 500)) return { vehicle: 'subway', rawType: 'SUBWAY' };
    if (rt === 2 || (rt >= 100 && rt < 200) || rt === 300) return { vehicle: 'rail', rawType: 'RAIL' };
    if (rt === 4 || (rt >= 1000 && rt < 1100) || rt === 1200) return { vehicle: 'ferry', rawType: 'FERRY' };
    if (rt === 11 || rt === 800) return { vehicle: 'trolleybus', rawType: 'TROLLEYBUS' };
    return { vehicle, rawType };
  },
  /* Where a GTFS trip runs: its stops' coordinates and a reference into the
     sharded shapes folder (trip row element 5), carried on the departure row
     so the map needs neither the index nor Transitous. */
  gtfsTripGeo(idx, t, from, to, dayBase) {
    const ps = (t && t[2]) || [];
    const stops = ps.map((_p, i) => BkkLib.gtfsCallPoint(idx, t, i));
    const ref = Number(t && t[5]);
    const sh = idx.sh;
    const base = Number(dayBase);
    const end = to >= 0 ? to : ps.length - 1;
    const nameAt = (k) => String((idx.stops[ps[k]] || {}).name || '');
    return {
      /* The names of the trip's own boarding and alighting stops: a
         planner coach mapped onto a Volán trip stops at the Volán's. */
      fromName: nameAt(from),
      toName: nameAt(end),
      shape: sh && sh.dir && sh.n > 0 && Number.isInteger(ref) && ref >= 0
        ? { base: idx.url, dir: sh.dir, n: sh.n, id: ref }
        : null,
      stops,
      from,
      to: to >= 0 ? to : ps.length - 1,
      /* The trip's minutes past the service day's base, for the position
         the timetable gives when no vehicle reports one. */
      mins: Array.isArray(t && t[3]) ? t[3] : null,
      /* When it reaches them, where it waits at one (gtfsArrMin). */
      arrs: Array.isArray(t && t[3]) && t[7] && t[7][0] && t[7][0].length
        ? t[3].map((_m, i) => BkkLib.gtfsArrMin(t, i)) : null,
      base: Number.isFinite(base) && base > 0 ? base : null,
    };
  },
  /* The GTFS trip's stops with their times, for estimateShapePosition. */
  gtfsTimedStops(geo) {
    if (!geo || !Array.isArray(geo.stops) || !Array.isArray(geo.mins) || !geo.base) return [];
    const out = [];
    geo.stops.forEach((pt, i) => {
      const m = Number(geo.mins[i]);
      if (!pt || !Number.isFinite(m)) return;
      const arr = geo.arrs ? Number(geo.arrs[i]) : m;
      out.push({ pt, arr: geo.base + (Number.isFinite(arr) ? arr : m) * 60, dep: geo.base + m * 60 });
    });
    return out;
  },
  _shapeShards: new Map(),
  async _fetchJsonGz(url, timeoutMs) {
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs || 20000) : null;
    try {
      const res = await fetch(url, { signal: ctrl ? ctrl.signal : undefined });
      if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
      const buf = await res.arrayBuffer();
      const u8 = new Uint8Array(buf);
      if (u8.length >= 2 && u8[0] === 0x1f && u8[1] === 0x8b) {
        if (typeof DecompressionStream !== 'function') throw new Error('no gzip');
        const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'));
        return JSON.parse(await new Response(stream).text());
      }
      return JSON.parse(new TextDecoder().decode(u8));
    } finally {
      if (timer) clearTimeout(timer);
    }
  },
  /* A shapes folder that answers 404 belongs to an index that was replaced
     (a HACS update swaps the whole folder): the index is loaded again, so
     the next poll's rows name the new folder instead of the dead one until
     midnight. At most once per retry period, should the new index name a
     missing folder too. */
  _idxReloadAt: new Map(),
  _reloadIndexOf(abs) {
    const last = BkkLib._idxReloadAt.get(abs);
    if (last && Date.now() - last < BkkLib._idxFailRetryMs) return;
    BkkLib._idxReloadAt.delete(abs);
    BkkLib._idxReloadAt.set(abs, Date.now());
    while (BkkLib._idxReloadAt.size > 8) BkkLib._idxReloadAt.delete(BkkLib._idxReloadAt.keys().next().value);
    Array.from(BkkLib._idx.keys()).forEach((k) => {
      if (BkkLib._absoluteUrl(k) === abs) BkkLib._idx.delete(k);
    });
  },
  /* One trip's shapes.txt polyline. Shard id % n holds it at id / n; the
     folder name carries a content hash, so the browser cache can keep it. */
  async gtfsShape(ref) {
    if (!ref || !ref.dir || !(ref.n > 0) || !(ref.id >= 0)) return [];
    const k = ref.id % ref.n;
    const url = new URL(`${ref.dir}/${String(k).padStart(2, '0')}.json.gz`, ref.base).href;
    let p = BkkLib._shapeShards.get(url);
    if (!p) {
      p = BkkLib._fetchJsonGz(url).catch((err) => {
        BkkLib._shapeShards.delete(url);
        if (err && err.status === 404) BkkLib._reloadIndexOf(ref.base);
        throw err;
      });
      BkkLib._shapeShards.set(url, p);
      while (BkkLib._shapeShards.size > 16) BkkLib._shapeShards.delete(BkkLib._shapeShards.keys().next().value);
    }
    const shard = await p;
    const enc = shard && Array.isArray(shard.p) ? shard.p[Math.floor(ref.id / ref.n)] : '';
    return enc ? BkkLib.validMapShape(BkkLib.decodePolyline(enc)) : [];
  },
  /* GTFS geometry for a departure row: the shapes.txt route (the whole line,
     or the hop for kinds the card clips), the boarding and alighting stops,
     and the stop-to-stop line as a last resort. Null for non-GTFS rows. */
  async gtfsRowShape(row) {
    const geo = row && row.gtfs;
    if (!geo) return null;
    const pts = Array.isArray(geo.stops) ? geo.stops : [];
    const board = pts[geo.from] || null;
    const dest = pts[geo.to] || null;
    const via = pts.slice(geo.from + 1, geo.to).filter(Boolean);
    let shape = [];
    try {
      shape = await BkkLib.gtfsShape(geo.shape);
    } catch (_e) {
      shape = [];
    }
    if (shape.length >= 2 && !BkkLib.keepsFullLineShape(row) && board && dest) {
      const hop = BkkLib.clipShapeToBoardDest(shape, board, dest, via);
      if (hop.length >= 2) shape = hop;
    }
    return {
      shape,
      board,
      dest,
      /* The trip's stops (null where one has no point) and the ride's. */
      stops: pts,
      from: geo.from,
      to: geo.to,
      via,
      boardName: board ? String(geo.fromName || '') : '',
      destName: dest ? String(geo.toName || '') : '',
      stopLine: BkkLib.validMapShape(pts.filter(Boolean)),
    };
  },
  /* City name of a local operator ("Székesfehérvár — helyi" → Székesfehérvár),
     so Transitous stop lookups stay inside that city. One the index cannot
     name (its feed left out, the download failed) is named by its feed's id,
     which the lookups compare folded ("kaposvar"). */
  async stopArea(ix, cfg) {
    needIndexes(ix);
    if (BkkLib.mode(cfg || {}) !== 'helyi' || !cfg.city) return '';
    const byId = String(cfg.city).replace(/^volan-/i, '');
    try {
      const idx = await ix.city();
      const op = (idx.ops || []).find((o) => o.id === cfg.city);
      return op ? String(op.name || '').split(' \u2014 ')[0].trim() : byId;
    } catch (_e) {
      return byId;
    }
  },
  /* The index stop a destination was picked as, by its id: the index's own,
     or a Volán stop's as another feed writes it (hkir_665908 is
     hu-volan-helykozi_hkir:hkir_665908_1 on Transitous). A destination
     without an id, with another feed's, or whose saved name is not that
     stop's (renamed since, or the town "Csorna" a search joined with the id
     of its station) is a stop only by a station's whole name
     (_namedDestStation); else null, and it is matched by name. */
  _pickedDestStop(idx, dest, opIx) {
    if (!idx || !dest) return null;
    const id = String(dest.id || dest.stopId || '');
    const named = (st) => (dest.name ? BkkLib.wholeFold(st.name) === BkkLib.wholeFold(dest.name)
      : BkkLib.fold(st.name) === BkkLib.fold(dest.key || ''));
    const mine = (st) => (st && (opIx == null || st.op === opIx) && named(st) ? st : null);
    const own = id ? mine(BkkLib.gtfsStopById(idx, id)) : null;
    if (own) return own;
    const num = id.match(/(?:^volan_|(?:^|:|_)hkir_)(\d+)/i);
    return (num && idx.byNum && mine(idx.byNum.get((opIx == null ? 0 : opIx) + ':' + num[1])))
      || BkkLib._namedDestStation(idx, dest, opIx);
  },
  /* The stop of a destination saved as "Csorna, vasútállomás" without its
     id (older cards kept the name only): fold() leaves the town of such a
     name. "Csorna" itself is the town. */
  _namedDestStation(idx, dest, opIx) {
    const name = dest.name || dest.key || '';
    const whole = BkkLib.wholeFold(name);
    const fold = BkkLib.fold(name);
    if (whole === fold || !BkkLib._isTownName(idx, name)) return null;
    return (idx.stops || []).find((st) => st.fold === fold && (opIx == null || st.op === opIx)
      && BkkLib.wholeFold(st.name) === whole) || null;
  },
  /* Whether a destination's name reads as a whole town of the index. */
  _isTownName(idx, name) {
    const fold = BkkLib.fold(name);
    return !!fold && !BkkLib.splitCityPrefix(name) && BkkLib.gtfsTowns(idx).has(fold);
  },
  /* How a timetable's stop is the card's destination (volanDestHit's
     arguments): its key, its folded name and the options. A destination
     that is an index stop (_pickedDestStop) is that stop and its poles, not
     its town: "Ercsi, vasútállomás" read as a town took the 1B to Ercsi,
     áruház, 2 km off. A town saved by its name is any stop of it. */
  gtfsDestMatch(idx, dest, opIx) {
    const destKey = dest && dest.key;
    const destFold = BkkLib.fold((dest && dest.name) || destKey || '');
    const destName = destKey || destFold;
    const picked = BkkLib._pickedDestStop(idx, dest, opIx);
    if (picked) {
      const at = picked.lat != null ? picked : dest;
      const { place, town, whole } = BkkLib._stopPlace(picked);
      return { destKey, destFold, destOpts: { town: false, lat: at.lat, lon: at.lon, place, townOf: town, whole } };
    }
    const destOpts = {
      town: BkkLib._isTownName(idx, (dest && dest.name) || destKey || ''),
      lat: dest && dest.lat,
      lon: dest && dest.lon,
      place: BkkLib.placeNameKey({ name: destName }),
      townOf: BkkLib._townOf(destName),
    };
    return { destKey, destFold, destOpts };
  },
  /* overdue: a list to put the departures in whose timetable time has just
     passed and which no feed has called late yet: only the realtime
     feed can tell which of them are still to come. */
  gtfsDepartures(idx, stopId, dest, originName, opIx, color, text, vehicle, rawType, minutesAfter, at, walkMinutes, overdue) {
    const { lat, lon } = at || {};
    const origin = BkkLib.volanMatchStop(idx, { id: stopId, name: originName || '', lat, lon }, opIx == null ? null : opIx);
    if (!origin) return [];
    const indexes = opIx == null
      ? [origin.i]
      : BkkLib.cityStopIndexes(idx, { id: stopId, name: originName || '' }, opIx);
    const { destKey, destFold, destOpts } = BkkLib.gtfsDestMatch(idx, dest, opIx);
    const horizon = clampMinutesAfter(minutesAfter);
    const rowCap = maxDepartureRows(horizon, walkMinutes);
    const rows = [];
    /* Two trips of a line in one minute are two buses (the two ways round a
       loop), unless every call of theirs is the same: one bus filed under
       two calendars. The trips listed so far, by line and minute: the first
       in the index stands for the bus, whatever delay either has (its row id
       and the feed's answer are that trip's, on every poll). */
    const runs = new Map();
    const trips = idx.t || [];
    const wanted = new Set(indexes);
    const hasDest = !!(destKey || destFold);
    /* Where each trip can be boarded, and the first destination stop after
       each boarding: once, not again for every day offset. A loop line passes a
       same-named stop twice: every visit that takes on is a boarding, and
       one in the window that still reaches the destination is a ride. Within
       LOOP_GAP_MIN of the last one listed it is the same departure (both
       sides of the street). */
    const cands = [];
    for (let i = 0; i < trips.length; i++) {
      const ps = trips[i][2] || [];
      let first = -1;
      for (let o = 0; o < ps.length; o++) {
        if (wanted.has(ps[o]) && BkkLib.gtfsBoards(trips[i], o)) {
          first = o;
          break;
        }
      }
      if (first < 0) continue;
      const hits = [];
      if (hasDest) {
        for (let j = first + 1; j < ps.length; j++) {
          if (BkkLib.gtfsAlights(trips[i], j)
            && BkkLib.volanDestHit(idx.stops[ps[j]], destKey, destFold, destOpts)) hits.push(j);
        }
        if (!hits.length) continue;
      }
      const visits = [];
      let h = 0;
      for (let o = first; o < ps.length; o++) {
        if (!wanted.has(ps[o]) || !BkkLib.gtfsBoards(trips[i], o)) continue;
        if (!hasDest) {
          visits.push([o, -1]);
          continue;
        }
        while (h < hits.length && hits[h] <= o) h++;
        if (h >= hits.length) break;
        visits.push([o, hits[h]]);
      }
      if (visits.length) cands.push({ t: trips[i], visits });
    }
    /* -1 catches yesterday's 24:xx trips, which are still tonight's buses;
       +1 is tomorrow morning when the look-ahead crosses its base. */
    const dayOffsets = [-1, 0, 1];
    /* A trip the realtime feed reported late stays on the board after its
       timetable time, at the time the feed gave (rtKnownDelay). */
    const lateMin = Math.max(BkkLib.rtLateWindowMin(), overdue ? OVERDUE_MIN : 0);
    const past = [];
    const knownDelay = (key) => (BkkLib._rtKnown.size ? BkkLib.rtKnownDelay(key) : 0);
    for (let n = 0; n < dayOffsets.length; n++) {
      const day = BkkLib.volanDay(dayOffsets[n]);
      const earliest = day.mins - 1 - lateMin;
      const latest = day.mins + horizon;
      if (latest < 0) continue;
      for (let c = 0; c < cands.length; c++) {
        const t = cands[c].t;
        if (!BkkLib.volanServiceOk(idx, t[0], day.ymd, day.dow)) continue;
        const route = t[1];
        const ps = t[2] || [];
        const ms = t[3] || [];
        let lastMin = null;
        let gone = null;
        for (let v = 0; v < cands[c].visits.length; v++) {
          const [oidx, didx] = cands[c].visits[v];
          const depMin = ms[oidx];
          if (depMin == null || depMin < earliest || depMin > latest) continue;
          if (lastMin != null && depMin - lastMin < LOOP_GAP_MIN) continue;
          const depTs = day.base + depMin * 60;
          const run = { t, base: day.base };
          const slot = route + '|' + depTs;
          const same = runs.get(slot) || [];
          if (same.some((other) => BkkLib._sameRun(run, other))) {
            /* Its next call may be the same departure, as the first one's is. */
            lastMin = depMin;
            continue;
          }
          runs.set(slot, same.concat(run));
          const late = knownDelay(BkkLib.gtfsRowId(t, day.ymd, depMin, origin.i));
          const due = departureStillDue(depTs + late);
          if (!due && !(overdue && depMin >= day.mins - 1 - OVERDUE_MIN)) continue;
          /* A call of the same departure is still due: that one is listed. */
          if (due && gone && depMin - gone.min < LOOP_GAP_MIN) past.pop();
          if (due) lastMin = depMin;
          const destStop = didx >= 0 ? idx.stops[ps[didx]] : idx.stops[ps[ps.length - 1]];
          const arrMin = didx >= 0 ? BkkLib.gtfsArrMin(t, didx) : null;
          const travel = (arrMin != null && arrMin >= depMin && arrMin - depMin <= 1440) ? (arrMin - depMin) : null;
          const kind = BkkLib.gtfsRouteKind(t[4], vehicle, rawType);
          const boardStop = idx.stops[ps[oidx]];
          const op = opIx == null ? null : (idx.ops || [])[boardStop ? boardStop.op : -1];
          const feed = opIx == null ? 'volan' : (op && op.id) || '';
          const row = {
            gtfs: BkkLib.gtfsTripGeo(idx, t, oidx, didx, day.base),
            rt: BkkLib.rtGtfsDescriptor(feed, idx, t, oidx, didx, day.ymd),
            tripId: BkkLib.gtfsRowId(t, day.ymd, depMin, origin.i),
            source: 'gtfs',
            label: route,
            color: color,
            text: text,
            vehicle: kind.vehicle,
            rawType: kind.rawType,
            dep: depTs + late,
            sched: depTs,
            delay: late,
            rtDelay: late !== 0,
            head: (dest && dest.name) || (destStop && destStop.name) || '',
            platform: '',
            wheelchair: false,
            bikesAllowed: false,
            trainNumber: '',
            travel,
          };
          if (due) {
            rows.push(row);
            gone = null;
          } else {
            if (gone && depMin - gone.min < LOOP_GAP_MIN) past.pop();
            past.push(row);
            gone = { min: depMin };
          }
        }
      }
    }
    if (overdue) overdue.push(...past);
    rows.sort((a, b) => a.dep - b.dep);
    return rows.slice(0, rowCap);
  },
  /* A timetable departure's row id: its line, service day, minute and stop,
     and its trip, as two of a line can leave in one minute (an index
     without trip ids: the trip's last minute). */
  gtfsRowId(t, ymd, min, stop) {
    const trip = typeof t[6] === 'string' && t[6] ? t[6] : (t[3] || [])[(t[3] || []).length - 1];
    return 'gtfs:' + t[1] + ':' + ymd + ':' + min + ':' + stop + ':' + trip;
  },
  /* Whether two trips ({t, base}) call at the same stops at the same times. */
  _sameRun(a, b) {
    const [ps, qs, ms, ns] = [a.t[2] || [], b.t[2] || [], a.t[3] || [], b.t[3] || []];
    return ps.length === qs.length
      && ps.every((p, i) => p === qs[i] && a.base + ms[i] * 60 === b.base + ns[i] * 60);
  },
  mergeDestIndex(a, b) {
    const byKey = new Map();
    const destRoutes = {};
    const add = (idx) => {
      (idx && idx.dests || []).forEach((d) => {
        if (!d || !d.key) return;
        if (!byKey.has(d.key)) byKey.set(d.key, d);
        if (!destRoutes[d.key]) destRoutes[d.key] = [];
        ((idx.destRoutes && idx.destRoutes[d.key]) || d.routes || []).forEach((rid) => {
          if (rid && destRoutes[d.key].indexOf(rid) < 0) destRoutes[d.key].push(rid);
        });
      });
    };
    add(a);
    add(b);
    const dests = Array.from(byKey.values());
    dests.sort((x, y) => x.name.localeCompare(y.name, 'hu'));
    return { dests, destRoutes };
  },
});

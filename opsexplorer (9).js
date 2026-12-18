// ==UserScript==
// @name         Pulse Ops Explorer (Eric)
// @namespace    dropx.pickups.explorer.eric
// @version      3.9.0
// @description  Interactive shop, service center and parcel dashboard for Pulse
// @match        https://pulse.wearedropx.com/*
// @grant        none
// ==/UserScript==
// Forked from github.com/jasonwilson129/opsexplorer v2.8.3 on 2026-12-18.
// Added: Escalations, DSPs, Region and Top 50 tabs; loading Pulse exports (backlog, tickets, shop hours); top 50 repeats (3.2.0); Get all exports button (3.3.0); DSP-dashboard layout (3.4.0); tickets exported from the All open and Closed tabs and merged, so closed tickets count (3.9.0).

(function () {
    'use strict';

    const VERSION = '3.9.0';
    const ORIGIN = location.origin;
    const SETTINGS_KEY = 'pulseOpsExplorer.settings';
    const HISTORY_KEY = 'pulseOpsExplorer.history';
    const LOGIN = 'Pulse login needed. Log in to Pulse in this tab and try again.';

    // Running the script again (e.g. clicking the bookmarklet twice) just opens the dashboard.
    if (window.__pulseOpsExplorerEric) {
        window.__pulseOpsExplorerEric.open();
        return;
    }

    ////////////////////////////////////////////////////////////
    // SETTINGS AND HISTORY (remembered in this browser only)
    ////////////////////////////////////////////////////////////

    function readJson(key) {
        try { return JSON.parse(localStorage.getItem(key)) || {}; }
        catch (e) { return {}; }
    }

    function writeJson(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); }
        catch (e) { /* storage blocked: lasts for this session only */ }
    }

    const settings = Object.assign(
        { threshold: 5, delayMs: 800, columns: {}, parcelKey: '', outsideKey: '', ghostDays: 10, ghostField: '', ghostScanDays: 10 },
        readJson(SETTINGS_KEY)
    );

    function saveSettings() {
        writeJson(SETTINGS_KEY, settings);
    }

    ////////////////////////////////////////////////////////////
    // STATE
    ////////////////////////////////////////////////////////////

    const state = {
        win: null,
        doc: null,
        rawShops: [],
        shops: [],
        loadedAt: null,
        sc: 'ALL',
        tab: 'today',
        myStores: 'breaching',
        storeView: 'critical',
        q: '',
        sort: {},
        limit: {},
        openPicker: null,
        rollupBy: 'sc',
        parcelScope: 'critical',
        parcels: {},        // shopId -> { arrays, error, at }
        details: {},        // shopId -> last pickup details from the shop's PUDO points page
        tickets: null,      // { rows, error, at, source }
        ticketIndex: {},    // shopId -> [tickets]
        ticketsLoading: false,
        ticketView: 'open',
        routes: null,       // { rows, error, at, source }
        routesLoading: false,
        routeView: 'nodriver',
        job: null,          // one page-loading job at a time: { kind: 'parcels' | 'details', ... }
        lastJob: null,
        outside: null,      // { arrays, error, at }
        outsideSource: 'live',
        outsideLayout: 'grouped',
        outsideLoading: false,
        dqa: null,
        dqaName: '',
        shopsLoading: false,
        allShops: null      // { total, added, at } after "Load all shops"
    };

    ////////////////////////////////////////////////////////////
    // SMALL HELPERS
    ////////////////////////////////////////////////////////////

    const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const lc = v => String(v ?? '').toLowerCase();
    const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

    function fmtDateTime(d) {
        return new Intl.DateTimeFormat('en-US', {
            weekday: 'short', year: 'numeric', month: 'short',
            day: 'numeric', hour: 'numeric', minute: '2-digit'
        }).format(d);
    }

    function fmtTime(d) {
        return new Intl.DateTimeFormat('en-US', { hour: 'numeric', minute: '2-digit' }).format(d);
    }

    function localDateKey(d) {
        return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    }

    ////////////////////////////////////////////////////////////
    // DATE / ROUTE HELPERS
    ////////////////////////////////////////////////////////////

    function todayYYMMDD() {
        const now = new Date();
        return String(now.getFullYear()).slice(-2)
            + String(now.getMonth() + 1).padStart(2, '0')
            + String(now.getDate()).padStart(2, '0');
    }

    function routeDateOf(routeName) {
        const m = String(routeName || '').match(/^(\d{6})_/);
        return m ? m[1] : null;
    }

    function isStaleRoute(routeName) {
        const d = routeDateOf(routeName);
        return !d || d !== todayYYMMDD();
    }

    function routeAge(routeName) {
        if (!routeName) return { label: 'Missing', days: null };
        const d = routeDateOf(routeName);
        if (!d) return { label: 'Legacy', days: null };
        const routeDt = new Date(2000 + Number(d.slice(0, 2)), Number(d.slice(2, 4)) - 1, Number(d.slice(4, 6)));
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const days = Math.round((today - routeDt) / 86400000);
        if (days < 0) return { label: 'Future', days };
        return { label: plural(days, 'day'), days };
    }

    const LAST_PICKUP_RE = /last.*(pick.?up|collect)|(pick.?up|collect).*(last|latest|recent)/i;

    function fmtWhen(v) {
        const n = Number(v);
        const dt = Number.isFinite(n) && n > 1e11 ? new Date(n) : new Date(v);
        if (isNaN(dt)) return { text: String(v), ts: null };
        return {
            text: new Intl.DateTimeFormat('en-US', {
                month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'
            }).format(dt),
            ts: dt.getTime()
        };
    }

    function lastPickupOf(shop, flat) {
        // 1) a Pulse field like lastPickupAt / lastSuccessfulPickup, if Pulse sends one
        const key = Object.keys(flat).find(k =>
            LAST_PICKUP_RE.test(k) && flat[k] != null && flat[k] !== '');
        if (key) return fmtWhen(flat[key]);

        // 2) fallback: the date of the last route, only if that route is marked completed
        const d = routeDateOf(shop.activeRouteName);
        if (d && /complet|done|finish/i.test(shop.activeRouteStatus || '')) {
            const dt = new Date(2000 + Number(d.slice(0, 2)), Number(d.slice(2, 4)) - 1, Number(d.slice(4, 6)));
            return {
                text: 'route completed ' + new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(dt),
                ts: dt.getTime()
            };
        }
        return { text: '', ts: null };
    }

    ////////////////////////////////////////////////////////////
    // READING PULSE PAGES
    // Pulse embeds its data in the page as Next.js "flight" chunks.
    // These helpers find every array of records in a page so the
    // dashboard can use shops, parcels or anything else Pulse sends.
    ////////////////////////////////////////////////////////////

    // Every Pulse request goes through this one queue: one request at a time,
    // with at least the "Wait between Pulse page loads" setting between them.
    let pulseQueue = Promise.resolve();
    let lastPulseHit = 0;

    function queued(work) {
        const run = pulseQueue.then(async () => {
            const wait = lastPulseHit + settings.delayMs - Date.now();
            if (wait > 0) await sleep(wait);
            try { return await work(); }
            finally { lastPulseHit = Date.now(); }
        });
        pulseQueue = run.catch(() => {});
        return run;
    }

    function getHtml(path) {
        return queued(() => fetchHtml(path));
    }

    // Some Pulse pages (like Routes) draw their data in the browser after the page
    // opens, so the downloaded HTML is empty. This opens the page in a hidden frame
    // inside the Pulse tab, waits for the content to appear, and returns the result.
    function renderedHtml(path, opts = {}) {
        return queued(async () => {
            const frame = document.createElement('iframe');
            Object.assign(frame.style, {
                position: 'fixed', left: '-10000px', top: '0',
                width: '1400px', height: '900px', border: '0', visibility: 'hidden'
            });
            frame.setAttribute('aria-hidden', 'true');
            frame.setAttribute('tabindex', '-1');
            frame.src = ORIGIN + path;
            document.body.appendChild(frame);
            const doc = () => { try { return frame.contentDocument; } catch (e) { return null; } };
            try {
                await new Promise((resolve, reject) => {
                    frame.onload = resolve;
                    setTimeout(() => reject(new Error('The Pulse page took too long to open.')), 30000);
                });
                const d = doc();
                if (!d || !d.body || d.location.href === 'about:blank') {
                    throw new Error('Pulse would not open that page in the background.');
                }
                if (/login|sign-?in|auth/i.test(d.location.pathname)) throw new Error(LOGIN);

                // wait until the content has appeared and stopped changing
                const settle = async maxMs => {
                    const end = Date.now() + maxMs;
                    let last = -1;
                    let same = 0;
                    while (Date.now() < end) {
                        const n = opts.count(doc());
                        if (n > 0 && n === last) { if (++same >= 2) return n; } else same = 0;
                        last = n;
                        await sleep(500);
                    }
                    return opts.count(doc());
                };
                await settle(opts.waitMs || 20000);
                if (opts.prepare) {
                    const changed = await opts.prepare(doc());
                    if (changed) { await sleep(600); await settle(10000); }
                }
                const html = doc().documentElement.outerHTML;
                if (opts.cleanup) { await opts.cleanup(doc()); await sleep(400); }
                return html;
            } finally {
                setTimeout(() => frame.remove(), 300);
            }
        });
    }

    async function fetchHtml(path, retry = true) {
        const res = await fetch(ORIGIN + path, {
            credentials: 'same-origin',
            headers: { Accept: 'text/html, application/json;q=0.9, */*;q=0.8' }
        });
        if ((res.status === 429 || res.status === 503) && retry) {
            await sleep(60000); // Pulse asked us to slow down: back off for a minute
            return fetchHtml(path, false);
        }
        if (res.status === 401 || res.status === 403 ||
            (res.redirected && /login|sign-?in|auth/i.test(res.url))) {
            throw new Error(LOGIN);
        }
        if (!res.ok) throw new Error(`Pulse returned ${res.status}`);
        return res.text();
    }

    function flightText(html) {
        const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
        let out = '';
        let m;
        while ((m = re.exec(html))) {
            try { out += JSON.parse('"' + m[1] + '"'); } catch (e) { /* skip bad chunk */ }
        }
        return out;
    }

    function sliceBalanced(text, start) {
        let depth = 0;
        let inStr = false;
        let esc = false;
        for (let i = start; i < text.length; i++) {
            const c = text[i];
            if (inStr) {
                if (esc) esc = false;
                else if (c === '\\') esc = true;
                else if (c === '"') inStr = false;
                continue;
            }
            if (c === '"') inStr = true;
            else if (c === '[' || c === '{') depth++;
            else if (c === ']' || c === '}') {
                depth--;
                if (depth === 0) return text.slice(start, i + 1);
            }
        }
        return null;
    }

    function findArrays(html) {
        const byKey = new Map();
        const sources = [
            flightText(html),
            html.replace(/\\"/g, '"').replace(/&quot;/g, '"')
        ];
        for (const text of sources) {
            if (!text) continue;
            const re = /"([A-Za-z0-9_$]+)":\s*\[\s*\{/g;
            let m;
            while ((m = re.exec(text))) {
                const start = m.index + m[0].indexOf('[');
                const raw = sliceBalanced(text, start);
                if (!raw) continue;
                let rows;
                try { rows = JSON.parse(raw); } catch (e) { continue; }
                if (!Array.isArray(rows) ||
                    !rows.every(r => r && typeof r === 'object' && !Array.isArray(r))) continue;
                const prev = byKey.get(m[1]);
                if (!prev || rows.length > prev.rows.length) byKey.set(m[1], { key: m[1], rows });
            }
            if (byKey.size) break;
        }
        return [...byKey.values()];
    }

    function bestArray(arrays, preferKey, hintRe, exclude) {
        const pool = (arrays || []).filter(a => !exclude.includes(a.key));
        if (preferKey) {
            const p = pool.find(a => a.key === preferKey);
            if (p) return p;
        }
        let best = null;
        let bestScore = -1;
        for (const a of pool) {
            // favour lists whose records have tracking/photo-style fields and many fields,
            // so a small nested list (like a parcel's photos) never wins over the parcels themselves
            const fieldNames = Object.keys(a.rows[0] || {});
            let score = a.rows.length + 10 * fieldNames.length;
            if (hintRe.test(a.key)) score += 200;
            if (hintRe.test(fieldNames.join(' '))) score += 500;
            if (score > bestScore) { best = a; bestScore = score; }
        }
        return best;
    }

    function flatten(obj, prefix = '', out = {}) {
        for (const [k, v] of Object.entries(obj || {})) {
            const key = prefix ? `${prefix}.${k}` : k;
            if (v && typeof v === 'object' && !Array.isArray(v)) {
                flatten(v, key, out);
            } else if (Array.isArray(v)) {
                if (v.every(x => x == null || typeof x !== 'object')) {
                    out[key] = v.join(', ');
                } else {
                    // arrays of objects: keep any links (e.g. photos), otherwise a count
                    const urls = [];
                    v.forEach(x => Object.values(x || {}).forEach(y => {
                        if (typeof y === 'string' && /^https?:\/\//i.test(y)) urls.push(y);
                    }));
                    out[key] = urls.length ? urls.join(', ') : plural(v.length, 'item');
                }
            } else {
                out[key] = v;
            }
        }
        return out;
    }

    function prefixed(obj, prefix) {
        const row = {};
        const flat = flatten(obj);
        for (const k in flat) row[prefix + k] = flat[k];
        return row;
    }

    ////////////////////////////////////////////////////////////
    // SHOPS
    ////////////////////////////////////////////////////////////

    async function loadShops(fromNetwork) {
        const onList = /^\/pudo-waiting\/?$/.test(location.pathname);
        let html;
        if (!fromNetwork && onList) html = document.documentElement.outerHTML;
        else html = await getHtml(onList ? location.pathname + location.search : '/pudo-waiting');

        const hit = findArrays(html).find(a => a.key === 'shops');
        if (!hit) {
            if (/\\?"shops\\?":\s*\[\s*\]/.test(html)) {
                state.rawShops = [];
            } else {
                throw new Error('Unable to locate shops data. Open the Pulse pudo-waiting page and try again.');
            }
        } else {
            state.rawShops = hit.rows;
        }
        state.loadedAt = new Date();
        state.allShops = null;
        state.backlogExport = null;
        deriveShops();
        saveSnapshot();
    }

    function dqaIndex() {
        const idx = {};
        const d = state.dqa;
        if (!d) return idx;
        const put = (r, extra) => {
            const id = String(r.store_id || '');
            if (!id) return;
            const cur = idx[id] || (idx[id] = {});
            if (r.ticket) cur.ticket = r.ticket;
            if (r.previous_route) cur.previous_route = r.previous_route;
            Object.assign(cur, extra);
        };
        []
            .concat(d.focus_stores || [], d.breaching_stores || [], d.about_to_breach || [])
            .forEach(r => put(r, {}));
        (d.churning_stores || []).forEach(r => put(r, { churning: true }));
        (d.new_stores || []).forEach(r => put(r, { isNew: true }));
        return idx;
    }

    function deriveShops() {
        const dqa = dqaIndex();
        state.shops = state.rawShops.map(s => {
            const raw = flatten(s);
            const waiting = num(s.waiting);
            const breached = num(s.breached);
            const warning = num(s.warning);
            const atRisk = breached + warning;
            const route = s.activeRouteName || '';
            // shops that came from "Load all shops" may not carry route data; never call those unrouted
            const routeKnown = s.activeRouteName !== undefined;
            const age = routeKnown ? routeAge(route) : { label: 'Not in data', days: null };
            const priority = atRisk >= settings.threshold;
            const unrouted = routeKnown && waiting > 0 && isStaleRoute(route);
            const id = String(s.pudoId ?? '');
            const d = dqa[id] || {};
            const pickup = lastPickupOf(s, raw);
            const ticket = d.ticket && lc(d.ticket.status) !== 'closed' ? d.ticket : null;

            const row = {
                shopId: id,
                store: s.name || '',
                sc: s.pickupFacility || 'Unknown',
                city: s.city || '',
                waiting,
                breached,
                warning,
                atRisk,
                dsp: String(s.activeRouteFleet || '').trim(),
                route,
                routeStatus: s.activeRouteStatus || '',
                routeAge: age.label,
                routeAgeDays: age.days,
                lastRoute: route || d.previous_route || '',
                lastPickup: pickup.text,
                lastPickupTs: pickup.ts,
                priority,
                unrouted,
                critical: priority && unrouted,
                ticket,
                dqaTicket: ticket ? [ticket.type, ticket.id, ticket.status].filter(Boolean).join(' ') : '',
                dqaChurning: !!d.churning,
                dqaNew: !!d.isNew,
                dqaPrevRoute: d.previous_route || '',
                oldestWd: oldestWdOf(s)
            };
            for (const k in raw) row['raw.' + k] = raw[k];
            return row;
        });
    }

    // Weekdays the shop's oldest waiting parcel has been there (Pulse's "Oldest" column).
    // null when Pulse didn't send it, so a shop is never wrongly skipped.
    function oldestWdOf(s) {
        let v = s.oldestWaitWd ?? s.oldestWd;
        if (v == null) {
            const k = Object.keys(s).find(x => /oldest/i.test(x) && s[x] != null && typeof s[x] !== 'object');
            if (k) v = s[k];
        }
        const n = parseFloat(v);
        return Number.isFinite(n) ? n : null;
    }

    function scList() {
        return [...new Set(state.shops.map(s => s.sc).filter(Boolean))].sort();
    }

    function filteredShops() {
        return state.sc === 'ALL' ? state.shops : state.shops.filter(s => s.sc === state.sc);
    }

    function shopById(id) {
        return state.shops.find(s => s.shopId === String(id));
    }

    ////////////////////////////////////////////////////////////
    // BACKLOG EXPORT (every shop from Pulse's Export Excel, instead of scrolling)
    ////////////////////////////////////////////////////////////

    // The PUDO Pickups export (sheet "PUDO Backlog") has every shop in one file, so
    // there's no need to open and scroll the backlog table. It has no route column,
    // so routes come from one request to today's routes board. Kept for the day in
    // this browser, so reopening the dashboard doesn't need the file again.
    const BACKLOG_KEY = 'pulseOpsExplorer.backlogExport';
    const idDigits = v => { const d = String(v ?? '').replace(/\D/g, '').replace(/^0+/, ''); return d || '0'; };

    async function readBacklogFiles(fileList) {
        const XLSX = await loadXlsx();
        const byId = new Map();
        const names = [];
        const oldParcels = [];
        for (const file of [...fileList]) {
            const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
            const ps = wb.SheetNames.find(n => /^waiting parcels/i.test(n));
            if (ps) {
                XLSX.utils.sheet_to_json(wb.Sheets[ps], { raw: false, defval: '' }).forEach(o => {
                    const g = re => { const k = Object.keys(o).find(k => re.test(k)); return k ? o[k] : ''; };
                    const wd = parseFloat(g(/^wait \(wd\)$|^wait/i));
                    if (!(wd >= 10)) return;
                    oldParcels.push({ tracking: String(g(/tracking/i)), store_id: String(g(/pudo ?id/i)), shop: String(g(/^shop$/i)),
                        service_centre: String(g(/service cent/i)).toUpperCase(), pickup_requested: String(g(/pickup requested/i)), wait_wd: wd, last_event: String(g(/last event/i)) });
                });
            }
            const sheet = wb.SheetNames.find(n => /pudo backlog/i.test(n));
            if (!sheet) throw new Error(`${file.name} has no "PUDO Backlog" sheet. Use Export Excel on the PUDO Pickups page.`);
            const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheet], { raw: true, defval: '' });
            const pick = (o, re) => { const k = Object.keys(o).find(k => re.test(k)); return k ? o[k] : ''; };
            rows.forEach(o => {
                const id = String(pick(o, /^pudo ?id$/i) || '').trim();
                if (!id) return;
                byId.set(id, {
                    pudoId: id,
                    name: String(pick(o, /^shop$/i) || '').trim(),
                    pickupFacility: String(pick(o, /service cent/i) || '').trim().toUpperCase(),
                    city: String(pick(o, /^city$/i) || '').trim(),
                    address: String(pick(o, /^address$/i) || '').trim(),
                    zip: String(pick(o, /^zip/i) || '').trim(),
                    waiting: num(pick(o, /^waiting$/i)),
                    warning: num(pick(o, /about to breach/i)),
                    breached: num(pick(o, /^breaching$/i)),
                    oldestWaitWd: pick(o, /oldest wait/i)
                });
            });
            names.push(file.name);
        }
        if (!byId.size) throw new Error('No shops found in that export.');
        return { names, shops: [...byId.values()], oldParcels };
    }

    // today's routes board -> shop id (digits) -> route, status, DSP. One request.
    async function boardRouteMap() {
        const mmdd = ctMMDD(new Date());
        const j = await queued(async () => {
            const wait = lastPulseHit + DSP_GAP_MS - Date.now();
            if (wait > 0) await sleep(wait);
            const res = await fetch(`${ORIGIN}/api/routes/board?day=${mmdd}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
            if (res.status === 401 || res.status === 403) throw new Error(LOGIN);
            if (!res.ok) throw new Error(`Pulse returned ${res.status} for the routes board`);
            return res.json();
        });
        const map = {};
        const rank = st => ({ PICKING_UP: 4, TO_BE_ACCEPTED: 3, NEW: 2, COMPLETED: 1 }[st] || 0);
        (j.routes || []).forEach(r => (r[14] || []).forEach(s => {
            const k = idDigits(s[0]);
            const cur = map[k];
            // a shop on several routes: prefer one with a driver, then the most active status
            const score = (r[2] ? 10 : 0) + rank(r[3]);
            if (!cur || score > cur.score) map[k] = { route: String(r[0]), status: String(r[3] || ''), dsp: dspName(r[1]), score };
        }));
        return map;
    }

    function applyBacklogExport(saved) {
        const routes = saved.routes || null;
        state.rawShops = saved.shops.map(s => {
            const r = routes ? routes[idDigits(s.pudoId)] : null;
            return Object.assign({}, s, routes
                ? { activeRouteName: r ? r.route : '', activeRouteStatus: r ? r.status : '', activeRouteFleet: r ? r.dsp : '' }
                : {});
        });
        state.loadedAt = new Date(saved.at);
        state.allShops = { total: state.rawShops.length, added: 0, fromTable: 0, fromExport: saved.names.join(' + '), routesAt: saved.routesAt || null, at: state.loadedAt };
        state.backlogExport = saved;
        deriveShops();
        saveSnapshot();
        try { top50Save(top50Lists()); } catch (e) { /* keep going */ }
    }

    // Any mix of the daily Pulse exports, recognised by their sheets:
    //   PUDO Pickups (sheet "PUDO Backlog")      -> shops, instead of Load all shops
    //   DropX-tickets (sheets Tickets, Comments) -> Tickets and Escalations tabs
    //   Shop delivery hours (Shops, By centre)   -> Shop hours tab
    async function loadExports(files) {
        const btn = $('exportBtn');
        if (btn) { btn.disabled = true; btn.textContent = 'Reading exports…'; }
        const done = [];
        try {
            const XLSX = await loadXlsx();
            const backlog = [], tickets = [], hours = [];
            for (const f of files) {
                const wb = XLSX.read(new Uint8Array(await f.arrayBuffer()), { type: 'array', sheets: undefined });
                const has = re => wb.SheetNames.some(n => re.test(n));
                if (has(/pudo backlog/i)) backlog.push(f);
                else if (has(/^tickets$/i)) tickets.push(f);
                else if (has(/^shops$/i) && has(/by cent/i)) hours.push({ f, wb });
                else throw new Error(`${f.name} isn't one of the exports this reads (PUDO Pickups, DropX-tickets or Shop delivery hours).`);
            }
            if (tickets.length) {
                await escLoad(tickets);
                if (escState.error) throw new Error(escState.error);
                // the Tickets tab lists the open tickets from the files loaded now (the Closed
                // export is skipped by status); Escalations keeps the merged history
                const XL = XLSX;
                const last = tickets[tickets.length - 1];
                const idSet = new Set();
                for (const f of tickets) {
                    const wb = XL.read(new Uint8Array(await f.arrayBuffer()), { type: 'array' });
                    const k = wb.SheetNames.find(n => /^tickets$/i.test(n));
                    XL.utils.sheet_to_json(wb.Sheets[k], { raw: false, defval: '' })
                        .filter(o => !/^closed/i.test(String(o[Object.keys(o).find(x => /^status$/i.test(x))] || '').trim()))
                        .forEach(o => { const id = String(o[Object.keys(o).find(x => /^ticket$/i.test(x))] || '').trim(); if (id) idSet.add(id); });
                }
                const ids = [...idSet];
                writeJson(TICKETS_X_KEY, { day: localDateKey(new Date()), at: Date.now(), name: last.name, ids });
                applyTicketsExport();
                done.push(`${ids.length} open tickets`);
            }
            if (hours.length) {
                applyHoursExport(readHours(XLSX, hours));
                writeJson(HOURS_KEY, state.hoursExport);
                done.push(`shop hours for ${state.hoursExport.shops.length} shops`);
            }
            if (backlog.length) {
                if (btn) btn.textContent = 'Reading backlog…';
                const { names, shops, oldParcels } = await readBacklogFiles(backlog);
                const saved = { day: localDateKey(new Date()), at: Date.now(), names, shops, oldParcels, routes: null, routesAt: null };
                applyBacklogExport(saved);
                render();
                if (btn) btn.textContent = 'Adding routes…';
                try {
                    saved.routes = await boardRouteMap();
                    saved.routesAt = Date.now();
                } catch (e) {
                    showError(new Error('Shops loaded, but routes could not be added: ' + e.message));
                }
                applyBacklogExport(saved);
                writeJson(BACKLOG_KEY, saved);
                done.push(`${shops.length} shops`);
            }
            render();
        } catch (err) {
            render();
            showError(err);
        }
        if (btn) { btn.disabled = false; btn.textContent = 'Load exports'; btn.title = done.length ? 'Last loaded: ' + done.join(', ') : btn.title; }
    }

    // TICKETS FROM THE EXPORT: same rows as the live Tickets page, but every open ticket,
    // and "responded" comes from whether the centre has replied in the comments.
    const TICKETS_X_KEY = 'pulseOpsExplorer.ticketsExport';
    function ticketsExportForToday() {
        const t = readJson(TICKETS_X_KEY);
        return t && t.day === localDateKey(new Date()) && (t.ids || []).length && escState.data ? t : null;
    }
    function applyTicketsExport() {
        const t = ticketsExportForToday();
        if (!t) return false;
        const ids = new Set(t.ids);
        const lastC = {};
        escState.data.comments.forEach(c => { if (c.when != null && ids.has(c.ticket) && (lastC[c.ticket] == null || c.when > lastC[c.ticket])) lastC[c.ticket] = c.when; });
        const rows = escState.rows.filter(r => ids.has(r.ticket)).map(r => finishTicket({
            ticket: r.ticket, shopId: r.point, shopName: r.shop, sc: r.sc, type: r.type,
            raisedTs: r.landed != null ? londonInstant(r.landed) : (r.raised != null ? londonInstant(r.raised) : null),
            status: r.status, with: r.withWho, assignee: r.assignee || 'Unassigned',
            sla: r.first != null ? 'Responded' : (r.sla || ''),
            activityTs: lastC[r.ticket] != null ? londonInstant(lastC[r.ticket]) : null
        }));
        state.tickets = { rows, source: 'export', file: t.name, at: new Date(t.at), error: null };
        indexTickets();
        return true;
    }

    // SHOP DELIVERY HOURS EXPORT
    const HOURS_KEY = 'pulseOpsExplorer.hoursExport';
    function readHours(XLSX, list) {
        const shops = [], centres = [];
        let period = '';
        const names = [];
        list.forEach(({ f, wb }) => {
            const sheet = re => { const k = wb.SheetNames.find(n => re.test(n)); return k ? XLSX.utils.sheet_to_json(wb.Sheets[k], { raw: true, defval: '' }) : []; };
            shops.push(...sheet(/^shops$/i));
            centres.push(...sheet(/by cent/i));
            const about = sheet(/^about$/i);
            if (about.length && !period) {
                const row = about.find(o => /period|from|days|range/i.test(String(Object.values(o)[0])));
                if (row) period = Object.values(row).slice(0, 2).join(': ');
            }
            names.push(f.name);
        });
        const idKey = shops.length ? Object.keys(shops[0]).find(k => /pudo ?id/i.test(k)) : null;
        const seen = new Set();
        const uniq = idKey ? shops.filter(o => { const k = String(o[idKey]); if (seen.has(k)) return false; seen.add(k); return true; }) : shops;
        const cseen = new Set();
        const cuniq = centres.filter(o => { const k = JSON.stringify(o); if (cseen.has(k)) return false; cseen.add(k); return true; });
        return { day: localDateKey(new Date()), at: Date.now(), names, period, shops: uniq, centres: cuniq };
    }
    function applyHoursExport(h) { state.hoursExport = h; }
    function hoursExportForToday() {
        const h = readJson(HOURS_KEY);
        return h && (h.shops || []).length ? h : null; // covers the last 7 days, so an older file is still useful
    }

    function viewHours() {
        const h = state.hoursExport;
        if (!h) {
            return el('div', { class: 'panel empty' },
                el('p', null, 'Use Load exports with the Shop delivery hours export (Export Excel on the shop delivery hours page) for your centres.'),
                el('p', null, 'It shows, per shop, how many deliveries landed inside opening hours, outside them, on closed days, and left outside.'));
        }
        const pctTxt = v => typeof v === 'number' ? (v <= 1 ? (v * 100).toFixed(1) + '%' : v.toFixed(1) + '%') : String(v ?? '');
        const isPct = k => /share|%/i.test(k);
        const fmt = (k, v) => isPct(k) ? pctTxt(v) : (typeof v === 'number' ? v.toLocaleString() : String(v ?? ''));
        const scKey = h.shops.length ? Object.keys(h.shops[0]).find(k => /^centre$|service cent/i.test(k)) : null;
        const cKey = h.centres.length ? Object.keys(h.centres[0]).find(k => /^centre$|service cent/i.test(k)) : null;
        const sortKey = h.shops.length ? (Object.keys(h.shops[0]).find(k => /^left outside$/i.test(k)) || Object.keys(h.shops[0]).find(k => /outside hours/i.test(k))) : null;
        const hs = state.hoursSort || (state.hoursSort = { key: sortKey, desc: true });
        const q = (state.q || '').trim().toLowerCase();
        let rows = h.shops.filter(o => (state.sc === 'ALL' || !scKey || o[scKey] === state.sc)
            && (!q || Object.values(o).some(v => String(v).toLowerCase().includes(q))));
        if (hs.key) rows = rows.slice().sort((a, b) => {
            const x = a[hs.key], y = b[hs.key];
            const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y));
            return hs.desc ? -c : c;
        });
        const cols = h.shops.length ? Object.keys(h.shops[0]) : [];
        const LIMIT = 400;
        const centres = h.centres.filter(o => state.sc === 'ALL' || !cKey || o[cKey] === state.sc);
        const ccols = h.centres.length ? Object.keys(h.centres[0]) : [];
        const csv = () => downloadCsv(`Shop_hours_${ctISO(new Date())}.csv`, cols, rows.map(o => cols.map(k => isPct(k) ? pctTxt(o[k]) : o[k])));
        return el('div', null,
            el('div', { class: 'toolbar' },
                el('span', { class: 'sub', text: `${h.names.join(' + ')} · loaded ${fmtDateTime(new Date(h.at))}${h.period ? ' · ' + h.period : ''}` }),
                el('span', { class: 'spacer' }),
                el('button', { class: 'btn', onclick: csv }, 'Download CSV')),
            centres.length ? el('section', { class: 'panel', style: 'margin-bottom:14px' }, el('h2', null, 'By centre'),
                el('div', { class: 'tablewrap' }, el('table', null,
                    el('thead', null, el('tr', null, ccols.map(k => el('th', { style: 'cursor:default', text: k })))),
                    el('tbody', null, centres.map(o => el('tr', null, ccols.map(k => el('td', { text: fmt(k, o[k]) })))))))) : null,
            el('section', { class: 'panel' }, el('h2', null, 'Shops', el('small', { text: `${rows.length} shops${rows.length > LIMIT ? `, first ${LIMIT} shown (search to narrow)` : ''} · click a heading to sort` })),
                el('div', { class: 'tablewrap' }, el('table', null,
                    el('thead', null, el('tr', null, cols.map(k => el('th', {
                        onclick: () => { if (hs.key === k) hs.desc = !hs.desc; else { hs.key = k; hs.desc = true; } renderView(); }
                    }, k, hs.key === k ? el('span', { class: 'sortmark', text: hs.desc ? ' ▼' : ' ▲' }) : null)))),
                    el('tbody', null, rows.slice(0, LIMIT).map(o => el('tr', null, cols.map(k => {
                        if (scKey && /pudo ?id/i.test(k)) return el('td', null, el('a', { class: 'shoplink', target: '_blank', rel: 'noopener', href: `${ORIGIN}/pudo-points/${encodeURIComponent(o[k])}`, text: o[k] }));
                        return el('td', { text: fmt(k, o[k]) });
                    }))))))));
    }

    async function refreshExportRoutes() {
        const saved = state.backlogExport;
        if (!saved) return;
        saved.routes = await boardRouteMap();
        saved.routesAt = Date.now();
        applyBacklogExport(saved);
        writeJson(BACKLOG_KEY, saved);
    }

    function clearBacklogExport() {
        state.backlogExport = null;
        try { localStorage.removeItem(BACKLOG_KEY); } catch (e) { /* ignore */ }
        loadShops(true).then(render).catch(showError);
    }

    function savedBacklogForToday() {
        const saved = readJson(BACKLOG_KEY);
        return saved && saved.day === localDateKey(new Date()) && (saved.shops || []).length ? saved : null;
    }

    ////////////////////////////////////////////////////////////
    // GET EXPORTS FROM PULSE (press Export Excel on each page for you)
    ////////////////////////////////////////////////////////////

    // Each page opens in a hidden frame inside this Pulse tab, the dashboard presses its
    // Export Excel button, and catches the file before it downloads. One page at a time,
    // through the same request queue as everything else.
    const EXPORT_PAGES = [
        { key: 'backlog', path: '/pudo-waiting', label: 'PUDO Pickups' },
        // Tickets: one export from the All open tab and one from the Closed tab; they're merged
        { key: 'tickets-open', path: '/tickets', label: 'Tickets (All open)', tab: /^\s*all open\s*[\d,]+\s*$/i, tabName: 'All open' },
        { key: 'tickets-closed', path: '/tickets', label: 'Tickets (Closed)', tab: /^\s*closed\s*[\d,]+\s*$/i, tabName: 'Closed' },
        { key: 'hours', path: '/shop-delivery-hours', label: 'Shop delivery hours' }
    ];
    const EXPORT_BTN_RE = /export(\s+(to\s+)?(excel|xlsx))?|download(\s+(excel|xlsx))?/i;

    function findExportButton(d) {
        if (!d) return null;
        const cands = [...d.querySelectorAll('button, a, [role=button]')]
            .filter(b => EXPORT_BTN_RE.test((b.textContent || '') + ' ' + (b.getAttribute('title') || '') + ' ' + (b.getAttribute('aria-label') || '')));
        // prefer one that mentions Excel
        return cands.find(b => /excel|xlsx/i.test(b.textContent + ' ' + (b.title || ''))) || cands[0] || null;
    }

    // Pulse won't load inside a frame, so the exports run in one small Pulse window
    // that steps through the pages and closes when done.
    function waitForPage(pw, path, ms = 30000) {
        return new Promise((resolve, reject) => {
            const end = Date.now() + ms;
            const tick = () => {
                let d = null;
                try { d = pw.document; } catch (e) { /* mid-navigation */ }
                if (pw.closed) return reject(new Error('the export window was closed'));
                try {
                    if (d && d.readyState === 'complete' && pw.location.pathname.replace(/\/$/, '') === path) return resolve(d);
                    if (d && /login|sign-?in|auth/i.test(pw.location.pathname)) return reject(new Error(LOGIN));
                } catch (e) { /* not readable yet */ }
                if (Date.now() > end) return reject(new Error('the page took too long to open'));
                setTimeout(tick, 300);
            };
            tick();
        });
    }

    function grabExport(pw, page) {
        return queued(async () => {
            pw.location.href = ORIGIN + page.path;
            await sleep(500);
            const d0 = await waitForPage(pw, page.path);
            const doc = () => { try { return pw.document; } catch (e) { return d0; } };
            let btn = null;
            for (let t = 0; t < 40 && !(btn = findExportButton(doc())); t++) await sleep(500);
            if (!btn) throw new Error(`couldn't find an Export button on the page`);
            await sleep(800); // let the page finish loading its data

            // switch to a status tab first (Tickets: All open, then Closed)
            let expected = null;
            if (page.tab) {
                const findTab = () => [...doc().querySelectorAll('[role=tab], button, a, li, div, span')]
                    .filter(x => page.tab.test(x.textContent || '') && (x.textContent || '').length < 40)
                    .sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)
                    .map(x => x.closest('[role=tab], button, a') || x)[0] || null;
                let tab = null;
                for (let t = 0; t < 20 && !(tab = findTab()); t++) await sleep(500);
                if (!tab) throw new Error(`couldn't find the "${page.tabName}" tab`);
                const m = (tab.textContent || '').replace(/,/g, '').match(/(\d+)\s*$/);
                if (m) expected = +m[1];
                tab.click();
                await sleep(3000); // let the list reload for that tab
                btn = findExportButton(doc()) || btn;
            }

            const w = pw;
            let got = null;
            const take = v => { if (!got) got = v; };
            const origCreate = w.URL.createObjectURL.bind(w.URL);
            w.URL.createObjectURL = b => { if (b && typeof b.size === 'number' && b.size > 0) take({ blob: b }); return origCreate(b); };
            const origClick = w.HTMLAnchorElement.prototype.click;
            w.HTMLAnchorElement.prototype.click = function () {
                if (this.hasAttribute('download') || /\.xlsx|export|download/i.test(this.href)) {
                    take({ href: this.href, name: this.getAttribute('download') || '' });
                    return; // don't save it to Downloads
                }
                return origClick.call(this);
            };
            const origFetch = w.fetch.bind(w);
            w.fetch = (...args) => origFetch(...args).then(res => {
                const ct = res.headers.get('content-type') || '';
                const cd = res.headers.get('content-disposition') || '';
                if (/spreadsheet|excel|octet-stream/i.test(ct) || /attachment/i.test(cd)) {
                    const m = cd.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i);
                    res.clone().blob().then(b => take({ blob: b, name: m ? decodeURIComponent(m[1]) : '' })).catch(() => {});
                }
                return res;
            });
            const origOpen = w.open;
            w.open = (u, ...rest) => { if (u) { take({ href: String(u) }); return null; } return origOpen.call(w, u, ...rest); };
            if (btn.tagName === 'A' && btn.href && !/^javascript:/i.test(btn.href) && !btn.href.endsWith('#')) {
                take({ href: btn.href, name: btn.getAttribute('download') || '' });
            } else {
                btn.click();
            }
            for (let t = 0; t < 120 && !got; t++) {
                await sleep(500);
                if (t === 3 && !got) {
                    const opt = [...doc().querySelectorAll('[role=menuitem], [role=option], button, a')]
                        .find(b => b !== btn && /excel|xlsx/i.test(b.textContent || ''));
                    if (opt) opt.click();
                }
            }
            if (!got) throw new Error('pressed Export but no file came back within a minute');

            let blob = got.blob;
            if (!blob && got.href) {
                const res = await origFetch(got.href, { credentials: 'same-origin' });
                if (res.status === 429 || res.status === 503) throw new Error('Pulse says access is temporarily limited. Try again after the hour.');
                if (!res.ok) throw new Error(`Pulse returned ${res.status} for the export`);
                blob = await res.blob();
            }
            const buf = new Uint8Array(await blob.arrayBuffer());
            const name = got.name ? (page.tab ? got.name.replace(/(\.xlsx)?$/i, `-${page.key}.xlsx`) : got.name) : `${page.key}-${localDateKey(new Date())}.xlsx`;
            let warning = '';
            if (expected) {
                try {
                    const XLSX = await loadXlsx();
                    const wb = XLSX.read(buf, { type: 'array' });
                    const k = wb.SheetNames.find(n => /^tickets$/i.test(n)) || wb.SheetNames[0];
                    const n = XLSX.utils.sheet_to_json(wb.Sheets[k], { defval: '' }).length;
                    if (n < expected * 0.95) warning = `the export has ${n} tickets but the ${page.tabName} tab says ${expected}`;
                } catch (e) { /* counting is only a check */ }
            }
            return { name, warning, lastModified: Date.now(), arrayBuffer: async () => buf.buffer.slice(0) };
        });
    }

    async function grabExports() {
        if (state.grabbing) return;
        state.grabbing = true;
        const btn = $('allShopsBtn');
        const files = [], failed = [];
        // opened straight from the click so the browser allows it
        const pw = state.win.open('about:blank', 'pulseOpsExports', 'width=900,height=650');
        if (!pw) {
            state.grabbing = false;
            showError(new Error('The browser blocked the export window. Allow pop-ups for Pulse and try again.'));
            return;
        }
        try { state.win.focus(); } catch (e) { /* ignore */ }
        try {
            for (const page of EXPORT_PAGES) {
                if (btn) { btn.disabled = true; btn.textContent = `Exporting ${page.label}…`; }
                try { const f = await grabExport(pw, page); files.push(f); if (f.warning) failed.push(`${page.label}: ${f.warning}`); }
                catch (e) { failed.push(`${page.label}: ${e.message}`); }
            }
            try { pw.close(); } catch (e) { /* ignore */ }
            if (files.length) await loadExports(files);
            if (failed.length) showError(new Error('Some exports could not be fetched automatically — use Load exports for those. ' + failed.join(' · ')));
        } finally {
            try { if (!pw.closed) pw.close(); } catch (e) { /* ignore */ }
            state.grabbing = false;
            if (btn) { btn.disabled = false; btn.textContent = 'Get all exports'; }
            renderHeader();
        }
    }

    ////////////////////////////////////////////////////////////
    // STORES (laid out like the DSP dashboards' Stores tab)
    ////////////////////////////////////////////////////////////

    // a shop with parcels waiting and no route for today
    function noRouteToday(r) {
        if (r.waiting <= 0) return false;
        if (r.route === '' && r['raw.activeRouteName'] === undefined) return false; // route not known
        return !r.route || isStaleRoute(r.route);
    }
    const locationOf = r => [r['raw.address'], r.city, r['raw.zip']].filter(Boolean).join(' · ');

    function myRouteCell(r) {
        if (r.route && !isStaleRoute(r.route)) {
            return el('span', null, el('span', { class: 'route', text: r.route }),
                /TO_BE_ACCEPTED/.test(r.routeStatus || '') ? [' ', el('span', { class: 'pill wait', text: 'not accepted' })] : null);
        }
        return el('span', null, el('span', { class: 'offroute', text: 'Not on route' }), r.route ? el('span', { class: 'prev', text: 'last: ' + r.route }) : null);
    }
    function myTicketCell(r) {
        const t = shopTickets(r.shopId)[0];
        if (!t) return '';
        const kind = /removal/i.test(t.type) ? 'removal' : /closure|close/i.test(t.type) ? 'closure' : 'other';
        return el('span', null, el('span', { class: 'pill ' + kind, text: String(t.type || 'ticket').replace(/_/g, ' ') }), ' ', t.ticket || '', t.status ? el('span', { class: 'prev', text: t.status }) : null);
    }
    function simpleTable(cols, rows, rowClass) {
        if (!rows.length) return el('div', { class: 'tablewrap' }, el('div', { class: 'empty', text: 'Nothing here for this filter.' }));
        return el('div', { class: 'tablewrap' }, el('table', null,
            el('thead', null, el('tr', null, cols.map(c => el('th', { class: c.num ? 'num' : null, style: 'cursor:default', text: c.h })))),
            el('tbody', null, rows.map(r => el('tr', { class: rowClass ? rowClass(r) : null }, cols.map(c => el('td', { class: c.num ? 'num' : null }, c.f ? c.f(r) : (r[c.k] ?? ''))))))));
    }
    function storeSearchBox(ph) {
        const i = el('input', { type: 'search', placeholder: ph, value: state.q || '', 'aria-label': ph, style: 'min-width:260px' });
        i.addEventListener('input', () => {
            state.q = i.value;
            const pos = i.selectionStart;
            renderView();
            const n = state.doc.querySelector('#view input[type=search]');
            if (n) { n.focus(); n.setSelectionRange(pos, pos); }
        });
        return i;
    }

    // Top 50 carry-over: shops on each centre's top 50 yesterday that are still on it today.
    // Shown at the top of Stores and Regional data.
    function carryOverPanel(full) {
        if (!state.shops.length) return null;
        const lists = top50Lists();
        const hist = top50Save(lists) || readJson(TOP50_KEY);
        const centres = Object.keys(lists).filter(sc => regionWide() || state.sc === 'ALL' || sc === state.sc);
        const comp = centres.map(sc => ({ sc, c: top50Compare(hist, sc, lists[sc]) }));
        const earlierIn = el('input', { type: 'file', accept: '.xlsx,.xls,.json', multiple: true, hidden: true,
            onchange: e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) top50LoadEarlier(f).then(render).catch(showError); } });
        const loadBtn = el('button', { class: 'btn sm', onclick: () => earlierIn.click(), title: "Yesterday's PUDO Pickups export (any centres) or yesterday's dqa_….json" }, "Load yesterday's list");
        const anyPrev = comp.some(x => x.c.prevDay);
        const partial = !state.allShops && state.shops.length >= 100;
        if (!anyPrev) {
            return el('section', { class: 'panel carry', style: 'margin-bottom:14px' },
                el('h2', null, 'Top 50 carry-over', el('small', { text: 'shops still on the top 50 from the day before' })),
                el('p', { class: 'sub', style: 'margin:0 0 8px' }, "There's no list from yesterday in this browser yet. Today's list is saved now, so from tomorrow this fills in on its own. To see it today, load yesterday's PUDO Pickups export or yesterday's DQA file (dqa_….json). ", loadBtn, earlierIn));
        }
        const prevDay = comp.find(x => x.c.prevDay).c.prevDay;
        const when = prevDay === localDateKey(new Date(Date.now() - 864e5)) ? 'yesterday' : prevDay;
        const carried = [];
        comp.forEach(({ sc, c }) => c.rows.filter(r => r.repeat).forEach(r => carried.push(Object.assign({ rank: r.rank, streak: r.streak, prevRank: r.p.rank, prevBreached: r.p.breached }, r.s))));
        carried.sort((a, b) => b.streak - a.streak || b.breached - a.breached);
        const total = comp.reduce((t, x) => t + x.c.rows.length, 0);
        // on its own page: click a centre tile to filter, and the search box narrows the list
        const pick = regionWide() ? state.carrySc : null;
        const q = (state.q || '').trim().toLowerCase();
        const listed = carried.filter(r => (!pick || r.sc === pick) && (!q || [r.shopId, r.store, r.route].some(x => String(x || '').toLowerCase().includes(q))));
        const LIMIT = full ? Infinity : 25;
        return el('section', { class: 'panel carry', style: 'margin-bottom:14px' },
            el('h2', null, 'Top 50 carry-over', el('small', { text: `${carried.length} of ${total} shops on today's top 50 were also on it ${when}` }), ' ', loadBtn, earlierIn),
            partial ? el('p', { class: 'sub', style: 'margin:0 0 8px', text: 'Only the first 100 shops are loaded. Get all exports for complete lists.' }) : null,
            centres.length > 1 ? el('div', { class: 'reptiles' }, comp.map(({ sc, c }) => {
                const n = c.rows.filter(r => r.repeat).length, long = c.rows.filter(r => r.streak >= 3).length;
                return el('button', { class: 'rtile', 'aria-pressed': String(regionWide() && state.carrySc === sc), onclick: () => { if (regionWide()) state.carrySc = state.carrySc === sc ? null : sc; else state.sc = sc; render(); } },
                    el('b', { text: sc }),
                    el('span', { class: n ? 'badtext' : null, text: c.prevDay ? `${n} of ${c.rows.length} carried over` : 'no list yesterday' }),
                    long ? el('span', { text: `${long} on 3+ days` }) : null);
            })) : null,
            carried.length ? simpleTable([
                { h: '#', k: 'rank', num: true }, { h: 'Store ID', k: 'shopId' }, { h: 'Store', f: r => shopCell(r) }, { h: 'SC', k: 'sc' },
                { h: 'Breaching', k: 'breached', num: true }, { h: 'Yesterday', num: true, f: r => `#${r.prevRank} · ${r.prevBreached}` },
                { h: 'Days on list', num: true, f: r => el('span', { class: r.streak >= 3 ? 'badtext' : null, text: r.streak }) },
                { h: 'Route', f: myRouteCell }, { h: 'Open ticket', f: myTicketCell }
            ], listed.slice(0, LIMIT), r => r.streak >= 3 ? 'pri' : null) : null,
            carried.length > LIMIT ? el('p', { class: 'sub', style: 'margin:8px 0 0' }, `Showing the ${LIMIT} longest-running. `,
                el('button', { class: 'linkbtn', onclick: () => { state.myStores = 'breaching'; goTo('stores')(); } }, `See all ${carried.length} in Stores → Breaching (top 50)`)) : null);
    }

    function viewCarry() {
        if (!state.shops.length) return el('div', { class: 'panel empty' }, el('button', { class: 'btn primary', onclick: grabExports }, 'Get all exports'), ' to load every shop first.');
        return el('div', null, carryOverPanel(true),
            el('p', { class: 'sub', text: "Each centre's top 50 by breaching parcels, compared with the list saved yesterday. Rows in amber have been on the list 3 days or more." }));
    }

    function viewMyStores() {
        const shops = filteredShops();
        const lists = top50Lists();
        const hist = top50Save(lists) || readJson(TOP50_KEY);
        // top 50 per centre, repeats from the day before first
        const top = [];
        Object.keys(lists).filter(sc => state.sc === 'ALL' || sc === state.sc).forEach(sc => {
            const c = top50Compare(hist, sc, lists[sc]);
            c.rows.sort((a, b) => (b.repeat - a.repeat) || (b.streak - a.streak) || (a.rank - b.rank));
            c.rows.forEach(x => top.push(Object.assign({ rank: x.rank, repeat: x.repeat, streak: x.streak, prevDay: c.prevDay, prevRank: x.p ? x.p.rank : null }, x.s)));
        });
        const hasPrev = top.some(r => r.prevDay);
        const byBreach = (a, b) => b.breached - a.breached || b.waiting - a.waiting;
        const base = [
            { h: 'Store ID', k: 'shopId' }, { h: 'Store', f: r => shopCell(r) }, { h: 'Location', f: locationOf }, { h: 'SC', k: 'sc' },
            { h: 'Backlog', k: 'waiting', num: true }, { h: 'Breaching', k: 'breached', num: true }, { h: 'Route', f: myRouteCell }, { h: 'Open ticket', f: myTicketCell }
        ];
        const views = {
            breaching: ['Breaching (top 50)', top, [{ h: '#', k: 'rank', num: true }, ...base,
                ...(hasPrev ? [{ h: 'Repeat', f: r => r.repeat ? el('span', { class: 'pill' + (r.streak >= 3 ? ' removal' : ' wait'), text: r.streak >= 3 ? `${r.streak} days` : 'repeat' }) : el('span', { class: 'prev', text: 'new' }) }] : [])]],
            about: ['About to breach', shops.filter(r => r.warning > 0).sort((a, b) => b.warning - a.warning || b.waiting - a.waiting),
                [...base.slice(0, 5), { h: 'About to breach', k: 'warning', num: true }, base[5], base[6], base[7]]],
            noroute: ['No route today', shops.filter(noRouteToday).sort(byBreach),
                [...base.slice(0, 6), { h: 'About', k: 'warning', num: true }, { h: 'Oldest (wd)', num: true, f: r => el('span', { class: r.oldestWd >= 10 ? 'offroute' : null, text: r.oldestWd ?? '' }) }, base[6], base[7]]],
            old: ['Waiting 10+ days', shops.filter(r => r.oldestWd != null && r.oldestWd >= 10).sort((a, b) => b.oldestWd - a.oldestWd),
                [...base.slice(0, 6), { h: 'Oldest (wd)', k: 'oldestWd', num: true }, base[6], base[7]]]
        };
        const v = views[state.myStores] ? state.myStores : 'breaching';
        const [, rows, cols] = views[v];
        const q = (state.q || '').trim().toLowerCase();
        const shown = q ? rows.filter(r => [r.shopId, r.store, locationOf(r), r.route, r.dsp].some(x => String(x || '').toLowerCase().includes(q))) : rows;
        const earlierIn = el('input', { type: 'file', accept: '.xlsx,.xls', multiple: true, hidden: true,
            onchange: e => { const f = [...e.target.files]; e.target.value = ''; if (f.length) top50LoadEarlier(f).then(render).catch(showError); } });
        const partial = !state.allShops && state.shops.length >= 100;
        return el('div', null,
            carryOverPanel(),
            partial ? el('div', { class: 'banner' }, 'Pulse sent only the first 100 shops. ',
                el('button', { class: 'btn sm', onclick: grabExports }, 'Get all exports'), ' for every shop.') : null,
            el('div', { class: 'toolbar' },
                el('div', { class: 'seg', role: 'group', 'aria-label': 'Store list' }, Object.entries(views).map(([k, [label, r]]) =>
                    el('button', { 'aria-pressed': String(v === k), onclick: () => { state.myStores = k; render(); } }, `${label} (${r.length})`))),
                storeSearchBox('Search store, ID, location or route')),
            v === 'breaching' ? el('p', { class: 'sub' }, hasPrev
                ? `Each centre's top 50 by breaching parcels. Shops that were also on the list ${top.find(r => r.prevDay).prevDay === localDateKey(new Date(Date.now() - 864e5)) ? 'yesterday' : 'on ' + top.find(r => r.prevDay).prevDay} come first: ${top.filter(r => r.repeat).length} of ${top.length}. `
                : "Each centre's top 50 by breaching parcels. Repeats from the day before show once there's an earlier list: ",
                hasPrev ? null : el('button', { class: 'btn sm', onclick: () => earlierIn.click() }, "Load yesterday's backlog export"), earlierIn) : null,
            simpleTable(cols, shown, r => shopTickets(r.shopId).length ? 'ticket' : (v === 'breaching' && r.repeat && r.streak >= 3 ? 'pri' : null)));
    }

    ////////////////////////////////////////////////////////////
    // DAILY HISTORY (for the Trend tab)
    ////////////////////////////////////////////////////////////

    function saveSnapshot() {
        const history = readJson(HISTORY_KEY);
        const snap = {};
        const add = (key, r) => {
            const t = snap[key] || (snap[key] = { waiting: 0, atRisk: 0, critical: 0, unrouted: 0, priority: 0 });
            t.waiting += r.waiting;
            t.atRisk += r.atRisk;
            t.critical += r.critical ? 1 : 0;
            t.unrouted += r.unrouted ? 1 : 0;
            t.priority += r.priority ? 1 : 0;
        };
        state.shops.forEach(r => { add('ALL', r); add(r.sc, r); });
        history[localDateKey(new Date())] = snap;
        const keep = Object.keys(history).sort().slice(-30);
        const trimmed = {};
        keep.forEach(k => { trimmed[k] = history[k]; });
        writeJson(HISTORY_KEY, trimmed);
    }

    ////////////////////////////////////////////////////////////
    // PARCELS (one Pulse page per shop, loaded gently)
    ////////////////////////////////////////////////////////////

    const PARCEL_HINT = /track|barcode|parcel|package|shipment|awb|label/i;

    function parcelArrayFor(shopId) {
        const c = state.parcels[shopId];
        if (!c || !c.arrays) return null;
        return bestArray(c.arrays, settings.parcelKey, PARCEL_HINT, ['shops']);
    }

    function parcelCount(shopId) {
        const c = state.parcels[shopId];
        if (!c || c.error) return '';
        const a = parcelArrayFor(shopId);
        return a ? a.rows.length : 0;
    }

    function parcelScopeShops(scope) {
        const rows = filteredShops();
        if (scope === 'critical') return rows.filter(s => s.critical);
        if (scope === 'priority') return rows.filter(s => s.priority);
        if (scope === 'unrouted') return rows.filter(s => s.unrouted);
        return rows.filter(s => s.waiting > 0);
    }

    // Loads one Pulse page per shop, gently: parcels from /pudo-waiting/{id},
    // last-pickup details from /pudo-points/{id}. Only one job runs at a time.
    async function loadPages(kind, list, jumpTab) {
        list = list.filter(Boolean);
        if (!list.length) return;
        if (state.job) {
            state.win.alert('Pulse pages are already loading. Cancel that first, or wait for it to finish.');
            return;
        }
        if (jumpTab) {
            state.tab = jumpTab;
            if (list.length === 1 && kind === 'parcels') setSearch(list[0].shopId);
        }
        const job = state.job = { kind, cancel: false, done: 0, total: list.length, failed: 0, note: '' };
        render();

        for (const s of list) {
            if (job.cancel) break;
            const id = encodeURIComponent(s.shopId);
            try {
                if (kind === 'parcels') {
                    const html = await getHtml(`/pudo-waiting/${id}`);
                    state.parcels[s.shopId] = { arrays: findArrays(html), at: new Date() };
                } else {
                    const html = await getHtml(`/pudo-points/${id}`);
                    state.details[s.shopId] = Object.assign(parseShopPage(html), { at: new Date() });
                    if (state.details[s.shopId].error) job.failed++;
                }
            } catch (e) {
                const rec = { arrays: [], error: e.message, at: new Date() };
                if (kind === 'parcels') state.parcels[s.shopId] = rec;
                else state.details[s.shopId] = rec;
                job.failed++;
                if (e.message === LOGIN) { job.note = LOGIN; break; }
            }
            job.done++;
            renderSoon();
        }

        state.job = null;
        state.lastJob = job;
        render();
    }

    const loadParcelsFor = (list, jump) => loadPages('parcels', list, jump ? 'parcels' : null);
    const loadDetailsFor = list => loadPages('details', list, null);

    function etaText(count) {
        const secs = Math.ceil(count * (settings.delayMs + 700) / 1000);
        return secs > 90 ? `about ${Math.ceil(secs / 60)} min` : `about ${secs} sec`;
    }

    function jobProgress(kind) {
        const job = state.job && state.job.kind === kind ? state.job : null;
        const last = state.lastJob && state.lastJob.kind === kind ? state.lastJob : null;
        if (job) {
            return el('div', { style: 'margin-bottom:12px' },
                el('div', { class: 'sub', text: `Loading ${job.done} of ${job.total} shops…` }),
                el('div', { class: 'progress' }, el('div', { style: `width:${Math.round(100 * job.done / job.total)}%` })));
        }
        if (last) {
            return el('p', {
                class: 'sub',
                text: `Last load: ${last.done} of ${plural(last.total, 'shop')}${last.cancel ? ' (cancelled)' : ''}` +
                    `${last.failed ? `, ${last.failed} failed` : ''}. ${last.note}`
            });
        }
        return null;
    }

    ////////////////////////////////////////////////////////////
    // SHOP PAGE: MOST RECENT PICKUP, VISITS, OPENING HOURS
    // Reads the data Pulse embeds in the page first, then falls back
    // to the visible text ("Most recent pickup  Fri, 13 Nov 2026 10:20 ...").
    ////////////////////////////////////////////////////////////

    const MONTHS = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const DAY = '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)';
    const DATE_LONG = new RegExp(DAY + '[a-z]*,?\\s+(\\d{1,2})\\s+([A-Za-z]{3,9})\\.?\\s+(\\d{4}),?\\s+(\\d{1,2}):(\\d{2})');
    const HOURS_PART = `${DAY}(?:\\s*[–-]\\s*${DAY})?\\s+(?:\\d{1,2}:\\d{2}\\s*[–-]\\s*\\d{1,2}:\\d{2}|closed)`;
    const HOURS_RE = new RegExp(`(${HOURS_PART}(?:\\s*[·,;]\\s*${HOURS_PART})*)`, 'i');
    const PICKUP_STATUS_RE = /\b(picking up|picked up|completed|complete|in progress|en route|failed|missed|scheduled|planned|cancelled|canceled|arrived|done)\b/gi;

    function textOf(html) {
        return html
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, ' ')
            .replace(/&nbsp;/g, ' ')
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&quot;/g, '"')
            .replace(/&#x([0-9a-f]+);/gi, (m, h) => String.fromCodePoint(parseInt(h, 16)))
            .replace(/&#(\d+);/g, (m, d) => String.fromCodePoint(Number(d)))
            .replace(/&amp;/g, '&')
            .replace(/\s+/g, ' ')
            .trim();
    }

    function flightStrings(flight) {
        const out = [];
        const re = /"((?:[^"\\]|\\.)*)"/g;
        let m;
        while ((m = re.exec(flight))) {
            try { out.push(JSON.parse('"' + m[1] + '"')); } catch (e) { /* skip */ }
        }
        return out.join(' ').replace(/\s+/g, ' ');
    }

    function textSources(html) {
        return [textOf(html), flightStrings(flightText(html))].filter(t => t && t.length > 20);
    }

    function findObjectByKey(text, keyRe) {
        const re = /"([A-Za-z0-9_]+)"\s*:\s*\{/g;
        let m;
        while ((m = re.exec(text))) {
            if (!keyRe.test(m[1])) continue;
            const raw = sliceBalanced(text, m.index + m[0].length - 1);
            if (!raw) continue;
            try { return JSON.parse(raw); } catch (e) { /* keep looking */ }
        }
        return null;
    }

    function findNumberByKey(text, keyRe) {
        const re = /"([A-Za-z0-9_]+)"\s*:\s*(\d+(?:\.\d+)?)/g;
        let m;
        while ((m = re.exec(text))) if (keyRe.test(m[1])) return Number(m[2]);
        return null;
    }

    function longDateTs(m) {
        const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
        if (mon == null) return null;
        return new Date(Number(m[3]), mon, Number(m[1]), Number(m[4]), Number(m[5])).getTime();
    }

    function parseShopPage(html) {
        const out = {};
        const flight = flightText(html);

        // 1) embedded data, if Pulse sends a "most recent pickup" object
        const obj = flight && findObjectByKey(flight, /^(most)?_?(recent|last|latest)_?(successful)?_?pick_?up$|^lastVisit$/i);
        if (obj) {
            const f = flatten(obj);
            const keys = Object.keys(f);
            const pick = re => keys.find(k => re.test(k) && f[k] != null && f[k] !== '');
            const tk = pick(/(at|time|date|completed|started|timestamp)$/i);
            if (tk) out.ts = fmtWhen(f[tk]).ts;
            const ck = keys.find(k => /collected|parcel.?count|^count$/i.test(k) && Number.isFinite(Number(f[k])));
            if (ck) out.collected = num(f[ck]);
            const sk = pick(/status|state/i);
            if (sk) out.status = String(f[sk]);
            const rk = pick(/route/i);
            if (rk) out.route = String(f[rk]);
            const dk = pick(/fleet|dsp|carrier|partner/i);
            if (dk) out.dsp = String(f[dk]);
        }
        if (flight) {
            const visits = findNumberByKey(flight, /^(visits|visitCount|totalVisits|routeStops)$/i);
            if (visits != null) out.visits = visits;
            const failed = findNumberByKey(flight, /^(failed|failedVisits|failedCount|failures)$/i);
            if (failed != null) out.failed = failed;
            const okVisits = findNumberByKey(flight, /^(collectedVisits|successfulVisits|visitsCollected)$/i);
            if (okVisits != null) out.collectedVisits = okVisits;
        }

        // 2) visible text, for anything still missing
        for (const t of textSources(html)) {
            const i = t.search(/most recent pickup/i);
            if (i >= 0) {
                let sec = t.slice(i, i + 800);
                const end = sec.search(/\bvisits\s+[\d,]+/i);
                if (end > 0) sec = sec.slice(0, end);
                if (out.ts == null) {
                    const m = sec.match(DATE_LONG);
                    if (m) out.ts = longDateTs(m);
                }
                if (out.collected == null) {
                    const m = sec.match(/([\d,]+)\s+collected/i);
                    if (m) out.collected = num(m[1].replace(/,/g, ''));
                }
                if (!out.route) {
                    const m = sec.match(/(\d{6}_.+?_\d{3}(?::[A-Z0-9]+)?)/);
                    if (m) out.route = m[1];
                }
                if (!out.dsp) {
                    const m = sec.match(/·\s*[A-Z]{2,4}\s+-\s+([^·]+?)\s*(?:·|$)/);
                    if (m) out.dsp = m[1].trim();
                }
                if (!out.status) {
                    const all = [...sec.matchAll(PICKUP_STATUS_RE)];
                    if (all.length) out.status = all[all.length - 1][1];
                }
            }
            const grab = re => { const m = t.match(re); return m ? num(m[1].replace(/,/g, '')) : null; };
            if (out.visits == null) out.visits = grab(/\bvisits\s+([\d,]+)/i);
            if (out.collectedVisits == null) out.collectedVisits = grab(/\bcollected\s+([\d,]+)\s+visits that took/i);
            if (out.failed == null) out.failed = grab(/\bfailed\s+([\d,]+)/i);
            if (out.parcelsWindow == null) out.parcelsWindow = grab(/\bparcels\s+([\d,]+)\s+collected in this window/i);
            if (out.waitingNow == null) out.waitingNow = grab(/waiting now\s+([\d,]+)/i);
            if (!out.hours) {
                const m = t.match(HOURS_RE);
                if (m) out.hours = m[1].replace(/\s+/g, ' ');
            }
        }

        if (out.status) out.status = out.status.replace(/\b\w/g, c => c.toUpperCase()).replace(/\B\w+/g, w => w.toLowerCase());
        if (out.ts == null && out.collected == null && out.visits == null) {
            out.error = 'No pickup details found on the shop page';
        }
        return out;
    }

    function detailOf(shopId) {
        const d = state.details[shopId];
        return d && !d.error ? d : null;
    }

    function agoText(ts) {
        if (ts == null) return '';
        const h = (Date.now() - ts) / 36e5;
        if (h < 0) return 'upcoming';
        if (h < 1) return `${Math.max(1, Math.round(h * 60))} min ago`;
        if (h < 48) return `${Math.floor(h)} hr ago`;
        const d = Math.floor(h / 24);
        return `${d}d ${Math.floor(h - d * 24)}h ago`;
    }

    function lastPickupDisplay(r) {
        const d = detailOf(r.shopId);
        if (d && d.ts != null) {
            const t = fmtWhen(d.ts).text;
            return d.collected === 0 ? `${t} (nothing collected)` : t;
        }
        return r.lastPickup;
    }

    function lastPickupTs(r) {
        const d = detailOf(r.shopId);
        return d && d.ts != null ? d.ts : r.lastPickupTs;
    }

    function parcelRows() {
        const rows = [];
        for (const s of filteredShops()) {
            const a = parcelArrayFor(s.shopId);
            if (!a) continue;
            for (const p of a.rows) {
                rows.push(Object.assign({
                    shopId: s.shopId,
                    store: s.store,
                    sc: s.sc,
                    dsp: s.dsp,
                    route: s.route,
                    routeAge: s.routeAge
                }, prefixed(p, 'p.')));
            }
        }
        return rows;
    }

    ////////////////////////////////////////////////////////////
    // GHOST PARCELS: no status change in N weekdays (default 10)
    // Uses Pulse's own "Delay (wd)" value when the parcel data has it;
    // otherwise counts weekdays since the parcel's last status/event date.
    ////////////////////////////////////////////////////////////

    const DELAY_KEY_RE = /delay|working.?days|business.?days|(^|[._])wd($|[._])|days.?(since|without|idle|stuck)|idle/i;
    const CHANGE_KEY_RE = /(status|event|scan).*(at|date|time|changed|updated)|last.?(status|event|scan|update)|updated.?at|status.?since/i;
    const DAYS_VALUE_RE = /^\s*-?\d+(\.\d+)?\s*(wd|d|days?)?\s*$/i;

    function weekdaysSince(ts) {
        if (ts == null) return null;
        const day = new Date(ts);
        day.setHours(0, 0, 0, 0);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        let n = 0;
        for (const x = new Date(day); x < today && n < 2000; x.setDate(x.getDate() + 1)) {
            const wd = x.getDay();
            if (wd !== 0 && wd !== 6) n++;
        }
        return n;
    }

    function parcelFieldKeys(rows) {
        return [...new Set(rows.flatMap(r => Object.keys(r).filter(k => k.startsWith('p.'))))].sort();
    }

    function fieldKind(rows, key) {
        const vals = rows.map(r => r[key]).filter(v => v !== '' && v != null).slice(0, 50);
        if (!vals.length) return null;
        if (vals.every(v => DAYS_VALUE_RE.test(String(v)))) return 'days';
        if (vals.every(v => anyTime(v) != null)) return 'date';
        return null;
    }

    function ghostSource(rows) {
        const keys = parcelFieldKeys(rows);
        if (settings.ghostField && keys.includes(settings.ghostField)) {
            const kind = fieldKind(rows, settings.ghostField);
            if (kind) return { key: settings.ghostField, kind };
        }
        for (const k of keys.filter(x => DELAY_KEY_RE.test(x.slice(2)))) {
            if (fieldKind(rows, k) === 'days') return { key: k, kind: 'days' };
        }
        for (const k of keys.filter(x => CHANGE_KEY_RE.test(x.slice(2)))) {
            if (fieldKind(rows, k) === 'date') return { key: k, kind: 'date' };
        }
        return null;
    }

    function ghostInfo() {
        const all = parcelRows();
        const src = ghostSource(all);
        if (!src) return { rows: [], all, src: null };
        all.forEach(r => {
            const v = r[src.key];
            r.ghostDays = v === '' || v == null ? null
                : src.kind === 'days' ? parseFloat(v) : weekdaysSince(anyTime(v));
        });
        return { rows: all.filter(r => r.ghostDays != null && r.ghostDays >= settings.ghostDays), all, src };
    }

    function parcelKeysSeen() {
        const seen = new Map();
        Object.values(state.parcels).forEach(c => (c.arrays || []).forEach(a => {
            if (a.key !== 'shops') seen.set(a.key, (seen.get(a.key) || 0) + a.rows.length);
        }));
        return seen;
    }

    ////////////////////////////////////////////////////////////
    // LEFT OUTSIDE (live from Pulse, or from a DQA file)
    ////////////////////////////////////////////////////////////

    const OUTSIDE_HINT = /track|photo|image|pod|outside|parcel/i;

    async function loadOutside() {
        state.outsideLoading = true;
        render();
        try {
            const html = await getHtml('/shop-delivery-hours/pod/outside');
            state.outside = { arrays: findArrays(html), at: new Date() };
        } catch (e) {
            state.outside = { arrays: [], error: e.message, at: new Date() };
        }
        state.outsideLoading = false;
        state.outsideSource = 'live';
        render();
    }

    function outsideRows() {
        if (state.outsideSource === 'dqa' && state.dqa) {
            return (state.dqa.left_outside || []).map(r => prefixed(r, 'o.'));
        }
        if (!state.outside) return [];
        const a = bestArray(state.outside.arrays, settings.outsideKey, OUTSIDE_HINT, ['shops']);
        return a ? a.rows.map(r => prefixed(r, 'o.')) : [];
    }

    function outsideFields(cols) {
        const keys = Object.keys(cols);
        const find = re => keys.find(k => re.test(k.slice(2)));
        return {
            dsp: find(/^dsp$|dsp|fleet/i),
            driver: find(/driver/i),
            tracking: find(/track|barcode/i),
            route: find(/route/i),
            desc: find(/desc|note|comment|reason/i),
            sc: find(/service.?cent|facility/i),
            photos: keys.filter(k => /photo|image|img|picture|pod/i.test(k.slice(2)))
        };
    }

    function outsideScRows() {
        const rows = outsideRows();
        const f = outsideFields(withDynamic({}, rows, 'o.', ''));
        return state.sc !== 'ALL' && f.sc ? rows.filter(r => r[f.sc] === state.sc) : rows;
    }

    ////////////////////////////////////////////////////////////
    // ALL SHOPS
    // The pudo-waiting page only builds in the first 100 shops; its "All shops with a
    // backlog" table loads the rest as you scroll it. "Load all shops" opens that page
    // in a small window, scrolls the table to the end, keeps the shop data Pulse loads
    // along the way (no extra requests of its own), then closes the window.
    ////////////////////////////////////////////////////////////

    function normalizeShop(r) {
        const s = Object.assign({}, r);
        const keys = Object.keys(r);
        const find = re => keys.find(k => re.test(k) && r[k] != null && typeof r[k] !== 'object');
        if (s.pudoId == null) {
            const k = keys.find(x => /^US\d{4,}$/.test(String(r[x]))) || find(/pudo.?id|point.?code|shop.?id|^code$/i);
            if (k) s.pudoId = r[k];
        }
        if (s.name == null) { const k = find(/^name$|shop.?name|store.?name|point.?name/i); if (k) s.name = r[k]; }
        if (s.waiting == null) { const k = find(/^waiting$|waiting.?count|backlog|^parcels$/i); if (k) s.waiting = r[k]; }
        if (s.warning == null) { const k = find(/about.?to.?breach|warning|at.?risk/i); if (k) s.warning = r[k]; }
        if (s.breached == null) {
            const k = keys.find(x => /breach/i.test(x) && !/about|warn/i.test(x) && r[x] != null && typeof r[x] !== 'object');
            if (k) s.breached = r[k];
        }
        if (s.city == null) { const k = find(/^city$/i); if (k) s.city = r[k]; }
        if (s.pickupFacility == null) {
            const k = find(/pickup.?facility|facility.?code|^facility$|centre|center/i);
            if (k) s.pickupFacility = r[k];
        }
        return s;
    }

    function looksLikeShops(rows) {
        return rows.some(r => r.pudoId != null || Object.values(r).some(v => /^US\d{4,}$/.test(String(v)))) &&
            rows.some(r => Object.keys(r).some(k => /wait|backlog|breach|parcel|pending/i.test(k)));
    }

    function collectShopArrays(value, out, depth = 0) {
        if (depth > 10 || value == null || typeof value !== 'object') return;
        if (Array.isArray(value)) {
            const objs = value.filter(x => x && typeof x === 'object' && !Array.isArray(x));
            if (objs.length && objs.length === value.length && looksLikeShops(objs)) {
                objs.forEach(r => out.push(normalizeShop(r)));
                return;
            }
            value.forEach(v => collectShopArrays(v, out, depth + 1));
            return;
        }
        Object.values(value).forEach(v => collectShopArrays(v, out, depth + 1));
    }

    // Reads shop records from a response in any of the shapes Pulse might use:
    // plain JSON (a bare list or nested in an object), React server data (one JSON
    // value per line, written "id:value"), or data embedded in a page.
    function shopsFromText(text) {
        const out = [];
        const tryJson = s => { try { collectShopArrays(JSON.parse(s), out); return true; } catch (e) { return false; } };
        if (!tryJson(text.trim())) {
            text.split('\n').forEach(line => {
                const m = line.match(/^[0-9a-z]+:(.*)$/i);
                if (m) tryJson(m[1]);
            });
        }
        if (!out.length) {
            findArrays(text).forEach(a => {
                if (looksLikeShops(a.rows)) a.rows.forEach(r => out.push(normalizeShop(r)));
            });
        }
        return out;
    }

    function describeResponse(t) {
        const s = t.trim();
        const kind = s[0] === '[' ? 'JSON list' : s[0] === '{' ? 'JSON object'
            : /^[0-9a-z]+:/i.test(s) ? 'React server data' : /<(html|div|tr|table)\b/i.test(s) ? 'HTML' : 'text';
        return `${kind} (${Math.round(s.length / 1024)} KB)`;
    }

    // Backstop: read shops straight from the table rows on screen (name, PUDO ID,
    // waiting, about to breach, breaching, median wait, oldest). These rows carry no
    // route, DSP or service center.
    function shopsFromTable(box, knownIds) {
        const d = box.ownerDocument;
        const walker = d.createTreeWalker(box, d.defaultView.NodeFilter.SHOW_TEXT);
        const out = [];
        const seen = new Set();
        let node;
        while ((node = walker.nextNode())) {
            const id = (node.nodeValue || '').trim();
            if (!/^US\d{5,}$/.test(id) || seen.has(id) || knownIds.has(id)) continue;
            seen.add(id);
            // the row is the largest box around this ID that holds no other shop ID
            let row = node.parentElement;
            while (row.parentElement && row.parentElement !== box && backlogRowCount(row.parentElement) === 1) {
                row = row.parentElement;
            }
            const tokens = (row.innerText || row.textContent || '').split(/[\t\n]+/).map(x => x.trim()).filter(Boolean);
            const at = tokens.indexOf(id);
            const after = at >= 0 ? tokens.slice(at + 1) : [];
            const n = i => { const m = String(after[i] || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? Number(m[0]) : null; };
            out.push({
                pudoId: id,
                name: tokens[0] && tokens[0] !== id ? tokens[0] : id,
                waiting: n(0),
                warning: n(1),
                breached: n(2),
                medianWaitWd: n(3),
                oldestWd: n(4),
                readFromTable: true
            });
        }
        return out;
    }

    // Keep a copy of every response the Pulse window receives while we scroll it.
    function captureResponses(w, sink) {
        const origFetch = w.fetch;
        w.fetch = function (...args) {
            const p = origFetch.apply(this, args);
            p.then(res => { res.clone().text().then(t => sink.push(t)).catch(() => {}); }).catch(() => {});
            return p;
        };
        const proto = w.XMLHttpRequest && w.XMLHttpRequest.prototype;
        if (proto) {
            const origSend = proto.send;
            proto.send = function (...args) {
                this.addEventListener('load', () => {
                    try { if (typeof this.responseText === 'string') sink.push(this.responseText); } catch (e) { /* binary */ }
                });
                return origSend.apply(this, args);
            };
        }
    }

    function backlogRowCount(node) {
        return node ? (node.textContent.match(/US\d{6}/g) || []).length : 0;
    }

    // the scrolling box that holds the most shop IDs is the backlog table
    function findBacklogScroller(d) {
        const view = d.defaultView;
        const boxes = [...d.querySelectorAll('*')].filter(e => {
            if (e.scrollHeight <= e.clientHeight + 20) return false;
            const oy = view.getComputedStyle(e).overflowY;
            return oy === 'auto' || oy === 'scroll';
        });
        boxes.sort((a, b) => backlogRowCount(b) - backlogRowCount(a));
        return boxes[0] && backlogRowCount(boxes[0]) ? boxes[0] : (d.scrollingElement || d.documentElement);
    }

    async function waitForWindow(w, pathRe, label) {
        const end = Date.now() + 30000;
        while (Date.now() < end) {
            if (w.closed) throw new Error(`The ${label} window was closed before it finished.`);
            try {
                if (/login|sign-?in|auth/i.test(w.location.pathname)) throw new Error(LOGIN);
                if (w.document.readyState === 'complete' && pathRe.test(w.location.pathname)) return;
            } catch (e) {
                if (e.message === LOGIN) throw e;
            }
            await sleep(400);
        }
        throw new Error(`The ${label} page did not open in time.`);
    }

    function readAllShopsWindow(w) {
        return queued(async () => {
            try {
                await waitForWindow(w, /^\/pudo-waiting\/?$/, 'shops');
                await sleep(1500);
                const d = w.document;
                const hit = findArrays(d.documentElement.outerHTML).find(a => a.key === 'shops');
                if (!hit) throw new Error('Could not read the shops list in the Pulse window.');

                const sink = [];
                captureResponses(w, sink);
                let box = findBacklogScroller(d);
                let rows = backlogRowCount(box);
                // Only new shops count as progress. Pulse also refreshes itself in the
                // background ("Updated 2m ago"), and those responses must not keep us waiting.
                const shopIds = new Set(hit.rows.map(s => String(s.pudoId)));
                let parsed = 0;
                let still = 0;
                const end = Date.now() + 180000;
                while (Date.now() < end && still < 10) {
                    if (w.closed) throw new Error('The shops window was closed before it finished.');
                    if (!box.isConnected) box = findBacklogScroller(d);
                    if (box === d.scrollingElement || box === d.documentElement) {
                        w.scrollTo(0, d.documentElement.scrollHeight);
                    } else {
                        box.scrollTop = box.scrollHeight;
                        box.dispatchEvent(new w.Event('scroll'));
                    }
                    await sleep(500);
                    const before = shopIds.size;
                    for (; parsed < sink.length; parsed++) {
                        shopsFromText(sink[parsed]).forEach(s => { if (s.pudoId != null) shopIds.add(String(s.pudoId)); });
                    }
                    const n = backlogRowCount(box);
                    if (n > rows || shopIds.size > before) {
                        rows = Math.max(rows, n);
                        still = 0;
                        await sleep(settings.delayMs); // pace Pulse's own "load more" requests
                    } else {
                        still++;
                    }
                }
                if (!box.isConnected) box = findBacklogScroller(d);
                const known = new Set(hit.rows.map(s => String(s.pudoId)));
                return {
                    base: hit.rows,
                    extra: sink.flatMap(shopsFromText),
                    table: shopsFromTable(box, known),
                    domRows: rows,
                    responses: sink.map(describeResponse)
                };
            } finally {
                try { w.close(); } catch (e) { /* already closed */ }
                if (state.win && !state.win.closed) state.win.focus();
            }
        });
    }

    // Must run straight from a click, or the browser blocks the window.
    function loadAllShopsNow() {
        const onList = /^\/pudo-waiting\/?$/.test(location.pathname);
        const path = onList ? location.pathname + location.search : '/pudo-waiting';
        const w = state.win.open(ORIGIN + path, 'pulseOpsShops', 'width=1100,height=800');
        if (!w) {
            state.win.alert('The browser blocked the shops window. Allow pop-ups for Pulse and try again.');
            return;
        }
        loadAllShops(w);
    }

    async function loadAllShops(w) {
        if (state.shopsLoading) { try { w.close(); } catch (e) { /* ignore */ } return; }
        state.shopsLoading = true;
        renderSoon();
        let failure = null;
        try {
            const { base, extra, table, domRows, responses } = await readAllShopsWindow(w);
            const byId = new Map();
            base.forEach(s => byId.set(String(s.pudoId), s));
            let added = 0;
            let fromTable = 0;
            extra.forEach(s => {
                const id = String(s.pudoId ?? '');
                if (id && !byId.has(id)) { byId.set(id, s); added++; }
            });
            // anything Pulse's responses didn't give us, take from the table rows
            table.forEach(s => {
                if (!byId.has(s.pudoId)) { byId.set(s.pudoId, s); added++; fromTable++; }
            });
            if (!added && domRows > base.length) {
                throw new Error(`The Pulse table loaded ${domRows} shops, but the dashboard couldn't read the extra ones. ` +
                    `Pulse sent: ${responses.length ? responses.join(', ') : 'no responses the dashboard could see'}. Tell whoever maintains this script.`);
            }
            state.rawShops = [...byId.values()];
            state.loadedAt = new Date();
            state.allShops = { total: state.rawShops.length, added, fromTable, at: state.loadedAt };
            settings.loadAllShops = true;
            saveSettings();
            deriveShops();
            saveSnapshot();
        } catch (e) {
            failure = e;
        }
        state.shopsLoading = false;
        render();
        if (failure) showError(failure);
    }

    ////////////////////////////////////////////////////////////
    // TICKETS (Pulse /tickets page)
    ////////////////////////////////////////////////////////////

    const TICKET_HOURS = 12; // response target, in clock hours from when the ticket was raised

    function parseShortDate(s) {
        // "4 Sept, 03:41" (no year) or "13 Nov 2026 10:20"
        const m = String(s || '').match(/(\d{1,2})\s+([A-Za-z]{3,9})\.?,?\s*(\d{4})?,?\s+(\d{1,2}):(\d{2})/);
        if (!m) return null;
        const mon = MONTHS[m[2].slice(0, 3).toLowerCase()];
        if (mon == null) return null;
        const now = new Date();
        const y = m[3] ? Number(m[3]) : now.getFullYear();
        let d = new Date(y, mon, Number(m[1]), Number(m[4]), Number(m[5]));
        if (!m[3] && d - now > 2 * 864e5) d = new Date(y - 1, mon, Number(m[1]), Number(m[4]), Number(m[5]));
        return d.getTime();
    }

    function anyTime(v) {
        if (v == null || v === '') return null;
        const iso = fmtWhen(v);
        if (iso.ts != null && /\d{4}-\d{2}-\d{2}|^\d{10,}$/.test(String(v))) return iso.ts;
        return parseShortDate(v);
    }

    function ticketsFromData(html) {
        const arrays = findArrays(html);
        const a = bestArray(arrays, '', /ticket|sla|raised|servicenow|case/i, ['shops']);
        if (!a) return [];
        const looksLikeTickets = a.rows.some(r => Object.values(flatten(r)).some(v => /^(CS|INC|RITM)\d{5,}$/.test(String(v))))
            || /ticket|case/i.test(a.key);
        if (!looksLikeTickets) return [];

        return a.rows.map(r => {
            const f = flatten(r);
            const keys = Object.keys(f);
            const k = re => keys.find(x => re.test(x) && f[x] != null && f[x] !== '');
            const val = re => { const x = k(re); return x ? f[x] : ''; };
            const numKey = keys.find(x => /^(CS|INC|RITM)\d{5,}$/.test(String(f[x])));
            const shopKey = keys.find(x => /^US\d{4,}$/.test(String(f[x])));
            const raisedRaw = val(/raised|created|opened|submitted/i);
            const t = {
                ticket: numKey ? f[numKey] : val(/^(number|ticket(number|id)?|case(number)?)$/i),
                shopId: shopKey ? f[shopKey] : String(val(/pudo|point.?code|shop.?id|store.?id/i) || ''),
                shopName: String(val(/shop.?name|store.?name|point.?name|^shop$|^name$/i) || ''),
                sc: String(val(/centre|center|facility/i) || ''),
                type: String(val(/type|category/i) || ''),
                raisedTs: anyTime(raisedRaw),
                status: String(val(/^status$|state$/i) || ''),
                with: String(val(/with|queue|group/i) || ''),
                assignee: String(val(/assign/i) || ''),
                sla: String(val(/sla/i) || ''),
                activityTs: anyTime(val(/activity|updated|modified/i))
            };
            for (const x of keys) t['t.' + x] = f[x];
            return t;
        });
    }

    function ticketsFromText(html) {
        for (const text of textSources(html)) {
            const hits = [...text.matchAll(/\b(CS\d{6,})\b/g)];
            if (!hits.length) continue;
            const rows = [];
            hits.forEach((h, i) => {
                const chunk = text.slice(h.index, i + 1 < hits.length ? hits[i + 1].index : h.index + 600);
                const shop = chunk.match(/\b(US\d{4,})\b/);
                if (!shop) return;
                const after = chunk.slice(shop.index + shop[0].length);
                const centre = after.match(/\b([A-Z]{2,4})\s*·\s*([A-Z][A-Za-z.' -]+?)\s+(?=[a-z]+_[a-z_]+)/);
                const type = after.match(/\b([a-z]+(?:_[a-z]+)+)\b/);
                const afterType = type ? after.slice(type.index + type[0].length) : after;
                const raised = afterType.match(/(\d{1,2}\s+[A-Za-z]{3,5}\.?,?\s+\d{1,2}:\d{2})/);
                const afterRaised = raised ? afterType.slice(raised.index + raised[0].length).replace(/^\s*·\s*\d+\s*[dhm]\b/, '') : afterType;
                const status = afterRaised.match(/\b(in progress|new|open|on hold|pending|assigned|awaiting [a-z]+|resolved|closed)\b/i);
                const withM = afterRaised.match(/\b(customer service|service cent(?:re|er)|operations|[A-Z][a-z]+ team)\b/i);
                const afterWith = withM ? afterRaised.slice(withM.index + withM[0].length) : afterRaised;
                const sla = afterWith.match(/\b(responded|not responded|awaiting response|needs response|no response|overdue|breached|at risk|due in [\dhm ]+|due)\b/i);
                const assignee = sla ? afterWith.slice(0, sla.index).trim() : '';
                const dates = [...afterWith.matchAll(/(\d{1,2}\s+[A-Za-z]{3,5}\.?,?\s+\d{1,2}:\d{2})/g)];
                rows.push({
                    ticket: h[1],
                    shopId: shop[1],
                    shopName: chunk.slice(h[0].length, shop.index).replace(/^[\s•·]+|[\s•·]+$/g, '').trim(),
                    sc: centre ? centre[1] : '',
                    type: type ? type[1] : '',
                    raisedTs: raised ? parseShortDate(raised[1]) : null,
                    status: status ? status[1] : '',
                    with: withM ? withM[1] : '',
                    assignee: /assign to me/i.test(assignee) ? 'Unassigned' : assignee,
                    sla: sla ? sla[1] : '',
                    activityTs: dates.length ? parseShortDate(dates[dates.length - 1][1]) : null
                });
            });
            if (rows.length) return rows;
        }
        return [];
    }

    function ticketClock(t) {
        const responded = /respond/i.test(t.sla) && !/not|await|need|no /i.test(t.sla);
        if (responded) return { text: 'Responded', left: 1e9, responded: true };
        if (t.raisedTs == null) return { text: t.sla || 'Unknown', left: 1e6, responded: false };
        const left = TICKET_HOURS - (Date.now() - t.raisedTs) / 36e5;
        return {
            text: left >= 0 ? `${left.toFixed(1)} h left` : `Overdue ${(-left).toFixed(1)} h`,
            left,
            responded: false
        };
    }

    function finishTicket(t) {
        const clock = ticketClock(t);
        const shop = shopById(t.shopId);
        return Object.assign(t, {
            store: t.shopName || (shop ? shop.store : ''),
            sc: t.sc || (shop ? shop.sc : ''),
            raised: t.raisedTs != null ? fmtWhen(t.raisedTs).text : '',
            ageHours: t.raisedTs != null ? Math.round((Date.now() - t.raisedTs) / 36e5) : null,
            activity: t.activityTs != null ? fmtWhen(t.activityTs).text : '',
            clock: clock.text,
            clockLeft: clock.left,
            responded: clock.responded
        });
    }

    async function loadTickets() {
        if (state.ticketsLoading) return;
        if (applyTicketsExport()) { render(); return; }
        state.ticketsLoading = true;
        renderSoon();
        try {
            const html = await getHtml('/tickets');
            let rows = ticketsFromData(html);
            let source = 'data';
            if (!rows.length) { rows = ticketsFromText(html); source = 'text'; }
            state.tickets = { rows: rows.map(finishTicket), source, at: new Date(), error: rows.length ? null : 'No tickets found on the Tickets page' };
        } catch (e) {
            state.tickets = { rows: [], error: e.message, at: new Date() };
        }
        indexTickets();
        state.ticketsLoading = false;
        render();
    }

    function indexTickets() {
        state.ticketIndex = {};
        ((state.tickets && state.tickets.rows) || []).forEach(t => {
            if (/resolved|closed/i.test(t.status)) return;
            (state.ticketIndex[t.shopId] || (state.ticketIndex[t.shopId] = [])).push(t);
        });
    }

    function shopTickets(shopId) {
        return state.ticketIndex[shopId] || [];
    }

    function scTickets() {
        const rows = (state.tickets && state.tickets.rows) || [];
        return state.sc === 'ALL' ? rows : rows.filter(t => t.sc === state.sc);
    }


    ////////////////////////////////////////////////////////////
    // ESCALATIONS (DropX-tickets export: answered within target by centre and week)
    ////////////////////////////////////////////////////////////

    /* ---- pure logic (no DOM) ---- */
    const EscCore = (() => {
      const NAMES = {ACT:'Waco',AUS:'Austin',BPT:'Beaumont',CLL:'College Station',CRP:'Corpus Christi',DFW:'Dallas–Fort Worth',ELP:'El Paso',IAH:'Houston',LIT:'Little Rock',LRD:'Laredo',MFE:'McAllen',MSY:'New Orleans',OKC:'Oklahoma City',SAT:'San Antonio',TUL:'Tulsa',TYR:'Tyler',XNA:'Northwest Arkansas'};
      const HR = 3.6e6, DAY = 864e5;
      // London wall-clock as a UTC-based number, so comparisons need no zone maths
      const wall = s => {
        const m = /(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})/.exec(String(s||''));
        return m ? Date.UTC(+m[1], m[2]-1, +m[3], +m[4], +m[5]) : null;
      };
      const isoWeek = w => {
        const d = new Date(w); const t = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
        const day = new Date(t).getUTCDay() || 7; const th = new Date(t + (4 - day) * DAY);
        const y = th.getUTCFullYear(); const wk = Math.ceil(((th - Date.UTC(y,0,1)) / DAY + 1) / 7);
        return {key: y*100 + wk, label: 'W' + wk, monday: t - (day-1)*DAY};
      };
      const tidy = s => String(s||'').trim().replace(/\s+/g,' ').replace(/\w\S*/g, w => w[0].toUpperCase() + w.slice(1).toLowerCase());
      const AUTO = /^(pulse|servicenow)\b/i;
      const CHASE = /speedx|could you please|please provide|any u[pd]+ate|update ?\?|prioriti|arrange (for|a)|please advise|chasing|we are unable to arrange/i;

      function guessSides(tickets, comments) {
        const assignees = new Set(tickets.map(t => t.assignee).filter(Boolean));
        const by = {};
        comments.forEach(c => { (by[c.who] ??= {n:0, m:0}); by[c.who].n++; if (CHASE.test(c.text)) by[c.who].m++; });
        const out = {};
        Object.entries(by).forEach(([w, s]) => {
          out[w] = AUTO.test(w) ? {side: /^pulse/i.test(w) ? 'ours' : 'auto', auto:true, n:s.n} : assignees.has(w) ? {side:'ours', n:s.n} : {side: s.m / s.n >= .5 ? 'vinted' : 'ours', n:s.n};
        });
        return out;
      }

      function build(tickets, comments, isOurs, nowWall) {
        const byT = {};
        comments.forEach(c => { if (c.when != null && isOurs(c.who)) (byT[c.ticket] ??= []).push(c); });
        return tickets.map(t => {
          const rs = (byT[t.ticket] || []).sort((a,b) => a.when - b.when);
          const first = rs[0] || null;
          const landed = t.respondBy != null ? t.respondBy - 12 * HR : t.raised;
          const r = {...t, landed, week: landed != null ? isoWeek(landed) : null, first: first ? first.when : null, firstBy: first ? first.who : ''};
          if (r.first != null) {
            r.hrs = (r.first - landed) / HR;
            r.result = t.respondBy == null ? 'nodue' : r.first <= t.respondBy ? 'on' : 'late';
            r.lateBy = t.respondBy == null ? 0 : (r.first - t.respondBy) / HR;
          } else {
            r.result = /^closed/i.test(t.status) ? 'closed' : t.respondBy != null && nowWall > t.respondBy ? 'over' : 'wait';
            r.lateBy = t.respondBy != null ? (nowWall - t.respondBy) / HR : 0;
          }
          return r;
        });
      }

      function cell(rows) {
        const answered = rows.filter(r => r.result === 'on' || r.result === 'late');
        const on = answered.filter(r => r.result === 'on').length;
        return {received: rows.length, answered: answered.length, on, pct: answered.length ? on / answered.length * 100 : null,
                over: rows.filter(r => r.result === 'over').length, closed: rows.filter(r => r.result === 'closed').length, wait: rows.filter(r => r.result === 'wait').length};
      }
      const median = a => { if (!a.length) return null; const s = [...a].sort((x,y)=>x-y), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m-1]+s[m]) / 2; };

      function fromSheets(tRows, cRows) {
        const pick = (o, re) => { const k = Object.keys(o).find(k => re.test(k)); return k ? o[k] : ''; };
        const tickets = tRows.map(o => ({
          ticket: String(pick(o,/^ticket$/i)).trim(), type: String(pick(o,/report type/i)), shop: String(pick(o,/^shop$/i)),
          point: String(pick(o,/point code/i)), sc: String(pick(o,/service centre/i)).trim().toUpperCase(),
          status: String(pick(o,/^status$/i)), withWho: String(pick(o,/^with$/i)), assignee: tidy(pick(o,/assignee/i)), sla: String(pick(o,/^sla$/i)),
          raised: wall(pick(o,/raised/i)), respondBy: wall(pick(o,/respond by/i))
        })).filter(t => t.ticket);
        const comments = cRows.map(o => ({ticket: String(pick(o,/^ticket$/i)).trim(), when: wall(pick(o,/^when/i)), who: tidy(pick(o,/^who$/i)), text: String(pick(o,/^comment$/i))})).filter(c => c.ticket);
        return {tickets, comments};
      }
      return {NAMES, wall, isoWeek, guessSides, build, cell, median, fromSheets, HR, DAY};
    })();

    // Everything below works from the DropX-tickets export (.xlsx), because the
    // Pulse tickets page only lists open tickets and has no comments, which are
    // needed to see when the centre first replied. Files are read in this browser
    // and remembered in this browser only.
    const ESC_KEY = 'pulseOpsExplorer.escalations';
    const ESC_WHO_KEY = 'pulseOpsExplorer.escalationsWho';
    const XLSX_URL = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';

    const escState = {
        data: null, fname: '', off: 0, sel: null,
        tz: settings.escTz || 'C',
        sides: {}, rows: [], overrides: readJson(ESC_WHO_KEY),
        loading: false, error: ''
    };
    (() => {
        const saved = readJson(ESC_KEY);
        if (saved && saved.data && (saved.data.tickets || []).length) {
            escState.data = saved.data;
            escState.fname = saved.fname || '';
        }
    })();

    let xlsxPromise = null;
    function loadXlsx() {
        if (window.XLSX) return Promise.resolve(window.XLSX);
        if (!xlsxPromise) {
            xlsxPromise = new Promise((resolve, reject) => {
                const s = document.createElement('script');
                s.src = XLSX_URL;
                s.onload = () => window.XLSX ? resolve(window.XLSX) : reject(new Error('The spreadsheet reader did not start.'));
                s.onerror = () => { xlsxPromise = null; reject(new Error('Could not load the spreadsheet reader from jsDelivr.')); };
                document.head.appendChild(s);
            });
        }
        return xlsxPromise;
    }

    // time zones: the export records London wall-clock times
    function zoneOffset(tz, t) {
        const p = {};
        new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
            .formatToParts(t).forEach(x => { p[x.type] = x.value; });
        return Date.UTC(+p.year, p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - t;
    }
    const londonNow = () => { const n = Date.now(); return n + zoneOffset('Europe/London', n); };
    const londonInstant = w => { const t = w - zoneOffset('Europe/London', w); return w - zoneOffset('Europe/London', t); };
    function escFmt(w) {
        if (w == null) return '';
        const o = { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' };
        return escState.tz === 'L'
            ? new Date(w).toLocaleString('en-US', { ...o, timeZone: 'UTC' })
            : new Date(londonInstant(w)).toLocaleString('en-US', { ...o, timeZone: 'America/Chicago' });
    }
    const escDur = h => { if (h == null) return ''; const a = Math.abs(h); return a < 48 ? a.toFixed(1) + 'h' : (a / 24).toFixed(1) + 'd'; };
    const escIsOurs = w => { const o = escState.overrides[w]; return o != null ? o : (escState.sides[w] || {}).side === 'ours'; };
    const escCls = p => p == null ? 'e' : p >= 90 ? 'g' : p >= 75 ? 'g2' : p >= 50 ? 'a' : 'r';
    const escScName = sc => sc + (EscCore.NAMES[sc] ? ' · ' + EscCore.NAMES[sc] : '');

    // Pulse's range: the 49 days up to now, by respond-by time; Earlier/Later step a whole range
    const ESC_SPAN = 49 * EscCore.DAY;
    function escRange() {
        const end = londonNow() + escState.off * ESC_SPAN;
        return { start: end - ESC_SPAN, end: escState.off >= 0 ? Infinity : end, shown: end };
    }
    const escInRange = (r, R) => r.respondBy != null && r.respondBy >= R.start && r.respondBy <= R.end;
    function escWeeks(R) {
        const out = [];
        for (let t = EscCore.isoWeek(R.start - 12 * EscCore.HR).monday; t <= R.shown + 7 * EscCore.DAY; t += 7 * EscCore.DAY) out.push(EscCore.isoWeek(t));
        return out;
    }

    function escCompute() {
        if (!escState.data) { escState.rows = []; escState.sides = {}; return; }
        escState.sides = EscCore.guessSides(escState.data.tickets, escState.data.comments);
        escState.rows = EscCore.build(escState.data.tickets, escState.data.comments, escIsOurs, londonNow());
    }
    escCompute();

    async function escLoad(fileList) {
        const files = [...(fileList || [])];
        if (!files.length) return;
        escState.loading = true;
        escState.error = '';
        render();
        try {
            const XLSX = await loadXlsx();
            const T = new Map(((escState.data && escState.data.tickets) || []).map(t => [t.ticket, t]));
            const ckey = c => c.ticket + '|' + c.when + '|' + c.who + '|' + c.text;
            const C = new Map(((escState.data && escState.data.comments) || []).map(c => [ckey(c), c]));
            const names = escState.data && escState.fname ? escState.fname.split(' + ') : [];
            for (const file of files) {
                // copy into this window's memory: the file comes from the dashboard window
                const wb = XLSX.read(new Uint8Array(await file.arrayBuffer()), { type: 'array' });
                const sheet = n => {
                    const k = wb.SheetNames.find(s => s.toLowerCase() === n);
                    return k ? XLSX.utils.sheet_to_json(wb.Sheets[k], { raw: false, defval: '' }) : [];
                };
                const t = sheet('tickets').length ? sheet('tickets') : XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { raw: false, defval: '' });
                const d = EscCore.fromSheets(t, sheet('comments'));
                if (!d.tickets.length) throw new Error('No tickets found in ' + file.name + '. Use the DropX-tickets export from Pulse.');
                d.tickets.forEach(x => T.set(x.ticket, x));
                d.comments.forEach(c => C.set(ckey(c), c));
                if (!names.includes(file.name)) names.push(file.name);
            }
            escState.data = { tickets: [...T.values()], comments: [...C.values()] };
            escState.fname = names.join(' + ');
            escState.sel = null;
            writeJson(ESC_KEY, { data: escState.data, fname: escState.fname });
            escCompute();
        } catch (err) {
            escState.error = err.message;
        }
        escState.loading = false;
        render();
    }

    function escClear() {
        escState.data = null;
        escState.fname = '';
        escState.sel = null;
        escState.off = 0;
        try { localStorage.removeItem(ESC_KEY); } catch (e) { /* ignore */ }
        escCompute();
        render();
    }

    function escOverdueCount() {
        return escState.rows.filter(r => r.result === 'over' && !/^closed/i.test(r.status)
            ).length;
    }

    function viewTicketsHome() {
        const mode = state.ticketsMode || 'week';
        const sw = el('div', { class: 'toolbar' },
            segmented([['week', 'By centre and week'], ['list', 'Open tickets']], mode, k => { state.ticketsMode = k; render(); }, 'Tickets view'));
        return el('div', null, sw, mode === 'list' ? viewTickets() : viewEscalations());
    }

    function viewEscalations() {
        const E = escState;
        const fileInput = el('input', {
            type: 'file', accept: '.xlsx,.xls', multiple: true, hidden: true,
            onchange: e => { escLoad(e.target.files); e.target.value = ''; }
        });
        const toolbar = el('div', { class: 'toolbar' },
            el('button', { class: 'btn primary', disabled: E.loading, onclick: () => fileInput.click() },
                E.loading ? 'Reading…' : E.data ? 'Add newer export' : 'Load tickets export'),
            fileInput,
            E.data ? el('button', { class: 'btn', onclick: escClear }, 'Clear') : null,
            el('button', { class: 'btn', disabled: !E.data, onclick: () => { E.off--; E.sel = null; render(); } }, '← Earlier'),
            el('button', { class: 'btn', disabled: !E.data || E.off >= 0, onclick: () => { E.off++; E.sel = null; render(); } }, 'Later →'),
            segmented([['C', 'Central'], ['L', 'London']], E.tz, k => { E.tz = k; settings.escTz = k; saveSettings(); render(); }, 'Times'),
            el('span', { class: 'sub', text: E.data ? `${E.fname} · ${E.data.tickets.length} tickets` : '' }));

        const out = el('div', null, toolbar);
        if (E.error) out.append(el('div', { class: 'banner', text: "Couldn't read that file: " + E.error }));
        if (!E.data) {
            out.append(el('div', { class: 'panel empty' },
                el('p', null, el('button', { class: 'btn primary', onclick: grabExports }, 'Get all exports'), ' or load the DropX-tickets export (Tickets and Comments sheets) with the button above.'),
                el('p', null, 'Loading more than one export merges them, so older closed tickets stay counted.')));
            return out;
        }

        const R = escRange();
        const W = escWeeks(R);
        const all = E.rows;
        const inRange = all.filter(r => escInRange(r, R));
        const open = all.filter(r => !/^closed/i.test(r.status));
        const c = EscCore.cell(inRange);
        const med = EscCore.median(inRange.filter(r => r.hrs != null).map(r => r.hrs));
        const overNow = open.filter(r => r.result === 'over').length;
        const kpi = (label, value, note, tone) => el('div', { class: 'count' + (tone ? ' ' + tone : '') },
            el('span', { text: label }), el('b', { text: value }), el('span', { text: note }));

        out.append(
            el('div', { class: 'kpis' },
                kpi('Received', c.received, 'in this range'),
                kpi('Answered in time', c.pct == null ? '—' : c.pct.toFixed(1) + '%', 'of those answered', c.pct != null && c.pct < 90 ? 'warn' : ''),
                kpi('Median response', med == null ? '—' : escDur(med), 'to first centre reply'),
                kpi('Open now', open.length, 'across all time'),
                kpi('Overdue now', overNow, 'past target, no reply', overNow ? 'breach' : '')),
            el('p', { class: 'sub' },
                `${c.closed} closed with no centre reply, ${c.over} open past target and ${c.wait} still waiting are left out of the percentage. Open a cell to see them.`));

        // heat-map grid: centres down, ISO weeks across
        const scs = [...new Set(all.map(r => r.sc))].filter(Boolean).sort();
        const grid = el('table', { class: 'hm' },
            el('thead', null, el('tr', null, el('th', { text: 'Centre' }), W.map(w => el('th', { text: w.label })))),
            el('tbody', null, scs.map(sc => el('tr', null,
                el('td', {
                    class: 'c', tabindex: '0', title: 'All tickets for this centre in range',
                    onclick: () => { E.sel = { k: sc + '|*' }; setSearch(''); render(); },
                    onkeydown: e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.target.click(); } }
                }, escScName(sc)),
                W.map(w => {
                    const rs = inRange.filter(r => r.sc === sc && r.week && r.week.key === w.key);
                    if (!rs.length) return el('td', { class: 'e', text: '—' });
                    const x = EscCore.cell(rs);
                    const k = sc + '|' + w.key;
                    const tip = `${x.on} of ${x.answered} answered on time · ${x.received} received`
                        + (x.closed ? ` · ${x.closed} closed with no reply` : '')
                        + (x.over ? ` · ${x.over} overdue` : '') + (x.wait ? ` · ${x.wait} waiting` : '');
                    return el('td', { class: escCls(x.pct) },
                        el('button', {
                            class: E.sel && E.sel.k === k ? 'sel' : null, title: tip,
                            onclick: () => { E.sel = E.sel && E.sel.k === k ? null : { k }; setSearch(''); render(); }
                        }, x.pct == null ? '—' : x.pct.toFixed(1) + '%', el('small', { text: x.received })));
                })))));
        out.append(el('section', { class: 'panel' },
            el('h2', null, 'Answered within target, by centre and week',
                el('small', { text: `${W[0].label} to ${W[W.length - 1].label}` })),
            el('div', { class: 'hmwrap' }, scs.length ? grid : el('div', { class: 'empty', text: 'No tickets for this service center.' }))));

        // detail list: the selected cell, a whole centre, or the search box
        let list = null, title = '';
        const q = (state.q || '').trim().toLowerCase();
        if (q) {
            list = all.filter(r => r.ticket.toLowerCase().includes(q) || r.shop.toLowerCase().includes(q) || String(r.point).toLowerCase().includes(q));
            title = 'Search: ' + state.q.trim();
        } else if (E.sel) {
            const [sc, wk] = E.sel.k.split('|');
            if (wk === '*') {
                list = all.filter(r => r.sc === sc && escInRange(r, R));
                title = `${escScName(sc)} — ${W[0].label} to ${W[W.length - 1].label}`;
            } else {
                list = all.filter(r => r.sc === sc && escInRange(r, R) && r.week && String(r.week.key) === wk);
                title = `${escScName(sc)} — ${list[0] && list[0].week ? list[0].week.label : ''}`;
            }
        }
        if (list) {
            list.sort((a, b) => (a.landed || 0) - (b.landed || 0));
            const x = EscCore.cell(list);
            const pill = r => r.result === 'on' ? el('span', { class: 'pill ok', text: 'On time' })
                : r.result === 'late' ? el('span', { class: 'pill late', text: 'Late ' + escDur(r.lateBy) })
                : r.result === 'over' ? el('span', { class: 'pill over', text: 'Overdue ' + escDur(r.lateBy) })
                : r.result === 'closed' ? el('span', { class: 'pill', text: 'Closed, no reply' })
                : r.result === 'wait' ? el('span', { class: 'pill', text: 'Waiting' })
                : el('span', { class: 'pill', text: 'No target' });
            const tz = E.tz === 'L' ? 'London' : 'Central';
            const head = ['Ticket', 'Shop', 'Type', 'Status', 'Assigned to', `Landed (${tz})`, 'Respond by', 'First reply', 'Took', 'Result'];
            const csv = () => downloadCsv(`escalations-${title.replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '')}.csv`,
                ['Ticket', 'Centre', 'Week', 'Shop', 'Point', 'Type', 'Status', 'Assigned to', 'Landed', 'Raised', 'Respond by', 'First reply', 'Replied by', 'Took', 'Result'],
                list.map(r => [r.ticket, r.sc, r.week ? r.week.label : '', r.shop, r.point, r.type, r.status, r.assignee || 'Unassigned',
                    escFmt(r.landed), escFmt(r.raised), escFmt(r.respondBy), escFmt(r.first), r.firstBy, escDur(r.hrs), r.result]));
            out.append(el('section', { class: 'panel escdetail' },
                el('div', { class: 'toolbar' },
                    el('h2', { style: 'margin:0' }, title,
                        el('small', { text: `${x.received} tickets · ${x.on} of ${x.answered} answered on time`
                            + (x.closed ? ` · ${x.closed} closed with no reply` : '') + (x.over ? ` · ${x.over} overdue` : '') + (x.wait ? ` · ${x.wait} waiting` : '') })),
                    el('span', { class: 'spacer' }),
                    el('button', { class: 'btn sm', disabled: !list.length, onclick: csv }, 'Download CSV'),
                    E.sel ? el('button', { class: 'btn sm', onclick: () => { E.sel = null; render(); } }, 'Close') : null),
                el('div', { class: 'tablewrap' }, el('table', null,
                    el('thead', null, el('tr', null, head.map(h => el('th', { text: h, style: 'cursor:default' })))),
                    el('tbody', null, list.length ? list.map(r => el('tr', { class: r.result === 'over' ? 'crit' : null },
                        el('td', null, el('b', { text: r.ticket }), el('span', { class: 'prev', text: `${r.sc} · ${r.week ? r.week.label : ''}` })),
                        el('td', null, r.shop, el('span', { class: 'prev', text: r.point })),
                        el('td', { text: r.type.replace(/_/g, ' ') }),
                        el('td', { text: r.status }),
                        el('td', null, r.assignee ? r.assignee : el('span', { class: 'offroute', text: 'Unassigned' })),
                        el('td', { text: escFmt(r.landed) }),
                        el('td', { text: escFmt(r.respondBy) }),
                        el('td', null, r.first != null ? [escFmt(r.first), el('span', { class: 'prev', text: r.firstBy })] : el('span', { class: 'prev', text: 'No reply yet' })),
                        el('td', { text: escDur(r.hrs) }),
                        el('td', null, pill(r))))
                        : el('tr', null, el('td', { colspan: '10', class: 'empty', text: 'No tickets.' })))))));
        }

        // who counts as a centre reply
        const names = Object.keys(E.sides).sort((a, b) => E.sides[b].n - E.sides[a].n);
        out.append(el('details', { class: 'panel escwho' },
            el('summary', { text: 'Who counts as a centre reply' }),
            el('p', { class: 'sub', text: 'Only replies from people ticked here count as the centre answering. The guess: assignees are ticked, ServiceNow auto-posts are ignored, and people whose comments read like chasers ("Speedx…", "Could you please provide an update") are treated as Vinted. Fix anyone it got wrong; your choices are remembered in this browser.' }),
            el('div', { class: 'whogrid' }, names.map(n => el('label', { class: 'pickcheck' },
                el('input', {
                    type: 'checkbox', checked: escIsOurs(n),
                    onchange: e => { E.overrides[n] = e.target.checked; writeJson(ESC_WHO_KEY, E.overrides); escCompute(); render(); }
                }),
                n, el('small', { class: 'prev', style: 'display:inline;margin-left:4px', text: `${E.sides[n].n} comment${E.sides[n].n > 1 ? 's' : ''}${E.sides[n].auto ? ' · auto-post' : ''}` }))))));
        out.append(el('p', { class: 'sub', style: 'margin-top:12px', text: 'Weeks are ISO weeks (Monday start) of when the ticket landed with the centre (12 hours before its respond-by time). The range is the 49 days up to now by respond-by time, like Pulse. Get all exports exports the All open and Closed tabs and merges them, so open and closed tickets both count.' }));
        return out;
    }


    ////////////////////////////////////////////////////////////
    // DSPs (Pulse routes board, same data as the daily DQA)
    ////////////////////////////////////////////////////////////

    // Same data as the daily DQA: /api/routes/board for today and the 7 days before.
    // Requests go through the Pulse queue at least 3 seconds apart. Finished days are
    // remembered in this browser, so a reload only asks Pulse for today and yesterday
    // plus any day not saved yet. Driver names are dropped as soon as a day arrives.
    const DSP_CACHE_KEY = 'pulseOpsExplorer.dspBoard';
    const DSP_DAYS = 8;
    const DSP_GAP_MS = 3000;
    const DSP_SHORT = {
        'SAT Fineline Carriers LLC': 'Fineline Carriers', 'SAT Mighty Parcel LLC': 'Mighty Parcel',
        'AUS Direct-Servic TT LLC': 'Direct-Servic TT', 'AUS LuxMile Distributions LLC': 'LuxMile Distributions',
        'AUS Golden Logistics Services': 'Golden Logistics', 'BWI-ELITEEXPRESS LOGISTICS LLC': 'BWI EliteExpress'
    };
    const dspName = c => c ? (DSP_SHORT[c] || String(c).replace(/^[A-Z]{3}\s+/, '').replace(/,?\s+(LLC|Inc\.?)$/i, '')) : 'No carrier assigned';
    const DSP_WHY = { 'Closed Business Hours': 'Shop closed when driver arrived' };
    const DSP_RESULT = { all: 'All picked up', some: 'Partly picked up', failed: 'Failed', pending: 'Not visited' };

    const dspState = { days: readJson(DSP_CACHE_KEY), loading: false, progress: '', error: '', open: null };

    const dspCentres = () => String(settings.dspCentres || '').toUpperCase().split(/[^A-Z]+/).filter(Boolean);
    const ctMMDD = d => d.toLocaleDateString('en-US', { timeZone: 'America/Chicago', month: '2-digit', day: '2-digit' }).replace('/', '');
    const ctISO = d => d.toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
    function dspDayList() {
        const now = Date.now();
        return [...Array(DSP_DAYS)].map((_, i) => {
            const d = new Date(now - (DSP_DAYS - 1 - i) * 864e5);
            return { mmdd: ctMMDD(d), iso: ctISO(d) };
        });
    }
    const dspWeekday = iso => new Date(iso + 'T12:00:00').toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' });

    function dspTrim(j, centres) {
        const keep = new Set(centres);
        return Object.assign({}, j, {
            routes: (j.routes || []).filter(r => !keep.size || keep.has(r[4])).map(r => {
                r = [...r];
                r[2] = null; // driver name
                if (Array.isArray(r[14])) r[14] = r[14].map(s => { s = [...s]; s[2] = null; s[3] = null; return s; });
                return r;
            })
        });
    }

    async function loadDsp(force) {
        if (dspState.loading) return;
        const centres = dspCentres();
        dspState.loading = true;
        dspState.error = '';
        const days = dspDayList();
        const todayIso = days[days.length - 1].iso;
        const yIso = days[days.length - 2].iso;
        const cached = dspState.days || {};
        const sameCentres = d => d && d.centres && d.centres.join() === centres.join();
        const need = days.filter(d => force || d.iso === todayIso || d.iso === yIso || !sameCentres(cached[d.iso]));
        const fresh = {};
        days.forEach(d => { if (cached[d.iso] && sameCentres(cached[d.iso])) fresh[d.iso] = cached[d.iso]; });
        let n = 0;
        try {
            for (const d of need) {
                dspState.progress = `Asking Pulse for ${dspWeekday(d.iso)} (${++n} of ${need.length})…`;
                renderSoon();
                const j = await queued(async () => {
                    const wait = lastPulseHit + DSP_GAP_MS - Date.now();
                    if (wait > 0) await sleep(wait);
                    const res = await fetch(`${ORIGIN}/api/routes/board?day=${d.mmdd}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
                    if (res.status === 429 || res.status === 503) throw new Error('Pulse says access is temporarily limited. Kept the days already loaded; try again after the hour.');
                    if (res.status === 401 || res.status === 403) throw new Error(LOGIN);
                    if (!res.ok) throw new Error(`Pulse returned ${res.status} for ${d.mmdd}`);
                    return res.json();
                });
                fresh[d.iso] = { mmdd: d.mmdd, centres, data: dspTrim(j, centres) };
            }
        } catch (e) {
            dspState.error = e.message;
        }
        dspState.days = fresh;
        // every centre for 8 days can be more than the browser will keep; then it just isn't remembered
        try { localStorage.setItem(DSP_CACHE_KEY, JSON.stringify(fresh)); }
        catch (e) { try { localStorage.removeItem(DSP_CACHE_KEY); } catch (e2) { /* ignore */ } }
        dspState.loading = false;
        dspState.progress = '';
        render();
    }

    // Pulse copies a shop's pickup totals onto every route that stops there,
    // so each shop counts once per DSP per day. Split routes (:A, :B) roll up to the parent.
    function dspStats() {
        const out = [];
        const days = dspState.days || {};
        for (const iso of Object.keys(days).sort()) {
            const d = days[iso].data || {};
            const m = new Map();
            for (const r of d.routes || []) {
                const sc = String(r[4] || ''), dsp = dspName(r[1]), key = sc + '|' + dsp;
                const id = String(r[0]), base = id.split(':')[0];
                let a = m.get(key);
                if (!a) { a = { iso, sc, dsp, routes: new Set(), splits: 0, notAccepted: 0, shops: new Map() }; m.set(key, a); }
                a.routes.add(base);
                if (id.includes(':')) a.splits++;
                if (r[3] === 'TO_BE_ACCEPTED') a.notAccepted++;
                for (const s of r[14] || []) {
                    const sid = String(s[0]);
                    const stop = { id: sid, name: String(s[1] || ''), exp: +s[4] || 0, got: +s[5] || 0, st: String(s[10] || 'pending'),
                        why: (Array.isArray(s[8]) ? s[8] : []).map(x => [String(x[0]), +x[1] || 0]), routes: [id] };
                    const p = a.shops.get(sid);
                    if (!p) a.shops.set(sid, stop);
                    else { if (!p.routes.includes(id)) p.routes.push(id); if (stop.exp > p.exp) Object.assign(p, stop, { routes: p.routes }); }
                }
            }
            for (const a of m.values()) {
                const st = [...a.shops.values()];
                a.exp = st.reduce((t, s) => t + s.exp, 0);
                a.got = st.reduce((t, s) => t + s.got, 0);
                a.nShops = st.length;
                a.full = st.filter(s => s.st === 'all').length;
                a.some = st.filter(s => s.st === 'some').length;
                a.failed = st.filter(s => s.st === 'failed').length;
                a.pending = st.filter(s => s.st === 'pending').length;
                a.why = new Map();
                st.forEach(s => s.why.forEach(([w, n]) => a.why.set(w, (a.why.get(w) || 0) + n)));
                a.nRoutes = a.routes.size;
                a.feedAt = d.feedAt || '';
                out.push(a);
            }
        }
        return out;
    }
    const dspPct = a => a.exp ? a.got / a.exp * 100 : null;
    const dspFmtPct = v => v == null ? '–' : v.toFixed(1) + '%';
    const dspWhyText = why => [...why.entries()].sort((x, y) => y[1] - x[1]).map(([w, n]) => `${DSP_WHY[w] || w} (${n})`).join('; ');
    const dspScOk = sc => state.sc === 'ALL' || state.sc === sc;

    function dspRoutesFile() {
        const days = dspState.days || {};
        const isos = Object.keys(days).sort();
        const out = {
            source: 'DropX Pulse /api/routes/board',
            serviceCentres: dspCentres(),
            routeFieldOrder: ['routeId', 'company', 'driverName (redacted)', 'status', 'serviceCentre', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10', 'n11', 'n12', 'n13', 'stops'],
            days: {}
        };
        isos.forEach(iso => { out.days[days[iso].mmdd] = days[iso].data; });
        const last = isos.length ? days[isos[isos.length - 1]].mmdd : ctMMDD(new Date());
        const blob = new state.win.Blob([JSON.stringify(out)], { type: 'application/json' });
        const url = state.win.URL.createObjectURL(blob);
        const a = el('a', { href: url, download: `pulse_routes_${last}.json` });
        state.doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => state.win.URL.revokeObjectURL(url), 5000);
    }

    function dspScorecardCsv(stats) {
        downloadCsv(`DSP_scorecard_${ctISO(new Date())}.csv`,
            ['Date', 'Day', 'Centre', 'DSP', 'Routes', 'Split routes', 'Routes not accepted', 'Shops', 'All picked up', 'Partly picked up', 'Failed', 'Not visited', 'Parcels expected', 'Parcels picked up', 'Pickup %', 'Missed reasons (parcels)'],
            stats.map(a => [a.iso, dspWeekday(a.iso).split(',')[0], a.sc, a.dsp, a.nRoutes, a.splits, a.notAccepted, a.nShops, a.full, a.some, a.failed, a.pending,
                a.exp, a.got, a.exp ? (a.got / a.exp * 100).toFixed(1) : '', dspWhyText(a.why)]));
    }

    function dspShopsCsv(stats) {
        const lines = [];
        stats.forEach(a => [...a.shops.values()].sort((x, y) => x.name.localeCompare(y.name)).forEach(s => lines.push(
            [a.iso, a.sc, a.dsp, s.routes.join(' '), s.id, s.name, s.exp, s.got, DSP_RESULT[s.st] || s.st, dspWhyText(new Map(s.why))])));
        downloadCsv(`DSP_shops_${ctISO(new Date())}.csv`,
            ['Date', 'Centre', 'DSP', 'Route', 'Shop ID', 'Shop', 'Parcels expected', 'Parcels picked up', 'Result', 'Missed reasons (parcels)'], lines);
    }

    function dspCount() {
        if (!dspState.days) return null;
        const today = ctISO(new Date());
        return dspStats().filter(a => a.iso === today && dspScOk(a.sc)).reduce((t, a) => t + a.notAccepted, 0) || null;
    }

    const DSP_TEMPLATE = "<!doctype html>\n<html lang=\"en\">\n<head>\n<meta charset=\"utf-8\">\n<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n<title>__TITLE__</title>\n<link rel=\"preconnect\" href=\"https://fonts.googleapis.com\">\n<link href=\"https://fonts.googleapis.com/css2?family=Archivo:wght@500;700;800&family=IBM+Plex+Sans:wght@400;500;600&display=swap\" rel=\"stylesheet\">\n<style>\n:root{\n  --bg:#E9EDF1; --panel:#FFFFFF; --ink:#16212B; --muted:#5B6874; --line:#D3DAE1;\n  --route:#0E5C68; --route-soft:#DCEEF0;\n  --breach:#B8322B; --breach-soft:#F7E1DF;\n  --warn:#9A6A12; --warn-soft:#F6EBD3;\n  --new:#4E43B5; --new-soft:#E6E3F7;\n  --ok:#2E7D4F;\n  --head:\"Archivo\", \"Arial Narrow\", system-ui, sans-serif;\n  --body:\"IBM Plex Sans\", system-ui, -apple-system, \"Segoe UI\", sans-serif;\n  color-scheme: light;\n}\n@media (prefers-color-scheme: dark){\n  :root{\n    --bg:#121A21; --panel:#1A242D; --ink:#E4EAEF; --muted:#9AA8B4; --line:#2D3A45;\n    --route:#5CC2CF; --route-soft:#173840;\n    --breach:#F07A72; --breach-soft:#3D1E1C;\n    --warn:#E3B45A; --warn-soft:#3A2E15;\n    --new:#A99FF2; --new-soft:#2A2550;\n    --ok:#6BC991;\n    color-scheme: dark;\n  }\n}\n*{box-sizing:border-box}\nhtml,body{margin:0}\nbody{background:var(--bg);color:var(--ink);font:15px/1.5 var(--body);font-variant-numeric:tabular-nums}\nbutton,select,input{font:inherit;color:inherit}\n:focus-visible{outline:2px solid var(--route);outline-offset:2px}\n.wrap{max-width:1280px;margin:0 auto;padding:20px 20px 60px}\n\nheader{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:end;justify-content:space-between;margin-bottom:18px}\nh1{font:800 28px/1.1 var(--head);margin:0;letter-spacing:-.01em}\n.sub{color:var(--muted);font-size:14px;margin-top:4px}\n.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}\n.btn{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 12px;cursor:pointer}\n.btn:hover{border-color:var(--route)}\n.btn.primary{background:var(--route);border-color:var(--route);color:#fff}\n@media (prefers-color-scheme: dark){.btn.primary{color:#0b1a1d}}\nselect,input[type=search]{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 10px}\n\n/* Service-centre strip: the one bold element */\n.strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(140px,1fr));gap:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;margin-bottom:18px}\n.sc{border:0;border-right:1px solid var(--line);background:transparent;text-align:left;padding:14px 16px 12px;cursor:pointer;position:relative}\n.sc:last-child{border-right:0}\n.sc .code{font:800 26px/1 var(--head);letter-spacing:.02em}\n.sc .nums{display:flex;gap:14px;margin-top:10px;font-size:13px;color:var(--muted)}\n.sc .nums b{display:block;font:700 20px/1.1 var(--head);color:var(--ink)}\n.sc .nums .hot b{color:var(--breach)}\n.sc[aria-pressed=true]{background:var(--route-soft)}\n.sc[aria-pressed=true]::after{content:\"\";position:absolute;left:0;right:0;bottom:0;height:4px;background:var(--route)}\n.sc{border-bottom:1px solid var(--line)}\n\nnav.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);margin-bottom:16px;overflow-x:auto}\n.tab{border:0;background:none;padding:9px 14px;cursor:pointer;color:var(--muted);border-bottom:3px solid transparent;white-space:nowrap}\n.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--route);font-weight:600}\n.tab .ct{font-size:12px;margin-left:6px;color:var(--muted)}\n\n.grid2{display:grid;grid-template-columns:1.4fr 1fr;gap:16px}\n@media (max-width:900px){.grid2{grid-template-columns:1fr}}\n.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px}\n.panel h2{font:700 17px/1.2 var(--head);margin:0 0 12px}\n.panel h2 small{font:400 13px var(--body);color:var(--muted);margin-left:8px}\n\n.alert{display:grid;grid-template-columns:6px 1fr;gap:12px;padding:10px 0;border-top:1px solid var(--line)}\n.alert:first-of-type{border-top:0}\n.alert .bar{border-radius:3px}\n.alert.high .bar{background:var(--breach)} .alert.medium .bar{background:var(--warn)} .alert.low .bar{background:var(--muted)}\n.alert .t{font-weight:600}\n.alert .d{color:var(--muted);font-size:14px}\n\n.counts{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}\n.count{border:1px solid var(--line);border-radius:8px;padding:10px 12px;cursor:pointer;background:none;text-align:left}\n.count:hover{border-color:var(--route)}\n.count b{display:block;font:700 26px/1.1 var(--head)}\n.count span{color:var(--muted);font-size:13px}\n.count.breach b{color:var(--breach)} .count.warn b{color:var(--warn)} .count.new b{color:var(--new)}\n\n.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}\n.seg{display:inline-flex;border:1px solid var(--line);border-radius:6px;overflow:hidden}\n.seg button{border:0;background:var(--panel);padding:6px 12px;cursor:pointer;border-right:1px solid var(--line)}\n.seg button:last-child{border-right:0}\n.seg button[aria-pressed=true]{background:var(--route);color:#fff}\n@media (prefers-color-scheme: dark){.seg button[aria-pressed=true]{color:#0b1a1d}}\n\n.tablewrap{overflow-x:auto;background:var(--panel);border:1px solid var(--line);border-radius:10px}\ntable{border-collapse:collapse;width:100%;font-size:14px}\nth,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}\nth{font-weight:600;color:var(--muted);font-size:13px;position:sticky;top:0;background:var(--panel);white-space:nowrap}\ntbody tr:last-child td{border-bottom:0}\ntr.ticket td{background:var(--breach-soft)}\ntd.num{text-align:right}\n.route{display:inline-block;font-weight:600;color:var(--route);background:var(--route-soft);border-radius:4px;padding:1px 7px;white-space:nowrap}\n.offroute{color:var(--warn);font-weight:600}\n.prev{display:block;color:var(--muted);font-size:12px}\n.pill{display:inline-block;border-radius:4px;padding:1px 7px;font-size:12px;font-weight:600}\n.pill.removal,.pill.closure{background:var(--breach);color:#fff}\n.pill.confirmed{background:var(--route-soft);color:var(--route)}\n.pill.possible{background:var(--warn-soft);color:var(--warn)}\n.empty{padding:28px;text-align:center;color:var(--muted)}\n.newtix{margin-bottom:16px;border-left:4px solid var(--new)}\n.newtix .tablewrap{border:0;border-radius:0}\n.newtix .pudo{font:12px/1 ui-monospace,Menlo,Consolas,monospace;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:2px 5px}\n.pill.tix{background:var(--new-soft);color:var(--new)}\na.tixlink{color:var(--new);font-weight:600}\n\ndetails.dsp{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:10px}\ndetails.dsp summary{cursor:pointer;padding:12px 16px;display:flex;gap:12px;align-items:baseline;list-style:none}\ndetails.dsp summary::-webkit-details-marker{display:none}\ndetails.dsp summary::before{content:\"\u25b8\";color:var(--muted);transition:transform .15s}\ndetails.dsp[open] summary::before{transform:rotate(90deg)}\ndetails.dsp summary b{font:700 16px var(--head)}\ndetails.dsp summary span{color:var(--muted);font-size:13px}\n.parcel{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;padding:10px 16px;border-top:1px solid var(--line)}\n.parcel .meta{font-size:14px}\n.parcel .meta .trk{font-weight:600}\n.parcel .meta .desc{color:var(--muted)}\n.parcel .meta .shop{margin-top:2px}\n.parcel .meta .shop .pudo{font:12px/1 ui-monospace,Menlo,Consolas,monospace;color:var(--muted);border:1px solid var(--line);border-radius:4px;padding:2px 5px;margin-left:8px;vertical-align:1px}\n.parcel .meta .addr{color:var(--muted);font-size:13px}\n.photos{display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end}\n.photos a{display:block;width:84px;height:84px;border-radius:6px;overflow:hidden;border:1px solid var(--line);background:var(--bg)}\n.photos img{width:100%;height:100%;object-fit:cover;display:block}\n.driverhead{padding:8px 16px;font-weight:600;font-size:14px;background:var(--bg);border-top:1px solid var(--line)}\n\n.trend svg{width:100%;height:auto;display:block}\n.trend text{fill:var(--muted);font-size:11px;font-family:var(--body)}\n\n.drop{border:2px dashed var(--line);border-radius:12px;padding:48px 20px;text-align:center;background:var(--panel)}\n.drop.over{border-color:var(--route);background:var(--route-soft)}\n.drop h2{font:700 22px var(--head);margin:0 0 8px}\n.drop p{color:var(--muted);max-width:60ch;margin:6px auto 16px}\n.wb{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-top:1px solid var(--line)}\n.wb:first-child{border-top:0}\n.wb code{color:var(--muted);font-size:13px;word-break:break-all}\n.hidden{display:none!important}\n.pill.wait{background:var(--warn-soft);color:var(--warn)}\n.pill.other{background:var(--new-soft);color:var(--new)}\ntd.hot{color:var(--breach);font-weight:600}\ntr.flagwait td{background:var(--warn-soft)}\n.panel + .panel{margin-top:16px}\n.wrapcell{white-space:normal;min-width:240px;max-width:420px;color:var(--muted);font-size:13px}\nth.num{text-align:right}\n.linkbtn{border:0;background:none;padding:0;cursor:pointer;color:var(--route);font-weight:600;text-align:left}\n.linkbtn[aria-pressed=true]{text-decoration:underline;text-underline-offset:3px}\ntd .bad,td.bad,span.bad{color:var(--breach);font-weight:600}\ntd .meh,span.meh{color:var(--warn);font-weight:600}\n.pill.skip{background:var(--bg);color:var(--muted);border:1px solid var(--line)}\n.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin-top:8px;font-size:13px;color:var(--muted)}\n.legend i{display:inline-block;width:14px;height:4px;border-radius:2px;margin-right:6px;vertical-align:middle}\n.dspview > * + *{margin-top:16px}\n.dspview > p.sub{margin-top:8px}\n.dspcentre > * + *{margin-top:16px}\ntr.daystart td{border-top:2px solid var(--line)}\ntr.daystart:first-child td{border-top:0}\nh2.centrehead{font:800 26px/1 var(--head);letter-spacing:.02em;margin:28px 0 12px;padding-bottom:8px;border-bottom:3px solid var(--route)}\n.dspview > .dspcentre:first-of-type h2.centrehead{margin-top:8px}\n@media (prefers-reduced-motion: reduce){*{transition:none!important}}\n</style>\n</head>\n<body>\n<div class=\"wrap\">\n  <header>\n    <div>\n      <h1 id=\"title\">DQA</h1>\n      <div class=\"sub\" id=\"sub\">No reports loaded</div>\n    </div>\n    <div class=\"controls\">\n      <select id=\"daySel\" aria-label=\"Report date\" class=\"hidden\"></select>\n      <button class=\"btn primary hidden\" id=\"openFolder\">Open DQA folder</button>\n      <button class=\"btn hidden\" id=\"openFiles\">Open files</button>\n      <input type=\"file\" id=\"fileIn\" accept=\".json,application/json\" multiple class=\"hidden\">\n      <input type=\"file\" id=\"dirIn\" webkitdirectory class=\"hidden\">\n    </div>\n  </header>\n\n  <section id=\"start\" class=\"drop\">\n    <h2>Load your DQA reports</h2>\n    <p>Open your <b>Downloads</b> folder, or drop your <code>dqa_\u2026json</code> files here. Load several days to see trends.</p>\n    <button class=\"btn primary\" id=\"openFolder2\">Open DQA folder</button>\n    <button class=\"btn\" id=\"demo\">Preview with sample data</button>\n  </section>\n\n  <main id=\"app\" class=\"hidden\">\n    <div class=\"strip\" id=\"strip\" role=\"group\" aria-label=\"Service centre filter\"></div>\n    <nav class=\"tabs\" id=\"tabs\" role=\"tablist\"></nav>\n    <div id=\"view\"></div>\n  </main>\n</div>\n\n<script type=\"application/json\" id=\"dsp-embedded\">__DSP_DATA__</script>\n<script type=\"application/json\" id=\"dqa-embedded\">__DQA_DATA__</script>\n<script>\n(function(){\nlet SCS = [];\nconst state = { days:new Map(), date:null, sc:\"ALL\", tab:\"dsp\", storeView:\"breaching\", q:\"\" };\nconst $ = s => document.querySelector(s);\n\nfunction el(tag, props, ...kids){\n  const n = document.createElement(tag);\n  if (props) for (const [k,v] of Object.entries(props)){\n    if (v == null || v === false) continue;\n    if (k === \"class\") n.className = v;\n    else if (k === \"text\") n.textContent = v;\n    else if (k.startsWith(\"on\")) n.addEventListener(k.slice(2), v);\n    else n.setAttribute(k, v === true ? \"\" : v);\n  }\n  for (const c of kids.flat(Infinity)) if (c != null && c !== false) n.append(c instanceof Node ? c : document.createTextNode(String(c)));\n  return n;\n}\nconst arr = x => Array.isArray(x) ? x : [];\nconst norm = s => String(s ?? \"\").toLowerCase();\n\n/* ---------- loading ---------- */\nfunction addDay(obj, label){\n  if (!obj || typeof obj !== \"object\" || !String(obj.schema||\"\").startsWith(\"dqa\") || !obj.date){\n    console.warn(\"Skipped (not a DQA data file):\", label); return false;\n  }\n  const prev = state.days.get(obj.date);\n  if (prev && String(prev.generated_at||\"\") > String(obj.generated_at||\"\")) return true;\n  state.days.set(obj.date, obj); return true;\n}\nasync function readFiles(files){\n  let n = 0;\n  for (const f of files){\n    if (!/\\.json$/i.test(f.name)) continue;\n    try { const o = JSON.parse(await f.text()); if (addRoutesFile(o) || addDay(o, f.name)) n++; } catch(e){ console.warn(\"Bad JSON:\", f.name, e); }\n  }\n  if (!n){ alert(\"No DQA data files found. Look in Downloads for files starting with dqa_ and ending in .json.\"); return; }\n  afterLoad();\n}\nasync function openFolder(){\n  if (window.showDirectoryPicker){\n    try{\n      const dir = await showDirectoryPicker({ id:\"dqa-reports\", mode:\"read\" });\n      const files = [];\n      for await (const h of dir.values()) if (h.kind === \"file\" && /^(dqa_\\d{4}-\\d{2}-\\d{2}|pulse_routes).*\\.json$/i.test(h.name)) files.push(await h.getFile());\n      readFiles(files);\n    }catch(e){ if (e.name !== \"AbortError\") $(\"#dirIn\").click(); }\n  } else $(\"#dirIn\").click();\n}\nfunction afterLoad(){\n  const dates = [...state.days.keys()].sort().reverse();\n  state.date = dates[0];\n  const sel = $(\"#daySel\"); sel.replaceChildren(...dates.map(d => el(\"option\",{value:d,text:fmtDate(d)})));\n  sel.value = state.date; sel.classList.remove(\"hidden\");\n  $(\"#start\").classList.add(\"hidden\"); $(\"#app\").classList.remove(\"hidden\");\n  render();\n}\nfunction fmtDate(d){ const t = new Date(d+\"T12:00:00\"); return t.toLocaleDateString(undefined,{weekday:\"short\",month:\"short\",day:\"numeric\",year:\"numeric\"}); }\n\n/* ---------- data helpers ---------- */\nconst day = () => state.days.get(state.date) || {};\nfunction scFilter(rows){ return state.sc === \"ALL\" ? rows : rows.filter(r => r.service_centre === state.sc); }\nfunction search(rows, keys){\n  if (!state.q) return rows; const q = norm(state.q);\n  return rows.filter(r => keys.some(k => norm(r[k]).includes(q)));\n}\nfunction countBy(rows, sc){ return rows.filter(r => r.service_centre === sc).length; }\n\n/* ---------- strip ---------- */\nfunction renderStrip(){\n  const d = day(), br = arr(d.breaching_stores), lo = arr(d.no_route_stores);\n  const tile = (code, b, l) => el(\"button\",{class:\"sc\",\"aria-pressed\":String(state.sc===code),onclick:()=>{state.sc=code;render();}},\n    el(\"div\",{class:\"code\",text:code===\"ALL\"?\"All\":code}),\n    el(\"div\",{class:\"nums\"},\n      el(\"div\",{class:b?\"hot\":\"\"}, el(\"b\",{text:b}), \"breaching\"),\n      el(\"div\",{class:l?\"hot\":\"\"}, el(\"b\",{text:l}), \"no route today\")));\n  $(\"#strip\").replaceChildren(tile(\"ALL\", br.length, lo.length), ...SCS.map(s => tile(s, countBy(br,s), countBy(lo,s))));\n}\n\n/* ---------- tabs ---------- */\nconst TABS = [\n  [\"dsp\",\"DSPs\"], [\"stores\",\"Stores\"], [\"routes\",\"Routes\"], [\"deliveries\",\"Deliveries\"]\n];\nfunction renderTabs(){\n  const d = day();\n  const ct = { today: Array.isArray(d.new_tickets) ? scFilter(d.new_tickets).length : null, stores: scFilter(arr(d.breaching_stores)).length, routes: scFilter(arr(d.routes)).length, deliveries: d.delivery_hours ? scFilter(arr(d.delivery_hours.shops)).length : null, watch: arr(d.watchlist).length, books: arr(d.workbooks).length };\n  $(\"#tabs\").replaceChildren(...TABS.map(([id,label]) => el(\"button\",{class:\"tab\",role:\"tab\",\"aria-selected\":String(state.tab===id),onclick:()=>{state.tab=id;state.q=\"\";render();}},\n    label, ct[id] != null ? el(\"span\",{class:\"ct\",text:ct[id]}) : null)));\n}\n\n/* ---------- cells ---------- */\nfunction routeCell(r){\n  const today = r.route_today ?? r.route;\n  if (today) return el(\"span\",null, String(today).split(\"; \").map((t,i) => [i ? \" \" : \"\", el(\"span\",{class:\"route\",text:t})]),\n    String(r.route_status||\"\").includes(\"TO_BE_ACCEPTED\") ? [\" \", el(\"span\",{class:\"pill wait\",text:\"not accepted\"})] : null);\n  return el(\"span\",null, el(\"span\",{class:\"offroute\",text:\"Not on route\"}), r.previous_route ? el(\"span\",{class:\"prev\",text:\"last: \"+r.previous_route}) : null);\n}\nfunction ticketCell(t){\n  if (!t) return \"\";\n  return el(\"span\",null, el(\"span\",{class:\"pill \"+([\"removal\",\"closure\"].includes(norm(t.type)) ? norm(t.type) : \"other\"),text:String(t.type||\"ticket\").replace(/_/g,\" \")}), \" \", t.id||\"\", t.status ? el(\"span\",{class:\"prev\",text:t.status}) : null);\n}\nfunction table(cols, rows, rowClass){\n  cols = cols.filter(c => c && c.h !== \"Ticket\");\n  if (!rows.length) return el(\"div\",{class:\"tablewrap\"}, el(\"div\",{class:\"empty\",text:\"Nothing here for this filter.\"}));\n  return el(\"div\",{class:\"tablewrap\"}, el(\"table\",null,\n    el(\"thead\",null, el(\"tr\",null, cols.map(c => el(\"th\",{class:c.num?\"num\":null,text:c.h})))),\n    el(\"tbody\",null, rows.map(r => el(\"tr\",{class:rowClass?rowClass(r):null}, cols.map(c => {\n      const v = c.f ? c.f(r) : (r[c.k] ?? \"\");\n      return el(\"td\",{class:c.num?\"num\":null}, v);\n    }))))));\n}\nconst storeCols = [\n  {h:\"Store ID\",k:\"store_id\"},{h:\"Store\",k:\"name\"},{h:\"Location\",k:\"location\"},{h:\"SC\",k:\"service_centre\"},\n  {h:\"Backlog\",k:\"backlog\",num:true},{h:\"Breaching\",k:\"breaching\",num:true},{h:\"Route\",f:routeCell},{h:\"Open ticket\",f:r=>ticketCell(r.ticket)}\n];\nconst ticketRow = r => r.ticket && norm(r.ticket.status) !== \"closed\" ? \"ticket\" : null;\n\n/* ---------- views ---------- */\nfunction viewToday(){\n  const d = day();\n  const alerts = arr(d.alerts).filter(a => state.sc===\"ALL\" || !a.service_centre || a.service_centre===state.sc);\n  const order = {high:0,medium:1,low:2};\n  alerts.sort((a,b)=>(order[a.level]??3)-(order[b.level]??3));\n  const go = (tab, sv) => () => { state.tab=tab; if (sv) state.storeView=sv; render(); };\n  const n = k => scFilter(arr(d[k])).length;\n  const ticketed = scFilter(arr(d.focus_stores).concat(arr(d.breaching_stores), arr(d.about_to_breach), arr(d.no_route_stores))).filter(ticketRow);\n  const uniqTicket = new Set(ticketed.map(r=>r.store_id).concat(scFilter(arr(d.new_tickets)).map(t=>t.store_id))).size;\n  const runs = arr(d.runs).map(r => `${r.slot} ${r.at ? new Date(r.at).toLocaleTimeString([], {hour:\"numeric\",minute:\"2-digit\"}) : \"\"}${r.status && r.status!==\"ok\" ? \" (\"+r.status+\")\" : \"\"}`).join(\", \");\n\n  const nt = scFilter(arr(d.new_tickets));\n  const tURL = u => !u ? null : /^https?:/.test(u) ? u : \"https://pulse.wearedropx.com\" + (u.startsWith(\"/\") ? u : \"/tickets/\" + u);\n  const ticketsPanel = el(\"section\",{class:\"panel newtix\"},\n    el(\"h2\",null,\"My tickets\", el(\"small\",{text:nt.length ? (nt.every(t=>t.assigned) ? nt.length+\" open, assigned to you\" : nt.filter(t=>!t.assigned).length+\" not assigned yet\") : \"none\"})),\n    nt.length ? el(\"div\",{class:\"tablewrap\"}, el(\"table\",null,\n      el(\"thead\",null, el(\"tr\",null, [\"Ticket\",\"Shop\",\"PUDO\",\"SC\",\"Type\",\"Raised\",\"Respond by\",\"Status\",\"SLA\",\"Backlog\",\"Route today\"].map(h => el(\"th\",{text:h})))),\n      el(\"tbody\",null, nt.map(t => el(\"tr\",null,\n        el(\"td\",null, tURL(t.url) ? el(\"a\",{href:tURL(t.url),target:\"_blank\",rel:\"noopener\",class:\"tixlink\",text:t.ticket_id||\"Open\"}) : (t.ticket_id||\"\")),\n        el(\"td\",{text:t.shop_name||\"\"}),\n        el(\"td\",null, t.store_id ? el(\"span\",{class:\"pudo\",text:t.store_id}) : \"\"),\n        el(\"td\",{text:t.service_centre||\"\"}),\n        el(\"td\",null, el(\"span\",{class:\"pill tix\",text:t.type||\"\"})),\n        el(\"td\",{text:t.raised||\"\"}),\n        el(\"td\",{text:t.respond_by||\"\"}),\n        el(\"td\",{text:String(t.status||\"\").replace(/_/g,\" \")}),\n        el(\"td\",{text:t.sla||\"\"}),\n        el(\"td\",{class:\"num\"}, t.waiting != null ? String(t.waiting) : \"\", t.breaching ? el(\"span\",{class:\"prev\",style:\"color:var(--breach)\",text:t.breaching+\" breaching\"}) : null),\n        el(\"td\",null, t.route_today !== undefined ? routeCell({route_today: t.route_today === \"Not on route\" ? \"\" : t.route_today}) : \"\"),))))) :\n      el(\"div\",{class:\"empty\",text: Array.isArray(d.new_tickets) ? \"No open tickets for this filter.\" : \"This day\u2019s file has no new-ticket data.\"}));\n\n  return el(\"div\",null, ticketsPanel, el(\"div\",{class:\"grid2\"},\n    el(\"section\",{class:\"panel\"},\n      el(\"h2\",null,\"Needs attention\", el(\"small\",{text:alerts.length+\" alert\"+(alerts.length===1?\"\":\"s\")})),\n      alerts.length ? alerts.map(a => el(\"div\",{class:\"alert \"+(a.level||\"low\")},\n        el(\"div\",{class:\"bar\"}),\n        el(\"div\",null, el(\"div\",{class:\"t\",text:a.title||\"Alert\"}),\n          el(\"div\",{class:\"d\"}, [a.detail, a.store_id && \"Store \"+a.store_id, a.route && \"Route \"+a.route, a.escalate_via && \"Escalate via \"+a.escalate_via].filter(Boolean).join(\". \"))))) :\n        el(\"div\",{class:\"empty\",text:\"No alerts for this run.\"})),\n    el(\"section\",{class:\"panel\"},\n      el(\"h2\",null,\"Today at a glance\"),\n      el(\"div\",{class:\"counts\"},\n        el(\"button\",{class:\"count breach\",onclick:go(\"stores\",\"breaching\")}, el(\"b\",{text:n(\"breaching_stores\")}), el(\"span\",{text:\"Breaching stores\"})),\n        el(\"button\",{class:\"count warn\",onclick:go(\"stores\",\"about\")}, el(\"b\",{text:n(\"about_to_breach\")}), el(\"span\",{text:\"About to breach\"})),\n        el(\"button\",{class:\"count breach\",onclick:go(\"stores\",\"noroute\")}, el(\"b\",{text:n(\"no_route_stores\")}), el(\"span\",{text:\"Shops with no route today\"})),\n        el(\"button\",{class:\"count\",onclick:go(\"stores\",\"old\")}, el(\"b\",{text:n(\"old_parcels\")}), el(\"span\",{text:\"Parcels waiting 10+ working days\"})),\n        el(\"button\",{class:\"count warn\",onclick:go(\"stores\",\"churning\")}, el(\"b\",{text:n(\"churning_stores\")}), el(\"span\",{text:\"Churning stores\"})),\n        el(\"button\",{class:\"count new\",onclick:go(\"stores\",\"new\")}, el(\"b\",{text:n(\"new_stores\")}), el(\"span\",{text:\"New PUDO stores\"})),\n        el(\"button\",{class:\"count breach\",onclick:go(\"today\")}, el(\"b\",{text:uniqTicket}), el(\"span\",{text:\"Stores with open tickets\"})),\n        el(\"button\",{class:\"count\",onclick:go(\"watch\")}, el(\"b\",{text:arr(d.watchlist).length}), el(\"span\",{text:\"On watchlists\"}))),\n      runs ? el(\"p\",{class:\"sub\",text:\"Runs: \"+runs}) : null)));\n}\n\nfunction viewStores(){\n  const d = day();\n  if (state.storeView === \"focus\") state.storeView = \"breaching\";\n  const views = {\n    breaching:[\"Breaching (top 50)\", arr(d.breaching_stores), [{h:\"#\",k:\"rank\",num:true}, ...storeCols]],\n    about:[\"About to breach\", arr(d.about_to_breach), storeCols],\n    noroute:[\"No route today\", arr(d.no_route_stores), [...storeCols.slice(0,6), {h:\"About\",k:\"about_to_breach\",num:true}, {h:\"Oldest (wd)\",f:r=>el(\"span\",{class:r.oldest_wait_wd>=10?\"offroute\":null,text:r.oldest_wait_wd??\"\"}),num:true}, storeCols[7]]],\n    old:[\"Waiting 10+ days\", arr(d.old_parcels), [{h:\"Tracking\",k:\"tracking\"},{h:\"Shop\",k:\"shop\"},{h:\"Store ID\",k:\"store_id\"},{h:\"SC\",k:\"service_centre\"},{h:\"Wait (wd)\",k:\"wait_wd\",num:true},{h:\"Pickup requested\",k:\"pickup_requested\"},{h:\"Last event\",k:\"last_event\"},{h:\"Route\",f:routeCell}]],\n    churning:[\"Churning\", arr(d.churning_stores), [{h:\"Store ID\",k:\"store_id\"},{h:\"Store\",k:\"name\"},{h:\"Location\",k:\"location\"},{h:\"SC\",k:\"service_centre\"},{h:\"Route\",f:routeCell}]],\n    new:[\"New stores\", arr(d.new_stores), [{h:\"Store ID\",k:\"store_id\"},{h:\"Store\",k:\"name\"},{h:\"Location\",k:\"location\"},{h:\"SC\",k:\"service_centre\"},{h:\"Route\",f:routeCell},{h:\"First seen\",k:\"first_seen\"}]]\n  };\n  const [, rows, cols] = views[state.storeView];\n  const shown = search(scFilter(rows), [\"store_id\",\"name\",\"location\",\"route_today\",\"previous_route\",\"route\",\"shop\",\"tracking\"]);\n  return el(\"div\",null,\n    el(\"div\",{class:\"toolbar\"},\n      el(\"div\",{class:\"seg\",role:\"group\",\"aria-label\":\"Store list\"}, Object.entries(views).map(([k,[label,r]]) =>\n        el(\"button\",{\"aria-pressed\":String(state.storeView===k),onclick:()=>{state.storeView=k;render();}}, label+\" (\"+scFilter(r).length+\")\"))),\n      searchBox(\"Search store, ID, location or route\")),\n    table(cols, shown));\n}\n\nfunction viewOutside(){\n  const rows = search(scFilter(arr(day().left_outside)), [\"tracking\",\"driver\",\"dsp\",\"route\",\"description\",\"shop_name\",\"store_id\",\"location\"]);\n  const byDsp = new Map();\n  for (const r of rows){\n    const k = r.dsp || \"Unknown DSP\";\n    if (!byDsp.has(k)) byDsp.set(k, new Map());\n    const dm = byDsp.get(k), dk = r.driver || \"Unknown driver\";\n    if (!dm.has(dk)) dm.set(dk, []); dm.get(dk).push(r);\n  }\n  const dsps = [...byDsp.entries()].sort((a,b) => count(b[1]) - count(a[1]));\n  function count(m){ let n=0; for (const v of m.values()) n+=v.length; return n; }\n  return el(\"div\",null,\n    el(\"div\",{class:\"toolbar\"}, searchBox(\"Search tracking, driver, DSP, route or shop\"),\n      el(\"span\",{class:\"sub\",text:rows.length+\" parcels across \"+dsps.length+\" DSPs\"})),\n    dsps.length ? dsps.map(([dsp, drivers], i) => el(\"details\",{class:\"dsp\",open:i===0 || !!state.q},\n      el(\"summary\",null, el(\"b\",{text:dsp}), el(\"span\",{text:count(drivers)+\" parcels, \"+drivers.size+\" drivers\"})),\n      [...drivers.entries()].sort((a,b)=>b[1].length-a[1].length).map(([drv, ps]) => [\n        el(\"div\",{class:\"driverhead\",text:drv+\" (\"+ps.length+\")\"}),\n        ps.map(p => el(\"div\",{class:\"parcel\"},\n          el(\"div\",{class:\"meta\"},\n            el(\"div\",{class:\"trk\",text:p.tracking||\"(no tracking)\"}),\n            (p.shop_name || p.store_id) ? el(\"div\",{class:\"shop\"},\n              el(\"b\",{text:p.shop_name||\"\"}), p.store_id ? el(\"span\",{class:\"pudo\",text:p.store_id}) : null) : null,\n            p.location ? el(\"div\",{class:\"addr\",text:p.location}) : null,\n            el(\"div\",null, routeCell(p), \" \", p.service_centre||\"\"),\n            p.description ? el(\"div\",{class:\"desc\",text:p.description}) : null),\n          el(\"div\",{class:\"photos\"}, arr(p.photos).map((u,j) =>\n            el(\"a\",{href:u,target:\"_blank\",rel:\"noopener\",title:\"Open original photo \"+(j+1)+\" in Pulse\"},\n              el(\"img\",{src:arr(p.photo_previews)[j]||u,alt:\"Delivery photo \"+(j+1)+\" for \"+(p.tracking||\"parcel\"),loading:\"lazy\"}))))))\n      ]))) : el(\"div\",{class:\"panel empty\",text:\"No left-outside parcels for this filter.\"}));\n}\n\nfunction viewRoutes(){\n  const d = day();\n  const rows = search(scFilter(arr(d.routes)), [\"route\",\"carrier\",\"route_status\"]).slice().sort((a,b)=>String(a.service_centre).localeCompare(b.service_centre) || b.route_parcels-a.route_parcels);\n  const wait = rows.filter(r=>r.route_status===\"TO_BE_ACCEPTED\");\n  return el(\"div\",null,\n    el(\"div\",{class:\"toolbar\"}, searchBox(\"Search route or carrier\"),\n      el(\"span\",{class:\"sub\",text:rows.length+\" routes\"+(d.routes_as_of?\" on the routes board at \"+d.routes_as_of.replace(/^\\d{4}-\\d{2}-\\d{2} /,\"\"):\"\")+(wait.length?\", \"+wait.length+\" not accepted yet\":\"\")})),\n    table([{h:\"Route\",f:r=>el(\"span\",{class:\"route\",text:r.route})},{h:\"SC\",k:\"service_centre\"},\n      {h:\"Status\",f:r=>r.route_status===\"TO_BE_ACCEPTED\"?el(\"span\",{class:\"pill wait\",text:\"not accepted\"}):String(r.route_status||\"\").replace(/_/g,\" \").toLowerCase()},\n      {h:\"Carrier\",k:\"carrier\"},{h:\"Shops\",k:\"shops\",num:true},{h:\"Parcels\",k:\"route_parcels\",num:true}], rows, r=>r.route_status===\"TO_BE_ACCEPTED\"?\"flagwait\":null));\n}\n\nfunction viewDeliveries(){\n  const dh = day().delivery_hours;\n  if (!dh) return el(\"div\",{class:\"panel empty\",text:\"This day\u2019s file has no delivery-hours data.\"});\n  const pct = v => v==null||v===\"\" ? \"\u2013\" : (+v).toFixed(1)+\"%\";\n  const cen = arr(dh.centres).filter(c => state.sc===\"ALL\" || c.scope===state.sc || c.scope===\"Network\");\n  const shops = search(scFilter(arr(dh.shops)), [\"shop\",\"store_id\",\"outside_at\"]).slice().sort((a,b)=>b.left_outside-a.left_outside || b.outside_hours-a.outside_hours || b.closed_day-a.closed_day);\n  const hot = (v,t) => el(\"span\",{class:(+v)>=t?\"offroute\":null,text:v??\"\"});\n  return el(\"div\",null,\n    el(\"section\",{class:\"panel\"},\n      el(\"h2\",null,\"Deliveries to shops\", el(\"small\",{text:(dh.window||\"\").replace(\" to \",\" \u2013 \")+\", parcels delivered to PUDO shops\"})),\n      table([{h:\"\",k:\"scope\"},{h:\"Shops\",k:\"shops\",num:true},{h:\"Delivered\",k:\"delivered\",num:true},{h:\"Inside hours\",f:r=>pct(r.inside_pct),num:true},\n        {h:\"Outside hours\",k:\"outside_hours\",num:true},{h:\"Closed day\",k:\"closed_day\",num:true},{h:\"Left outside\",k:\"left_outside\",num:true},{h:\"Left outside %\",f:r=>pct(r.left_outside_pct),num:true},{h:\"Looked closed\",k:\"looked_closed\",num:true}], cen)),\n    el(\"section\",{class:\"panel\"},\n      el(\"h2\",null,\"Shops to look at\", el(\"small\",{text:\"outside hours, closed day, left outside, looked closed and closed shops\"})),\n      el(\"div\",{class:\"toolbar\"}, searchBox(\"Search shop or store ID\")),\n      table([{h:\"Shop\",k:\"shop\"},{h:\"Store ID\",k:\"store_id\"},{h:\"SC\",k:\"service_centre\"},{h:\"Status\",f:r=>r.status!==\"active\"?el(\"span\",{class:\"pill closure\",text:r.status}):r.status},\n        {h:\"Delivered\",k:\"delivered\",num:true},{h:\"Left outside\",f:r=>hot(r.left_outside,5),num:true},{h:\"Outside hours\",f:r=>hot(r.outside_hours,20),num:true},\n        {h:\"Before open\",k:\"before_open\",num:true},{h:\"After close\",k:\"after_close\",num:true},{h:\"Closed day\",f:r=>hot(r.closed_day,5),num:true},{h:\"Looked closed\",k:\"looked_closed\",num:true},\n        {h:\"Outside at\",k:\"outside_at\"},{h:\"Backlog\",k:\"waiting\",num:true},{h:\"Breaching\",f:r=>hot(r.breaching,10),num:true},{h:\"Ticket\",k:\"ticket\"}], shops)));\n}\n\nfunction viewWatch(){\n  const rows = search(arr(day().watchlist), [\"name\",\"store_id\",\"location\",\"route\",\"list\",\"note\"]);\n  const lists = [...new Set(rows.map(r=>r.list||\"Watchlist\"))];\n  return el(\"div\",null, el(\"div\",{class:\"toolbar\"}, searchBox(\"Search watchlist\")),\n    rows.length ? lists.map(l => el(\"section\",{style:\"margin-bottom:16px\"},\n      el(\"h2\",{style:\"font:700 17px var(--head);margin:0 0 8px\",text:l}),\n      table([{h:\"Name\",k:\"name\"},{h:\"Store ID\",k:\"store_id\"},{h:\"Location\",k:\"location\"},{h:\"Route\",f:routeCell},\n        {h:\"Status\",f:r=>r.status?el(\"span\",{class:\"pill \"+norm(r.status),text:r.status}):\"\"},{h:\"Note\",k:\"note\"}],\n        rows.filter(r=>(r.list||\"Watchlist\")===l)))) : el(\"div\",{class:\"panel empty\",text:\"No watchlist entries in this day\u2019s file.\"}));\n}\n\n/* Left-outside parcels grouped by the day they were delivered (not by report file).\n   Each file covers a rolling 7-day window, so parcels are de-duplicated by tracking\n   number across all loaded files (newest file wins). Needs left_outside[].delivered,\n   e.g. \"Mon 16 Nov, 17:38\"; parcels without it are counted as skipped. */\nconst MONTHS = {jan:1,feb:2,mar:3,apr:4,may:5,jun:6,jul:7,aug:8,sep:9,oct:10,nov:11,dec:12};\nfunction deliveredDate(s, fileDate){\n  const m = String(s||\"\").match(/(\\d{1,2})\\s+([A-Za-z]{3})/); if (!m) return null;\n  const mo = MONTHS[m[2].toLowerCase()]; if (!mo) return null;\n  const fy = +fileDate.slice(0,4), fm = +fileDate.slice(5,7);\n  const y = mo > fm ? fy-1 : fy;\n  return `${y}-${String(mo).padStart(2,\"0\")}-${String(+m[1]).padStart(2,\"0\")}`;\n}\nfunction leftOutsideByDay(){\n  const seen = new Map(); let skipped = 0;\n  for (const dt of [...state.days.keys()].sort().reverse()){\n    for (const r of arr(state.days.get(dt).left_outside)){\n      if (state.sc!==\"ALL\" && r.service_centre!==state.sc) continue;\n      const key = r.tracking || JSON.stringify(r.photos||r);\n      if (seen.has(key)) continue;\n      const dd = deliveredDate(r.delivered, dt);\n      if (!dd){ skipped++; seen.set(key, null); continue; }\n      seen.set(key, {...r, day:dd});\n    }\n  }\n  const days = new Map();\n  for (const r of seen.values()){\n    if (!r) continue;\n    if (!days.has(r.day)) days.set(r.day, {parcels:0, stores:new Map()});\n    const b = days.get(r.day); b.parcels++;\n    const sk = r.store_id || r.shop_name || \"?\";\n    const st = b.stores.get(sk) || {name:r.shop_name||sk, id:r.store_id||\"\", sc:r.service_centre||\"\", n:0};\n    st.n++; b.stores.set(sk, st);\n  }\n  return {days, skipped};\n}\nfunction shortDay(dt){ return new Date(dt+\"T12:00:00\").toLocaleDateString(undefined,{weekday:\"short\",month:\"numeric\",day:\"numeric\"}); }\n\nfunction niceMax(v){ if (v<=4) return 4; if (v<=8) return 8; const p=Math.pow(10,Math.floor(Math.log10(v))); for (const m of [1.2,1.6,2,4,6,8,10]) if (m*p>=v) return m*p; return 12*p; }\nfunction barChart(series, {color, label, tip, aria}){\n  const W=860, H=220, P={l:44,r:12,t:20,b:34};\n  const vals = series.map(p=>p.v).filter(v=>v!=null);\n  const max = niceMax(Math.max(1, ...vals));\n  const x = i => P.l + (i+.5)*(W-P.l-P.r)/series.length, bw = Math.min(40,(W-P.l-P.r)/series.length*0.55);\n  const y = v => H-P.b - v*(H-P.t-P.b)/max;\n  const NS=\"http://www.w3.org/2000/svg\", s = (t,a)=>{const n=document.createElementNS(NS,t);for(const k in a)n.setAttribute(k,a[k]);return n;};\n  const svg = s(\"svg\",{viewBox:`0 0 ${W} ${H}`,role:\"img\",\"aria-label\":aria});\n  for (let g=0; g<=4; g++){ const v=max*g/4; svg.append(s(\"line\",{x1:P.l,x2:W-P.r,y1:y(v),y2:y(v),stroke:\"var(--line)\"})); const t=s(\"text\",{x:P.l-6,y:y(v)+4,\"text-anchor\":\"end\"}); t.textContent=Math.round(v).toLocaleString(); svg.append(t); }\n  series.forEach((p,i)=>{\n    if (p.v != null){\n      const r=s(\"rect\",{x:x(i)-bw/2,y:y(p.v),width:bw,height:Math.max(0,H-P.b-y(p.v)),fill:color,rx:2});\n      r.append(Object.assign(document.createElementNS(NS,\"title\"),{textContent:tip(p)})); svg.append(r);\n      const lt=s(\"text\",{x:x(i),y:y(p.v)-5,\"text-anchor\":\"middle\"}); lt.textContent=label(p); svg.append(lt);\n    }\n    const t=s(\"text\",{x:x(i),y:H-P.b+16,\"text-anchor\":\"middle\"}); t.textContent=shortDay(p.dt); svg.append(t);\n  });\n  return svg;\n}\n/* Breaching parcels for one report file. Uses totals (whole centre) when the file has them;\n   older files only list the top 50 stores, so their sum is a lower bound. */\nfunction breachingParcels(d){\n  const scs = state.sc===\"ALL\" ? (arr(d.network).length ? arr(d.network) : null) : [state.sc];\n  if (d.totals && typeof d.totals===\"object\"){\n    const keys = scs || Object.keys(d.totals);\n    if (keys.every(k => d.totals[k] && d.totals[k].breaching != null))\n      return {v: keys.reduce((a,k)=>a+(+d.totals[k].breaching||0),0), full:true};\n  }\n  const rows = state.sc===\"ALL\" ? arr(d.breaching_stores) : arr(d.breaching_stores).filter(r=>r.service_centre===state.sc);\n  return {v: rows.reduce((a,r)=>a+(+r.breaching||0),0), full:false};\n}\n\nfunction viewTrend(){\n  const scLabel = state.sc===\"ALL\" ? \"All service centres\" : state.sc;\n  const {days:loDays, skipped} = leftOutsideByDay();\n  const loDates = [...loDays.keys()].sort();\n  let loPanel;\n  if (!loDates.length) loPanel = el(\"section\",{class:\"panel trend\"}, el(\"h2\",null,\"Left outside by delivery day\", el(\"small\",{text:scLabel})), el(\"div\",{class:\"empty\",text:\"No left-outside parcels with delivery dates in the loaded files.\"}));\n  else {\n    // fill every calendar day between first and last so quiet days show as gaps, not missing\n    const all=[]; for (let t=new Date(loDates[0]+\"T12:00:00\"), end=new Date(loDates[loDates.length-1]+\"T12:00:00\"); t<=end; t.setDate(t.getDate()+1)) all.push(t.toISOString().slice(0,10));\n    const series = all.map(dt => { const b=loDays.get(dt); return {dt, v:b?b.stores.size:0, p:b?b.parcels:0}; });\n    const rows = series.filter(p=>p.v).reverse().map(p => ({ day:p.dt, stores:p.v, parcels:p.p,\n      list:[...loDays.get(p.dt).stores.values()].sort((a,b)=>b.n-a.n).map(st=>`${st.name}${st.id?\" (\"+st.id+\")\":\"\"}: ${st.n}`).join(\"; \") }));\n    loPanel = el(\"section\",{class:\"panel trend\"},\n      el(\"h2\",null,\"Left outside by delivery day\", el(\"small\",{text:scLabel+\", stores with parcels left outside that day\"})),\n      barChart(series,{color:\"var(--route)\", label:p=>p.v?String(p.v):\"\", tip:p=>`${shortDay(p.dt)}: ${p.v} store${p.v===1?\"\":\"s\"}, ${p.p} parcel${p.p===1?\"\":\"s\"} left outside`, aria:\"Stores with parcels left outside by delivery day\"}),\n      skipped ? el(\"p\",{class:\"sub\",text:`${skipped} older left-outside parcel${skipped===1?\"\":\"s\"} had no delivery date and ${skipped===1?\"isn't\":\"aren't\"} shown.`}) : null,\n      table([{h:\"Day\",f:r=>shortDay(r.day)},{h:\"Stores\",k:\"stores\",num:true},{h:\"Parcels\",k:\"parcels\",num:true},{h:\"Stores and parcels\",k:\"list\"}], rows));\n  }\n  const brSeries = [...state.days.keys()].sort().map(dt => { const b=breachingParcels(state.days.get(dt)); return {dt, v:b.v, full:b.full}; });\n  const partial = brSeries.some(p=>!p.full);\n  const brPanel = el(\"section\",{class:\"panel trend\",style:\"margin-top:16px\"},\n    el(\"h2\",null,\"Breaching parcels by report day\", el(\"small\",{text:scLabel+\", parcels past the 3 working-day pickup SLA\"})),\n    barChart(brSeries,{color:\"var(--breach)\", label:p=>(p.full?\"\":\"\u2265\")+p.v.toLocaleString(), tip:p=>`${shortDay(p.dt)}: ${p.full?\"\":\"at least \"}${p.v.toLocaleString()} breaching parcels${p.full?\"\":\" (top 50 stores only)\"}`, aria:\"Breaching parcels by report day\"}),\n    partial ? el(\"p\",{class:\"sub\",text:\"Days marked \u2265 come from older files that only list the top 50 stores, so the real total is a little higher.\"}) : null);\n  const anyLO = [...state.days.values()].some(dd => arr(dd.left_outside).length);\n  if (!anyLO) brPanel.style.marginTop = \"0\";\n  const one = state.days.size < 2 ? el(\"p\",{class:\"sub\",text:\"Only one day is loaded. Open more dqa_\u2026 files to see the trend.\"}) : null;\n  return el(\"div\",null, anyLO ? loPanel : null, brPanel, one);\n}\n\nfunction viewBooks(){\n  const wb = arr(day().workbooks);\n  return el(\"section\",{class:\"panel\"}, el(\"h2\",null,\"Workbooks for this day\"),\n    wb.length ? wb.map(w => el(\"div\",{class:\"wb\"}, el(\"b\",{text:w.name}), el(\"code\",{text:w.path||\"\"}))) :\n      el(\"div\",{class:\"empty\",text:\"This day\u2019s file lists no workbooks.\"}),\n    el(\"p\",{class:\"sub\",text:\"Workbooks are in your Downloads folder.\"}));\n}\n\n/* ---------- DSP pickups (from the Pulse routes board) ---------- */\nconst DSP_SHORT = {\n  \"SAT Fineline Carriers LLC\":\"Fineline Carriers\", \"SAT Mighty Parcel LLC\":\"Mighty Parcel\",\n  \"AUS Direct-Servic TT LLC\":\"Direct-Servic TT\", \"AUS LuxMile Distributions LLC\":\"LuxMile Distributions\",\n  \"AUS Golden Logistics Services\":\"Golden Logistics\", \"BWI-ELITEEXPRESS LOGISTICS LLC\":\"BWI EliteExpress\"\n};\nconst dspName = c => c ? (DSP_SHORT[c] || String(c).replace(/^(__SC_RE__)[\\s-]+/,\"\").replace(/,?\\s+(LLC|Inc\\.?)$/i,\"\")) : \"No carrier assigned\";\nconst HOLIDAYS = {\"2026-11-26\":\"Thanksgiving\",\"2026-12-25\":\"Christmas\",\"2027-01-01\":\"New Year\u2019s Day\"};\nconst DSP_COLORS = [\"var(--route)\",\"var(--new)\",\"var(--warn)\",\"var(--breach)\",\"var(--ok)\",\"var(--muted)\"];\nconst WHY_LABEL = {\"Closed Business Hours\":\"Shop closed when driver arrived\"};\nstate.dspRaw = new Map(); state.dspCache = null; state.dspSel = null; state.dspDay = null; state.dspScope = \"all\"; state.dspPeriod = \"day\";\n\nfunction ctDate(iso){ return new Date(iso).toLocaleDateString(\"en-CA\",{timeZone:\"America/Chicago\"}); }\nfunction ctTime(iso){ return new Date(iso).toLocaleTimeString(\"en-US\",{timeZone:\"America/Chicago\",hour:\"numeric\",minute:\"2-digit\"})+\" CT\"; }\nfunction isWorkday(dt){ const w = new Date(dt+\"T12:00:00\").getDay(); return w>0 && w<6 && !HOLIDAYS[dt]; }\nfunction offReason(dt){ if (HOLIDAYS[dt]) return HOLIDAYS[dt]; const w=new Date(dt+\"T12:00:00\").getDay(); return w===0?\"Sunday\":w===6?\"Saturday\":\"\"; }\nconst pct = (a,b) => b ? Math.round(1000*a/b)/10 : null;\nconst fmtPct = v => v==null ? \"\u2013\" : v.toFixed(v>=99.95||v===Math.round(v)?0:1)+\"%\";\n\n/* Accepts the raw /api/routes/board dump (routeFieldOrder + days). Driver names are never kept. */\nfunction addRoutesFile(obj){\n  if (!obj || typeof obj!==\"object\" || !obj.days || !Array.isArray(obj.routeFieldOrder)) return false;\n  for (const [k,v] of Object.entries(obj.days)){\n    if (!v || !Array.isArray(v.routes)) continue;\n    const feed = v.feedAt ? new Date(v.feedAt) : new Date();\n    const mm = +String(k).slice(0,2), dd = +String(k).slice(2,4);\n    let yr = feed.getUTCFullYear(); if (mm > feed.getUTCMonth()+1) yr--;\n    const date = `${yr}-${String(mm).padStart(2,\"0\")}-${String(dd).padStart(2,\"0\")}`;\n    const prev = state.dspRaw.get(date);\n    if (prev && String(prev.feedAt) > String(v.feedAt||\"\")) continue;\n    state.dspRaw.set(date, { feedAt:String(v.feedAt||\"\"), routes: v.routes.map(r => ({\n      id:String(r[0]), carrier:r[1]||null, status:String(r[3]||\"\"), sc:String(r[4]||\"\"),\n      stops: arr(r[14]).map(s => ({ id:String(s[0]), name:String(s[1]||\"\"), exp:+s[4]||0, got:+s[5]||0, st:String(s[10]||\"pending\"),\n        why: arr(s[8]).map(i => [String(i[0]), +i[1]||0]) }))\n    }))});\n  }\n  state.dspCache = null;\n  return true;\n}\n\n/* Pulse copies a shop's pickup totals onto every route that stops there, so each shop counts once per DSP per day. */\nfunction dspStats(){\n  if (state.dspCache) return state.dspCache;\n  const out = new Map();\n  for (const [date, d] of state.dspRaw){\n    const m = new Map();\n    for (const r of d.routes){\n      const name = dspName(r.carrier), key = r.sc+\"|\"+name, base = r.id.split(\":\")[0];\n      let a = m.get(key);\n      if (!a){ a = {key, sc:r.sc, dsp:name, routes:new Map(), splits:0, shops:new Map()}; m.set(key,a); }\n      if (!a.routes.has(base)) a.routes.set(base, []);\n      a.routes.get(base).push(r);\n      if (r.id.includes(\":\")) a.splits++;\n      for (const s of r.stops){ const p = a.shops.get(s.id); if (!p || s.exp > p.exp) a.shops.set(s.id, s); }\n    }\n    for (const a of m.values()){\n      const st = [...a.shops.values()];\n      a.exp = st.reduce((t,s)=>t+s.exp,0); a.got = st.reduce((t,s)=>t+s.got,0); a.nShops = st.length;\n      a.full = st.filter(s=>s.st===\"all\").length; a.failed = st.filter(s=>s.st===\"failed\").length; a.pending = st.filter(s=>s.st===\"pending\").length;\n      a.why = new Map(); for (const s of st) for (const [w,n] of s.why) a.why.set(w,(a.why.get(w)||0)+n);\n      a.nRoutes = a.routes.size;\n    }\n    out.set(date, {date, feedAt:d.feedAt, live: d.feedAt ? ctDate(d.feedAt)===date : false, m});\n  }\n  return state.dspCache = out;\n}\n\nfunction lineChart(dates, series, aria){\n  const W=860, H=240, P={l:44,r:40,t:16,b:34};\n  const NS=\"http://www.w3.org/2000/svg\", s=(t,a)=>{const n=document.createElementNS(NS,t);for(const k in a)n.setAttribute(k,a[k]);return n;};\n  const step = dates.length>1 ? (W-P.l-P.r)/(dates.length-1) : 0;\n  const x = i => dates.length>1 ? P.l+i*step : (P.l+W-P.r)/2, y = v => H-P.b - v*(H-P.t-P.b)/100;\n  const svg = s(\"svg\",{viewBox:`0 0 ${W} ${H}`,role:\"img\",\"aria-label\":aria});\n  dates.forEach((dt,i) => { if (!isWorkday(dt)) svg.append(s(\"rect\",{x:x(i)-Math.max(step,40)/2,y:P.t,width:Math.max(step,40),height:H-P.t-P.b,fill:\"var(--bg)\"})); });\n  for (let g=0; g<=4; g++){ const v=25*g; svg.append(s(\"line\",{x1:P.l,x2:W-P.r,y1:y(v),y2:y(v),stroke:\"var(--line)\"})); const t=s(\"text\",{x:P.l-6,y:y(v)+4,\"text-anchor\":\"end\"}); t.textContent=v+\"%\"; svg.append(t); }\n  dates.forEach((dt,i) => { const t=s(\"text\",{x:x(i),y:H-P.b+16,\"text-anchor\":\"middle\"}); t.textContent=shortDay(dt); svg.append(t);\n    const o=offReason(dt); if (o){ const t2=s(\"text\",{x:x(i),y:H-P.b+29,\"text-anchor\":\"middle\"}); t2.textContent=o; svg.append(t2); } });\n  for (const se of series){\n    let d=\"\", pen=false; se.vals.forEach((v,i)=>{ if (v==null){ pen=false; return; } d += (pen?\"L\":\"M\")+x(i)+\",\"+y(v)+\" \"; pen=true; });\n    if (d) svg.append(s(\"path\",{d:d.trim(),fill:\"none\",stroke:se.color,\"stroke-width\":2.5,\"stroke-linejoin\":\"round\"}));\n    se.vals.forEach((v,i)=>{ if (v==null) return; const c=s(\"circle\",{cx:x(i),cy:y(v),r:4,fill:se.color});\n      c.append(Object.assign(document.createElementNS(NS,\"title\"),{textContent:`${se.name}, ${shortDay(dates[i])}: ${fmtPct(v)} of parcels picked up`})); svg.append(c); });\n  }\n  return svg;\n}\n\nfunction resultPill(s){\n  if (s.st===\"all\") return el(\"span\",{class:\"pill confirmed\",text:\"all picked up\"});\n  if (s.st===\"some\") return el(\"span\",{class:\"pill wait\",text:\"partly picked up\"});\n  if (s.st===\"failed\") return el(\"span\",{class:\"pill removal\",text:\"failed\"});\n  return el(\"span\",{class:\"pill skip\",text:\"not visited\"});\n}\nconst whyText = s => s.why.map(([w,n]) => `${WHY_LABEL[w]||w} (${n})`).join(\"; \");\n\nfunction dspCard(S, days, sc){\n  const card = new Map();\n  for (const dt of days) for (const a of S.get(dt).m.values()){\n    if (a.sc!==sc) continue;\n    let c = card.get(a.key);\n    if (!c){ c = {key:a.key, sc:a.sc, dsp:a.dsp, days:0, exp:0, got:0, shops:0, full:0, failed:0, pending:0, routes:0, splits:0, why:new Map()}; card.set(a.key,c); }\n    c.days++; c.exp+=a.exp; c.got+=a.got; c.shops+=a.nShops; c.full+=a.full; c.failed+=a.failed; c.pending+=a.pending; c.routes+=a.nRoutes; c.splits+=a.splits;\n    for (const [w,n] of a.why) c.why.set(w,(c.why.get(w)||0)+n);\n  }\n  return [...card.values()].sort((a,b)=>b.exp-a.exp);\n}\nconst gradeOf = (v, warn, bad, low) => v==null ? null : (low ? (v<bad?\"bad\":v<warn?\"meh\":null) : (v>=bad?\"bad\":v>=warn?\"meh\":null));\nconst topWhy = c => { const t=[...c.why.entries()].sort((a,b)=>b[1]-a[1])[0]; return t ? `${WHY_LABEL[t[0]]||t[0]} (${t[1].toLocaleString()} parcels)` : \"\u2013\"; };\n\n/* Everything for one service centre: today, scorecard, trend, reasons. */\nfunction dspCentre(S, sc, dates, done, used, live){\n  const rows = dspCard(S, used, sc), main = rows.filter(r=>r.days>1);\n  const kids = [];\n\n  if (live){\n    const L = S.get(live), lr = [...L.m.values()].filter(a=>a.sc===sc).sort((a,b)=>b.exp-a.exp);\n    if (lr.length) kids.push(el(\"section\",{class:\"panel\"}, el(\"h2\",null,\"Today so far\", el(\"small\",{text:`${shortDay(live)}, routes board at ${ctTime(L.feedAt)}`})),\n      table([{h:\"DSP\",k:\"dsp\"},{h:\"Routes\",num:true,f:a=>a.nRoutes},\n        {h:\"Not accepted yet\",num:true,f:a=>{ const n=[...a.routes.values()].flat().filter(r=>r.status===\"TO_BE_ACCEPTED\").length; return el(\"span\",{class:n?\"meh\":null}, n); }},\n        {h:\"Shops visited\",num:true,f:a=>`${a.nShops-a.pending} of ${a.nShops}`},\n        {h:\"Parcels picked up\",num:true,f:a=>`${a.got.toLocaleString()} of ${a.exp.toLocaleString()}`}], lr)));\n  }\n\n  const byDay = state.dspPeriod===\"day\";\n  const dayRows = byDay ? used.slice().reverse().flatMap(dt => [...S.get(dt).m.values()].filter(a=>a.sc===sc).sort((a,b)=>b.exp-a.exp)\n    .map((a,i) => ({key:a.key, dsp:a.dsp, dt, first:i===0, days:1, exp:a.exp, got:a.got, shops:a.nShops, full:a.full, failed:a.failed, pending:a.pending, routes:a.nRoutes, splits:a.splits, why:a.why}))) : [];\n  const shown = byDay ? dayRows : rows;\n  kids.push(el(\"section\",{class:\"panel\"}, el(\"h2\",null,\"DSP scorecard\", el(\"small\",{text:byDay?\"one row per DSP per day, newest first\":`week totals, ${used.length} day${used.length===1?\"\":\"s\"} counted`})),\n    shown.length ? table([\n      ...(byDay ? [{h:\"Day\", f:r => r.first ? el(\"b\",{style:\"white-space:nowrap\"},shortDay(r.dt)) : \"\"}] : []),\n      {h:\"DSP\", f:r => el(\"span\",null, el(\"button\",{class:\"linkbtn\",\"aria-pressed\":String(state.dspSel===r.key),onclick:()=>{state.dspSel=r.key;state.dspDay=null;renderView();document.getElementById(\"dspDrill\")?.scrollIntoView({behavior:\"smooth\",block:\"start\"});}}, r.dsp),\n        !byDay && r.days<=1 ? el(\"span\",{class:\"pill skip\",style:\"margin-left:6px\",text:\"one day only\"}) : null)},\n      ...(byDay ? [] : [{h:\"Days\", k:\"days\", num:true}]),\n      {h:\"Parcels picked up\", num:true, f:r => { const p=pct(r.got,r.exp); return el(\"span\",{class:gradeOf(p,85,75,true)}, fmtPct(p), el(\"span\",{class:\"prev\",text:`${r.got.toLocaleString()} of ${r.exp.toLocaleString()}`})); }},\n      {h:\"Shops fully picked up\", num:true, f:r => fmtPct(pct(r.full,r.shops))},\n      {h:\"Shops failed\", num:true, f:r => { const p=pct(r.failed,r.shops); return el(\"span\",{class:gradeOf(p,10,15)}, fmtPct(p)); }},\n      {h:\"Shops not visited\", num:true, f:r => el(\"span\",{class:r.pending/(r.shops||1)>=.1?\"bad\":null}, r.pending.toLocaleString())},\n      {h:\"Splits per route\", num:true, f:r => { const v=r.routes?r.splits/r.routes:0; return el(\"span\",{class:v>=2?\"bad\":v>=1?\"meh\":null}, v.toFixed(1)); }},\n      {h:\"Main reason for missed parcels\", f:topWhy}\n    ], shown, r => byDay && r.first ? \"daystart\" : null) : el(\"div\",{class:\"tablewrap\"}, el(\"div\",{class:\"empty\",text:`No ${sc} routes in the counted days.`})),\n    byDay ? null : (()=>{ const o=rows.filter(r=>r.days<=1); return o.length ? el(\"p\",{class:\"sub\",text:`On the board for one counted day only: ${o.map(r=>`${r.dsp} (${r.got} of ${r.exp} parcels picked up)`).join(\"; \")}. Worth checking whether these routes were meant for another carrier.`}) : null; })()));\n\n  const tr = main.slice(0,6);\n  const series = tr.map((c,i) => ({name:c.dsp, color:DSP_COLORS[i%DSP_COLORS.length],\n    vals: done.map(dt => { const a=S.get(dt).m.get(c.key); return a && a.exp ? pct(a.got,a.exp) : null; })}));\n  kids.push(el(\"section\",{class:\"panel trend\"}, el(\"h2\",null,\"Parcels picked up by day\", el(\"small\",{text:\"shaded days are weekends and holidays\"})),\n    series.length && done.length ? [lineChart(done, series, `${sc}: share of parcels picked up per DSP per day`),\n      el(\"div\",{class:\"legend\"}, series.map(se => el(\"span\",null, el(\"i\",{style:`background:${se.color}`}), se.name)))]\n      : el(\"div\",{class:\"empty\",text:\"Load more than one day to see a trend.\"})));\n\n  const reasons = new Map();\n  for (const c of rows) for (const [w,n] of c.why){ if(!reasons.has(w)) reasons.set(w,new Map()); reasons.get(w).set(c.key,n); }\n  const cols = main.length ? main : rows;\n  const rr = [...reasons.entries()].map(([w,m]) => ({w, m, tot:[...m.values()].reduce((t,n)=>t+n,0)})).sort((a,b)=>b.tot-a.tot);\n  kids.push(el(\"section\",{class:\"panel\"}, el(\"h2\",null,\"Why parcels were missed\", el(\"small\",{text:\"parcels, counted days only\"})),\n    table([{h:\"Reason\", f:r=>WHY_LABEL[r.w]||r.w}, ...cols.map(c=>({h:c.dsp, num:true, f:r=>(r.m.get(c.key)||0).toLocaleString()})), ...(cols.length>1?[{h:\"Total\", num:true, f:r=>el(\"b\",null,r.tot.toLocaleString())}]:[])], rr)));\n\n  return {rows, main, node: el(\"div\",{class:\"dspcentre\"}, el(\"h2\",{class:\"centrehead\",text:sc}), kids)};\n}\n\nfunction dspDrill(S, dates, sel){\n  const myDays = dates.filter(dt => S.get(dt).m.has(sel.key));\n  if (!state.dspDay || !myDays.includes(state.dspDay)) state.dspDay = myDays.filter(dt=>!S.get(dt).live).pop() || myDays[myDays.length-1];\n  const A = S.get(state.dspDay).m.get(sel.key);\n  const order = {failed:0,pending:1,some:2,all:3};\n  const routes = [...A.routes.entries()].map(([base, parts]) => {\n    const shops = new Map(); for (const r of parts) for (const s of r.stops){ const p=shops.get(s.id); if(!p||s.exp>p.exp) shops.set(s.id,s); }\n    const st = [...shops.values()].sort((a,b)=>(order[a.st]-order[b.st])||b.exp-a.exp);\n    const exp=st.reduce((t,s)=>t+s.exp,0), got=st.reduce((t,s)=>t+s.got,0);\n    return {base, parts, st, exp, got, splits:parts.filter(r=>r.id.includes(\":\")).length, waiting:parts.filter(r=>r.status===\"TO_BE_ACCEPTED\").length};\n  }).sort((a,b)=>(pct(a.got,a.exp)??0)-(pct(b.got,b.exp)??0));\n  return el(\"section\",{class:\"panel\",id:\"dspDrill\"},\n    el(\"h2\",null, `${sel.dsp} routes`, el(\"small\",{text:sel.sc})),\n    el(\"div\",{class:\"toolbar\"},\n      el(\"select\",{\"aria-label\":\"Day\",onchange:e=>{state.dspDay=e.target.value;renderView();}},\n        myDays.slice().reverse().map(dt => el(\"option\",{value:dt,selected:dt===state.dspDay,text:shortDay(dt)+(S.get(dt).live?\" (today, running)\":\"\")}))),\n      el(\"span\",{class:\"sub\",text:`${A.nRoutes} route${A.nRoutes===1?\"\":\"s\"}, ${A.splits} split${A.splits===1?\"\":\"s\"}, ${A.nShops} shops, ${fmtPct(pct(A.got,A.exp))} of ${A.exp.toLocaleString()} parcels picked up. Worst route first.`})),\n    routes.map((r,i) => el(\"details\",{class:\"dsp\",open:i===0},\n      el(\"summary\",null, el(\"b\",{text:r.base.replace(/^\\d{6}_/,\"\")}),\n        el(\"span\",{text:`${fmtPct(pct(r.got,r.exp))} picked up, ${r.got.toLocaleString()} of ${r.exp.toLocaleString()} parcels, ${r.st.length} shop${r.st.length===1?\"\":\"s\"}`+\n          (r.splits?`, split ${r.splits} way${r.splits===1?\"\":\"s\"}`:\"\")+`, ${r.parts.map(p=>String(p.status).replace(/_/g,\" \").toLowerCase()).filter((v,j,a)=>a.indexOf(v)===j).join(\" / \")}`}),\n        r.waiting ? el(\"span\",{class:\"pill wait\",text:`${r.waiting} not accepted`}) : null),\n      el(\"div\",{class:\"tablewrap\",style:\"border:0;border-radius:0;border-top:1px solid var(--line)\"},\n        el(\"table\",null, el(\"thead\",null, el(\"tr\",null, [\"Shop\",\"PUDO ID\",\"Result\",\"Picked up\",\"Reason\"].map((h,j)=>el(\"th\",{class:j===3?\"num\":null,text:h})))),\n          el(\"tbody\",null, r.st.map(s => el(\"tr\",null, el(\"td\",{text:s.name}), el(\"td\",{text:s.id}), el(\"td\",null,resultPill(s)),\n            el(\"td\",{class:\"num\",text:`${s.got} of ${s.exp}`}), el(\"td\",{class:\"wrapcell\",text:whyText(s)})))))))));\n}\n\nfunction viewDsp(){\n  const S = dspStats();\n  if (!S.size) return el(\"section\",{class:\"panel\"}, el(\"h2\",null,\"DSP pickups\"),\n    el(\"div\",{class:\"empty\",text:\"No routes board data loaded. Use Open files and pick a pulse_routes_\u2026.json file.\"}));\n  const dates = [...S.keys()].sort();\n  const done = dates.filter(dt => !S.get(dt).live);\n  const used = done.filter(dt => state.dspScope===\"all\" || isWorkday(dt));\n  const left = done.filter(dt => !used.includes(dt));\n  const live = dates.filter(dt => S.get(dt).live).pop();\n  const allScs = [...new Set([...S.values()].flatMap(D => [...D.m.values()].map(a=>a.sc)))].sort();\n  const scs = state.sc===\"ALL\" ? allScs : allScs.filter(s=>s===state.sc);\n\n  const toolbar = el(\"div\",{class:\"toolbar\"},\n    \n    el(\"span\",{class:\"sub\",text:`Pickups from the Pulse routes board, ${shortDay(dates[0])} to ${shortDay(done[done.length-1]||dates[0])}.`+\n      (left.length?` Not counted: ${left.map(dt=>shortDay(dt)+(offReason(dt)?\" (\"+offReason(dt)+\")\":\"\")).join(\", \")}.`:\"\")+(live?\" Today is still running and isn't counted.\":\"\")}));\n\n  const blocks = scs.map(sc => dspCentre(S, sc, dates, done, used, live));\n  const allRows = blocks.flatMap(b=>b.rows);\n  if (!state.dspSel || !allRows.some(r=>r.key===state.dspSel)) state.dspSel = ((blocks[0]?.main[0]) || allRows[0] || {}).key || null;\n  const sel = allRows.find(r=>r.key===state.dspSel);\n  const legend = el(\"p\",{class:\"sub\",text:\"Red and amber mark below 75% / 85% of parcels picked up, 15% / 10% of shops failed, 10% of shops not visited, and 2 / 1 splits per route. Each shop counts once per DSP per day, even when several routes stop there. Click a DSP to see its routes.\"});\n  return el(\"div\",{class:\"dspview\"}, toolbar, legend, blocks.map(b=>b.node), sel ? dspDrill(S, dates, sel) : null);\n}\n\nfunction searchBox(ph){\n  const i = el(\"input\",{type:\"search\",placeholder:ph,value:state.q,\"aria-label\":ph,style:\"min-width:260px\"});\n  i.addEventListener(\"input\", () => { state.q = i.value; const pos=i.selectionStart; renderView(); const n=$(\"#view input[type=search]\"); if(n){n.focus();n.setSelectionRange(pos,pos);} });\n  return i;\n}\n\nfunction renderView(){\n  const v = {today:viewToday, stores:viewStores, routes:viewRoutes, dsp:viewDsp, deliveries:viewDeliveries, outside:viewOutside, watch:viewWatch, trend:viewTrend, books:viewBooks}[state.tab];\n  $(\"#view\").replaceChildren(v());\n}\nfunction computeSCs(){\n  const d = day();\n  if (Array.isArray(d.network) && d.network.length) return d.network.map(String);\n  const set = new Set();\n  for (const dd of state.days.values()) for (const k of [\"focus_stores\",\"breaching_stores\",\"about_to_breach\",\"churning_stores\",\"new_stores\",\"left_outside\",\"no_route_stores\"]) for (const r of arr(dd[k])) if (r.service_centre) set.add(String(r.service_centre));\n  return [...set].sort();\n}\nfunction render(){\n  const d = day();\n  SCS = computeSCs();\n  if (state.sc !== \"ALL\" && !SCS.includes(state.sc)) state.sc = \"ALL\";\n  const name = d.network_name || \"DQA\";\n  $(\"#title\").textContent = name; document.title = name + \" Dashboard\";\n  $(\"#sub\").textContent = `${fmtDate(state.date)}` + (SCS.length ? `. Service centres: ${SCS.join(\", \")}` : \"\") + (d.generated_at ? `. Updated ${new Date(d.generated_at).toLocaleTimeString([], {hour:\"numeric\",minute:\"2-digit\"})}` : \"\");\n  renderStrip(); renderTabs(); renderView();\n}\n\n/* ---------- sample data (clearly fake) ---------- */\nfunction demo(){\n  SCS = [\"NORTH\",\"SOUTH\",\"EAST\",\"WEST\"];\n  const dsps = [\"Northline Logistics\",\"Harbor Express\",\"Summit Couriers\"], drivers=[\"A. Rivera\",\"K. Osei\",\"M. Chen\",\"D. Patel\",\"L. Novak\"];\n  const rnd = (a,b)=>a+Math.floor(Math.random()*(b-a+1)), pick=a=>a[rnd(0,a.length-1)];\n  const photo = (seed)=>`data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='160' height='160'><rect width='160' height='160' fill='hsl(${seed*47%360},35%,70%)'/><rect x='40' y='60' width='80' height='60' fill='#8a6a44'/><text x='80' y='150' font-size='14' text-anchor='middle' fill='#222'>sample</text></svg>`)}`;\n  for (let k=6; k>=0; k--){\n    const dt = new Date(Date.now()-k*864e5).toISOString().slice(0,10);\n    const store = i => { const sc=pick(SCS), on=Math.random()>.25; return {store_id:\"S\"+(1000+i), name:\"Sample Store \"+(i+1), location:pick([\"Sample City A\",\"Sample City B\",\"Sample City C\"]), service_centre:sc, backlog:rnd(2,40), breaching:rnd(0,15), route_today:on?sc+\"-R\"+rnd(10,99)+\"_001\"+(Math.random()>.8?\":A\":\"\"):\"\", previous_route:on?\"\":sc+\"-R\"+rnd(10,99)+\"_001\", ticket:Math.random()>.85?{type:pick([\"removal\",\"closure\"]),id:\"T-\"+rnd(5000,9999),status:\"open\"}:null}; };\n    const br = Array.from({length:rnd(18,35)},(_,i)=>({rank:i+1,...store(i)})).sort((a,b)=>b.breaching-a.breaching).map((r,i)=>({...r,rank:i+1}));\n    addDay({ schema:\"dqa/1\", network_name:\"Sample network\", network:SCS, date:dt, generated_at:new Date().toISOString(),\n      runs:[{slot:\"focus\",at:dt+\"T09:00:00-05:00\",status:\"ok\"},{slot:\"afternoon\",at:dt+\"T14:00:00-05:00\",status:\"ok\"}],\n      focus_stores:Array.from({length:rnd(10,20)},(_,i)=>store(i+100)),\n      breaching_stores:br,\n      about_to_breach:Array.from({length:rnd(4,10)},(_,i)=>store(i+200)),\n      churning_stores:Array.from({length:rnd(1,4)},(_,i)=>{const s=store(i+300);return {...s,route:s.route_today||s.previous_route};}),\n      new_stores:Array.from({length:rnd(0,3)},(_,i)=>{const s=store(i+400);return {...s,route:s.route_today||s.previous_route,first_seen:dt};}),\n      left_outside:Array.from({length:rnd(12,30)},(_,i)=>{const sc=pick(SCS);return {tracking:\"DX\"+rnd(10000000,99999999),driver:pick(drivers),dsp:pick(dsps),route:sc+\"-R\"+rnd(10,99)+\"_001\",route_today:sc+\"-R\"+rnd(10,99)+\"_001\",service_centre:sc,description:pick([\"Left at door, no PUDO scan\",\"Left on porch\",\"Left by garage\"]),photos:[photo(i),photo(i+7)]};}),\n      alerts:[{level:\"high\",title:\"Sample: store breaching 3 days running\",detail:\"Sample Store 4 still over SLA\",store_id:\"S1003\",escalate_via:\"Teams\"},{level:\"medium\",title:\"Sample: route with churning store\",detail:\"Check whether the store is still being visited\",route:\"BOS-R22_001\"}],\n      watchlist:[{list:\"RideAlongWatchlist\",name:\"Sample residence PUDO\",store_id:\"S2001\",location:\"Sample City A\",route_today:\"NORTH-R31_001\",status:\"confirmed\",note:\"Sample entry\"},{list:\"RideAlongWatchlist\",name:\"Sample possible residence\",store_id:\"S2002\",location:\"Sample City B\",previous_route:\"NORTH-R18_001\",status:\"possible\",note:\"Sample entry\"}],\n      new_tickets:[{ticket_id:\"CS-SAMPLE-1\",url:\"\",shop_name:\"Sample Store 9\",store_id:\"S1008\",service_centre:pick(SCS),type:\"driver_not_coming\",raised:\"Sample \u00b7 3h\",status:\"Open\",sla:\"On track\"}],\n      workbooks:[{name:`FocusStores_SAMPLE_${dt}.xlsx`,path:\"Downloads\"}]\n    }, \"demo\");\n  }\n  afterLoad();\n  $(\"#sub\").textContent = \"Sample data, not from Pulse\";\n}\n\n/* ---------- wiring ---------- */\n$(\"#openFolder\").onclick = openFolder; $(\"#openFolder2\").onclick = openFolder;\n$(\"#openFiles\").onclick = () => $(\"#fileIn\").click();\n$(\"#fileIn\").onchange = e => readFiles([...e.target.files]);\n$(\"#dirIn\").onchange = e => readFiles([...e.target.files].filter(f => /^(dqa_\\d{4}-\\d{2}-\\d{2}|pulse_routes).*\\.json$/i.test(f.name)));\n$(\"#daySel\").onchange = e => { state.date = e.target.value; render(); };\n$(\"#demo\").onclick = demo;\ntry { const ed = document.getElementById(\"dsp-embedded\"); if (ed && ed.textContent.trim().startsWith(\"{\")) addRoutesFile(JSON.parse(ed.textContent)); } catch(e){ console.warn(\"DSP data unreadable\", e); }\ntry { const emb = document.getElementById(\"dqa-embedded\"); if (emb && emb.textContent.trim().startsWith(\"{\")) { addDay(JSON.parse(emb.textContent), \"embedded\"); afterLoad(); } } catch(e){ console.warn(\"Embedded data unreadable\", e); }\nconst drop = $(\"#start\");\n[\"dragenter\",\"dragover\"].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.add(\"over\"); }));\n[\"dragleave\",\"drop\"].forEach(t => document.addEventListener(t, e => { e.preventDefault(); drop.classList.remove(\"over\"); }));\ndocument.addEventListener(\"drop\", e => readFiles([...e.dataTransfer.files]));\n})();\n</script>\n</body>\n</html>\n";

    // DSP DASHBOARDS: your DSP-facing dashboard template, filled with live data.
    // Shown in the DSPs tab, and exported as the same self-contained HTML file you send.
    // every centre on the routes board gets its own dashboard; these are combined like the ones you send
    const DSP_COMBINED = [['TYR', 'TUL']];
    // blank = every centre (older saved defaults are moved to "every centre")
    if (['AUS, SAT', 'AUS, SAT, DFW, ELP, LIT, TYR, TUL'].includes(settings.dspCentres)) settings.dspCentres = '';
    // a saved copy loaded for different centres (e.g. only AUS and SAT) is dropped, so every centre loads
    (() => {
        const want = dspCentres().join();
        const d = dspState.days || {};
        if (Object.values(d).some(x => (x.centres || []).join() !== want)) {
            dspState.days = null;
            try { localStorage.removeItem(DSP_CACHE_KEY); } catch (e) { /* ignore */ }
        }
    })();
    const pct1 = v => { const n = Number(v); if (!Number.isFinite(n)) return 0; return Math.round((n <= 1 ? n * 100 : n) * 10) / 10; };
    const jsonForScript = o => JSON.stringify(o).replace(/</g, '\\u003c');

    function dspGroupsAvailable() {
        const have = [...new Set(Object.values(dspState.days || {}).flatMap(d => (d.data.routes || []).map(r => String(r[4] || ''))))].filter(Boolean).sort();
        const used = new Set();
        const groups = [];
        DSP_COMBINED.forEach(g => { const inG = g.filter(sc => have.includes(sc)); if (inG.length) { groups.push(inG); inG.forEach(sc => used.add(sc)); } });
        have.filter(sc => !used.has(sc)).forEach(sc => groups.push([sc]));
        return groups.sort((a, b) => a[0].localeCompare(b[0]));
    }

    function buildDspDashboard(group) {
        const keep = new Set(group);
        const days = dspState.days || {};
        const isos = Object.keys(days).sort();
        const dsp = {
            source: 'DropX Pulse /api/routes/board',
            serviceCentres: group,
            routeFieldOrder: ['routeId', 'company', 'driverName (redacted)', 'status', 'serviceCentre', 'n5', 'n6', 'n7', 'n8', 'n9', 'n10', 'n11', 'n12', 'n13', 'stops'],
            days: {}
        };
        isos.forEach(iso => {
            const d = days[iso];
            dsp.days[d.mmdd] = Object.assign({}, d.data, { routes: (d.data.routes || []).filter(r => keep.has(r[4])) });
        });

        const today = localDateKey(new Date());
        const shops = state.shops.filter(s => keep.has(s.sc));
        const store = s => ({
            store_id: s.shopId, name: s.store, location: locationOf(s), service_centre: s.sc,
            backlog: s.waiting, breaching: s.breached, about_to_breach: s.warning, oldest_wait_wd: s.oldestWd ?? 0,
            route_today: s.route && !isStaleRoute(s.route) ? s.route : '', route_status: s.route && !isStaleRoute(s.route) ? (s.routeStatus || '') : '',
            previous_route: ''
        });
        const breaching = [];
        group.forEach(sc => shops.filter(s => s.sc === sc && s.breached > 0)
            .sort((a, b) => b.breached - a.breached || b.waiting - a.waiting).slice(0, TOP_N)
            .forEach((s, i) => breaching.push(Object.assign(store(s), { rank: i + 1 }))));
        const totals = {};
        group.forEach(sc => {
            const rs = shops.filter(s => s.sc === sc);
            totals[sc] = { waiting: rs.reduce((t, s) => t + s.waiting, 0), about_to_breach: rs.reduce((t, s) => t + s.warning, 0), breaching: rs.reduce((t, s) => t + s.breached, 0), shops: rs.length };
        });
        // today's routes from the routes board
        const todayIso = isos.filter(i => i === ctISO(new Date()))[0] || isos[isos.length - 1];
        const tb = todayIso ? days[todayIso].data : null;
        const routes = tb ? (tb.routes || []).filter(r => keep.has(r[4])).map(r => ({ service_centre: r[4], route: r[0], route_status: r[3], carrier: null, shops: +r[5] || 0, route_parcels: +r[9] || 0 })) : [];
        const asOf = tb && tb.feedAt ? (() => { const t = new Date(tb.feedAt); return `${ctISO(t)} ${t.toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }).toLowerCase()} CT`; })() : '';
        // shop hours
        let delivery = null;
        const h = state.hoursExport;
        if (h) {
            const get = (o, re) => { const k = Object.keys(o).find(k => re.test(k)); return k ? o[k] : ''; };
            const byId = new Map(shops.map(s => [s.shopId, s]));
            delivery = {
                window: h.period || 'last 7 days',
                centres: h.centres.filter(o => keep.has(String(get(o, /^centre$|service cent/i)))).map(o => ({
                    scope: get(o, /^centre$|service cent/i), shops: +get(o, /^shops$/i) || 0, delivered: +get(o, /^delivered$/i) || 0,
                    inside_pct: pct1(get(o, /inside share/i)), outside_hours: +get(o, /outside hours/i) || 0, closed_day: +get(o, /closed day/i) || 0,
                    left_outside: +get(o, /^left outside$/i) || 0, left_outside_pct: pct1(get(o, /left outside share/i)), looked_closed: +get(o, /looked closed/i) || 0
                })),
                shops: h.shops.filter(o => keep.has(String(get(o, /^centre$|service cent/i)))).map(o => {
                    const id = String(get(o, /pudo ?id/i));
                    const b = byId.get(id);
                    return {
                        store_id: id, shop: String(get(o, /^shop$/i)), service_centre: get(o, /^centre$|service cent/i), status: String(get(o, /^status$/i)).toLowerCase(),
                        delivered: +get(o, /^delivered$/i) || 0, inside_pct: pct1(get(o, /inside share/i)), outside_hours: +get(o, /outside hours/i) || 0,
                        before_open: +get(o, /before open/i) || 0, after_close: +get(o, /after close/i) || 0, closed_day: +get(o, /closed day/i) || 0,
                        looked_closed: +get(o, /looked closed/i) || 0, handed_over: +get(o, /handed over/i) || 0, left_outside: +get(o, /^left outside$/i) || 0,
                        left_outside_pct: pct1(get(o, /left outside share/i)), outside_at: String(get(o, /outside at/i) || ''),
                        waiting: b ? b.waiting : 0, breaching: b ? b.breached : 0
                    };
                })
            };
        }
        const name = `${group.join('-')} DSP Dashboard`;
        const dqa = {
            schema: 'dqa/1', network_name: name, network: group, date: today, generated_at: new Date().toISOString(), source: 'DropX Pulse exports',
            runs: [{ slot: 'exports', at: new Date().toISOString(), status: 'ok' }],
            focus_stores: [], breaching_stores: breaching,
            about_to_breach: shops.filter(s => s.warning > 0 && s.breached === 0).sort((a, b) => b.warning - a.warning || b.waiting - a.waiting).map(store),
            churning_stores: [], new_stores: [], left_outside: [], new_tickets: [], alerts: [], watchlist: [], workbooks: [],
            totals,
            no_route_stores: shops.filter(noRouteToday).sort((a, b) => b.breached - a.breached || b.waiting - a.waiting).map(store),
            old_parcels: ((state.backlogExport && state.backlogExport.oldParcels) || []).filter(p => keep.has(p.service_centre)).map(p => Object.assign({}, p, {
                route_today: (() => { const s = byIdAll(p.store_id); return s && s.route && !isStaleRoute(s.route) ? s.route : ''; })()
            })),
            routes, routes_as_of: asOf
        };
        if (delivery) dqa.delivery_hours = delivery;
        return DSP_TEMPLATE
            .replace('__TITLE__', name)
            .replace('__SC_RE__', group.join('|'))
            .replace('__DSP_DATA__', () => jsonForScript(dsp))
            .replace('__DQA_DATA__', () => jsonForScript(dqa));
    }
    const byIdAll = id => state.shops.find(s => s.shopId === String(id));

    function downloadHtml(name, html) {
        const blob = new state.win.Blob([html], { type: 'text/html;charset=utf-8' });
        const url = state.win.URL.createObjectURL(blob);
        const a = el('a', { href: url, download: name });
        state.doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => state.win.URL.revokeObjectURL(url), 5000);
    }
    const dspFileName = g => `DSP_Dashboard_${g.join('-')}_${ctISO(new Date())}.html`;

    function viewDsp() {
        const S = dspState;
        const groups = dspGroupsAvailable();
        const hasData = groups.length > 0;
        if (!state.dspGroup || !groups.some(g => g.join('-') === state.dspGroup)) {
            const mine = groups.find(g => g.includes(state.sc)) || groups[0];
            state.dspGroup = mine ? mine.join('-') : '';
        }
        const group = groups.find(g => g.join('-') === state.dspGroup);
        const centresInput = el('input', { type: 'search', value: settings.dspCentres, placeholder: 'All centres', style: 'width:230px', 'aria-label': 'Centres to load',
            onchange: e => { settings.dspCentres = e.target.value; saveSettings(); } });
        const allStats = hasData ? dspStats() : [];
        const out = el('div', null,
            el('div', { class: 'toolbar' },
                el('button', { class: 'btn primary', disabled: S.loading, onclick: () => loadDsp(false) },
                    S.loading ? 'Loading…' : hasData ? 'Update from Pulse' : `Load ${DSP_DAYS} days from Pulse`),
                hasData ? el('div', { class: 'seg', role: 'group', 'aria-label': 'Dashboard' }, groups.map(g =>
                    el('button', { 'aria-pressed': String(g.join('-') === state.dspGroup), onclick: () => { state.dspGroup = g.join('-'); render(); } }, g.join(' + ')))) : null,
                el('span', { class: 'spacer' }),
                group ? el('button', { class: 'btn primary', onclick: () => downloadHtml(dspFileName(group), buildDspDashboard(group)) }, 'Export HTML') : null,
                hasData ? el('details', { class: 'menu' },
                    el('summary', { class: 'btn' }, 'More ▾'),
                    el('div', { class: 'menupanel', style: 'left:auto;right:0' },
                        el('button', { class: 'btn', onclick: () => groups.forEach((g, i) => setTimeout(() => downloadHtml(dspFileName(g), buildDspDashboard(g)), i * 600)) }, `Export all ${groups.length} dashboards`),
                        el('button', { class: 'btn', onclick: dspRoutesFile, title: 'The same file the daily routes snippet saves, ready for the DQA build' }, 'Download routes file (DQA)'),
                        el('button', { class: 'btn', onclick: () => dspScorecardCsv(allStats) }, 'Scorecard CSV'),
                        el('button', { class: 'btn', onclick: () => dspShopsCsv(allStats) }, 'Shop detail CSV'),
                        el('label', { class: 'sub' }, 'Centres to load (blank = all) ', centresInput))) : null),
            S.progress ? el('p', { class: 'sub', text: S.progress }) : null,
            S.error ? el('div', { class: 'banner', text: S.error }) : null);
        if (!hasData) {
            out.append(el('div', { class: 'panel empty' },
                el('p', null, `Loads today and the ${DSP_DAYS - 1} days before from the Pulse routes board (${DSP_DAYS} requests, 3 seconds apart) for `, el('b', { text: settings.dspCentres || 'every centre' }), '.'),
                el('p', null, 'Then each centre gets the same dashboard you send to the DSPs, with Export HTML to save it.'),
                el('label', { class: 'sub' }, 'Centres (blank = all): ', centresInput)));
            return out;
        }
        const notes = [];
        if (!state.allShops) notes.push('Stores only has the first 100 shops: use Get all exports for every shop');
        if (!state.hoursExport) notes.push('Deliveries needs the shop hours export');
        if (notes.length) out.append(el('p', { class: 'sub', text: notes.join(' · ') + '.' }));
        // the dashboard itself, exactly as the DSPs will see it
        const frame = el('iframe', { class: 'dspframe', title: `${group.join(' + ')} DSP dashboard` });
        frame.srcdoc = buildDspDashboard(group);
        const fit = () => {
            try {
                const d = frame.contentDocument;
                if (d && d.documentElement) frame.style.height = Math.max(600, d.documentElement.scrollHeight + 4) + 'px';
            } catch (e) { /* ignore */ }
        };
        frame.addEventListener('load', () => {
            fit();
            try { new state.win.ResizeObserver(fit).observe(frame.contentDocument.body); } catch (e) { setInterval(fit, 800); }
        });
        out.append(frame);
        return out;
    }

    ////////////////////////////////////////////////////////////
    // REGION (every centre, one routes board request)
    ////////////////////////////////////////////////////////////

    // One request to /api/routes/board for today, every centre. Only whether a route
    // has a driver is kept, never the name. The worked-out result is remembered in this
    // browser so reopening the tab doesn't ask Pulse again.
    const REGION_KEY = 'pulseOpsExplorer.region';
    const regionState = Object.assign({ loading: false, error: '', centre: 'ALL', show: 'all', open: {} }, { data: readJson(REGION_KEY).centres ? readJson(REGION_KEY) : null });

    const REGION_ROUTE_STATUS = { NEW: 'New', TO_BE_ACCEPTED: 'Not accepted', PICKING_UP: 'Picking up', COMPLETED: 'Completed' };
    const regionStatus = s => REGION_ROUTE_STATUS[s] || String(s || '').replace(/_/g, ' ').toLowerCase();
    const shortRoute = id => String(id || '').replace(/^\d{6}_/, '').replace(/_001/, '');
    const COVER = { red: 'Not covered', amb: 'Partly covered', grn: 'Covered', blu: 'Started' };

    function regionCompute(j) {
        const byC = {};
        for (const x of j.routes || []) (byC[x[4]] = byC[x[4]] || []).push(x);
        const out = { feedAt: j.feedAt || '', fetched: new Date().toISOString(), centres: {} };
        for (const [sc, rs] of Object.entries(byC)) {
            const live = rs.filter(x => x[2]);
            const cov = new Map();
            live.forEach(x => (x[14] || []).forEach(s => {
                const k = String(s[0]);
                if (!cov.has(k)) cov.set(k, []);
                cov.get(k).push([shortRoute(x[0]), x[3]]);
            }));
            // failed pickups, one row per shop (keep the highest failed count, list every route)
            const fm = new Map();
            rs.forEach(x => (x[14] || []).forEach(s => {
                const fp = +s[6] || 0;
                if (!(s[10] === 'failed' || fp > 0)) return;
                const k = String(s[0] || s[1]);
                const why = (Array.isArray(s[8]) ? s[8] : []).map(r => [String(r[0]), +r[1] || 0]);
                let e = fm.get(k);
                if (!e) { e = { id: String(s[0]), shop: String(s[1] || '').trim(), res: s[10], exp: +s[4] || 0, got: +s[5] || 0, fp, why, routes: [], dsp: dspName(x[1]) }; fm.set(k, e); }
                else if (fp > e.fp) Object.assign(e, { res: s[10], exp: +s[4] || 0, got: +s[5] || 0, fp, why, dsp: dspName(x[1]) });
                const rt = shortRoute(x[0]);
                if (!e.routes.includes(rt)) e.routes.push(rt);
            }));
            const fails = [...fm.values()].sort((a, b) => b.fp - a.fp);
            const un = rs.filter(x => !x[2]).map(x => {
                const S = x[14] || [];
                const c1 = S.filter(s => cov.has(String(s[0])));
                const via = {};
                c1.forEach(s => cov.get(String(s[0])).forEach(([r, st]) => { const k = r + ' (' + regionStatus(st) + ')'; via[k] = (via[k] || 0) + 1; }));
                const visited = S.filter(s => s[10] && s[10] !== 'pending').length;
                const picked = S.reduce((t, s) => t + (+s[5] || 0), 0);
                const parcels = +x[9] || 0;
                const covParcels = c1.reduce((t, s) => t + (+s[4] || 0), 0);
                const v = (visited || picked) ? 'blu' : c1.length === 0 ? 'red' : c1.length < S.length ? 'amb' : 'grn';
                return { id: shortRoute(x[0]), dsp: dspName(x[1]), st: x[3], shops: S.length, parcels, visited, picked, cov: c1.length, covParcels, via, v };
            }).sort((a, b) => ({ blu: 0, red: 1, amb: 2, grn: 3 }[a.v] - { blu: 0, red: 1, amb: 2, grn: 3 }[b.v]) || b.parcels - a.parcels);
            const rsn = {};
            fails.forEach(e => e.why.forEach(([w, n]) => { rsn[w] = (rsn[w] || 0) + n; }));
            out.centres[sc] = {
                n: rs.length, drv: live.length, parcels: rs.reduce((t, x) => t + (+x[9] || 0), 0),
                fails, failShops: fails.length, failParcels: fails.reduce((t, e) => t + e.fp, 0), rsn, un,
                uncovParcels: un.filter(u => u.v !== 'blu').reduce((t, u) => t + Math.max(0, u.parcels - u.covParcels), 0)
            };
        }
        return out;
    }

    async function loadRegion() {
        if (regionState.loading) return;
        regionState.loading = true;
        regionState.error = '';
        render();
        try {
            const mmdd = ctMMDD(new Date());
            const j = await queued(async () => {
                const wait = lastPulseHit + DSP_GAP_MS - Date.now();
                if (wait > 0) await sleep(wait);
                const res = await fetch(`${ORIGIN}/api/routes/board?day=${mmdd}`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
                if (res.status === 429 || res.status === 503) throw new Error('Pulse says access is temporarily limited. Try again after the hour.');
                if (res.status === 401 || res.status === 403) throw new Error(LOGIN);
                if (!res.ok) throw new Error(`Pulse returned ${res.status}`);
                return res.json();
            });
            regionState.data = regionCompute(j);
            writeJson(REGION_KEY, regionState.data);
        } catch (e) {
            regionState.error = e.message;
        }
        regionState.loading = false;
        render();
    }

    const whyStr = why => why.map(([w, n]) => `${DSP_WHY[w] || w} (${n})`).join('; ');
    const whyCls = w => /^Closed/.test(w) ? 'removal' : /^No Package/.test(w) ? '' : 'mutedpill';

    function regionCsv(D, list) {
        const lines = [];
        list.forEach(sc => D.centres[sc].fails.forEach(e => lines.push(['Failed pickup', sc, e.routes.join(' '), e.dsp, e.id, e.shop,
            e.res === 'failed' ? 'Failed' : 'Partial', e.exp, e.got, e.fp, whyStr(e.why), '', ''])));
        list.forEach(sc => D.centres[sc].un.forEach(u => lines.push(['No driver', sc, u.id, u.dsp, '', '', regionStatus(u.st), u.parcels, u.picked, '', '',
            COVER[u.v], Object.entries(u.via).map(([r, n]) => `${r}: ${n}`).join('; ')])));
        downloadCsv(`Region_route_data_${ctISO(new Date())}.csv`,
            ['Section', 'Centre', 'Route', 'DSP', 'Shop ID', 'Shop', 'Result / route status', 'Parcels expected', 'Parcels picked up', 'Failed parcels', 'Reason', 'Coverage', 'Covered by (shops)'], lines);
    }

    function viewRegion() {
        const R = regionState, D = R.data;
        const fetched = D ? new Date(D.fetched) : null;
        const t = iso => iso ? new Date(iso).toLocaleTimeString('en-US', { timeZone: 'America/Chicago', hour: 'numeric', minute: '2-digit' }) + ' CT' : '–';
        const stale = fetched && ctISO(fetched) !== ctISO(new Date());
        const out = el('div', null,
            el('div', { class: 'toolbar' },
                el('button', { class: 'btn primary', disabled: R.loading, onclick: loadRegion }, R.loading ? 'Loading…' : D ? 'Update from Pulse (1 request)' : 'Load region (1 request)'),
                D ? el('span', { class: 'sub', text: `Board fetched ${fetched.toLocaleDateString('en-US', { timeZone: 'America/Chicago', weekday: 'short', month: 'short', day: 'numeric' })} ${t(D.fetched)}; stop activity as of ${t(D.feedAt)}.` }) : null,
                el('span', { class: 'spacer' }),
                D ? el('button', { class: 'btn', onclick: () => regionCsv(D, Object.keys(D.centres).filter(sc => R.centre === 'ALL' || sc === R.centre)) }, 'Download CSV') : null),
            R.error ? el('div', { class: 'banner', text: R.error }) : null,
            stale ? el('div', { class: 'banner', text: 'This is from an earlier day. Update from Pulse for today.' }) : null);
        out.prepend(carryOverPanel() || '');
        if (!D) {
            out.append(el('div', { class: 'panel empty', text: 'Every service centre on the routes board: failed pickups with their reasons, and routes with no driver and whether their shops are covered. One request to Pulse. Best near the end of the day, when most stops have a result.' }));
            return out;
        }

        const order = Object.entries(D.centres).map(([sc, c]) => Object.assign({ sc }, c))
            .sort((a, b) => b.failParcels - a.failParcels || b.uncovParcels - a.uncovParcels || b.un.length - a.un.length);
        const tot = k => order.reduce((s, o) => s + o[k], 0);
        const cnt = v => order.reduce((s, o) => s + o.un.filter(u => u.v === v).length, 0);
        const RS = {};
        order.forEach(o => Object.entries(o.rsn).forEach(([w, n]) => { RS[w] = (RS[w] || 0) + n; }));
        const pills = m => Object.entries(m).sort((a, b) => b[1] - a[1]).map(([w, n]) => el('span', { class: 'pill ' + whyCls(w), text: `${DSP_WHY[w] || w} · ${n.toLocaleString()}` }));
        const kpi = (label, value, tone) => el('div', { class: 'count' + (tone ? ' ' + tone : '') }, el('b', { text: value }), el('span', { text: label }));

        out.append(el('div', { class: 'kpis' },
            kpi('failed shops', tot('failShops').toLocaleString(), tot('failShops') ? 'breach' : ''),
            kpi('failed parcels', tot('failParcels').toLocaleString(), tot('failParcels') ? 'breach' : ''),
            kpi(`routes with no driver, of ${tot('n').toLocaleString()}`, order.reduce((s, o) => s + o.un.length, 0)),
            kpi('not covered', cnt('red'), cnt('red') ? 'breach' : ''),
            kpi('partly covered', cnt('amb'), cnt('amb') ? 'warn' : ''),
            kpi('parcels with no driver and no cover', tot('uncovParcels').toLocaleString(), tot('uncovParcels') ? 'breach' : '')),
            el('div', { class: 'pills', style: 'margin-bottom:14px' }, el('span', { class: 'sub', text: 'Failed parcels by reason: ' }), Object.keys(RS).length ? pills(RS) : el('span', { class: 'sub', text: 'none' })));

        // centre tiles double as the filter; the bar shows every route on the board for that centre
        const MCOL = { drv: 'var(--route)', blu: 'var(--new)', grn: 'var(--ok)', amb: 'var(--warn)', red: 'var(--breach)' };
        const meter = o => {
            const n = Math.max(1, o.n), c = v => o.un.filter(u => u.v === v).length;
            return el('div', { class: 'meter', 'aria-hidden': 'true' },
                [['drv', o.drv], ['blu', c('blu')], ['grn', c('grn')], ['amb', c('amb')], ['red', c('red')]]
                    .map(([k, v]) => el('i', { style: `width:${100 * v / n}%;background:${MCOL[k]}` })));
        };
        out.append(el('div', { class: 'legend' },
            el('span', null, el('i', { style: 'background:var(--route)' }), 'has a driver'),
            el('span', null, el('i', { style: 'background:var(--new)' }), 'started without a driver'),
            el('span', null, el('i', { style: 'background:var(--ok)' }), 'no driver, covered by another route'),
            el('span', null, el('i', { style: 'background:var(--warn)' }), 'no driver, partly covered'),
            el('span', null, el('i', { style: 'background:var(--breach)' }), 'no driver, not covered')));
        const allO = { n: tot('n'), drv: tot('drv'), un: order.flatMap(o => o.un) };
        out.append(el('div', { class: 'regiontiles' },
            el('button', { class: 'rtile', 'aria-pressed': String(R.centre === 'ALL'), onclick: () => { R.centre = 'ALL'; render(); } },
                el('b', { text: 'All' }), el('span', { class: 'nm', text: `${order.length} centres` }), meter(allO),
                el('span', null, el('strong', { text: allO.un.length }), ` of ${allO.n} routes with no driver`),
                el('span', null, el('strong', { text: tot('uncovParcels').toLocaleString() }), ' parcels not covered'),
                el('span', null, el('strong', { text: tot('failParcels').toLocaleString() }), ` parcels failed at `, el('strong', { text: tot('failShops') }), ' shops')),
            order.map(o => el('button', { class: 'rtile', 'aria-pressed': String(R.centre === o.sc), onclick: () => { R.centre = o.sc; render(); } },
                el('b', { text: o.sc }), el('span', { class: 'nm', text: EscCore.NAMES[o.sc] || '' }), meter(o),
                el('span', null, el('strong', { class: o.un.length ? 'warntext' : null, text: o.un.length }), ` of ${o.n} routes with no driver`),
                el('span', null, el('strong', { class: o.uncovParcels ? 'badtext' : null, text: o.uncovParcels.toLocaleString() }), ' parcels not covered'),
                el('span', null, el('strong', { class: o.failParcels ? 'badtext' : null, text: o.failParcels.toLocaleString() }), ' parcels failed at ', el('strong', { text: o.failShops }), ' shops')))));

        out.append(el('div', { class: 'toolbar' },
            segmented([['all', 'Both'], ['fails', 'Failed pickups'], ['un', 'No driver']], R.show, k => { R.show = k; render(); }, 'Show')));

        const q = (state.q || '').trim().toLowerCase();
        const hit = (...xs) => !q || xs.some(x => String(x || '').toLowerCase().includes(q));
        order.filter(o => R.centre === 'ALL' || o.sc === R.centre).forEach(o => {
            const fails = o.fails.filter(e => hit(e.shop, e.id, e.dsp, e.routes.join(' ')));
            const un = o.un.filter(u => hit(u.id, u.dsp));
            if (q && !fails.length && !un.length) return;
            const sec = el('section', { class: 'panel', style: 'margin-bottom:14px' },
                el('h2', null, `${o.sc}${EscCore.NAMES[o.sc] ? ' · ' + EscCore.NAMES[o.sc] : ''}`,
                    el('small', { text: `${o.n} routes, ${o.drv} with a driver · ${o.parcels.toLocaleString()} parcels` })));
            if (R.show !== 'un') {
                sec.append(el('h3', { class: 'dsph', text: `Failed pickups · ${o.failShops} shops, ${o.failParcels} parcels` }),
                    fails.length ? el('div', { class: 'tablewrap' }, el('table', null,
                        el('thead', null, el('tr', null, ['Shop', 'Route', 'DSP', 'Result', 'Expected', 'Picked up', 'Failed', 'Reason'].map((h, i) => el('th', { class: i > 3 && i < 7 ? 'num' : null, style: 'cursor:default', text: h })))),
                        el('tbody', null, fails.map(e => el('tr', null,
                            el('td', null, e.shop, el('span', { class: 'prev', text: e.id })),
                            el('td', { text: e.routes.join(', ') }), el('td', { text: e.dsp }),
                            el('td', null, el('span', { class: 'pill' + (e.res === 'failed' ? ' removal' : ''), text: e.res === 'failed' ? 'Failed' : 'Partial' })),
                            el('td', { class: 'num', text: e.exp }), el('td', { class: 'num', text: e.got }), el('td', { class: 'num badtext', text: e.fp }),
                            el('td', null, e.why.length ? e.why.map(([w, n]) => el('span', { class: 'pill ' + whyCls(w), style: 'margin:0 4px 4px 0', text: `${DSP_WHY[w] || w} · ${n}` })) : '–'))))))
                    : el('p', { class: 'sub', text: 'No failed pickups.' }));
            }
            if (R.show !== 'fails') {
                sec.append(el('h3', { class: 'dsph', text: `Routes with no driver · ${o.un.length}` }),
                    un.length ? el('div', { class: 'tablewrap' }, el('table', null,
                        el('thead', null, el('tr', null, ['Route', 'DSP', 'Status', 'Shops', 'Parcels', 'Check', 'Shops covered', 'Covered by (shops)', 'Activity'].map((h, i) => el('th', { class: [3, 4, 6].includes(i) ? 'num' : null, style: 'cursor:default', text: h })))),
                        el('tbody', null, un.map(u => el('tr', null,
                            el('td', null, el('b', { text: u.id })), el('td', { text: u.dsp }), el('td', { text: regionStatus(u.st) }),
                            el('td', { class: 'num', text: u.shops }), el('td', { class: 'num', text: u.parcels }),
                            el('td', null, el('span', { class: 'pill cov-' + u.v, text: COVER[u.v] })),
                            el('td', { class: 'num', text: `${u.cov} of ${u.shops}` }),
                            el('td', { class: 'sub', text: Object.entries(u.via).map(([r, n]) => `${r}: ${n}`).join('; ') || '–' }),
                            el('td', { class: 'sub', text: u.visited || u.picked ? `${u.visited} stops, ${u.picked} picked` : '–' }))))))
                    : el('p', { class: 'sub', text: 'Every route has a driver.' }));
            }
            out.append(sec);
        });
        out.append(el('p', { class: 'sub', text: 'Each shop is counted once even if it sits on a parent route and its split. "Covered" means the shop is also on another route today that has a driver; that route may still be waiting to be accepted, so its status is shown. Pending stops are not failures yet. Driver names are not kept.' }));
        return out;
    }


    ////////////////////////////////////////////////////////////
    // TOP 50 (each centre's top breaching shops vs the day before)
    ////////////////////////////////////////////////////////////

    // Each centre's top 50 shops by breaching parcels, then backlog, from the Pulse
    // pudo-waiting data this dashboard already loads. Every load saves today's list in
    // this browser (14 days kept) so the next day can show which shops are repeats.
    const TOP50_KEY = 'pulseOpsExplorer.top50';
    const TOP_N = 50;
    const top50State = { centre: null, onlyRepeats: false };

    function top50Of(shops) {
        const by = {};
        shops.forEach(s => { (by[s.sc] = by[s.sc] || []).push(s); });
        const out = {};
        Object.keys(by).sort().forEach(sc => {
            out[sc] = by[sc].filter(s => s.breached > 0 || s.waiting > 0)
                .sort((a, b) => b.breached - a.breached || b.waiting - a.waiting || a.store.localeCompare(b.store))
                .slice(0, TOP_N);
        });
        return out;
    }
    const top50Lists = () => top50Of(state.shops);

    // Seed "yesterday" from an earlier PUDO Pickups export, so repeats show on day one.
    // The day is the file's download date (or yesterday if the file is from today).
    async function top50LoadEarlier(files) {
        const jsons = files.filter(f => /\.json$/i.test(f.name));
        if (jsons.length) {
            const hist = readJson(TOP50_KEY);
            let day = '', names = [];
            for (const f of jsons) {
                const o = JSON.parse(await f.text());
                const rows = o.breaching_stores || [];
                if (!rows.length) throw new Error(`${f.name} has no top 50 (breaching_stores) in it.`);
                day = String(o.date || o.report_date || '').slice(0, 10) || localDateKey(new Date(f.lastModified - 0));
                hist[day] = hist[day] || {};
                const by = {};
                rows.forEach(r => { (by[r.service_centre] = by[r.service_centre] || []).push(r); });
                Object.entries(by).forEach(([sc, rs]) => {
                    hist[day][sc] = rs.sort((a, b) => (a.rank || 0) - (b.rank || 0) || b.breaching - a.breaching)
                        .slice(0, TOP_N).map(r => [String(r.store_id), +r.breaching || 0, +r.backlog || 0]);
                });
                names.push(f.name);
            }
            writeJson(TOP50_KEY, hist);
            return { day, names };
        }
        const { names, shops } = await readBacklogFiles(files);
        const today = localDateKey(new Date());
        let day = localDateKey(new Date(Math.min(...files.map(f => f.lastModified || Date.now()))));
        if (day >= today) day = localDateKey(new Date(Date.now() - 864e5));
        const lists = top50Of(shops.map(s => ({ shopId: String(s.pudoId), store: s.name, sc: s.pickupFacility, breached: s.breached, waiting: s.waiting })));
        const hist = readJson(TOP50_KEY);
        hist[day] = {};
        Object.entries(lists).forEach(([sc, rows]) => { hist[day][sc] = rows.map(x => [x.shopId, x.breached, x.waiting]); });
        writeJson(TOP50_KEY, hist);
        return { day, names };
    }

    // per centre: how many of today's top 50 were on the previous list
    function top50Repeats() {
        if (!state.shops.length) return null;
        const lists = top50Lists();
        const hist = top50Save(lists) || readJson(TOP50_KEY);
        const out = {};
        Object.entries(lists).forEach(([sc, rows]) => {
            const c = top50Compare(hist, sc, rows);
            out[sc] = { repeats: c.rows.filter(r => r.repeat).length, total: c.rows.length, prevDay: c.prevDay, long: c.rows.filter(r => r.streak >= 3).length };
        });
        return out;
    }

    function top50Save(lists) {
        if (!state.shops.length) return;
        // only a complete list is saved: never overwrite today's with Pulse's first 100 shops
        if (!state.allShops) return;
        const hist = readJson(TOP50_KEY);
        const today = localDateKey(new Date());
        hist[today] = {};
        Object.entries(lists).forEach(([sc, rows]) => { hist[today][sc] = rows.map(s => [s.shopId, s.breached, s.waiting]); });
        const keep = Object.keys(hist).sort().slice(-14);
        const trimmed = {};
        keep.forEach(k => { trimmed[k] = hist[k]; });
        writeJson(TOP50_KEY, trimmed);
        return trimmed;
    }

    function top50Compare(hist, sc, rows) {
        const today = localDateKey(new Date());
        const days = Object.keys(hist).filter(d => d < today && hist[d][sc]).sort();
        const prevDay = days[days.length - 1] || null;
        const prev = new Map(prevDay ? hist[prevDay][sc].map((x, i) => [String(x[0]), { rank: i + 1, breached: x[1], waiting: x[2] }]) : []);
        return {
            prevDay,
            rows: rows.map((s, i) => {
                // days in a row on the list, counting back from today
                let streak = 1;
                for (let k = days.length - 1; k >= 0; k--) {
                    if (hist[days[k]][sc].some(x => String(x[0]) === s.shopId)) streak++;
                    else break;
                }
                const p = prev.get(s.shopId);
                const tickets = shopTickets(s.shopId);
                const removal = tickets.some(t => /removal|closure|close/i.test(t.type));
                return { s, rank: i + 1, p, repeat: !!p, streak, tickets, removal };
            }),
            dropped: prevDay ? [...prev.entries()].filter(([id]) => !rows.some(s => s.shopId === id)).length : 0
        };
    }

    const top50Route = s => s.route && !isStaleRoute(s.route) ? `${s.route}${s.routeStatus ? ' (' + s.routeStatus.replace(/_/g, ' ').toLowerCase() + ')' : ''}` : 'Not on route' + (s.route ? ' (last: ' + s.route + ')' : '');

    async function top50Workbook(lists, hist) {
        const XLSX = await loadXlsx();
        const wb = XLSX.utils.book_new();
        const mmdd = ctMMDD(new Date());
        Object.entries(lists).forEach(([sc, rows]) => {
            const c = top50Compare(hist, sc, rows);
            const aoa = [['Rank', 'Shop ID', 'Shop', 'City', 'Breaching', 'About to breach', 'Waiting', 'Route today', 'Route age', 'Last pickup', 'Ticket', 'Repeat', 'Days in a row', 'Rank yesterday', 'Breaching yesterday']]
                .concat(c.rows.map(r => [r.rank, r.s.shopId, r.s.store, r.s.city, r.s.breached, r.s.warning, r.s.waiting, top50Route(r.s), r.s.routeAge, r.s.lastPickup,
                    r.tickets.map(t => [t.type, t.ticket, t.status].filter(Boolean).join(' ')).join('; '),
                    r.repeat ? 'Yes' : c.prevDay ? 'New' : '', r.streak, r.p ? r.p.rank : '', r.p ? r.p.breached : '']));
            const ws = XLSX.utils.aoa_to_sheet(aoa);
            ws['!cols'] = [6, 11, 34, 14, 10, 14, 9, 22, 10, 16, 30, 8, 12, 13, 18].map(w => ({ wch: w }));
            ws['!autofilter'] = { ref: `A1:O${aoa.length}` };
            XLSX.utils.book_append_sheet(wb, ws, `${sc} Top50 ${mmdd}`.slice(0, 31));
        });
        const buf = XLSX.write(wb, { type: 'array', bookType: 'xlsx' });
        const url = state.win.URL.createObjectURL(new state.win.Blob([buf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
        const a = el('a', { href: url, download: `Top50_${Object.keys(lists).join('-')}_${ctISO(new Date())}.xlsx` });
        state.doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => state.win.URL.revokeObjectURL(url), 5000);
    }

    function viewTop50() {
        const lists = top50Lists();
        const hist = top50Save(lists) || readJson(TOP50_KEY);
        const scs = Object.keys(lists);
        const T = top50State;
        const shown = state.sc !== 'ALL' ? scs.filter(sc => sc === state.sc) : scs;
        const partial = !state.allShops && state.shops.length >= 100;
        const earlierIn = el('input', { type: 'file', accept: '.xlsx,.xls', multiple: true, hidden: true,
            onchange: e => {
                const files = [...e.target.files];
                e.target.value = '';
                if (!files.length) return;
                top50LoadEarlier(files).then(r => { T.note = `Compared with ${r.names.join(' + ')} (saved as ${r.day}).`; render(); }).catch(showError);
            } });
        const out = el('div', null,
            el('div', { class: 'toolbar' },
                el('label', { class: 'pickcheck' }, el('input', { type: 'checkbox', checked: T.onlyRepeats, onchange: e => { T.onlyRepeats = e.target.checked; render(); } }), 'Repeats only'),
                el('button', { class: 'btn', onclick: () => earlierIn.click(), title: "Pick yesterday's PUDO Pickups export to compare with, if this browser has no list saved from yesterday" }, "Load yesterday's backlog export"),
                earlierIn,
                T.note ? el('span', { class: 'sub', text: T.note }) : null,
                el('span', { class: 'spacer' }),
                el('button', { class: 'btn', disabled: !scs.length, onclick: e => { const b = e.currentTarget; b.disabled = true; top50Workbook(state.sc === 'ALL' ? lists : { [state.sc]: lists[state.sc] || [] }, hist).catch(showError).finally(() => { b.disabled = false; }); } }, 'Download workbook')),
            partial ? el('div', { class: 'banner' }, 'Pulse sent only the first 100 shops, so these lists may be missing shops. ',
                el('button', { class: 'btn sm', onclick: grabExports }, 'Get all exports'), ' first for a full top 50.') : null);
        if (!scs.length) { out.append(el('div', { class: 'panel empty', text: 'No shops loaded yet.' })); return out; }

        // repeats at a glance, one tile per centre (click to jump to it)
        const reps = shown.map(sc => ({ sc, c: top50Compare(hist, sc, lists[sc]) }));
        if (reps.some(x => x.c.prevDay)) {
            out.append(el('section', { class: 'panel', style: 'margin-bottom:14px' },
                el('h2', null, 'Still on the top 50 from the day before', el('small', { text: 'shops that were on the previous list and are on today’s' })),
                el('div', { class: 'reptiles' }, reps.map(({ sc, c }) => {
                    const n = c.rows.filter(r => r.repeat).length, long = c.rows.filter(r => r.streak >= 3).length;
                    return el('button', { class: 'rtile', onclick: () => { const t = state.doc.getElementById('top50-' + sc); if (t) t.scrollIntoView({ block: 'start' }); } },
                        el('b', { text: sc }),
                        el('span', { class: n ? 'badtext' : null, text: c.prevDay ? `${n} of ${c.rows.length} repeats` : 'no earlier list' }),
                        long ? el('span', { text: `${long} on 3+ days` }) : null);
                }))));
        }

        const q = (state.q || '').trim().toLowerCase();
        shown.forEach(sc => {
            const c = top50Compare(hist, sc, lists[sc]);
            // repeats first (longest streak, then rank), then the shops new to the list
            c.rows.sort((a, b) => (b.repeat - a.repeat) || (b.streak - a.streak) || (a.rank - b.rank));
            const rep = c.rows.filter(r => r.repeat).length;
            const rows = c.rows.filter(r => (!T.onlyRepeats || r.repeat) && (!q || [r.s.store, r.s.shopId, r.s.city, r.s.route, r.s.dsp].some(x => String(x || '').toLowerCase().includes(q))));
            const sum = c.prevDay
                ? `${rep} of ${c.rows.length} were also on the list ${c.prevDay === localDateKey(new Date(Date.now() - 864e5)) ? 'yesterday' : 'on ' + c.prevDay} · ${c.rows.length - rep} new · ${c.dropped} dropped off`
                : 'No earlier list saved in this browser yet, so repeats start showing from the next day you open this.';
            out.append(el('section', { class: 'panel', style: 'margin-bottom:14px', id: 'top50-' + sc },
                el('h2', null, `${sc} top ${c.rows.length}`, el('small', { text: sum })),
                el('div', { class: 'tablewrap' }, el('table', null,
                    el('thead', null, el('tr', null, ['#', 'Shop', 'Breaching', 'Waiting', 'Route today', 'Last pickup', 'Ticket', 'Repeat', 'vs before'].map((h, i) => el('th', { class: [0, 2, 3].includes(i) ? 'num' : null, style: 'cursor:default', text: h })))),
                    el('tbody', null, rows.flatMap((r, i) => {
                        const d = r.p ? r.s.breached - r.p.breached : null;
                        const head = c.prevDay && (i === 0 || rows[i - 1].repeat !== r.repeat)
                            ? [el('tr', { class: 'divider' }, el('td', { colspan: '9', text: r.repeat ? 'Repeats from the day before' : 'New to the list today' }))] : [];
                        return head.concat(el('tr', { class: (r.removal ? 'crit' : r.repeat && r.streak >= 3 ? 'pri' : '') + (r.repeat ? ' reprow' : '') || null },
                            el('td', { class: 'num', text: r.rank }),
                            el('td', null, shopCell(r.s)),
                            el('td', { class: 'num badtext', text: r.s.breached }),
                            el('td', { class: 'num', text: r.s.waiting }),
                            el('td', null, routeCell(r.s),
                                r.s.route && !isStaleRoute(r.s.route) && r.s.routeStatus ? el('span', { class: 'prev', text: r.s.routeStatus.replace(/_/g, ' ').toLowerCase() }) : null),
                            el('td', { text: r.s.lastPickup || '' }),
                            el('td', null, r.tickets.map(t => el('div', null, el('span', { class: 'pill ' + lc(t.type), text: (t.type || 'ticket').replace(/_/g, ' ') }), ' ', t.ticket || '', t.status ? el('span', { class: 'prev', text: t.status }) : null))),
                            el('td', null, r.repeat ? el('span', { class: 'pill' + (r.streak >= 3 ? ' removal' : ''), text: r.streak >= 3 ? `${r.streak} days` : 'Repeat' }) : c.prevDay ? el('span', { class: 'prev', text: 'New' }) : ''),
                            el('td', { class: 'sub', text: r.p ? `was #${r.p.rank}, ${d > 0 ? '+' + d : d} breaching` : '' })));
                    }))))));
        });
        out.append(el('p', { class: 'sub', text: 'Ranked by breaching parcels, then waiting. Red rows have a removal or closure ticket; amber rows have been on the list 3 days or more. Lists are saved in this browser each time you open the tab, so the comparison is with the last day you opened it.' }));
        return out;
    }


    ////////////////////////////////////////////////////////////
    // ROUTES (Pulse /routes page: today's pickup routes)
    // Reads the route data Pulse embeds in the page first, then falls
    // back to the route cards' text ("261208_CMH005_001 NEW CMH · DSP ...").
    ////////////////////////////////////////////////////////////

    const ROUTE_NAME_RE = /^\d{6}_/;
    const NO_DRIVER_RE = /^(|-|—|n\/?a|none|null|unassigned|no driver|not assigned|tbd)$/i;

    function countOf(v) {
        if (v == null || v === '') return null;
        const m = String(v).match(/-?\d[\d,]*/);
        return m ? Number(m[0].replace(/,/g, '')) : null;
    }

    function routesFromData(html) {
        const arrays = findArrays(html);
        const pool = arrays.filter(a => a.key !== 'shops' &&
            a.rows.some(r => Object.values(flatten(r)).some(v => ROUTE_NAME_RE.test(String(v)))));
        const a = bestArray(pool, '', /route|driver|fleet|stop/i, []);
        if (!a) return [];

        return a.rows.map(r => {
            const f = flatten(r);
            const keys = Object.keys(f);
            const has = x => f[x] != null && f[x] !== '';
            const k = re => keys.find(x => re.test(x) && has(x));
            const val = re => { const x = k(re); return x ? f[x] : ''; };
            const nameKey = keys.find(x => ROUTE_NAME_RE.test(String(f[x])));

            // driver: prefer a name field; ignore counts and ids
            const driverKeys = keys.filter(x => /driver|courier/i.test(x) && !/count|ids?$|phone|email|avatar|photo/i.test(x));
            const driverKey = driverKeys.find(x => /name/i.test(x) && has(x)) || driverKeys.find(has)
                || driverKeys.find(x => /name/i.test(x)) || driverKeys[0];
            const driver = driverKey ? String(f[driverKey]).trim() : '';

            const row = {
                route: nameKey ? String(f[nameKey]) : String(val(/^name$|route.?name|^route$/i)),
                dsp: String(val(/fleet.*name|dsp.*name|carrier.*name|partner.*name|^fleet$|^dsp$|^carrier$/i) || val(/fleet|dsp|carrier/i) || '').trim(),
                sc: String(val(/facility.*code|centre.*code|center.*code|^facility$|^centre$|^center$|pickup.?facility/i) || val(/facility|centre|center|depot|hub/i) || '').trim(),
                parcels: countOf(val(/(total|expected|planned).*parcel|parcel.*(total|expected|planned|count)|^parcels?$|^parcelcount$/i)),
                collected: countOf(val(/collected.*parcel|parcels?.*collected|^collected$/i)),
                shops: countOf(val(/(total|planned).*(shop|stop|point)|(shop|stop|point)s?.*(total|count)|^shops$|^stops$|^points$/i)),
                shopsDone: countOf(val(/(shop|stop|point)s?.*(collected|done|completed|visited)/i)),
                status: String(val(/^status$|state$|status$/i) || ''),
                driver,
                driverKey: driverKey || ''
            };
            for (const x of keys) row['r.' + x] = f[x];
            return row;
        });
    }

    function routesFromText(html) {
        for (const text of textSources(html)) {
            const hits = [...text.matchAll(/\b(\d{6}_[^\s_][^_·]*?_\d{3}(?::[A-Z0-9]+)?)(?![A-Za-z0-9])/g)];
            if (!hits.length) continue;
            const byRoute = new Map();
            hits.forEach((h, i) => {
                const chunk = text.slice(h.index + h[0].length, i + 1 < hits.length ? hits[i + 1].index : h.index + 500);
                const status = chunk.match(/\b(new|to be accepted|accepted|picking up|in progress|completed|complete|done|cancelled|canceled|failed)\b/i);
                const line = chunk.match(/\b([A-Z][A-Z0-9]{1,4})\s*·\s*([^·]+?)(?:\s*·\s*([^·]+?))?\s*(?=\d+\s*\/\s*\d+\s+shops|[\d,]+\s*\/\s*[\d,]+\s+parcels|$)/);
                const shops = chunk.match(/(\d+)\s*\/\s*(\d+)\s+shops/i);
                const parcels = chunk.match(/([\d,]+)\s*\/\s*([\d,]+)\s+parcels/i);
                const row = {
                    route: h[1],
                    dsp: line ? line[2].trim() : '',
                    sc: line ? line[1] : '',
                    parcels: parcels ? countOf(parcels[2]) : null,
                    collected: parcels ? countOf(parcels[1]) : null,
                    shops: shops ? Number(shops[2]) : null,
                    shopsDone: shops ? Number(shops[1]) : null,
                    status: status ? status[1].toUpperCase() : '',
                    driver: line && line[3] ? line[3].trim() : '',
                    driverKey: 'card text'
                };
                // the same route can appear twice (list card and map header): keep the card
                const prev = byRoute.get(row.route);
                if (!prev || (!prev.sc && row.sc)) byRoute.set(row.route, row);
            });
            const rows = [...byRoute.values()].filter(r => r.sc || r.shops != null);
            if (rows.length) return rows;
        }
        return [];
    }

    // Pulse draws the Routes page in the browser and won't open it in a hidden frame.
    // So routes are read one of three ways:
    //  1) the data link Pulse itself uses for routes, found and saved on an earlier read
    //     (fast, no window, works when the dashboard opens and on Refresh);
    //  2) the Routes page itself, if you launched the dashboard from it;
    //  3) a small Pulse window on the Routes page, opened when you click "Read routes".
    const ROUTES_DATE_TOKEN = '{today}';

    function routesApiUrl() {
        return settings.routesApi.split(ROUTES_DATE_TOKEN).join(localDateKey(new Date()));
    }

    function routeCardCount(d) {
        return d && d.body ? (d.body.textContent.match(/\d+\s*\/\s*\d+\s+shops/g) || []).length : 0;
    }

    async function settleCount(countFn, maxMs) {
        const end = Date.now() + maxMs;
        let last = -1;
        let same = 0;
        while (Date.now() < end) {
            const n = countFn();
            if (n > 0 && n === last) { if (++same >= 2) return n; } else same = 0;
            last = n;
            await sleep(500);
        }
        return countFn();
    }

    // Status chips hidden on the Routes page (e.g. PICKING UP) are switched on while
    // the dashboard reads it, so every route is counted, then switched back.
    function revealStatuses(d) {
        const hidden = [...d.querySelectorAll('button[aria-pressed="false"][title^="Show "]')];
        hidden.forEach(b => b.click());
        return hidden.map(b => b.title.replace(/^Show\s+/, ''));
    }

    function restoreStatuses(d, names) {
        names.forEach(name => {
            const b = [...d.querySelectorAll('button[title]')].find(x => x.title === 'Hide ' + name);
            if (b) b.click();
        });
    }

    async function findRoutesApi(w) {
        let urls = [];
        try {
            urls = w.performance.getEntriesByType('resource')
                .filter(e => /fetch|xmlhttprequest/i.test(e.initiatorType))
                .map(e => e.name)
                .filter(u => u.startsWith(ORIGIN) && !/_rsc=|\/_next\//.test(u));
        } catch (e) { return ''; }
        for (const u of [...new Set(urls)].slice(0, 8)) {
            try {
                await sleep(300);
                const res = await fetch(u, { credentials: 'same-origin', headers: { Accept: 'application/json, text/plain, */*' } });
                if (!res.ok) continue;
                if (routesFromData(await res.text()).length) {
                    return u.split(localDateKey(new Date())).join(ROUTES_DATE_TOKEN);
                }
            } catch (e) { /* try the next one */ }
        }
        return '';
    }

    function readRoutesWindow(w) {
        return queued(async () => {
            try {
                const end = Date.now() + 30000;
                let ready = false;
                while (Date.now() < end && !ready) {
                    if (w.closed) throw new Error('The Routes window was closed before it finished.');
                    try {
                        ready = w.document.readyState === 'complete' && /^\/routes\/?$/.test(w.location.pathname);
                        if (/login|sign-?in|auth/i.test(w.location.pathname)) throw new Error(LOGIN);
                    } catch (e) {
                        if (e.message === LOGIN) throw e;
                    }
                    if (!ready) await sleep(400);
                }
                if (!ready) throw new Error('The Routes page did not open in time.');

                await settleCount(() => routeCardCount(w.document), 20000);
                const revealed = revealStatuses(w.document);
                if (revealed.length) { await sleep(600); await settleCount(() => routeCardCount(w.document), 10000); }
                const html = w.document.documentElement.outerHTML;
                const api = await findRoutesApi(w);
                restoreStatuses(w.document, revealed);
                await sleep(400);
                return { html, api };
            } finally {
                try { w.close(); } catch (e) { /* already closed */ }
                if (state.win && !state.win.closed) state.win.focus();
            }
        });
    }

    function parseRoutes(html) {
        const rows = routesFromData(html);
        return rows.length ? rows : routesFromText(html);
    }

    function finishRoutes(rows, source) {
        rows.forEach(r => { r.noDriver = NO_DRIVER_RE.test(String(r.driver || '').trim()); });
        state.routes = { rows, source, at: new Date(), error: rows.length ? null : 'No routes found on the Routes page' };
    }

    // Opens the Routes page in a small window. Must run straight from a click,
    // or the browser blocks the window.
    function readRoutesNow() {
        const w = state.win.open(ORIGIN + '/routes', 'pulseOpsRoutes', 'width=1000,height=700');
        if (!w) {
            state.win.alert('The browser blocked the Routes window. Allow pop-ups for Pulse and try again.');
            return;
        }
        loadRoutes(w);
    }

    async function loadRoutes(popup) {
        if (state.routesLoading) { if (popup) popup.close(); return; }
        const onRoutesPage = /^\/routes\/?$/.test(location.pathname);
        if (!popup && !settings.routesApi && !onRoutesPage) return; // first time needs "Read routes"
        state.routesLoading = true;
        renderSoon();
        try {
            if (popup) {
                const { html, api } = await readRoutesWindow(popup);
                finishRoutes(parseRoutes(html), 'Routes window');
                if (api) { settings.routesApi = api; saveSettings(); }
            } else if (settings.routesApi) {
                const text = await getHtml(routesApiUrl().replace(ORIGIN, ''));
                const rows = routesFromData(text);
                if (!rows.length) {
                    settings.routesApi = '';
                    saveSettings();
                    throw new Error('The saved routes link stopped working. Click "Read routes" to find it again.');
                }
                finishRoutes(rows, 'routes data link');
            } else {
                const revealed = revealStatuses(document);
                if (revealed.length) { await sleep(600); await settleCount(() => routeCardCount(document), 10000); }
                const html = document.documentElement.outerHTML;
                restoreStatuses(document, revealed);
                finishRoutes(parseRoutes(html), 'this Routes page');
            }
        } catch (e) {
            state.routes = { rows: [], error: e.message, at: new Date() };
        }
        state.routesLoading = false;
        render();
    }

    function scRoutes() {
        const rows = (state.routes && state.routes.rows) || [];
        return state.sc === 'ALL' ? rows : rows.filter(r => r.sc === state.sc);
    }

    ////////////////////////////////////////////////////////////
    // COLUMNS
    ////////////////////////////////////////////////////////////

    const SHOP_COLS = {
        store:         { label: 'Store', type: 'shop' },
        shopId:        { label: 'Shop ID' },
        sc:            { label: 'SC' },
        city:          { label: 'City' },
        waiting:       { label: 'Waiting', type: 'num' },
        breached:      { label: 'Breaching', type: 'num' },
        warning:       { label: 'About to breach', type: 'num' },
        atRisk:        { label: 'At risk', type: 'num' },
        dsp:           { label: 'DSP' },
        route:         { label: 'Route', type: 'route' },
        routeStatus:   { label: 'Route status' },
        routeAge:      { label: 'Route age', sortVal: r => r.routeAgeDays },
        oldestWd:      { label: 'Oldest parcel (wd)', type: 'num' },
        lastRoute:     { label: 'Last route' },
        lastPickup:    { label: 'Last successful pickup', get: lastPickupDisplay, sortVal: lastPickupTs },
        sincePickup:   { label: 'Since last pickup', get: r => agoText(lastPickupTs(r)), sortVal: r => { const t = lastPickupTs(r); return t == null ? null : -t; } },
        openTickets:   { label: 'Open tickets', type: 'num', group: 'Tickets', get: r => shopTickets(r.shopId).length || '' },
        ticketTypes:   { label: 'Ticket types', group: 'Tickets', get: r => [...new Set(shopTickets(r.shopId).map(t => t.type))].join(', ') },
        lastCollected: { label: 'Last pickup collected', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.collected != null ? d.collected : ''; } },
        pickupStatus:  { label: 'Last pickup status', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).status || '' },
        pickupRoute:   { label: 'Last pickup route', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).route || '' },
        pickupDsp:     { label: 'Last pickup DSP', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).dsp || '' },
        visits:        { label: 'Visits', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.visits != null ? d.visits : ''; } },
        failedVisits:  { label: 'Failed visits', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.failed != null ? d.failed : ''; } },
        parcelsWindow: { label: 'Parcels collected (window)', type: 'num', group: 'From shop page', get: r => { const d = detailOf(r.shopId); return d && d.parcelsWindow != null ? d.parcelsWindow : ''; } },
        openingHours:  { label: 'Opening hours', group: 'From shop page', get: r => (detailOf(r.shopId) || {}).hours || '' },
        priority:      { label: 'Priority', type: 'bool' },
        unrouted:      { label: 'Unrouted', type: 'bool' },
        critical:      { label: 'Critical', type: 'bool' },
        parcelsLoaded: { label: 'Parcels loaded', type: 'num', get: r => parcelCount(r.shopId) },
        dqaTicket:     { label: 'Open ticket', type: 'ticket', group: 'From DQA file' },
        dqaChurning:   { label: 'Churning', type: 'bool', group: 'From DQA file' },
        dqaNew:        { label: 'New store', type: 'bool', group: 'From DQA file' },
        dqaPrevRoute:  { label: 'Previous route', group: 'From DQA file' }
    };

    function withDynamic(base, rows, prefix, group) {
        const cols = Object.assign({}, base);
        const keys = new Set();
        rows.forEach(r => Object.keys(r).forEach(k => { if (k.startsWith(prefix)) keys.add(k); }));
        [...keys].sort().forEach(k => {
            cols[k] = { label: k.slice(prefix.length), group };
        });
        return cols;
    }

    function shopCols() {
        return withDynamic(SHOP_COLS, state.shops, 'raw.', 'All Pulse shop fields');
    }

    function smartDefaults(cols, fixed, prefix, hintRe, count) {
        const dyn = Object.keys(cols).filter(k => k.startsWith(prefix));
        const hinted = dyn.filter(k => hintRe.test(k));
        const rest = dyn.filter(k => !hintRe.test(k));
        return fixed.concat(hinted, rest).slice(0, fixed.length + count);
    }

    ////////////////////////////////////////////////////////////
    // DOM HELPERS (build inside the dashboard window)
    ////////////////////////////////////////////////////////////

    function el(tag, props, ...kids) {
        const n = state.doc.createElement(tag);
        if (props) {
            for (const [k, v] of Object.entries(props)) {
                if (v == null || v === false) continue;
                if (k === 'class') n.className = v;
                else if (k === 'text') n.textContent = v;
                else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
                else n.setAttribute(k, v === true ? '' : v);
            }
        }
        for (const c of kids.flat(Infinity)) {
            if (c == null || c === false || c === '') continue;
            n.append(typeof c === 'object' && c.nodeType ? c : String(c));
        }
        return n;
    }

    const $ = id => state.doc.getElementById(id);

    const IMG_RE = /^https?:\/\/\S+\.(?:jpe?g|png|webp|gif|heic)(?:[?#]\S*)?$/i;
    const URL_RE = /^https?:\/\/\S+$/i;

    function photoList(v, key) {
        if (v == null || v === '') return [];
        const parts = String(v).split(/,\s*/);
        const looksPhoto = /photo|image|img|picture|pod/i.test(key || '');
        return parts.every(p => IMG_RE.test(p) || (looksPhoto && URL_RE.test(p))) ? parts : [];
    }

    function photosEl(urls, label) {
        return el('div', { class: 'photos' }, urls.map((u, i) =>
            el('a', { href: u, target: '_blank', rel: 'noopener', title: `Open original photo ${i + 1}` },
                el('img', { src: u, loading: 'lazy', alt: `Delivery photo ${i + 1} for ${label || 'parcel'}` }))));
    }

    function shopCell(r) {
        return el('span', { class: 'shopcell' },
            el('a', {
                class: 'shoplink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/pudo-points/${encodeURIComponent(r.shopId)}`,
                text: r.store || r.shopId
            }),
            el('a', {
                class: 'iconlink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/pudo-waiting/${encodeURIComponent(r.shopId)}`,
                title: 'Open waiting parcels in Pulse', text: '📦'
            }),
            el('button', {
                class: 'icon', title: 'Load this shop\'s parcels into the dashboard',
                onclick: () => loadParcelsFor([shopById(r.shopId)], true)
            }, '🔍'),
            el('button', {
                class: 'icon', title: 'Load this shop\'s most recent pickup from its Pulse page',
                onclick: () => loadDetailsFor([shopById(r.shopId)])
            }, '⏱'));
    }

    function routeCell(r) {
        const route = r.route;
        if (route && !isStaleRoute(route)) return el('span', { class: 'route', text: route });
        return el('span', null,
            el('span', { class: 'offroute', text: 'Not on route' }),
            el('span', { class: 'prev', text: route ? 'last: ' + route : 'no previous route' }));
    }

    function ticketCell(t) {
        if (!t) return '';
        return el('span', null,
            el('span', { class: 'pill ' + lc(t.type), text: t.type || 'ticket' }), ' ', t.id || '',
            t.status ? el('span', { class: 'prev', text: t.status }) : null);
    }

    function cell(r, key, col, v) {
        if (col.type === 'shop') return shopCell(r);
        if (col.type === 'route') return routeCell(r);
        if (col.type === 'ticket') return ticketCell(r.ticket);
        if (col.type === 'routelink') {
            return el('a', {
                class: 'shoplink', target: '_blank', rel: 'noopener',
                href: `${ORIGIN}/routes/${encodeURIComponent(v).replace(/%3A/gi, ':')}`,
                title: 'Open this route in Pulse', text: v
            });
        }
        if (col.type === 'bool') return v ? el('span', { class: 'flag', text: '✓' }) : '';
        if (v == null || v === '') return '';
        const photos = photoList(v, key);
        if (photos.length) return photosEl(photos);
        const s = String(v);
        if (URL_RE.test(s)) return el('a', { class: 'shoplink', href: s, target: '_blank', rel: 'noopener', text: 'Open link' });
        return s;
    }

    function cmp(a, b) {
        const ea = a === '' || a == null;
        const eb = b === '' || b == null;
        if (ea || eb) return ea === eb ? 0 : (ea ? -1 : 1);
        if (typeof a === 'boolean' || typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
        const na = Number(a);
        const nb = Number(b);
        if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
        return String(a).localeCompare(String(b), undefined, { numeric: true });
    }

    async function copyText(text, btn) {
        try {
            await state.win.navigator.clipboard.writeText(text);
        } catch (e) {
            const t = el('textarea', null, text);
            state.doc.body.append(t);
            t.select();
            state.doc.execCommand('copy');
            t.remove();
        }
        if (btn) {
            const old = btn.textContent;
            btn.textContent = 'Copied';
            setTimeout(() => { btn.textContent = old; }, 1200);
        }
    }

    function downloadCsv(filename, header, lines) {
        const esc = v => {
            const s = String(v ?? '');
            return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        // the leading \uFEFF tells Excel the file is UTF-8, so names with accents come through
        const csv = '\uFEFF' + [header].concat(lines).map(row => row.map(esc).join(',')).join('\r\n');
        const blob = new state.win.Blob([csv], { type: 'text/csv;charset=utf-8' });
        const url = state.win.URL.createObjectURL(blob);
        const a = el('a', { href: url, download: filename });
        state.doc.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => state.win.URL.revokeObjectURL(url), 5000);
    }

    function segmented(options, current, onPick, label) {
        return el('div', { class: 'seg', role: 'group', 'aria-label': label || null },
            options.map(([k, text]) => el('button', {
                'aria-pressed': String(current === k),
                onclick: () => onPick(k)
            }, text)));
    }

    ////////////////////////////////////////////////////////////
    // TABLE WITH COLUMN PICKER
    ////////////////////////////////////////////////////////////

    function picker(id, cols, vis, defaults) {
        const groups = {};
        Object.entries(cols).forEach(([k, c]) => {
            const g = c.group || 'Dashboard fields';
            (groups[g] || (groups[g] = [])).push(k);
        });
        const set = keys => {
            settings.columns[id] = keys;
            saveSettings();
            state.openPicker = id;
            render();
        };
        const move = (i, d) => {
            const v = vis.slice();
            [v[i], v[i + d]] = [v[i + d], v[i]];
            set(v);
        };

        return el('details', {
            class: 'picker',
            open: state.openPicker === id,
            ontoggle: e => {
                if (e.target.open) state.openPicker = id;
                else if (state.openPicker === id) state.openPicker = null;
            }
        },
            el('summary', { class: 'btn' }, `Columns (${vis.length})`),
            el('div', { class: 'pickerpanel' },
                el('div', { class: 'pickerbtns' },
                    el('button', { class: 'btn sm', onclick: () => set(defaults.slice()) }, 'Defaults'),
                    el('button', { class: 'btn sm', onclick: () => set(Object.keys(cols)) }, 'Show all'),
                    el('button', { class: 'btn sm', onclick: () => set(vis.slice(0, 1)) }, 'Clear'),
                    el('div', { class: 'spacer' }),
                    el('button', { class: 'btn sm', onclick: () => { state.openPicker = null; render(); } }, 'Close')),
                el('div', { class: 'pickercols' },
                    el('div', null,
                        el('h4', { text: 'Shown, in order' }),
                        vis.map((k, i) => el('div', { class: 'pickrow' },
                            el('span', { text: cols[k].label }),
                            el('button', { class: 'icon', title: 'Move left', disabled: i === 0, onclick: () => move(i, -1) }, '▲'),
                            el('button', { class: 'icon', title: 'Move right', disabled: i === vis.length - 1, onclick: () => move(i, 1) }, '▼'),
                            el('button', { class: 'icon', title: 'Hide', disabled: vis.length === 1, onclick: () => set(vis.filter(x => x !== k)) }, '✕')))),
                    el('div', null,
                        Object.entries(groups).map(([g, keys]) => [
                            el('h4', { text: g }),
                            keys.map(k => el('label', { class: 'pickcheck' },
                                el('input', {
                                    type: 'checkbox',
                                    checked: vis.includes(k),
                                    onchange: e => set(e.target.checked
                                        ? vis.concat(k)
                                        : (vis.length > 1 ? vis.filter(x => x !== k) : vis))
                                }),
                                cols[k].label))
                        ])))));
    }

    function dataTable(id, rows, cols, defaults, opts = {}) {
        let vis = (settings.columns[id] || defaults).filter(k => cols[k]);
        if (!vis.length) vis = defaults.filter(k => cols[k]);
        const val = (r, k) => (cols[k].get ? cols[k].get(r) : r[k]);
        const sv = (r, k) => (cols[k].sortVal ? cols[k].sortVal(r) : val(r, k));

        const q = lc(state.q).trim();
        const searchKeys = [...new Set(vis.concat(['shopId', 'store']))].filter(k => cols[k]);
        let shown = q ? rows.filter(r => searchKeys.some(k => lc(val(r, k)).includes(q))) : rows.slice();

        const so = state.sort[id] || opts.defaultSort;
        if (so && cols[so.key]) shown.sort((a, b) => cmp(sv(a, so.key), sv(b, so.key)) * so.dir);

        const limit = state.limit[id] || 500;
        const page = shown.slice(0, limit);

        const sortBy = k => {
            const cur = state.sort[id] || opts.defaultSort;
            state.sort[id] = cur && cur.key === k
                ? { key: k, dir: -cur.dir }
                : { key: k, dir: cols[k].type === 'num' ? -1 : 1 };
            render();
        };

        const plain = (r, k) => {
            const t = cols[k].type;
            const v = t === 'route' ? r.route : t === 'shop' ? r.store : t === 'ticket' ? r.dqaTicket : val(r, k);
            return v === true ? 'Yes' : v === false ? '' : String(v ?? '').replace(/[\t\n\r]+/g, ' ');
        };

        // exports always lead with Shop ID when the table has one, even if it's hidden on screen
        const exportKeys = cols.shopId && !vis.includes('shopId') ? ['shopId'].concat(vis) : vis;

        const tsv = () => [exportKeys.map(k => cols[k].label)]
            .concat(shown.map(r => exportKeys.map(k => plain(r, k))))
            .map(line => line.join('\t')).join('\n');

        const copyBtn = el('button', { class: 'btn', title: 'Copy the rows that match your filters (tab separated)' }, 'Copy rows');
        copyBtn.addEventListener('click', () => copyText(tsv(), copyBtn));

        const csvBtn = el('button', { class: 'btn', title: 'Download the rows that match your filters, with the columns shown' }, 'Export CSV');
        csvBtn.addEventListener('click', () => downloadCsv(
            `${opts.exportName || id}_${state.sc === 'ALL' ? 'all' : state.sc}_${localDateKey(new Date())}.csv`,
            exportKeys.map(k => cols[k].label),
            shown.map(r => exportKeys.map(k => plain(r, k)))));

        return el('div', null,
            el('div', { class: 'toolbar' },
                el('span', {
                    class: 'sub',
                    text: shown.length === rows.length
                        ? plural(rows.length, 'row')
                        : `${shown.length} of ${plural(rows.length, 'row')} match your search`
                }),
                el('div', { class: 'spacer' }),
                picker(id, cols, vis, defaults),
                copyBtn,
                csvBtn),
            shown.length
                ? el('div', { class: 'tablewrap' },
                    el('table', null,
                        el('thead', null, el('tr', null, vis.map(k => el('th', {
                            class: cols[k].type === 'num' ? 'num' : null,
                            title: 'Click to sort',
                            onclick: () => sortBy(k)
                        }, cols[k].label, so && so.key === k
                            ? el('span', { class: 'sortmark', text: so.dir > 0 ? ' ▲' : ' ▼' })
                            : el('span', { class: 'sorthint', text: ' ⇅' }))))),
                        el('tbody', null, page.map(r => el('tr', {
                            class: opts.rowClass ? opts.rowClass(r) : null,
                            onclick: opts.onRowClick ? () => opts.onRowClick(r) : null,
                            style: opts.onRowClick ? 'cursor:pointer' : null
                        }, vis.map(k => el('td', { class: cols[k].type === 'num' ? 'num' : null },
                            cell(r, k, cols[k], val(r, k)))))))))
                : el('div', { class: 'tablewrap' }, el('div', { class: 'empty', text: opts.empty || 'Nothing here for this filter.' })),
            shown.length > limit
                ? el('button', {
                    class: 'btn more',
                    onclick: () => { state.limit[id] = limit + 1000; render(); }
                }, `Show ${Math.min(1000, shown.length - limit)} more (${shown.length - limit} hidden)`)
                : null);
    }

    const shopRowClass = r => [
        r.critical ? 'crit' : (r.priority ? 'pri' : ''),
        r.ticket ? 'ticket' : ''
    ].filter(Boolean).join(' ') || null;

    const byRiskDesc = { key: 'atRisk', dir: -1 };

    ////////////////////////////////////////////////////////////
    // VIEWS
    ////////////////////////////////////////////////////////////

    // The tab row: Today first, then everything else in one line.
    // Tickets, Top 50 carry-over and Regional data open from the big buttons at the top.
    const MAIN_TABS = [
        ['today', 'Today'], ['stores', 'Stores'], ['dsp', 'DSPs'], ['routes', 'Routes'], ['hours', 'Deliveries'],
        ['explore', 'Store explorer'], ['rollups', 'Rollups'], ['parcels', 'Parcels'], ['ghosts', 'Ghosts'],
        ['outside', 'Left outside'], ['message', 'DSP message'], ['trend', 'Trend']
    ];
    const BUTTON_TABS = [['tickets', 'Tickets'], ['carry', 'Top 50 carry-over'], ['region', 'Regional data'], ['top50', 'Top 50 detail'], ['escalations', 'Escalations']];
    function rowTabs() {
        const t = MAIN_TABS.slice();
        if (state.dqa && (state.dqa.watchlist || []).length) t.push(['watch', 'Watchlist']);
        return t;
    }
    function moreTabs() { return BUTTON_TABS; }
    function tabsList() { return rowTabs().concat(BUTTON_TABS); }

    function panel(title, small, ...body) {
        return el('section', { class: 'panel' },
            el('h2', null, title, small ? el('small', { text: small }) : null),
            body);
    }

    function goTo(tab, storeView) {
        return () => {
            if (state.tab !== tab) setSearch('');
            state.tab = tab;
            if (storeView) state.storeView = storeView;
            state.openPicker = null;
            render();
            state.win.scrollTo({ top: 0 });
        };
    }

    function buildAlerts(rows) {
        const alerts = [];

        const open = scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status));
        const overdue = open.filter(t => t.clockLeft < 0);
        if (overdue.length) {
            alerts.push({
                level: 'high',
                title: `${plural(overdue.length, 'ticket')} past the ${TICKET_HOURS}-hour response target`,
                detail: overdue.sort((a, b) => a.clockLeft - b.clockLeft).slice(0, 3)
                    .map(t => `${t.ticket} ${t.store} (${t.shopId}, ${t.type})`).join('; '),
                go: () => { state.ticketView = 'needs'; goTo('tickets')(); }
            });
        }
        const dueSoon = open.filter(t => t.clockLeft >= 0 && t.clockLeft <= 3);
        if (dueSoon.length) {
            alerts.push({
                level: 'high',
                title: `${plural(dueSoon.length, 'ticket')} due for a response within 3 hours`,
                detail: dueSoon.sort((a, b) => a.clockLeft - b.clockLeft).slice(0, 3)
                    .map(t => `${t.ticket} ${t.store} (${t.shopId}, ${t.clock})`).join('; '),
                go: () => { state.ticketView = 'needs'; goTo('tickets')(); }
            });
        }
        const notComing = rows.filter(r => (r.unrouted || r.priority) &&
            shopTickets(r.shopId).some(t => /driver_not_coming/i.test(t.type)));
        if (notComing.length) {
            alerts.push({
                level: 'high',
                title: `${plural(notComing.length, 'shop')} with a driver-not-coming ticket that are unrouted or at risk`,
                detail: notComing.sort((a, b) => b.atRisk - a.atRisk).slice(0, 3)
                    .map(r => `${r.store} (${r.shopId}, ${r.waiting} waiting${r.unrouted ? ', unrouted' : ''})`).join('; '),
                go: () => { state.ticketView = 'notcoming'; goTo('tickets')(); }
            });
        }

        const driverless = scRoutes().filter(x => x.noDriver && !/complet|done|cancel/i.test(x.status));
        if (driverless.length) {
            alerts.push({
                level: 'high',
                title: `${plural(driverless.length, 'route')} today with no driver assigned`,
                detail: driverless.slice().sort((a, b) => (b.parcels || 0) - (a.parcels || 0)).slice(0, 3)
                    .map(x => `${x.route} (${x.dsp || 'no DSP'}, ${x.parcels ?? '?'} parcels, ${x.shops ?? '?'} shops)`).join('; '),
                go: () => { state.routeView = 'nodriver'; goTo('routes')(); }
            });
        }

        const ghosts = Object.keys(state.parcels).length ? ghostInfo().rows : [];
        if (ghosts.length) {
            const shops = new Set(ghosts.map(g => g.shopId)).size;
            alerts.push({
                level: 'medium',
                title: `${plural(ghosts.length, 'ghost parcel')} (${settings.ghostDays}+ weekdays without a status change) at ${plural(shops, 'shop')}`,
                detail: 'Oldest: ' + ghosts.slice().sort((a, b) => b.ghostDays - a.ghostDays).slice(0, 3)
                    .map(g => `${g.store} (${g.shopId}, ${g.ghostDays} wd)`).join('; '),
                go: goTo('ghosts')
            });
        }

        const crit = rows.filter(r => r.critical).sort((a, b) => b.atRisk - a.atRisk);
        if (crit.length) {
            alerts.push({
                level: 'high',
                title: `${plural(crit.length, 'critical stop')} with no route today`,
                detail: 'Most at risk: ' + crit.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.atRisk} at risk)`).join('; '),
                go: goTo('explore', 'critical')
            });
        }
        const unassigned = rows.filter(r => r.priority && !r.dsp);
        if (unassigned.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(unassigned.length, 'priority stop')} with no DSP assigned`,
                detail: unassigned.slice(0, 3).map(r => `${r.store} (${r.shopId})`).join('; '),
                go: goTo('explore', 'priority')
            });
        }
        const old = rows.filter(r => r.unrouted && r.routeAgeDays != null && r.routeAgeDays >= 3);
        if (old.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(old.length, 'unrouted shop')} last routed 3+ days ago`,
                detail: 'Oldest: ' + old.sort((a, b) => b.routeAgeDays - a.routeAgeDays).slice(0, 3)
                    .map(r => `${r.store} (${r.shopId}, ${r.routeAge})`).join('; '),
                go: goTo('explore', 'unrouted')
            });
        }
        const never = rows.filter(r => r.unrouted && !r.route);
        if (never.length) {
            alerts.push({
                level: 'medium',
                title: `${plural(never.length, 'shop')} with waiting parcels and no route on file`,
                detail: never.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.waiting} waiting)`).join('; '),
                go: goTo('explore', 'unrouted')
            });
        }
        const ticketed = rows.filter(r => r.ticket && r.waiting > 0);
        if (ticketed.length) {
            alerts.push({
                level: 'low',
                title: `${plural(ticketed.length, 'shop')} with an open ticket still holding parcels`,
                detail: ticketed.slice(0, 3).map(r => `${r.store} (${r.shopId}, ${r.ticket.type || 'ticket'})`).join('; '),
                go: goTo('explore', 'all')
            });
        }
        if (state.dqa) {
            (state.dqa.alerts || [])
                .filter(a => state.sc === 'ALL' || !a.service_centre || a.service_centre === state.sc)
                .forEach(a => alerts.push({
                    level: a.level || 'low',
                    title: (a.title || 'Alert') + ' (DQA)',
                    detail: [a.detail, a.store_id && 'Store ' + a.store_id, a.route && 'Route ' + a.route,
                        a.escalate_via && 'Escalate via ' + a.escalate_via].filter(Boolean).join('. ')
                }));
        }
        const order = { high: 0, medium: 1, low: 2 };
        return alerts.sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3));
    }

    function viewToday() {
        const rows = filteredShops();
        const sum = k => rows.reduce((t, r) => t + r[k], 0);
        const alerts = buildAlerts(rows);
        const loadedParcels = Object.keys(state.parcels).filter(id => parcelCount(id) !== '').length;

        const count = (value, label, cls, go) => el('button', { class: 'count' + (cls ? ' ' + cls : ''), onclick: go },
            el('b', { text: value }), el('span', { text: label }));

        const thresholdIn = el('input', { type: 'number', min: '1', value: String(settings.threshold), style: 'width:80px' });
        thresholdIn.addEventListener('change', () => {
            settings.threshold = Math.max(1, num(thresholdIn.value) || 5);
            saveSettings();
            deriveShops();
            render();
        });
        const delayIn = el('input', { type: 'number', min: '300', step: '100', value: String(settings.delayMs), style: 'width:90px' });
        delayIn.addEventListener('change', () => {
            settings.delayMs = Math.max(300, num(delayIn.value) || 800);
            saveSettings();
        });
        const allShopsIn = el('input', { type: 'checkbox', checked: !!settings.loadAllShops });
        allShopsIn.addEventListener('change', () => {
            settings.loadAllShops = allShopsIn.checked;
            saveSettings();
        });

        return el('div', null,
            el('div', { class: 'grid2' },
                panel('Needs attention', plural(alerts.length, 'alert'),
                    alerts.length
                        ? alerts.map(a => el('div', {
                            class: 'alert ' + a.level + (a.go ? ' link' : ''),
                            onclick: a.go || null
                        },
                            el('div', { class: 'bar' }),
                            el('div', null,
                                el('div', { class: 't', text: a.title }),
                                a.detail ? el('div', { class: 'd', text: a.detail }) : null)))
                        : el('div', { class: 'empty', text: 'Nothing needs attention right now.' })),
                panel('Today at a glance', state.sc === 'ALL' ? 'All service centers' : state.sc,
                    el('div', { class: 'counts' },
                        count(sum('waiting'), 'Parcels waiting', '', goTo('explore', 'all')),
                        count(sum('breached'), 'Breaching', 'breach', goTo('explore', 'priority')),
                        count(sum('warning'), 'About to breach', 'warn', goTo('explore', 'priority')),
                        count(rows.filter(r => r.critical).length, 'Critical stops', 'breach', goTo('explore', 'critical')),
                        count(rows.filter(r => r.priority).length, 'Priority stops', 'warn', goTo('explore', 'priority')),
                        count(rows.filter(r => r.unrouted).length, 'Unrouted stops', '', goTo('explore', 'unrouted')),
                        state.tickets
                            ? count(scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status)).length,
                                'Tickets needing a response', 'breach', () => { state.ticketView = 'needs'; goTo('tickets')(); })
                            : null,
                        state.tickets
                            ? count(scTickets().filter(t => !/resolved|closed/i.test(t.status)).length,
                                'Open tickets', '', () => { state.ticketView = 'open'; goTo('tickets')(); })
                            : null,
                        state.routes && !state.routes.error
                            ? count(scRoutes().filter(x => x.noDriver).length, 'Routes with no driver', 'warn',
                                () => { state.routeView = 'nodriver'; goTo('routes')(); })
                            : null,
                        state.dqa ? count(rows.filter(r => r.dqaChurning).length, 'Churning stores', 'warn', goTo('explore', 'churning')) : null,
                        state.dqa ? count(rows.filter(r => r.dqaNew).length, 'New PUDO stores', 'new', goTo('explore', 'new')) : null,
                        count(loadedParcels, 'Shops with parcels loaded', '', goTo('parcels')),
                        loadedParcels ? count(ghostInfo().rows.length, 'Ghost parcels (scanned shops)', 'warn', goTo('ghosts')) : null,
                        count(outsideScRows().length, 'Left outside', '', goTo('outside'))))),
            el('div', { class: 'grid2', style: 'margin-top:16px' },
                panel('Settings', 'remembered in this browser',
                    el('div', { class: 'toolbar' },
                        el('label', null, 'Priority when at-risk parcels are at least ', thresholdIn)),
                    el('div', { class: 'toolbar' },
                        el('label', null, 'Wait between Pulse page loads (ms) ', delayIn)),
                    el('div', { class: 'toolbar' },
                        el('label', null, allShopsIn, ' Refresh loads every shop, not just the first 100 (opens a small Pulse window while it reads)'))),
                panel('Data loaded', null,
                    el('div', { class: 'sub' },
                        `Shops: ${state.shops.length}, as of ${state.loadedAt ? fmtTime(state.loadedAt) : 'n/a'}.`, el('br'),
                        `Parcels: loaded for ${plural(loadedParcels, 'shop')}.`, el('br'),
                        `Last-pickup details: loaded for ${plural(Object.keys(state.details).filter(id => detailOf(id)).length, 'shop')}.`, el('br'),
                        `Tickets: ${state.ticketsLoading ? 'loading…' : state.tickets ? (state.tickets.error ? 'failed (' + state.tickets.error + ')' : plural(state.tickets.rows.length, 'ticket') + ' at ' + fmtTime(state.tickets.at)) : 'not loaded'}.`, el('br'),
                        `Left outside: ${state.outside ? (state.outside.error ? 'failed (' + state.outside.error + ')' : 'loaded at ' + fmtTime(state.outside.at)) : 'not loaded'}.`, el('br'),
                        `DQA file: ${state.dqa ? state.dqaName + ' (' + (state.dqa.date || 'no date') + ')' : 'none'}.`, el('br'),
                        'Keep the Pulse tab open: this dashboard loads its data through it.'))));
    }

    function storeViews() {
        const rows = filteredShops();
        const views = {
            critical: {
                label: 'Critical',
                desc: 'Stops that have both at-risk (breaching or about to breach) volume and are unrouted for today.',
                rows: rows.filter(r => r.critical),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp', 'route', 'routeAge', 'lastPickup', 'openTickets'],
                tableId: 'critical'
            },
            priority: {
                label: 'Priority',
                desc: `All stops with ${settings.threshold} or more at-risk (breaching and/or about to breach) parcels. These are what are included in the DSP message.`,
                rows: rows.filter(r => r.priority),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp'],
                tableId: 'priority'
            },
            unrouted: {
                label: 'Unrouted',
                desc: 'Any shop that currently has waiting parcels, but is not assigned to a route that is running today.',
                rows: rows.filter(r => r.unrouted),
                defaults: ['store', 'shopId', 'atRisk', 'waiting', 'dsp', 'lastRoute', 'lastPickup', 'sincePickup', 'failedVisits', 'openTickets', 'routeAge'],
                tableId: 'unrouted'
            },
            all: {
                label: 'All shops',
                desc: 'Every shop Pulse shows you. Use Columns to add any field Pulse sends for a shop.',
                rows,
                defaults: ['store', 'shopId', 'sc', 'city', 'waiting', 'breached', 'warning'],
                tableId: 'allshops'
            }
        };
        if (state.dqa) {
            views.churning = {
                label: 'Churning',
                desc: 'Stores the DQA file lists as churning (being removed from routes).',
                rows: rows.filter(r => r.dqaChurning),
                defaults: ['store', 'shopId', 'sc', 'waiting', 'route', 'dqaTicket'],
                tableId: 'churning'
            };
            views.new = {
                label: 'New stores',
                desc: 'Stores the DQA file lists as newly added to the PUDO network.',
                rows: rows.filter(r => r.dqaNew),
                defaults: ['store', 'shopId', 'sc', 'waiting', 'route'],
                tableId: 'newstores'
            };
        }
        return views;
    }

    function viewStores() {
        const views = storeViews();
        if (!views[state.storeView]) state.storeView = 'critical';
        const v = views[state.storeView];
        const job = state.job && state.job.kind === 'details' ? state.job : null;
        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, x]) => [k, `${x.label} (${x.rows.length})`]),
                    state.storeView, k => { state.storeView = k; state.openPicker = null; render(); }, 'Store list'),
                el('div', { class: 'spacer' }),
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel loading')
                    : el('button', {
                        class: 'btn',
                        disabled: !v.rows.length || !!state.job,
                        title: 'Reads each shop\'s Pulse page for its most recent pickup, visits, failed visits and opening hours',
                        onclick: () => loadDetailsFor(v.rows)
                    }, `Load last pickups for these ${plural(v.rows.length, 'shop')} (${etaText(v.rows.length)})`)),
            jobProgress('details'),
            el('p', { class: 'sub', text: v.desc }),
            dataTable(v.tableId, v.rows, shopCols(), v.defaults, {
                rowClass: shopRowClass,
                defaultSort: state.storeView === 'all' ? null : byRiskDesc
            }));
    }

    function viewTickets() {
        const all = regionWide() ? ((state.tickets && state.tickets.rows) || []) : scTickets();
        const isOpen = t => !/resolved|closed/i.test(t.status);
        const views = {
            needs: ['Needs response', all.filter(t => isOpen(t) && !t.responded)],
            open: ['All open', all.filter(isOpen)],
            withsc: ['With service center', all.filter(t => isOpen(t) && /service cent/i.test(t.with))],
            notcoming: ['Driver not coming', all.filter(t => isOpen(t) && /driver_not_coming/i.test(t.type))],
            unassigned: ['Unassigned', all.filter(t => isOpen(t) && /^unassigned$|^$/i.test(t.assignee))]
        };
        if (!views[state.ticketView]) state.ticketView = 'open';
        const rows = views[state.ticketView][1];

        const cols = withDynamic({
            clock: { label: `Response (${TICKET_HOURS}h)`, sortVal: t => t.clockLeft },
            ticket: { label: 'Ticket' },
            store: { label: 'Shop', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'Centre' },
            type: { label: 'Type' },
            raised: { label: 'Raised', sortVal: t => t.raisedTs },
            ageHours: { label: 'Age (hrs)', type: 'num' },
            status: { label: 'Status' },
            with: { label: 'With' },
            assignee: { label: 'Assignee' },
            sla: { label: 'Pulse SLA' },
            activity: { label: 'Last activity', sortVal: t => t.activityTs },
            shopWaiting: { label: 'Shop waiting', type: 'num', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.waiting : ''; } },
            shopAtRisk: { label: 'Shop at risk', type: 'num', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.atRisk : ''; } },
            shopUnrouted: { label: 'Shop unrouted', type: 'bool', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.unrouted : false; } },
            shopDsp: { label: 'Shop DSP', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? s.dsp : ''; } },
            shopLastPickup: { label: 'Shop last pickup', group: 'Shop now', get: t => { const s = shopById(t.shopId); return s ? lastPickupDisplay(s) : ''; }, sortVal: t => { const s = shopById(t.shopId); return s ? lastPickupTs(s) : null; } }
        }, rows, 't.', 'All Pulse ticket fields');
        const defaults = ['clock', 'ticket', 'store', 'shopId', 'sc', 'type', 'raised', 'with', 'assignee', 'shopWaiting', 'shopUnrouted'];

        const t = state.tickets;
        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, [l, r]]) => [k, `${l} (${r.length})`]),
                    state.ticketView, k => { state.ticketView = k; render(); }, 'Ticket list'),
                el('div', { class: 'spacer' }),
                el('button', { class: 'btn', disabled: state.ticketsLoading, onclick: loadTickets },
                    state.ticketsLoading ? 'Loading…' : 'Reload tickets')),
            el('p', {
                class: 'sub',
                text: `The response clock counts ${TICKET_HOURS} clock hours from when the ticket was raised; tickets Pulse marks as Responded drop off it. ` +
                    (t && t.at ? `Loaded ${fmtTime(t.at)}.` : '')
            }),
            t && t.error ? el('div', { class: 'banner', text: 'Tickets: ' + t.error }) : null,
            !t
                ? el('div', { class: 'panel empty', text: state.ticketsLoading ? 'Loading tickets from Pulse…' : 'Tickets not loaded yet.' })
                : dataTable('tickets', rows, cols, defaults, {
                    defaultSort: { key: 'clock', dir: 1 },
                    rowClass: x => (x.responded ? null : x.clockLeft < 0 ? 'crit' : x.clockLeft <= 3 ? 'pri' : null),
                    empty: 'No tickets in this view.'
                }));
    }

    function viewRoutes() {
        const all = scRoutes();
        const views = {
            nodriver: ['No driver', all.filter(r => r.noDriver)],
            all: ['All routes', all]
        };
        if (!views[state.routeView]) state.routeView = 'nodriver';
        const rows = views[state.routeView][1];

        const cols = withDynamic({
            route: { label: 'Route', type: 'routelink' },
            dsp: { label: 'DSP' },
            sc: { label: 'SC' },
            parcels: { label: 'Parcels', type: 'num' },
            shops: { label: 'Shops', type: 'num' },
            status: { label: 'Status' },
            collected: { label: 'Parcels collected', type: 'num' },
            shopsDone: { label: 'Shops collected', type: 'num' },
            driver: { label: 'Driver' }
        }, rows, 'r.', 'All Pulse route fields');
        const defaults = ['route', 'dsp', 'sc', 'parcels', 'shops', 'status'];

        const r = state.routes;
        const withKey = r && r.rows.find(x => x.driverKey);
        const driverNote = r && r.rows.length
            ? (withKey
                ? `Driver read from "${withKey.driverKey}".`
                : 'No driver field was found in the route data, so every route shows as having no driver. Check All routes against Pulse.')
            : '';

        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(views).map(([k, [l, x]]) => [k, `${l} (${x.length})`]),
                    state.routeView, k => { state.routeView = k; render(); }, 'Route list'),
                el('div', { class: 'spacer' }),
                settings.routesApi
                    ? el('button', { class: 'btn', disabled: state.routesLoading, onclick: () => loadRoutes() },
                        state.routesLoading ? 'Loading…' : 'Reload routes')
                    : null,
                el('button', {
                    class: settings.routesApi ? 'btn' : 'btn primary',
                    disabled: state.routesLoading,
                    title: 'Opens the Pulse Routes page in a small window for a few seconds, reads it, then closes it',
                    onclick: readRoutesNow
                }, state.routesLoading ? 'Reading…' : 'Read routes')),
            el('p', {
                class: 'sub',
                text: 'Today\'s routes from the Pulse Routes page. No driver lists every route without a driver name attached. ' +
                    (r && r.at ? `Loaded ${fmtTime(r.at)} from the ${r.source || 'Routes page'}. ` : '') + driverNote +
                    (settings.routesApi ? ' Routes now load automatically through the data link the dashboard found.' : '')
            }),
            r && r.error ? el('div', { class: 'banner', text: 'Routes: ' + r.error }) : null,
            !r
                ? el('div', {
                    class: 'panel empty',
                    text: state.routesLoading
                        ? 'Reading routes from Pulse…'
                        : 'Click Read routes. A small Pulse window opens on the Routes page for a few seconds, then closes on its own.'
                })
                : dataTable(state.routeView === 'all' ? 'routesall' : 'routesnodriver', rows, cols, defaults, {
                    defaultSort: { key: 'parcels', dir: -1 },
                    exportName: state.routeView === 'all' ? 'routes' : 'routes_no_driver',
                    empty: state.routeView === 'all' ? 'No routes for this filter.' : 'Every route in this filter has a driver.'
                }));
    }

    const ROLLUPS = {
        sc: ['Service center', r => r.sc],
        dsp: ['DSP', r => r.dsp || 'CURRENTLY UNASSIGNED'],
        route: ['Route', r => r.route || 'No route'],
        city: ['City', r => r.city || 'Unknown'],
        routeStatus: ['Route status', r => r.routeStatus || 'None']
    };

    function viewRollups() {
        const [label, keyOf] = ROLLUPS[state.rollupBy];
        const groups = new Map();
        filteredShops().forEach(r => {
            const k = keyOf(r);
            if (!groups.has(k)) {
                groups.set(k, {
                    group: k, shops: 0, waiting: 0, breached: 0, warning: 0, atRisk: 0,
                    priority: 0, unrouted: 0, critical: 0, dspSet: new Set(), routeSet: new Set(), parcels: 0
                });
            }
            const g = groups.get(k);
            g.shops++;
            g.waiting += r.waiting;
            g.breached += r.breached;
            g.warning += r.warning;
            g.atRisk += r.atRisk;
            g.priority += r.priority ? 1 : 0;
            g.unrouted += r.unrouted ? 1 : 0;
            g.critical += r.critical ? 1 : 0;
            if (r.dsp) g.dspSet.add(r.dsp);
            if (r.route) g.routeSet.add(r.route);
            g.parcels += num(parcelCount(r.shopId));
        });
        const rows = [...groups.values()].map(g => Object.assign(g, { dsps: g.dspSet.size, routes: g.routeSet.size }));

        const cols = {
            group: { label },
            shops: { label: 'Shops', type: 'num' },
            waiting: { label: 'Waiting', type: 'num' },
            breached: { label: 'Breaching', type: 'num' },
            warning: { label: 'About to breach', type: 'num' },
            atRisk: { label: 'At risk', type: 'num' },
            priority: { label: 'Priority stops', type: 'num' },
            unrouted: { label: 'Unrouted stops', type: 'num' },
            critical: { label: 'Critical stops', type: 'num' },
            dsps: { label: 'DSPs', type: 'num' },
            routes: { label: 'Routes', type: 'num' },
            parcels: { label: 'Parcels loaded', type: 'num' }
        };
        const defaults = ['group', 'shops', 'waiting', 'atRisk', 'priority', 'unrouted', 'critical'];

        return el('div', null,
            el('div', { class: 'toolbar' },
                segmented(Object.entries(ROLLUPS).map(([k, [l]]) => [k, l]), state.rollupBy,
                    k => { state.rollupBy = k; render(); }, 'Group by')),
            el('p', { class: 'sub', text: 'Totals by group. Click a row to drill into its shops.' }),
            dataTable('rollups', rows, cols, defaults, {
                defaultSort: { key: 'waiting', dir: -1 },
                onRowClick: g => {
                    if (state.rollupBy === 'sc') state.sc = g.group;
                    else setSearch(g.group);
                    goTo('explore', 'all')();
                }
            }));
    }

    function viewParcels() {
        const scopes = {
            critical: 'Critical stops',
            priority: 'Priority stops',
            unrouted: 'Unrouted stops',
            waiting: 'All shops with waiting parcels'
        };
        const scopeShops = parcelScopeShops(state.parcelScope);
        const job = state.job && state.job.kind === 'parcels' ? state.job : null;

        const scopeSel = el('select', { 'aria-label': 'Which shops to load' }, Object.entries(scopes).map(([k, l]) =>
            el('option', { value: k, selected: state.parcelScope === k },
                `${l} (${parcelScopeShops(k).length})`)));
        scopeSel.addEventListener('change', () => { state.parcelScope = scopeSel.value; render(); });

        const eta = etaText(scopeShops.length);

        const rows = parcelRows();
        const cols = withDynamic({
            store: { label: 'Store', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'SC' },
            dsp: { label: 'DSP' },
            route: { label: 'Route', type: 'route' },
            routeAge: { label: 'Route age' }
        }, rows, 'p.', 'Pulse parcel fields');
        const defaults = smartDefaults(cols, ['shopId', 'store', 'sc'], 'p.',
            /track|barcode|status|created|date|breach|warn|age|days|recipient/i, 6);

        const keys = parcelKeysSeen();
        const keySel = el('select', { title: 'Which list on the shop page holds the parcels' },
            el('option', { value: '', selected: !settings.parcelKey }, 'Auto-detect'),
            [...keys.entries()].map(([k, n]) => el('option', { value: k, selected: settings.parcelKey === k }, `${k} (${n} rows)`)));
        keySel.addEventListener('change', () => {
            settings.parcelKey = keySel.value;
            delete settings.columns.parcels;
            saveSettings();
            render();
        });

        const failed = Object.entries(state.parcels).filter(([, c]) => c.error);

        return el('div', null,
            el('p', { class: 'sub', text: 'Parcel-level detail, loaded one shop page at a time so Pulse isn\'t overloaded. Pick which shops to load, or use 🔍 next to any store.' }),
            el('div', { class: 'toolbar' },
                scopeSel,
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel')
                    : el('button', {
                        class: 'btn primary',
                        disabled: !scopeShops.length || !!state.job,
                        onclick: () => loadParcelsFor(scopeShops, false)
                    }, `Load parcels for ${plural(scopeShops.length, 'shop')} (${eta})`),
                el('button', {
                    class: 'btn',
                    disabled: !!state.job || !Object.keys(state.parcels).length,
                    onclick: () => { state.parcels = {}; state.lastJob = null; render(); }
                }, 'Clear loaded parcels'),
                keys.size ? el('label', { class: 'sub' }, 'Parcel list ', keySel) : null),
            jobProgress('parcels'),
            failed.length
                ? el('details', { class: 'sub', style: 'margin-bottom:12px' },
                    el('summary', null, `${plural(failed.length, 'shop')} could not be loaded`),
                    failed.map(([id, c]) => el('div', { text: `${id}: ${c.error}` })))
                : null,
            Object.keys(state.parcels).length && !keys.size && !job
                ? el('div', { class: 'banner', text: 'Shop pages loaded, but no parcel list was found in them. Pulse may load parcels a different way on that page; tell whoever maintains this script.' })
                : null,
            dataTable('parcels', rows, cols, defaults, {
                empty: Object.keys(state.parcels).length
                    ? 'No parcels match this filter.'
                    : 'No parcels loaded yet. Choose a set of shops above and click Load.'
            }));
    }

    function viewGhosts() {
        const info = ghostInfo();
        // Only shops whose oldest waiting parcel is at least "scanDays" old can hold a ghost
        // that old, so only those get scanned. Shops Pulse gave no oldest for are kept in.
        const scanDays = Math.max(0, num(settings.ghostScanDays));
        const waitingShops = parcelScopeShops('waiting');
        const inWindow = days => waitingShops.filter(s => s.oldestWd == null || s.oldestWd >= days);
        const scope = inWindow(scanDays);
        const unknownOldest = scope.filter(s => s.oldestWd == null).length;
        const notLoaded = scope.filter(s => !state.parcels[s.shopId]);
        const loadedCount = scope.length - notLoaded.length;
        const job = state.job && state.job.kind === 'parcels' ? state.job : null;

        // number box and slider stay in step; the count updates while you drag
        const maxDays = Math.max(30, Math.ceil(Math.max(0, ...waitingShops.map(s => s.oldestWd || 0))));
        const scanCount = el('span', { class: 'sub' });
        const showCount = days => {
            const n = inWindow(days).length;
            scanCount.textContent = `${plural(n, 'shop')} of ${waitingShops.length}`;
        };
        showCount(scanDays);
        const scanNum = el('input', { type: 'number', min: '0', max: String(maxDays), value: String(scanDays), style: 'width:70px', 'aria-label': 'Scan shops whose oldest parcel is at least this many weekdays old' });
        const scanRange = el('input', { type: 'range', min: '0', max: String(maxDays), step: '1', value: String(Math.min(scanDays, maxDays)), 'aria-label': 'Scan shops whose oldest parcel is at least this many weekdays old' });
        const setScan = v => {
            settings.ghostScanDays = Math.max(0, Math.round(num(v)));
            saveSettings();
            render();
        };
        scanRange.addEventListener('input', () => { scanNum.value = scanRange.value; showCount(num(scanRange.value)); });
        scanRange.addEventListener('change', () => setScan(scanRange.value));
        scanNum.addEventListener('input', () => { scanRange.value = scanNum.value; showCount(num(scanNum.value)); });
        scanNum.addEventListener('change', () => setScan(scanNum.value));

        const daysIn = el('input', { type: 'number', min: '1', value: String(settings.ghostDays), style: 'width:70px', 'aria-label': 'Weekdays without a status change' });
        daysIn.addEventListener('change', () => {
            settings.ghostDays = Math.max(1, num(daysIn.value) || 10);
            saveSettings();
            render();
        });

        const fieldSel = el('select', { title: 'Which parcel field gives the delay' },
            el('option', { value: '', selected: !settings.ghostField }, 'Auto-detect'),
            parcelFieldKeys(info.all).map(k => el('option', { value: k, selected: settings.ghostField === k }, k.slice(2))));
        fieldSel.addEventListener('change', () => {
            settings.ghostField = fieldSel.value;
            saveSettings();
            render();
        });

        const cols = withDynamic({
            ghostDays: { label: 'Delay (wd)', type: 'num' },
            store: { label: 'Store', type: 'shop' },
            shopId: { label: 'Shop ID' },
            sc: { label: 'SC' },
            dsp: { label: 'DSP' },
            route: { label: 'Route', type: 'route' }
        }, info.rows, 'p.', 'Pulse parcel fields');
        const pk = Object.keys(cols).filter(k => k.startsWith('p.'));
        const first = re => pk.find(k => re.test(k.slice(2)));
        const defaults = [...new Set([
            'ghostDays', 'shopId', 'store', 'sc', 'dsp',
            first(/track|barcode/i),
            first(/(^|\.)status$/i),
            info.src && info.src.kind === 'date' ? info.src.key : null,
            first(/created|received|dropped|arrived/i)
        ].filter(Boolean))];

        return el('div', null,
            el('p', {
                class: 'sub',
                text: `Parcels with no status change in ${settings.ghostDays} or more weekdays. ` +
                    'Ghosts come from parcel pages, so scan the shops first; the scan loads each shop\'s waiting-parcels page gently.'
            }),
            el('div', { class: 'toolbar' },
                el('label', { class: 'sub' }, 'Scan shops whose oldest parcel is at least ', scanNum, ' weekdays'),
                scanRange,
                scanCount),
            scanDays > settings.ghostDays
                ? el('p', { class: 'sub', text: `Heads up: shops whose oldest parcel is ${settings.ghostDays}–${scanDays - 1} weekdays old aren't being scanned, so ghosts in that range won't show.` })
                : null,
            el('div', { class: 'toolbar' },
                job
                    ? el('button', { class: 'btn', onclick: () => { job.cancel = true; } }, 'Cancel scan')
                    : el('button', {
                        class: 'btn primary',
                        disabled: !notLoaded.length || !!state.job,
                        onclick: () => loadParcelsFor(notLoaded, false)
                    }, notLoaded.length
                        ? `Scan ${plural(notLoaded.length, 'shop')} not loaded yet (${etaText(notLoaded.length)})`
                        : 'All shops scanned'),
                el('button', {
                    class: 'btn',
                    disabled: !scope.length || !!state.job,
                    onclick: () => loadParcelsFor(scope, false)
                }, `Rescan these ${plural(scope.length, 'shop')}`),
                el('label', { class: 'sub' }, 'Ghost after ', daysIn, ' weekdays'),
                el('label', { class: 'sub' }, 'Delay from ', fieldSel)),
            jobProgress('parcels'),
            el('p', {
                class: 'sub',
                text: `Parcels loaded for ${loadedCount} of the ${plural(scope.length, 'shop')} in the scan window` +
                    (state.sc === 'ALL' ? '' : ` in ${state.sc}`) +
                    ` (${waitingShops.length - scope.length} skipped: nothing there old enough to be a ghost` +
                    (unknownOldest ? `; ${unknownOldest} included because Pulse didn't give their oldest parcel` : '') + '). ' +
                    (info.src
                        ? `Delay taken from "${info.src.key.slice(2)}"` +
                          (info.src.kind === 'date' ? ' (weekdays counted from that date; holidays not excluded).' : '.')
                        : '')
            }),
            info.all.length && !info.src
                ? el('div', { class: 'banner', text: 'Couldn\'t find a delay or status-date field in the parcel data. Pick the right one under "Delay from".' })
                : null,
            dataTable('ghosts', info.rows, cols, defaults, {
                defaultSort: { key: 'ghostDays', dir: -1 },
                rowClass: r => (r.ghostDays >= settings.ghostDays * 2 ? 'crit' : 'pri'),
                empty: loadedCount
                    ? `No parcels at ${settings.ghostDays}+ weekdays in the shops scanned so far.`
                    : 'No shops scanned yet. Click Scan above.'
            }));
    }

    function outsideGrouped(rows, f) {
        const q = lc(state.q).trim();
        const shown = q ? rows.filter(r => Object.values(r).some(v => lc(v).includes(q))) : rows;
        const byDsp = new Map();
        for (const r of shown) {
            const k = (f.dsp && r[f.dsp]) || 'Unknown DSP';
            if (!byDsp.has(k)) byDsp.set(k, new Map());
            const dm = byDsp.get(k);
            const dk = (f.driver && r[f.driver]) || 'Unknown driver';
            if (!dm.has(dk)) dm.set(dk, []);
            dm.get(dk).push(r);
        }
        const total = m => { let n = 0; for (const v of m.values()) n += v.length; return n; };
        const dsps = [...byDsp.entries()].sort((a, b) => total(b[1]) - total(a[1]));

        if (!dsps.length) return el('div', { class: 'panel empty', text: 'No left-outside parcels for this filter.' });

        return el('div', null,
            el('p', { class: 'sub', text: `${plural(shown.length, 'parcel')} across ${plural(dsps.length, 'DSP')}` }),
            dsps.map(([dsp, drivers], i) => el('details', { class: 'dsp', open: i === 0 || !!q },
                el('summary', null, el('b', { text: dsp }), el('span', { text: `${plural(total(drivers), 'parcel')}, ${plural(drivers.size, 'driver')}` })),
                [...drivers.entries()].sort((a, b) => b[1].length - a[1].length).map(([drv, ps]) => [
                    el('div', { class: 'driverhead', text: `${drv} (${ps.length})` }),
                    ps.map(p => {
                        const photos = f.photos.flatMap(k => photoList(p[k], k));
                        const trk = (f.tracking && p[f.tracking]) || '(no tracking)';
                        return el('div', { class: 'parcel' },
                            el('div', { class: 'meta' },
                                el('div', { class: 'trk', text: trk }),
                                el('div', null,
                                    f.route && p[f.route] ? el('span', { class: 'route', text: p[f.route] }) : null, ' ',
                                    f.sc ? (p[f.sc] || '') : ''),
                                f.desc && p[f.desc] ? el('div', { class: 'desc', text: p[f.desc] }) : null),
                            photos.length ? photosEl(photos, trk) : el('div', { class: 'sub', text: 'No photo' }));
                    })
                ]))));
    }

    function viewOutside() {
        const hasDqa = !!(state.dqa && (state.dqa.left_outside || []).length);
        if (!hasDqa) state.outsideSource = 'live';
        const allRows = outsideRows();
        const cols = withDynamic({}, allRows, 'o.', 'Left outside fields');
        const f = outsideFields(cols);
        const rows = state.sc !== 'ALL' && f.sc ? allRows.filter(r => r[f.sc] === state.sc) : allRows;
        const defaults = smartDefaults(cols, [], 'o.',
            /track|driver|dsp|fleet|route|facility|centre|center|desc|photo|image/i, 8);

        let keySel = null;
        if (state.outsideSource === 'live' && state.outside && state.outside.arrays.length) {
            keySel = el('select', null,
                el('option', { value: '', selected: !settings.outsideKey }, 'Auto-detect'),
                state.outside.arrays.map(a => el('option', { value: a.key, selected: settings.outsideKey === a.key }, `${a.key} (${a.rows.length} rows)`)));
            keySel.addEventListener('change', () => {
                settings.outsideKey = keySel.value;
                delete settings.columns.outside;
                saveSettings();
                render();
            });
        }

        const loaded = state.outsideSource === 'dqa' || !!state.outside;

        return el('div', null,
            el('div', { class: 'toolbar' },
                el('button', { class: 'btn primary', disabled: state.outsideLoading, onclick: loadOutside },
                    state.outsideLoading ? 'Loading…' : (state.outside ? 'Reload from Pulse' : 'Load from Pulse')),
                hasDqa
                    ? segmented([['live', 'Live from Pulse'], ['dqa', 'DQA file']], state.outsideSource,
                        k => { state.outsideSource = k; render(); }, 'Source')
                    : null,
                segmented([['grouped', 'By DSP and driver'], ['table', 'Table']], state.outsideLayout,
                    k => { state.outsideLayout = k; render(); }, 'Layout'),
                keySel ? el('label', { class: 'sub' }, 'List ', keySel) : null),
            state.outside && state.outside.error && state.outsideSource === 'live'
                ? el('div', { class: 'banner', text: 'Could not load left outside: ' + state.outside.error })
                : null,
            !loaded
                ? el('div', { class: 'panel empty', text: 'Not loaded yet. Click Load from Pulse.' })
                : state.outsideLayout === 'grouped'
                    ? outsideGrouped(rows, f)
                    : dataTable('outside', rows, cols, defaults, { empty: 'No left-outside parcels for this filter.' }));
    }

    function viewWatch() {
        const rows = (state.dqa && state.dqa.watchlist || []).map(r => prefixed(r, 'w.'));
        const cols = withDynamic({}, rows, 'w.', 'Watchlist fields');
        const defaults = ['w.list', 'w.name', 'w.store_id', 'w.location', 'w.route', 'w.status', 'w.note'].filter(k => cols[k]);
        return el('div', null,
            el('p', { class: 'sub', text: `From ${state.dqaName}.` }),
            dataTable('watch', rows, cols, defaults.length ? defaults : Object.keys(cols).slice(0, 7)));
    }

    function dspMessage(rows) {
        const groups = {};
        rows.filter(r => r.priority).forEach(s => {
            const k = s.dsp || 'CURRENTLY UNASSIGNED';
            (groups[k] || (groups[k] = [])).push(s);
        });
        const order = Object.keys(groups).sort((a, b) => {
            if (a === 'CURRENTLY UNASSIGNED') return 1;
            if (b === 'CURRENTLY UNASSIGNED') return -1;
            return a.localeCompare(b);
        });
        let msg = 'TODAY\'S PRIORITY PICKUPS\n\n';
        order.forEach(dsp => {
            msg += `${dsp}\n\n`;
            groups[dsp].slice().sort((a, b) => b.waiting - a.waiting).forEach(s => {
                msg += `• ${s.store}\n${s.waiting} waiting\nRoute: ${s.route || 'CURRENTLY UNASSIGNED'}\n\n`;
            });
        });
        msg += '-----------------------\n\n'
            + 'All packages must be cleared from these stops, whether they scan or not.\n\n'
            + 'Only leave parcels addressed to that stop.';
        return msg;
    }

    function viewMessage() {
        const ta = el('textarea', { id: 'teams', 'aria-label': 'DSP message' });
        ta.value = dspMessage(filteredShops());
        const btn = el('button', { class: 'btn primary' }, 'Copy to clipboard');
        btn.addEventListener('click', () => copyText(ta.value, btn));
        return panel('DSP message',
            `Priority stops grouped by DSP${state.sc === 'ALL' ? '' : ', ' + state.sc}. You can edit before copying.`,
            el('div', { class: 'toolbar' }, btn),
            ta);
    }

    function barChart(series, bars, ariaLabel) {
        const W = 860, H = 240, P = { l: 44, r: 12, t: 16, b: 34 };
        const max = Math.max(1, ...series.flatMap(s => bars.map(b => s[b.k])));
        const slot = (W - P.l - P.r) / series.length;
        const bw = Math.min(24, slot / (bars.length + 1));
        const x = i => P.l + (i + 0.5) * slot;
        const y = v => H - P.b - v * (H - P.t - P.b) / max;
        const NS = 'http://www.w3.org/2000/svg';
        const s = (t, a) => { const n = state.doc.createElementNS(NS, t); for (const k in a) n.setAttribute(k, a[k]); return n; };
        const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': ariaLabel });
        for (let g = 0; g <= 4; g++) {
            const v = Math.round(max * g / 4);
            svg.append(s('line', { x1: P.l, x2: W - P.r, y1: y(v), y2: y(v), stroke: 'var(--line)' }));
            const t = s('text', { x: P.l - 6, y: y(v) + 4, 'text-anchor': 'end' });
            t.textContent = v;
            svg.append(t);
        }
        series.forEach((p, i) => {
            bars.forEach((b, j) => {
                const left = x(i) - (bars.length * (bw + 2)) / 2 + j * (bw + 2);
                const rect = s('rect', { x: left, y: y(p[b.k]), width: bw, height: H - P.b - y(p[b.k]), fill: b.color, rx: 2 });
                const title = state.doc.createElementNS(NS, 'title');
                title.textContent = `${p.dt}: ${p[b.k]} ${b.label.toLowerCase()}`;
                rect.append(title);
                svg.append(rect);
            });
            const t = s('text', { x: x(i), y: H - P.b + 16, 'text-anchor': 'middle' });
            t.textContent = p.dt.slice(5);
            svg.append(t);
        });
        return el('div', null, svg,
            el('p', { class: 'sub' }, bars.map(b => [el('span', { style: `color:${b.color};font-weight:600`, text: '■ ' + b.label }), '   '])));
    }

    function viewTrend() {
        const history = readJson(HISTORY_KEY);
        const series = Object.keys(history).sort().map(dt => {
            const snap = history[dt][state.sc] || { waiting: 0, atRisk: 0, critical: 0, unrouted: 0, priority: 0 };
            return Object.assign({ dt }, snap);
        });
        if (series.length < 2) {
            return el('div', { class: 'panel empty', text: 'The trend builds up as you open this dashboard each day (one snapshot per day, kept for 30 days in this browser). Check back after a second day.' });
        }
        const where = state.sc === 'ALL' ? 'All service centers' : state.sc;
        return el('div', null,
            panel('Parcels by day', where + ', latest snapshot each day',
                el('div', { class: 'trend' }, barChart(series, [
                    { k: 'waiting', label: 'Waiting', color: 'var(--route)' },
                    { k: 'atRisk', label: 'At risk', color: 'var(--breach)' }
                ], 'Waiting and at-risk parcels by day'))),
            el('div', { style: 'height:16px' }),
            panel('Stops by day', where,
                el('div', { class: 'trend' }, barChart(series, [
                    { k: 'unrouted', label: 'Unrouted', color: 'var(--warn)' },
                    { k: 'critical', label: 'Critical', color: 'var(--breach)' }
                ], 'Unrouted and critical stops by day'))));
    }

    ////////////////////////////////////////////////////////////
    // RENDER
    ////////////////////////////////////////////////////////////

    function setSearch(v) {
        state.q = v;
        const input = $('search');
        if (input) input.value = v;
    }

    function renderHeader() {
        const scs = scList();
        const parts = [
            `Version ${VERSION}`,
            `As of ${state.loadedAt ? fmtDateTime(state.loadedAt) : '…'}`,
            `Service Center${scs.length === 1 ? '' : 's'}: ${scs.join(' • ') || 'none'}`
        ];
        const n = state.shops.length;
        parts.push(state.shopsLoading
            ? 'Loading all shops…'
            : state.allShops && state.allShops.fromExport
                ? `${n} shops from backlog export (${state.allShops.fromExport})` + (state.allShops.routesAt
                    ? `, routes as of ${fmtDateTime(new Date(state.allShops.routesAt))}` : ', no routes yet')
            : state.allShops
                ? `${n} shops (all loaded` + (state.allShops.fromTable
                    ? `; ${state.allShops.fromTable} read from the table, without route, DSP or SC)` : ')')
                : `${n} shops${n >= 100 ? ' (Pulse sends the first 100: use Get all exports for the rest)' : ''}`);
        if (state.dqa) parts.push(`DQA file: ${state.dqaName}`);
        const clr = $('exportClearBtn');
        if (clr) clr.hidden = !state.backlogExport;
        const allBtn = $('allShopsBtn');
        if (allBtn && !state.grabbing) {
            allBtn.disabled = state.shopsLoading;
            allBtn.textContent = state.shopsLoading ? 'Loading shops…' : 'Get all exports';
        }
        $('sub').textContent = parts.join('. ');
    }

    // the three big buttons beside Get all exports
    function renderQuick() {
        const q = $('quick');
        if (!q) return;
        let carried = null;
        try {
            if (state.shops.length) {
                const lists = top50Lists();
                const hist = readJson(TOP50_KEY);
                carried = 0;
                let any = false;
                Object.entries(lists).forEach(([sc, rows]) => { const c = top50Compare(hist, sc, rows); if (c.prevDay) any = true; carried += c.rows.filter(r => r.repeat).length; });
                if (!any) carried = null;
            }
        } catch (e) { carried = null; }
        const R = regionState.data;
        const items = [
            ['tickets', 'Tickets', escState.data ? `${escOverdueCount()} overdue · ${escState.rows.filter(r => !/^closed/i.test(r.status)).length} open` : 'load the tickets export', escState.data && escOverdueCount() ? 'hot' : ''],
            ['carry', 'Top 50 carry-over', carried == null ? (state.shops.length ? "needs yesterday's list" : 'load the backlog') : `${carried} shops still on it`, carried ? 'hot' : ''],
            ['region', 'Regional data', R ? `${Object.values(R.centres).reduce((t, c) => t + c.failShops, 0)} failed shops · ${Object.values(R.centres).reduce((t, c) => t + c.un.length, 0)} no driver` : 'load the routes board', '']
        ];
        q.replaceChildren(...items.map(([id, label, sub, tone]) => el('button', {
            class: 'qbtn' + (state.tab === id ? ' on' : ''), onclick: goTo(id)
        }, el('b', { text: label }), el('span', { class: tone || null, text: sub }))));
    }

    function renderTabs() {
        const rows = filteredShops();
        const counts = {
            stores: rows.filter(r => r.critical).length,
            tickets: escState.data ? escOverdueCount() : state.tickets ? scTickets().filter(t => !t.responded && !/resolved|closed/i.test(t.status)).length : null,
            escalations: escState.data ? escOverdueCount() : null,
            dsp: dspCount(),
            region: regionState.data ? Object.values(regionState.data.centres).reduce((t, c) => t + c.failShops, 0) || null : null,
            routes: state.routes ? scRoutes().filter(r => r.noDriver).length : null,
            parcels: Object.keys(state.parcels).length ? parcelRows().length : null,
            ghosts: Object.keys(state.parcels).length ? ghostInfo().rows.length : null,
            outside: state.outside || (state.dqa && state.outsideSource === 'dqa') ? outsideScRows().length : null,
            watch: state.dqa ? (state.dqa.watchlist || []).length : null
        };
        counts.stores = rows.filter(r => r.breached > 0).length;
        if (!tabsList().some(([id]) => id === state.tab)) state.tab = 'today';
        $('tabs').replaceChildren(...rowTabs().map(([id, label]) => el('button', {
            class: 'tab',
            role: 'tab',
            'aria-selected': String(state.tab === id),
            onclick: goTo(id)
        }, label, counts[id] != null ? el('span', { class: 'ct', text: counts[id] }) : null)));
    }

    function renderStrip() {
        const tile = (code, rows) => {
            const br = rows.filter(r => r.breached > 0).length;
            const nr = rows.filter(noRouteToday).length;
            return el('button', {
                class: 'sc',
                'aria-pressed': String(state.sc === code),
                onclick: () => { state.sc = code; render(); }
            },
                el('div', { class: 'code', text: code === 'ALL' ? 'All' : code }),
                el('div', { class: 'nums' },
                    el('div', { class: br ? 'hot' : null }, el('b', { text: br }), 'breaching'),
                    el('div', { class: nr ? 'hot' : null }, el('b', { text: nr }), 'no route today')));
        };
        const scs = scList();
        $('strip').classList.toggle('many', scs.length > 6);
        $('strip').replaceChildren(
            tile('ALL', state.shops),
            ...(scs.length > 1 ? scs.map(sc => tile(sc, state.shops.filter(s => s.sc === sc))) : []));
    }

    // these pages cover every centre and have their own centre rows, so the strip is hidden there
    const REGION_WIDE_TABS = ['tickets', 'region', 'dsp', 'carry'];
    const regionWide = () => REGION_WIDE_TABS.includes(state.tab);
    function renderView() {
        const sr = $('searchrow');
        if (sr) sr.hidden = state.tab === 'stores' || (state.tab === 'tickets' && (state.ticketsMode || 'week') === 'week');
        const st = $('strip');
        if (st) st.hidden = regionWide();
        const views = {
            today: viewToday,
            stores: viewMyStores,
            carry: viewCarry,
            explore: viewStores,
            tickets: viewTicketsHome,
            ticketlist: viewTickets,
            escalations: viewEscalations,
            routes: viewRoutes,
            dsp: viewDsp,
            region: viewRegion,
            top50: viewTop50,
            rollups: viewRollups,
            parcels: viewParcels,
            ghosts: viewGhosts,
            hours: viewHours,
            outside: viewOutside,
            watch: viewWatch,
            message: viewMessage,
            trend: viewTrend
        };
        $('view').replaceChildren(views[state.tab]());
    }

    function render() {
        if (!state.doc || !state.win || state.win.closed) return;
        try {
            $('banner').replaceChildren();
            renderHeader();
            renderQuick();
            renderTabs();
            renderStrip();
            renderView();
        } catch (err) {
            showError(err);
        }
    }

    let renderTimer = null;
    function renderSoon() {
        if (renderTimer) return;
        renderTimer = setTimeout(() => { renderTimer = null; render(); }, 300);
    }

    function showError(err) {
        console.error(err);
        if (!state.doc) { alert(err.message); return; }
        const b = $('banner');
        if (b) b.replaceChildren(el('div', { class: 'banner', text: err.message }));
    }

    ////////////////////////////////////////////////////////////
    // DASHBOARD WINDOW (look and feel from the DQA dashboard)
    ////////////////////////////////////////////////////////////

    const CSS = `
:root{
  --bg:#E9EDF1; --panel:#FFFFFF; --ink:#16212B; --muted:#5B6874; --line:#D3DAE1;
  --route:#0E5C68; --route-soft:#DCEEF0;
  --breach:#B8322B; --breach-soft:#F7E1DF;
  --warn:#9A6A12; --warn-soft:#F6EBD3;
  --new:#4E43B5; --new-soft:#E6E3F7;
  --ok:#2E7D4F; --ok-soft:#DDF0E4;
  --head:"Archivo", "Arial Narrow", system-ui, sans-serif;
  --body:"IBM Plex Sans", system-ui, -apple-system, "Segoe UI", sans-serif;
  color-scheme: light;
}
@media (prefers-color-scheme: dark){
  :root{
    --bg:#121A21; --panel:#1A242D; --ink:#E4EAEF; --muted:#9AA8B4; --line:#2D3A45;
    --route:#5CC2CF; --route-soft:#173840;
    --breach:#F07A72; --breach-soft:#3D1E1C;
    --warn:#E3B45A; --warn-soft:#3A2E15;
    --new:#A99FF2; --new-soft:#2A2550;
    --ok:#6BC991; --ok-soft:#173826;
    color-scheme: dark;
  }
}
*{box-sizing:border-box}
html,body{margin:0}
body{background:var(--bg);color:var(--ink);font:15px/1.5 var(--body);font-variant-numeric:tabular-nums}
button,select,input,textarea{font:inherit;color:inherit}
:focus-visible{outline:2px solid var(--route);outline-offset:2px}
.wrap{max-width:1440px;margin:0 auto;padding:20px 20px 60px}

header{display:flex;flex-wrap:wrap;gap:12px 20px;align-items:end;justify-content:space-between;margin-bottom:18px}
h1{font:800 28px/1.1 var(--head);margin:0;letter-spacing:-.01em}
.sub{color:var(--muted);font-size:14px;margin:4px 0 0}
p.sub{margin:0 0 12px}
.controls{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.btn{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 12px;cursor:pointer}
.btn:hover{border-color:var(--route)}
.btn:disabled{opacity:.5;cursor:default}
.btn.primary{background:var(--route);border-color:var(--route);color:#fff}
@media (prefers-color-scheme: dark){.btn.primary{color:#0b1a1d}}
.btn.sm{padding:4px 9px;font-size:13px}
.btn.more{margin-top:10px}
.icon{border:1px solid var(--line);background:var(--panel);border-radius:5px;padding:0 6px;cursor:pointer;font-size:12px;line-height:20px}
.icon:hover{border-color:var(--route)}
.icon:disabled{opacity:.4;cursor:default}
select,input[type=search],input[type=number]{background:var(--panel);border:1px solid var(--line);border-radius:6px;padding:7px 10px}
input[type=range]{accent-color:var(--route);width:180px}
.spacer{flex:1}

/* Service-center strip: the one bold element */
.strip{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:0;background:var(--panel);border:1px solid var(--line);border-radius:10px;overflow:hidden;margin-bottom:18px}
.sc{border:0;border-right:1px solid var(--line);border-bottom:1px solid var(--line);background:transparent;text-align:left;padding:14px 16px 12px;cursor:pointer;position:relative}
.sc:last-child{border-right:0}
.sc .code{font:800 26px/1 var(--head);letter-spacing:.02em}
.sc .nums{display:flex;gap:14px;margin-top:10px;font-size:13px;color:var(--muted)}
.sc .nums b{display:block;font:700 20px/1.1 var(--head);color:var(--ink)}
.sc .nums .warn b{color:var(--warn)}
.sc .nums .hot b{color:var(--breach)}
.sc[aria-pressed=true]{background:var(--route-soft)}
.sc[aria-pressed=true]::after{content:"";position:absolute;left:0;right:0;bottom:0;height:4px;background:var(--route)}

nav.tabs{display:flex;gap:4px;border-bottom:1px solid var(--line);overflow-x:auto}
.tab{border:0;background:none;padding:9px 14px;cursor:pointer;color:var(--muted);border-bottom:3px solid transparent;white-space:nowrap}
.tab[aria-selected=true]{color:var(--ink);border-bottom-color:var(--route);font-weight:600}
.tab .ct{font-size:12px;margin-left:6px;color:var(--muted)}
.searchrow{display:flex;gap:8px;align-items:center;margin:12px 0 16px}
.searchrow input{flex:0 1 380px;min-width:220px}

.grid2{display:grid;grid-template-columns:1.4fr 1fr;gap:16px}
@media (max-width:900px){.grid2{grid-template-columns:1fr}}
.panel{background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:16px}
.panel h2{font:700 17px/1.2 var(--head);margin:0 0 12px}
.panel h2 small{font:400 13px var(--body);color:var(--muted);margin-left:8px}

.alert{display:grid;grid-template-columns:6px 1fr;gap:12px;padding:10px 0;border-top:1px solid var(--line)}
.alert:first-of-type{border-top:0}
.alert.link{cursor:pointer}
.alert.link:hover .t{color:var(--route)}
.alert .bar{border-radius:3px}
.alert.high .bar{background:var(--breach)} .alert.medium .bar{background:var(--warn)} .alert.low .bar{background:var(--muted)}
.alert .t{font-weight:600}
.alert .d{color:var(--muted);font-size:14px}

.counts{display:grid;grid-template-columns:repeat(2,1fr);gap:10px}
.count{border:1px solid var(--line);border-radius:8px;padding:10px 12px;cursor:pointer;background:none;text-align:left}
.count:hover{border-color:var(--route)}
.count b{display:block;font:700 26px/1.1 var(--head)}
.count span{color:var(--muted);font-size:13px}
.count.breach b{color:var(--breach)} .count.warn b{color:var(--warn)} .count.new b{color:var(--new)}

.toolbar{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin-bottom:12px}
.seg{display:inline-flex;flex-wrap:wrap;border:1px solid var(--line);border-radius:6px;overflow:hidden}
.seg button{border:0;background:var(--panel);padding:6px 12px;cursor:pointer;border-right:1px solid var(--line)}
.seg button:last-child{border-right:0}
.seg button[aria-pressed=true]{background:var(--route);color:#fff}
@media (prefers-color-scheme: dark){.seg button[aria-pressed=true]{color:#0b1a1d}}

.tablewrap{overflow:auto;max-height:72vh;background:var(--panel);border:1px solid var(--line);border-radius:10px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid var(--line);vertical-align:top}
th{font-weight:600;color:var(--muted);font-size:13px;position:sticky;top:0;z-index:1;background:var(--panel);white-space:nowrap;cursor:pointer;user-select:none}
th:hover{color:var(--ink)}
th .sorthint{opacity:.35;font-size:11px}
th:hover .sorthint{opacity:.8}
th .sortmark{color:var(--route)}
tbody tr:last-child td{border-bottom:0}
tr.crit td{background:var(--breach-soft)}
tr.pri td{background:var(--warn-soft)}
tr.ticket td:first-child{box-shadow:inset 4px 0 0 var(--breach)}
th.num,td.num{text-align:right}
.shopcell{display:inline-flex;gap:6px;align-items:center;min-width:240px}
.shopcell .shoplink{flex:1}
.shoplink{color:var(--route);font-weight:600;text-decoration:none}
.shoplink:hover{text-decoration:underline}
.iconlink{text-decoration:none;opacity:.75}
.iconlink:hover{opacity:1}
.route{display:inline-block;font-weight:600;color:var(--route);background:var(--route-soft);border-radius:4px;padding:1px 7px;white-space:nowrap}
.offroute{color:var(--warn);font-weight:600}
.prev{display:block;color:var(--muted);font-size:12px}
.flag{color:var(--route);font-weight:700}
.pill{display:inline-block;border-radius:4px;padding:1px 7px;font-size:12px;font-weight:600;background:var(--warn-soft);color:var(--warn)}
.pill.removal,.pill.closure{background:var(--breach);color:#fff}
.empty{padding:28px;text-align:center;color:var(--muted)}

details.dsp{background:var(--panel);border:1px solid var(--line);border-radius:10px;margin-bottom:10px}
details.dsp summary{cursor:pointer;padding:12px 16px;display:flex;gap:12px;align-items:baseline;list-style:none}
details.dsp summary::-webkit-details-marker{display:none}
details.dsp summary::before{content:"▸";color:var(--muted);transition:transform .15s}
details.dsp[open] summary::before{transform:rotate(90deg)}
details.dsp summary b{font:700 16px var(--head)}
details.dsp summary span{color:var(--muted);font-size:13px}
.parcel{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:12px;padding:10px 16px;border-top:1px solid var(--line)}
.parcel .meta{font-size:14px}
.parcel .meta .trk{font-weight:600}
.parcel .meta .desc{color:var(--muted)}
.photos{display:flex;gap:6px;flex-wrap:wrap}
.parcel .photos{justify-content:flex-end}
.photos a{display:block;width:84px;height:84px;border-radius:6px;overflow:hidden;border:1px solid var(--line);background:var(--bg)}
td .photos a{width:56px;height:56px}
.photos img{width:100%;height:100%;object-fit:cover;display:block}
.driverhead{padding:8px 16px;font-weight:600;font-size:14px;background:var(--bg);border-top:1px solid var(--line)}

.trend svg{width:100%;height:auto;display:block}
.trend text{fill:var(--muted);font-size:11px;font-family:var(--body)}

.picker{position:relative}
.picker>summary{list-style:none}
.picker>summary::-webkit-details-marker{display:none}
.pickerpanel{position:absolute;right:0;top:calc(100% + 6px);z-index:50;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:12px;width:min(680px,92vw);max-height:65vh;overflow:auto;box-shadow:0 12px 32px rgba(0,0,0,.18)}
.pickerbtns{display:flex;gap:6px;align-items:center}
.pickercols{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.pickerpanel h4{margin:12px 0 6px;color:var(--muted);font:600 12px var(--body);text-transform:uppercase;letter-spacing:.04em}
.pickrow{display:flex;gap:4px;align-items:center;padding:2px 0}
.pickrow span{flex:1}
.pickcheck{display:flex;gap:6px;align-items:center;padding:2px 0;cursor:pointer;word-break:break-all}

textarea{width:100%;height:360px;background:var(--bg);border:1px solid var(--line);border-radius:8px;padding:10px;font:14px/1.5 var(--body)}
.banner{margin:0 0 12px;padding:10px 14px;border-radius:8px;background:var(--breach-soft);border:1px solid var(--breach)}
.progress{height:6px;background:var(--line);border-radius:3px;overflow:hidden;margin-top:6px;max-width:420px}
.progress div{height:100%;background:var(--route);transition:width .3s}
/* header menu and More tab, like the DSP dashboards */
details.menu{position:relative}
details.menu>summary{list-style:none}
details.menu>summary::-webkit-details-marker{display:none}
.menupanel{position:absolute;left:0;top:calc(100% + 6px);z-index:60;display:flex;flex-direction:column;gap:6px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:10px;min-width:200px;box-shadow:0 8px 24px rgba(0,0,0,.25)}
.menupanel .btn{text-align:left}
nav.tabs{margin:0 0 16px}
header{margin-bottom:10px}
select.moresel{border:0;background:none;color:var(--muted);padding:9px 14px;cursor:pointer;border-bottom:3px solid transparent;border-radius:0;font:inherit}
select.moresel.on{color:var(--ink);border-bottom-color:var(--route);font-weight:600}
.searchrow[hidden]{display:none}
.pill.wait{background:var(--warn-soft);color:var(--warn)}
.strip[hidden]{display:none}
.regiontiles .rtile{gap:3px}
.regiontiles .rtile .nm{color:var(--muted);font-size:12px;margin-top:-2px}
.regiontiles .rtile span strong{color:var(--ink);font-weight:700}
.regiontiles .rtile span strong.badtext{color:var(--breach)}
.regiontiles .rtile span strong.warntext{color:var(--warn)}
.meter{display:flex;width:100%;height:8px;border-radius:4px;overflow:hidden;background:var(--line);margin:6px 0 4px}
.meter i{display:block;height:100%}
.legend{display:flex;flex-wrap:wrap;gap:6px 18px;margin:0 0 10px;font-size:13px;color:var(--muted)}
.legend i{display:inline-block;width:14px;height:8px;border-radius:2px;margin-right:6px;vertical-align:middle}
.quick{display:flex;gap:8px;flex-wrap:wrap;margin-left:6px}
.qbtn{display:flex;flex-direction:column;align-items:flex-start;gap:1px;min-width:190px;padding:8px 14px;background:var(--panel);border:1px solid var(--line);border-radius:8px;cursor:pointer;text-align:left}
.qbtn b{font:700 15px/1.2 var(--head)}
.qbtn span{font-size:12px;color:var(--muted)}
.qbtn span.hot{color:var(--breach);font-weight:600}
.qbtn:hover{border-color:var(--route)}
.qbtn.on{background:var(--route-soft);border-color:var(--route);box-shadow:inset 0 -3px 0 var(--route)}
header .controls{align-items:stretch}
header{align-items:flex-start;flex-direction:column}
iframe.dspframe{width:100%;border:1px solid var(--line);border-radius:10px;background:var(--bg);display:block;min-height:600px}
section.carry{border-left:4px solid var(--warn)}
.linkbtn{border:0;background:none;padding:0;cursor:pointer;color:var(--route);font-weight:600}
.pill.other{background:var(--new-soft);color:var(--new)}
tr.ticket td{background:var(--breach-soft)}
.wrap{max-width:1280px}
/* many service centres: smaller tiles so the numbers stay on one line */
.strip.many{grid-template-columns:repeat(auto-fill,minmax(175px,1fr))}
.strip.many .sc{padding:10px 12px 9px}
.strip.many .sc .code{font-size:20px}
.strip.many .sc .nums{gap:10px;margin-top:6px;font-size:11px}
.strip.many .sc .nums b{font-size:16px}
.sc .nums>div{white-space:nowrap}
/* Top 50 repeats summary */
.reptiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(130px,1fr));gap:8px;margin-bottom:14px}
.reptiles .rtile b{font-size:18px}
tr.reprow td:first-child{box-shadow:inset 4px 0 0 var(--warn)}
tr.divider td{background:var(--bg);color:var(--muted);font-size:12px;font-weight:600;text-transform:uppercase;letter-spacing:.05em;padding:6px 12px}
/* Region tab */
.regiontiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:8px;margin-bottom:12px}
.rtile{background:var(--panel);border:1px solid var(--line);border-radius:8px;padding:10px 12px;text-align:left;cursor:pointer;display:flex;flex-direction:column;gap:2px}
.rtile b{font:800 20px/1.1 var(--head)}
.rtile span{font-size:12px;color:var(--muted)}
.rtile span.badtext{color:var(--breach)}
.rtile:hover{border-color:var(--route)}
.rtile[aria-pressed=true]{background:var(--route-soft);border-color:var(--route)}
.pills{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
.pill.mutedpill{background:var(--bg);color:var(--muted)}
.pill.cov-red{background:var(--breach);color:#fff}
.pill.cov-amb{background:var(--warn-soft);color:var(--warn)}
.pill.cov-grn{background:var(--ok-soft);color:var(--ok)}
.pill.cov-blu{background:var(--new-soft);color:var(--new)}
/* DSPs tab */
.dsph{font:600 13px var(--body);color:var(--muted);text-transform:uppercase;letter-spacing:.05em;margin:16px 0 8px}
.dsph:first-of-type{margin-top:4px}
.warntext{color:var(--warn);font-weight:600}
.badtext{color:var(--breach);font-weight:600}
tr.dsprow{cursor:pointer}
tr.dsprow:hover td{background:var(--route-soft)}
td.dspshops{background:var(--bg);padding:8px 12px 12px 28px}
td.dspshops table{font-size:13px}
/* Escalations tab */
.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px;margin-bottom:10px}
.kpis .count{cursor:default;background:var(--panel)}
.kpis .count:hover{border-color:var(--line)}
.hmwrap{overflow-x:auto}
table.hm{border-collapse:separate;border-spacing:4px;min-width:820px}
.hm th{position:static;cursor:default;text-align:center;border:0;background:none;padding:6px 4px;text-transform:uppercase;letter-spacing:.05em;font-size:11px}
.hm th:first-child{text-align:left;padding-left:10px}
.hm td{padding:0;border:0;text-align:center;border-radius:6px;height:46px;vertical-align:middle}
.hm td.c{text-align:left;padding:0 10px;font-weight:600;white-space:nowrap;cursor:pointer}
.hm td.c:hover{color:var(--route)}
.hm td.e{color:var(--muted)}
.hm td button{all:unset;box-sizing:border-box;display:block;width:100%;height:46px;padding-top:6px;border-radius:6px;cursor:pointer;font-weight:600;font-size:13px;line-height:1.25;text-align:center}
.hm td button small{display:block;font-size:11px;font-weight:500;opacity:.7}
.hm td button:focus-visible{outline:2px solid var(--route)}
.hm td button.sel{outline:2px solid var(--ink);outline-offset:-2px}
.hm .g{background:var(--ok-soft);color:var(--ok)}
.hm .g2{background:var(--route-soft);color:var(--route)}
.hm .a{background:var(--warn-soft);color:var(--warn)}
.hm .r{background:var(--breach-soft);color:var(--breach)}
.escdetail{margin-top:14px}
.pill.ok{background:var(--ok-soft);color:var(--ok)}
.pill.late{background:var(--breach-soft);color:var(--breach)}
.pill.over{background:var(--breach);color:#fff}
details.escwho{margin-top:14px}
details.escwho summary{cursor:pointer;font-weight:600}
.whogrid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:2px 16px}
@media (max-width:700px){.pickercols{grid-template-columns:1fr}.searchrow input{flex:1 1 auto}}
@media (prefers-reduced-motion: reduce){*{transition:none!important}}
`;

    function writeShell() {
        const d = state.doc;
        d.open();
        d.write(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Pickups Dashboard v${VERSION}</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Archivo:wght@500;700;800&family=IBM+Plex+Sans:wght@400;500;600&display=swap" rel="stylesheet">
<style>${CSS}</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>DropX Pickup Dashboard</h1>
      <div class="sub" id="sub">Loading Pulse data…</div>
    </div>
    <div class="controls">
      <button class="btn primary" id="allShopsBtn" title="Presses Export Excel on the PUDO Pickups, Tickets and Shop delivery hours pages for you (in a small Pulse window that closes itself) and loads all three: every shop, every open ticket and shop hours. About 2–3 requests per page.">Get all exports</button>
      <details class="menu">
        <summary class="btn">More ▾</summary>
        <div class="menupanel">
      <button class="btn" id="refreshBtn" title="Reload shops and tickets from Pulse">Refresh</button>
      <button class="btn" id="exportBtn" title="Pick any of today's Pulse exports, one or several at once: PUDO Pickups (every shop, routes added with one request), DropX-tickets (Tickets and Escalations tabs) and Shop delivery hours (Shop hours tab).">Load exports</button>
      <input type="file" id="exportFile" accept=".xlsx,.xls" multiple hidden>
      <button class="btn" id="exportClearBtn" hidden title="Stop using the backlog export and go back to live Pulse data">Use live shops</button>
      <button class="btn" id="dqaBtn">Load DQA file</button>
      <input type="file" id="dqaFile" accept=".json,application/json" hidden>
        </div>
      </details>
      <div class="quick" id="quick"></div>
    </div>
  </header>
  <nav class="tabs" id="tabs" role="tablist"></nav>
  <div id="banner"></div>
  <div class="strip" id="strip" role="group" aria-label="Service center filter"></div>
  <div class="searchrow" id="searchrow">
    <input type="search" id="search" placeholder="Search store, shop ID, city, DSP, route..." aria-label="Search">
  </div>
  <main id="view"></main>
</div>
</body>
</html>`);
        d.close();

        const refreshBtn = $('refreshBtn');
        refreshBtn.addEventListener('click', async () => {
            if (state.backlogExport) {
                // shops come from today's export; only routes, tickets and route cards are refreshed
                refreshBtn.disabled = true;
                refreshBtn.textContent = 'Refreshing…';
                try { await refreshExportRoutes(); render(); loadTickets(); loadRoutes(); }
                catch (err) { showError(err); }
                refreshBtn.disabled = false;
                refreshBtn.textContent = 'Refresh';
                return;
            }
            if (settings.loadAllShops) {
                // the shops window has to open straight from the click
                loadAllShopsNow();
                loadTickets();
                loadRoutes();
                return;
            }
            refreshBtn.disabled = true;
            refreshBtn.textContent = 'Refreshing…';
            try { await loadShops(true); render(); loadTickets(); loadRoutes(); }
            catch (err) { showError(err); }
            refreshBtn.disabled = false;
            refreshBtn.textContent = 'Refresh';
        });

        $('allShopsBtn').addEventListener('click', grabExports);
        $('exportBtn').addEventListener('click', () => $('exportFile').click());
        $('exportFile').addEventListener('change', e => { const files = [...e.target.files]; e.target.value = ''; if (files.length) loadExports(files); });
        $('exportClearBtn').addEventListener('click', clearBacklogExport);
        $('dqaBtn').addEventListener('click', () => $('dqaFile').click());
        $('dqaFile').addEventListener('change', async e => {
            const f = e.target.files[0];
            if (!f) return;
            try {
                const obj = JSON.parse(await f.text());
                if (!String(obj.schema || '').startsWith('dqa')) throw new Error('That file is not a DQA data file (dqa_….json).');
                state.dqa = obj;
                state.dqaName = f.name;
                deriveShops();
                render();
            } catch (err) {
                showError(err);
            }
            e.target.value = '';
        });

        const search = $('search');
        search.addEventListener('input', () => {
            state.q = search.value;
            state.limit = {};
            renderView();
        });
    }

    function open() {
        if (state.win && !state.win.closed) {
            state.win.focus();
            return;
        }
        const w = window.open('', '_blank');
        if (!w) {
            alert('Pop-up blocked. Allow pop-ups for Pulse and try again.');
            return;
        }
        state.win = w;
        state.doc = w.document;
        state.q = '';
        writeShell();
        const h = hoursExportForToday();
        if (h) applyHoursExport(h);
        const savedExport = savedBacklogForToday();
        if (savedExport) {
            applyBacklogExport(savedExport);
            render();
            loadTickets();
            loadRoutes();
            return;
        }
        loadShops(false)
            .then(() => { render(); loadTickets(); loadRoutes(); })
            .catch(showError);
    }

    ////////////////////////////////////////////////////////////
    // BUTTON ON THE PULSE PAGE
    ////////////////////////////////////////////////////////////

    const btn = document.createElement('button');
    btn.textContent = '📊 Ops Explorer';
    Object.assign(btn.style, {
        position: 'fixed',
        top: '70px',
        right: '20px',
        zIndex: 999999,
        padding: '12px 18px',
        background: '#0E5C68',
        color: 'white',
        border: 'none',
        borderRadius: '8px',
        cursor: 'pointer',
        fontWeight: 'bold',
        fontSize: '14px',
        boxShadow: '0 4px 12px rgba(0,0,0,.25)'
    });
    btn.onclick = open;
    document.body.appendChild(btn);

    window.__pulseOpsExplorerEric = { open };

})();

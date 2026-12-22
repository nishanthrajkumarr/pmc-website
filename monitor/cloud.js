// The website's side of the link (precimechcnc.com/monitor/): login, live values, history and downloads from the
// Supabase project named in config.js. The dashboard on the shop PC does not use this file.
//
// The key in config.js is the public one. It opens nothing by itself: every request needs a login, and the rules in
// setup.sql decide what that login may see.
"use strict";
function makeCloud(cfg) {
  const ROOT = cfg.url.replace(/\/+$/, ""), KEY = cfg.key, STORE = "pmcLogin", DAY = 864e5, HOUR = 36e5, MAXDAYS = 31;
  const NONET = "No internet connection, or the server cannot be reached.", AGAIN = "Please log in again.";
  const C = { me: null, onLost: () => { }, onLive: () => { }, onLink: () => { } };
  const wait = ms => new Promise(r => setTimeout(r, ms)), pad = n => String(n).padStart(2, "0"), enc = encodeURIComponent;

  // ------------------------------------------------------------ login
  const read = () => { try { return JSON.parse(localStorage.getItem(STORE) || sessionStorage.getItem(STORE)); } catch (e) { return null; } };
  let ses = read(), renewing = null; if (ses) C.me = ses.me;
  function save(s) { ses = s; localStorage.removeItem(STORE); sessionStorage.removeItem(STORE); if (s) (s.keep ? localStorage : sessionStorage).setItem(STORE, JSON.stringify(s)); }
  function lost(msg) { save(null); C.me = null; stopLive(); cache.clear(); rows.clear(); tools.clear(); C.onLost(msg); return new Error(msg); }
  async function auth(path, body, tok) {
    let r; try { r = await fetch(ROOT + "/auth/v1/" + path, { method: "POST", headers: Object.assign({ apikey: KEY, "Content-Type": "application/json" }, tok ? { Authorization: "Bearer " + tok } : {}), body: JSON.stringify(body || {}) }); } catch (e) { throw new Error(NONET); }
    let d = {}; try { d = await r.json(); } catch (e) { } return { status: r.status, ok: r.ok, d };
  }
  const session = (d, keep, me) => ({ access: d.access_token, refresh: d.refresh_token, until: Date.now() + d.expires_in * 1000, uid: d.user && d.user.id, keep, me });
  async function renew() {
    const was = ses, r = await auth("token?grant_type=refresh_token", { refresh_token: was.refresh });
    if (r.ok) return save(Object.assign(session(r.d, was.keep, was.me), { uid: was.uid }));
    const o = read(); if (o && o.refresh !== was.refresh) { ses = o; return; }       // another tab was faster
    if (r.status >= 500 || r.status === 429) throw new Error("The server is busy. Try again in a moment."); throw lost(AGAIN);
  }
  async function token() {
    const o = read(); if (o && ses && o.until > ses.until) ses = o; if (!ses || !o) throw lost(AGAIN);
    if (ses.until - Date.now() < 120000) { if (!renewing) renewing = renew().finally(() => renewing = null); await renewing; }
    if (!ses) throw new Error(AGAIN); return ses.access;
  }
  async function who() {
    const l = await get("/rest/v1/members?select=username,name,role,active&id=eq." + ses.uid);
    if (!l.length || !l[0].active || l[0].role === "pc") throw lost("This login has no access. Ask PMC to switch it on.");
    C.me = l[0]; ses.me = l[0]; save(ses); return C.me;
  }
  C.login = async (user, pw, keep) => {
    user = user.trim().toLowerCase(); const r = await auth("token?grant_type=password", { email: user.includes("@") ? user : user + "@login.precimechcnc.com", password: pw });
    if (!r.ok) throw new Error(r.status === 429 ? "Too many tries. Wait a few minutes." : r.status >= 500 ? "The server is busy. Try again in a moment." : "Wrong username or password.");
    save(session(r.d, keep, null)); return who();
  };
  C.logout = async () => { const s = ses; if (s) { try { await auth("logout?scope=local", {}, s.access); } catch (e) { } } lost("You are logged out."); };
  C.loggedIn = () => !!ses;
  C.check = () => who();

  // ------------------------------------------------------------ requests
  async function call(path, o = {}) {
    for (let again = 0; ; again++) {
      const headers = Object.assign({ apikey: KEY, Authorization: "Bearer " + await token() }, o.headers); let r;
      try { r = await fetch(ROOT + path, { method: o.method || "GET", headers, body: o.body }); } catch (e) { throw new Error(NONET); }
      if (r.ok) return r;
      if (r.status === 401 && !again && ses) { ses.until = 0; save(ses); continue; }
      let m = ""; try { m = (await r.json()).message; } catch (e) { } const e = new Error(r.status === 403 ? "This login may not do that." : r.status >= 540 ? "The Supabase project is paused. PMC can resume it in the Supabase dashboard." : m || "The request failed (" + r.status + ")."); e.status = r.status; throw e;
    }
  }
  const get = path => call(path).then(r => r.json());
  const doc = async key => { const l = await get("/rest/v1/docs?select=data,at&key=eq." + enc(key)); return l[0] || null; };

  // Files never change: a newer version has a new name. So one that was loaded can be used again.
  const cache = new Map();
  function file(name) {
    let p = cache.get(name); if (p) { cache.delete(name); cache.set(name, p); return p; }
    p = call("/storage/v1/object/authenticated/history/" + name).then(r => r.blob()).then(b => new Response(b.stream().pipeThrough(new DecompressionStream("gzip"))).json());
    p = p.then(d => d.c ? decode(d) : d); p.catch(() => cache.delete(name)); cache.set(name, p); if (cache.size > 60) cache.delete(cache.keys().next().value); return p;
  }
  function decode(d) { const c = d.c, t = c.t; let x = d.from; for (let i = 0; i < t.length; i++) t[i] = x += t[i]; const w = d.words; for (const k of ["state", "act", "prog"]) c[k] = c[k].map(i => i == null ? null : w[i]); c.pos = d.pos; c.pi = d.pi; return c; }

  // ------------------------------------------------------------ days
  const rows = new Map(), dateOf = (ms, tz) => new Date(ms + tz).toISOString().slice(0, 10); let tz = -new Date().getTimezoneOffset() * 60000;
  async function dayRows(m, a, b, fresh) {          // the days a..b that have a record, oldest first
    const k = m + "|" + a + "|" + b, h = rows.get(k); if (h && !fresh && Date.now() - h.at < 5000) return h.p;
    const p = get("/rest/v1/days?select=date,data,at&machine=eq." + enc(m) + "&date=gte." + a + "&date=lte." + b + "&order=date").then(l => l.map(x => { tz = Date.parse(x.date + "T00:00:00Z") - x.data.start; return Object.assign(x.data, { date: x.date, at: x.at }); }));
    p.catch(() => rows.delete(k)); rows.set(k, { at: Date.now(), p }); if (rows.size > 50) rows.delete(rows.keys().next().value); return p;
  }
  // A file can be replaced between reading the list and loading it: then look at the list again, once.
  async function retry(f) { try { return await f(false); } catch (e) { if (e.status !== 400 && e.status !== 404) throw e; return f(true); } }
  const day = (m, date) => retry(async fresh => {
    const r = (await dayRows(m, date, date, fresh))[0]; if (r && r.files.day) return file(r.files.day);
    const start = Date.parse(date + "T00:00:00Z") - tz, s = { NODATA: Math.max(0, Math.min(DAY, Date.now() - start)), utilization: -1, parts: 0, avgCycle: 0, medianCycle: 0, alarms: 0, acts: {} }; for (const k of ["RUNNING", "STOPPED", "IDLE", "ALARM", "EMERGENCY", "OFFLINE"]) s[k] = 0;
    return { tz: tz / 60000, date, start, end: start + DAY, now: Date.now(), summary: s, states: [], parts: [], hourly: new Array(24).fill(0), alarms: [], programs: [], acts: [] };
  });
  const span = (m, from, to) => retry(async fresh => {
    const l = await dayRows(m, dateOf(from - 12 * HOUR, 0), dateOf(to + 12 * HOUR, 0), fresh), use = l.filter(r => r.end > from && r.start <= to && r.files.day), names = [];
    for (const r of use) for (const h of Object.keys(r.files).filter(x => x !== "day").sort()) { const a = r.start + +h * HOUR; if (a + HOUR > from && a <= to) names.push(r.files[h]); }
    return { rows: use, names, days: await Promise.all(use.map(r => file(r.files.day))) };
  });
  const clip = (segs, from, to) => segs.filter(s => s[1] > from && s[0] < to).map(s => { const c = s.slice(); c[0] = Math.max(from, s[0]); c[1] = Math.min(to, s[1]); return c; });
  const toolInfo = new Map(), tools = toolInfo;
  async function toolsOf(m) { let t = toolInfo.get(m); if (!t || Date.now() - t.at > 60000) { const d = await doc("tools:" + m); t = { at: Date.now(), d: d ? d.data : {} }; toolInfo.set(m, t); } return t.d; }

  // ------------------------------------------------------------ one time range, worked out like the shop PC does it (Reports.Range)
  const CYCLE = new Set(["CUT", "RAPID", "MOVE", "TOOL", "AUX", "HOLD", "PSTOP"]), r1 = v => Math.round(v * 10) / 10;
  function series(raw) {
    const o = []; let cb = null, n = 0, t1, t2, v1, v2, f1, f2; const P = (t, v, f) => f ? [t, r1(v), 1] : [t, r1(v)];
    const flush = () => { if (!n) return; if (t1 === t2) o.push(P(t1, v1, f1)); else if (t1 < t2) o.push(P(t1, v1, f1), P(t2, v2, f2)); else o.push(P(t2, v2, f2), P(t1, v1, f1)); n = 0; };
    return {
      gap(t) { flush(); if (o.length && o[o.length - 1][1] != null) o.push([t, null]); }, done() { flush(); return o; },
      add(t, v, b, f) { if (raw) { o.push(P(t, v, f)); return; } if (b !== cb) { flush(); cb = b; } if (!n) { t1 = t2 = t; v1 = v2 = v; f1 = f2 = f; } else { if (v < v1) { v1 = v; t1 = t; f1 = f; } if (v > v2) { v2 = v; t2 = t; f2 = f; } } n++; }
    };
  }
  async function range(m, from, to, px) {
    if (to <= from) to = from + 60000; if (to - from > 8 * DAY) from = to - 8 * DAY; px = Math.max(100, Math.min(4000, px || 1200));
    const sp = await span(m, from, to), hrs = await Promise.all(sp.names.map(file)), ti = await toolsOf(m), now = Date.now(), all = k => [].concat(...sp.days.map(d => d[k]));
    const info = (p, t) => ti[p] && ti[p].tools.find(x => x.t === t), res = { from, to, now, states: clip(all("states"), from, to), acts: clip(all("acts"), from, to) };
    const br = {}, band = [], stats = new Map(); let covered = 0;
    const stat = (p, t) => { const k = p + "|" + t; let s = stats.get(k); if (!s) stats.set(k, s = { prog: p, tool: t, ms: {}, feed: 0, rpm: 0, load: 0, max: 0, n: 0 }); return s; };
    for (const a of res.acts) {
      const d = a[1] - a[0], p = a[3] || "", t = a[4]; br[a[2]] = (br[a[2]] || 0) + d; covered += d; if (t == null || !CYCLE.has(a[2])) continue;
      const l = band[band.length - 1]; if (l && l[2] === p && l[3] === t && a[0] - l[1] < 5000) l[1] = a[1]; else band.push([a[0], a[1], p, t]);
      const s = stat(p, t); s.ms[a[2]] = (s.ms[a[2]] || 0) + d;
    }
    const stop = Math.min(to, now); if (stop > from) br.NODATA = Math.max(0, stop - from - covered); res.breakdown = br; res.tools = band;

    let count = 0; const cut = hrs.map(c => { let a = 0, b = c.t.length; while (a < b && c.t[a] < from) a++; while (b > a && c.t[b - 1] > to) b--; count += b - a; return [a, b]; });
    const raw = count <= px * 2, names = ["feed", "speed", "load", "fovr", "sovr"], ser = names.map(() => series(raw)); let last = 0, low = 0, timed = 0, sum = 0, held = null;
    const hold = ts => { if (!held) return; const dt = Math.min(2000, ts - held.ts), h = held; held = null; if (h.fo >= 0) { timed += dt; sum += h.fo * dt; if (h.fo < 100) low += dt; } if (h.t != null && dt > 0) { const s = stat(h.p, h.t); s.feed += h.f * dt; s.rpm += h.r * dt; s.load += h.l * dt; s.max = Math.max(s.max, h.l); s.n += dt; } };
    hrs.forEach((c, x) => {
      for (let i = cut[x][0]; i < cut[x][1]; i++) {
        const ts = c.t[i], b = Math.floor((ts - from) / (to - from) * px); hold(ts); if (last && ts - last > 30000) ser.forEach(s => s.gap(last + 1));
        names.forEach((k, j) => { const v = c[k][i]; if (v == null || (j >= 3 && v < 0)) return; ser[j].add(ts, v, b, j === 0 && c.act[i] === "RAPID" ? 1 : 0); });
        if (c.act[i] === "CUT") held = { ts, t: c.tool[i], p: c.prog[i] || "", f: c.feed[i] || 0, r: c.speed[i] || 0, l: c.load[i] || 0, fo: c.fovr[i] == null ? -1 : c.fovr[i] };
        last = ts;
      }
    });
    res.series = {}; names.forEach((k, j) => res.series[k] = ser[j].done()); res.raw = raw; res.samples = count; res.fovrLowMs = low; res.fovrAvg = timed ? Math.round(sum / timed) : -1;
    const av = (s, k) => s.n ? s[k] / s.n : -1, lineOf = s => { const i = info(s.prog, s.tool); return i ? i.line : 1e9; };
    res.toolStats = [...stats.values()].sort((a, b) => a.prog < b.prog ? -1 : a.prog > b.prog ? 1 : lineOf(a) - lineOf(b)).map(s => { const i = info(s.prog, s.tool) || {}; return { program: s.prog, tool: s.tool, desc: i.desc || "", h: i.h, d: i.d, lenGeo: i.lenGeo, radGeo: i.radGeo, ms: s.ms, total: Object.values(s.ms).reduce((x, y) => x + y, 0), avgFeed: Math.round(av(s, "feed")), avgRpm: Math.round(av(s, "rpm")), avgLoad: r1(av(s, "load")), maxLoad: s.n ? s.max : -1 }; });
    let k0 = 0; res.cycles = all("parts").filter(p => p[0] >= from && p[0] <= to).map(p => {
      const e = p[0], a = e - (p[4] || 0) * 1000, o = {}; while (k0 < res.acts.length && res.acts[k0][1] <= a) k0++;
      for (let k = k0; k < res.acts.length && res.acts[k][0] < e; k++) { const v = Math.min(e, res.acts[k][1]) - Math.max(a, res.acts[k][0]); if (v > 0) o[res.acts[k][2]] = (o[res.acts[k][2]] || 0) + v; } return [...p, o];
    });
    return res;
  }

  // ------------------------------------------------------------ requests that the shop PC has to carry out
  async function ask(m, path, body) {
    if (C.me && C.me.role !== "full") throw new Error("This login can look but not change anything.");
    const s = await C.last("main"); if (!s || Date.now() - Date.parse(s.at) > 100000) throw new Error("The shop PC is off or has no internet, so this is not possible right now.");
    const c = (await call("/rest/v1/commands?select=id", { method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=representation" }, body: JSON.stringify({ machine: m, path, body }) }).then(r => r.json()))[0];
    send("watch", "ask", {});
    for (let i = 0; i < 60; i++) {                 // the shop PC drops requests older than 50 seconds
      await wait(i < 10 ? 400 : 1000); const r = (await get("/rest/v1/commands?select=status,reply&id=eq." + c.id))[0]; if (!r || r.status == null) continue;
      if (r.status !== 200) throw new Error((r.reply && r.reply.error) || "The shop PC refused it."); return r.reply;
    }
    throw new Error("The shop PC did not answer. It may be switched off.");
  }

  // The same requests as the dashboard on the shop PC makes, answered from Supabase.
  const uid = () => { const b = crypto.getRandomValues(new Uint8Array(16)); return [...b].map(x => x.toString(16).padStart(2, "0")).join(""); };
  let library = null;
  C.api = async (path, m, body) => {
    const u = new URL(path, "http://x"), q = u.searchParams;
    switch (u.pathname) {
      case "/api/day": return day(m, q.get("date") || dateOf(Date.now(), tz));
      case "/api/range": return range(m, +q.get("from"), +q.get("to"), +q.get("px"));
      case "/api/days": return (await get("/rest/v1/days?select=date,start:data->start,end:data->end,run:data->run,cut:data->cut,parts:data->parts,on:data->on&machine=eq." + enc(m) + "&order=date.desc"));
      case "/api/program": { const n = (q.get("name") || "").toUpperCase(), p = (await toolsOf(m))[n]; return p ? { name: n, status: "ready", lineCount: p.lineCount, tools: p.tools } : { name: n, status: "none", tools: [] }; }
      case "/api/photo": { const x = (library || []).find(k => k.id === q.get("id")); if (!x || !x.photo) throw new Error("No photo"); return (await call("/storage/v1/object/authenticated/history/" + x.photo)).blob(); }
      case "/api/recordings": { const d = await doc("recordings:" + m); return d ? d.data : []; }
      case "/api/machines": if (body === undefined) {
        const l = await get("/rest/v1/docs?select=key,data,at&or=(key.eq.library,key.like.status:*)"), lib = l.find(x => x.key === "library"); library = lib ? lib.data : [];
        return library.map(x => { const s = l.find(k => k.key === "status:" + x.id); if (!x.monitored || !s) return x; const old = Date.now() - Date.parse(s.at) > 100000, d = s.data; return Object.assign({}, x, { state: old ? "OFFLINE" : d.state, program: old || !d.connected ? "" : d.mainProg > 0 ? "O" + d.mainProg : d.program, parts: d.parts, recId: old ? 0 : d.recId, error: old ? "No news from the shop PC since " + new Date(Date.parse(s.at) + tz).toISOString().slice(0, 16).replace("T", " ") : d.error }); });
      } // falls through: saving goes to the shop PC
      case "/api/machines/remove": case "/api/recordings/start": case "/api/recordings/stop": case "/api/recordings/remove": return ask(m, u.pathname, body);
      case "/api/machines/photo": { const f = "inbox/" + uid(); await call("/storage/v1/object/history/" + f, { method: "POST", headers: { "Content-Type": body.type || "image/jpeg" }, body }); return ask(m, u.pathname, { id: q.get("id"), file: f }); }
    }
    throw new Error("Not available on the website.");
  };
  C.last = m => doc("status:" + m);

  // ------------------------------------------------------------ live values
  // The PC sends one message a second with about ten readings; they are shown one after the other at the pace
  // they were read. Each reading holds only what changed; "k" marks a complete one.
  let ws = null, seq = 0, ref = 0, timer = null, beat = null, player = null, delay = 1000, joins = {}, sentTok = "";
  const raw = o => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };
  function send(topic, event, payload) { raw({ topic: "realtime:" + topic, event: "broadcast", payload: { type: "broadcast", event, payload }, ref: String(++ref), join_ref: joins[topic] }); }
  function stopLive() { seq++; clearTimeout(timer); clearInterval(beat); clearInterval(player); if (ws) ws.close(); ws = null; }
  C.disconnect = stopLive; C.connected = () => !!ws;
  C.connect = async m => {
    stopLive(); const my = seq; let w, tok; const again = () => { if (my !== seq) return; stopLive(); timer = setTimeout(() => C.connect(m), delay); delay = Math.min(30000, delay * 1.7); };
    try { tok = sentTok = await token(); } catch (e) { return ses ? again() : undefined; } if (my !== seq) return;
    try { ws = w = new WebSocket(ROOT.replace(/^http/, "ws") + "/realtime/v1/websocket?apikey=" + enc(KEY) + "&vsn=1.0.0"); } catch (e) { return again(); }
    let all = null, next = 0, lag = null, asked = 0; const queue = [], topic = "live:" + m; joins = {};
    const key = () => { if (Date.now() - asked > 2500) { asked = Date.now(); send("watch", "here", { m, key: true }); } };
    const join = t => { joins[t] = String(++ref); raw({ topic: "realtime:" + t, event: "phx_join", payload: { config: { broadcast: { ack: false, self: false }, presence: { enabled: false, key: "" }, postgres_changes: [], private: true }, access_token: tok }, ref: joins[t], join_ref: joins[t] }); };
    w.onopen = () => { join(topic); join("watch"); };
    w.onclose = again;
    w.onmessage = e => {
      if (my !== seq) return; let d; try { d = JSON.parse(e.data); } catch (x) { return; } const p = d.payload || {}, t = (d.topic || "").replace("realtime:", "");
      if (d.event === "phx_reply" && p.status !== "ok" && Object.values(joins).includes(d.ref)) { C.onLink("Live values were refused."); w.onclose = null; who().catch(() => { }); return again(); }
      if (d.event === "phx_reply" && d.ref === joins.watch) { delay = 1000; asked = 0; key(); C.onLink(""); return; }
      if (d.event === "phx_error" || d.event === "phx_close" || (d.event === "system" && p.status === "error")) return w.close();
      if (d.event !== "broadcast" || t !== topic || p.event !== "r") return;
      const b = p.payload; if (all && b.n !== next) all = null; next = b.n + 1; const r = [];
      for (const x of b.r) { if (x.k) all = {}; if (!all) continue; all = Object.assign({}, all, x); r.push(all); }
      if (!r.length) return key();
      const want = Date.now() - r[0].ts + 120; if (lag == null || Math.abs(want - lag) > 3000) { lag = want; queue.length = 0; } else lag = want > lag ? want : lag - (lag - want) * 0.03;
      queue.push(...r);
    };
    player = setInterval(() => { if (document.hidden && queue.length > 20) queue.splice(0, queue.length - 1); for (const t = Date.now() - lag; queue.length && queue[0].ts <= t;) C.onLive(queue.shift()); }, 25);
    let n = 0; beat = setInterval(async () => {
      if (++n % 2) raw({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(++ref) }); if (n % 3 === 0) send("watch", "here", { m });
      try { const k = await token(); if (my === seq && k !== sentTok) { sentTok = tok = k; for (const x of [topic, "watch"]) raw({ topic: "realtime:" + x, event: "access_token", payload: { access_token: k }, ref: String(++ref), join_ref: joins[x] }); } } catch (e) { }
    }, 10000);
  };

  // ------------------------------------------------------------ downloads: one ZIP with CSV files, made in this browser
  const CRC = new Uint32Array(256); for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; CRC[i] = c >>> 0; }
  function zip() {
    const parts = [], dir = []; let at = 0; const put = b => { parts.push(b); at += b.length !== undefined ? b.length : b.size; }, te = new TextEncoder(), d = new Date(Date.now() + tz);
    const time = d.getUTCHours() << 11 | d.getUTCMinutes() << 5 | d.getUTCSeconds() >> 1, date = d.getUTCFullYear() - 1980 << 9 | d.getUTCMonth() + 1 << 5 | d.getUTCDate();
    const rec = (sig, f) => { const b = new DataView(new ArrayBuffer(f.reduce((s, x) => s + x[0], 4))); b.setUint32(0, sig, true); let o = 4; for (const [n, v] of f) { if (n === 2) b.setUint16(o, v, true); else b.setUint32(o, v, true); o += n; } return new Uint8Array(b.buffer); };
    return {
      async add(name, chunks) {                     // chunks: pieces of text, so a long history never has to fit in memory as one
        const cs = new CompressionStream("deflate-raw"), out = new Response(cs.readable).blob(), w = cs.writable.getWriter(); let crc = 0xFFFFFFFF, size = 0;
        for await (const s of chunks) { const b = te.encode(s); for (let i = 0; i < b.length; i++) crc = CRC[(crc ^ b[i]) & 255] ^ (crc >>> 8); size += b.length; await w.write(b); }
        await w.close(); const z = await out, nm = te.encode(name); crc = (crc ^ 0xFFFFFFFF) >>> 0; const f = [[2, 20], [2, 0x800], [2, 8], [2, time], [2, date], [4, crc], [4, z.size], [4, size], [2, nm.length], [2, 0]];
        dir.push([rec(0x02014b50, [[2, 20], ...f, [2, 0], [2, 0], [2, 0], [4, 0], [4, at]]), nm]); put(rec(0x04034b50, f)); put(nm); put(z);
      },
      done() { const a = at; for (const [h, n] of dir) { put(h); put(n); } put(rec(0x06054b50, [[2, 0], [2, 0], [2, dir.length], [2, dir.length], [4, at - a], [4, a], [2, 0]])); return new Blob(parts, { type: "application/zip" }); }
    };
  }
  const T = ms => ms == null ? "" : new Date(ms + tz).toISOString().slice(0, 23).replace("T", " "), neg = v => v == null || v < 0 ? null : v;
  const cell = v => { if (v == null) return ""; if (typeof v !== "string") return String(v); if ("=+-@".includes(v[0]) && v) v = "'" + v; return /[,"\r\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
  const csv = (head, l) => ["\ufeff" + head + "\r\n" + l.map(r => r.map(cell).join(",") + "\r\n").join("")];

  C.pack = async (m, body, progress) => {
    let from = body.from, to = body.to, label = "History"; const now = Date.now(), lib = (await C.api("/api/machines", m)).find(x => x.id === m) || { name: m };
    if (body.rec) { const r = (await C.api("/api/recordings", m)).find(x => x.id === body.rec); if (!r) throw new Error("That recording is no longer in the list."); label = r.name; from = r.start; to = r.end || now; }
    if (body.all) { const l = await C.api("/api/days", m); label = "Everything recorded"; from = l.length ? l[l.length - 1].start : now; to = now; }
    to = Math.min(to, now); if (!(to > from)) throw new Error("There is nothing recorded in that time yet.");
    if (to - from > MAXDAYS * DAY) throw new Error("From the website you can download up to " + MAXDAYS + " days at a time. The dashboard on the shop PC can pack everything at once.");
    if (to > now - 15 * 60000 && ws) {              // the last minutes may still be on the shop PC: ask for them
      const d = dateOf(to, tz), at = async () => { const r = (await dayRows(m, d, d, true))[0]; return r ? r.at : ""; }, was = await at(); send("watch", "fresh", { m }); for (let i = 0; i < 12 && await at() === was; i++) await wait(1000);
    }
    const sp = await span(m, from, to), z = zip(), all = k => [].concat(...sp.days.map(d => d[k])); if (!sp.names.length && !all("states").length) throw new Error("There is nothing recorded in that time yet.");
    let axes = null, count = 0;
    await z.add("readings.csv", (async function* () {
      const HEAD = "time,epoch_ms,state,activity,program,line,n_number,tool,feed_mm_min,spindle_rpm,spindle_load_pct,feed_override_pct,spindle_override_pct,g_mode,parts_count";
      if (sp.names.length) for (const n of sp.names) { const c = await file(n); if (c.pos.length) { axes = c.pos[0].map(a => a[0].trim()); break; } } axes = axes || [];
      yield "\ufeff" + HEAD + axes.map(a => `,${a}_absolute,${a}_machine,${a}_servo_load_pct`).join("") + "\r\n";
      for (let f = 0; f < sp.names.length; f++) {
        const c = await file(sp.names[f]); let o = [], pi = 0;
        for (let i = 0; i < c.t.length; i++) {
          while (pi < c.pi.length && c.pi[pi] < i) pi++; const ts = c.t[i]; if (ts < from || ts > to) continue;
          const row = [T(ts), ts, c.state[i], c.act[i], c.prog[i], c.line[i] == null ? null : c.line[i] + 1, c.seq[i], c.tool[i], c.feed[i], c.speed[i], c.load[i], neg(c.fovr[i]), neg(c.sovr[i]), c.g[i] == null ? null : "G0" + c.g[i], neg(c.parts[i])], p = c.pi[pi] === i ? c.pos[pi] : null;
          for (const a of axes) { const x = p && p.find(k => k[0].trim() === a); if (x) row.push(x[1], x[2], x[3]); else row.push("", "", ""); }
          o.push(row.map(cell).join(",")); count++; if (o.length >= 5000) { yield o.join("\r\n") + "\r\n"; o = []; }
        }
        if (o.length) yield o.join("\r\n") + "\r\n"; progress(Math.round((f + 1) / sp.names.length * 95));
      }
    })());
    const st = clip(all("states"), from, to), ac = clip(all("acts"), from, to), pa = all("parts").filter(p => p[0] >= from && p[0] <= to), sec = s => Math.round((s[1] - s[0]) / 100) / 10, seen = new Set();
    const al = all("alarms").filter(a => { const k = a.slice(0, 1) + "|" + a[2] + "|" + a[4]; if (seen.has(k) || a[0] >= to || (a[1] && a[1] <= from)) return false; seen.add(k); return true; });
    await z.add("states.csv", csv("start,end,seconds,state,program", st.map(s => [T(s[0]), T(s[1]), sec(s), s[2], s[3]])));
    await z.add("activity.csv", csv("start,end,seconds,activity,program,tool", ac.map(s => [T(s[0]), T(s[1]), sec(s), s[2], s[3], s[4]])));
    await z.add("parts.csv", csv("finished,program,count,parts_added,cycle_seconds,seconds_since_previous_part", pa.map(p => [T(p[0]), ...p.slice(1, 6)])));
    await z.add("alarms.csv", csv("start,end,number,type,axis,message", al.map(a => [T(a[0]), T(a[1]), ...a.slice(2, 6)])));
    const h = ms => Math.round(ms / 36000) / 100, tot = (l, r, f) => l.filter(s => s[0] >= r.start && s[0] < r.end && f(s)).reduce((x, s) => x + s[1] - s[0], 0);
    await z.add("days.csv", csv("date,powered_on_hours,running_hours,cutting_hours,parts", sp.rows.map(r => [r.date, h(tot(st, r, s => s[2] !== "OFFLINE")), h(tot(st, r, s => s[2] === "RUNNING")), h(tot(ac, r, s => s[2] === "CUT")), pa.filter(p => p[0] >= r.start && p[0] < r.end).reduce((x, p) => x + p[3], 0)])));
    const ti = await toolsOf(m), ran = [...new Set(st.map(s => s[3]))].filter(p => ti[p]).sort();
    await z.add("tools.csv", csv("program,line,n_number,tool,description,h,length_geometry,length_wear,d,radius_geometry,radius_wear", [].concat(...ran.map(p => ti[p].tools.map(t => [p, t.line + 1, neg(t.n), t.t, t.desc, neg(t.h), t.lenGeo, t.lenWear, neg(t.d), t.radGeo, t.radWear])))));
    await z.add("info.txt", ["\ufeff" + [lib.name + " - " + label, "From " + T(from) + " to " + T(to) + " (shop time)", count.toLocaleString("en") + " readings", "",
      "readings.csv  every saved reading, about 10 a second while a program runs. Positions are saved once a", "              second, and with every reading during a recording, so they are empty in between.", "states.csv    running, stopped, idle, alarm, offline, with start and end",
      "activity.csv  what the machine did inside a cycle: cutting, rapid, tool change, waiting ...", "parts.csv     every finished part with its cycle time", "alarms.csv    alarms with their text", "days.csv      totals per day", "tools.csv     tools and offsets of the programs, as last read from the CNC", "",
      "The programs themselves are not on the website. They are in downloads made on the shop PC."].join("\r\n") + "\r\n"]);
    const a = dateOf(from, tz), b = dateOf(to, tz), blob = z.done(); return { name: (lib.name + " " + (body.rec ? label + " " : "") + a + (a === b ? "" : " to " + b)).replace(/[^A-Za-z0-9]+/g, "-").replace(/^-|-$/g, "") + ".zip", blob };
  };
  return C;
}

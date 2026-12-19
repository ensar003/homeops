// HomeOps API — Cloudflare Worker (D1 + KV + R2 + Cron)
// Scritture: solo dal collector (Bearer INGEST_TOKEN).
// Ogni API verifica l'audience Access (workers_dev = false).

export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  SNAPS: R2Bucket;
  INGEST_TOKEN: string;
  TELEGRAM_BOT_TOKEN: string;
  TELEGRAM_CHAT_ID: string;
  ACCESS_AUD: string;
  OFFLINE_AFTER_S: string;
  NODE_ID: string;
  PRICE_EUR_KWH: string;
  SHUTDOWN_GRACE_S: string;
}

const now = () => Math.floor(Date.now() / 1000);
const day = (t = now()) => new Date(t * 1000).toISOString().slice(0, 10);
const json = (d: unknown, status = 200) =>
  new Response(JSON.stringify(d), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function byteCount(value: unknown): number {
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

type AccessExecutionContext = ExecutionContext & {
  access?: { aud?: string | string[] };
};

function hasExpectedAccess(ctx: ExecutionContext, env: Env): boolean {
  const access = (ctx as AccessExecutionContext).access;
  if (!access || !env.ACCESS_AUD) return false;
  const audiences = Array.isArray(access.aud) ? access.aud : access.aud ? [access.aud] : [];
  return audiences.includes(env.ACCESS_AUD);
}

function fmtDur(s: number) {
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
}

const hhmm = (t: number) =>
  new Date(t * 1000).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Rome" });

async function notify(env: Env, text: string) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  for (let i = 0; i < 2; i++) {          // un secondo tentativo se Telegram fallisce
    const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, text, disable_web_page_preview: true }),
    }).catch(() => null);
    if (r?.ok) return;
  }
}

async function notifyPhoto(env: Env, caption: string, key: string) {
  if (!env.TELEGRAM_BOT_TOKEN) return;
  const obj = await env.SNAPS.get(key).catch(() => null);
  if (!obj) return;
  const fd = new FormData();
  fd.append("chat_id", env.TELEGRAM_CHAT_ID);
  fd.append("caption", caption);
  fd.append("photo", new File([await obj.arrayBuffer()], "snapshot.jpg", { type: "image/jpeg" }));
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, { method: "POST", body: fd }).catch(() => null);
}

function isCollector(req: Request, env: Env) {
  const h = req.headers.get("authorization") ?? "";
  // confronto a tempo quasi costante
  const a = new TextEncoder().encode(h), b = new TextEncoder().encode(`Bearer ${env.INGEST_TOKEN}`);
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a[i] ^ b[i];
  return r === 0;
}

/* ---------- incidenti ---------- */
async function openIncident(env: Env, node: string, kind: string, subject: string, startedAt: number, details = "") {
  const exists = await env.DB.prepare(
    "SELECT id FROM incidents WHERE node_id=? AND kind=? AND subject=? AND ended_at IS NULL"
  ).bind(node, kind, subject).first();
  if (exists) return false;
  await env.DB.prepare(
    "INSERT INTO incidents (node_id, kind, subject, started_at, details) VALUES (?,?,?,?,?)"
  ).bind(node, kind, subject, startedAt, details).run();
  return true;
}

async function closeIncident(env: Env, node: string, kind: string, subject: string): Promise<number | null> {
  const row = await env.DB.prepare(
    "SELECT id, started_at FROM incidents WHERE node_id=? AND kind=? AND subject=? AND ended_at IS NULL"
  ).bind(node, kind, subject).first<{ id: number; started_at: number }>();
  if (!row) return null;
  const t = now(), dur = t - row.started_at;
  await env.DB.prepare("UPDATE incidents SET ended_at=?, duration_s=? WHERE id=?").bind(t, dur, row.id).run();
  return dur;
}

/* ---------- POST /api/heartbeat ---------- */
async function heartbeat(req: Request, env: Env) {
  const b = await req.json<any>();
  const node = String(b.node_id ?? env.NODE_ID);
  const t = now();
  const lat = Number(b.latency_ms ?? 0), loss = Number(b.loss_pct ?? 0);
  const status = loss >= 20 || lat >= 250 ? "degraded" : "online";

  const prev = await env.DB.prepare("SELECT status FROM nodes WHERE id=?").bind(node).first<{ status: string }>();
  const ups = b.ups ? JSON.stringify(b.ups) : null;
  await env.DB.prepare(
    `INSERT INTO nodes (id, name, last_seen, status, latency_ms, loss_pct, public_ip, ups)
     VALUES (?1, ?1, ?2, ?3, ?4, ?5, ?6, ?7)
     ON CONFLICT(id) DO UPDATE SET last_seen=?2, status=?3, latency_ms=?4, loss_pct=?5, public_ip=?6, ups=COALESCE(?7, ups)`
  ).bind(node, t, status, lat, loss, b.public_ip ?? null, ups).run();

  // il nodo torna dopo uno spegnimento (blackout) o dopo essere stato dato per offline: chiudi il blackout
  if (prev?.status === "shutdown" || prev?.status === "offline") {
    const bl = await closeIncident(env, node, "blackout", "");
    if (bl !== null) await notify(env, `🔌 PC di nuovo online dopo il blackout (durata ${fmtDur(bl)}).`);
  }

  await env.DB.prepare(
    "INSERT OR REPLACE INTO health_samples (node_id, ts, latency_ms, jitter_ms, loss_pct, status) VALUES (?,?,?,?,?,?)"
  ).bind(node, t - (t % 60), lat, Number(b.jitter_ms ?? 0), loss, status).run();

  // ripristino dopo downtime. Se il collector ha misurato l'interruzione in locale (outage),
  // usa i suoi timestamp: sono molto piu' precisi del cron.
  const o = b.outage;
  const valid = o && Number.isFinite(o.started_at) && Number.isFinite(o.ended_at) &&
    o.started_at < o.ended_at && o.ended_at <= t + 60 && o.ended_at - o.started_at < 7 * 86400;
  const open = await env.DB.prepare(
    "SELECT id FROM incidents WHERE node_id=? AND kind='node_down' AND subject='' AND ended_at IS NULL"
  ).bind(node).first<{ id: number }>();

  if (valid) {
    const s0 = Math.floor(o.started_at), e0 = Math.floor(o.ended_at), d0 = e0 - s0;
    if (open) {
      await env.DB.prepare("UPDATE incidents SET started_at=?, ended_at=?, duration_s=?, details=? WHERE id=?")
        .bind(s0, e0, d0, "interruzione misurata dal collector", open.id).run();
      await notify(env, `✅ Internet tornato online. Interruzione: ${fmtDur(d0)} (dalle ${hhmm(s0)} alle ${hhmm(e0)}).`);
    } else if (d0 >= 20) {
      // micro-interruzione: il cron non l'aveva vista, la registriamo comunque
      await env.DB.prepare(
        "INSERT INTO incidents (node_id, kind, subject, started_at, ended_at, duration_s, details) VALUES (?,?,?,?,?,?,?)"
      ).bind(node, "node_down", "", s0, e0, d0, "micro-interruzione misurata dal collector").run();
      await notify(env, `ℹ️ ${d0 < 300 ? "Micro-interruzione" : "Interruzione"} di Internet: ${fmtDur(d0)} alle ${hhmm(s0)}.`);
    }
  } else {
    const downFor = await closeIncident(env, node, "node_down", "");
    if (downFor !== null) await notify(env, `✅ Nodo di nuovo online dopo ${fmtDur(downFor)} (PC spento o riavviato, nessuna misura locale).`);
  }

  // degrado
  if (status === "degraded") {
    if (await openIncident(env, node, "degraded", "", t, `lat=${lat}ms loss=${loss}%`))
      await notify(env, `⚠️ Rete degradata: latenza ${lat.toFixed(0)} ms, perdita pacchetti ${loss.toFixed(0)}%.`);
  } else {
    await closeIncident(env, node, "degraded", "");
  }

  // il client dashboard ha chiesto il "live"? il collector alza la frequenza snapshot
  const live = (await env.KV.list({ prefix: "live:" })).keys.map((k) => k.name.slice(5));
  return json({ ok: true, live });
}

/* ---------- POST /api/ingest (traffico, dispositivi, camere) ---------- */
async function ingest(req: Request, env: Env) {
  const b = await req.json<any>();
  const node = String(b.node_id ?? env.NODE_ID);
  const t = now(), minute = t - (t % 60), d = day(t);
  const stmts: D1PreparedStatement[] = [];

  for (const x of b.traffic ?? []) {
    const rx = byteCount(x.rx), tx = byteCount(x.tx);
    stmts.push(
      env.DB.prepare(
        "INSERT INTO traffic_samples (node_id, iface, ts, rx, tx) VALUES (?,?,?,?,?) ON CONFLICT(node_id,iface,ts) DO UPDATE SET rx=rx+excluded.rx, tx=tx+excluded.tx"
      ).bind(node, x.iface, minute, rx, tx),
      env.DB.prepare(
        "INSERT INTO traffic_daily (node_id, iface, day, rx, tx) VALUES (?,?,?,?,?) ON CONFLICT(node_id,iface,day) DO UPDATE SET rx=rx+excluded.rx, tx=tx+excluded.tx"
      ).bind(node, x.iface, d, rx, tx)
    );
  }
  for (const x of b.devices ?? []) {
    stmts.push(
      env.DB.prepare(
        `INSERT INTO device_traffic_daily (day, mac, ip, hostname, rx, tx, last_seen) VALUES (?,?,?,?,?,?,?)
         ON CONFLICT(day,mac) DO UPDATE SET ip=excluded.ip, hostname=COALESCE(excluded.hostname,hostname),
         rx=rx+excluded.rx, tx=tx+excluded.tx, last_seen=excluded.last_seen`
      ).bind(d, x.mac, x.ip ?? null, x.hostname ?? null, byteCount(x.rx), byteCount(x.tx), t)
    );
  }
  if (b.health && typeof b.health === "object")
    stmts.push(env.DB.prepare("UPDATE nodes SET health=? WHERE id=?").bind(JSON.stringify(b.health), node));
  const en = b.energy;
  if (en && Number.isFinite(en.import_wh) && Number.isFinite(en.export_wh)) {
    const ih = Math.max(0, en.import_wh), eh = Math.max(0, en.export_wh);
    stmts.push(
      env.DB.prepare(
        "INSERT INTO energy_samples (ts, import_wh, export_wh) VALUES (?,?,?) ON CONFLICT(ts) DO UPDATE SET import_wh=import_wh+excluded.import_wh, export_wh=export_wh+excluded.export_wh"
      ).bind(minute, ih, eh),
      env.DB.prepare(
        "INSERT INTO energy_daily (day, import_wh, export_wh) VALUES (?,?,?) ON CONFLICT(day) DO UPDATE SET import_wh=import_wh+excluded.import_wh, export_wh=export_wh+excluded.export_wh"
      ).bind(d, ih, eh),
      env.DB.prepare("UPDATE nodes SET power=? WHERE id=?").bind(
        JSON.stringify({ ts: t, power_w: en.power_w ?? null, voltage: en.voltage ?? null, phases: en.phases ?? null }), node)
    );
  }
  if (stmts.length) await env.DB.batch(stmts);

  // camere: transizioni online/offline => incidenti + alert
  for (const c of b.cameras ?? []) {
    const prev = await env.DB.prepare("SELECT online FROM cameras WHERE id=?").bind(c.id).first<{ online: number }>();
    await env.DB.prepare(
      `INSERT INTO cameras (id, name, source, channel, online, last_seen) VALUES (?1,?2,?3,?4,?5,?6)
       ON CONFLICT(id) DO UPDATE SET name=?2, source=?3, channel=?4, online=?5, last_seen=CASE WHEN ?5=1 THEN ?6 ELSE last_seen END`
    ).bind(c.id, c.name, c.source, c.channel ?? null, c.online ? 1 : 0, t).run();

    if (!c.online && (!prev || prev.online)) {
      if (await openIncident(env, node, "camera_offline", c.id, t)) await notify(env, `📷 Camera offline: ${c.name}`);
    } else if (c.online) {
      const dur = await closeIncident(env, node, "camera_offline", c.id);
      if (dur !== null && dur > 120) await notify(env, `📷 Camera di nuovo online: ${c.name} (dopo ${fmtDur(dur)})`);
    }
  }
  for (const e of b.events ?? []) {
    await env.DB.prepare("INSERT INTO camera_events (camera_id, ts, type, snapshot_key) VALUES (?,?,?,?)")
      .bind(e.camera_id, e.ts ?? t, e.type, e.snapshot_key ?? null).run();
    if (e.notify) {
      const msg = `🎥 ${e.type} — ${e.camera_name ?? e.camera_id}`;
      if (e.snapshot_key) await notifyPhoto(env, msg, String(e.snapshot_key));
      else await notify(env, msg);
    }
  }
  return json({ ok: true });
}

/* ---------- GET (dashboard) ---------- */
type IncRow = { kind: string; started_at: number; ended_at: number | null };

function mergedDowntime(rows: IncRow[]): number {
  const iv = rows.map((r) => [r.started_at, r.ended_at ?? now()] as [number, number]).sort((a, b) => a[0] - b[0]);
  let total = 0, cur: [number, number] | null = null;
  for (const [s, e] of iv) {
    if (!cur) cur = [s, e];
    else if (s <= cur[1]) cur[1] = Math.max(cur[1], e);
    else { total += cur[1] - cur[0]; cur = [s, e]; }
  }
  if (cur) total += cur[1] - cur[0];
  return total;
}

const HOME_TZ = "Europe/Rome";

function localDayStarts(days: number): number[] {
  const out: number[] = [];
  for (let k = 0; k < days; k++) {
    const d = new Date(Date.now() - k * 86400000);
    const p = new Intl.DateTimeFormat("en-CA", { timeZone: HOME_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
    const y = Number(p.find((x) => x.type === "year")!.value);
    const m = Number(p.find((x) => x.type === "month")!.value);
    const dd = Number(p.find((x) => x.type === "day")!.value);
    out.push(Date.UTC(y, m - 1, dd) / 1000);
  }
  return out;
}

function buildDayStatus(rows: IncRow[], days = 60): string[] {
  const out = Array<string>(days).fill("online");
  const starts = localDayStarts(days);
  for (const r of rows) {
    const s = r.started_at, e = r.ended_at ?? now();
    const lvl = r.kind === "degraded" ? "degraded" : "offline";
    for (let k = 0; k < days; k++) {
      if (e <= starts[k]) break;                    // incidente piu' vecchio dei giorni rimanenti
      if (s < starts[k] + 86400 && e > starts[k] && out[k] !== "offline") out[k] = lvl;
    }
  }
  return out;
}

async function status(env: Env) {
  const node = await env.DB.prepare("SELECT * FROM nodes WHERE id=?").bind(env.NODE_ID).first<any>();
  const t = now(), d = day(t), month = d.slice(0, 7);
  const [incidents, cameras, today, mon, down30, inc60, enToday, enMonth, pev, cev] = await Promise.all([
    env.DB.prepare("SELECT * FROM incidents ORDER BY started_at DESC LIMIT 30").all(),
    env.DB.prepare("SELECT * FROM cameras ORDER BY source DESC, channel").all(),
    env.DB.prepare("SELECT COALESCE(SUM(rx),0) rx, COALESCE(SUM(tx),0) tx FROM traffic_daily WHERE day=?").bind(d).first(),
    env.DB.prepare("SELECT COALESCE(SUM(rx),0) rx, COALESCE(SUM(tx),0) tx FROM traffic_daily WHERE day LIKE ?").bind(month + "%").first(),
    env.DB.prepare(
      "SELECT kind, started_at, ended_at FROM incidents WHERE node_id=? AND kind IN ('node_down','blackout') AND started_at >= ? ORDER BY started_at"
    ).bind(env.NODE_ID, t - 30 * 86400).all<IncRow>(),
    env.DB.prepare(
      "SELECT kind, started_at, ended_at FROM incidents WHERE node_id=? AND started_at >= ? ORDER BY started_at"
    ).bind(env.NODE_ID, t - 60 * 86400).all<IncRow>(),
    env.DB.prepare("SELECT import_wh, export_wh FROM energy_daily WHERE day=?").bind(d).first<any>(),
    env.DB.prepare("SELECT COALESCE(SUM(import_wh),0) import_wh, COALESCE(SUM(export_wh),0) export_wh FROM energy_daily WHERE day LIKE ?").bind(month + "%").first<any>(),
    env.DB.prepare("SELECT ts, type, details FROM power_events ORDER BY ts DESC LIMIT 20").all(),
    env.DB.prepare(
      "SELECT e.ts, e.type, e.camera_id, e.snapshot_key, c.name FROM camera_events e LEFT JOIN cameras c ON c.id=e.camera_id ORDER BY e.ts DESC LIMIT 15"
    ).all(),
  ]);
  if (node) { // JSON salvati come testo -> oggetti
    for (const k of ["ups", "power", "health"]) { try { node[k] = node[k] ? JSON.parse(node[k]) : null; } catch { node[k] = null; } }
  }
  // se l'heartbeat e' scaduto ma il cron non e' ancora passato, mostra comunque offline
  if (node && node.status !== "shutdown" && t - (node.last_seen ?? 0) > Number(env.OFFLINE_AFTER_S)) node.status = "offline";
  const down = mergedDowntime(down30.results);
  return json({
    now: t,
    node,
    uptime_30d_pct: +(100 - (down / (30 * 86400)) * 100).toFixed(3),
    day_status: buildDayStatus(inc60.results),
    incidents: incidents.results,
    cameras: cameras.results,
    traffic: { today, month: mon },
    energy: { today: enToday ?? { import_wh: 0, export_wh: 0 }, month: enMonth, price: Number(env.PRICE_EUR_KWH) || 0 },
    power_events: pev.results,
    camera_events: cev.results,
  });
}

async function traffic(url: URL, env: Env) {
  const range = url.searchParams.get("range") ?? "day";
  const t = now();
  if (range === "day") {
    const r = await env.DB.prepare(
      "SELECT (ts/3600)*3600 AS t, SUM(rx) rx, SUM(tx) tx FROM traffic_samples WHERE ts>=? GROUP BY t ORDER BY t"
    ).bind(t - 86400).all();
    return json({ range, step: 3600, series: r.results });
  }
  const days = range === "week" ? 7 : 30;
  const r = await env.DB.prepare(
    "SELECT day AS t, SUM(rx) rx, SUM(tx) tx FROM traffic_daily WHERE day>=? GROUP BY day ORDER BY day"
  ).bind(day(t - days * 86400)).all();
  return json({ range, step: 86400, series: r.results });
}

async function devices(env: Env) {
  const r = await env.DB.prepare(
    "SELECT mac, ip, hostname, rx, tx, last_seen FROM device_traffic_daily WHERE day=? ORDER BY rx+tx DESC LIMIT 50"
  ).bind(day()).all();
  return json({ devices: r.results });
}

/* ---------- POST /api/power-event (UPS / boot) ---------- */
async function powerEvent(req: Request, env: Env) {
  const b = await req.json<any>();
  const node = String(b.node_id ?? env.NODE_ID);
  const type = String(b.type ?? "").toUpperCase();
  const allowed = ["ONBATT", "ONLINE", "LOWBATT", "SHUTDOWN", "BOOT", "COMMBAD", "REPLBATT"];
  if (!allowed.includes(type)) return json({ error: "bad type" }, 400);
  const t = now(), d = b.details ?? {};
  await env.DB.prepare("INSERT INTO power_events (node_id, ts, type, details) VALUES (?,?,?,?)")
    .bind(node, t, type, JSON.stringify(d)).run();

  const pct = d.charge != null ? ` (batteria ${Math.round(d.charge)}%)` : "";
  const mins = d.runtime_s != null ? `, autonomia ~${Math.round(d.runtime_s / 60)} min` : "";
  const inferred = d.inferred ? " [stima: Shelly non raggiungibile]" : "";

  if (type === "ONBATT") {
    if (await openIncident(env, node, "blackout", "", t, d.inferred ? "inferito" : "ups"))
      await notify(env, `⚡ Mancanza di corrente${inferred}. Il PC funziona a batteria${pct}${mins}.`);
  } else if (type === "ONLINE") {
    const dur = await closeIncident(env, node, "blackout", "");
    if (dur !== null) await notify(env, `✅ Corrente tornata dopo ${fmtDur(dur)}${pct}.`);
  } else if (type === "LOWBATT") {
    await notify(env, `🪫 Batteria UPS quasi scarica${pct}: spegnimento imminente.`);
  } else if (type === "SHUTDOWN") {
    await env.DB.prepare("UPDATE nodes SET status='shutdown' WHERE id=?").bind(node).run();
    await openIncident(env, node, "blackout", "", t, "spegnimento");
    await notify(env, `🛑 Spegnimento pulito del PC per blackout${pct}. Riparte da solo al ritorno della corrente.`);
  } else if (type === "BOOT") {
    await notify(env, d.clean === false
      ? "⚠️ PC avviato dopo uno spegnimento NON pulito (corrente persa senza UPS o crash)."
      : "🔄 PC avviato. Ultimo spegnimento pulito.");
  } else if (type === "COMMBAD") {
    await notify(env, "⚠️ Comunicazione con l'UPS persa (cavo USB o driver).");
  } else if (type === "REPLBATT") {
    await notify(env, "🔋 L'UPS segnala che la batteria va sostituita.");
  }
  return json({ ok: true });
}

/* ---------- POST /api/alert (salute: dischi, ecc.) ---------- */
async function alertEvent(req: Request, env: Env) {
  const b = await req.json<any>();
  const node = String(b.node_id ?? env.NODE_ID);
  const kind = String(b.kind ?? ""), subject = String(b.subject ?? "").slice(0, 40);
  const message = String(b.message ?? "").slice(0, 200);
  if (!/^[a-z_]{1,24}$/.test(kind)) return json({ error: "bad kind" }, 400);
  if (b.ok) {
    const dur = await closeIncident(env, node, kind, subject);
    if (dur !== null) await notify(env, `✅ ${message}`);
  } else if (await openIncident(env, node, kind, subject, now(), message)) {
    await notify(env, `⚠️ ${message}`);
  }
  return json({ ok: true });
}

/* ---------- GET /api/telemetry (serie a piccoli grafici: throughput, latenza, perdita) ---------- */
async function telemetry(url: URL, env: Env) {
  const range = url.searchParams.get("range") ?? "1h";
  const cfg: Record<string, [number, number]> = { "1h": [3600, 60], "6h": [21600, 300], "24h": [86400, 900], "7d": [604800, 3600] };
  const [span, step] = cfg[range] ?? cfg["1h"];
  const t = now(), from = t - span;
  const [tr, hl] = await Promise.all([
    env.DB.prepare("SELECT (ts/?1)*?1 AS t, SUM(rx) rx, SUM(tx) tx FROM traffic_samples WHERE ts>=?2 GROUP BY t ORDER BY t")
      .bind(step, from).all<{ t: number; rx: number; tx: number }>(),
    env.DB.prepare("SELECT (ts/?1)*?1 AS t, AVG(latency_ms) lat, MAX(latency_ms) latmax, AVG(loss_pct) loss FROM health_samples WHERE ts>=?2 GROUP BY t ORDER BY t")
      .bind(step, from).all(),
  ]);
  return json({
    range, step, from, to: t,
    traffic: tr.results.map((r) => ({ t: r.t, rx_mbps: (r.rx * 8) / step / 1e6, tx_mbps: (r.tx * 8) / step / 1e6 })),
    health: hl.results,
  });
}

/* ---------- GET /api/energy ---------- */
async function energy(url: URL, env: Env) {
  const range = url.searchParams.get("range") ?? "day";
  const t = now();
  const price = Number(env.PRICE_EUR_KWH) || 0;
  if (range === "day") {
    const r = await env.DB.prepare(
      "SELECT (ts/3600)*3600 AS t, SUM(import_wh) rx, SUM(export_wh) tx FROM energy_samples WHERE ts>=? GROUP BY t ORDER BY t"
    ).bind(t - 86400).all();
    return json({ range, step: 3600, price, series: r.results });
  }
  const days = range === "week" ? 7 : 30;
  const r = await env.DB.prepare(
    "SELECT day AS t, import_wh rx, export_wh tx FROM energy_daily WHERE day>=? ORDER BY day"
  ).bind(day(t - days * 86400)).all();
  return json({ range, step: 86400, price, series: r.results });
}

/* ---------- storico consumi (timer 23:50 sul PC) ---------- */
// POST /api/energy-day  { node_id, days: [{ day, wh, price, hours }] } — una scrittura al giorno
async function energyDay(req: Request, env: Env) {
  const b = await req.json<any>().catch(() => null);
  const rows = Array.isArray(b?.days) ? b.days.slice(0, 400) : [];
  const fallback = Number(env.PRICE_EUR_KWH) || 0, t = now();
  const stmts = rows
    .filter((r: any) => /^\d{4}-\d{2}-\d{2}$/.test(r?.day) && Number.isFinite(r?.wh) && r.wh >= 0)
    .map((r: any) =>
      env.DB.prepare(
        "INSERT INTO energy_log (day, wh, price, hours, saved_at) VALUES (?,?,?,?,?) ON CONFLICT(day) DO UPDATE SET wh=excluded.wh, price=excluded.price, hours=excluded.hours, saved_at=excluded.saved_at"
      ).bind(r.day, r.wh, Number(r.price) > 0 ? Number(r.price) : fallback, Number.isFinite(r.hours) ? r.hours : null, t)
    );
  if (!stmts.length) return json({ error: "nessun giorno valido" }, 400);
  await env.DB.batch(stmts);
  return json({ ok: true, saved: stmts.length });
}

const itNum = (n: number, d: number) => n.toFixed(d).replace(".", ",");
const itDay = (d: string) => d.split("-").reverse().join("/");

// GET /api/energy/history?month=YYYY-MM  (JSON)  e  /api/energy/history.txt?month=YYYY-MM  (download)
async function energyHistory(url: URL, env: Env, txt: boolean) {
  const q = url.searchParams.get("month") ?? "";
  const month = /^\d{4}-\d{2}$/.test(q) ? q : new Date().toLocaleDateString("sv-SE", { timeZone: "Europe/Rome" }).slice(0, 7);
  const [r, y] = await Promise.all([
    env.DB.prepare("SELECT day, wh, price, hours FROM energy_log WHERE day LIKE ? ORDER BY day").bind(month + "-%").all<any>(),
    env.DB.prepare("SELECT DISTINCT substr(day,1,4) AS y FROM energy_log ORDER BY y").all<{ y: string }>(),
  ]);
  if (txt) {
    const body = r.results.map((d) =>
      `${itDay(d.day)} | ${itNum(d.wh / 1000, 2)} kWh | ${itNum((d.wh / 1000) * d.price, 2)} €`).join("\n");
    return new Response(body + (body ? "\n" : ""), {
      headers: {
        "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
        "content-disposition": `attachment; filename="consumi_${month}.txt"`,
      },
    });
  }
  return json({ month, price: Number(env.PRICE_EUR_KWH) || 0, years: y.results.map((x) => Number(x.y)), days: r.results });
}

/* ---------- snapshot (R2) ---------- */
const MAX_SNAP_BYTES = 5 * 1024 * 1024;

function validImageBody(req: Request): boolean {
  const len = Number(req.headers.get("content-length") ?? "0");
  const ct = req.headers.get("content-type") ?? "";
  return len > 0 && len <= MAX_SNAP_BYTES && ct.startsWith("image/");
}

async function snapshot(req: Request, env: Env, cam: string) {
  const key = `snap/${cam}/latest.jpg`;
  if (req.method === "PUT") {
    if (!isCollector(req, env)) return json({ error: "unauthorized" }, 401);
    if (!validImageBody(req)) return json({ error: "body non valido (JPEG max 5 MB)" }, 413);
    await env.SNAPS.put(key, req.body, { httpMetadata: { contentType: "image/jpeg" } });
    return json({ ok: true });
  }
  if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
  const o = await env.SNAPS.get(key);
  if (!o) return json({ error: "no snapshot" }, 404);
  return new Response(o.body, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
}

/* ---------- snapshot eventi (R2) ---------- */
async function eventSnapshotPut(req: Request, env: Env, cam: string) {
  if (!isCollector(req, env)) return json({ error: "unauthorized" }, 401);
  if (!validImageBody(req)) return json({ error: "body non valido (JPEG max 5 MB)" }, 413);
  const ts = now();
  const key = `snap/${cam}/events/${ts}.jpg`;
  await env.SNAPS.put(key, req.body, { httpMetadata: { contentType: "image/jpeg" } });
  return json({ ok: true, key: String(ts) });
}

async function eventSnapshotGet(env: Env, cam: string, ts: string) {
  const o = await env.SNAPS.get(`snap/${cam}/events/${ts}.jpg`);
  if (!o) return json({ error: "no snapshot" }, 404);
  return new Response(o.body, { headers: { "content-type": "image/jpeg", "cache-control": "no-store" } });
}

/* ---------- router ---------- */
export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const p = url.pathname;
    try {
      // Tutte le API richiedono l'app Access specifica, inclusi collector e health.
      if (!hasExpectedAccess(ctx, env)) return json({ error: "Cloudflare Access required" }, 403);

      if (p === "/api/heartbeat" && req.method === "POST")
        return isCollector(req, env) ? heartbeat(req, env) : json({ error: "unauthorized" }, 401);
      if (p === "/api/ingest" && req.method === "POST")
        return isCollector(req, env) ? ingest(req, env) : json({ error: "unauthorized" }, 401);

      if (p === "/api/health") {
        if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
        const n = await env.DB.prepare("SELECT last_seen FROM nodes WHERE id=?").bind(env.NODE_ID).first<{ last_seen: number }>();
        const ok = !!n?.last_seen && now() - n.last_seen <= Number(env.OFFLINE_AFTER_S);
        return new Response(ok ? "ok" : "stale", { status: ok ? 200 : 503, headers: { "cache-control": "no-store" } });
      }

      if (p === "/api/alert" && req.method === "POST")
        return isCollector(req, env) ? alertEvent(req, env) : json({ error: "unauthorized" }, 401);
      if (p === "/api/power-event" && req.method === "POST")
        return isCollector(req, env) ? powerEvent(req, env) : json({ error: "unauthorized" }, 401);
      if (p === "/api/energy-day" && req.method === "POST")
        return isCollector(req, env) ? energyDay(req, env) : json({ error: "unauthorized" }, 401);

      const esnap = p.match(/^\/api\/event-snapshot\/([\w-]{1,32})$/);
      if (esnap && req.method === "POST") return eventSnapshotPut(req, env, esnap[1]);
      const esnapGet = p.match(/^\/api\/event-snapshot\/([\w-]{1,32})\/(\d{1,12})\.jpg$/);
      if (esnapGet && req.method === "GET") return eventSnapshotGet(env, esnapGet[1], esnapGet[2]);

      const snap = p.match(/^\/api\/snapshot\/([\w-]{1,32})$/);
      if (snap) return snapshot(req, env, snap[1]);

      // Le letture sono protette da Cloudflare Access sul dominio (nessun token nel browser).
      if (p === "/api/status") return status(env);
      if (p === "/api/traffic") return traffic(url, env);
      if (p === "/api/devices") return devices(env);
      if (p === "/api/energy") return energy(url, env);
      if (p === "/api/energy/history") return energyHistory(url, env, false);
      if (p === "/api/energy/history.txt") return energyHistory(url, env, true);
      if (p === "/api/telemetry") return telemetry(url, env);

      const live = p.match(/^\/api\/live\/([\w-]{1,32})$/);
      if (live && req.method === "POST") {
        await env.KV.put(`live:${live[1]}`, "1", { expirationTtl: 60 }); // minimo KV = 60s
        return json({ ok: true });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      console.error("homeops route error", p, e);
      return json({ error: "internal error" }, 500);
    }
  },

  // Cron ogni minuto: heartbeat mancante => down + alert; manutenzione oraria
  async scheduled(_ev: ScheduledController, env: Env) {
    const t = now(), limit = Number(env.OFFLINE_AFTER_S);
    const stale = await env.DB.prepare(
      "SELECT id, name, last_seen FROM nodes WHERE last_seen IS NOT NULL AND status NOT IN ('offline','shutdown') AND last_seen < ?"
    ).bind(t - limit).all<{ id: string; name: string; last_seen: number }>();

    for (const n of stale.results) {
      await env.DB.prepare("UPDATE nodes SET status='offline' WHERE id=?").bind(n.id).run();
      if (await openIncident(env, n.id, "node_down", "", n.last_seen, "heartbeat mancante"))
        await notify(env, `🔴 ${n.name}: nessun heartbeat da ${fmtDur(t - n.last_seen)}. Internet o PC Debian offline.`);
    }

    // PC spento per blackout ma mai ripartito: avvisa una volta e passa a offline
    const grace = Number(env.SHUTDOWN_GRACE_S) || 2700;
    const stuck = await env.DB.prepare(
      "SELECT id, name, last_seen FROM nodes WHERE status='shutdown' AND last_seen < ?"
    ).bind(t - grace).all<{ id: string; name: string; last_seen: number }>();
    for (const n of stuck.results) {
      await env.DB.prepare("UPDATE nodes SET status='offline' WHERE id=?").bind(n.id).run();
      await notify(env, `🚨 ${n.name} è spento da ${fmtDur(t - n.last_seen)} e non è ripartito. Se la corrente è tornata: controlla l'UPS, il BIOS (After Power Loss = Power On) o avvialo a mano.`);
    }

    if (new Date().getUTCMinutes() === 0) {
      await env.DB.batch([
        env.DB.prepare("DELETE FROM traffic_samples WHERE ts < ?").bind(t - 14 * 86400),
        env.DB.prepare("DELETE FROM health_samples WHERE ts < ?").bind(t - 30 * 86400),
        env.DB.prepare("DELETE FROM camera_events WHERE ts < ?").bind(t - 90 * 86400),
        env.DB.prepare("DELETE FROM energy_samples WHERE ts < ?").bind(t - 14 * 86400),
        env.DB.prepare("DELETE FROM power_events WHERE ts < ?").bind(t - 365 * 86400),
        env.DB.prepare("DELETE FROM device_traffic_daily WHERE day < ?").bind(day(t - 90 * 86400)),
      ]);
    }
  },
};

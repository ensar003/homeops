import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));
const dashboardRoot = join(projectRoot, "dashboard");
const port = Number(process.env.PORT || 8080);
const host = process.env.HOST || "127.0.0.1";
const scenarios = new Set(["normal", "degraded", "internet-down", "blackout", "camera-offline"]);
let activeScenario = "normal";

const cameraCatalog = [
  { id: "ipcam", name: "IP Cam · Ingresso", source: "ipcam", channel: 1 },
  ...Array.from({ length: 5 }, (_, i) => ({
    id: "dvr-" + (i + 1),
    name: "DVR · Canale " + (i + 1),
    source: "dvr",
    channel: i + 1,
  })),
];

function sendJson(res, data, status = 200) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

function secondsAgo(seconds) {
  return Math.floor(Date.now() / 1000) - seconds;
}

function xmlEscape(value) {
  return String(value).replace(/[&<>"]/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    "\"": "&quot;",
  })[char]);
}

function dayStatus(scenario) {
  const days = Array(60).fill("online");
  if (scenario === "internet-down" || scenario === "blackout") days[0] = "offline";
  else if (scenario === "degraded") days[0] = "degraded";
  days[7] = "degraded";
  days[21] = "offline";
  days[42] = "degraded";
  return days;
}

function currentStatus() {
  const now = Math.floor(Date.now() / 1000);
  const isOffline = activeScenario === "internet-down";
  const isBlackout = activeScenario === "blackout";
  const isDegraded = activeScenario === "degraded";
  const nodeStatus = isBlackout ? "shutdown" : isOffline ? "offline" : isDegraded ? "degraded" : "online";
  const cameras = cameraCatalog.map((camera) => {
    const online = !isBlackout && !(activeScenario === "camera-offline" && camera.id === "dvr-3");
    return { ...camera, online, last_seen: online ? secondsAgo(online ? 8 : 80) : secondsAgo(140) };
  });

  const incidents = [
    {
      id: 4, node_id: "debian-home", kind: "node_down", subject: "",
      started_at: secondsAgo(4 * 86400 + 900), ended_at: secondsAgo(4 * 86400),
      duration_s: 900, details: "interruzione simulata",
    },
    {
      id: 3, node_id: "debian-home", kind: "degraded", subject: "",
      started_at: secondsAgo(2 * 86400 + 300), ended_at: secondsAgo(2 * 86400),
      duration_s: 300, details: "latenza elevata",
    },
    {
      id: 2, node_id: "debian-home", kind: "camera_offline", subject: "dvr-5",
      started_at: secondsAgo(86400 + 240), ended_at: secondsAgo(86400),
      duration_s: 240, details: "camera ripristinata",
    },
  ];
  if (isDegraded) incidents.unshift({
    id: 10, node_id: "debian-home", kind: "degraded", subject: "",
    started_at: secondsAgo(420), ended_at: null, duration_s: null,
    details: "latenza elevata e perdita pacchetti",
  });
  if (isOffline) incidents.unshift({
    id: 11, node_id: "debian-home", kind: "node_down", subject: "",
    started_at: secondsAgo(180), ended_at: null, duration_s: null,
    details: "simulazione Internet non raggiungibile",
  });
  if (isBlackout) incidents.unshift({
    id: 12, node_id: "debian-home", kind: "blackout", subject: "",
    started_at: secondsAgo(960), ended_at: null, duration_s: null,
    details: "UPS a batteria; PC spento nella simulazione",
  });
  if (activeScenario === "camera-offline") incidents.unshift({
    id: 13, node_id: "debian-home", kind: "camera_offline", subject: "dvr-3",
    started_at: secondsAgo(310), ended_at: null, duration_s: null,
    details: "nessuna risposta dal canale",
  });

  const latency = isDegraded ? 318 : isOffline ? null : isBlackout ? null : 22;
  const loss = isDegraded ? 18 : isOffline || isBlackout ? 100 : 0;
  const powerEvents = [
    { ts: secondsAgo(5400), type: "BOOT", details: JSON.stringify({ clean: true }) },
    { ts: secondsAgo(86400 + 1800), type: "ONBATT", details: JSON.stringify({ charge: 89, runtime_s: 1400 }) },
    { ts: secondsAgo(86400 + 1500), type: "ONLINE", details: JSON.stringify({ charge: 91 }) },
  ];
  if (isBlackout) powerEvents.unshift(
    { ts: secondsAgo(960), type: "ONBATT", details: JSON.stringify({ charge: 62, runtime_s: 900 }) },
    { ts: secondsAgo(30), type: "SHUTDOWN", details: JSON.stringify({ charge: 8 }) },
  );

  return {
    now,
    day_status: dayStatus(activeScenario),
    node: {
      id: "debian-home",
      name: "Debian · casa",
      last_seen: isOffline || isBlackout ? secondsAgo(isBlackout ? 1100 : 180) : secondsAgo(8),
      status: nodeStatus,
      latency_ms: latency,
      loss_pct: loss,
      public_ip: isOffline || isBlackout ? null : "93.45.12.8",
      ups: isBlackout
        ? { status: "OB DISCHRG", charge: 8, runtime_s: 110, load: 31, input_v: 0, battery_v: 10.8 }
        : { status: "OL", charge: 100, runtime_s: 2180, load: 27, input_v: 230, battery_v: 13.6 },
      power: { ts: now, power_w: isBlackout ? 0 : 428, voltage: isBlackout ? 0 : 230, phases: { a: 428 } },
      health: {
        pc_ssd: { model: "NVMe demo", passed: true, wear_pct: 4, temp: 38, realloc: 0, media_errors: 0 },
        dvr_hdd: [{ id: "1", name: "HDD 1", status: "ok", capacity_mb: 2000000, free_mb: 610000 }],
      },
    },
    uptime_30d_pct: isOffline ? 99.84 : isBlackout ? 99.81 : 99.94,
    incidents,
    cameras,
    traffic: {
      today: { rx: 38.2e9, tx: 4.1e9 },
      month: { rx: 812e9, tx: 96e9 },
    },
    energy: {
      today: { import_wh: 7640, export_wh: 320 },
      month: { import_wh: 187400, export_wh: 11400 },
      price: 0.25,
    },
    power_events: powerEvents,
    camera_events: [
      { ts: secondsAgo(420), type: "motion", camera_id: "ipcam", name: "IP Cam · Ingresso", snapshot_key: String(secondsAgo(420)) },
      { ts: secondsAgo(3600), type: "motion", camera_id: "dvr-3", name: "DVR · Canale 3", snapshot_key: String(secondsAgo(3600)) },
      { ts: secondsAgo(8600), type: "videoloss", camera_id: "dvr-5", name: "DVR · Canale 5" },
    ],
  };
}

function chartSeries(range, energy = false) {
  const count = range === "day" ? 24 : range === "week" ? 7 : 30;
  const span = range === "day" ? 86400 : count * 86400;
  const now = Math.floor(Date.now() / 1000);
  return Array.from({ length: count }, (_, index) => {
    const wave = 0.55 + Math.abs(Math.sin(index / 3.2)) * 0.65;
    const rx = energy ? (range === "day" ? 240 : 6100) * wave : (range === "day" ? 1.15e9 : 54e9) * wave;
    const tx = energy ? (range === "day" ? 8 : 180) * wave : rx * 0.19;
    return {
      t: now - span + Math.round((index + 1) * span / count),
      rx: Math.round(rx),
      tx: Math.round(tx),
    };
  });
}

function telemetry(range) {
  const config = {
    "1h": [3600, 60],
    "6h": [21600, 300],
    "24h": [86400, 900],
    "7d": [604800, 3600],
  };
  const [span, step] = config[range] || config["1h"];
  const count = Math.min(168, Math.max(24, Math.round(span / step)));
  const now = Math.floor(Date.now() / 1000);
  const isDegraded = activeScenario === "degraded";
  const isOffline = activeScenario === "internet-down" || activeScenario === "blackout";
  const traffic = Array.from({ length: count }, (_, i) => {
    const spike = Math.sin(i / 4) + Math.cos(i / 9);
    return {
      t: now - span + Math.round((i + 1) * span / count),
      rx_mbps: isOffline ? 0 : Math.max(1, 44 + spike * 19),
      tx_mbps: isOffline ? 0 : Math.max(0.5, 8 + Math.sin(i / 6) * 4),
    };
  });
  const health = Array.from({ length: count }, (_, i) => ({
    t: now - span + Math.round((i + 1) * span / count),
    lat: isOffline ? null : isDegraded ? 300 + Math.sin(i) * 28 : 18 + Math.sin(i / 4) * 4,
    latmax: isOffline ? null : isDegraded ? 390 : 32,
    loss: isOffline ? 100 : isDegraded ? 15 + Math.abs(Math.sin(i)) * 4 : 0.2,
  }));
  return { range, step, from: now - span, to: now, traffic, health };
}

// Storico consumi (stessa forma di GET /api/energy/history del Worker); storico finto dal 1 ottobre 2026
function energyHistory(month) {
  const m = /^\d{4}-\d{2}$/.test(month || "") ? month : new Date().toLocaleDateString("sv-SE").slice(0, 7);
  const [y, mo] = m.split("-").map(Number), n = new Date(y, mo, 0).getDate();
  const today = new Date().toLocaleDateString("sv-SE"), days = [];
  for (let d = 1; d <= n; d++) {
    const day = `${m}-${String(d).padStart(2, "0")}`;
    if (day >= today) break;
    if (day < "2026-10-01") continue;
    const r = Math.abs(Math.sin(y * 31 + mo * 7 + d));
    days.push({ day, wh: Math.round((new Date(y, mo - 1, d).getDay() % 6 === 0 ? 11000 : 8000) + r * 5000), price: 0.25, hours: d === 9 ? 48 : 24 });
  }
  return { month: m, price: 0.25, years: [2026], days };
}

function energySeries(range) {
  const count = range === "day" ? 24 : range === "week" ? 7 : 30;
  const span = (range === "day" ? 24 : count) * 3600;
  const now = Math.floor(Date.now() / 1000);
  return {
    range,
    step: range === "day" ? 3600 : 86400,
    price: 0.25,
    series: Array.from({ length: count }, (_, i) => ({
      t: now - span + Math.round((i + 1) * span / count),
      rx: Math.round((range === "day" ? 220 : 5900) * (0.55 + Math.abs(Math.sin(i / 3)))),
      tx: Math.round((range === "day" ? 8 : 140) * (0.35 + Math.abs(Math.cos(i / 4)))),
    })),
  };
}

async function parseBody(req) {
  let body = "";
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 16_384) throw new Error("richiesta troppo grande");
  }
  return JSON.parse(body || "{}");
}

async function route(req, res) {
  const url = new URL(req.url, "http://" + host + ":" + port);
  const path = url.pathname;
  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    let html = await readFile(join(dashboardRoot, "index.html"), "utf8");
    html = html.replace("</body>", '<script src="/local-demo.js"></script></body>');
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }
  if (req.method === "GET" && path === "/local-demo.js") {
    const script = await readFile(join(projectRoot, "local-dev", "local-demo.js"), "utf8");
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(script);
    return;
  }
  const staticFiles = {
    "/sw.js": ["text/javascript", "sw.js"],
    "/manifest.webmanifest": ["application/manifest+json", "manifest.webmanifest"],
    "/icon-192.png": ["image/png", "icon-192.png"],
    "/icon-512.png": ["image/png", "icon-512.png"],
    "/icon-180.png": ["image/png", "icon-180.png"],
  };
  if (req.method === "GET" && staticFiles[path]) {
    const [type, file] = staticFiles[path];
    const buf = await readFile(join(dashboardRoot, file));
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    res.end(buf);
    return;
  }
  if (req.method === "GET" && path === "/api/demo/state") {
    sendJson(res, { scenario: activeScenario, scenarios: Array.from(scenarios) });
    return;
  }
  if (req.method === "POST" && path === "/api/demo/state") {
    const body = await parseBody(req);
    if (!scenarios.has(body.scenario)) {
      sendJson(res, { error: "scenario non valido" }, 400);
      return;
    }
    activeScenario = body.scenario;
    sendJson(res, { ok: true, scenario: activeScenario });
    return;
  }
  if (req.method === "GET" && path === "/api/status") {
    sendJson(res, currentStatus());
    return;
  }
  if (req.method === "GET" && path === "/api/devices") {
    sendJson(res, {
      devices: [
        { mac: "14:AB:C5:21:09:10", ip: "192.168.1.31", hostname: "smart-tv", rx: 21e9, tx: 0.4e9, last_seen: secondsAgo(8) },
        { mac: "14:AB:C5:21:09:11", ip: "192.168.1.12", hostname: "pc-camera", rx: 9e9, tx: 2.2e9, last_seen: secondsAgo(15) },
        { mac: "14:AB:C5:21:09:12", ip: "192.168.1.44", hostname: "iphone", rx: 5e9, tx: 0.8e9, last_seen: secondsAgo(22) },
        { mac: "14:AB:C5:21:09:13", ip: "192.168.1.5", hostname: "debian-home", rx: 2.6e9, tx: 0.7e9, last_seen: secondsAgo(5) },
      ],
    });
    return;
  }
  if (req.method === "GET" && path === "/api/traffic") {
    const range = url.searchParams.get("range") || "day";
    sendJson(res, { range, step: range === "day" ? 3600 : 86400, series: chartSeries(range) });
    return;
  }
  if (req.method === "GET" && path === "/api/telemetry") {
    sendJson(res, telemetry(url.searchParams.get("range") || "1h"));
    return;
  }
  if (req.method === "GET" && path === "/api/energy") {
    sendJson(res, energySeries(url.searchParams.get("range") || "day"));
    return;
  }
  if (req.method === "GET" && path === "/api/energy/history") {
    sendJson(res, energyHistory(url.searchParams.get("month")));
    return;
  }
  if (req.method === "GET" && path === "/api/energy/history.txt") {
    const h = energyHistory(url.searchParams.get("month"));
    const it = (n) => n.toFixed(2).replace(".", ",");
    const body = h.days.map((d) => `${d.day.split("-").reverse().join("/")} | ${it(d.wh / 1000)} kWh | ${it(d.wh / 1000 * d.price)} €`).join("\n");
    res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
      "content-disposition": `attachment; filename="consumi_${h.month}.txt"` });
    res.end(body + (body ? "\n" : ""));
    return;
  }
  if (req.method === "POST" && /^\/api\/live\/[\w-]{1,32}$/.test(path)) {
    console.log("live richiesto per:", path.split("/")[3]);
    sendJson(res, { ok: true, mode: "snapshot-simulato" });
    return;
  }
  const esnap = path.match(/^\/api\/event-snapshot\/([\w-]{1,32})\/(\d{1,12})\.jpg$/);
  if (req.method === "GET" && esnap) {
    const camera = cameraCatalog.find((item) => item.id === esnap[1]);
    const label = xmlEscape(camera ? camera.name : esnap[1]);
    const when = new Date(Number(esnap[2]) * 1000).toLocaleString("it-IT");
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">' +
      '<defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#3a2a2e"/><stop offset="1" stop-color="#0a0708"/></linearGradient></defs>' +
      '<rect width="1280" height="720" fill="url(#sky)"/>' +
      '<circle cx="1050" cy="150" r="70" fill="#a85d6a" opacity=".25"/>' +
      '<path d="M0 520L230 380 420 490 640 300 860 490 1030 360 1280 540V720H0Z" fill="#1c1216"/>' +
      '<path d="M0 590L220 480 450 620 700 410 940 600 1130 470 1280 620V720H0Z" fill="#0d090b"/>' +
      '<path d="M140 630h180v-100h-180zm210 0h140v-160H350zm210 0h190v-120H560zm250 0h170v-190H810z" fill="#201419" stroke="#4d3238" stroke-width="4"/>' +
      '<g fill="#d99a6a" opacity=".75"><path d="M175 560h18v25h-18zm55 0h18v25h-18zm150-45h18v25h-18zm60 0h18v25h-18zm140 45h18v25h-18zm70 0h18v25h-18zm200-75h18v25h-18zm60 0h18v25h-18z"/></g>' +
      '<rect x="36" y="34" width="460" height="54" rx="8" fill="#140a0c" opacity=".88"/>' +
      '<text x="58" y="69" fill="#ffd7dc" font-family="Arial,sans-serif" font-size="21">EVENTO · ' + label + '</text>' +
      '<rect x="36" y="632" width="460" height="48" rx="7" fill="#140a0c" opacity=".85"/>' +
      '<text x="54" y="663" fill="#d8a9b0" font-family="Arial,sans-serif" font-size="17">SIMULAZIONE LOCALE · ' + xmlEscape(when) + '</text></svg>';
    res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" });
    res.end(svg);
    return;
  }
  const snapshot = path.match(/^\/api\/snapshot\/([\w-]{1,32})$/);
  if (req.method === "GET" && snapshot) {
    const camera = cameraCatalog.find((item) => item.id === snapshot[1]);
    if (!camera) {
      sendJson(res, { error: "camera non trovata" }, 404);
      return;
    }
    const label = xmlEscape(camera.name);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720" viewBox="0 0 1280 720">' +
      '<defs><linearGradient id="sky" x2="0" y2="1"><stop stop-color="#29364b"/><stop offset="1" stop-color="#080b12"/></linearGradient></defs>' +
      '<rect width="1280" height="720" fill="url(#sky)"/><circle cx="1000" cy="140" r="72" fill="#8095ad" opacity=".18"/>' +
      '<path d="M0 500L220 360 390 470 620 280 840 470 1010 340 1280 520V720H0Z" fill="#111a28"/>' +
      '<path d="M0 575L210 460 430 600 690 390 920 585 1110 455 1280 600V720H0Z" fill="#090d14"/>' +
      '<path d="M130 620h170v-95h-170zm195 0h130v-155H325zm190 0h180v-115H515zm235 0h165v-185H750z" fill="#161f2b" stroke="#39485d" stroke-width="4"/>' +
      '<g fill="#e1b45b" opacity=".7"><path d="M165 550h18v25h-18zm52 0h18v25h-18zm145-40h18v25h-18zm58 0h18v25h-18zm132 42h18v25h-18zm65 0h18v25h-18zm195-72h18v25h-18zm58 0h18v25h-18z"/></g>' +
      '<rect x="36" y="34" width="322" height="54" rx="8" fill="#05070c" opacity=".82"/>' +
      '<text x="58" y="69" fill="#eef0f6" font-family="Arial,sans-serif" font-size="21">' + label + '</text>' +
      '<rect x="36" y="632" width="292" height="48" rx="7" fill="#05070c" opacity=".8"/>' +
      '<text x="54" y="663" fill="#9ca9bb" font-family="Arial,sans-serif" font-size="17">SIMULAZIONE LOCALE · SNAPSHOT</text>' +
      '<text x="1236" y="672" text-anchor="end" fill="#aab4c2" font-family="monospace" font-size="17">' +
      new Date().toLocaleString("it-IT") + '</text></svg>';
    res.writeHead(200, { "content-type": "image/svg+xml; charset=utf-8", "cache-control": "no-store" });
    res.end(svg);
    return;
  }
  if (req.method === "GET" && path === "/favicon.ico") {
    res.writeHead(204);
    res.end();
    return;
  }
  sendJson(res, { error: "not found" }, 404);
}

const server = createServer((req, res) => {
  route(req, res).catch((error) => {
    console.error("Richiesta non riuscita:", error.message);
    sendJson(res, { error: "errore del server locale" }, 500);
  });
});

server.listen(port, host, () => {
  console.log("HomeOps locale avviato: http://" + host + ":" + port);
  console.log("Dati simulati in memoria · nessun collegamento a Cloudflare o hardware.");
  console.log("Premi Ctrl+C per fermare il server.");
});

server.on("error", (error) => {
  if (error.code === "EADDRINUSE") {
    console.error("La porta " + port + " è già occupata. Chiudi il processo che la usa o imposta PORT=8081.");
  } else {
    console.error("Avvio non riuscito:", error);
  }
  process.exitCode = 1;
});

#!/usr/bin/env python3
"""HomeOps collector — gira sul PC Debian.

- heartbeat ogni 30 s (latenza/jitter/packet loss verso target esterni)
- traffico WAN ogni 60 s: da router via SNMP (consigliato) oppure da interfaccia locale
- dispositivi in LAN (ARP) ogni 60 s
- stato camere via ISAPI (snapshot) ogni 60 s; upload snapshot su R2 via Worker
  (ogni 5 min; ogni ~3 s per le camere per cui la dashboard ha chiesto il "live")
- snapshot degli eventi (motion, videoloss, ...) caricati su R2 con chiave dedicata
  e allegati ai messaggi Telegram dal Worker

Dipendenze: python3-requests, snmp (solo se WAN_SOURCE=snmp).
Configurazione: variabili d'ambiente (vedi collector.env.example).
"""
import json, os, re, socket, subprocess, sys, threading, time, logging
import xml.etree.ElementTree as ET
import requests
from requests.auth import HTTPDigestAuth

log = logging.getLogger("homeops")
logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")

API = os.environ["API_BASE"].rstrip("/")            # https://ops.tuodominio.it/api
TOKEN = os.environ["INGEST_TOKEN"]
CF_ACCESS_CLIENT_ID = os.environ.get("CF_ACCESS_CLIENT_ID", "")
CF_ACCESS_CLIENT_SECRET = os.environ.get("CF_ACCESS_CLIENT_SECRET", "")
if bool(CF_ACCESS_CLIENT_ID) != bool(CF_ACCESS_CLIENT_SECRET):
    raise RuntimeError("CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET must both be set")
NODE_ID = os.environ.get("NODE_ID", "debian-home")
PING_TARGETS = os.environ.get("PING_TARGETS", "1.1.1.1,8.8.8.8").split(",")

WAN_SOURCE = os.environ.get("WAN_SOURCE", "local")  # local | snmp | fritz | upnp
FRITZ_HOST = os.environ.get("FRITZ_HOST", "192.168.178.1")
FRITZ_USER = os.environ.get("FRITZ_USER", "")
FRITZ_PASS = os.environ.get("FRITZ_PASS", "")
WAN_IFACE = os.environ.get("WAN_IFACE", "eth0")     # per local
SNMP_HOST = os.environ.get("SNMP_HOST", "192.168.1.1")
SNMP_COMMUNITY = os.environ.get("SNMP_COMMUNITY", "public")
SNMP_IFINDEX = os.environ.get("SNMP_IFINDEX", "2")  # indice interfaccia WAN sul router

CAM_USER = os.environ.get("CAM_USER", "admin")
CAM_PASS = os.environ.get("CAM_PASS", "")
DVR_HOST = os.environ.get("DVR_HOST", "")
DVR_CHANNELS = int(os.environ.get("DVR_CHANNELS", "8"))   # K1: max 8; imposta solo i canali cablati
IPCAM_HOST = os.environ.get("IPCAM_HOST", "")

SHELLY_HOST = os.environ.get("SHELLY_HOST", "")     # Shelly Pro 3EM (energia)
SHELLY_USER = os.environ.get("SHELLY_USER", "")
SHELLY_PASS = os.environ.get("SHELLY_PASS", "")
UPS_NAME = os.environ.get("UPS_NAME", "")           # es. ups@localhost (NUT); vuoto = nessun UPS
GATEWAY_HOST = os.environ.get("GATEWAY_HOST", "")   # FRITZ!Box: serve per stimare i blackout senza UPS
STARTUP_GRACE_S = int(os.environ.get("STARTUP_GRACE_S", "180"))
SMART_FILE = os.environ.get("SMART_FILE", "/var/lib/homeops-smart/smart.json")
MOTION_NOTIFY = os.environ.get("MOTION_NOTIFY", "1") == "1"            # avvisi Telegram per il movimento
MOTION_COOLDOWN_S = int(os.environ.get("MOTION_COOLDOWN_S", "300"))    # max 1 avviso ogni 5 min per camera
T0 = time.time()
# Storico consumi (python3 collector.py --daily-energy, lanciato dal timer alle 23:50)
CONSUMI_FILE = os.environ.get("CONSUMI_FILE", "/var/lib/homeops/consumi.txt")
DAILY_STATE_FILE = os.environ.get("DAILY_STATE_FILE", "/var/lib/homeops/energy_daily.json")
PRICE_EUR_KWH = float(os.environ.get("PRICE_EUR_KWH", "0.25").replace(",", "."))  # euro/kWh

STATE_FILE = os.environ.get("STATE_FILE", "/var/lib/homeops/state.json")
state = {"outage_start": None}
_fail = {"first": None, "n": 0}
try:
    state.update(json.load(open(STATE_FILE)))
except Exception:
    pass


def save_state():
    try:
        os.makedirs(os.path.dirname(STATE_FILE), exist_ok=True)
        with open(STATE_FILE, "w") as f:
            json.dump(state, f)
    except Exception as e:
        log.debug("state non salvato: %s", e)


_BASE_HEADERS = {"Authorization": f"Bearer {TOKEN}", "User-Agent": "HomeOps collector/1.0"}
if CF_ACCESS_CLIENT_ID:
    _BASE_HEADERS["CF-Access-Client-Id"] = CF_ACCESS_CLIENT_ID
    _BASE_HEADERS["CF-Access-Client-Secret"] = CF_ACCESS_CLIENT_SECRET
_tls = threading.local()


def session():
    """Una requests.Session per thread (le Session non sono thread-safe)."""
    s = getattr(_tls, "s", None)
    if s is None:
        s = requests.Session()
        s.headers.update(_BASE_HEADERS)
        _tls.s = s
    return s


# ---------- rete ----------
def ping(host, count=4):
    """ritorna (avg_ms, jitter_ms, loss_pct)"""
    try:
        out = subprocess.run(["ping", "-c", str(count), "-W", "1", "-q", host],
                             capture_output=True, text=True, timeout=count + 5).stdout
    except Exception:
        return None, None, 100.0
    loss = re.search(r"([\d.]+)% packet loss", out)
    rtt = re.search(r"= [\d.]+/([\d.]+)/[\d.]+/([\d.]+)", out)
    return (float(rtt.group(1)) if rtt else None,
            float(rtt.group(2)) if rtt else None,
            float(loss.group(1)) if loss else 100.0)


def probe_internet():
    res = [ping(h) for h in PING_TARGETS]
    ok = [r for r in res if r[0] is not None]
    if not ok:
        return None, None, 100.0
    lat = sum(r[0] for r in ok) / len(ok)
    jit = sum(r[1] for r in ok) / len(ok)
    loss = sum(r[2] for r in res) / len(res)
    return lat, jit, loss


def public_ip():
    try:
        return requests.get("https://api.ipify.org", timeout=4).text.strip()
    except Exception:
        return None


_fc = {"conn": None}


def fritz():
    if _fc["conn"] is None:
        from fritzconnection import FritzConnection      # apt install python3-fritzconnection
        _fc["conn"] = FritzConnection(address=FRITZ_HOST, user=FRITZ_USER, password=FRITZ_PASS, timeout=8)
    return _fc["conn"]


def fritz_counters():
    """Contatori WAN della FRITZ!Box via TR-064 (64 bit se disponibili, altrimenti 32 bit)."""
    fc = fritz()
    try:
        r = fc.call_action("WANCommonIFC1", "GetAddonInfos")
        if "NewX_AVM_DE_TotalBytesReceived64" in r:
            return int(r["NewX_AVM_DE_TotalBytesReceived64"]), int(r["NewX_AVM_DE_TotalBytesSent64"])
    except Exception:
        _fc["conn"] = None
        raise
    rx = int(fc.call_action("WANCommonIFC1", "GetTotalBytesReceived")["NewTotalBytesReceived"])
    tx = int(fc.call_action("WANCommonIFC1", "GetTotalBytesSent")["NewTotalBytesSent"])
    return rx, tx


def upnp_counters():
    """Contatori WAN via UPnP IGD (miniupnpc: `upnpc -s`). Funziona con molti router senza password,
    se l'UPnP e' attivo sul router. Attenzione: spesso sono contatori a 32 bit (giro ogni 4 GB)."""
    out = subprocess.run(["upnpc", "-s"], capture_output=True, text=True, timeout=15).stdout
    m = re.search(r"Bytes:\s*Sent:\s*(\d+)\s*Received:\s*(\d+)", out, re.I)
    if m:
        return int(m.group(2)), int(m.group(1))
    tx = re.search(r"Total bytes sent:\s*(\d+)", out, re.I)
    rx = re.search(r"Total bytes received:\s*(\d+)", out, re.I)
    if rx and tx:
        return int(rx.group(1)), int(tx.group(1))
    raise RuntimeError("upnpc non riporta i contatori (UPnP disattivo o non supportato)")


def read_counters():
    """(rx_bytes, tx_bytes) cumulativi del WAN."""
    if WAN_SOURCE == "upnp":
        return upnp_counters()
    if WAN_SOURCE == "fritz":
        return fritz_counters()
    if WAN_SOURCE == "snmp":
        def get(oid):
            out = subprocess.run(
                ["snmpget", "-v2c", "-c", SNMP_COMMUNITY, "-Oqv", SNMP_HOST, f"{oid}.{SNMP_IFINDEX}"],
                capture_output=True, text=True, timeout=5).stdout.strip()
            return int(out)
        # ifHCInOctets / ifHCOutOctets (contatori 64 bit)
        return get("1.3.6.1.2.1.31.1.1.1.6"), get("1.3.6.1.2.1.31.1.1.1.10")
    with open("/proc/net/dev") as f:
        for line in f:
            if line.strip().startswith(WAN_IFACE + ":"):
                p = line.split(":")[1].split()
                return int(p[0]), int(p[8])
    raise RuntimeError(f"interfaccia {WAN_IFACE} non trovata")


_prev = {"c": None}


def traffic_delta():
    try:
        rx, tx = read_counters()
    except Exception as e:
        log.warning("contatori non leggibili: %s", e)
        return []
    prev, _prev["c"] = _prev["c"], (rx, tx)
    if not prev:
        return []
    def delta(cur, old):
        if cur >= old:
            return cur - old
        if old > 2**31 and cur < 2**31 and WAN_SOURCE in ("fritz", "upnp"):
            return cur + 2**32 - old                  # wrap del contatore a 32 bit
        return None                                   # reset contatore / reboot del router
    drx, dtx = delta(rx, prev[0]), delta(tx, prev[1])
    if drx is None or dtx is None:
        log.warning("contatori azzerati (reboot del router?): delta ignorato")
        return []
    return [{"iface": "wan", "rx": drx, "tx": dtx}]


def lan_devices():
    """Presenza dispositivi da ARP. I byte per dispositivo richiedono contabilita' sul gateway
    (nftables/ntopng/SNMP del router): qui rx/tx restano 0 finche' non li colleghi."""
    if WAN_SOURCE == "fritz":                       # elenco host dalla FRITZ!Box (include il Wi-Fi)
        try:
            from fritzconnection.lib.fritzhosts import FritzHosts
            return [{"mac": h["mac"], "ip": h.get("ip"), "hostname": h.get("name"), "rx": 0, "tx": 0}
                    for h in FritzHosts(fc=fritz()).get_hosts_info() if h.get("status") and h.get("mac")]
        except Exception as e:
            log.warning("host FRITZ!Box non leggibili: %s", e)
    out = subprocess.run(["ip", "-4", "neigh", "show"], capture_output=True, text=True).stdout
    devs = []
    for line in out.splitlines():
        m = re.match(r"(\S+) dev \S+ lladdr (\S+) .*?(REACHABLE|STALE|DELAY)", line)
        if m:
            ip, mac = m.group(1), m.group(2)
            try:
                host = socket.gethostbyaddr(ip)[0]
            except Exception:
                host = None
            devs.append({"mac": mac, "ip": ip, "hostname": host, "rx": 0, "tx": 0})
    return devs


# ---------- camere (Hikvision ISAPI) ----------
_names = {"m": {}, "t": 0.0}


def dvr_names():
    """Nomi dei canali dal DVR (/ISAPI/System/Video/inputs/channels), cache 1 ora."""
    if not DVR_HOST or time.time() - _names["t"] < 3600:
        return _names["m"]
    try:
        r = requests.get(f"http://{DVR_HOST}/ISAPI/System/Video/inputs/channels",
                         auth=HTTPDigestAuth(CAM_USER, CAM_PASS), timeout=8)
        r.raise_for_status()
        root = ET.fromstring(re.sub(r'\sxmlns="[^"]+"', "", r.text, count=1))
        _names["m"] = {n.findtext("id"): n.findtext("name") for n in root.iter("VideoInputChannel")
                       if n.findtext("id") and n.findtext("name")}
    except Exception as e:
        log.debug("nomi canali DVR non letti: %s", e)
        _names["m"] = {}
    _names["t"] = time.time()
    return _names["m"]


def _cam_by_id(cid):
    for c in camera_list():
        if c["id"] == cid:
            return c
    return None


def camera_list():
    cams = []
    if IPCAM_HOST:
        cams.append({"id": "ipcam", "name": "IP Cam (DS-2CV2Q21FD-IW)", "source": "ipcam",
                     "host": IPCAM_HOST, "channel": 1})
    if DVR_HOST:
        names = dvr_names()
        for ch in range(1, DVR_CHANNELS + 1):
            cams.append({"id": f"dvr-{ch}", "name": names.get(str(ch)) or f"DVR · Canale {ch}", "source": "dvr",
                         "host": DVR_HOST, "channel": ch})
    return cams


def fetch_snapshot(cam):
    """JPEG da ISAPI. Canale ISAPI: <n>01 = main stream, <n>02 = sub stream."""
    url = f"http://{cam['host']}/ISAPI/Streaming/channels/{cam['channel']}01/picture"
    r = requests.get(url, auth=HTTPDigestAuth(CAM_USER, CAM_PASS), timeout=6)
    if r.status_code == 200 and r.headers.get("content-type", "").startswith("image"):
        return r.content
    raise RuntimeError(f"HTTP {r.status_code}")


def check_cameras():
    status = []
    for cam in camera_list():
        try:
            fetch_snapshot(cam)
            online = True
        except Exception:
            online = False
        if not online and time.time() - T0 < STARTUP_GRACE_S:
            continue          # appena avviato (dopo un blackout): DVR/camere possono essere ancora in avvio
        status.append({k: cam[k] for k in ("id", "name", "source", "channel")} | {"online": online})
    return status


live_cams = set()
_last_snap = {}


def upload_snapshots():
    for cam in camera_list():
        interval = 3 if cam["id"] in live_cams else 300
        if time.time() - _last_snap.get(cam["id"], 0) < interval:
            continue
        _last_snap[cam["id"]] = time.time()
        try:
            img = fetch_snapshot(cam)
            session().put(f"{API}/snapshot/{cam['id']}", data=img, headers={"content-type": "image/jpeg"}, timeout=10)
        except Exception as e:
            log.debug("snapshot %s: %s", cam["id"], e)


# ---------- energia (Shelly Pro 3EM) ----------
def shelly_read():
    """Legge Shelly.GetStatus. Supporta profilo trifase (em:0 / emdata:0) e monofase (em1:N / em1data:N)."""
    auth = HTTPDigestAuth(SHELLY_USER, SHELLY_PASS) if SHELLY_USER else None
    st = requests.get(f"http://{SHELLY_HOST}/rpc/Shelly.GetStatus", auth=auth, timeout=4).json()
    if "em:0" in st:
        em, ed = st["em:0"], st.get("emdata:0", {})
        volts = [em.get(f"{p}_voltage") for p in "abc"]
        volts = [v for v in volts if v]
        return {"power_w": em.get("total_act_power"), "voltage": max(volts) if volts else None,
                "phases": {p: em.get(f"{p}_act_power") for p in "abc"},
                "import_wh": ed.get("total_act"), "export_wh": ed.get("total_act_ret")}
    ch = [st[k] for k in sorted(st) if k.startswith("em1:")]
    chd = [st[k] for k in sorted(st) if k.startswith("em1data:")]
    if not ch:
        raise RuntimeError("nessun componente EM nella risposta")
    return {"power_w": sum(c.get("act_power") or 0 for c in ch),
            "voltage": max((c.get("voltage") or 0) for c in ch) or None,
            "phases": {"abc"[i]: c.get("act_power") for i, c in enumerate(ch[:3])},
            "import_wh": sum(c.get("total_act_energy") or 0 for c in chd),
            "export_wh": sum(c.get("total_act_ret_energy") or 0 for c in chd)}


_pe = {"v": None}


def energy_delta():
    """Wh prelevati/immessi dall'ultima lettura (i contatori di Shelly sono persistenti)."""
    if not SHELLY_HOST:
        return None
    try:
        r = shelly_read()
    except Exception as e:
        log.warning("Shelly non leggibile: %s", e)
        return None
    if r["import_wh"] is None:
        return None
    cur = (r["import_wh"], r["export_wh"] or 0)
    prev, _pe["v"] = _pe["v"], cur
    if not prev:
        return None
    di, de = cur[0] - prev[0], cur[1] - prev[1]
    di = di if di >= 0 else cur[0]                    # reset contatore
    de = de if de >= 0 else cur[1]
    return {"import_wh": round(di, 3), "export_wh": round(de, 3),
            "power_w": r["power_w"], "voltage": r["voltage"], "phases": r["phases"]}


# ---------- storico consumi giornaliero (timer systemd alle 23:50) ----------
def _it_num(x, d):
    return f"{x:.{d}f}".replace(".", ",")


def daily_energy():
    """Eseguito una volta al giorno (homeops-energy-daily.timer, 23:50 ora locale).
    Consumo del giorno = contatore Shelly ora - contatore all'esecuzione precedente.
    Aggiunge una riga a CONSUMI_FILE e la invia al Worker (tabella energy_log).
    Gli invii falliti restano in coda nel file di stato e si ritentano la sera dopo."""
    st = {"last_wh": None, "last_ts": None, "pending": []}
    try:
        st.update(json.load(open(DAILY_STATE_FILE)))
    except Exception:
        pass

    def save():
        os.makedirs(os.path.dirname(DAILY_STATE_FILE), exist_ok=True)
        tmp = DAILY_STATE_FILE + ".tmp"
        with open(tmp, "w") as f:
            json.dump(st, f)
        os.replace(tmp, DAILY_STATE_FILE)

    today = time.strftime("%Y-%m-%d")               # data locale: il PC deve stare su Europe/Rome
    cur = None
    if SHELLY_HOST:
        for i in range(5):                          # Shelly a volte non risponde: ritenta per ~2 min
            try:
                cur = shelly_read()["import_wh"]
                if cur is not None:
                    break
            except Exception as e:
                log.warning("consumi: Shelly non leggibile (%s), tentativo %d/5", e, i + 1)
            time.sleep(30)
    if cur is None:
        log.error("consumi: nessuna lettura dallo Shelly, giorno %s non registrato", today)
    else:
        last, already = st["last_wh"], any(p["day"] == today for p in st["pending"])
        try:
            already = already or any(l.startswith(today[8:] + "/" + today[5:7] + "/" + today[:4])
                                     for l in open(CONSUMI_FILE, encoding="utf-8"))
        except FileNotFoundError:
            pass
        if already:
            log.info("consumi: %s già registrato", today)
        elif last is None:
            log.info("consumi: prima esecuzione, salvo il contatore di partenza (%.0f Wh)", cur)
        elif cur < last:
            log.warning("consumi: contatore Shelly azzerato (%.0f < %.0f), giorno %s saltato", cur, last, today)
        else:
            wh = cur - last
            hours = round((time.time() - st["last_ts"]) / 3600, 1) if st["last_ts"] else 24.0
            row = {"day": today, "wh": round(wh, 1), "price": PRICE_EUR_KWH, "hours": hours}
            line = (f"{today[8:]}/{today[5:7]}/{today[:4]} | {_it_num(wh / 1000, 2)} kWh | "
                    f"{_it_num(wh / 1000 * PRICE_EUR_KWH, 2)} €")
            if hours > 26:
                line += f" | {_it_num(hours, 0)} h (PC spento alle 23:50 dei giorni precedenti)"
            os.makedirs(os.path.dirname(CONSUMI_FILE), exist_ok=True)
            with open(CONSUMI_FILE, "a", encoding="utf-8") as f:
                f.write(line + "\n")
            st["pending"].append(row)
            log.info("consumi: %s", line)
        if not already or last is None:
            st["last_wh"], st["last_ts"] = cur, time.time()
        save()

    # invio al Worker (anche delle righe rimaste in coda dalle sere precedenti)
    for i in range(5):
        if not st["pending"]:
            break
        try:
            session().post(f"{API}/energy-day", json={"node_id": NODE_ID, "days": st["pending"]},
                           timeout=15).raise_for_status()
            log.info("consumi: inviati %d giorni al Worker", len(st["pending"]))
            st["pending"] = []
            save()
        except Exception as e:
            log.warning("consumi: invio al Worker fallito (%s), tentativo %d/5", e, i + 1)
            time.sleep(60)


# ---------- UPS (NUT) e blackout ----------
def ups_read():
    if not UPS_NAME:
        return None
    try:
        out = subprocess.run(["upsc", UPS_NAME], capture_output=True, text=True, timeout=5).stdout
    except Exception:
        return None
    v = dict(l.split(": ", 1) for l in out.splitlines() if ": " in l)
    if not v:
        return None

    def f(k):
        try:
            return float(v[k])
        except Exception:
            return None
    return {"status": v.get("ups.status"), "charge": f("battery.charge"), "runtime_s": f("battery.runtime"),
            "load": f("ups.load"), "input_v": f("input.voltage"), "battery_v": f("battery.voltage")}


def post_power_event(kind, details):
    try:
        session().post(f"{API}/power-event", json={"node_id": NODE_ID, "type": kind, "details": details}, timeout=8)
    except Exception as e:
        log.warning("power-event %s fallito: %s", kind, e)


_mains = {"fails": 0, "since": None}


def mains_watch():
    """Senza UPS con dati: stima il blackout se Shelly (non protetto) sparisce mentre il gateway risponde."""
    if UPS_NAME or not (SHELLY_HOST and GATEWAY_HOST):
        return
    shelly_ok = ping(SHELLY_HOST, count=1)[0] is not None
    if shelly_ok:
        if _mains["since"]:
            post_power_event("ONLINE", {"inferred": True})
            _mains["since"] = None
        _mains["fails"] = 0
        return
    if ping(GATEWAY_HOST, count=1)[0] is None:
        return                                   # manca anche il gateway: non si puo' concludere
    _mains["fails"] += 1
    if _mains["fails"] >= 4 and not _mains["since"]:       # ~40 s
        _mains["since"] = time.time()
        post_power_event("ONBATT", {"inferred": True})


# ---------- allarmi di salute (con memoria dello stato: avvisa solo ai cambi) ----------
_al = {}


def set_alert(kind, subject, ok, message):
    key = (kind, subject)
    prev = _al.get(key)
    if prev is None and ok:
        _al[key] = True
        return
    if prev == ok:
        return
    try:
        session().post(f"{API}/alert", json={"node_id": NODE_ID, "kind": kind, "subject": subject,
                                             "ok": ok, "message": message}, timeout=8).raise_for_status()
        _al[key] = ok
    except Exception as e:
        log.warning("alert %s fallito: %s", kind, e)


def _num(x):
    try:
        return int(float(x))
    except Exception:
        return 0


BAD_HDD = {"error", "offline", "smartfailed", "unformatted", "mismatch", "notexist"}


def dvr_storage():
    """Stato dei dischi del DVR (ISAPI /ContentMgmt/Storage). Il DVR sovrascrive le registrazioni piu'
    vecchie quando e' pieno: spazio libero basso e' NORMALE, si segnalano solo gli stati di guasto."""
    if not DVR_HOST:
        return None
    r = requests.get(f"http://{DVR_HOST}/ISAPI/ContentMgmt/Storage",
                     auth=HTTPDigestAuth(CAM_USER, CAM_PASS), timeout=8)
    r.raise_for_status()
    root = ET.fromstring(re.sub(r'\sxmlns="[^"]+"', "", r.text, count=1))
    out = []
    for h in root.iter("hdd"):
        g = lambda t: (h.findtext(t) or "").strip()
        out.append({"id": g("id"), "name": g("hddName"), "status": g("status"),
                    "capacity_mb": _num(g("capacity")), "free_mb": _num(g("freeSpace"))})
    return out


def pc_disk_health():
    """Legge il JSON di smartctl scritto dal servizio root homeops-smart (il collector non ha accesso al disco)."""
    try:
        d = json.load(open(SMART_FILE))
        age = time.time() - os.path.getmtime(SMART_FILE)
    except Exception:
        return None
    wear = realloc = media = None
    nv = d.get("nvme_smart_health_information_log")
    if nv:
        wear, media = nv.get("percentage_used"), nv.get("media_errors")
    else:
        for a in (d.get("ata_smart_attributes") or {}).get("table", []):
            if a.get("id") == 5:
                realloc = (a.get("raw") or {}).get("value")
            if a.get("id") in (177, 231, 233) and wear is None:
                wear = 100 - int(a.get("value", 100))      # valore normalizzato: 100 = nuovo
    return {"model": d.get("model_name"), "passed": (d.get("smart_status") or {}).get("passed"),
            "temp": (d.get("temperature") or {}).get("current"), "wear_pct": wear,
            "realloc": realloc, "media_errors": media,
            "hours": (d.get("power_on_time") or {}).get("hours"), "age_s": int(age)}


def check_health():
    h = {}
    pc = pc_disk_health()
    if pc:
        h["pc_ssd"] = pc
        bad = (pc["passed"] is False or (pc["wear_pct"] or 0) >= 90
               or (pc["media_errors"] or 0) > 0 or (pc["realloc"] or 0) > 0)
        set_alert("disk_pc", "ssd", not bad,
                  f"SSD del PC Debian: {'tutto ok' if not bad else 'problema rilevato (SMART)'}"
                  f" (usura {pc['wear_pct']}%, {pc['temp']} C)")
    try:
        hdds = dvr_storage()
    except Exception as e:
        log.debug("storage DVR: %s", e)
        hdds = None
    if hdds is not None:
        h["dvr_hdd"] = hdds
        for d in hdds:
            bad = d["status"].lower() in BAD_HDD
            set_alert("dvr_hdd", d["id"] or "hdd", not bad,
                      f"Disco {d['name'] or d['id']} del DVR: stato '{d['status']}'")
        if not hdds:
            set_alert("dvr_hdd", "none", False, "Il DVR non vede nessun disco")
        else:
            set_alert("dvr_hdd", "none", True, "Il DVR vede di nuovo il disco")
    if h:
        try:
            session().post(f"{API}/ingest", json={"node_id": NODE_ID, "health": h}, timeout=10)
        except Exception as e:
            log.warning("salute non inviata: %s", e)


# ---------- eventi camere (ISAPI alertStream) ----------
EVT_MAP = {"VMD": "motion", "videoloss": "videoloss", "shelteralarm": "tamper", "linedetection": "linedetection",
           "fielddetection": "fielddetection", "diskfull": "diskfull", "diskerror": "diskerror", "PIR": "pir"}
_ev_last, _ev_notified = {}, {}


def handle_event(host, xml):
    t = re.search(r"<eventType>([^<]+)</eventType>", xml)
    st = re.search(r"<eventState>([^<]+)</eventState>", xml)
    if not t or t.group(1) == "heartBeat" or (st and st.group(1) != "active"):
        return
    etype = EVT_MAP.get(t.group(1), t.group(1).lower())
    ch = re.search(r"<(?:dynChannelID|channelID)>(\d+)</", xml)
    if IPCAM_HOST and host == IPCAM_HOST:
        cam = "ipcam"
    else:
        cam = f"dvr-{int(ch.group(1))}" if ch else None
    if etype == "diskerror":
        set_alert("dvr_hdd", "events", False, "Il DVR segnala un errore del disco")
    now = time.time()
    key = (cam, etype)
    if now - _ev_last.get(key, 0) < 30:
        return
    _ev_last[key] = now
    name = {c["id"]: c["name"] for c in camera_list()}.get(cam, cam or "DVR")
    notify = etype in ("tamper", "videoloss", "diskerror")
    if not notify and MOTION_NOTIFY and now - _ev_notified.get(cam, 0) > MOTION_COOLDOWN_S:
        notify = True
    if notify and etype not in ("tamper", "videoloss", "diskerror"):
        _ev_notified[cam] = now
    snap_key = None
    if cam:
        try:
            c = _cam_by_id(cam)
            if c:
                img = fetch_snapshot(c)
                r = session().post(f"{API}/event-snapshot/{cam}", data=img,
                                   headers={"content-type": "image/jpeg"}, timeout=10)
                if r.status_code == 200:
                    snap_key = r.json().get("key")
        except Exception as e:
            log.debug("snapshot evento %s: %s", cam, e)
        _last_snap[cam] = 0                   # forza subito un nuovo snapshot per questa camera
    try:
        session().post(f"{API}/ingest", json={"node_id": NODE_ID, "events": [{
            "camera_id": cam or "dvr", "camera_name": name, "type": etype, "ts": int(now),
            "notify": notify, "snapshot_key": snap_key}]}, timeout=8)
    except Exception as e:
        log.warning("evento non inviato: %s", e)


def alert_stream(host):
    url = f"http://{host}/ISAPI/Event/notification/alertStream"
    end = b"</EventNotificationAlert>"
    while True:
        try:
            with requests.get(url, auth=HTTPDigestAuth(CAM_USER, CAM_PASS), stream=True, timeout=(8, 90)) as r:
                r.raise_for_status()
                log.info("stream eventi connesso: %s", host)
                buf = b""
                for chunk in r.iter_content(chunk_size=1024):
                    buf += chunk
                    while True:
                        j = buf.find(end)
                        if j == -1:
                            break
                        i = buf.rfind(b"<EventNotificationAlert", 0, j)
                        if i != -1:
                            handle_event(host, buf[i:j + len(end)].decode("utf-8", "ignore"))
                        buf = buf[j + len(end):]
                    if len(buf) > 500_000:
                        buf = buf[-50_000:]
        except Exception as e:
            log.warning("stream eventi %s interrotto: %s", host, e)
        time.sleep(10)


def start_event_listeners():
    for host in {h for h in (DVR_HOST, IPCAM_HOST) if h}:
        threading.Thread(target=alert_stream, args=(host,), daemon=True, name=f"events-{host}").start()


# ---------- invio ----------
def watch_link():
    """Ogni 5 s: un ping a ciascun target. Dopo 2 fallimenti consecutivi (tutti i target) segna
    l'inizio dell'interruzione al PRIMO fallimento. La fine la chiude send_heartbeat() al ripristino."""
    if any(ping(h, count=1)[0] is not None for h in PING_TARGETS):
        _fail.update(first=None, n=0)
        return
    _fail["n"] += 1
    _fail["first"] = _fail["first"] or time.time()
    if _fail["n"] >= 2 and state["outage_start"] is None:
        state["outage_start"] = _fail["first"]
        save_state()
        log.warning("interruzione Internet rilevata")


def send_heartbeat():
    lat, jit, loss = probe_internet()
    if lat is None:   # internet giu': non si puo' inviare, ci pensa il cron del Worker
        if state["outage_start"] is None:
            state["outage_start"] = time.time(); save_state()
        log.warning("internet non raggiungibile (loss=%s%%)", loss)
        return
    payload = {"node_id": NODE_ID, "latency_ms": lat, "jitter_ms": jit, "loss_pct": loss,
               "public_ip": public_ip()}
    ups = ups_read()
    if ups:
        payload["ups"] = ups
    start = state["outage_start"]
    if start:
        payload["outage"] = {"started_at": int(start), "ended_at": int(time.time())}
    try:
        r = session().post(f"{API}/heartbeat", json=payload, timeout=8)
        r.raise_for_status()
        live_cams.clear()
        live_cams.update(r.json().get("live", []))
        if start:                       # azzera solo se il Worker ha ricevuto il report
            state["outage_start"] = None; save_state()
            log.info("interruzione di %d s segnalata", int(time.time() - start))
    except Exception as e:
        log.warning("heartbeat fallito: %s", e)


_sent = {"dev": None, "cam": None, "at": 0.0}


def send_ingest():
    """Traffico ed energia ogni minuto. Dispositivi e camere solo se cambiano (o ogni 10 min):
    riduce le scritture D1 (piano gratuito: 100.000/giorno)."""
    payload = {"node_id": NODE_ID, "traffic": traffic_delta()}
    en = energy_delta()
    if en:
        payload["energy"] = en
    devs = sorted(lan_devices(), key=lambda d: d["mac"])
    cams = check_cameras()
    force = time.time() - _sent["at"] > 600
    dh = json.dumps([(d["mac"], d["ip"], d["hostname"]) for d in devs])
    ch = json.dumps([(c["id"], c["online"]) for c in cams])
    if force or dh != _sent["dev"]:
        payload["devices"] = devs
    if force or ch != _sent["cam"]:
        payload["cameras"] = cams
    try:
        session().post(f"{API}/ingest", json=payload, timeout=15).raise_for_status()
        _sent["dev"], _sent["cam"] = dh, ch
        if force:
            _sent["at"] = time.time()
    except Exception as e:
        log.warning("ingest fallito: %s", e)


def every(seconds, fn):
    def loop():
        while True:
            t0 = time.time()
            try:
                fn()
            except Exception:
                log.exception("job %s", fn.__name__)
            time.sleep(max(1, seconds - (time.time() - t0)))
    threading.Thread(target=loop, daemon=True, name=fn.__name__).start()


if __name__ == "__main__":
    if "--daily-energy" in sys.argv:            # job una tantum del timer homeops-energy-daily
        daily_energy()
        sys.exit(0)
    log.info("collector avviato (%s, WAN=%s)", NODE_ID, WAN_SOURCE)
    traffic_delta()                 # inizializza i contatori
    every(5, watch_link)
    every(600, check_health)
    start_event_listeners()
    every(10, mains_watch)
    every(30, send_heartbeat)
    every(60, send_ingest)
    every(2, upload_snapshots)
    while True:
        time.sleep(3600)

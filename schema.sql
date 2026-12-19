-- HomeOps — schema Cloudflare D1
-- Applica con: wrangler d1 execute homeops --file=schema.sql --remote

CREATE TABLE IF NOT EXISTS nodes (
  id          TEXT PRIMARY KEY,               -- es. 'debian-home'
  name        TEXT NOT NULL,
  last_seen   INTEGER,                        -- epoch secondi dell'ultimo heartbeat
  status      TEXT NOT NULL DEFAULT 'unknown',-- online | degraded | offline | shutdown | unknown
  latency_ms  REAL,
  loss_pct    REAL,
  public_ip   TEXT,
  ups         TEXT,                           -- JSON ultimo stato UPS (NUT)
  power       TEXT,                           -- JSON ultima lettura Shelly
  health      TEXT                            -- JSON salute: SSD del PC, dischi DVR
);

-- Un campione al minuto (l'heartbeat "vivo" sta solo in nodes, per risparmiare scritture)
CREATE TABLE IF NOT EXISTS health_samples (
  node_id    TEXT NOT NULL,
  ts         INTEGER NOT NULL,                -- arrotondato al minuto
  latency_ms REAL,
  jitter_ms  REAL,
  loss_pct   REAL,
  status     TEXT,
  PRIMARY KEY (node_id, ts)
) WITHOUT ROWID;

-- Downtime e anomalie: aperta finche' ended_at IS NULL
CREATE TABLE IF NOT EXISTS incidents (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id     TEXT NOT NULL,
  kind        TEXT NOT NULL,                  -- node_down | degraded | camera_offline | blackout | disk_pc | dvr_hdd
  subject     TEXT NOT NULL DEFAULT '',       -- es. id camera
  started_at  INTEGER NOT NULL,
  ended_at    INTEGER,
  duration_s  INTEGER,
  details     TEXT
);
CREATE INDEX IF NOT EXISTS idx_incidents_open ON incidents(node_id, kind, subject) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_incidents_time ON incidents(started_at DESC);

-- Traffico: delta di byte per minuto (per il grafico "oggi") ...
CREATE TABLE IF NOT EXISTS traffic_samples (
  node_id TEXT NOT NULL,
  iface   TEXT NOT NULL,                      -- 'wan' o nome interfaccia
  ts      INTEGER NOT NULL,                   -- minuto
  rx      INTEGER NOT NULL DEFAULT 0,         -- download (byte nel minuto)
  tx      INTEGER NOT NULL DEFAULT 0,         -- upload
  PRIMARY KEY (node_id, iface, ts)
) WITHOUT ROWID;

-- ... e totali giornalieri (settimana/mese/storico, mai potati)
CREATE TABLE IF NOT EXISTS traffic_daily (
  node_id TEXT NOT NULL,
  iface   TEXT NOT NULL,
  day     TEXT NOT NULL,                      -- YYYY-MM-DD (UTC)
  rx      INTEGER NOT NULL DEFAULT 0,
  tx      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, iface, day)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS device_traffic_daily (
  day      TEXT NOT NULL,
  mac      TEXT NOT NULL,
  ip       TEXT,
  hostname TEXT,
  rx       INTEGER NOT NULL DEFAULT 0,
  tx       INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER,
  PRIMARY KEY (day, mac)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS cameras (
  id        TEXT PRIMARY KEY,                 -- 'ipcam' | 'dvr-1' ... 'dvr-8'
  name      TEXT NOT NULL,
  source    TEXT NOT NULL,                    -- 'ipcam' | 'dvr'
  channel   INTEGER,
  online    INTEGER NOT NULL DEFAULT 0,
  last_seen INTEGER
);

CREATE TABLE IF NOT EXISTS camera_events (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  camera_id    TEXT NOT NULL,
  ts           INTEGER NOT NULL,
  type         TEXT NOT NULL,                 -- motion | videoloss | tamper | linedetection ...
  snapshot_key TEXT                           -- chiave R2
);
CREATE INDEX IF NOT EXISTS idx_events_cam ON camera_events(camera_id, ts DESC);

-- Energia (Shelly Pro 3EM): Wh nel minuto, e totali giornalieri
CREATE TABLE IF NOT EXISTS energy_samples (
  ts        INTEGER PRIMARY KEY,              -- minuto
  import_wh REAL NOT NULL DEFAULT 0,          -- prelevata dalla rete
  export_wh REAL NOT NULL DEFAULT 0           -- immessa (fotovoltaico)
);
CREATE TABLE IF NOT EXISTS energy_daily (
  day       TEXT PRIMARY KEY,                 -- YYYY-MM-DD (UTC)
  import_wh REAL NOT NULL DEFAULT 0,
  export_wh REAL NOT NULL DEFAULT 0
);

-- Storico consumi: una riga al giorno scritta dal timer delle 23:50 sul PC (anche in consumi.txt).
-- Giorno = data locale (Europe/Rome); il prezzo e' quello valido quel giorno.
CREATE TABLE IF NOT EXISTS energy_log (
  day      TEXT PRIMARY KEY,                  -- YYYY-MM-DD (ora italiana)
  wh       REAL NOT NULL,                     -- Wh prelevati dalle 23:50 precedenti
  price    REAL NOT NULL DEFAULT 0,           -- euro/kWh
  hours    REAL,                              -- ore coperte (>24 se il PC era spento la sera prima)
  saved_at INTEGER NOT NULL
) WITHOUT ROWID;

-- Eventi di alimentazione: ONBATT | ONLINE | LOWBATT | SHUTDOWN | BOOT | COMMBAD | REPLBATT
CREATE TABLE IF NOT EXISTS power_events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT NOT NULL,
  ts      INTEGER NOT NULL,
  type    TEXT NOT NULL,
  details TEXT
);
CREATE INDEX IF NOT EXISTS idx_power_events_ts ON power_events(ts DESC);

INSERT OR IGNORE INTO nodes (id, name) VALUES ('debian-home', 'Debian — casa');

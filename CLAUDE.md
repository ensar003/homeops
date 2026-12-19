# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

HomeOps monitors a home network (WAN traffic, Internet outages), energy (Shelly Pro 3EM), UPS/blackouts (NUT) and Hikvision cameras (DVR + IP cam), as a self-hosted replacement for Hik-Connect. All docs, comments, UI strings and Telegram messages are in **Italian**; reply to the user in Italian and keep that convention in new code. `HANDOFF.md` is the running project state (hardware decisions, open questions, planned improvements); read it before starting larger work, and update it when decisions change.

Nothing has been tested against real hardware or a real Cloudflare deployment (NUT with the EPYC NEON UPS, Shelly, Hikvision ISAPI, D1/KV/R2). Treat ISAPI paths/fields and UPS driver settings as unverified.

## Commands

There is no package.json, build step, linter or test suite. Everything runs as-is.

- Local demo (no hardware, no Cloudflare; needs Node.js 20+, no npm install): `.\run-local.ps1`, then open http://127.0.0.1:8080. Same as `node local-dev/server.mjs` (`PORT`/`HOST` env vars override).
- Collector syntax check: `python -m py_compile collector/collector.py` (it reads `API_BASE`/`INGEST_TOKEN` from the environment at import time, so it cannot be imported without them).
- Schema check: `sqlite3 :memory: < schema.sql`.
- Worker deploy and D1 schema (run from this folder; full procedure in `CLOUDFLARE.md`):
  - `npx wrangler@latest d1 execute homeops --remote --file=./schema.sql --config=./worker/wrangler.toml`
  - `npx wrangler@latest deploy --config=worker/wrangler.toml`
  - Secrets via `wrangler secret put` only: `INGEST_TOKEN`, `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`. Never put secrets in `wrangler.toml`.
- Dashboard deploy: Cloudflare Pages project `homeops` is connected to GitHub and publishes `dashboard/` on every push to `main` (live at `ops.cerkeziservizi.it`, behind Access). What is actually configured on Cloudflare, and what is still missing, is recorded in `docs/cloudflare-setup.md`.

## Architecture

Four pieces, all talking through the Worker's `/api/*` JSON contract:

1. **`collector/collector.py`** (Debian PC, systemd `homeops-collector`, config from `/etc/homeops/collector.env`, example in `deploy/collector.env.example`). One process, one daemon thread per periodic job started by `every(seconds, fn)` in `__main__`: `watch_link` 5 s, `mains_watch` 10 s, `send_heartbeat` 30 s, `send_ingest` 60 s, `upload_snapshots` 2 s, `check_health` 600 s, plus one long-lived `alertStream` listener thread per Hikvision host. HTTP goes through `session()`, which keeps one `requests.Session` per thread (Sessions aren't thread-safe), so use it instead of a shared session. Every request carries both a Cloudflare Access Service Token (`CF-Access-Client-*`) and `Authorization: Bearer INGEST_TOKEN`. Outage start is persisted in `STATE_FILE` (`/var/lib/homeops/state.json`) and reported on the first heartbeat that succeeds after Internet returns; it is cleared only after the Worker accepts it. The heartbeat response returns the list of cameras the dashboard is watching "live" (`live_cams`), which raises that camera's snapshot upload rate from every 300 s to every 3 s.
2. **`worker/src/index.ts`** (single-file Cloudflare Worker, routed only at `ops.<domain>/api/*`, `workers_dev = false`). Bindings: `DB` (D1), `KV` (`live:<cam>` flags, 60 s TTL), `SNAPS` (R2, private snapshots). **Every route first requires `ctx.access` with an audience matching `ACCESS_AUD`**; write routes (heartbeat, ingest, alert, power-event, snapshot/event-snapshot uploads) additionally require the Bearer token (`isCollector`, constant-time compare). Read routes rely on Access alone (no token in the browser). The `scheduled` cron (every minute) marks nodes offline after `OFFLINE_AFTER_S` without a heartbeat and opens a `node_down` incident, alerts once if a node stays `shutdown` past `SHUTDOWN_GRACE_S`, and prunes old samples on the hour. Telegram notifications go out from here, not from the collector.
3. **`dashboard/`** (static PWA, single `index.html` with inline CSS/JS, no framework). `const API = ""` means same-origin `/api`. If an API call fails, it falls back to built-in `demo()` data and shows a demo banner. `sw.js` is network-first for the shell and never caches `/api/`; bump `CACHE` when shell assets change.
4. **`local-dev/server.mjs`**: zero-dependency Node server that serves `dashboard/`, injects `local-demo.js` (scenario selector toolbar) into the HTML, and mocks the read APIs (`/api/status`, `/devices`, `/traffic`, `/telemetry`, `/energy`, snapshots) plus `/api/demo/state` for the scenarios `normal | degraded | internet-down | blackout | camera-offline`. **When you change an API response shape in the Worker, update the mock and the dashboard's `demo()` data to match.**

Shell scripts in `deploy/` (`bootcheck.sh`, `nut/upssched-cmd`, `smart-check.sh`) also post to the Worker with curl (`/power-event`, or write `/var/lib/homeops-smart/smart.json` that the collector reads). They live outside the collector so power events can still be reported during shutdown and boot.

### Data model and constraints (`schema.sql`)

- Incidents are open while `ended_at IS NULL`, keyed by `(node_id, kind, subject)`. Kinds: `node_down | degraded | camera_offline | blackout | disk_pc | dvr_hdd`. Node status: `online | degraded | offline | shutdown | unknown`.
- Minute samples (`traffic_samples`, `health_samples`, `energy_samples`) are pruned by the cron; `*_daily` tables keep history.
- **D1 free-tier write budget (100k/day) is a design constraint:** the live heartbeat only updates `nodes`; devices and cameras are sent only on change or every 10 min (`_sent` hashing in `send_ingest`). Target is ~20k writes/day. Keep new features within this.
- WAN traffic source is chosen by `WAN_SOURCE` = `local | snmp | fritz (TR-064) | upnp (upnpc -s)`; counters are deltas with 32-bit wrap handling. Per-device bytes are not available (device table shows presence only).

### Deliberate design decisions (don't undo without asking)

- Live video stays on the LAN (go2rtc) or a VPN; remotely only snapshots via R2. Streaming video through the Worker/Tunnel risks violating Cloudflare's ToS.
- No API route is exempt from Access (including `/api/health`); the R2 bucket stays private.
- Internet-down alerts must come from the Worker cron (the PC can't reach anything during an outage).
- Motion alerts are rate-limited per camera (`MOTION_COOLDOWN_S`); tamper/video-loss always alert. DVR "disk almost full" is not an alert (it overwrites old recordings).

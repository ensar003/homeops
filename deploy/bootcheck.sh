#!/bin/bash
# /opt/homeops/bootcheck.sh — all'avvio segnala "PC avviato" e se l'ultimo spegnimento era pulito.
# Il flag viene creato da systemd in ExecStop (solo in uno shutdown regolare); se manca = spegnimento brusco.
set -u
. /etc/homeops/collector.env
FLAG=/var/lib/homeops-boot/clean_shutdown
clean=false
[ -f "$FLAG" ] && clean=true
rm -f "$FLAG"

body=$(printf '{"node_id":"%s","type":"BOOT","details":{"clean":%s}}' "${NODE_ID:-debian-home}" "$clean")
for _ in $(seq 1 24); do          # fino a ~2 minuti: la rete puo' essere ancora in avvio
  curl -fsS -m 8 -X POST "$API_BASE/power-event" \
    -H "authorization: Bearer $INGEST_TOKEN" -H 'content-type: application/json' \
    -H "CF-Access-Client-Id: ${CF_ACCESS_CLIENT_ID:-}" -H "CF-Access-Client-Secret: ${CF_ACCESS_CLIENT_SECRET:-}" \
    -d "$body" >/dev/null 2>&1 && exit 0
  sleep 5
done
logger -t homeops "bootcheck: evento BOOT non inviato"
exit 0

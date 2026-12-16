#!/bin/bash
# /opt/homeops/smart-check.sh — eseguito come root da homeops-smart.timer; il collector legge solo il JSON.
out=/var/lib/homeops-smart/smart.json
dev=$(smartctl --scan | awk 'NR==1{print $1}')
[ -n "$dev" ] || exit 0
smartctl -j -a "$dev" > "$out.tmp" 2>/dev/null   # smartctl esce con codici != 0 anche per semplici avvisi
mv "$out.tmp" "$out" && chmod 644 "$out"
exit 0

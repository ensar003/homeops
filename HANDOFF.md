# HomeOps – Handoff (riprendi da qui in un'altra sessione)

## Obiettivo
Web + Mobile app per: monitorare consumi/traffico di rete di casa, allarme "internet down", gestire telecamere Hikvision (sostituto di Hik-Connect). Collector su PC Debian, backend Cloudflare (Workers + D1 + KV + R2 + Cron, Access, Tunnel opzionale). UI dark stile Starlink (#000000 / #090A0F), con look "telemetria" moderno (grafici area small-multiple). Richiesta originale: docs/richiesta-originale.txt.

## Hardware / decisioni
- PC: Lenovo ThinkCentre M910q (i5 6a gen, 256GB SSD, 8GB), Debian. In acquisto (~170 EUR).
- DVR: Hikvision DS-7108HUHI-K1 (8 canali max, 5MP, H.265). Gia' in possesso; 5 telecamere esterne via cavo (modelli da identificare) + IP cam DS-2CV2Q21FD(-IW) via LAN.
- UPS: EPYC NEON 650VA/360W line-interactive. In acquisto (~74 EUR). NUT: modello non in HCL; probabile OEM Cyber Power (usbhid-ups, controllare lsusb) o protocollo Megatec (nutdrv_qx). Da verificare soprattutto offdelay/ondelay (POWER.md test 3). Riferimento: issue NUT #2362.
- Energia: Shelly Pro 3EM 120A V2 (Gen2, LAN+WiFi, tre pinze). In acquisto (~130 EUR). Casa MONOFASE: profilo monofase sul dispositivo. API RPC /rpc/Shelly.GetStatus (em:0/emdata:0) compatibile con il collector; preferire il cavo LAN al Wi-Fi.
- Router/modem in Macedonia: Tenda, etichetta fotografata = "N300 · Setup Router" (famiglia Tenda N300/N301: 10/100, 2.4GHz, no SNMP, no TR-064). L'utente lo cita come "AAE460" (nessun modello Tenda con questo nome): da confermare con foto leggibile. UPnP IGD da verificare con upnpc -s. FRITZ!Box 4050 = alternativa (TR-064, contatori 64 bit, gigabit) SOLO se upnpc non espone contatori o se la linea supera i 100 Mbps.
- Tutto sulla stessa rete. Acquisti in corso; verifica in loco a fine mese.

## Stato deploy (dicembre 2026)
- Dominio cerkeziservizi.it gestito da Cloudflare (registrar resta Register.it). Dashboard su Pages (progetto `homeops`, da GitHub `main`) all'indirizzo https://ops.cerkeziservizi.it, protetta da Cloudflare Access (solo il proprietario, codice via email).
- Worker/D1/KV/R2 e collector NON ancora pubblicati: si fanno sulla workstation definitiva. Route e ACCESS_AUD gia' in worker/wrangler.toml.
- Dettagli, verifiche e passi mancanti: docs/cloudflare-setup.md.

## Architettura
- Collector -> Worker: heartbeat ogni 30s; Cron ogni minuto segna offline dopo OFFLINE_AFTER_S=90; il collector misura le cadute localmente (ping 5s, 2 fallimenti) e riporta inizio/fine esatti al ripristino (state: /var/lib/homeops/state.json).
- Incident kinds: node_down, degraded, camera_offline, blackout, disk_pc, dvr_hdd. Node status: online/degraded/offline/shutdown.
- Traffico WAN: WAN_SOURCE = local | snmp | fritz (TR-064) | upnp (upnpc -s). Gestione wrap 32 bit. Il PC vede solo il proprio traffico: il router deve esporre i contatori. Traffico per-device non disponibile via FRITZ (solo presenza).
- Hikvision ISAPI (digest): snapshot, event-snapshot (R2), storage, alertStream. Video live: go2rtc in LAN; da remoto solo snapshot (R2) o VPN (Tailscale/WireGuard) – video via Cloudflare Tunnel/Worker = rischio ToS.
- Energia: Shelly RPC /rpc/Shelly.GetStatus.
- Storico consumi (dic 2026): timer systemd 23:50 ora locale -> `collector.py --daily-energy` -> riga in /var/lib/homeops/consumi.txt + POST /api/energy-day -> tabella D1 `energy_log` (giorno = data italiana, prezzo salvato per riga). Letture: GET /api/energy/history?month=YYYY-MM e /api/energy/history.txt. Sezione "Storico consumi" nella pagina Energia. Persistent=false voluto (un recupero all'avvio darebbe la data sbagliata). Da applicare: schema.sql su D1 e deploy del Worker.
- UPS/blackout: NUT + upsmon + upssched (timer 900s a batteria -> fsd), killpower/offdelay/ondelay, BIOS "After Power Loss: Power On" + WoL, unit bootcheck, watchdog, journald persistente. Budget scritture D1 ~20k/giorno con invii differenziali (limite free 100k).
- SMART via timer root -> /var/lib/homeops-smart/smart.json.

## Inventario file (tutti in questo pacchetto)
- schema.sql (D1; verificato con sqlite)
- worker/wrangler.toml, worker/src/index.ts (sintassi verificata; rotte: heartbeat, ingest, power-event, alert, status, traffic, devices, energy, telemetry, health, snapshot, event-snapshot, live; cron)
- collector/collector.py (py_compile OK, logica testata con mock)
- dashboard/ (Command, Rete, Camere, Energia; look "business Starlink": topbar con stato, tab orizzontali, grafici ad area con tooltip; PWA con manifest+service worker+icone; miniature eventi; demo data se /api non disponibile con banner di avviso; JS verificato)
- deploy/ (collector.env.example, service systemd, bootcheck, smart, go2rtc, cloudflared, system/, nut/)
- README.md (setup, router/FRITZ/UPnP, health checks, limiti), POWER.md (runbook blackout, 4 test, BIOS)
- docs/ (richiesta originale, riferimento grafico, foto etichetta Tenda, screenshot, cloudflare-setup.md = registro della configurazione Cloudflare)
NON testato su hardware reale: NUT con la NEON, deploy Cloudflare reale, Shelly, Hikvision reale.

## Da chiarire (quando sei in Macedonia)
1. Modello reale del modem: l'etichetta fotografata sembra dire "N300 · Setup Router" (Tenda N300/N301); "AAE460" non corrisponde a nessun modello Tenda noto. Foto leggibile dell'etichetta del modem e di un eventuale ONT del provider.
2. IP WAN del Tenda (pannello a 192.168.0.1): privato => c'e' un modem/ONT del provider davanti (doppio NAT); pubblico => e' lui il gateway.
3. Output di `sudo apt install miniupnpc && upnpc -s`: mostra "Bytes sent/received"? Se si', WAN_SOURCE=upnp funziona; altrimenti serve la FRITZ!Box.
4. Velocita' della linea (contratto): se supera i 100 Mbps, la Tenda N300/N301 (10/100) e' il collo di bottiglia: FRITZ!Box consigliata a prescindere dai contatori.
5. Foto etichetta modem/ONT del provider.
6. Compatibilita' NUT della NEON 650 e supporto ritardo di ripartenza (POWER.md test 3).
7. Rilevamento movimento: VMD canale per canale sul DVR (menu Hikvision), motion detection sulla IP cam.
8. Contatore: la casa e' davvero monofase? (configura il profilo dello Shelly Pro 3EM di conseguenza).

## Migliorie aperte
Verifica JWT Cloudflare Access nel Worker; Shelly Plug per power-cycle automatico del modem; tema chiaro / vista mobile compatta; periodo in parallelo con Hik-Connect; backup config/immagine SSD; hardening (disattivare UPnP dopo il test, cambiare password di default); Web Push per le notifiche sul telefono; digest giornaliero Telegram; export/backup periodico di D1; test automatizzati (pytest + smoke dashboard).

## Prompt di ripresa (incolla nella nuova sessione, allegando lo zip)
"Riprendo il progetto HomeOps. Estrai lo zip allegato e leggi HANDOFF.md, README.md e POWER.md. Il codice in worker/, collector/, dashboard/ e deploy/ e' gia' scritto. Rispondi in italiano. Prossimo passo: [scrivi qui, es. 'ho le info dalla Macedonia: ...' oppure 'procedi con la verifica JWT di Cloudflare Access' oppure 'trasforma la dashboard in PWA']."

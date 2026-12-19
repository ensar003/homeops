# HomeOps — rete, anomalie e telecamere

```
 Router ──SNMP──┐
 Hikvision ─────┤  PC Debian (sempre acceso)
 IP cam / DVR   │  ├─ collector.py (systemd)   ── HTTPS in uscita ──┐
   ISAPI/RTSP ──┤  ├─ go2rtc (live in LAN)                          │
                └─ └─ cloudflared (opzionale, solo admin)           ▼
                                                   Cloudflare Worker (/api/*)
   Cron 1 min: heartbeat mancante? ─► alert Telegram     ├─ D1  (metriche, incidenti)
                                                         ├─ KV  (flag "live")
 Web (Pages) / Mobile (Expo) ◄── Cloudflare Access ◄─────┴─ R2  (snapshot)
```

## Setup rapido
1. Segui [CLOUDFLARE.md](CLOUDFLARE.md) per creare Pages, Access, D1, KV, R2 e distribuire il Worker in modo protetto.
2. Debian: `apt install python3-requests python3-fritzconnection snmp iputils-ping`, copia `collector.py` in `/opt/homeops/`, `collector.env.example` in `/etc/homeops/collector.env`, unit systemd in `/etc/systemd/system/`, poi `systemctl enable --now homeops-collector`.
3. Telegram (opzionale): crea il bot con @BotFather e ricava il chat id; configura i relativi segreti del Worker come descritto in `CLOUDFLARE.md`.

## Consumi di rete: quale router?
Prova prima il router che hai già, dal PC Debian: `sudo apt install miniupnpc && upnpc -s`. Se vedi i byte inviati/ricevuti, usa `WAN_SOURCE=upnp`
(il router deve essere il gateway, e l'UPnP attivo). La Tenda N300/N301 non espone SNMP: per lei l'unica strada è proprio `upnpc -s`. Altrimenti prova SNMP o una FRITZ!Box (sotto). Il router deve comunque essere il primo dispositivo dopo l'ONT.

## FRITZ!Box (consumi di rete)
La FRITZ!Box deve essere il **gateway** (il router che sta davanti a tutta la rete); l'AX3 va usato solo come Wi-Fi/switch.
1. Interfaccia FRITZ!Box → Sistema → Utenti FRITZ!Box: crea l'utente `homeops` con la sola autorizzazione *Impostazioni FRITZ!Box*.
2. Rete domestica → Rete → Impostazioni di rete: abilita *Consenti accesso per applicazioni* (TR-064).
3. In `collector.env`: `WAN_SOURCE=fritz`, `FRITZ_HOST`, `FRITZ_USER`, `FRITZ_PASS`.
Il collector legge i contatori WAN (64 bit) e l'elenco host. I byte per singolo dispositivo non sono esposti da TR-064: la tabella dispositivi mostra presenza, non consumi.

## Energia (Shelly Pro 3EM) e UPS
- Shelly: assegnagli un IP fisso, inserisci `SHELLY_HOST` nel collector. Per una casa monofase usa il profilo *monofase* del Pro 3EM (impostazione del dispositivo); `PRICE_EUR_KWH` in `wrangler.toml` serve per i costi stimati.
- **Storico consumi giornaliero:** ogni sera alle 23:50 il timer `homeops-energy-daily` aggiunge una riga a `/var/lib/homeops/consumi.txt` (`19/12/2026 | 11,83 kWh | 2,96 €`) e la invia al Worker (tabella `energy_log`, una scrittura al giorno). La pagina Energia mostra lo storico per anno e mese e scarica il `.txt` del mese.
  Installazione: `sudo timedatectl set-timezone Europe/Rome`, aggiungi `PRICE_EUR_KWH` (uguale a `wrangler.toml`) in `/etc/homeops/collector.env`, poi `sudo cp deploy/homeops-energy-daily.{service,timer} /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now homeops-energy-daily.timer`. Prova subito con `sudo systemctl start homeops-energy-daily` e `journalctl -u homeops-energy-daily`.
  La **prima esecuzione** salva solo il contatore di partenza: la prima riga compare la sera dopo. Ogni giorno va dalle 23:50 alle 23:50; se il PC era spento alle 23:50 il consumo finisce nella riga successiva (con le ore coperte indicate). Se Internet manca, la riga resta nel file e viene inviata al Worker la sera dopo.
- UPS, blackout, spegnimento pulito e riavvio automatico: vedi **POWER.md** (installazione NUT, BIOS, test).

## Controlli di salute ed eventi camere
- **SSD del PC:** `sudo apt install smartmontools`, poi `sudo install -m755 deploy/smart-check.sh /opt/homeops/ && sudo cp deploy/homeops-smart.{service,timer} /etc/systemd/system/ && sudo systemctl enable --now homeops-smart.timer`. Avviso se SMART fallisce, usura >= 90%, errori media o settori riallocati.
- **Disco del DVR:** letto via ISAPI (`/ISAPI/ContentMgmt/Storage`). Si avvisa solo per stati di guasto: il DVR sovrascrive le registrazioni vecchie quando è pieno, quindi poco spazio libero è normale.
- **Eventi (movimento, manomissione, perdita video, errore disco):** il collector resta collegato al flusso `alertStream` del DVR e della IP cam. Movimento: max 1 avviso ogni 5 minuti per camera (`MOTION_NOTIFY`, `MOTION_COOLDOWN_S`); quando notifica, allega lo snapshot dell'evento (R2) al messaggio Telegram e lo mostra nella dashboard. Manomissione e perdita video avvisano sempre.
- Non provati su un DVR reale: se la tua versione di firmware usa percorsi o campi diversi, guarda `journalctl -u homeops-collector` e mandami l'errore. Sulle camere analogiche (DVR DS-7108HUHI-K1, 8 canali) il rilevamento movimento è il VMD del DVR, canale per canale; sulla IP cam è lato camera: attiva il rilevamento nelle rispettive impostazioni Hikvision.

## Punti da sapere
- Il PC Debian vede solo il proprio traffico: per i consumi di tutta la rete serve il router (SNMP sul WAN, se supportato) o un gateway/mirror con ntopng. Il traffico per dispositivo richiede lo stesso.
- Se Internet cade, il PC non può avvisare: è il Cron del Worker a notare l'heartbeat mancante (allarme dopo ~2,5 min).
- Video: la dashboard mostra snapshot (5 min a riposo, ~3 s quando apri una camera). Il live continuo resta in LAN o via VPN: instradare video dal tunnel/Worker rischia di violare i termini Cloudflare.
- Free tier D1 (100.000 scritture/giorno): con heartbeat ogni 30 s, traffico/energia ogni minuto e dispositivi/camere inviati solo quando cambiano (o ogni 10 min) si resta attorno a 20.000 al giorno. R2: snapshot a riposo ≈ 3.000 scritture/giorno.
- Le API del Worker verificano l'audience dell'app Cloudflare Access; il collector usa un Service Token Access e il proprio token Bearer.
- La PWA è inclusa (manifest + service worker + icone): installabile dal browser mobile ("Aggiungi a schermata Home") e utilizzabile offline per la shell. Le notifiche push (Web Push) non sono ancora attive.
## Prova locale (senza hardware o Cloudflare)
1. Apri PowerShell nella cartella homeops ed esegui `.\run-local.ps1` (richiede Node.js 20+; non serve npm né installare pacchetti).
2. Apri `http://127.0.0.1:8080`.
3. Usa il selettore in alto per provare gli scenari di rete degradata, Internet non raggiungibile, blackout/UPS e camera offline.
4. Ferma il server con `Ctrl+C`.

Il server locale espone solo `127.0.0.1`, conserva lo scenario in memoria e restituisce dati fittizi compatibili con le API della dashboard. Non contatta il Worker Cloudflare, Telegram, router, Shelly o telecamere. Gli scenari e gli snapshot sono simulati; il collector e le integrazioni hardware vanno configurati a parte.

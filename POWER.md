# Blackout, UPS e riavvio automatico — guida

## Cosa deve stare sull'UPS
L'UPS (650 VA / 360 W, 2 prese) deve alimentare almeno: **PC Debian, modem/ONT del provider e FRITZ!Box**.
Con una ciabatta su una presa dell'UPS ci stanno tutti (consumo totale tipico decine di watt, ben sotto 360 W).
Se modem o FRITZ!Box restano senza corrente, durante un blackout Internet cade e gli avvisi non partono.
Lo **Shelly NON va sull'UPS**: sparendo dalla rete aiuta a riconoscere il blackout.

## Cosa succede, per scenario
| Scenario | Comportamento |
|---|---|
| Blackout breve (< 15 min) | Il PC resta acceso a batteria. Avviso "mancanza di corrente" e poi "corrente tornata" con la durata. |
| Blackout lungo (> 15 min) o batteria quasi scarica | `upsmon` spegne il PC in modo pulito (SHUTDOWN: avviso Telegram). A fine spegnimento l'UPS taglia l'uscita e la riaccende al ritorno della rete. |
| Ritorno della corrente | L'UPS rialimenta il PC, il BIOS lo avvia (After Power Loss = Power On), systemd avvia collector, cloudflared e go2rtc. `bootcheck` segnala "PC avviato" e se lo spegnimento era pulito. |
| Corrente persa senza UPS / UPS scarico di colpo | Al riavvio `bootcheck` segnala "spegnimento NON pulito". ext4 recupera col journal; il watchdog riavvia se il sistema si blocca. |
| PC spento ma mai ripartito | Dopo 45 min il Worker avvisa "non è ripartito". |
| UPS senza dati (cavo/driver) | Il collector stima il blackout (Shelly sparito + gateway raggiungibile) e avvisa, ma **non** spegne il PC da solo. |

## Installazione (Debian)
```bash
sudo apt install nut curl
sudo lsusb                      # l'UPS deve comparire (EPYC NEON 650: spesso appare come "Cyber Power")
sudo nut-scanner -U             # suggerisce il driver (usbhid-ups oppure nutdrv_qx; vedi deploy/nut/ups.conf)
sudo cp deploy/nut/{nut.conf,ups.conf,upsd.conf,upsd.users,upsmon.conf,upssched.conf,upssched-cmd} /etc/nut/
sudo nano /etc/nut/ups.conf     # driver giusto + offdelay/ondelay
sudo nano /etc/nut/upsd.users /etc/nut/upsmon.conf      # stessa password in entrambi
sudo chown root:nut /etc/nut/*; sudo chmod 640 /etc/nut/upsd.users /etc/nut/upsmon.conf; sudo chmod 755 /etc/nut/upssched-cmd
printf 'API_BASE=https://ops.tuodominio.it/api\nINGEST_TOKEN=IL_TUO_TOKEN\nNODE_ID=debian-home\nCF_ACCESS_CLIENT_ID=IL_CLIENT_ID\nCF_ACCESS_CLIENT_SECRET=IL_CLIENT_SECRET\n' | sudo tee /etc/nut/homeops-notify.env
sudo chown root:nut /etc/nut/homeops-notify.env; sudo chmod 640 /etc/nut/homeops-notify.env
sudo systemctl enable --now nut-driver-enumerator nut-server nut-monitor   # i nomi dei servizi variano un po' tra versioni
upsc ups@localhost              # deve mostrare battery.charge, ups.status ecc.
```
Verifica anche che esista l'hook di spegnimento dell'UPS (`ls /lib/systemd/system-shutdown/nutshutdown`): senza di esso l'UPS non riceve l'ordine di tagliare l'uscita e il riavvio automatico dopo un blackout lungo non scatta.

Poi:
```bash
sudo install -m755 deploy/bootcheck.sh /opt/homeops/bootcheck.sh
sudo cp deploy/homeops-bootcheck.service deploy/homeops-collector.service /etc/systemd/system/
sudo mkdir -p /etc/systemd/system.conf.d /etc/systemd/journald.conf.d
sudo cp deploy/system/watchdog.conf /etc/systemd/system.conf.d/
sudo cp deploy/system/journald-persistent.conf /etc/systemd/journald.conf.d/persistent.conf
sudo systemctl daemon-reload && sudo systemctl enable --now homeops-bootcheck homeops-collector
sudo cloudflared service install <TOKEN>    # parte da solo al boot
```

## BIOS del ThinkCentre M910q (tasto F1 all'avvio)
- **Power → After Power Loss → Power On** (il percorso esatto può variare con la versione del BIOS)
- **Wake on LAN: abilitato** (serve come via di scampo: la FRITZ!Box può inviare il pacchetto di risveglio)
- Disabilita *Enhanced Power Saving Mode* se presente (può impedire il Wake on LAN da spento)

## Test prima di fidarti (fai tutti e quattro)
1. **Lettura:** `upsc ups@localhost` mostra carica, autonomia, carico.
2. **Blackout breve:** stacca la spina dell'UPS dalla parete, attendi l'avviso "mancanza di corrente", ririattaccala: avviso "corrente tornata".
3. **Spegnimento e ripartenza completi:** con l'UPS collegato alla rete, `sudo upsmon -c fsd`. Il PC si spegne, l'UPS taglia l'uscita dopo `offdelay`, la riaccende dopo `ondelay` e il PC riparte da solo con avviso "PC avviato. Ultimo spegnimento pulito". Se non riparte: l'UPS (o il driver) non supporta il ritorno ritardato; in quel caso dimmelo, ci sono alternative.
4. **Autonomia reale:** stacca la spina e annota `battery.runtime` nel tempo con il carico vero. Regola il timer `900` in `upssched.conf`: deve lasciare margine ben sopra il tempo di spegnimento (~1 minuto). La batteria si degrada: ripeti il test ogni anno.

## Cosa NON è garantito
- Un blackout con UPS a batteria scarica *non* tagliato dal software (cavo USB staccato, driver fermo) finisce comunque in spegnimento brusco: ext4 e il watchdog riducono il rischio, non lo azzerano.
- Se il PC viene spento e la rete torna prima che l'UPS tagli l'uscita, senza il ritorno ritardato dell'UPS il PC resta spento (nessun evento di perdita di corrente per il BIOS). Il test 3 serve a escluderlo.

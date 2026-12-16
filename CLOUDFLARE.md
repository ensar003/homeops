# HomeOps su Cloudflare: configurazione e deploy

Questa guida prepara il dashboard e l'API HomeOps su Cloudflare. Il browser accede al dashboard tramite Pages; il Worker gestisce `/api/*`; D1 conserva metriche ed eventi, KV lo stato live e R2 gli snapshot. Cloudflare Access protegge il sito e l'API. Il collector Debian autentica ogni richiesta sia con un Service Token Access sia con il token applicativo `INGEST_TOKEN`.

## Dati da avere a portata di mano

- Un dominio aggiunto a Cloudflare e con stato **Active**. Useremo `ops.<TUO-DOMINIO>`; sostituisci `<TUO-DOMINIO>` con il dominio reale, ad esempio `casa.it`.
- L'indirizzo email che userai per entrare nel dashboard.
- Node.js e npm sul PC da cui farai il deploy.
- Accesso al PC Debian per installare poi le credenziali del collector.

Non inserire segreti in `wrangler.toml`, nel codice o in Git. I comandi `wrangler secret put` li salvano come segreti del Worker.

## 1. Crea e pubblica il dashboard Pages

1. Nel pannello Cloudflare apri **Workers & Pages → Create application → Pages → Direct Upload**.
2. Dai al progetto il nome `homeops-dashboard` e carica la cartella `dashboard/` contenuta in questo pacchetto. Il sito avrà anche l'indirizzo predefinito `homeops-dashboard.pages.dev`.
3. Apri **Custom domains → Set up a custom domain** e inserisci `ops.<TUO-DOMINIO>`.
4. Completa l'attivazione e attendi che il dominio risulti **Active**. Se il dominio è già una zona Cloudflare, il record DNS viene creato durante questa procedura.

Completa prima l'associazione del custom domain, poi crea l'app Access che lo protegge: Pages deve verificare il dominio e il certificato prima che Access intercetti le richieste.

## 2. Proteggi anche gli indirizzi Pages predefiniti

Il custom domain sarà protetto al punto 3. Proteggi anche `pages.dev`, così il link predefinito o un link di anteprima non diventa una via alternativa al dashboard:

1. Nel progetto Pages apri **Settings → General → Enable access policy** per attivare Access sulle anteprime.
2. Apri **Zero Trust → Access controls → Applications**. Cloudflare crea l'applicazione per le anteprime Pages; aprila e scegli **Configure**.
3. Per proteggere anche il dominio di produzione `homeops-dashboard.pages.dev`, modifica il Public hostname dell'app: rimuovi il wildcard (`*`) dal campo **Subdomain**, salva e rinomina l'app se richiesto. Imposta una policy **Allow** con la tua email esatta.
4. Torna in **Pages → Settings → General** e abilita di nuovo l'access policy per le anteprime, se l'operazione precedente l'ha disattivata. Verifica in Access che ci siano una protezione per `homeops-dashboard.pages.dev` e una per le anteprime.

Questi passaggi seguono la procedura Cloudflare per proteggere sia `*.pages.dev` sia gli URL di anteprima. Le pagine ufficiali sono linkate in fondo alla guida.

## 3. Crea l'app Cloudflare Access per il dominio principale

1. In **Zero Trust → Access controls → Applications**, seleziona **Add an application → Self-hosted** (in alcune schermate è indicato come **Self-hosted and private**).
2. Nome: `HomeOps`. Come hostname pubblico inserisci `ops.<TUO-DOMINIO>` senza limitare il percorso: vogliamo proteggere sia la pagina sia `/api/*`.
3. Nelle impostazioni di autenticazione abilita **One-time PIN** via email, se non hai già un metodo di accesso configurato.
4. Aggiungi una policy **Allow** che include soltanto il tuo indirizzo email. Evita `Everyone` e non creare policy **Bypass**.
5. Crea un Service Token da **Zero Trust → Access controls → Service credentials → Service Tokens**. Chiamalo `HomeOps Debian`, imposta una scadenza che ricorderai di rinnovare e genera il token. Copia subito **Client ID** e **Client Secret**: Cloudflare mostra il secret una sola volta.
6. Torna nell'app Access `HomeOps` e aggiungi una policy con azione **Service Auth**, includendo soltanto il Service Token `HomeOps Debian`.
7. Nell'applicazione `HomeOps`, copia l'**AUD tag** (audience) e inseriscilo nel file `worker/wrangler.toml` al posto di `INSERISCI_ACCESS_AUD`.

L'app `HomeOps` avrà quindi due ingressi autorizzati: il tuo account via email per browser/dashboard e il Service Token per il collector. Non escludere `/api/health` o altre API da Access. Il collector richiede entrambe le credenziali: il Service Token Access e `INGEST_TOKEN`.

## 4. Crea D1, KV e R2

Apri PowerShell nella cartella `homeops` di questo pacchetto, poi autentica Wrangler:

```powershell
npx wrangler@latest login
```

Crea le tre risorse remote. L'opzione `--jurisdiction eu` limita la collocazione dei dati supportati all'Unione Europea; scegli questa opzione quando crei ciascuna risorsa, perché la giurisdizione non si cambia dopo la creazione.

```powershell
npx wrangler@latest d1 create homeops --jurisdiction eu
npx wrangler@latest kv namespace create homeops-live --jurisdiction eu
npx wrangler@latest r2 bucket create homeops-snapshots --jurisdiction eu
```

Se non vuoi impostare la giurisdizione UE, rimuovi `--jurisdiction eu` da tutti e tre i comandi. Dai risultati copia i valori nei punti corrispondenti di `worker/wrangler.toml`:

- `d1_databases`: `database_id` ricevuto da D1; lascia `database_name = "homeops"` e `binding = "DB"`.
- `kv_namespaces`: `id` ricevuto da KV; lascia `binding = "KV"`.
- `r2_buckets`: il bucket deve chiamarsi `homeops-snapshots`; lascia `binding = "SNAPS"`.

Il bucket R2 deve restare privato: non abilitare l'URL pubblico `r2.dev` e non collegare il bucket a un dominio pubblico. Le immagini vengono lette dal Worker dopo il controllo Access.

## 5. Imposta dominio e schema nel Worker

In `worker/wrangler.toml` sostituisci il dominio d'esempio in `routes` con il tuo dominio. Esempio per `casa.it`:

```toml
routes = [{ pattern = "ops.casa.it/api/*", zone_name = "casa.it" }]
```

La riga `ACCESS_AUD` deve contenere l'AUD tag dell'app `HomeOps`, senza spazi aggiuntivi. Controlla che database e namespace abbiano gli ID creati al punto precedente e che `workers_dev = false` resti impostato. Il Worker sarà servito soltanto dal custom domain.

Carica lo schema sul D1 remoto:

```powershell
npx wrangler@latest d1 execute homeops --remote --file=./schema.sql --config=./worker/wrangler.toml
```

## 6. Aggiungi i segreti e distribuisci il Worker

Genera un token applicativo casuale sul PC, annotalo in un password manager e inserisci lo stesso valore sia nel Worker sia nel collector. Non inviarlo in chat:

```powershell
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Dalla cartella `homeops`, registra il token nel Worker. Wrangler chiederà il valore in modo interattivo:

```powershell
npx wrangler@latest secret put INGEST_TOKEN --config=worker/wrangler.toml
```

Se vuoi gli avvisi Telegram, crea un bot con `@BotFather`, ricava il chat ID e registra anche questi due segreti:

```powershell
npx wrangler@latest secret put TELEGRAM_BOT_TOKEN --config=worker/wrangler.toml
npx wrangler@latest secret put TELEGRAM_CHAT_ID --config=worker/wrangler.toml
```

Distribuisci il Worker:

```powershell
npx wrangler@latest deploy --config=worker/wrangler.toml
```

Il deploy collega la route `ops.<TUO-DOMINIO>/api/*` al Worker. Il resto del dominio continua a servire la dashboard Pages. La route richiede una zona attiva e un DNS Cloudflare proxied; l'associazione del custom domain Pages crea il record necessario.

## 7. Configura il collector Debian

Nel file `deploy/collector.env.example`, imposta:

```dotenv
API_BASE=https://ops.<TUO-DOMINIO>/api
INGEST_TOKEN=<lo-stesso-valore-caricato-nel-Worker>
CF_ACCESS_CLIENT_ID=<Client-ID-del-Service-Token>
CF_ACCESS_CLIENT_SECRET=<Client-Secret-del-Service-Token>
```

Copia il file compilato in `/etc/homeops/collector.env` sul PC Debian, limita i permessi e riavvia il servizio:

```bash
sudo chown root:root /etc/homeops/collector.env
sudo chmod 600 /etc/homeops/collector.env
sudo systemctl restart homeops-collector
```

Il collector comunica in HTTPS in uscita: per il collegamento al Worker non serve installare Cloudflare Tunnel. Tunnel/VPN può servire separatamente per il flusso video privato, ma non fa parte di questo deploy iniziale.

## 8. Verifica dal browser e da Debian

1. Apri `https://ops.<TUO-DOMINIO>`: Access deve chiedere il codice inviato alla tua email, poi deve comparire la dashboard.
2. Apri una finestra anonima e visita lo stesso indirizzo: deve comparire la schermata Access, non il sito senza autenticazione.
3. Verifica che `https://homeops-dashboard.pages.dev` sia protetto da Access (o reindirizzato al dominio protetto, secondo la policy Pages configurata) e che le anteprime chiedano l'autenticazione.
4. Su Debian controlla `sudo systemctl status homeops-collector` e `sudo journalctl -u homeops-collector -n 100 --no-pager`. Dopo il primo heartbeat dovrebbe comparire il nodo online.
5. Nel pannello Worker apri i log e controlla che non ci siano errori di binding o `401/403`. Se vedi `Cloudflare Access required`, verifica l'AUD tag nel TOML; se Access nega il collector, verifica Service Auth policy e le due credenziali `CF_ACCESS_*`.
6. Nel pannello **D1 → homeops** puoi controllare le tabelle popolate dopo l'arrivo dei dati. I Cron Trigger del Worker sono impostati ogni minuto; dopo il deploy Cloudflare può impiegare alcuni minuti per propagarli.

## Riferimenti Cloudflare

- [Cloudflare Access con Workers e `ctx.access`](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)
- [Service Tokens e policy Service Auth](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/)
- [Proteggere Pages, `pages.dev` e le anteprime](https://developers.cloudflare.com/pages/platform/known-issues/)
- [Pages Direct Upload e custom domain](https://developers.cloudflare.com/pages/get-started/direct-upload/) · [custom domains Pages](https://developers.cloudflare.com/pages/configuration/custom-domains/)
- [Comandi Wrangler D1](https://developers.cloudflare.com/d1/wrangler-commands/)
- [Comandi Wrangler KV](https://developers.cloudflare.com/workers/wrangler/commands/kv/)
- [Comandi Wrangler R2](https://developers.cloudflare.com/r2/reference/wrangler-commands/)
- [Routes Worker](https://developers.cloudflare.com/workers/configuration/routing/routes/)
- [Segreti Worker](https://developers.cloudflare.com/workers/configuration/secrets/)

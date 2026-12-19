# HomeOps su Cloudflare: cosa è stato configurato

Registro di quanto fatto su Cloudflare (e sui servizi collegati) il 18–19 dicembre 2026. Serve a ricordare com'è montato il sistema, cosa resta da fare e come tornare indietro. La procedura generale resta in [`CLOUDFLARE.md`](../CLOUDFLARE.md); qui ci sono le scelte reali e le differenze rispetto a quella guida.

> Il repository è pubblico: qui non compaiono email, ID dell'account, token o segreti. I valori sensibili stanno solo nel pannello Cloudflare o nel password manager.

## Stato in breve

| Parte | Stato | Dove |
|---|---|---|
| Dominio `cerkeziservizi.it` su Cloudflare | Attivo (piano Free) | Cloudflare → Domains |
| Dashboard (Pages, collegata a GitHub) | Online | `https://ops.cerkeziservizi.it` |
| Login (Cloudflare Access, Zero Trust Free) | Attivo, solo il proprietario | `cerkezi.cloudflareaccess.com` |
| Worker API, D1, KV, R2 | **Da fare** | vedi "Cosa resta da fare" |
| Collector sul PC Debian | **Da fare** | vedi "Cosa resta da fare" |

Finché il Worker non è pubblicato, la dashboard mostra i dati dimostrativi con la fascia "API non raggiungibile".

## 1. Dominio spostato su Cloudflare

Il dominio è registrato su Register.it e lì resta: è cambiato solo chi gestisce i DNS.

1. **Aggiunta della zona** su Cloudflare, piano Free. Cloudflare ha importato i record esistenti.
2. **Tutti i record in "DNS only"** (nuvola grigia). L'importazione li aveva messi in "Proxied", cosa che avrebbe rotto FTP, SSH, POP e interferito con Netlify. In "DNS only" sito, posta e hosting funzionano esattamente come prima.
3. **Record aggiunti a mano**, perché la scansione automatica non li aveva trovati: MX e SPF del sottodominio `pec` (PEC) e il CNAME `authsmtp` (invio posta Register.it). Il confronto finale con la zona di Register.it ha dato 14 record identici.
4. **DNSSEC** era già disattivato su Register.it: con DNSSEC attivo il cambio di nameserver avrebbe interrotto il dominio.
5. **Cambio nameserver** su Register.it (Dominio → Gestione DNS → Cambio DNS), con i due nameserver Cloudflare assegnati alla zona (`melissa` e `melnicoff` `.ns.cloudflare.com`). Register.it non accetta i campi IP vuoti: vanno inseriti gli IP reali dei due nameserver Cloudflare (si ottengono con una query DNS sul loro nome), non quelli dei vecchi `ns1/ns2.register.it` che il modulo propone.
6. Il registro `.it` ha accettato il cambio dopo poche ore e Cloudflare ha mandato l'email di zona attiva.

**Verifica fatta dopo l'attivazione:** nameserver Cloudflare, sito su Netlify raggiungibile (301), MX `mail.register.it`, PEC `mx.pec-email.com`, `authsmtp` corretti.

**Attenzione — servizi Register.it:** al cambio DNS Register.it avverte che disattiva i "servizi aggiuntivi legati al dominio" e che cancella caselle e alias se l'MX punta altrove per 7 giorni. L'MX punta ancora a Register.it, quindi la posta non dovrebbe essere toccata, ma va confermato con una prova reale di invio/ricezione su una casella `@cerkeziservizi.it` e con un messaggio PEC.

**Tornare indietro:** su Register.it, Cambio DNS → "DNS interni di default". La vecchia zona su Register.it è stata lasciata intatta (non cancellarla).

**Regola per il futuro:** ogni nuovo record di posta o hosting va creato su Cloudflare, non più su Register.it.

## 2. Dashboard su Cloudflare Pages

- **Progetto:** `homeops` (Workers & Pages), collegato al repository GitHub `ensar003/homeops`.
- **Build:** branch di produzione `main`, preset "None", nessun comando di build, cartella di output `dashboard`.
- **Indirizzo Pages:** `homeops-ck4.pages.dev` (protetto da Access, vedi sotto).
- **Aggiornamenti:** ogni push su `main` pubblica la dashboard; gli altri branch generano anteprime `<hash>.homeops-ck4.pages.dev`, anch'esse protette.
- **GitHub:** installata l'app "Cloudflare Workers and Pages" sul solo repository `homeops` (GitHub → Settings → Applications). Il repository usa il formato SHA-256 e il clone funziona.
- **Dominio personalizzato:** `ops.cerkeziservizi.it`, aggiunto da Pages → homeops → Custom domains, che ha creato da solo il CNAME (proxied) verso `homeops-ck4.pages.dev`.

## 3. Login con Cloudflare Access

- **Zero Trust:** piano Free (0 €/mese, fino a 50 utenti). Cloudflare richiede comunque un metodo di pagamento registrato.
- **Team domain:** `cerkezi.cloudflareaccess.com` (Zero Trust → Settings). La pagina di login può mostrare ancora per un po' il nome iniziale generato automaticamente: è solo un'etichetta.
- **Metodi di accesso** (Zero Trust → Integrations → Identity providers): "One-time PIN" (codice via email) e "Cloudflare" (account Cloudflare). L'app accetta tutti i metodi disponibili.
- **Applicazione Access "ops"** (self-hosted), sessione 24 ore, con tre destinazioni:
  - `ops.cerkeziservizi.it` (tutto il sito, compreso `/api/*`)
  - `homeops-ck4.pages.dev`
  - `*.homeops-ck4.pages.dev` (anteprime e singoli deploy)
- **Policy "Solo proprietario":** azione Allow, include solo l'email del proprietario. Nessuna policy Bypass, nessuna regola "Everyone".

**Come si entra:** si apre `https://ops.cerkeziservizi.it`, si scrive la propria email, si preme "Send login code" e si inserisce il codice ricevuto. Con un'email non autorizzata il codice non arriva.

**Verifica fatta:** senza login rispondono tutti con un redirect (302) alla pagina di Access: `ops.cerkeziservizi.it` (pagina, file statici, `/api/...`), `homeops-ck4.pages.dev` e gli indirizzi dei singoli deploy.

### Differenze rispetto a `CLOUDFLARE.md`

- Il progetto Pages si chiama `homeops` (non `homeops-dashboard`) ed è collegato a GitHub invece del Direct Upload.
- Gli indirizzi `pages.dev` e le anteprime sono protetti mettendoli come destinazioni della stessa app Access, invece della procedura "Enable access policy" di Pages.
- L'app Access è stata creata prima del dominio personalizzato, così `ops.cerkeziservizi.it` non è mai stato raggiungibile senza login. Il certificato del dominio è stato emesso comunque.

## 4. Demo su Vercel (separata)

Esiste anche una demo su Vercel, progetto `homeops-demo`, collegata allo stesso repository (ogni push su `main` la aggiorna). Mostra solo dati dimostrativi ed è protetta dal login Vercel su tutti i domini. Il record DNS `demo` del dominio punta a Vercel. Non fa parte del sistema reale: si può eliminare quando non serve più.

## Cosa resta da fare

Da eseguire sulla macchina definitiva, seguendo i punti 4–8 di [`CLOUDFLARE.md`](../CLOUDFLARE.md):

1. **Strumenti:** Node.js 20+ e `npx wrangler@latest login` (autorizzazione nel browser).
2. **Risorse:** D1 `homeops`, KV `homeops-live`, bucket R2 `homeops-snapshots` (privato), con `--jurisdiction eu` se si vogliono i dati in UE. R2 potrebbe richiedere l'attivazione dal pannello. Copiare gli ID in `worker/wrangler.toml`.
3. **Schema:** `npx wrangler@latest d1 execute homeops --remote --file=./schema.sql --config=./worker/wrangler.toml`.
4. **Segreti:** `INGEST_TOKEN` (casuale, salvato nel password manager), facoltativi `TELEGRAM_BOT_TOKEN` e `TELEGRAM_CHAT_ID`, sempre con `wrangler secret put`.
5. **Deploy:** `npx wrangler@latest deploy --config=worker/wrangler.toml`. In `wrangler.toml` la route `ops.cerkeziservizi.it/api/*` e l'`ACCESS_AUD` dell'app "ops" sono già impostati.
6. **Collector:** creare il Service Token "HomeOps Debian" (il segreto si vede una sola volta), aggiungere all'app "ops" una policy Service Auth con quel token, compilare `/etc/homeops/collector.env` sul PC Debian.
7. **Prove:** login dalla dashboard, finestra anonima bloccata, log del Worker senza errori 401/403, primi dati in D1.
8. **Posta e PEC:** prova di invio e ricezione (vedi sezione 1).

## Dove si gestisce cosa

| Cosa | Percorso nel pannello Cloudflare |
|---|---|
| Record DNS | Domains → cerkeziservizi.it → DNS → Records |
| Dashboard e deploy | Workers & Pages → homeops |
| Dominio della dashboard | Workers & Pages → homeops → Custom domains |
| App e policy di login | Zero Trust → Access controls → Applications → ops |
| Metodi di login | Zero Trust → Integrations → Identity providers |
| Nome del team | Zero Trust → Settings |
| Nameserver del dominio | Register.it → Dominio → Gestione DNS → Cambio DNS |

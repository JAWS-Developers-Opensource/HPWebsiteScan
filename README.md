# HP Website Scan

Sito per scansionare dalla stampante HP: metti il foglio, premi **Scansiona** nel browser e il file
finisce nella tua cartella privata o in quella comune. Accesso con SSO SAML tramite authentik.

## Come funziona

- **I miei documenti**: visibili solo a te.
- **Cartella comune**: visibile a tutti gli utenti. Con **È mia** il documento passa nella tua
  cartella privata e sparisce da quella comune.
  - Scansione fatta dal sito: può prenderla solo chi l'ha avviata.
  - Scansione fatta dal pannello della stampante: il sito non sa chi l'ha fatta, quindi può prenderla
    chiunque. Chi sbaglia la rimette a posto con **Metti in comune**.

Il browser (React + Vite) parla con un piccolo server Node, che fa da ponte verso la stampante con
eSCL (AirScan), il protocollo di scansione di rete delle HP. Metadati in SQLite, file in `DATA_DIR`.

## Provarlo senza stampante né authentik

Serve Node 22.18 o successivo.

```bash
npm ci
cp .env.development.example .env
npm run dev:mock
```

Apri http://localhost:5173 ed entra con un nome qualsiasi. I file messi in `inbox/` simulano le
scansioni dal pannello.

## Messa in funzione

### 1. Stampante

Dalle impostazioni web della stampante controlla che la scansione da rete (eSCL / AirPrint Scan /
Webscan) sia attiva e assegna un IP fisso. Questo comando deve rispondere con dell'XML:

```bash
curl -k https://IP-STAMPANTE/eSCL/ScannerCapabilities
```

Se risponde solo in http, usa `PRINTER_URL=http://...`.

### 2. authentik

Crea un **SAML Provider** e un'applicazione collegata:

| Campo                     | Valore                                         |
| ------------------------- | ---------------------------------------------- |
| ACS URL                   | `https://scan.example.com/api/auth/saml/acs`   |
| Issuer                    | `authentik` (uguale a `SAML_IDP_ISSUER`)       |
| Service Provider Binding  | Post                                           |
| Audience                  | `hp-website-scan` (uguale a `SAML_ISSUER`)     |
| Signing Certificate       | un certificato, con **Sign assertions** attivo |
| Property mappings         | quelli predefiniti (nome, email, username)     |
| NameID Property Mapping   | vuoto                                          |
| Launch URL (applicazione) | `https://scan.example.com/api/auth/login`      |

Scarica il certificato di firma in `certs/authentik.pem`. Chi può entrare si decide in authentik,
con le policy dell'applicazione.

- Il login parte sempre dal sito. La Launch URL serve perché funzioni anche dal portale authentik.
- L'utente è riconosciuto dal NameID: cambiarne il formato in seguito fa apparire tutti come utenti
  nuovi, con la cartella vuota.
- **Esci** chiude la sessione del sito. Per chiudere anche quella di authentik imposta
  `SAML_LOGOUT_URL`, per esempio `https://auth.example.com/if/flow/default-invalidation-flow/`.
- Disattivare un utente in authentik blocca i nuovi accessi; una sessione già aperta dura al massimo
  `SESSION_HOURS`.

### 3. Avvio

```bash
cp .env.example .env
```

Compila `.env`, poi:

```bash
docker compose up -d --build
```

L'app ascolta su `127.0.0.1:3000`: mettila dietro un reverse proxy con HTTPS. Senza HTTPS i cookie
non sono protetti e manca il controllo che lega il login al browser che l'ha iniziato.

### 4. Scansioni dal pannello (facoltativo)

Condividi `./inbox` via SMB (la condivisione non è inclusa) e imposta nella stampante "Scansione su
cartella di rete" verso quella cartella. L'utente con uid 1000 deve poterci leggere, scrivere e
rinominare. I PDF, JPEG, PNG e TIFF compaiono nella cartella comune entro una decina di secondi e
vengono tolti da `inbox`.

### Backup

Tutto sta nel volume `data`: `app.db*` e `documents/`. Fai la copia a container fermo.

## Controlli

```bash
npm run check
```

Esegue formattazione, lint, tipi, test e build. La CI fa lo stesso, più `npm audit` e la prova
dell'immagine Docker.

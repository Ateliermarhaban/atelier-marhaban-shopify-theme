# Odoo ⇄ Shopify voorraadconnector

Bidirectionele voorraadsync tussen **Shopify** (webshop + POS) en **Odoo Online (SaaS, v20)** voor Atelier Marhaban.

> **Twee manieren om te draaien:**
> - **Realtime (betaald):** altijd-aan service met webhook + poller — zie "Deploy" hieronder. Vereist een betaalde host (~€7/mnd).
> - **Gratis (GitHub Actions cron):** een geplande taak die elke ~30 min pollt. Geen server, geen kaart. Niet realtime (zie [Gratis variant](#gratis-variant-github-actions)).

## Wat het doet

| Trigger | Gevolg |
|---|---|
| Verkoop op Shopify-webshop of Shopify POS | `orders/create`-webhook → Odoo on-hand wordt verlaagd |
| Odoo-offerte aangemaakt (`draft`/`sent`) | Regels worden gereserveerd → Shopify available zakt |
| Offerte-`validity_date` verstreken | Reservering valt automatisch weg → Shopify available komt terug open |
| Offerte bevestigd, levering, B2B e-commerce of handmatige Odoo-aanpassing | Poller herberekent `free_qty` → zet Shopify available gelijk |

**Odoo is leidend.** De aan Shopify getoonde voorraad wordt berekend als:

```
Shopify available = Odoo free_qty − aantal gereserveerd door open (niet-verlopen) offertes
```

- `free_qty` = on-hand minus reserveringen van **bevestigde** orders (Odoo's eigen berekening).
- Open offerte = `sale.order` in state `draft` of `sent`, met `validity_date` leeg of vandaag/later. Is de datum verstreken, dan telt de offerte niet meer mee en stijgt de voorraad vanzelf bij de volgende poll (binnen `POLL_INTERVAL_SECONDS`).

Matching gebeurt op **SKU**: `default_code` in Odoo ↔ `sku` van de Shopify-variant. Producten zonder SKU worden overgeslagen.

> **Architectuurkeuze:** Odoo Online (SaaS) laat geen custom modules of uitgaande webhooks toe. Daarom gebruiken we de **externe API (XML-RPC)** in beide richtingen: webhooks vangen Shopify-verkopen op, een poller (elke `POLL_INTERVAL_SECONDS`) detecteert Odoo-wijzigingen via `stock.quant.write_date`.

## Setup

### 1. Afhankelijkheden
```bash
cd odoo-shopify-connector
npm install
cp .env.example .env   # vul daarna de waarden in
```

### 2. Odoo API-sleutel
- Log in op `ateliermarhaban.odoo.com` met de integratie-gebruiker.
- Profiel → **Account Security** → **API-sleutels** → nieuwe sleutel → zet in `ODOO_API_KEY`.
- Zorg dat die gebruiker leesrechten op **Voorraad** heeft (en schrijfrechten op voorraadtellingen).
- Controleer `ODOO_LOCATION_NAME` (de volledige naam, bv. `WH/Stock`). Leeg = alle interne locaties samengeteld (lezen); schrijven gebeurt altijd op de eerste interne locatie.

### 3. Shopify custom app
- Shopify admin → **Instellingen → Apps en verkoopkanalen → Apps ontwikkelen** → nieuwe app.
- Admin API scopes: `read_products`, `read_inventory`, `write_inventory`, `read_orders`, `read_locations`, `write_webhooks`.
- Installeer de app, kopieer het **Admin API access token** (`shpat_...`) naar `SHOPIFY_ACCESS_TOKEN`.
- Kopieer het **API secret** van de app naar `SHOPIFY_WEBHOOK_SECRET` (gebruikt voor HMAC-verificatie).

### 4. Verbinding testen
```bash
npm run test-connection
```
Dit toont o.a. de beschikbare Shopify-locaties. Zet het juiste id in `SHOPIFY_LOCATION_ID`.

### 5. Deploy (automatisch 24/7 draaien)

De service moet continu draaien zodat de webhook verkopen opvangt en de poller Odoo blijft uitlezen. Er zit een `Dockerfile` en een Render-blueprint (`render.yaml`) bij voor een vrijwel kant-en-klare deploy.

**Aanbevolen: Render (1-klik blueprint)**
1. Ga naar [dashboard.render.com](https://dashboard.render.com) → **New → Blueprint** → kies deze GitHub-repo.
2. Render leest `render.yaml` en maakt de service aan (altijd-aan `starter`-plan, Frankfurt, met persistente schijf voor `state.json`).
3. Vul in het dashboard de secrets in (ze staan op `sync: false`): de `ODOO_*`- en `SHOPIFY_*`-waarden, en `PUBLIC_URL` = de URL die Render je geeft (bv. `https://odoo-shopify-connector.onrender.com`).
4. Deploy. De service start automatisch de webhook-server én de poller, en herstart vanzelf bij een crash of na een nieuwe commit.

> Gebruik geen gratis plan: free web services vallen in slaap, waardoor de poller stopt en webhooks traag reageren.

Andere hosts (Railway, Fly.io, een eigen VPS) werken ook via de `Dockerfile` — zet daar dezelfde env-variabelen.

### 6. Webhook registreren (eenmalig)
Zodra de service draait op zijn publieke URL en `PUBLIC_URL` gezet is, registreer je de Shopify-webhook één keer. Dit kan lokaal of vanaf de server:
```bash
npm run register-webhooks   # registreert orders/create -> PUBLIC_URL/webhooks/orders
```
Daarna loopt alles automatisch: elke Shopify-verkoop (web/POS) triggert de webhook, en de poller synct Odoo-wijzigingen elke `POLL_INTERVAL_SECONDS`.

**Tip:** zet eerst `DRY_RUN=true`, controleer de logs een dag, en zet daarna op `false`.

## Gratis variant (GitHub Actions)

Volledig gratis alternatief zonder server of creditcard: een geplande taak (`.github/workflows/stock-sync.yml`) draait elke ~30 minuten `src/sync-once.js`, die beide richtingen pollt.

**Verschil met de realtime versie:**
- Geen webhook/altijd-aan server. In plaats daarvan pollt elke run de nieuwe Shopify-orders én de Odoo-voorraad.
- **Niet realtime:** een wijziging is pas na maximaal één interval (~30 min) in het andere systeem verwerkt.
- Shopify-orders worden gededupliceerd met het label **`odoo-synced`**: een verwerkte order krijgt dat label en wordt daarna overgeslagen. Verwijder het label niet handmatig.
- De Odoo→Shopify-kant is een volledige herberekening per run (idempotent en zelfherstellend).

**Instellen:**
1. **Merge deze branch naar `main`.** Geplande (cron) workflows draaien in GitHub alleen vanaf de default branch.
2. Zet de credentials als **repository secrets** (GitHub repo → Settings → Secrets and variables → Actions → New repository secret). Dit doe jij; de waarden komen nooit in de code. De niet-geheime config (Odoo-URL, shop, location-id, API-versie) staat al in de workflow, dus enkel deze geheimen zijn nodig:
   - `ODOO_USERNAME`, `ODOO_API_KEY`
   - `SHOPIFY_CLIENT_ID`, `SHOPIFY_CLIENT_SECRET`

   **Shopify-authenticatie (nieuwe Dev Dashboard):** er bestaat geen vast access token meer. Maak in het [Dev Dashboard](https://dev.shopify.com/) een app aan (zelfde organisatie als je winkel), stel de scopes in (`read_products, write_products, read_inventory, write_inventory, read_orders, write_orders, read_customers, write_customers`; `write_products` sinds 2/12/2026 nodig voor het label Verkocht via metafieldsSet), **release** en **installeer de app op je winkel**. Onder Settings → Credentials vind je **Client ID** en **Client secret** — die zet je als secrets. De connector vraagt daarmee per run zelf een token op via de `client_credentials`-grant (geldig ~24u, geen vast token nodig).
3. (Optioneel) Voeg een **repository variable** `DRY_RUN` = `true` toe om eerst alleen te loggen zonder iets weg te schrijven. Zet op `false` (of verwijder) als alles klopt.
4. Test handmatig: repo → **Actions** → "Voorraadsync Odoo <-> Shopify" → **Run workflow**. Bekijk de log.
5. Daarna draait de taak automatisch volgens het cron-schema.

**Let op gratis Actions-minuten:** een private repo krijgt 2000 minuten/maand gratis. Elke 30 min = ~1440 runs/maand. Houd runs kort; verlaag de frequentie als je tegen de limiet aanloopt. Een public repo heeft onbeperkte minuten.

## Klant-/adressynchronisatie

Naast voorraad synct de connector ook **klanten, hun adres, bedrijfsnaam en btw-nummer**, beide richtingen, matchend op **e-mailadres**:
- **Scope (Odoo):** alle contacten met e-mail die **geen leverancier** zijn (`supplier_rank = 0`), ook als `customer_rank = 0`. Interne sub-adressen (`type != contact`) en backend-/portaalgebruikers worden overgeslagen.
- **Nieuw aanmaken:** ontbreekt een e-mailadres in de andere richting, dan wordt daar een klant/partner aangemaakt.
- **Bestaande aanvullen:** bij een match worden **lege velden** in beide richtingen opgevuld (adres, telefoon, bedrijfsnaam, btw). Een **gevuld veld wordt nooit overschreven**; afwijkingen komen in de log als `[verschil]`.
- **Bedrijfsnaam/btw:** volgen het `/pages/klantgegevens`-formulier → Shopify customer-metafields `custom.bedrijfsnaam` / `custom.btw_nummer` ↔ Odoo `company_name` / `vat`.
- **Marketing:** een Odoo-klant die al koopt (`customer_rank > 0`) wordt bij aanmaken in Shopify op **ingeschreven** gezet (single opt-in, bron "bestaande klant"). Andere nieuwe contacten zonder toestemming. Bestaande inschrijvingen worden nooit gewijzigd, dus wie zich in Shopify heeft **uitgeschreven** blijft uitgeschreven.
- Uitschakelen kan met repository-variable `SYNC_CUSTOMERS` = `false`.

> **Vereiste Shopify-scopes:** hiervoor moet de app ook `read_customers` en `write_customers` hebben. Voeg die toe in het Dev Dashboard (nieuwe appversie → **release**) en **installeer de app opnieuw/accordeer de extra toegang** op je winkel; anders geven de klant-calls een 403.

## Belangrijke aandachtspunten

- **Loop-preventie:** na elke schrijfactie onthoudt `state.json` de laatst gezette waarde per SKU (5 min). Een "echo" (dezelfde waarde die terugkomt) wordt genegeerd. Omdat we enkel op `orders/create` luisteren (niet op inventory-webhooks), ontstaat er sowieso geen harde oneindige lus.
- **DRY_RUN=true** logt alle wijzigingen zonder iets weg te schrijven — gebruik dit bij de eerste test.
- **Bron van waarheid:** Odoo is leidend. Bij een Shopify-verkoop wordt Odoo relatief verlaagd (`-aantal`); daarna herberekent de poller de Shopify-available uit `free_qty` minus offerte-reserveringen.
- **Offerte-reservering & vrijgave:** de vrijgave is datum-gestuurd op `validity_date`. Zet dus bij elke offerte waarbij je wil reserveren een geldigheidsdatum in Odoo — zonder datum blijft de reservering staan tot de offerte bevestigd of geannuleerd wordt. De vrijgave gebeurt bij de eerstvolgende poll ná middernacht van de vervaldag; verlaag `POLL_INTERVAL_SECONDS` voor snellere reactie.
- **Dubbele telling vermijden:** omdat de reservering op open offertes zit en `free_qty` al bevestigde orders verrekent, mag je dezelfde order niet én als offerte laten staan én apart in Shopify aftrekken. Bevestig of annuleer offertes netjes in Odoo.
- **Betrouwbaarheid:** de poller schuift `lastOdooPoll` niet op bij een fout, zodat niets verloren gaat. De set actief gereserveerde SKU's staat in `state.json`, zodat een SKU ook herberekend wordt zodra zijn reservering wegvalt. Voor productie: draai achter een proces-manager (pm2/systemd) of als container met restart-policy.

## Bestanden
```
src/config.js   env-config
src/odoo.js     XML-RPC client (voorraad lezen/schrijven/polling)
src/shopify.js  Admin API client + webhook-HMAC-verificatie
src/sync.js     sync-logica beide richtingen + loop-guard
src/server.js   Express webhook-server (start ook de poller)
src/poller.js   Odoo → Shopify polling-loop
src/state.js    persistente staat (laatste poll + echo-cache)
scripts/        test-connection, register-webhooks
Dockerfile      container-image voor deploy
render.yaml     Render blueprint (1-klik deploy, altijd-aan + schijf)
```

## Faire-bestellingen (sinds 7/12/2026)

Shopify-orders met bron `faire` worden niet meer als voorraadaanpassing afgeboekt.
De sync maakt in Odoo een bevestigde verkooporder met referentie `Faire #<nummer>`
(`src/faire.js`). De stock gaat eruit bij het valideren van de levering (WH/OUT).
Elke run controleert de sync de Faire-orders: geleverd anders dan besteld geeft een
to-do "aanpassen in Faire" (label `faire-afwijking`), een levering die 2 dagen
openstaat een to-do "valideren" (label `faire-levering-herinnerd`), zoals besteld
het label `faire-gecontroleerd`. Faire-orders krijgen nooit een factuur van de sync.

## Facturen voor bestellingen met btw-nummer

- Bron van het nummer: het bedrijfsveld van de checkout, anders het btw-veld van Shopify zelf (tijdlijngebeurtenis `reverse_charge_exemption_applied`), of bij POS het metafield `custom.btw_nummer`.
- Vereist in Odoo: verkoopbelasting "21% incl." (prijs inclusief btw). Zonder dat tarief blijft elke factuur een leeg concept.
- De factuur staat op de besteller als contactpersoon onder het bedrijf. Label `factuur-odoo` houdt de bestelling uit de maandboeking.
- Concept bij: eerste 5 facturen, afwijkend totaal, btw in Shopify geen 21 %, (deels) betaald met cadeaubon, product niet in Odoo, geen adres.
